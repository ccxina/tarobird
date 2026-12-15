import "reflect-metadata";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, webcrypto, X509Certificate } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { BasicConstraintsExtension, ExtendedKeyUsageExtension, KeyUsageFlags, KeyUsagesExtension, SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopTls } from "../src/hub/desktop-tls.js";
import * as desktopTlsModule from "../src/hub/desktop-tls.js";
import {
  RouteSelfCheckError,
  selfCheckNetworkRoute,
  verifyNetworkRoute,
} from "../src/hub/desktop-network.js";
import * as desktopNetwork from "../src/hub/desktop-network.js";
import * as tailscaleServe from "../src/hub/tailscale-serve.js";
import {
  TAILSCALE_SERVE_STATUS_ARGS,
  extractServeHostPort,
  inspectTailscaleServePorts,
  parseTailscaleServePorts,
} from "../src/hub/tailscale-serve.js";
import { desktopHost } from "../src/hub/desktop.js";
import { HubServer } from "../src/hub/server.js";
import { deviceProof } from "../src/hub/auth.js";
import { hostRouteSelfCheckCautionMessage, hostRouteSelfCheckConflictMessage } from "../src/hub/route-self-check-messages.js";
import {
  HOST_ROUTE_SELF_CHECK_CAPABILITY,
  HOST_ROUTE_SELF_CHECK_PATH,
  hostRouteSelfCheckViewSchema,
  type HostRouteSelfCheckReason,
} from "../src/client-protocol/host-routes.js";
import { SERVER_CAPABILITIES } from "../src/client-protocol/index.js";
import * as service from "../src/hub/service.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { HostNetwork } from "../src/host-cli/network-cli.js";
import * as setup from "../src/host-cli/setup.js";
import * as runtime from "../src/host-cli/update.js";
import * as guard from "../src/host-cli/schema-guard.js";
import { initializeHost } from "../src/host-cli/setup.js";
import { setLocale } from "../client/src/i18n.js";
import {
  parseDesktopHostTlsConflict,
  routeSelfCheckCautionMessage,
  routeSelfCheckConflictMessage,
} from "../client/src/route-self-check.js";
import { diagnoseRouteFailures, routeDiagnosisMessage } from "../client/src/route-diagnostics.js";

const subtleCrypto = webcrypto as unknown as Crypto;
const ECDSA = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const SERVER_AUTH_EKU = ["1", "3", "6", "1", "5", "5", "7", "3", "1"].join(".");
const TS_NET_DOMAIN = ["demo-host", "example-tailnet", "ts", "net"].join(".");
const TS_IPV4 = "100.64.0.1";
const TS_IPV6 = "fd7a:115c:a1e0::1";

function pemFromDer(type: string, bytes: ArrayBuffer): string {
  const b64 = Buffer.from(bytes).toString("base64").match(/.{1,64}/g)!.join("\n");
  return `-----BEGIN ${type}-----\n${b64}\n-----END ${type}-----\n`;
}

async function generateForeignCert(options: {
  caCn: string;
  leafCn: string;
  sanEntries: Array<{ type: "dns" | "ip"; value: string }>;
  notBeforeMs?: number;
  notAfterMs?: number;
}): Promise<{ certPem: string; keyPem: string; caDerBase64: string }> {
  const now = Date.now();
  const caKeys = await subtleCrypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]) as CryptoKeyPair;
  const caCert = await X509CertificateGenerator.createSelfSigned({
    name: `CN=${options.caCn}`,
    serialNumber: randomBytes(16).toString("hex"),
    notBefore: new Date(now - 365 * 86_400_000),
    notAfter: new Date(now + 365 * 86_400_000),
    keys: caKeys,
    signingAlgorithm: ECDSA,
    extensions: [
      new BasicConstraintsExtension(true, 0, true),
      new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true),
    ],
  }, subtleCrypto);
  const leafKeys = await subtleCrypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]) as CryptoKeyPair;
  const leafCert = await X509CertificateGenerator.create({
    subject: `CN=${options.leafCn}`,
    issuer: `CN=${options.caCn}`,
    publicKey: leafKeys.publicKey,
    signingKey: caKeys.privateKey,
    signingAlgorithm: ECDSA,
    serialNumber: randomBytes(16).toString("hex"),
    notBefore: new Date(options.notBeforeMs ?? now - 60_000),
    notAfter: new Date(options.notAfterMs ?? now + 30 * 86_400_000),
    extensions: [
      new BasicConstraintsExtension(false, undefined, true),
      new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
      new ExtendedKeyUsageExtension([SERVER_AUTH_EKU]),
      new SubjectAlternativeNameExtension(options.sanEntries),
    ],
  }, subtleCrypto);
  const certPem = leafCert.toString("pem") + "\n" + caCert.toString("pem");
  const keyPem = pemFromDer("PRIVATE KEY", await subtleCrypto.subtle.exportKey("pkcs8", leafKeys.privateKey));
  const caDerBase64 = new X509Certificate(caCert.toString("pem")).raw.toString("base64");
  return { certPem, keyPem, caDerBase64 };
}

async function freeUnusedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as net.AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function enrollOwner(hub: HubServer, id = "owner_dev", userId = "owner"): Promise<Record<string, string>> {
  const keys = generateKeyPairSync("ed25519");
  const paired = await hub.auth.pair({
    deviceId: id,
    name: id,
    platform: "web",
    publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  }, "fixture");
  await hub.auth.approve(paired.code, "local-owner", userId);
  const nonce = randomBytes(32).toString("base64url");
  const challenge = await hub.auth.challenge(id, id, nonce, "fixture");
  const session = await hub.auth.authenticate(
    id,
    sign(null, deviceProof(id, challenge.nonce, nonce), keys.privateKey).toString("base64"),
  );
  return { Authorization: `Bearer ${session.token}` };
}

const prevDocument = (globalThis as { document?: unknown }).document;
let root: string;

beforeAll(async () => {
  if (!prevDocument) (globalThis as { document?: unknown }).document = { documentElement: { lang: "zh-CN" } };
  root = await mkdtemp(path.join(os.tmpdir(), "tb-ts-selfcheck-"));
});

