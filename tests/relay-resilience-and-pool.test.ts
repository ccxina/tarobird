import { execFileSync } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer, request } from "node:https";
import { createServer as createTcpServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { connect as tlsConnect, createServer as createTlsServer, type TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  CONTROL_ALPN,
  ControlTakeoverLimiter,
  DATA_ALPN,
  POOL_CONTROL_ALPN,
  POOL_DATA_ALPN,
  SCREEN_UDP_CONTROL_ALPN,
  SOURCE_CONTROL_ALPN,
  defaultStandbyPoolSize,
  readFrames,
  sendFrame,
  type RelayFrame,
} from "../src/relay/protocol.js";
import { ManagedRelayServer, startManaged, type ManagedTenant } from "../src/relay/managed-server.js";
import { RelayServer } from "../src/relay/server.js";
import { RelaySources } from "../src/relay/sources.js";
import { RelayTunnel } from "../src/relay/tunnel.js";

type Pair = { cert: Buffer; key: Buffer };

let root: string;
let ca: Buffer;
let hubPair: Pair;
let relayPair: Pair;
let clientPair: Pair;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "relay-resilience-pool-"));
  const openssl = (args: string[]) => execFileSync("openssl", args, { cwd: root, stdio: "ignore" });
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=Relay Resilience Test CA", "-addext", "basicConstraints=critical,CA:TRUE"]);
  const pair = async (name: string, dns: string, usage: string): Promise<Pair> => {
    openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${dns}`]);
    await writeFile(path.join(root, `${name}.ext`), `subjectAltName=DNS:${dns}${name === "hub" ? ",IP:127.0.0.1" : ""}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=${usage}\n`);
    openssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-days", "1", "-extfile", `${name}.ext`]);
    return { cert: await readFile(path.join(root, `${name}.pem`)), key: await readFile(path.join(root, `${name}.key`)) };
  };
  ca = await readFile(path.join(root, "ca.pem"));
  hubPair = await pair("hub", "hub.test", "serverAuth");
  relayPair = await pair("relay", "relay.test", "serverAuth");
  clientPair = await pair("client", "mac.test", "clientAuth");
}, 20_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function httpsGet(port: number, route: string, servername = "hub.test"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, servername, ca, agent: false, path: route, timeout: 4000 }, (res) => {
      let body = "";
      res.on("data", chunk => { body += String(chunk); });
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("response_aborted")));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("request_timeout")));
    req.end();
  });
}

function closed(socket: Socket | TLSSocket): Promise<void> {
  return new Promise(resolve => {
    if (socket.destroyed || socket.closed) resolve();
    else socket.once("close", () => resolve());
  });
}

// Keep the test Host and its paired data sockets running, but discard the
// incumbent control's incoming heartbeats to model a half-open control path.
function stallControlReplies(tunnel: RelayTunnel): void {
  const control = (tunnel as unknown as { control: TLSSocket }).control;
  control.removeAllListeners("data");
  control.resume();
}

async function expectHealthyOwnerRetained(port: number): Promise<void> {
  const contender = tlsConnect({ host: "127.0.0.1", port, servername: "relay.test",
    ...clientPair, ca, minVersion: "TLSv1.3", ALPNProtocols: [POOL_CONTROL_ALPN] });
  let admitted = false;
  contender.on("error", () => undefined);
  readFrames(contender, frame => { if (frame.type === "ready") admitted = true; });
  try {
    await expect.poll(() => contender.closed, { timeout: 3500 }).toBe(true);
    expect(admitted).toBe(false);
  } finally { contender.destroy(); }
}

function managedTenant(serverName: string, cert: Buffer): ManagedTenant {
  return {
    hostId: randomUUID(),
    grantEpoch: randomUUID(),
    validUntil: Math.floor(Date.now() / 1000) + 120,
    serverName,
    tunnelFingerprint256: new X509Certificate(cert).fingerprint256,
    rateLimitBytesPerSecond: null,
  };
}

describe("relay protocol helpers", () => {
  test("defaultStandbyPoolSize preserves tiny quotas and scales cleanly for standard capacities", () => {
    expect(defaultStandbyPoolSize(1)).toBe(0);
    expect(defaultStandbyPoolSize(8)).toBe(0);
    expect(defaultStandbyPoolSize(15)).toBe(0);
    expect(defaultStandbyPoolSize(16)).toBe(2);
    expect(defaultStandbyPoolSize(32)).toBe(4);
    expect(defaultStandbyPoolSize(128)).toBe(4);
    expect(defaultStandbyPoolSize(256)).toBe(4);
    expect(defaultStandbyPoolSize(128, 0)).toBe(0);
    expect(defaultStandbyPoolSize(8, 3)).toBe(3);
    expect(defaultStandbyPoolSize(8, 20)).toBe(4);
  });

  test("ControlTakeoverLimiter allows burst replacements, blocks thrashing, and refills over time", () => {
    let clock = 1000;
    const limiter = new ControlTakeoverLimiter(3, 1000, () => clock);
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(false);
    clock = 1500;
    expect(limiter.allow()).toBe(false);
    clock = 2000;
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(false);
  });
});

describe("RelayServer control takeover and standby pool", () => {
  test("authenticated control takeover replaces stale control while preserving active streams and rate-limiting thrashing", async () => {
    let releaseStream: (() => void) | undefined;
    const target = createHttpsServer(hubPair, (req, res) => {
      res.setHeader("Connection", "close");
      if (req.url === "/hold") {
        res.writeHead(200);
        res.write("part1:");
        releaseStream = () => res.end("part2");
      } else {
        res.end("ok:" + req.url);
      }
    });
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as { port: number }).port;
    const warnings: string[] = [];
    const relay = await RelayServer.start({
      publicHost: "127.0.0.1", publicPort: 0, tunnelHost: "127.0.0.1", tunnelPort: 0,
      serverName: "hub.test", clientFingerprint256: new X509Certificate(clientPair.cert).fingerprint256,
      tls: { ...relayPair, ca }, maxConnections: 16, standbyPoolSize: 2,
      onWarning: code => warnings.push(code),
    });
    const firstTunnel = new RelayTunnel({
      host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort,
    });
    const secondTunnel = new RelayTunnel({
      host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort,
    });
    const extraControls: TLSSocket[] = [];
    try {
      firstTunnel.start();
      await expect.poll(() => relay.status.connected && relay.standbyCount === 2).toBe(true);

      // Start an active HTTPS stream through the first tunnel and hold it open.
      const held = httpsGet(relay.status.publicPort, "/hold");
      await expect.poll(() => typeof releaseStream).toBe("function");

      await expectHealthyOwnerRetained(relay.status.tunnelPort);
      expect(firstTunnel.online).toBe(true);
      stallControlReplies(firstTunnel);
      secondTunnel.start();
      await expect.poll(() => secondTunnel.online && !firstTunnel.online, { timeout: 4500 }).toBe(true);

      // Release the original stream that began before takeover BEFORE stopping firstTunnel.
      releaseStream!();
      expect(await held).toEqual({ status: 200, body: "part1:part2" });

      // Now explicitly shut down firstTunnel so it stops attempting reconnects,
      // and verify new traffic flows cleanly through the replacement control.
      firstTunnel.stop();
      await expect.poll(() => secondTunnel.online && relay.status.connected && relay.standbyCount === 2, { timeout: 3000 }).toBe(true);
      expect(await httpsGet(relay.status.publicPort, "/after")).toEqual({ status: 200, body: "ok:/after" });

      // Stop secondTunnel so no background reconnects interfere with rate-limit verification.
      secondTunnel.stop();
      await expect.poll(() => !relay.status.connected).toBe(true);

      // Establish a raw authenticated control, then attempt rapid takeovers past the limiter burst (4).
      const openRawControl = () => new Promise<{ socket: TLSSocket; ready: boolean }>(resolve => {
        const socket = tlsConnect({
          host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
          ...clientPair, ca, minVersion: "TLSv1.3", ALPNProtocols: [POOL_CONTROL_ALPN],
        });
        extraControls.push(socket);
        let settled = false;
        const done = (ready: boolean) => { if (!settled) { settled = true; resolve({ socket, ready }); } };
        readFrames(socket, frame => {
          if (frame.type === "ready") done(true);
          else if (frame.type === "ping") sendFrame(socket, { type: "pong" });
        });
        socket.on("error", () => done(false));
        socket.once("close", () => done(false));
      });

      const initial = await openRawControl();
      expect(initial.ready).toBe(true);
      // Rapid contenders must leave the healthy owner intact and eventually be rate limited.
      for (let i = 0; i < 6; i++) expect((await openRawControl()).ready).toBe(false);
      expect(initial.socket.destroyed).toBe(false);
      expect(warnings).toContain("control_takeover_rate_limited");
    } finally {
      releaseStream?.();
      for (const socket of extraControls) socket.destroy();
      firstTunnel.stop();
      secondTunnel.stop();
      await relay.close();
      target.closeAllConnections();
      await new Promise<void>(resolve => target.close(() => resolve()));
    }
  });

  test("standby pool serves HTTPS and WebSocket with zero open frames, preserves source isolation, falls back on bursts, and blocks idle unsolicited data", async () => {
    const sources = new RelaySources();
    const target = createHttpsServer(hubPair, (req, res) => {
      res.setHeader("Connection", "close");
      res.end(`source=${sources.source(req.socket)} url=${req.url}`);
    });
    const wss = new WebSocketServer({ server: target, path: "/ws" });
    wss.on("connection", ws => {
      ws.on("message", message => ws.send(`echo:${String(message)}`));
    });
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as { port: number }).port;

    const relay = await RelayServer.start({
      publicHost: "127.0.0.1", publicPort: 0, tunnelHost: "127.0.0.1", tunnelPort: 0,
      serverName: "hub.test", clientFingerprint256: new X509Certificate(clientPair.cert).fingerprint256,
      tls: { ...relayPair, ca }, maxConnections: 16, standbyPoolSize: 2,
    });
    const tunnel = new RelayTunnel({
      host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort,
      onSource: (socket, source) => sources.register(socket, "primary", source),
    });
    try {
      tunnel.start();
      await expect.poll(() => relay.status.connected && relay.standbyCount === 2 && tunnel.standbyCount === 2).toBe(true);

      // Pooled HTTPS request preserves RelaySources IP attribution.
      const res1 = await httpsGet(relay.status.publicPort, "/pooled");
      expect(res1).toEqual({ status: 200, body: "source=relay:primary:127.0.0.1 url=/pooled" });

      // Pooled WebSocket upgrade works end-to-end.
      const wsReply = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${relay.status.publicPort}/ws`, { ca, servername: "hub.test" });
        ws.once("open", () => ws.send("ping-pool"));
        ws.once("message", data => { ws.close(); resolve(String(data)); });
        ws.once("error", reject);
      });
      expect(wsReply).toBe("echo:ping-pool");

      // Burst of 6 concurrent requests exceeds standbyPoolSize=2 and seamlessly mixes
      // pooled claims with on-demand DATA_ALPN fallback.
      const burst = await Promise.all(Array.from({ length: 6 }, (_, i) => httpsGet(relay.status.publicPort, `/burst-${i}`)));
      burst.forEach((item, i) => {
        expect(item).toEqual({ status: 200, body: `source=relay:primary:127.0.0.1 url=/burst-${i}` });
      });
      await expect.poll(() => relay.standbyCount === 2 && tunnel.standbyCount === 2).toBe(true);

      // Verify zero `open` frames are sent on pooled hits and unsolicited bytes on an idle
      // standby socket cause immediate teardown.
      tunnel.stop();
      await expect.poll(() => !relay.status.connected).toBe(true);

      const frames: RelayFrame[] = [];
      const control = tlsConnect({
        host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
        ...clientPair, ca, minVersion: "TLSv1.3", ALPNProtocols: [POOL_CONTROL_ALPN],
      });
      readFrames(control, frame => { frames.push(frame); });
      await expect.poll(() => frames.some(frame => frame.type === "pool-ready")).toBe(true);
      expect(frames.find(frame => frame.type === "pool-ready")).toEqual({ type: "pool-ready", maxIdle: 2 });

      // Unsolicited data sent by peer on an idle POOL_DATA_ALPN socket must be rejected.
      const badStandby = tlsConnect({
        host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
        ...clientPair, ca, minVersion: "TLSv1.3", ALPNProtocols: [POOL_DATA_ALPN],
      });
      badStandby.on("error", () => undefined);
      await new Promise<void>(resolve => badStandby.once("secureConnect", () => resolve()));
      await expect.poll(() => relay.standbyCount).toBe(1);
      badStandby.write("unexpected-bytes");
      await closed(badStandby);
      await expect.poll(() => relay.standbyCount).toBe(0);

      // Open one valid standby socket, send one public request, and verify the claim
      // arrives on the standby socket while zero `open` frames are sent on control.
      const standby = tlsConnect({
        host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
        ...clientPair, ca, minVersion: "TLSv1.3", ALPNProtocols: [POOL_DATA_ALPN],
      });
      standby.on("error", () => undefined);
      await new Promise<void>(resolve => standby.once("secureConnect", () => resolve()));
      await expect.poll(() => relay.standbyCount).toBe(1);

      const claimed = new Promise<string>(resolve => {
        let buf = Buffer.alloc(0);
        standby.on("data", chunk => {
          buf = Buffer.concat([buf, chunk]);
          const nl = buf.indexOf(10);
          if (nl >= 0) resolve(buf.subarray(0, nl).toString("utf8"));
        });
      });
      const probe = httpsGet(relay.status.publicPort, "/zero-open").catch(() => undefined);
      const claimLine = await claimed;
      expect(JSON.parse(claimLine)).toEqual({ type: "claim", source: "127.0.0.1" });
      expect(frames.filter(frame => frame.type === "open")).toHaveLength(0);
      standby.destroy();
      control.destroy();
      await probe;
    } finally {
      tunnel.stop();
      await relay.close();
      wss.close();
      target.closeAllConnections();
      await new Promise<void>(resolve => target.close(() => resolve()));
    }
  });

  test("legacy v1-v3 control peers never receive pool-ready frames and continue working", async () => {
    const relay = await RelayServer.start({
      publicHost: "127.0.0.1", publicPort: 0, tunnelHost: "127.0.0.1", tunnelPort: 0,
      serverName: "hub.test", clientFingerprint256: new X509Certificate(clientPair.cert).fingerprint256,
      tls: { ...relayPair, ca }, maxConnections: 16, standbyPoolSize: 2,
    });
    try {
      for (const alpn of [CONTROL_ALPN, SOURCE_CONTROL_ALPN, SCREEN_UDP_CONTROL_ALPN]) {
        const frames: RelayFrame[] = [];
        const control = tlsConnect({
          host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
          ...clientPair, ca, minVersion: "TLSv1.3", ALPNProtocols: [alpn],
        });
        readFrames(control, frame => { frames.push(frame); });
        await expect.poll(() => frames.some(frame => frame.type === "ready")).toBe(true);
        // Ping round-trip ensures all startup frames have been flushed before asserting absence of pool-ready.
        sendFrame(control, { type: "ping" });
        await expect.poll(() => frames.some(frame => frame.type === "pong")).toBe(true);
        expect(frames.some(frame => frame.type === "pool-ready")).toBe(false);
        control.destroy();
        await closed(control);
      }
    } finally {
      await relay.close();
    }
  });
});

