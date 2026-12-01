import { createHash, createPublicKey, randomBytes, verify, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpsServer, request as httpsRequest, type Server as HttpsServer } from "node:https";
import { connect as tcpConnect, createServer as createTcpServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { desktopTls } from "../src/hub/desktop-tls.js";
import { HubServer } from "../src/hub/server.js";
import { verifyTlsIdentity } from "../src/client-protocol/tls-identity.js";
import { connectionRoutes, multipathConfiguration } from "../client/src/connection-routes.js";
import { rememberRouteTrust, routeTrust } from "../client/src/route-trust.js";

const verifyEd25519 = (publicKey: string, signature: string, message: Uint8Array) =>
  verify(null, message, createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }), Buffer.from(signature, "base64"));
const makeNonce = () => randomBytes(32).toString("base64url");

function probeTlsIdentity(options: {
  port: number;
  servername?: string;
  ca?: string | Buffer;
  nonce: string;
}): Promise<{ status: number; body: unknown; leafSha256: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      hostname: "127.0.0.1",
      port: options.port,
      ...(options.servername ? { servername: options.servername } : {}),
      ...(options.ca ? { ca: options.ca } : {}),
      rejectUnauthorized: true,
      agent: false,
      timeout: 3000,
      path: `/api/tls-identity?nonce=${encodeURIComponent(options.nonce)}`,
    }, (res) => {
      const peer = (res.socket as TLSSocket).getPeerCertificate();
      const leafSha256 = createHash("sha256").update(peer.raw).digest("hex");
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")), leafSha256 });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end();
  });
}