afterAll(async () => {
  setLocale("zh");
  if (!prevDocument) delete (globalThis as { document?: unknown }).document;
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  // Never reach the test machine's real `tailscale` CLI: Tailscale routes see a
  // missing CLI unless a test injects its own inspector or explicitly opts in.
  vi.spyOn(tailscaleServe, "inspectTailscaleServePorts").mockResolvedValue({ available: false, reason: "missing" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("pre-QR Host route TLS self-check (#756)", () => {
  it("passes cleanly against a matching Host private-CA HubServer and catches leaf fingerprint mismatch", async () => {
    const tlsFiles = await desktopTls(path.join(root, "healthy-tls"), ["127.0.0.1", TS_IPV4]);
    const cert = await readFile(tlsFiles.cert);
    const key = await readFile(tlsFiles.key);
    const leafSha = createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
    const hub = await HubServer.start({ stateDir: path.join(root, "healthy-hub"), tls: { cert, key } });
    try {
      const port = (hub.http.address() as net.AddressInfo).port;
      const url = `https://127.0.0.1:${port}`;
      const ok = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: tlsFiles.certificateAuthority,
        publicKey: hub.auth.publicKey,
        expectedLeafSha256: leafSha,
      });
      expect(ok).toEqual({ url, name: "Tailscale", port, ok: true, reason: "ok", conflict: false });
      await expect(verifyNetworkRoute(url, tlsFiles.certificateAuthority, hub.auth.publicKey)).resolves.toBeUndefined();

      const leafMismatch = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: tlsFiles.certificateAuthority,
        publicKey: hub.auth.publicKey,
        expectedLeafSha256: "0".repeat(64),
      });
      expect(leafMismatch).toEqual({ url, name: "Tailscale", port, ok: false, reason: "host_ca_mismatch", conflict: true });
    } finally {
      await hub.close();
    }
  });

  it("detects a foreign *.ts.net TLS server (simulated Tailscale Serve) before QR issuance", async () => {
    const hostTls = await desktopTls(path.join(root, "host-vs-serve"), ["127.0.0.1", TS_IPV4]);
    const serveCert = await generateForeignCert({
      caCn: "Simulated Public ACME CA",
      leafCn: TS_NET_DOMAIN,
      sanEntries: [{ type: "dns", value: TS_NET_DOMAIN }],
    });
    const fakeServe = https.createServer({ cert: serveCert.certPem, key: serveCert.keyPem }, (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("tailscale serve proxy");
    });
    await new Promise<void>((resolve) => fakeServe.listen(0, "127.0.0.1", resolve));
    const port = (fakeServe.address() as net.AddressInfo).port;
    const url = `https://127.0.0.1:${port}`;
    const fakeHubKey = `MCowBQYDK2VwAyEA${"a".repeat(44)}`;
    try {
      const check = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: fakeHubKey,
      });
      expect(check).toEqual({
        url,
        name: "Tailscale",
        port,
        ok: false,
        reason: "tailscale_serve_conflict",
        conflict: true,
      });
      const err = await verifyNetworkRoute(url, hostTls.certificateAuthority, fakeHubKey).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(RouteSelfCheckError);
      expect((err as RouteSelfCheckError).code).toBe("desktop_host_tailscale_serve_conflict");
      expect((err as RouteSelfCheckError).check).toMatchObject({ reason: "tailscale_serve_conflict", conflict: true, port });
    } finally {
      await new Promise<void>((resolve) => fakeServe.close(() => resolve()));
    }
  });

  it("distinguishes generic foreign HTTPS certs, rotated Host CA, wrong Host identity, SAN mismatch, and plain HTTP services", async () => {
    const hostTls = await desktopTls(path.join(root, "host-primary"), ["127.0.0.1"]);
    const rotatedHostTls = await desktopTls(path.join(root, "host-rotated"), ["127.0.0.1"]);
    const wrongSanTls = await desktopTls(path.join(root, "host-wrong-san"), [TS_IPV4]);
    const otherServiceCert = await generateForeignCert({
      caCn: "Example Reverse Proxy CA",
      leafCn: "proxy.example.test",
      sanEntries: [{ type: "ip", value: "127.0.0.1" }],
    });
    const expectedKey = `MCowBQYDK2VwAyEA${"k".repeat(44)}`;

    const otherHttps = https.createServer({ cert: otherServiceCert.certPem, key: otherServiceCert.keyPem }, (_req, res) => {
      res.writeHead(200); res.end("other");
    });
    const wrongSanServer = https.createServer({ cert: await readFile(wrongSanTls.cert), key: await readFile(wrongSanTls.key) }, (_req, res) => {
      res.writeHead(200); res.end("wrong san");
    });
    const plainHttp = http.createServer((_req, res) => {
      res.writeHead(200); res.end("plain http");
    });
    const rotatedHub = await HubServer.start({
      stateDir: path.join(root, "hub-rotated"),
      tls: { cert: await readFile(rotatedHostTls.cert), key: await readFile(rotatedHostTls.key) },
    });
    const sameCaOtherHub = await HubServer.start({
      stateDir: path.join(root, "hub-same-ca-other"),
      tls: { cert: await readFile(hostTls.cert), key: await readFile(hostTls.key) },
    });

    await Promise.all([
      new Promise<void>((r) => otherHttps.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => wrongSanServer.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => plainHttp.listen(0, "127.0.0.1", r)),
    ]);

    try {
      const otherPort = (otherHttps.address() as net.AddressInfo).port;
      expect(await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${otherPort}`,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: expectedKey,
      })).toMatchObject({ ok: false, reason: "foreign_certificate", conflict: true, port: otherPort });

      const rotatedPort = (rotatedHub.http.address() as net.AddressInfo).port;
      expect(await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${rotatedPort}`,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: expectedKey,
      })).toMatchObject({ ok: false, reason: "host_ca_mismatch", conflict: true, port: rotatedPort });

      const sameCaPort = (sameCaOtherHub.http.address() as net.AddressInfo).port;
      expect(await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${sameCaPort}`,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: expectedKey,
      })).toMatchObject({ ok: false, reason: "wrong_host_identity", conflict: true, port: sameCaPort });

      const wrongSanPort = (wrongSanServer.address() as net.AddressInfo).port;
      expect(await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${wrongSanPort}`,
        name: "Tailscale",
        certificateAuthority: wrongSanTls.certificateAuthority,
        publicKey: expectedKey,
      })).toMatchObject({ ok: false, reason: "certificate_san_mismatch", conflict: true, port: wrongSanPort });

      const plainPort = (plainHttp.address() as net.AddressInfo).port;
      expect(await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${plainPort}`,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: expectedKey,
      })).toMatchObject({ ok: false, reason: "unexpected_service", conflict: true, port: plainPort });
    } finally {
      await Promise.all([
        new Promise<void>((r) => otherHttps.close(() => r())),
        new Promise<void>((r) => wrongSanServer.close(() => r())),
        new Promise<void>((r) => plainHttp.close(() => r())),
        rotatedHub.close(),
        sameCaOtherHub.close(),
      ]);
    }
  });

  it("catches expired leaf certificates under expected CA and SNI-strict TLS alerts, and supports IPv6 URLs", async () => {
    const expired = await generateForeignCert({
      caCn: "TaroBot private host CA",
      leafCn: "TaroBot host",
      sanEntries: [{ type: "ip", value: "127.0.0.1" }],
      notBeforeMs: Date.now() - 10 * 86_400_000,
      notAfterMs: Date.now() - 86_400_000,
    });
    const expiredServer = https.createServer({ cert: expired.certPem, key: expired.keyPem }, (_req, res) => {
      res.writeHead(200); res.end("expired");
    });
    const sniStrictServer = https.createServer({
      SNICallback: (_servername, cb) => cb(new Error("unrecognized_sni")),
    }, (_req, res) => {
      res.writeHead(200); res.end("sni");
    });
    await Promise.all([
      new Promise<void>((r) => expiredServer.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => sniStrictServer.listen(0, "127.0.0.1", r)),
    ]);
    const key = `MCowBQYDK2VwAyEA${"x".repeat(44)}`;
    try {
      const expPort = (expiredServer.address() as net.AddressInfo).port;
      expect(await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${expPort}`,
        name: "Tailscale",
        certificateAuthority: expired.caDerBase64,
        publicKey: key,
      })).toMatchObject({ ok: false, reason: "certificate_expired", conflict: true, port: expPort });

      const sniPort = (sniStrictServer.address() as net.AddressInfo).port;
      expect(await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${sniPort}`,
        name: "Tailscale",
        certificateAuthority: expired.caDerBase64,
        publicKey: key,
      })).toMatchObject({ ok: false, reason: "foreign_certificate", conflict: true, port: sniPort });

      if (Object.values(os.networkInterfaces()).flat().some((a) => a?.address === "::1")) {
        const ipv6Tls = await desktopTls(path.join(root, "ipv6-tls"), ["::1"]);
        const ipv6Hub = await HubServer.start({
          stateDir: path.join(root, "ipv6-hub"),
          host: "::1",
          tls: { cert: await readFile(ipv6Tls.cert), key: await readFile(ipv6Tls.key) },
        });
        try {
          const ipv6Port = (ipv6Hub.http.address() as net.AddressInfo).port;
          expect(await selfCheckNetworkRoute({
            url: `https://[::1]:${ipv6Port}`,
            name: "Tailscale",
            certificateAuthority: ipv6Tls.certificateAuthority,
            publicKey: ipv6Hub.auth.publicKey,
          })).toEqual({
            url: `https://[::1]:${ipv6Port}`,
            name: "Tailscale",
            port: ipv6Port,
            ok: true,
            reason: "ok",
            conflict: false,
          });
        } finally {
          await ipv6Hub.close();
        }
      }
    } finally {
      await Promise.all([
        new Promise<void>((r) => expiredServer.close(() => r())),
        new Promise<void>((r) => sniStrictServer.close(() => r())),
      ]);
    }
  });

  it("classifies oversized /health responses (>16 KiB) as unexpected_service conflict while preserving leaf fingerprint check", async () => {
    const hostTls = await desktopTls(path.join(root, "oversized-health-tls"), ["127.0.0.1"]);
    const cert = await readFile(hostTls.cert);
    const key = await readFile(hostTls.key);
    const expectedKey = `MCowBQYDK2VwAyEA${"o".repeat(44)}`;
    const oversizedServer = https.createServer({ cert, key }, (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, publicKey: expectedKey, padding: "x".repeat(24_000) }));
    });
    await new Promise<void>((resolve) => oversizedServer.listen(0, "127.0.0.1", resolve));
    const port = (oversizedServer.address() as net.AddressInfo).port;
    const url = `https://127.0.0.1:${port}`;
    try {
      const check = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: expectedKey,
      });
      expect(check).toEqual({
        url,
        name: "Tailscale",
        port,
        ok: false,
        reason: "unexpected_service",
        conflict: true,
      });

      const leafMismatch = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: expectedKey,
        expectedLeafSha256: "0".repeat(64),
      });
      expect(leafMismatch).toEqual({
        url,
        name: "Tailscale",
        port,
        ok: false,
        reason: "host_ca_mismatch",
        conflict: true,
      });

      const err = await verifyNetworkRoute(url, hostTls.certificateAuthority, expectedKey).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(RouteSelfCheckError);
      expect((err as RouteSelfCheckError).code).toBe("desktop_host_tls_unexpected_service");
    } finally {
      await new Promise<void>((resolve) => oversizedServer.close(() => resolve()));
    }
  });

  it("classifies OpenSSL 3 fatal TLS alerts (42 bad_certificate, 116 certificate_required) as foreign_certificate conflict", async () => {
    const hostTls = await desktopTls(path.join(root, "openssl3-alerts-tls"), ["127.0.0.1"]);
    const expectedKey = `MCowBQYDK2VwAyEA${"m".repeat(44)}`;

    for (const alertCode of [42, 116] as const) {
      const alertServer = net.createServer((socket) => {
        socket.once("data", () => {
          // TLS 1.2 fatal alert record: type=21(alert), version=0x0303, len=2, level=2(fatal), desc=alertCode
          socket.write(Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, alertCode]));
          socket.end();
        });
      });
      await new Promise<void>((resolve) => alertServer.listen(0, "127.0.0.1", resolve));
      const port = (alertServer.address() as net.AddressInfo).port;
      const url = `https://127.0.0.1:${port}`;
      try {
        const result = await selfCheckNetworkRoute({
          url,
          name: "Tailscale",
          certificateAuthority: hostTls.certificateAuthority,
          publicKey: expectedKey,
        });
        expect(result).toEqual({
          url,
          name: "Tailscale",
          port,
          ok: false,
          reason: "foreign_certificate",
          conflict: true,
        });
      } finally {
        await new Promise<void>((resolve) => alertServer.close(() => resolve()));
      }
    }
  });

  it("does not emit uncaught error events when peer inspection TLSSocket emits multiple errors during teardown", async () => {
    const hostTls = await desktopTls(path.join(root, "multi-error-tls"), ["127.0.0.1"]);
    const foreign = await generateForeignCert({
      caCn: "Foreign Unrelated CA",
      leafCn: "foreign.example.test",
      sanEntries: [{ type: "ip", value: "127.0.0.1" }],
    });
    const server = https.createServer({ cert: foreign.certPem, key: foreign.keyPem }, (_req, res) => {
      res.writeHead(200); res.end("foreign");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const url = `https://127.0.0.1:${port}`;
    const expectedKey = `MCowBQYDK2VwAyEA${"e".repeat(44)}`;
    try {
      const originalConnect = tls.connect;
      vi.spyOn(tls, "connect").mockImplementation(((...args: unknown[]) => {
        const opts = args[0] as tls.ConnectionOptions | undefined;
        // Intercept only inspectPeerCertificate's rejectUnauthorized: false probe.
        if (opts && opts.rejectUnauthorized === false) {
          const fakeSocket = Object.assign(new EventEmitter(), {
            destroy() { return this; },
          });
          queueMicrotask(() => {
            fakeSocket.emit("error", Object.assign(new Error("ssl handshake error"), { code: "EPROTO" }));
            fakeSocket.emit("error", Object.assign(new Error("connection reset"), { code: "ECONNRESET" }));
          });
          return fakeSocket as unknown as tls.TLSSocket;
        }
        return (originalConnect as (...a: unknown[]) => tls.TLSSocket)(...args);
      }) as typeof tls.connect);

      const result = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: expectedKey,
      });
      expect(result).toEqual({
        url,
        name: "Tailscale",
        port,
        ok: false,
        reason: "foreign_certificate",
        conflict: true,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails safely and within budget on connection refused or blackholed/timed-out endpoints", async () => {
    const hostTls = await desktopTls(path.join(root, "host-timeout"), ["127.0.0.1"]);
    const key = `MCowBQYDK2VwAyEA${"t".repeat(44)}`;

    const closedPort = await freeUnusedPort();
    const refused = await selfCheckNetworkRoute({
      url: `https://127.0.0.1:${closedPort}`,
      name: "Tailscale",
      certificateAuthority: hostTls.certificateAuthority,
      publicKey: key,
      timeoutMs: 1000,
    });
    expect(refused).toEqual({
      url: `https://127.0.0.1:${closedPort}`,
      name: "Tailscale",
      port: closedPort,
      ok: false,
      reason: "connection_refused",
      conflict: false,
    });

    // Blackhole TCP server: accepts socket and never responds to TLS ClientHello.
    const sockets = new Set<net.Socket>();
    const blackhole = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
    const blackholePort = (blackhole.address() as net.AddressInfo).port;
    try {
      const started = performance.now();
      const timedOut = await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${blackholePort}`,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: key,
        timeoutMs: 350,
      });
      const elapsed = performance.now() - started;
      expect(timedOut).toEqual({
        url: `https://127.0.0.1:${blackholePort}`,
        name: "Tailscale",
        port: blackholePort,
        ok: false,
        reason: "timeout",
        conflict: false,
      });
      expect(elapsed).toBeLessThan(2000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => blackhole.close(() => resolve()));
    }
  });
});