describe("ManagedRelayServer control takeover and standby pool", () => {
  test("authenticated control takeover succeeds at maxConnectionsPerHost capacity while preserving active metered streams, and standby pool serves requests", async () => {
    let releaseStream: (() => void) | undefined;
    const sources = new RelaySources();
    const target = createHttpsServer(hubPair, (req, res) => {
      res.setHeader("Connection", "close");
      if (req.url === "/hold") {
        res.writeHead(200);
        res.write("managed-1:");
        releaseStream = () => res.end("managed-2");
      } else {
        res.end(`managed:${sources.source(req.socket)}:${req.url}`);
      }
    });
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as { port: number }).port;
    const warnings: string[] = [];
    const relay: ManagedRelayServer = await startManaged({
      tls: { ...relayPair, ca },
      publicHost: "127.0.0.1", publicPort: 0,
      tunnelHost: "127.0.0.1", tunnelPort: 0,
      maxConnections: 16,
      maxConnectionsPerHost: 1,
      standbyPoolSize: 0,
      onWarning: code => warnings.push(code),
    });
    const assigned = managedTenant("hub.test", clientPair.cert);
    relay.applyManagedTenants([assigned]);

    const t1 = new RelayTunnel({
      host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort,
      onSource: (socket, source) => sources.register(socket, "managed-1", source),
    });
    const t2 = new RelayTunnel({
      host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort,
      onSource: (socket, source) => sources.register(socket, "managed-2", source),
    });
    try {
      t1.start();
      await expect.poll(() => relay.presence.length === 1).toBe(true);

      // Occupy the single data slot (maxConnectionsPerHost = 1, so host.tunnels.size == 2).
      const held = httpsGet(relay.status.publicPort, "/hold");
      await expect.poll(() => typeof releaseStream).toBe("function");

      await expectHealthyOwnerRetained(relay.status.tunnelPort);
      expect(t1.online).toBe(true);
      stallControlReplies(t1);
      // A stalled incumbent must still be replaceable at full data capacity.
      t2.start();
      await expect.poll(() => t2.online && !t1.online, { timeout: 4500 }).toBe(true);

      // Release held stream from before takeover BEFORE stopping t1; it must still complete cleanly.
      releaseStream!();
      expect(await held).toEqual({ status: 200, body: "managed-1:managed-2" });

      // Shut down t1 and verify subsequent requests succeed through t2.
      t1.stop();
      await expect.poll(() => t2.online && relay.presence.length === 1, { timeout: 3000 }).toBe(true);
      expect(await httpsGet(relay.status.publicPort, "/ok")).toEqual({ status: 200, body: "managed:relay:managed-2:127.0.0.1:/ok" });
    } finally {
      releaseStream?.();
      t1.stop();
      t2.stop();
      await relay.close();
      target.closeAllConnections();
      await new Promise<void>(resolve => target.close(() => resolve()));
    }

    // Separate managed relay check for standby pool + metering + source isolation.
    let bytesUp = 0;
    let bytesDown = 0;
    const pooledTarget = createHttpsServer(hubPair, (req, res) => {
      res.setHeader("Connection", "close");
      res.end(`pooled:${sources.source(req.socket)}:${req.url}`);
    });
    await new Promise<void>(resolve => pooledTarget.listen(0, "127.0.0.1", resolve));
    const pooledTargetPort = (pooledTarget.address() as { port: number }).port;
    const pooledRelay = await startManaged({
      tls: { ...relayPair, ca },
      publicHost: "127.0.0.1", publicPort: 0,
      tunnelHost: "127.0.0.1", tunnelPort: 0,
      maxConnections: 32,
      maxConnectionsPerHost: 16,
      standbyPoolSize: 2,
      onBytes: (_hostId, up, down) => { bytesUp += up; bytesDown += down; },
    });
    pooledRelay.applyManagedTenants([managedTenant("hub.test", clientPair.cert)]);
    const pooledTunnel = new RelayTunnel({
      host: "127.0.0.1", port: pooledRelay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort: pooledTargetPort,
      onSource: (socket, source) => sources.register(socket, "managed-pool", source),
    });
    try {
      pooledTunnel.start();
      await expect.poll(() => pooledRelay.standbyCount === 2 && pooledTunnel.standbyCount === 2).toBe(true);
      const responses = await Promise.all([
        httpsGet(pooledRelay.status.publicPort, "/p1"),
        httpsGet(pooledRelay.status.publicPort, "/p2"),
        httpsGet(pooledRelay.status.publicPort, "/p3"),
      ]);
      expect(responses[0]).toEqual({ status: 200, body: "pooled:relay:managed-pool:127.0.0.1:/p1" });
      expect(responses[1]).toEqual({ status: 200, body: "pooled:relay:managed-pool:127.0.0.1:/p2" });
      expect(responses[2]).toEqual({ status: 200, body: "pooled:relay:managed-pool:127.0.0.1:/p3" });
      expect(bytesUp).toBeGreaterThan(0);
      expect(bytesDown).toBeGreaterThan(0);
      await expect.poll(() => pooledRelay.standbyCount === 2 && pooledTunnel.standbyCount === 2).toBe(true);
    } finally {
      pooledTunnel.stop();
      await pooledRelay.close();
      pooledTarget.closeAllConnections();
      await new Promise<void>(resolve => pooledTarget.close(() => resolve()));
    }
    expect(warnings).toEqual([]);
  });
});

