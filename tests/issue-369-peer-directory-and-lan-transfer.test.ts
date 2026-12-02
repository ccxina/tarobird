import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:https";
import net from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHUNK_BYTES } from "../src/client-protocol/index.js";
import { deviceActionProofText, deviceActionStatementSchema } from "../src/client-protocol/device-actions.js";
import { HOST_ROUTES_PATH, hostRoutesViewSchema } from "../src/client-protocol/host-routes.js";
import { networkCanonical, networkCommandSchema, networkManifestSchema, networkViewSchema, sharedRoutesSchema, type NetworkManifest } from "../src/client-protocol/private-network.js";
import { routesSchema, type Route } from "../src/client-protocol/routes.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { messageHostId } from "../src/hub/bot-messages.js";
import { desktopTls } from "../src/hub/desktop-tls.js";
import { exchangeNetworkPeer } from "../src/hub/network-peer.js";
import { networkId } from "../src/hub/private-network.js";
import { HubServer } from "../src/hub/server.js";
import { loadHubTls } from "../src/hub/tls.js";
import { mergeNetworkInviteRoute } from "../client/src/network-routes.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

function nonLoopbackLanIPv4(): string {
  for (const entries of Object.values(networkInterfaces())) {
    for (const addr of entries ?? []) {
      if (addr.family === "IPv4" && !addr.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr.address)) {
        return addr.address;
      }
    }
  }
  const fallback = Object.values(networkInterfaces()).flat().find(a => a?.family === "IPv4" && !a.internal);
  if (!fallback) throw new Error("no_non_loopback_ipv4_interface");
  return fallback.address;
}

async function enrollOwner(target: HubServer, deviceId = "owner_device") {
  const keys = generateKeyPairSync("ed25519");
  const paired = await target.auth.pair(
    { deviceId, name: deviceId, platform: "macos", publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") },
    "fixture",
  );
  await target.auth.approve(paired.code, "local-owner", "owner");
  const nonce = randomBytes(32).toString("base64url");
  const challenge = await target.auth.challenge(deviceId, deviceId, nonce, "fixture");
  const session = await target.auth.authenticate(deviceId, sign(null, deviceProof(deviceId, challenge.nonce, nonce), keys.privateKey).toString("base64"));
  const headers = { Authorization: `Bearer ${session.token}` };
  const signAction = async (operation: "network", targetHash: string) => {
    const challengeRes = await fetch(target.url + "/api/devices/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ operation, target: targetHash }),
    });
    expect(challengeRes.status).toBe(200);
    const statement = deviceActionStatementSchema.parse(await challengeRes.json());
    return {
      nonce: statement.nonce,
      signature: sign(null, Buffer.from(deviceActionProofText(statement)), keys.privateKey).toString("base64"),
    };
  };
  return { headers, signAction };
}

async function freePort(host: string): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>(resolve => srv.listen(0, host, resolve));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => srv.close(() => resolve()));
  return port;
}