describe("Hub self-check endpoint, desktopHost conflict propagation, and CLI pre-QR gate", () => {
  it("exposes owner-only GET /api/network/host-routes/self-check with real TLS checks and blocks SSRF", async () => {
    expect(SERVER_CAPABILITIES).toContain(HOST_ROUTE_SELF_CHECK_CAPABILITY);
    const hostTls = await desktopTls(path.join(root, "endpoint-host-tls"), ["127.0.0.1", TS_IPV4]);
    const serveCert = await generateForeignCert({
      caCn: "Simulated Public ACME CA",
      leafCn: TS_NET_DOMAIN,
      sanEntries: [{ type: "dns", value: TS_NET_DOMAIN }],
    });
    const fakeServe = https.createServer({ cert: serveCert.certPem, key: serveCert.keyPem }, (_req, res) => {
      res.writeHead(200); res.end("serve");
    });
    await new Promise<void>((resolve) => fakeServe.listen(0, "127.0.0.1", resolve));
    const servePort = (fakeServe.address() as net.AddressInfo).port;

    const probedUrls: string[] = [];
    const hub = await HubServer.start({
      stateDir: path.join(root, "endpoint-hub"),
      selfCheckRoute: async (options) => {
        probedUrls.push(options.url);
        // Redirect synthetic Tailscale IP to our real ephemeral Tailscale Serve fixture.
        const redirected = await selfCheckNetworkRoute({
          ...options,
          url: `https://127.0.0.1:${servePort}`,
        });
        return { ...redirected, url: options.url, port: Number(new URL(options.url).port) };
      },
    });
    try {
      const tsUrl = `https://${TS_IPV4}:24567`;
      await hub.network.replaceManagedRoutes([], [{ name: "Tailscale", url: tsUrl, certificateAuthority: hostTls.certificateAuthority }]);

      // Unauthenticated -> 401
      expect((await fetch(hub.url + HOST_ROUTE_SELF_CHECK_PATH)).status).toBe(401);

      const owner = await enrollOwner(hub);
      await hub.store.db.run("INSERT INTO users VALUES('member','Member','member')");
      const member = await enrollOwner(hub, "member_dev", "member");
      // Non-owner -> 403
      expect((await fetch(hub.url + HOST_ROUTE_SELF_CHECK_PATH, { headers: member })).status).toBe(403);

      // Owner -> 200 with structured Tailscale Serve conflict
      const res = await fetch(hub.url + HOST_ROUTE_SELF_CHECK_PATH, { headers: owner });
      expect(res.status).toBe(200);
      const view = hostRouteSelfCheckViewSchema.parse(await res.json());
      expect(view.hostPublicKey).toBe(hub.auth.publicKey);
      expect(view.results).toEqual([{
        url: tsUrl,
        name: "Tailscale",
        port: 24567,
        ok: false,
        reason: "tailscale_serve_conflict",
        conflict: true,
      }]);

      // Arbitrary caller URL is never probed (SSRF protection)
      probedUrls.length = 0;
      const ssrf = await fetch(`${hub.url}${HOST_ROUTE_SELF_CHECK_PATH}?url=${encodeURIComponent("https://example.org:443")}`, { headers: owner });
      expect(ssrf.status).toBe(200);
      expect(hostRouteSelfCheckViewSchema.parse(await ssrf.json()).results).toEqual([]);
      expect(probedUrls).toEqual([]);

      // Revoked owner -> 401
      await hub.auth.revoke("owner_dev", "local-owner");
      expect((await fetch(hub.url + HOST_ROUTE_SELF_CHECK_PATH, { headers: owner })).status).toBe(401);
    } finally {
      await new Promise<void>((resolve) => fakeServe.close(() => resolve()));
      await hub.close();
    }
  });

  it("propagates TLS conflict from desktopHost('tailscale') and reports partial conflicts when another address works", async () => {
    const dir = await mkdtemp(path.join(root, "desktop-conflict-"));
    const key = `MCowBQYDK2VwAyEA${"d".repeat(44)}`;
    vi.spyOn(service, "inspectHubService").mockResolvedValue({ running: false } as never);
    await initializeHost(dir, "Conflict Host");
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 8788, instancePort: 8789 }));
    vi.spyOn(service, "inspectHubService").mockResolvedValue({ running: true, publicKey: key } as never);
    vi.spyOn(service, "hubServiceCommand").mockResolvedValue(undefined as never);
    vi.spyOn(desktopNetwork, "freeDesktopPort").mockResolvedValue(24567);
    vi.spyOn(desktopTlsModule, "desktopLanAddresses").mockReturnValue([]);
    vi.spyOn(desktopTlsModule, "desktopTailscaleAddresses").mockReturnValue([TS_IPV4, TS_IPV6]);

    const ipv4Conflict = {
      url: `https://${TS_IPV4}:24567`,
      name: "Tailscale" as const,
      port: 24567,
      ok: false,
      reason: "tailscale_serve_conflict" as const,
      conflict: true,
    };
    const verifySpy = vi.spyOn(desktopNetwork, "verifyNetworkRoute").mockImplementation(async (url) => {
      if (url === ipv4Conflict.url) throw new RouteSelfCheckError(ipv4Conflict);
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    });

    // When all candidates fail and IPv4 had a Tailscale Serve conflict, surface that conflict instead of generic not_listening.
    const err = await desktopHost("tailscale", dir, "unused").then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RouteSelfCheckError);
    expect((err as RouteSelfCheckError).code).toBe("desktop_host_tailscale_serve_conflict");
    expect((err as RouteSelfCheckError).check).toEqual(ipv4Conflict);

    // When IPv4 has a conflict while IPv6 succeeds, return IPv6 route plus routeConflicts metadata.
    verifySpy.mockImplementation(async (url) => {
      if (url === ipv4Conflict.url) throw new RouteSelfCheckError(ipv4Conflict);
    });
    const partial = await desktopHost("tailscale", dir, "unused");
    if (!("routes" in partial)) throw new Error("expected routes");
    expect(partial.routes.map((r) => r.url)).toEqual([`https://[${TS_IPV6}]:24567`]);
    expect(partial.unavailableRouteCount).toBe(1);
    expect("routeConflicts" in partial ? partial.routeConflicts : undefined).toEqual([ipv4Conflict]);
  });

  it("blocks CLI `tarobot pair` before minting an invite on foreign cert conflict, and fails safely on timeout", async () => {
    const dir = await mkdtemp(path.join(root, "cli-pair-selfcheck-"));
    const key = "A".repeat(59) + "=";
    const tsUrl = `https://${TS_IPV4}:24567`;
    const route = { name: "Tailscale" as const, url: tsUrl, certificateAuthority: "A".repeat(120) };
    vi.spyOn(setup, "requireInitialized").mockResolvedValue(undefined as never);
    vi.spyOn(setup, "readHostProfile").mockResolvedValue({ name: "CLI Fixture", revision: 0 });
    vi.spyOn(runtime, "resolveHostRuntime").mockResolvedValue({ entrypoint: "/fixture/dist/src/index.js", executable: process.execPath } as never);
    vi.spyOn(guard, "assertHostRuntimeCompatible").mockResolvedValue({ schema: 29, minHubSchema: 1, maxHubSchema: 29, writeHubSchema: 29 });
    let activeDrainId: string | undefined;
    vi.spyOn(service, "inspectHubService").mockImplementation(async (_directory, action, payload) => {
      if (action === "drain") activeDrainId = (payload as { drainId?: string } | undefined)?.drainId;
      if (action === "drain-cancel") activeDrainId = undefined;
      return {
        running: true,
        pid: process.pid,
        publicKey: key,
        url: "http://127.0.0.1:8788",
        version: "1.9.0",
        drained: true,
        draining: !!activeDrainId,
        ...(activeDrainId ? { drainId: activeDrainId } : {}),
        controlCapabilities: ["drain-renew", "drained-stop"],
      } as never;
    });
    vi.spyOn(HostNetwork.prototype, "view").mockResolvedValue({ host: { routes: [route] } } as never);
    const inviteRequest = vi.fn(async () => ({ id: "i".repeat(22), invite: "t".repeat(43), expiresAt: Date.now() + 300_000, serverTime: Date.now() }));
    vi.spyOn(LocalHostClient, "connect").mockResolvedValue({
      request: inviteRequest,
      supports: (cap: string) => cap === "pairing-invites.v1",
      close: vi.fn(),
    } as never);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Conflict detected -> blocks BEFORE minting pairing invite!
    const selfCheckSpy = vi.spyOn(desktopNetwork, "selfCheckNetworkRoute").mockResolvedValueOnce({
      url: tsUrl,
      name: "Tailscale",
      port: 24567,
      ok: false,
      reason: "tailscale_serve_conflict",
      conflict: true,
    });
    await expect(runHostCli(["pair", "--state-dir", dir, "--json"])).rejects.toThrow(/24567/);
    expect(inviteRequest).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();

    // 2. Timeout (no conflict) -> fails safely without hanging or blocking QR creation.
    selfCheckSpy.mockResolvedValueOnce({
      url: tsUrl,
      name: "Tailscale",
      port: 24567,
      ok: false,
      reason: "timeout",
      conflict: false,
    });
    await runHostCli(["pair", "--state-dir", dir]);
    expect(inviteRequest).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls.flat().join("\n")).toContain("24567");

    // 3. `tarobot pair --tailscale` formats RouteSelfCheckError into actionable localized copy (not raw code).
    const tsDir = await mkdtemp(path.join(root, "cli-pair-ts-conflict-"));
    const tsTls = await desktopTls(tsDir, [TS_IPV4]);
    await writeFile(path.join(tsDir, "config.json"), JSON.stringify({
      host: "127.0.0.1",
      port: 8788,
      instancePort: 8789,
      tlsListeners: [{ host: TS_IPV4, exposure: "private", port: 24567, tls: { cert: tsTls.cert, key: tsTls.key } }],
    }));
    vi.spyOn(desktopTlsModule, "desktopLanAddresses").mockReturnValue([]);
    vi.spyOn(desktopTlsModule, "desktopTailscaleAddresses").mockReturnValue([TS_IPV4]);
    vi.spyOn(service, "hubServiceCommand").mockResolvedValue(undefined as never);
    vi.spyOn(desktopNetwork, "freeDesktopPort").mockResolvedValue(24567);
    vi.spyOn(desktopNetwork, "verifyNetworkRoute").mockRejectedValueOnce(new RouteSelfCheckError({
      url: tsUrl,
      name: "Tailscale",
      port: 24567,
      ok: false,
      reason: "tailscale_serve_conflict",
      conflict: true,
    }));
    const prevLang = process.env.LANG;
    process.env.LANG = "en_US.UTF-8";
    try {
      const msg = await runHostCli(["pair", "--tailscale", "--state-dir", tsDir, "--json"]).then(() => "", (e: Error) => e.message);
      expect(msg).toContain("24567");
      expect(msg).toContain("Tailscale Serve");
      expect(msg).toContain("--new-port");
      expect(msg).not.toContain("desktop-network-port.json");
      expect(msg).not.toContain("desktop_host_tailscale_serve_conflict");
    } finally {
      if (prevLang === undefined) delete process.env.LANG;
      else process.env.LANG = prevLang;
    }
  });

  it("re-allocates a genuinely different free port via documented `tarobot pair --tailscale --new-port` without silently rotating saved ports", async () => {
    // 1. Real socket exclusion test for freeDesktopPort
    const firstLoopbackPort = await desktopNetwork.freeDesktopPort(["127.0.0.1"]);
    const secondLoopbackPort = await desktopNetwork.freeDesktopPort(["127.0.0.1"], new Set([firstLoopbackPort]));
    expect(secondLoopbackPort).not.toBe(firstLoopbackPort);

    // 2. End-to-end CLI recovery path: config.json + desktop-network-port.json pinned to conflicting port 24567
    const dir = await mkdtemp(path.join(root, "cli-pair-new-port-"));
    const key = "B".repeat(59) + "=";
    await initializeHost(dir, "Port Recovery Host");
    const tsTls = await desktopTls(dir, [TS_IPV4]);
    await writeFile(path.join(dir, "desktop-network-port.json"), JSON.stringify(24567));
    await writeFile(path.join(dir, "config.json"), JSON.stringify({
      host: "127.0.0.1",
      port: 8788,
      instancePort: 8789,
      tlsListeners: [{ host: TS_IPV4, exposure: "private", port: 24567, tls: { cert: tsTls.cert, key: tsTls.key } }],
    }));

    vi.spyOn(setup, "requireInitialized").mockResolvedValue(undefined as never);
    vi.spyOn(setup, "readHostProfile").mockResolvedValue({ name: "Port Recovery Host", revision: 0 });
    vi.spyOn(runtime, "resolveHostRuntime").mockResolvedValue({ entrypoint: "/fixture/dist/src/index.js", executable: process.execPath } as never);
    vi.spyOn(guard, "assertHostRuntimeCompatible").mockResolvedValue({ schema: 29, minHubSchema: 1, maxHubSchema: 29, writeHubSchema: 29 });
    let activeDrainId: string | undefined;
    vi.spyOn(service, "inspectHubService").mockImplementation(async (_directory, action, payload) => {
      if (action === "drain") activeDrainId = (payload as { drainId?: string } | undefined)?.drainId;
      if (action === "drain-cancel") activeDrainId = undefined;
      return {
        running: true,
        pid: process.pid,
        publicKey: key,
        url: "http://127.0.0.1:8788",
        version: "1.9.0",
        drained: true,
        draining: !!activeDrainId,
        ...(activeDrainId ? { drainId: activeDrainId } : {}),
        controlCapabilities: ["drain-renew", "drained-stop"],
      } as never;
    });
    const serviceCmdSpy = vi.spyOn(service, "hubServiceCommand").mockResolvedValue(undefined as never);
    vi.spyOn(desktopTlsModule, "desktopLanAddresses").mockReturnValue([]);
    vi.spyOn(desktopTlsModule, "desktopTailscaleAddresses").mockReturnValue([TS_IPV4]);
    const freePortSpy = vi.spyOn(desktopNetwork, "freeDesktopPort").mockImplementation(async (_addresses, excluded) => {
      expect(excluded?.has(24567)).toBe(true);
      return 29876;
    });
    vi.spyOn(desktopNetwork, "verifyNetworkRoute").mockImplementation(async (url) => {
      if (url === `https://${TS_IPV4}:24567`) {
        throw new RouteSelfCheckError({
          url,
          name: "Tailscale",
          port: 24567,
          ok: false,
          reason: "tailscale_serve_conflict",
          conflict: true,
        });
      }
    });
    vi.spyOn(LocalHostClient, "connect").mockResolvedValue({
      request: vi.fn(async () => ({ id: "n".repeat(22), invite: "p".repeat(43), expiresAt: Date.now() + 300_000, serverTime: Date.now() })),
      supports: (cap: string) => cap === "pairing-invites.v1",
      close: vi.fn(),
    } as never);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });

    // Without --new-port, conflict blocks and does NOT silently rotate the saved port.
    await expect(runHostCli(["pair", "--tailscale", "--state-dir", dir, "--json"])).rejects.toThrow(/--new-port/);
    expect(freePortSpy).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(path.join(dir, "desktop-network-port.json"), "utf8"))).toBe(24567);

    // Following the error message with --new-port allocates 29876, restarts Hub cleanly, updates config + port file, and outputs the working route.
    await runHostCli(["pair", "--tailscale", "--new-port", "--state-dir", dir, "--json"]);
    expect(freePortSpy).toHaveBeenCalledTimes(1);
    const restartCall = serviceCmdSpy.mock.calls.find(call => call[0] === "restart");
    expect(restartCall).toBeDefined();
    expect(restartCall?.[3]).not.toHaveProperty("reallocatePort");
    expect(JSON.parse(await readFile(path.join(dir, "desktop-network-port.json"), "utf8"))).toBe(29876);
    const updatedConfig = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"));
    expect(updatedConfig.tlsListeners).toEqual([
      expect.objectContaining({ host: TS_IPV4, port: 29876 }),
    ]);
    const payload = JSON.parse(logs[logs.length - 1]!);
    expect(payload.routes).toEqual([
      expect.objectContaining({ name: "Tailscale", url: `https://${TS_IPV4}:29876` }),
    ]);

    // Rollback on restart failure restores both config.json and desktop-network-port.json.
    freePortSpy.mockResolvedValueOnce(31111);
    serviceCmdSpy.mockRejectedValueOnce(new Error("restart_failed"));
    await expect(desktopHost("tailscale", dir, "unused", { reallocatePort: true })).rejects.toThrow("restart_failed");
    expect(JSON.parse(await readFile(path.join(dir, "desktop-network-port.json"), "utf8"))).toBe(29876);
    expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")).tlsListeners[0].port).toBe(29876);

    // Validation guards
    await expect(runHostCli(["pair", "--new-port", "--state-dir", dir])).rejects.toThrow(/--new-port/);
    await expect(runHostCli(["pair", "--browser", "--new-port", "--state-dir", dir])).rejects.toThrow(/--new-port/);
    await expect(desktopHost("stop", dir, "unused", { reallocatePort: true })).rejects.toThrow("host_reallocate_port_only_network");
  });
});