describe("RelayTunnel non-destructive control reconnect and warning separation", () => {
  test("unexpected control close preserves already-paired active data streams while reconnecting, and stop() closes everything", async () => {
    const localSockets = new Set<Socket>();
    const localServer = createTcpServer(socket => {
      localSockets.add(socket);
      socket.once("close", () => localSockets.delete(socket));
      socket.on("data", chunk => socket.write(Buffer.concat([Buffer.from("ack:"), chunk])));
    });
    await new Promise<void>(resolve => localServer.listen(0, "127.0.0.1", resolve));
    const localPort = (localServer.address() as { port: number }).port;

    let controlCount = 0;
    let firstControl: TLSSocket | undefined;
    let pairedData: TLSSocket | undefined;
    const mockRelay = createTlsServer({
      ...relayPair, ca, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3",
      ALPNProtocols: [POOL_CONTROL_ALPN, DATA_ALPN, POOL_DATA_ALPN],
    }, socket => {
      socket.on("error", () => undefined);
      if (socket.alpnProtocol === POOL_CONTROL_ALPN) {
        controlCount++;
        if (controlCount === 1) firstControl = socket;
        sendFrame(socket, { type: "ready" });
        sendFrame(socket, { type: "pool-ready", maxIdle: 1 });
        readFrames(socket, frame => {
          if (frame.type === "ping") sendFrame(socket, { type: "pong" });
        });
      } else if (socket.alpnProtocol === POOL_DATA_ALPN && !pairedData) {
        pairedData = socket;
      }
    });
    await new Promise<void>(resolve => mockRelay.listen(0, "127.0.0.1", resolve));
    const mockPort = (mockRelay.address() as { port: number }).port;

    const warnings: string[] = [];
    const tunnel = new RelayTunnel({
      host: "127.0.0.1", port: mockPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort: localPort,
      onWarning: code => warnings.push(code),
    });
    try {
      tunnel.start();
      await expect.poll(() => tunnel.online && tunnel.standbyCount === 1 && !!pairedData).toBe(true);

      // Claim the standby socket and exchange data to prove it is actively paired.
      const replies: string[] = [];
      pairedData!.on("data", chunk => replies.push(chunk.toString("utf8")));
      pairedData!.write(JSON.stringify({ type: "claim", source: "203.0.113.10" }) + "\nhello-1");
      await expect.poll(() => replies.join("")).toBe("ack:hello-1");

      // Abruptly drop ONLY the first control socket.
      firstControl!.destroy();
      await expect.poll(() => controlCount >= 2 && tunnel.online).toBe(true);

      // The already-paired data stream MUST still be alive across control reconnect!
      expect(pairedData!.destroyed).toBe(false);
      pairedData!.write("hello-2");
      await expect.poll(() => replies.join("")).toBe("ack:hello-1ack:hello-2");

      // Normal close of pairedData after pairing should not spam relay_connection_failed.
      pairedData!.destroy();
      await closed(pairedData!);
      expect(warnings).not.toContain("relay_connection_failed");

      // Explicit stop() tears down remaining sockets.
      tunnel.stop();
      await expect.poll(() => !tunnel.online && localSockets.size === 0).toBe(true);
    } finally {
      tunnel.stop();
      pairedData?.destroy();
      firstControl?.destroy();
      await new Promise<void>(resolve => mockRelay.close(() => resolve()));
      for (const s of localSockets) s.destroy();
      await new Promise<void>(resolve => localServer.close(() => resolve()));
    }
  });

  test("capacity saturation evicts idle standby sockets cleanly and serves maxConnections concurrent streams", async () => {
    const releases: Array<() => void> = [];
    const target = createHttpsServer(hubPair, (req, res) => {
      res.setHeader("Connection", "close");
      res.writeHead(200);
      res.write(`start:${req.url}:`);
      releases.push(() => res.end("done"));
    });
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as { port: number }).port;

    const relay = await RelayServer.start({
      publicHost: "127.0.0.1", publicPort: 0, tunnelHost: "127.0.0.1", tunnelPort: 0,
      serverName: "hub.test", clientFingerprint256: new X509Certificate(clientPair.cert).fingerprint256,
      tls: { ...relayPair, ca }, maxConnections: 4, standbyPoolSize: 2,
    });
    const tunnel = new RelayTunnel({
      host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort,
    });
    try {
      tunnel.start();
      await expect.poll(() => relay.status.connected && relay.standbyCount === 2).toBe(true);

      // Hold 4 concurrent HTTPS streams (= maxConnections): 2 claim standby sockets
      // and 2 fall back to on-demand DATA_ALPN without being blocked by idle standby slots.
      const requests = Array.from({ length: 4 }, (_, i) => httpsGet(relay.status.publicPort, `/cap-${i}`));
      await expect.poll(() => releases.length, { timeout: 3000 }).toBe(4);
      expect(relay.standbyCount).toBe(0);

      for (const release of releases) release();
      const responses = await Promise.all(requests);
      responses.forEach((response, i) => {
        expect(response).toEqual({ status: 200, body: `start:/cap-${i}:done` });
      });

      // After active streams finish, standby pool replenishes automatically.
      await expect.poll(() => relay.standbyCount === 2 && tunnel.standbyCount === 2, { timeout: 3000 }).toBe(true);
    } finally {
      for (const release of releases) release();
      tunnel.stop();
      await relay.close();
      target.closeAllConnections();
      await new Promise<void>(resolve => target.close(() => resolve()));
    }
  });

  test("control takeover resets previous host screen UDP allocations and re-advertises screen-udp-ready", async () => {
    const relay = await RelayServer.start({
      publicHost: "127.0.0.1", publicPort: 0, tunnelHost: "127.0.0.1", tunnelPort: 0,
      serverName: "hub.test", clientFingerprint256: new X509Certificate(clientPair.cert).fingerprint256,
      tls: { ...relayPair, ca }, maxConnections: 16, standbyPoolSize: 0,
      screenUdp: { address: "127.0.0.1" },
    });
    const t1 = new RelayTunnel({
      host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort: 9,
    });
    const t2 = new RelayTunnel({
      host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test",
      tls: { ...clientPair, ca }, targetHost: "127.0.0.1", targetPort: 9,
    });
    try {
      t1.start();
      await expect.poll(() => t1.online && !!t1.screenUdpEndpoint).toBe(true);
      const lease1 = await t1.screenUdpLease();
      expect(lease1).toBeDefined();
      expect(relay.status.screenUdp?.hosts[0]?.pairs).toBe(1);

      await expectHealthyOwnerRetained(relay.status.tunnelPort);
      expect(relay.status.screenUdp?.hosts[0]?.pairs).toBe(1);
      stallControlReplies(t1);
      // A stale owner's allocation must be cleared before t2 allocates.
      t2.start();
      await expect.poll(() => t2.online && !t1.online && !!t2.screenUdpEndpoint, { timeout: 4500 }).toBe(true);
      t1.stop();
      expect(relay.status.screenUdp?.hosts[0]?.pairs).toBe(0);

      const lease2 = await t2.screenUdpLease();
      expect(lease2).toBeDefined();
      expect(relay.status.screenUdp?.hosts[0]?.pairs).toBe(1);
      lease2?.close();
      await expect.poll(() => relay.status.screenUdp?.hosts[0]?.pairs).toBe(0);
    } finally {
      t1.stop();
      t2.stop();
      await relay.close();
    }
  });
});