describe("Mobile certificate trust across LAN control, Tailscale IP, and Lucky forwarding modes (#342)", () => {
  let root: string;
  const tailscaleIp = ["100", "64", "0", "42"].join(".");
  const luckyHost = "lucky-forward.example.org";

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "tarobird-cert-342-"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("keeps LAN control working, accepts a fresh Tailscale route with CA+SAN, and rejects manual URL edits that drop route-scoped CA", async () => {
    const tlsDir = path.join(root, "lan-and-ts");
    // Host has both LAN control (127.0.0.1) and enabled Tailscale IP in leaf SANs under one private CA.
    const tls = await desktopTls(tlsDir, ["127.0.0.1", tailscaleIp]);
    const certPem = await readFile(tls.cert, "utf8");
    const keyPem = await readFile(tls.key, "utf8");
    const caPem = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!.at(-1)!;
    const leaf = new X509Certificate(certPem);
    expect(leaf.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(leaf.checkIP(tailscaleIp)).toBe(tailscaleIp);

    const hub = await HubServer.start({ stateDir: path.join(root, "hub-lan-ts"), tls: { cert: certPem, key: keyPem } });
    try {
      const port = (hub.http.address() as { port: number }).port;
      const lanUrl = `https://127.0.0.1:${port}`;
      const tsUrl = `https://${tailscaleIp}:${port}`;
      const hubKey = hub.auth.publicKey;

      // 1. Working LAN control with route-scoped CA passes TLS + Ed25519 /api/tls-identity verification.
      const lanRoute = { name: "Direct" as const, url: lanUrl, certificateAuthority: tls.certificateAuthority };
      rememberRouteTrust([lanRoute], hubKey);
      expect(routeTrust(lanUrl, hubKey).certificateAuthority).toBe(tls.certificateAuthority);
      const lanNonce = makeNonce();
      const lanProbe = await probeTlsIdentity({ port, ca: caPem, nonce: lanNonce });
      expect(lanProbe.status).toBe(200);
      expect(verifyTlsIdentity(lanProbe.body, { publicKey: hubKey, nonce: lanNonce, certificateSha256: lanProbe.leafSha256 }, verifyEd25519)).toBeDefined();

      // 2. Manually changing the LAN address to the Tailscale IP does NOT inherit the LAN route's private CA.
      const manuallyEdited = connectionRoutes(undefined, tsUrl, [], lanRoute);
      expect(manuallyEdited[0]!.url).toBe(tsUrl);
      expect(manuallyEdited[0]!.certificateAuthority).toBeUndefined();
      rememberRouteTrust(manuallyEdited, hubKey);
      expect(routeTrust(tsUrl, hubKey)).toEqual({});
      // Without the route-scoped CA, system PKI rejects the Host's private-CA leaf certificate!
      await expect(probeTlsIdentity({ port, nonce: makeNonce() })).rejects.toThrow();

      // 3. Adding Tailscale via multipathConfiguration without a prior trusted entry for that exact URL also omits CA.
      const manualMulti = multipathConfiguration([lanRoute, { name: "Tailscale", url: tsUrl }], [], [lanRoute]);
      expect(manualMulti.routes.find((r) => r.url === lanUrl)?.certificateAuthority).toBe(tls.certificateAuthority);
      expect(manualMulti.routes.find((r) => r.url === tsUrl)?.certificateAuthority).toBeUndefined();

      // 4. Fresh Tailscale invitation carrying the route-scoped CA restores trust for the exact Tailscale origin while keeping LAN working.
      const tsInviteRoute = { name: "Tailscale" as const, url: tsUrl, certificateAuthority: tls.certificateAuthority };
      rememberRouteTrust([lanRoute, tsInviteRoute], hubKey);
      expect(routeTrust(lanUrl, hubKey).certificateAuthority).toBe(tls.certificateAuthority);
      expect(routeTrust(tsUrl, hubKey).certificateAuthority).toBe(tls.certificateAuthority);
    } finally {
      await hub.close();
    }
  });

  it("separates Lucky TCP/TLS passthrough vs Lucky TLS termination and rejects mismatched SANs, alternate leaves, and plain HTTP forwarding", async () => {
    // Hub has a LAN-only certificate (no Lucky domain SAN) + a second Hub leaf with Lucky DNS SAN.
    const lanOnlyTls = await desktopTls(path.join(root, "hub-lan-only"), ["127.0.0.1"]);
    const lanOnlyCert = await readFile(lanOnlyTls.cert, "utf8");
    const lanOnlyKey = await readFile(lanOnlyTls.key, "utf8");
    const lanOnlyCa = lanOnlyCert.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!.at(-1)!;

    // Separate CA + leaf simulating Lucky terminating TLS with its own ACME/self-signed certificate for luckyHost.
    const luckyEdgeTls = await desktopTls(path.join(root, "lucky-edge"), [luckyHost]);
    const luckyEdgeCert = await readFile(luckyEdgeTls.cert, "utf8");
    const luckyEdgeKey = await readFile(luckyEdgeTls.key, "utf8");
    const luckyEdgeCa = luckyEdgeCert.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!.at(-1)!;

    const hub = await HubServer.start({ stateDir: path.join(root, "hub-lucky"), tls: { cert: lanOnlyCert, key: lanOnlyKey } });
    const hubTlsPort = (hub.http.address() as { port: number }).port;

    // A. Lucky TCP/TLS passthrough forwarder -> forwards raw TLS bytes directly to Hub TLS listener.
    const passthroughSockets = new Set<Socket>();
    const passthrough = createTcpServer((client) => {
      const upstream = tcpConnect(hubTlsPort, "127.0.0.1");
      for (const s of [client, upstream]) {
        passthroughSockets.add(s);
        s.on("close", () => passthroughSockets.delete(s));
        s.on("error", () => { client.destroy(); upstream.destroy(); });
      }
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => passthrough.listen(0, "127.0.0.1", resolve));
    const passthroughPort = (passthrough.address() as { port: number }).port;

    // B. Lucky HTTPS TLS-terminating reverse proxy -> terminates TLS with luckyEdgeCert, proxies to Hub TLS.
    const terminatingToTls: HttpsServer = createHttpsServer({ cert: luckyEdgeCert, key: luckyEdgeKey }, (req, res) => {
      const upstream = httpsRequest({
        hostname: "127.0.0.1",
        port: hubTlsPort,
        ca: lanOnlyCa,
        rejectUnauthorized: true,
        agent: false,
        path: req.url,
      }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on("error", () => { res.writeHead(502); res.end(); });
      upstream.end();
    });
    await new Promise<void>((resolve) => terminatingToTls.listen(0, "127.0.0.1", resolve));
    const terminatingTlsPort = (terminatingToTls.address() as { port: number }).port;

    try {
      // 1. Lucky passthrough to a LAN-only Hub cert fails system trust (missing route CA) AND fails SAN even when route CA is trusted!
      await expect(probeTlsIdentity({ port: passthroughPort, servername: luckyHost, nonce: makeNonce() })).rejects.toThrow();
      await expect(probeTlsIdentity({ port: passthroughPort, servername: luckyHost, ca: lanOnlyCa, nonce: makeNonce() })).rejects.toThrow();

      // 2. Lucky TLS termination with its own cert: even when the phone trusts Lucky's CA (simulating a public ACME cert),
      // /api/tls-identity fails tls_identity_mismatch because Hub signed Hub's leaf while the phone observed Lucky's leaf!
      const termNonce = makeNonce();
      const termProbe = await probeTlsIdentity({ port: terminatingTlsPort, servername: luckyHost, ca: luckyEdgeCa, nonce: termNonce });
      expect(termProbe.status).toBe(200);
      expect(() => verifyTlsIdentity(
        termProbe.body,
        { publicKey: hub.auth.publicKey, nonce: termNonce, certificateSha256: termProbe.leafSha256 },
        verifyEd25519,
      )).toThrow("tls_identity_mismatch");

      // 3. Lucky TLS termination forwarding to Hub's plain loopback HTTP is rejected with 426 tls_required on /api/tls-identity.
      const plainRes = await fetch(`${hub.instanceUrl}/api/tls-identity?nonce=${encodeURIComponent(makeNonce())}`, {
        headers: { "X-Forwarded-Proto": "https" },
      });
      expect(plainRes.status).toBe(426);
      expect(await plainRes.json()).toEqual({ error: "tls_required" });

      // 4. Control: working LAN direct route to the same Hub still passes cleanly!
      const controlNonce = makeNonce();
      const lanControl = await probeTlsIdentity({ port: hubTlsPort, ca: lanOnlyCa, nonce: controlNonce });
      expect(lanControl.status).toBe(200);
      expect(verifyTlsIdentity(
        lanControl.body,
        { publicKey: hub.auth.publicKey, nonce: controlNonce, certificateSha256: lanControl.leafSha256 },
        verifyEd25519,
      )).toBeDefined();
    } finally {
      for (const s of passthroughSockets) s.destroy();
      await new Promise<void>((resolve) => passthrough.close(() => resolve()));
      await new Promise<void>((resolve) => terminatingToTls.close(() => resolve()));
      await hub.close();
    }
  });
});