describe("localized self-check and phone Tailscale TLS diagnostics (zh / en / ja)", () => {
  const conflictReasons: HostRouteSelfCheckReason[] = [
    "tailscale_serve_conflict",
    "foreign_certificate",
    "host_ca_mismatch",
    "certificate_san_mismatch",
    "certificate_expired",
    "wrong_host_identity",
    "unexpected_service",
  ];

  it("formats Host and Client self-check warnings cleanly across zh, en, and ja with no raw placeholders", () => {
    for (const locale of ["zh", "en", "ja"] as const) {
      setLocale(locale);
      for (const reason of conflictReasons) {
        const hostMsg = hostRouteSelfCheckConflictMessage({ reason, port: 24567 }, locale);
        expect(hostMsg).toContain("24567");
        expect(hostMsg).not.toContain("{0}");
        expect(hostMsg).not.toContain("desktop-network-port.json");
        if (reason === "tailscale_serve_conflict" || reason === "unexpected_service" || reason === "foreign_certificate") {
          expect(hostMsg).toContain("--new-port");
        }
        expect(hostMsg.length).toBeGreaterThan(20);

        const clientWithPort = routeSelfCheckConflictMessage({ reason, port: 24567 });
        expect(clientWithPort).toContain("24567");
        expect(clientWithPort).not.toContain("{0}");
        expect(clientWithPort.length).toBeGreaterThan(20);
        if (reason === "tailscale_serve_conflict") {
          // Re-preparing the desktop route keeps the same port: never offer it here.
          expect(clientWithPort).toContain("Tailscale Serve");
          expect(clientWithPort).not.toMatch(/重新准备线路|re-prepare|再準備/);
        }

        const clientWithoutPort = routeSelfCheckConflictMessage({ reason });
        expect(clientWithoutPort).not.toContain("{0}");
        expect(clientWithoutPort.length).toBeGreaterThan(20);
      }
      const hostCaution = hostRouteSelfCheckCautionMessage({ port: 24567 }, locale);
      expect(hostCaution).toContain("24567");
      expect(hostCaution).not.toContain("{0}");

      for (const cautionReason of ["connection_refused", "timeout", "unreachable"] as const) {
        const clientCaution = routeSelfCheckCautionMessage({ reason: cautionReason, port: 24567 });
        expect(clientCaution).toBeDefined();
        expect(clientCaution!).toContain("24567");
        expect(clientCaution!).not.toContain("{0}");
      }
    }
    setLocale("zh");
  });

  it("parses both native Rust bridge reason tokens and JS desktop_host conflict codes", () => {
    expect(parseDesktopHostTlsConflict("desktop_host_operation_failed|exit=1|reason=tailscale_serve_conflict")).toBe("tailscale_serve_conflict");
    expect(parseDesktopHostTlsConflict("desktop_host_operation_failed|exit=1|reason=tls_foreign_cert")).toBe("foreign_certificate");
    expect(parseDesktopHostTlsConflict("desktop_host_operation_failed|exit=1|reason=tls_ca_mismatch")).toBe("host_ca_mismatch");
    expect(parseDesktopHostTlsConflict("desktop_host_operation_failed|exit=1|reason=tls_wrong_host")).toBe("wrong_host_identity");
    expect(parseDesktopHostTlsConflict("desktop_host_operation_failed|exit=1|reason=tls_unexpected_service")).toBe("unexpected_service");
    expect(parseDesktopHostTlsConflict("desktop_host_operation_failed|exit=1|reason=tls_cert_invalid")).toBe("certificate_san_mismatch");
    expect(parseDesktopHostTlsConflict(new Error("desktop_host_tailscale_serve_conflict"))).toBe("tailscale_serve_conflict");
    expect(parseDesktopHostTlsConflict(new Error("desktop_host_tailscale_not_listening"))).toBeUndefined();
  });

  it("includes the tried port and mentions Tailscale Serve in phone tls-untrusted diagnostics across zh, en, and ja", () => {
    const route = { name: "Tailscale" as const, url: `https://${TS_IPV4}:24567`, certificateAuthority: "A".repeat(120) };
    for (const locale of ["zh", "en", "ja"] as const) {
      setLocale(locale);
      const pairing = diagnoseRouteFailures([{ route, error: new Error("native_tls_untrusted") }], { context: "pairing", online: true });
      expect(pairing.code).toBe("tls-untrusted");
      expect(pairing.message).toContain("24567");
      expect(pairing.message).toContain("Tailscale Serve");
      expect(pairing.message).not.toContain("{0}");

      const paired = diagnoseRouteFailures([{ route, error: new Error("native_tls_untrusted") }], { context: "paired", online: true });
      expect(paired.code).toBe("tls-untrusted");
      expect(paired.message).toContain("24567");
      expect(paired.message).toContain("Tailscale Serve");
      expect(paired.message).not.toContain("{0}");

      // Legacy snapshot without port still renders cleanly with Tailscale Serve mention.
      const legacy = routeDiagnosisMessage({
        code: "tls-untrusted",
        message: "legacy",
        actionRequired: true,
        snapshot: {
          context: "pairing",
          online: true,
          attempts: [{ kind: "tailscale", reason: "tls-untrusted" }],
          unprobedTailscale: false,
          unprobedVps: false,
        },
      });
      expect(legacy).toContain("Tailscale Serve");
      expect(legacy).not.toContain("{0}");
    }
    setLocale("zh");
  });
});