test.concurrent.each(["self-hosted", "managed"] as const)(
  "%s closes a claimed standby that never sends its first upstream byte", async mode => {
    const opts = { publicHost: "127.0.0.1", publicPort: 0, tunnelHost: "127.0.0.1", tunnelPort: 0,
      tls: { ...relayPair, ca }, standbyPoolSize: 1 };
    const relay = mode === "managed" ? await startManaged(opts) : await RelayServer.start({
      ...opts, serverName: "hub.test", clientFingerprint256: new X509Certificate(clientPair.cert).fingerprint256 });
    if (relay instanceof ManagedRelayServer) relay.applyManagedTenants([managedTenant("hub.test", clientPair.cert)]);
    const peer = (protocol: string) => tlsConnect({ host: "127.0.0.1", port: relay.status.tunnelPort,
      servername: "relay.test", ca, ...clientPair, ALPNProtocols: [protocol] });
    const control = peer(POOL_CONTROL_ALPN);
    control.on("error", () => undefined);
    let ready = false;
    readFrames(control, frame => {
      if (frame.type === "ready") ready = true;
      if (frame.type === "ping") sendFrame(control, { type: "pong" });
    });
    let standby: TLSSocket | undefined, client: TLSSocket | undefined;
    try {
      await expect.poll(() => ready).toBe(true);
      standby = peer(POOL_DATA_ALPN);
      standby.on("error", () => undefined);
      const claimed = new Promise<void>(resolve => standby!.once("data", () => resolve()));
      await expect.poll(() => relay.standbyCount).toBe(1);
      client = tlsConnect({ host: "127.0.0.1", port: relay.status.publicPort, servername: "hub.test", ca });
      client.on("error", () => undefined);
      await claimed;
      await expect.poll(() => client!.closed && standby!.closed, { timeout: 12_000 }).toBe(true);
      expect(control.destroyed).toBe(false);
    } finally { client?.destroy(); standby?.destroy(); control.destroy(); await relay.close(); }
  }, 18_000,
);
