import { createHash, createPublicKey, randomBytes, verify, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import os from "node:os";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { desktopTls } from "../src/hub/desktop-tls.js";
import { HubServer } from "../src/hub/server.js";
import { verifyTlsIdentity } from "../src/client-protocol/tls-identity.js";
import { connectionConfiguration, multipathConfiguration } from "../client/src/connection-routes.js";
import { mergeHostRoutes } from "../client/src/host-route-sync.js";
import { pairingLink, parsePairingLink } from "../client/src/pairing-link.js";
import { repairRoutes } from "../client/src/RepairHostRoute.js";
import { rememberRouteTrust, routeTrust } from "../client/src/route-trust.js";

const verifyEd25519 = (publicKey: string, signature: string, message: Uint8Array) =>
  verify(null, message, createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }), Buffer.from(signature, "base64"));
const makeNonce = () => randomBytes(32).toString("base64url");

function probeTlsIdentity(options: { port: number; host?: string; ca?: string; nonce: string }): Promise<{ status: number; body: unknown; leafSha256: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      hostname: options.host ?? "127.0.0.1",
      port: options.port,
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

describe("iOS Tailscale TLS trust flows: direct pairing (Flow A) vs LAN-first switch (Flow B) (#370)", () => {
  let root: string;
  const tsIpv4 = "100.64.0.1";
  const tsIpv6 = "fd7a:115c:a1e0::1";

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "tarobird-ios-ts-370-"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("Flow A (direct Tailscale first-time pairing): preserves CA through v1/v2 QR links, rejects arbitrary manual URLs, and verifies real desktopTls + HubServer", async () => {
    const tls = await desktopTls(path.join(root, "flow-a"), ["127.0.0.1", "::1", tsIpv4, tsIpv6]);
    const certPem = await readFile(tls.cert, "utf8");
    const keyPem = await readFile(tls.key, "utf8");
    const caPem = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)!.at(-1)!;
    const leaf = new X509Certificate(certPem);
    expect(leaf.checkIP(tsIpv4)).toBe(tsIpv4);
    expect(leaf.checkIP(tsIpv6)).toBe(tsIpv6);

    const hub = await HubServer.start({ stateDir: path.join(root, "hub-a"), tls: { cert: certPem, key: keyPem } });
    try {
      const port = (hub.http.address() as { port: number }).port;
      const hubKey = hub.auth.publicKey;
      const invite = "a".repeat(43);
      const lanUrl = `https://192.168.1.50:${port}`;
      const tsV4Url = `https://${tsIpv4}:${port}`;
      const tsV6Url = `https://[${tsIpv6}]:${port}`;

      // 1. v1 Tailscale-only QR carries route-scoped CA and verifies under routeTrust.
      const v1Link = pairingLink({
        v: 1,
        kind: "connect",
        hubPublicKey: hubKey,
        routes: [{ name: "Tailscale", url: tsV4Url, certificateAuthority: tls.certificateAuthority }],
        deployment: "computer",
        invite,
      });
      const v1Parsed = parsePairingLink(v1Link);
      expect(v1Parsed.kind).toBe("connect");
      if (v1Parsed.kind !== "connect") throw new Error("expected connect payload");
      expect(v1Parsed.routes[0]?.certificateAuthority).toBe(tls.certificateAuthority);
      rememberRouteTrust(v1Parsed.routes, hubKey);
      expect(routeTrust(tsV4Url, hubKey)).toEqual({ certificateAuthority: tls.certificateAuthority });

      // 2. v2 multi-address QR (LAN + Tailscale IPv4 + Tailscale IPv6) deduplicates and hydrates CA for every direct route.
      const v2Link = pairingLink({
        v: 2,
        kind: "connect",
        hubPublicKey: hubKey,
        routes: [
          { name: "Direct", url: lanUrl, certificateAuthority: tls.certificateAuthority },
          { name: "Tailscale", url: tsV4Url, certificateAuthority: tls.certificateAuthority },
          { name: "Tailscale", url: tsV6Url, certificateAuthority: tls.certificateAuthority },
        ],
        deployment: "computer",
        invite,
      });
      const v2Parsed = parsePairingLink(v2Link);
      if (v2Parsed.kind !== "connect") throw new Error("expected connect payload");
      expect(v2Parsed.routes.every((route) => route.certificateAuthority === tls.certificateAuthority)).toBe(true);

      // Selecting the 2nd imported direct candidate (Tailscale) preserves its exact CA,
      // while typing an unimported Tailscale URL drops CA cleanly.
      const matchedTs = v2Parsed.routes.find((route) => route.url === tsV4Url);
      const selectedTs = connectionConfiguration(tsV4Url, [], "computer", matchedTs);
      expect(selectedTs.routes).toEqual([{ name: "Tailscale", url: tsV4Url, certificateAuthority: tls.certificateAuthority }]);
      const arbitraryUrl = `https://100.64.0.1:${port + 1}`;
      const unimported = connectionConfiguration(arbitraryUrl, [], "computer", v2Parsed.routes[0]);
      expect(unimported.routes[0]?.certificateAuthority).toBeUndefined();

      // 3. Real Hub TLS proof binds Ed25519 signature to leaf SHA-256; system trust without CA rejects private CA.
      const nonce = makeNonce();
      const probe = await probeTlsIdentity({ port, ca: caPem, nonce });
      expect(probe.status).toBe(200);
      expect(verifyTlsIdentity(probe.body, { publicKey: hubKey, nonce, certificateSha256: probe.leafSha256 }, verifyEd25519)).toBeDefined();
      await expect(probeTlsIdentity({ port, nonce: makeNonce() })).rejects.toThrow();
    } finally {
      await hub.close();
    }
  });

  it("Flow B (LAN-first then adding Tailscale): manual URL edit omits CA, while QR repair and LAN host-route sync restore CA without weakening LAN", async () => {
    const tls = await desktopTls(path.join(root, "flow-b"), ["127.0.0.1", tsIpv4]);
    const otherTls = await desktopTls(path.join(root, "flow-b-other"), [tsIpv4]);
    const hubKey = "MCowBQYDK2VwAyEAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
    const lanRoute = { name: "Direct" as const, url: "https://192.168.1.50:24567", certificateAuthority: tls.certificateAuthority };
    const tsUrl = `https://${tsIpv4}:24567`;

    // 1. Manually adding Tailscale in Edit Routes keeps LAN CA but omits Tailscale CA.
    const manual = multipathConfiguration([lanRoute, { name: "Tailscale", url: tsUrl }], [], [lanRoute], "computer");
    const manualTs = manual.routes.find((route) => route.url === tsUrl)!;
    expect(manualTs.certificateAuthority).toBeUndefined();
    rememberRouteTrust(manual.routes, hubKey);
    expect(routeTrust(lanRoute.url, hubKey)).toEqual({ certificateAuthority: tls.certificateAuthority });
    expect(routeTrust(tsUrl, hubKey)).toEqual({});

    // 2. Scanning a Tailscale QR via RepairHostRoute upgrades the unanchored Tailscale route with the Host CA
    //    and reports certificateChanged while preserving the LAN route.
    const repair = repairRoutes(
      { hubPublicKey: hubKey, routes: manual.routes, deployment: "computer" },
      {
        v: 1,
        kind: "connect",
        hubPublicKey: hubKey,
        routes: [{ name: "Tailscale", url: tsUrl, certificateAuthority: tls.certificateAuthority }],
        deployment: "computer",
      },
    );
    expect(repair).toBeDefined();
    expect(repair!.certificateChanged).toBe(true);
    expect(repair!.routes.find((route) => route.url === tsUrl)?.certificateAuthority).toBe(tls.certificateAuthority);
    expect(repair!.routes.find((route) => route.url === lanRoute.url)?.certificateAuthority).toBe(tls.certificateAuthority);

    // 3. Scanning the LAN QR alone does NOT fix the unanchored Tailscale route (noChange === true -> undefined).
    const lanOnlyRepair = repairRoutes(
      { hubPublicKey: hubKey, routes: manual.routes, deployment: "computer" },
      {
        v: 1,
        kind: "connect",
        hubPublicKey: hubKey,
        routes: [lanRoute],
        deployment: "computer",
      },
    );
    expect(lanOnlyRepair).toBeUndefined();

    // 4. Online LAN host-route sync fills a missing CA for the same Tailscale origin,
    //    but never silently overwrites a different user-pinned CA.
    const synced = mergeHostRoutes({
      ours: manual.routes,
      theirs: [lanRoute, { name: "Tailscale", url: tsUrl, certificateAuthority: tls.certificateAuthority }],
      active: lanRoute.url,
      deployment: "computer",
    });
    expect(synced.changed).toBe(true);
    expect(synced.routes.find((route) => route.url === tsUrl)?.certificateAuthority).toBe(tls.certificateAuthority);

    const differentCaRoutes = [lanRoute, { name: "Tailscale" as const, url: tsUrl, certificateAuthority: otherTls.certificateAuthority }];
    const preserved = mergeHostRoutes({
      ours: differentCaRoutes,
      theirs: [lanRoute, { name: "Tailscale", url: tsUrl, certificateAuthority: tls.certificateAuthority }],
      active: lanRoute.url,
      deployment: "computer",
    });
    expect(preserved.routes.find((route) => route.url === tsUrl)?.certificateAuthority).toBe(otherTls.certificateAuthority);
  });
});