describe("Tailscale Serve status port-conflict detection (#785 M1)", () => {
  it("parses TCP, Web (hostname, IPv4, IPv6 bracketed), AllowFunnel, and Foreground entries while ignoring empty/inactive configs and Services", () => {
    expect(extractServeHostPort(`${TS_NET_DOMAIN}:28443`)).toBe(28443);
    expect(extractServeHostPort(`${TS_NET_DOMAIN}.:443`)).toBe(443);
    expect(extractServeHostPort(`${TS_IPV4}:8443`)).toBe(8443);
    expect(extractServeHostPort(`[${TS_IPV6}]:28443`)).toBe(28443);
    expect(extractServeHostPort(":9443")).toBe(9443);
    expect(extractServeHostPort(TS_IPV6)).toBeUndefined();
    expect(extractServeHostPort(`[${TS_IPV6}]`)).toBeUndefined();
    expect(extractServeHostPort(`${TS_NET_DOMAIN}:0`)).toBeUndefined();
    expect(extractServeHostPort(`${TS_NET_DOMAIN}:65536`)).toBeUndefined();
    expect(extractServeHostPort(`${TS_NET_DOMAIN}:08443`)).toBeUndefined();
    expect(extractServeHostPort(`${TS_NET_DOMAIN}:abc`)).toBeUndefined();

    expect(parseTailscaleServePorts({})).toEqual(new Set());
    expect(parseTailscaleServePorts(null)).toBeUndefined();
    expect(parseTailscaleServePorts([])).toBeUndefined();
    expect(parseTailscaleServePorts("bad")).toBeUndefined();

    const parsed = parseTailscaleServePorts({
      TCP: {
        "443": { HTTPS: true },
        "28443": { TCPForward: "127.0.0.1:28443" },
        "28444": {},
        "28445": { HTTPS: false, HTTP: false, TCPForward: "" },
        "28446": null,
      },
      Web: {
        [`${TS_NET_DOMAIN}:29443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
        [`[${TS_IPV6}]:29444`]: { Handlers: { "/api": { Text: "" } } },
        [`${TS_NET_DOMAIN}:29445`]: { Handlers: {} },
        [`${TS_NET_DOMAIN}:29446`]: {},
        [TS_IPV6]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
      },
      AllowFunnel: {
        [`${TS_NET_DOMAIN}:29447`]: true,
        [`${TS_NET_DOMAIN}:29448`]: false,
      },
      Foreground: {
        "session-1": {
          TCP: { "29449": { HTTPS: true } },
          Web: { [`[${TS_IPV6}]:29450`]: { Handlers: { "/": { Path: "/tmp" } } } },
        },
      },
      // Services bind a separate virtual IP, not the node's own Tailscale IP.
      Services: {
        "svc:other": {
          TCP: { "29451": { HTTPS: true } },
        },
      },
    });
    expect(parsed).toEqual(new Set([443, 28443, 29443, 29444, 29447, 29449, 29450]));
  });

  it("spawns `tailscale serve status --json`, falls through missing binaries, strips hostnames, and bounds failure modes", async () => {
    // Opt in to the real runner; every command below is a fake in a temp dir.
    vi.mocked(tailscaleServe.inspectTailscaleServePorts).mockRestore();
    const dir = await mkdtemp(path.join(root, "ts-serve-cli-"));
    const makeFake = async (name: string, body: string): Promise<string> => {
      const file = path.join(dir, name);
      await writeFile(file, `#!/bin/sh\n${body}\n`);
      await chmod(file, 0o755);
      return file;
    };

    const argvFile = path.join(dir, "argv.txt");
    const serveJson = JSON.stringify({
      TCP: { "28443": { HTTPS: true } },
      Web: {
        [`${TS_NET_DOMAIN}:28443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
        [`[${TS_IPV6}]:29443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3001" } } },
      },
    });
    const okCmd = await makeFake("tailscale", `printf '%s ' "$@" > '${argvFile}'\ncat <<'JSON'\n${serveJson}\nJSON`);

    // Missing first candidate falls through to second candidate; output never leaks hostnames.
    const ok = await inspectTailscaleServePorts({ commands: [path.join(dir, "absent"), okCmd] });
    expect(ok).toEqual({ available: true, ports: new Set([28443, 29443]) });
    expect((await readFile(argvFile, "utf8")).trim()).toBe(TAILSCALE_SERVE_STATUS_ARGS.join(" "));
    expect(JSON.stringify(ok.available ? [...ok.ports] : ok)).not.toContain(TS_NET_DOMAIN);

    // Empty {} response
    const emptyCmd = await makeFake("empty", `echo '{}'`);
    expect(await inspectTailscaleServePorts({ commands: [emptyCmd] })).toEqual({ available: true, ports: new Set() });

    // Missing binary (ENOENT)
    expect(await inspectTailscaleServePorts({ commands: [path.join(dir, "missing-bin")] })).toEqual({
      available: false,
      reason: "missing",
    });

    // Non-zero exit
    const failCmd = await makeFake("fail", "exit 1");
    expect(await inspectTailscaleServePorts({ commands: [failCmd] })).toEqual({
      available: false,
      reason: "failed",
    });

    // Invalid JSON
    const badJsonCmd = await makeFake("bad-json", "echo not-json");
    expect(await inspectTailscaleServePorts({ commands: [badJsonCmd] })).toEqual({
      available: false,
      reason: "invalid",
    });

    // Oversized output (>256 KiB)
    const hugeCmd = await makeFake("huge", `printf '{"Pad":"'; head -c 300000 /dev/zero | tr '\\0' a; printf '"}'`);
    expect(await inspectTailscaleServePorts({ commands: [hugeCmd] })).toEqual({
      available: false,
      reason: "invalid",
    });

    // Timeout
    const slowCmd = await makeFake("slow", "sleep 5");
    const started = performance.now();
    expect(await inspectTailscaleServePorts({ commands: [slowCmd], timeoutMs: 200 })).toEqual({
      available: false,
      reason: "timeout",
    });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.skipIf(process.platform === "win32")("kills a wrapper script's whole process tree on timeout so a hung CLI cannot keep Node alive", async () => {
    const dir = await mkdtemp(path.join(root, "ts-serve-tree-"));
    const pidFile = path.join(dir, "grandchild.pid");
    const wrapper = path.join(dir, "tailscale");
    // Like the macOS `tailscale` wrapper: runs the binary WITHOUT `exec`, so a hung
    // binary is a grandchild that holds the stdout pipe open.
    await writeFile(wrapper, `#!/bin/sh\nsh -c 'echo $$ > "${pidFile}"; exec sleep 60'\n`);
    await chmod(wrapper, 0o755);
    const source = new URL("../src/hub/tailscale-serve.ts", import.meta.url).href;
    const script = `import { inspectTailscaleServePorts } from ${JSON.stringify(source)};
      const started = performance.now();
      const result = await inspectTailscaleServePorts({ commands: [${JSON.stringify(wrapper)}], timeoutMs: 2000 });
      console.log(JSON.stringify({ result, elapsedMs: performance.now() - started }));`;
    const isAlive = (pid: number) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    let reaped = false;
    try {
      // The child Node must exit soon after the timeout, not when the grandchild does.
      const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { timeout: 20_000 });
      const out = JSON.parse(stdout) as { result: unknown; elapsedMs: number };
      expect(out.result).toEqual({ available: false, reason: "timeout" });
      expect(out.elapsedMs).toBeLessThan(4_000);
      const grandchildPid = Number((await readFile(pidFile, "utf8")).trim());
      expect(grandchildPid).toBeGreaterThan(0);
      await vi.waitFor(() => expect(isAlive(grandchildPid)).toBe(false), { timeout: 3_000, interval: 50 });
      reaped = true;
    } finally {
      const leftover = Number((await readFile(pidFile, "utf8").catch(() => "")).trim());
      if (!reaped && leftover > 0) {
        try { process.kill(leftover, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  });

  it("catches Tailscale Serve port conflict via status JSON even when local loopback TLS probe succeeds", async () => {
    const tlsFiles = await desktopTls(path.join(root, "serve-bypass-tls"), ["127.0.0.1", TS_IPV4]);
    const cert = await readFile(tlsFiles.cert);
    const key = await readFile(tlsFiles.key);
    const hub = await HubServer.start({ stateDir: path.join(root, "serve-bypass-hub"), tls: { cert, key } });
    try {
      const port = (hub.http.address() as net.AddressInfo).port;
      const url = `https://127.0.0.1:${port}`;

      // 1. Web entry on Hub's port -> catches tailscale_serve_conflict despite passing loopback TLS!
      const webConflict = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: tlsFiles.certificateAuthority,
        publicKey: hub.auth.publicKey,
        inspectTailscaleServe: async () => ({
          available: true,
          ports: parseTailscaleServePorts({
            Web: { [`${TS_NET_DOMAIN}:${port}`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } },
          })!,
        }),
      });
      expect(webConflict).toEqual({
        url,
        name: "Tailscale",
        port,
        ok: false,
        reason: "tailscale_serve_conflict",
        conflict: true,
      });

      // 2. TCP entry + IPv6 bracketed Web entry on Hub's port -> also caught by verifyNetworkRoute!
      const tcpErr = await verifyNetworkRoute(url, tlsFiles.certificateAuthority, hub.auth.publicKey, {
        name: "Tailscale",
        inspectTailscaleServe: async () => ({
          available: true,
          ports: parseTailscaleServePorts({
            TCP: { [String(port)]: { TCPForward: `127.0.0.1:${port}` } },
          })!,
        }),
      }).then(() => undefined, (e: unknown) => e);
      expect(tcpErr).toBeInstanceOf(RouteSelfCheckError);
      expect((tcpErr as RouteSelfCheckError).code).toBe("desktop_host_tailscale_serve_conflict");
      expect((tcpErr as RouteSelfCheckError).check).toMatchObject({ reason: "tailscale_serve_conflict", conflict: true, port });

      const ipv6WebConflict = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: tlsFiles.certificateAuthority,
        publicKey: hub.auth.publicKey,
        inspectTailscaleServe: async () => ({
          available: true,
          ports: parseTailscaleServePorts({
            Web: { [`[${TS_IPV6}]:${port}`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } },
          })!,
        }),
      });
      expect(ipv6WebConflict).toMatchObject({ ok: false, reason: "tailscale_serve_conflict", conflict: true, port });

      // 3. Tailscale Serve occupying a DIFFERENT port (e.g. 443) -> Hub self-check still passes!
      const otherPort = port === 443 ? 8443 : 443;
      const differentPortOk = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: tlsFiles.certificateAuthority,
        publicKey: hub.auth.publicKey,
        inspectTailscaleServe: async () => ({
          available: true,
          ports: parseTailscaleServePorts({
            TCP: { [String(otherPort)]: { HTTPS: true } },
            Web: { [`${TS_NET_DOMAIN}:${otherPort}`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
          })!,
        }),
      });
      expect(differentPortOk).toEqual({ url, name: "Tailscale", port, ok: true, reason: "ok", conflict: false });

      // 4. Empty `{}` Serve config -> passes cleanly!
      const emptyOk = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: tlsFiles.certificateAuthority,
        publicKey: hub.auth.publicKey,
        inspectTailscaleServe: async () => ({ available: true, ports: new Set() }),
      });
      expect(emptyOk).toEqual({ url, name: "Tailscale", port, ok: true, reason: "ok", conflict: false });

      // 5. CLI missing / failed / invalid / timeout / throwing -> fails open cleanly to TLS self-check!
      for (const reason of ["missing", "failed", "invalid", "timeout"] as const) {
        const fallbackOk = await selfCheckNetworkRoute({
          url,
          name: "Tailscale",
          certificateAuthority: tlsFiles.certificateAuthority,
          publicKey: hub.auth.publicKey,
          inspectTailscaleServe: async () => ({ available: false, reason }),
        });
        expect(fallbackOk).toEqual({ url, name: "Tailscale", port, ok: true, reason: "ok", conflict: false });
      }
      const throwingFallbackOk = await selfCheckNetworkRoute({
        url,
        name: "Tailscale",
        certificateAuthority: tlsFiles.certificateAuthority,
        publicKey: hub.auth.publicKey,
        inspectTailscaleServe: async () => { throw new Error("unexpected_inspector_error"); },
      });
      expect(throwingFallbackOk).toEqual({ url, name: "Tailscale", port, ok: true, reason: "ok", conflict: false });

      // 6. Direct (non-Tailscale) routes never call the Tailscale Serve inspector.
      const serveSpy = vi.fn(async () => ({ available: true as const, ports: new Set([port]) }));
      const directOk = await selfCheckNetworkRoute({
        url,
        name: "Direct",
        certificateAuthority: tlsFiles.certificateAuthority,
        publicKey: hub.auth.publicKey,
        inspectTailscaleServe: serveSpy,
      });
      expect(directOk).toEqual({ url, name: "Direct", port, ok: true, reason: "ok", conflict: false });
      expect(serveSpy).not.toHaveBeenCalled();
    } finally {
      await hub.close();
    }
  });

  it("short-circuits a stalled TLS probe immediately when Tailscale Serve status reports a port conflict", async () => {
    const hostTls = await desktopTls(path.join(root, "serve-shortcircuit-tls"), ["127.0.0.1"]);
    const key = `MCowBQYDK2VwAyEA${"s".repeat(44)}`;
    const sockets = new Set<net.Socket>();
    const blackhole = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
    const port = (blackhole.address() as net.AddressInfo).port;
    try {
      const started = performance.now();
      const result = await selfCheckNetworkRoute({
        url: `https://127.0.0.1:${port}`,
        name: "Tailscale",
        certificateAuthority: hostTls.certificateAuthority,
        publicKey: key,
        timeoutMs: 2_500,
        inspectTailscaleServe: async () => ({ available: true, ports: new Set([port]) }),
      });
      const elapsed = performance.now() - started;
      expect(result).toEqual({
        url: `https://127.0.0.1:${port}`,
        name: "Tailscale",
        port,
        ok: false,
        reason: "tailscale_serve_conflict",
        conflict: true,
      });
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => blackhole.close(() => resolve()));
    }
  });

  it("wires Tailscale Serve status conflict detection into Hub /self-check, desktopHost, and CLI pair", async () => {
    const hostTls = await desktopTls(path.join(root, "serve-e2e-tls"), ["127.0.0.1", TS_IPV4]);
    const cert = await readFile(hostTls.cert);
    const key = await readFile(hostTls.key);
    const liveHub = await HubServer.start({ stateDir: path.join(root, "serve-e2e-live"), tls: { cert, key } });
    const livePort = (liveHub.http.address() as net.AddressInfo).port;

    // 1. Hub /api/network/host-routes/self-check with loopback-passing TLS + Serve conflict on the route's port
    const apiHub = await HubServer.start({
      stateDir: path.join(root, "serve-e2e-api"),
      selfCheckRoute: async (options) => {
        // Redirect synthetic Tailscale IP to our healthy local Hub so TLS loopback passes!
        const redirected = await selfCheckNetworkRoute({
          ...options,
          url: `https://127.0.0.1:${livePort}`,
          publicKey: liveHub.auth.publicKey,
        });
        return { ...redirected, url: options.url, port: Number(new URL(options.url).port) };
      },
    });
    try {
      const tsUrl = `https://${TS_IPV4}:${livePort}`;
      await apiHub.network.replaceManagedRoutes([], [{ name: "Tailscale", url: tsUrl, certificateAuthority: hostTls.certificateAuthority }]);
      const owner = await enrollOwner(apiHub);

      vi.spyOn(tailscaleServe, "inspectTailscaleServePorts").mockResolvedValue({
        available: true,
        ports: new Set([livePort]),
      });

      const res = await fetch(apiHub.url + HOST_ROUTE_SELF_CHECK_PATH, { headers: owner });
      expect(res.status).toBe(200);
      const view = hostRouteSelfCheckViewSchema.parse(await res.json());
      expect(view.results).toEqual([{
        url: tsUrl,
        name: "Tailscale",
        port: livePort,
        ok: false,
        reason: "tailscale_serve_conflict",
        conflict: true,
      }]);

      // 2. desktopHost("tailscale") path: runs REAL verifyNetworkRoute -> selfCheckNetworkRoute -> inspectTailscaleServePorts
      const desktopDir = await mkdtemp(path.join(root, "serve-e2e-desktop-"));
      vi.spyOn(service, "inspectHubService").mockResolvedValue({ running: false } as never);
      await initializeHost(desktopDir, "Serve Desktop Fixture");
      await writeFile(path.join(desktopDir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 8788, instancePort: 8789 }));
      vi.spyOn(service, "inspectHubService").mockResolvedValue({
        running: true,
        pid: process.pid,
        publicKey: liveHub.auth.publicKey,
        url: "http://127.0.0.1:8788",
        version: "1.9.0",
      } as never);
      vi.spyOn(service, "hubServiceCommand").mockResolvedValue(undefined as never);
      vi.spyOn(desktopNetwork, "freeDesktopPort").mockResolvedValue(livePort);
      vi.spyOn(desktopTlsModule, "desktopLanAddresses").mockReturnValue([]);
      vi.spyOn(desktopTlsModule, "desktopTailscaleAddresses").mockReturnValue([TS_IPV4]);

      const desktopErr = await desktopHost("tailscale", desktopDir, "unused").then(() => undefined, (e: unknown) => e);
      expect(desktopErr).toBeInstanceOf(RouteSelfCheckError);
      expect((desktopErr as RouteSelfCheckError).code).toBe("desktop_host_tailscale_serve_conflict");
      expect((desktopErr as RouteSelfCheckError).check).toMatchObject({ reason: "tailscale_serve_conflict", conflict: true, port: livePort });

      // 3. CLI `tarobot pair` path (without --tailscale): real selfCheckNetworkRoute catches Serve conflict before minting invite!
      const cliDir = await mkdtemp(path.join(root, "serve-e2e-cli-"));
      vi.spyOn(setup, "requireInitialized").mockResolvedValue(undefined as never);
      vi.spyOn(setup, "readHostProfile").mockResolvedValue({ name: "Serve CLI Fixture", revision: 0 });
      vi.spyOn(HostNetwork.prototype, "view").mockResolvedValue({
        host: { routes: [{ name: "Tailscale", url: tsUrl, certificateAuthority: hostTls.certificateAuthority }] },
      } as never);
      const inviteRequest = vi.fn(async () => ({ id: "i".repeat(22), invite: "t".repeat(43), expiresAt: Date.now() + 300_000, serverTime: Date.now() }));
      vi.spyOn(LocalHostClient, "connect").mockResolvedValue({
        request: inviteRequest,
        supports: (cap: string) => cap === "pairing-invites.v1",
        close: vi.fn(),
      } as never);
      await expect(runHostCli(["pair", "--state-dir", cliDir, "--json"])).rejects.toThrow(new RegExp(String(livePort)));
      expect(inviteRequest).not.toHaveBeenCalled();
    } finally {
      await apiHub.close();
      await liveHub.close();
    }
  });
});