describe("Issue #369: Tailscale pairing preserves peer directory LAN + VPS and enables 4MB/16MB LAN Bot transfers", () => {
  it("preserves signed [LAN, VPS] on a synced peer when preparing Tailscale, keeps legacy manifest valid, and allows deliberate owner replacement", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "tb-369-dir-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const lanIp = nonLoopbackLanIPv4();
    const tailscaleIp = "100.64.0.1";
    const cert = await desktopTls(root, [lanIp, tailscaleIp]);
    const tls = await loadHubTls({ cert: cert.cert, key: cert.key });
    const lanPort = await freePort(lanIp);

    // Real desktop Hub shape: loopback control listener + live managed LAN HTTPS listener.
    const desktop = await HubServer.start({
      stateDir: path.join(root, "desktop"),
      tlsListeners: [{ host: lanIp, port: lanPort, tls, exposure: "public", managed: true }],
    });
    cleanups.push(() => desktop.close());
    const peer = await HubServer.start({ stateDir: path.join(root, "peer"), networkExchange: exchangeNetworkPeer });
    cleanups.push(() => peer.close());

    const lanUrl = `https://${lanIp}:${lanPort}`;
    const lanRoute: Route = { name: "Direct", url: lanUrl, certificateAuthority: cert.certificateAuthority };
    const tailscaleRoute: Route = { name: "Tailscale", url: `https://${tailscaleIp}:${lanPort}`, certificateAuthority: cert.certificateAuthority };
    const vpsRoute: Route = { name: "VPS", url: "https://relay.example.test" };

    // Join desktop (authority) and peer in a real signed private network with [Direct (LAN), VPS].
    const genesis = randomBytes(32).toString("base64url");
    const manifest: NetworkManifest = {
      v: 2,
      id: networkId(desktop.auth.publicKey, genesis),
      authorityKey: desktop.auth.publicKey,
      genesisNonce: genesis,
      name: "Home LAN",
      revision: 1,
      hosts: [
        { publicKey: desktop.auth.publicKey, name: "Desktop Mac", routes: [lanRoute, vpsRoute], protocol: 2, state: "active", revoked: false },
        { publicKey: peer.auth.publicKey, name: "Windows Peer", routes: [], protocol: 2, state: "active", revoked: false },
      ],
      devices: [],
      revokedMembers: [],
      blockedBindings: [],
    };
    const signedMembership = { manifest, signature: desktop.auth.signNetworkManifest(manifest) };
    for (const hub of [desktop, peer]) {
      await hub.store.db.run(
        "INSERT INTO meta(key,value) VALUES('private-network:v1',?)",
        [JSON.stringify({
          v: 1,
          routes: hub === desktop ? [lanRoute, vpsRoute] : [],
          membership: signedMembership,
          imported: {},
          revokedMembers: [],
          revokedHosts: [],
          retiredNetworks: [],
          admissions: [],
          peers: [],
          proofs: [],
          intents: {},
          lastSyncedAt: Date.now(),
          waiting: false,
        })],
      );
    }

    const owner = await enrollOwner(desktop, "desktop_owner");
    // Baseline sync so peer & desktop start at an identical manifest revision before Tailscale prep.
    await peer.network.tick();
    const beforeDesktopView = networkViewSchema.parse(await desktop.network.view());
    const beforeRevision = beforeDesktopView.membership!.manifest.revision;

    // Desktop enables Tailscale listener alongside its real live LAN listener.
    await writeFile(path.join(root, "desktop", "desktop-network-enabled.json"), "true\n");
    await writeFile(path.join(root, "desktop", "desktop-tailscale-enabled.json"), "true\n");
    const realManaged = desktop.managedListeners.bind(desktop);
    vi.spyOn(desktop, "managedListeners").mockImplementation(() => [
      ...realManaged(),
      { host: tailscaleIp, port: lanPort, listening: true, authority: cert.certificateAuthority },
    ]);
    await desktop.refreshHostRoutes();

    // 1. Preparing Tailscale for one device (non-destructive merge) preserves [LAN, VPS] and performs ZERO signed-directory writes.
    const merged = mergeNetworkInviteRoute(beforeDesktopView.host.routes, tailscaleRoute, false);
    expect(merged).toEqual([lanRoute, vpsRoute]);
    expect(networkCanonical(merged)).toBe(networkCanonical(beforeDesktopView.host.routes));

    // Owner endpoint exposes BOTH shared [LAN, VPS] and managed Tailscale across reopen/refresh.
    for (let reopen = 0; reopen < 2; reopen++) {
      const hostRoutesRes = await fetch(desktop.url + HOST_ROUTES_PATH, { headers: owner.headers });
      expect(hostRoutesRes.status).toBe(200);
      const hostRoutesView = hostRoutesViewSchema.parse(await hostRoutesRes.json());
      expect(hostRoutesView.routes).toEqual([
        { source: "shared", route: lanRoute },
        { source: "shared", route: vpsRoute },
        { source: "managed", route: tailscaleRoute },
      ]);
      expect(hostRoutesView.local).toEqual({
        lan: { enabled: true, listening: true },
        tailscale: { enabled: true, listening: true },
      });
    }

    // Peer syncs signed directory over real LAN HTTPS -> still sees [Direct (LAN), VPS], revision unchanged, legacy single-direct readable.
    await peer.network.tick();
    const peerViewAfterPair = networkViewSchema.parse(await peer.network.view());
    const peerDesktopEntry = peerViewAfterPair.membership!.manifest.hosts.find(h => h.publicKey === desktop.auth.publicKey)!;
    expect(peerDesktopEntry.routes).toEqual([lanRoute, vpsRoute]);
    expect(peerViewAfterPair.membership!.manifest.revision).toBe(beforeRevision);
    expect(routesSchema.safeParse(peerDesktopEntry.routes).success).toBe(true);
    expect(sharedRoutesSchema.safeParse(peerDesktopEntry.routes).success).toBe(true);
    expect(networkManifestSchema.safeParse(peerViewAfterPair.membership!.manifest).success).toBe(true);
    // Guardrail: legacy single-direct format rejects putting both LAN and Tailscale into signed routes.
    expect(routesSchema.safeParse([lanRoute, tailscaleRoute, vpsRoute]).success).toBe(false);
    expect(sharedRoutesSchema.safeParse([lanRoute, tailscaleRoute, vpsRoute]).success).toBe(false);

    // 2. Deliberate owner replacement: switch shared direct route to Tailscale while preserving VPS.
    const switchToTs = mergeNetworkInviteRoute(beforeDesktopView.host.routes, tailscaleRoute, true);
    expect(switchToTs).toEqual([tailscaleRoute, vpsRoute]);
    const cmdToTs = networkCommandSchema.parse({ operation: "routes" as const, networkId: manifest.id, routes: switchToTs });
    const proofToTs = await owner.signAction("network", hashSecret(networkCanonical(cmdToTs)));
    const resToTs = await fetch(desktop.url + "/api/network/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...owner.headers },
      body: JSON.stringify({ command: cmdToTs, proof: proofToTs }),
    });
    expect(resToTs.status).toBe(200);
    const desktopAfterTs = networkViewSchema.parse((await resToTs.json()).view);
    expect(desktopAfterTs.host.routes).toEqual([tailscaleRoute, vpsRoute]);
    expect(routesSchema.safeParse(desktopAfterTs.host.routes).success).toBe(true);
    // Managed LAN stays discoverable on the host's owner view even while shared direct is Tailscale.
    const ownerViewDuringTs = hostRoutesViewSchema.parse(await fetch(desktop.url + HOST_ROUTES_PATH, { headers: owner.headers }).then(r => r.json()));
    expect(ownerViewDuringTs.routes).toEqual([
      { source: "shared", route: tailscaleRoute },
      { source: "shared", route: vpsRoute },
      { source: "managed", route: lanRoute },
    ]);

    // 3. Deliberate owner replacement back to [LAN, VPS]; peer syncs back to [LAN, VPS].
    const switchBackLan = mergeNetworkInviteRoute(desktopAfterTs.host.routes, lanRoute, true);
    expect(switchBackLan).toEqual([lanRoute, vpsRoute]);
    const cmdToLan = networkCommandSchema.parse({ operation: "routes" as const, networkId: manifest.id, routes: switchBackLan });
    const proofToLan = await owner.signAction("network", hashSecret(networkCanonical(cmdToLan)));
    const resToLan = await fetch(desktop.url + "/api/network/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...owner.headers },
      body: JSON.stringify({ command: cmdToLan, proof: proofToLan }),
    });
    expect(resToLan.status).toBe(200);
    await peer.network.tick();
    const peerViewAfterRestore = networkViewSchema.parse(await peer.network.view());
    expect(peerViewAfterRestore.membership!.manifest.hosts.find(h => h.publicKey === desktop.auth.publicKey)!.routes).toEqual([lanRoute, vpsRoute]);
    expect(peerViewAfterRestore.membership!.manifest.revision).toBeGreaterThan(beforeRevision);
  }, 30_000);

  it("transfers synthetic 4 MB and 16 MB Bot attachments over real LAN HTTPS with Tailscale off and relay unavailable, contrasting against the broken [Tailscale, VPS] directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "tb-369-lan-xfer-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const lanIp = nonLoopbackLanIPv4();
    const cert = await desktopTls(root, [lanIp]);
    const tls = await loadHubTls({ cert: cert.cert, key: cert.key });

    // Unavailable VPS relay trap on a real HTTPS port: returns 503 and counts hits so a relay path can never mask LAN.
    let relayHits = 0;
    const relayServer: Server = createServer(tls, (_req, res) => {
      relayHits++;
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "relay_unavailable" }));
    });
    await new Promise<void>(resolve => relayServer.listen(0, lanIp, resolve));
    cleanups.push(() => new Promise<void>(resolve => relayServer.close(() => resolve())));
    const relayUrl = `https://${lanIp}:${(relayServer.address() as { port: number }).port}`;

    // Real receiver Hub bound on the host's non-loopback LAN IPv4 interface; sender Hub has Tailscale off.
    const desktop = await HubServer.start({ stateDir: path.join(root, "desktop"), host: lanIp, tls, exposure: "public" });
    cleanups.push(() => desktop.close());
    const sender = await HubServer.start({ stateDir: path.join(root, "sender") });
    cleanups.push(() => sender.close());

    const lanRoute: Route = { name: "Direct", url: desktop.url, certificateAuthority: cert.certificateAuthority };
    // Unreachable Tailscale CGNAT address (Tailscale is stopped on this host).
    const unreachableTailscale: Route = { name: "Tailscale", url: "https://100.64.0.1:8788", certificateAuthority: cert.certificateAuthority };
    const unavailableRelay: Route = { name: "VPS", url: relayUrl, certificateAuthority: cert.certificateAuthority };

    for (const hub of [sender, desktop]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('sender','Sender','fixture'),('receiver','Receiver','fixture')");
    }

    const seedDirectory = async (desktopRoutes: Route[], revision: number) => {
      const genesis = randomBytes(32).toString("base64url");
      const manifest: NetworkManifest = {
        v: 2,
        id: networkId(desktop.auth.publicKey, genesis),
        authorityKey: desktop.auth.publicKey,
        genesisNonce: genesis,
        name: "Same LAN",
        revision,
        hosts: [
          { publicKey: desktop.auth.publicKey, name: "Desktop", routes: desktopRoutes, protocol: 2, state: "active", revoked: false },
          { publicKey: sender.auth.publicKey, name: "Peer", routes: [], protocol: 2, state: "active", revoked: false },
        ],
        devices: [],
        revokedMembers: [],
        blockedBindings: [],
      };
      const signed = { manifest, signature: desktop.auth.signNetworkManifest(manifest) };
      for (const hub of [sender, desktop]) {
        await hub.store.db.run(
          "INSERT INTO meta(key,value) VALUES('private-network:v1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          [JSON.stringify({
            v: 1,
            routes: hub === desktop ? desktopRoutes : [],
            membership: signed,
            imported: {},
            revokedMembers: [],
            revokedHosts: [],
            retiredNetworks: [],
            admissions: [],
            peers: [],
            proofs: [],
            intents: {},
            lastSyncedAt: Date.now(),
            waiting: false,
          })],
        );
      }
    };

    // 1. Baseline contrast (pre-fix bug): directory overwritten to [Tailscale, VPS] with Tailscale off + relay unavailable.
    await seedDirectory([unreachableTailscale, unavailableRelay], 1);
    await desktop.botMessages.grant({ sourceHost: "Peer", sourceBot: "sender", targetBot: "receiver" }, async () => undefined);
    const invoke = (operation: any, data: Record<string, unknown> = {}, conversation?: string) =>
      sender.botMessages.local(
        { operation, host: messageHostId(desktop.auth.publicKey), bot: "receiver", requestId: randomUUID(), data, ...(conversation ? { conversation } : {}) },
        "sender",
        async () => undefined,
        true,
      ) as Promise<any>;

    await expect(invoke("resolve")).rejects.toThrow("bot_message_peer_unavailable_or_upgrade_required");
    // Reset relay counter after confirming the broken directory probed the unavailable relay fallback.
    expect(relayHits).toBeGreaterThanOrEqual(1);
    relayHits = 0;

    // 2. Fixed state: signed directory preserves [Direct (LAN), VPS] after Tailscale pairing prep.
    const preserved = mergeNetworkInviteRoute([lanRoute, unavailableRelay], unreachableTailscale, false);
    expect(preserved).toEqual([lanRoute, unavailableRelay]);
    await seedDirectory(preserved, 2);

    const resolved = await invoke("resolve");
    expect(resolved.hostId).toBe(messageHostId(desktop.auth.publicKey));

    for (const sizeMiB of [4, 16] as const) {
      const sizeBytes = sizeMiB * 1024 * 1024;
      const payload = randomBytes(sizeBytes);
      const expectedSha256 = createHash("sha256").update(payload).digest("hex");
      const started = performance.now();

      const upload = await invoke(
        "upload",
        { name: `synthetic-${sizeMiB}mb.bin`, mime: "application/octet-stream", size: sizeBytes, sha256: expectedSha256 },
        resolved.conversationId,
      );
      let chunksSent = 0;
      for (let offset = 0, index = 0; offset < sizeBytes; offset += CHUNK_BYTES, index++) {
        const slice = payload.subarray(offset, Math.min(offset + CHUNK_BYTES, sizeBytes));
        await invoke("chunk", { uploadId: upload.id, index, bytes: slice.toString("base64") }, resolved.conversationId);
        chunksSent++;
      }
      const completed = await invoke("complete", { uploadId: upload.id }, resolved.conversationId);
      expect(completed.id).toBe(upload.id);

      const sent = await invoke("send", { text: `LAN attachment ${sizeMiB} MiB`, attachments: [upload.id] }, resolved.conversationId);
      const receivedMsg = await desktop.store.messageForBot("receiver", sent.messageId);
      const fileBlock = receivedMsg.blocks.find(block => block.type === "file");
      expect(fileBlock).toMatchObject({ type: "file", attachmentId: upload.id, size: sizeBytes });

      const stored = await desktop.attachments.download({ botId: "receiver" }, upload.id);
      const storedBytes = await readFile(stored.path);
      const actualSha256 = createHash("sha256").update(storedBytes).digest("hex");
      expect(storedBytes.length).toBe(sizeBytes);
      expect(actualSha256).toBe(expectedSha256);
      expect(chunksSent).toBe(Math.ceil(sizeBytes / CHUNK_BYTES));
      expect(relayHits).toBe(0);
      console.log(
        `[issue-369-lan-e2e] size=${sizeBytes}B (${sizeMiB}MiB) chunks=${chunksSent} route=${lanRoute.url} relayHits=${relayHits} sha256=${actualSha256} elapsedMs=${Math.round(performance.now() - started)}`,
      );
    }
  }, 60_000);
});
