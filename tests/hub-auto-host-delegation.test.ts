import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashSecret } from "../src/hub/auth.js";
import { messageHostId } from "../src/hub/bot-messages.js";
import { desktopTls } from "../src/hub/desktop-tls.js";
import { updateCrossHostDispatchGrants } from "../src/hub/dispatch-remote.js";
import { networkId } from "../src/hub/private-network.js";
import { HubServer } from "../src/hub/server.js";
import { HubError } from "../src/hub/store.js";
import { loadHubTls } from "../src/hub/tls.js";
import { initializeHost } from "../src/host-cli/setup.js";
import { parseAutoEngineTarget } from "../src/client-protocol/bot-messages.js";
import {
  defaultDispatcherSettings,
  legacyDispatchTicket,
  type DispatchEngine,
} from "../src/client-protocol/dispatch.js";
import { selectBalancedHost, type HostBalanceCandidate } from "../src/client-protocol/host-balancer.js";
import type { NetworkManifest } from "../src/client-protocol/private-network.js";

const ENGINES: readonly DispatchEngine[] = ["codex", "claude", "kimi", "deepseek", "antigravity"];
const owner = { kind: "owner" as const, userId: "owner" };
const cleanups: Array<() => Promise<void>> = [];
const makeResources = (cpuPercent: number, memoryUsedPercent: number, activeTurns: number, activeTickets: number) => ({
  cpuPercent,
  cpuCores: 8,
  loadAvg1m: Math.round((cpuPercent / 100) * 8 * 100) / 100,
  memoryUsedPercent,
  memoryFreeBytes: Math.round(((100 - memoryUsedPercent) / 100) * 16 * 1024 ** 3),
  memoryTotalBytes: 16 * 1024 ** 3,
  activeTurns,
  activeTickets,
  capturedAt: Date.now(),
});

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

async function startThreeHostNetwork() {
  const root = await mkdtemp(path.join(tmpdir(), "tb-88-three-hosts-"));
  const aDir = path.join(root, "host-busy");
  const bDir = path.join(root, "host-less-often");
  const cDir = path.join(root, "host-idle");
  await Promise.all([initializeHost(bDir, "Workstation LessOften"), initializeHost(cDir, "Studio Idle")]);

  const address = Object.values(networkInterfaces()).flat().find(item => item?.family === "IPv4" && !item.internal)!.address;
  const cert = await desktopTls(root, [address]);
  const tls = await loadHubTls({ cert: cert.cert, key: cert.key });

  const hubA = await HubServer.start({ stateDir: aDir });
  const hubB = await HubServer.start({ stateDir: bDir, host: address, tls, exposure: "public" });
  const hubC = await HubServer.start({ stateDir: cDir, host: address, tls, exposure: "public" });
  cleanups.push(async () => {
    await Promise.allSettled([hubA.close(), hubB.close(), hubC.close()]);
    await rm(root, { recursive: true, force: true });
  });

  await hubA.profile.update({ name: "MacBook Busy", revision: 0 });
  await hubB.profile.update({ name: "Workstation LessOften", revision: 0 });
  await hubC.profile.update({ name: "Studio Idle", revision: 0 });

  const idA = messageHostId(hubA.auth.publicKey);
  const idB = messageHostId(hubB.auth.publicKey);
  const idC = messageHostId(hubC.auth.publicKey);

  const hosts = [
    { publicKey: hubA.auth.publicKey, name: "MacBook Busy", routes: [], protocol: 2 as const, state: "active" as const, revoked: false },
    { publicKey: hubB.auth.publicKey, name: "Workstation LessOften", routes: [{ name: "Direct" as const, url: hubB.url, certificateAuthority: cert.certificateAuthority }], protocol: 2 as const, state: "active" as const, revoked: false },
    { publicKey: hubC.auth.publicKey, name: "Studio Idle", routes: [{ name: "Direct" as const, url: hubC.url, certificateAuthority: cert.certificateAuthority }], protocol: 2 as const, state: "active" as const, revoked: false },
  ];
  const nonce = randomBytes(32).toString("base64url");
  const manifest: NetworkManifest = {
    v: 2,
    id: networkId(hubA.auth.publicKey, nonce),
    authorityKey: hubA.auth.publicKey,
    genesisNonce: nonce,
    name: "ThreeHostBalanceTest",
    revision: 1,
    hosts,
    devices: [],
    revokedMembers: [],
    blockedBindings: [],
  };
  const membership = { manifest, signature: hubA.auth.signNetworkManifest(manifest) };
  for (const [idx, hub] of ([hubA, hubB, hubC] as const).entries()) {
    await hub.store.db.run(
      "INSERT INTO meta(key,value) VALUES('private-network:v1',?)",
      [JSON.stringify({
        v: 1,
        routes: hosts[idx]!.routes,
        membership,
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
  return { root, aDir, bDir, cDir, hubA, hubB, hubC, idA, idB, idC };
}

describe("Issue #88: selection reasons, pre-start Host redirect, and Bot-to-Bot auto-host engine delegation", () => {
  it("returns deterministic selectionReason values and strips hostSelectionReason in legacy 1.6.0 wire projection", () => {
    const base = { online: true, engineAvailable: true, quotaExhausted: false, latencyMs: 12 };
    const candidates: HostBalanceCandidate[] = [
      { ...base, hostId: "h_busy", hostName: "Busy", preference: "normal", resources: makeResources(85, 82, 2, 1) },
      { ...base, hostId: "h_less", hostName: "Less", preference: "less_often", resources: makeResources(10, 25, 0, 0) },
      { ...base, hostId: "h_idle", hostName: "Idle", preference: "normal", resources: makeResources(12, 30, 0, 0) },
    ];
    const idlePick = selectBalancedHost(candidates, { requireResources: true });
    expect(idlePick.selected?.hostId).toBe("h_idle");
    expect(idlePick.selectionReason).toBe("least_busy");

    const preferPick = selectBalancedHost([
      ...candidates.slice(0, 2),
      { ...candidates[2]!, preference: "prefer" },
    ], { requireResources: true });
    expect(preferPick.selected?.hostId).toBe("h_idle");
    expect(preferPick.selectionReason).toBe("preferred");

    const lessOnlyPick = selectBalancedHost([candidates[1]!], { requireResources: true });
    expect(lessOnlyPick.selected?.hostId).toBe("h_less");
    expect(lessOnlyPick.selectionReason).toBe("less_often");

    expect(parseAutoEngineTarget("auto", "engine:codex")).toEqual({ engine: "codex" });
    expect(parseAutoEngineTarget("auto", "engine:claude@claude-sonnet-4-6")).toEqual({ engine: "claude", model: "claude-sonnet-4-6" });
    expect(parseAutoEngineTarget("macmini", "engine:codex")).toBeUndefined();

    const legacy = legacyDispatchTicket({
      id: "tk_1",
      dispatcherBotId: "disp",
      conversationId: "conv_1",
      title: "Test",
      status: "queued",
      paused: false,
      hostId: "hub_1",
      hostName: "Studio Idle",
      hostSelectionReason: "least_busy",
      attempts: [{
        id: "ta_1",
        botId: "w_1",
        engine: "codex",
        model: "",
        effort: "",
        conversationId: "c_1",
        inputMessageId: "m_1",
        hostId: "hub_1",
        hostName: "Studio Idle",
        hostSelectionReason: "least_busy",
        startedAt: 1,
      }],
      createdAt: 1,
      updatedAt: 1,
    });
    expect("hostSelectionReason" in legacy).toBe(false);
    expect("hostSelectionReason" in legacy.attempts[0]!).toBe(false);
  });

  it("dispatches across 3 TLS Hosts with visible hostSelectionReason, returns results to origin chat, and supports pre-start Host redirect", async () => {
    const { aDir, bDir, cDir, hubA, hubB, hubC, idA, idB, idC } = await startThreeHostNetwork();

    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort,role) VALUES('disp','Chief',?,'claude','','','dispatcher')", [hashSecret("disp-secret")]);
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort,role) VALUES('w_a_codex','Local Codex','fixture','codex','','','worker')");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort,role) VALUES('w_b_codex','Remote B Codex','fixture','codex','','','worker')");
    await hubC.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort,role) VALUES('w_c_codex','Remote C Codex','fixture','codex','','','worker')");
    const home = await hubA.store.createConversation("owner", ["disp"], "Chief Home", "home-3h");

    // Authorize Hub A's dispatcher on Hub B and Hub C.
    for (const remoteHub of [hubB, hubC]) {
      await updateCrossHostDispatchGrants(
        (remoteHub as any).remoteDispatchCtx,
        "owner",
        "owner-device",
        { operation: "cross-host-dispatch-grant", sourceHost: idA, sourceBot: "disp", allowed: true },
        async () => undefined,
        async () => undefined,
      );
    }

    const catalogFor = () => ({ engines: ENGINES.map(id => ({ id, available: id === "codex" || id === "claude", models: [{ id: "", efforts: [""] }], defaultModel: "", defaultEffort: "" })) });
    hubA.dispatch.workers = {
      catalog: async () => catalogFor(),
      dispatchWorker: async () => "w_a_codex",
      ticketWorkspace: async (_d, ticketId) => path.join(aDir, "tickets", ticketId),
    };
    (hubB.dispatch as { workers: unknown }).workers = {
      catalog: async () => catalogFor(),
      dispatchWorker: async () => "w_b_codex",
      ticketWorkspace: async (_d, ticketId) => path.join(bDir, "tickets", ticketId),
      remoteDispatchWorker: async () => "w_b_codex",
      remoteTicketWorkspace: async (_s: string, id: string) => ({ path: path.join(bDir, "remote", id) }),
    };
    (hubC.dispatch as { workers: unknown }).workers = {
      catalog: async () => catalogFor(),
      dispatchWorker: async () => "w_c_codex",
      ticketWorkspace: async (_d, ticketId) => path.join(cDir, "tickets", ticketId),
      remoteDispatchWorker: async () => "w_c_codex",
      remoteTicketWorkspace: async (_s: string, id: string) => ({ path: path.join(cDir, "remote", id) }),
    };

    // Configure 3 Hosts: Hub A busy (maxConcurrent=1 + 1 active working ticket), Hub B less_often, Hub C idle normal.
    await hubA.dispatch.updateSettings("owner", "disp", {
      settings: {
        ...defaultDispatcherSettings(),
        mode: "ask",
        maxConcurrent: 4,
        nodes: [
          { hostId: idA, enabled: true, maxConcurrent: 1, preference: "normal" },
          { hostId: idB, enabled: true, maxConcurrent: 2, preference: "less_often" },
          { hostId: idC, enabled: true, maxConcurrent: 2, preference: "normal" },
        ],
      },
      expectedRevision: (await hubA.dispatch.settings("owner", "disp")).revision,
    });
    // Saturate Hub A with 1 busy ticket so Hub A is busy/at capacity.
    await hubA.store.db.run(
      "INSERT INTO dispatch_tickets(id,dispatcher_bot_id,conversation_id,request_id,title,request,status,paused,attempts_json,host_id,host_name,created_at,updated_at) VALUES('tk_busy','disp',?,'req_busy','Busy job','busy','working',0,'[]',?,'MacBook Busy',1,1)",
      [home.id, idA],
    );

    // 1. Auto-select Host dispatch picks Hub C ("Studio Idle") with visible hostSelectionReason!
    const created = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_auto_1",
      title: "Run unit checks",
      request: "Run checks on the least busy machine",
      conversationId: home.id,
    });
    const dispatched = await hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_go_1",
      ticketId: created.id,
      engine: "codex",
      hostId: "auto",
    });
    expect(dispatched.hostId).toBe(idC);
    expect(dispatched.hostName).toBe("Studio Idle");
    expect(["least_busy", "low_load"]).toContain(dispatched.hostSelectionReason);
    expect(dispatched.attempts[0]?.hostSelectionReason).toBe(dispatched.hostSelectionReason);

    // Overview projection exposes hostName + hostSelectionReason for the task card UI.
    const overview = await hubA.dispatch.overview(owner, "disp", { conversationId: home.id, excerpts: true });
    const card = overview.tickets.find(t => t.id === created.id)!;
    expect(card.hostName).toBe("Studio Idle");
    expect(card.hostSelectionReason).toBe(dispatched.hostSelectionReason);

    // Attempting to redirect an already-working ticket MUST be rejected with 409 ticket_working.
    await expect(hubA.dispatch.redirect(owner, "disp", { ticketId: created.id, hostId: idB }))
      .rejects.toMatchObject({ code: "ticket_working", status: 409 });

    // Complete remote worker turn on Hub C -> sweep brings the result back to Hub A's originating conversation!
    const remoteAttempt = dispatched.attempts[0]!;
    await hubC.store.publishBotMessage("w_c_codex", {
      conversationId: remoteAttempt.remoteConversationId!,
      replyTo: remoteAttempt.remoteMessageId!,
      blocks: [{ type: "text", text: "All checks passed on Studio Idle!" }],
      status: "complete",
    });
    await hubC.store.acknowledgeDelivery("w_c_codex", remoteAttempt.remoteMessageId!);
    await hubA.dispatch.sweep();

    const settled = await hubA.dispatch.show(owner, created.id);
    expect(settled.status).toBe("needs_review");
    expect(settled.result).toContain("All checks passed on Studio Idle!");
    const homeMessages = await hubA.store.db.all<{ blocks_json: string }>(
      "SELECT blocks_json FROM messages WHERE conversation_id=? ORDER BY created_at ASC",
      [home.id],
    );
    expect(homeMessages.some(m => m.blocks_json.includes("All checks passed on Studio Idle!"))).toBe(true);

    // 2. Pre-start Host redirect on a queued ticket: initially planned on Studio Idle (least_busy),
    //    owner redirects BEFORE start to Workstation LessOften (manual), then re-picks with "auto" back to Studio Idle!
    const queued = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_queued_redirect",
      title: "Queued task",
      request: "Wait before starting",
      conversationId: home.id,
    });
    const redirectedManual = await hubA.dispatch.redirect(owner, "disp", {
      ticketId: queued.id,
      hostId: idB,
    });
    expect(redirectedManual.status).toBe("queued");
    expect(redirectedManual.hostId).toBe(idB);
    expect(redirectedManual.hostName).toBe("Workstation LessOften");
    expect(redirectedManual.hostSelectionReason).toBe("manual");

    const redirectedAuto = await hubA.dispatch.redirect(owner, "disp", {
      ticketId: queued.id,
      hostId: "auto",
    });
    expect(redirectedAuto.status).toBe("queued");
    expect(redirectedAuto.hostId).toBe(idC);
    expect(redirectedAuto.hostName).toBe("Studio Idle");
    expect(["least_busy", "low_load"]).toContain(redirectedAuto.hostSelectionReason);
  });

  it("delegates Bot-to-Bot work to auto/engine:<X> across 3 TLS Hosts by load/preference/spreading without leaking ungranted Bots", async () => {
    const { hubA, hubB, hubC, idA, idB, idC } = await startThreeHostNetwork();

    // Source Bot on Hub A + target Codex Bots on Hub A, Hub B, Hub C.
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES('coord','Coordinator','s','claude','',1)");
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES('codex_a','Codex Busy','s','codex','',1)");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES('codex_b','Codex LessOften','s','codex','',1)");
    await hubC.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES('codex_c','Codex Idle','s','codex','',1)");
    // Ungranted secret Bot on Hub C — must NEVER be chosen or leaked when ungranted.
    await hubC.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES('kimi_secret','Secret Kimi','s','kimi','',1)");

    // Grant coord -> codex_a, codex_b, codex_c (NOT kimi_secret).
    await hubA.botMessages.grant({ sourceHost: idA, sourceBot: "coord", targetBot: "codex_a" }, async () => undefined);
    await hubB.botMessages.grant({ sourceHost: idA, sourceBot: "coord", targetBot: "codex_b" }, async () => undefined);
    await hubC.botMessages.grant({ sourceHost: idA, sourceBot: "coord", targetBot: "codex_c" }, async () => undefined);

    // Deterministic Host resource telemetry: A busy, B idle, C idle.
    let resA = makeResources(86, 84, 3, 1);
    let resB = makeResources(14, 32, 0, 0);
    let resC = makeResources(12, 30, 0, 0);
    hubA.botMessages.readBalanceResources = async () => resA;
    hubB.botMessages.readBalanceResources = async () => resB;
    hubC.botMessages.readBalanceResources = async () => resC;

    // Set Hub B to less_often via owner balance preferences API.
    await hubA.botMessages.updateHostBalancePreferences("owner", "owner-dev", {
      hostPreferences: { [hubB.auth.publicKey]: "less_often" },
    });

    // 1. Delegate to auto/engine:codex -> MUST choose Hub C (Studio Idle, least_busy), NOT busy A or less_often B!
    const target1 = await hubA.botMessages.local({
      operation: "resolve",
      host: "auto",
      bot: "engine:codex",
      requestId: "auto_req_1",
      sourceBot: "coord",
      data: { newConversation: "Auto Delegation 1" },
    }, "coord", async () => undefined, true) as any;
    expect(target1).toMatchObject({
      hostId: idC,
      hostName: "Studio Idle",
      botId: "codex_c",
      botName: "Codex Idle",
      selectionReason: "least_busy",
    });

    // Idempotency: retrying with the same requestId stays pinned to Hub C even if preferences change!
    await hubA.botMessages.updateHostBalancePreferences("owner", "owner-dev", {
      hostPreferences: { [hubB.auth.publicKey]: "prefer" },
    });
    const replay1 = await hubA.botMessages.local({
      operation: "resolve",
      host: "auto",
      bot: "engine:codex",
      requestId: "auto_req_1",
      sourceBot: "coord",
      data: { newConversation: "Auto Delegation 1" },
    }, "coord", async () => undefined, true) as any;
    expect(replay1.hostId).toBe(idC);
    expect(replay1.botId).toBe("codex_c");

    // 2. With Hub B set to "prefer", a new request picks Hub B with selectionReason: "preferred"!
    const target2 = await hubA.botMessages.local({
      operation: "resolve",
      host: "auto",
      bot: "engine:codex",
      requestId: "auto_req_2",
      sourceBot: "coord",
      data: { newConversation: "Auto Delegation 2" },
    }, "coord", async () => undefined, true) as any;
    expect(target2).toMatchObject({
      hostId: idB,
      hostName: "Workstation LessOften",
      botId: "codex_b",
      selectionReason: "preferred",
    });

    // 3. Send message to chosen target & read reply via messages wait!
    const sent = await hubA.botMessages.local({
      operation: "send",
      host: target2.hostId,
      bot: target2.botId,
      conversation: target2.conversationId,
      requestId: "auto_req_2",
      sourceBot: "coord",
      data: { text: "Please analyze module X" },
    }, "coord", async () => undefined, true) as any;
    await hubB.store.publishBotMessage("codex_b", {
      conversationId: target2.conversationId,
      replyTo: sent.messageId,
      blocks: [{ type: "text", text: "Analysis from Workstation LessOften complete." }],
      status: "complete",
    });
    await hubB.store.acknowledgeDelivery("codex_b", sent.messageId);
    const waited = await hubA.botMessages.local({
      operation: "wait",
      host: target2.hostId,
      bot: target2.botId,
      conversation: target2.conversationId,
      requestId: "auto_req_2_wait",
      sourceBot: "coord",
      data: { messageId: sent.messageId },
    }, "coord", async () => undefined, true) as any;
    expect(waited.status).toBe("completed");
    expect(waited.text).toContain("Analysis from Workstation LessOften complete.");

    // 4. With Hub B and Hub C both normal & equally idle (and Hub A manual_only),
    //    consecutive delegations MUST spread across BOTH Hosts (never always pick the first one!).
    resB = makeResources(15, 30, 0, 0);
    resC = makeResources(15, 30, 0, 0);
    await hubA.botMessages.updateHostBalancePreferences("owner", "owner-dev", {
      hostPreferences: { [hubA.auth.publicKey]: "manual_only" },
    });
    const picks = new Set<string>();
    for (let i = 3; i <= 6; i++) {
      const t = await hubA.botMessages.local({
        operation: "resolve",
        host: "auto",
        bot: "engine:codex",
        requestId: `auto_spread_${i}`,
        sourceBot: "coord",
        data: { newConversation: `Spread ${i}` },
      }, "coord", async () => undefined, true) as any;
      picks.add(t.hostId);
    }
    expect(picks.has(idB)).toBe(true);
    expect(picks.has(idC)).toBe(true);
    expect(picks.has(idA)).toBe(false);

    // 5. Ungranted engine (kimi_secret has NO grant) MUST fail with 409 bot_message_no_eligible_host and leak nothing!
    await expect(hubA.botMessages.local({
      operation: "resolve",
      host: "auto",
      bot: "engine:kimi",
      requestId: "auto_kimi_denied",
      sourceBot: "coord",
      data: { newConversation: "Unauthorized Engine" },
    }, "coord", async () => undefined, true)).rejects.toMatchObject({ code: "bot_message_no_eligible_host", status: 409 });
  });

  it("R2: excludes offline Bots from auto-delegation, enforces final probe auth fence on mid-probe revoke, and fences pre-start redirect against in-flight scheduler sweep (#88)", async () => {
    const { hubA, hubB, hubC, idA, idB, idC, aDir, bDir, cDir } = await startThreeHostNetwork();

    // This case advances each reconciliation explicitly, including an in-flight sweep.
    // A real-time background sweep can otherwise consume a one-shot failure between assertions.
    await Promise.all([hubA.dispatch.stop(), hubB.dispatch.stop(), hubC.dispatch.stop()]);

    // --- 1. Offline granted Bot on healthy low-load remote Host MUST NOT be selected or get a dead chat ---
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES('coord','Coordinator','s','claude','',1)");
    await hubC.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES('codex_offline','Codex Offline','s','codex','',0)");
    await hubC.botMessages.grant({ sourceHost: idA, sourceBot: "coord", targetBot: "codex_offline" }, async () => undefined);
    hubC.botMessages.readBalanceResources = async () => makeResources(5, 20, 0, 0);

    await expect(hubA.botMessages.local({
      operation: "resolve",
      host: "auto",
      bot: "engine:codex",
      requestId: "auto_offline_only",
      sourceBot: "coord",
      data: { newConversation: "Must Not Create On Offline Bot" },
    }, "coord", async () => undefined, true)).rejects.toMatchObject({ code: "bot_message_no_eligible_host", status: 409 });

    const deadChats = await hubC.store.db.all("SELECT id FROM conversations WHERE title='Must Not Create On Offline Bot'");
    expect(deadChats).toHaveLength(0);

    // --- 2. Final authorization fence: revoking grant while engine-probe reads resources blocks disclosure ---
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,online) VALUES('codex_live','Codex Live','s','codex','',1)");
    await hubB.botMessages.grant({ sourceHost: idA, sourceBot: "coord", targetBot: "codex_live" }, async () => undefined);
    hubB.botMessages.readBalanceResources = async () => {
      // Simulate revocation occurring between initial grant lookup and probe response!
      await hubB.botMessages.revoke({ sourceHost: idA, sourceBot: "coord", targetBot: "codex_live" }, async () => undefined);
      return makeResources(10, 25, 0, 0);
    };
    await expect(hubA.botMessages.local({
      operation: "resolve",
      host: "auto",
      bot: "engine:codex",
      requestId: "auto_mid_probe_revoked",
      sourceBot: "coord",
      data: { newConversation: "Must Not Leak Revoked Bot" },
    }, "coord", async () => undefined, true)).rejects.toMatchObject({ code: "bot_message_no_eligible_host", status: 409 });

    // --- 3. Pre-start redirect vs in-flight autoAdvanceQueuedBatches sweep: stale C plan MUST NOT start on C ---
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online,role) VALUES('disp','Chief of Staff','s','codex',1,'dispatcher')");
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online,role) VALUES('w_a_codex','Worker A','s','codex',1,'worker')");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online,role) VALUES('w_b_codex','Worker B','s','codex',1,'worker')");
    await hubC.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online,role) VALUES('w_c_codex','Worker C','s','codex',1,'worker')");
    const home = await hubA.store.createConversation("owner", ["disp"], "Redirect Race Chat", "c_disp_race");

    for (const remoteHub of [hubB, hubC]) {
      await updateCrossHostDispatchGrants(
        (remoteHub as any).remoteDispatchCtx,
        "owner",
        "owner-device",
        { operation: "cross-host-dispatch-grant", sourceHost: idA, sourceBot: "disp", allowed: true },
        async () => undefined,
        async () => undefined,
      );
    }
    const catalogFor = () => ({ engines: ENGINES.map(id => ({ id, available: id === "codex" || id === "claude", models: [{ id: "", efforts: [""] }], defaultModel: "", defaultEffort: "" })) });

    (hubA.dispatch as { workers: unknown }).workers = {
      catalog: async () => catalogFor(),
      dispatchWorker: async () => "w_a_codex",
      ticketWorkspace: async (_d, ticketId) => path.join(aDir, "tickets", ticketId),
      remoteDispatchWorker: async () => "w_a_codex",
      remoteTicketWorkspace: async (_s: string, id: string) => ({ path: path.join(aDir, "remote", id) }),
    };
    (hubB.dispatch as { workers: unknown }).workers = {
      catalog: async () => catalogFor(),
      dispatchWorker: async () => "w_b_codex",
      ticketWorkspace: async (_d, ticketId) => path.join(bDir, "tickets", ticketId),
      remoteDispatchWorker: async () => "w_b_codex",
      remoteTicketWorkspace: async (_s: string, id: string) => ({ path: path.join(bDir, "remote", id) }),
    };
    (hubC.dispatch as { workers: unknown }).workers = {
      catalog: async () => catalogFor(),
      dispatchWorker: async () => "w_c_codex",
      ticketWorkspace: async (_d, ticketId) => path.join(cDir, "tickets", ticketId),
      remoteDispatchWorker: async () => "w_c_codex",
      remoteTicketWorkspace: async (_s: string, id: string) => ({ path: path.join(cDir, "remote", id) }),
    };

    await hubA.dispatch.updateSettings("owner", "disp", {
      settings: {
        ...defaultDispatcherSettings(),
        mode: "auto",
        maxConcurrent: 4,
        nodes: [
          { hostId: idA, enabled: false, maxConcurrent: 1, preference: "manual_only" },
          { hostId: idB, enabled: true, maxConcurrent: 2, preference: "less_often" },
          { hostId: idC, enabled: true, maxConcurrent: 4, preference: "normal" },
        ],
      },
      expectedRevision: (await hubA.dispatch.settings("owner", "disp")).revision,
    });

    // Plan a queued batch ticket targeting Host C (Studio Idle).
    const planned = await hubA.dispatch.plan(owner, "disp", {
      requestId: "req_race_plan",
      conversationId: home.id,
      engine: "codex",
      request: "Must land on redirected Host B",
      items: ["Race job"],
      create: true,
    });
    const raceTicket = planned.tickets[0]!;
    expect(raceTicket.status).toBe("queued");
    expect(raceTicket.hostId).toBe(idC);

    // Pause the FIRST nodes() call inside sweep() so owner redirects from C -> B while sweep holds the stale C snapshot!
    const origNodes = hubA.dispatch.nodes.bind(hubA.dispatch);
    let pauseOnce = true;
    let nodesEntered!: () => void;
    const enteredPromise = new Promise<void>(r => { nodesEntered = r; });
    let releaseNodes!: () => void;
    const gate = new Promise<void>(r => { releaseNodes = r; });
    hubA.dispatch.nodes = async (a, d) => {
      const snap = await origNodes(a, d);
      if (pauseOnce) {
        pauseOnce = false;
        nodesEntered();
        await gate;
      }
      return snap;
    };

    const sweep1 = hubA.dispatch.sweep();
    await enteredPromise;

    // While sweep1 is mid-probe with stale C snapshot, owner redirects ticket to Host B!
    const redirected = await hubA.dispatch.redirect(owner, "disp", { ticketId: raceTicket.id, hostId: idB });
    expect(redirected.status).toBe("queued");
    expect(redirected.hostId).toBe(idB);

    // Release sweep1 -> stale C snapshot MUST be rejected via route_version; NO attempt on C!
    releaseNodes();
    await sweep1;
    const afterSweep1 = await hubA.dispatch.show(owner, raceTicket.id);
    expect(afterSweep1.attempts.some(a => a.hostId === idC)).toBe(false);

    // Next sweep dispatches cleanly on the redirected Host B!
    await hubA.dispatch.sweep();
    const afterSweep2 = await hubA.dispatch.show(owner, raceTicket.id);
    expect(afterSweep2.status).toBe("working");
    expect(afterSweep2.hostId).toBe(idB);
    expect(afterSweep2.attempts).toHaveLength(1);
    expect(afterSweep2.attempts[0]?.hostId).toBe(idB);
    expect(afterSweep2.attempts[0]?.hostSelectionReason).toBe("manual");

    // --- 4. R3: In-flight remote dispatch/run (Host C already accepted, ack delayed) AND uncertain lost ack
    //        MUST reject pre-start redirect with 409 ticket_working so Host A never claims queued/B! ---
    const inFlightTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r3_inflight",
      title: "In-flight remote job",
      request: "Execute on C",
      conversationId: home.id,
    });
    const origCallPeer = hubA.dispatch.remote!.callPeer.bind(hubA.dispatch.remote!);
    let enteredC!: () => void;
    const enteredCPromise = new Promise<void>(r => { enteredC = r; });
    let releaseCAck!: () => void;
    const cAckGate = new Promise<void>(r => { releaseCAck = r; });
    let delayOnce = true;
    let dropUncertainOnce = false;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && delayOnce) {
        delayOnce = false;
        // Let Host C genuinely accept and start the remote ticket first, THEN hold the reply!
        const realReply = await origCallPeer(host, sourceBot, routePath, data, requestId);
        enteredC();
        await cAckGate;
        return realReply;
      }
      if (routePath === "/api/bot-messages/dispatch/run" && dropUncertainOnce) {
        dropUncertainOnce = false;
        await origCallPeer(host, sourceBot, routePath, data, requestId);
        throw new Error("simulated_transport_reset_after_remote_accept");
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    const dispatchingC = hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r3_go_c",
      ticketId: inFlightTicket.id,
      hostId: idC,
      engine: "codex",
    });
    await enteredCPromise;
    // Host C already accepted the ticket and started working; redirect MUST fail with 409 ticket_working!
    await expect(hubA.dispatch.redirect(owner, "disp", { ticketId: inFlightTicket.id, hostId: idB }))
      .rejects.toMatchObject({ code: "ticket_working", status: 409 });
    releaseCAck();
    const committedC = await dispatchingC;
    expect(committedC.status).toBe("working");
    expect(committedC.hostId).toBe(idC);

    // Uncertain transport failure after remote C accepted -> redirect MUST STILL reject with 409 ticket_working!
    const uncertainTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r3_uncertain",
      title: "Uncertain remote ack job",
      request: "Execute on C with lost ack",
      conversationId: home.id,
    });
    dropUncertainOnce = true;
    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r3_go_uncertain",
      ticketId: uncertainTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toThrow("simulated_transport_reset_after_remote_accept");
    await expect(hubA.dispatch.redirect(owner, "disp", { ticketId: uncertainTicket.id, hostId: idB }))
      .rejects.toMatchObject({ code: "ticket_working", status: 409 });

    // --- 5. R4: Same requestId + same input retry recovers the existing remote attempt without duplicate execution;
    //        different requestId still rejects with 409 ticket_already_working! ---
    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r4_different_id",
      ticketId: uncertainTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toMatchObject({ code: "ticket_already_working", status: 409 });

    const remoteRowsBeforeRetry = await hubC.store.db.all<{ id: string }>(
      "SELECT id FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C with lost ack"],
    );
    expect(remoteRowsBeforeRetry).toHaveLength(1);
    const recovered = await hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r3_go_uncertain",
      ticketId: uncertainTicket.id,
      hostId: idC,
      engine: "codex",
    });
    expect(recovered.status).toBe("working");
    expect(recovered.hostId).toBe(idC);
    expect(recovered.attempts).toHaveLength(1);
    expect(recovered.attempts[0]?.remoteTicketId).toBe(remoteRowsBeforeRetry[0]!.id);
    const remoteRowsAfterRetry = await hubC.store.db.all<{ id: string }>(
      "SELECT id FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C with lost ack"],
    );
    expect(remoteRowsAfterRetry).toHaveLength(1);

    // --- 6. R4: Cancelling an uncertain remote start sends /dispatch/stop to Host C, keeps pending-confirmation
    //        state (status='working', paused=true) until Host C confirms stop, and retries across transient errors! ---
    const cancelUncertainTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r4_cancel_uncertain",
      title: "Uncertain cancel job",
      request: "Execute on C then cancel after lost ack",
      conversationId: home.id,
    });
    let stopCallsToC = 0;
    let failStopOnce = false;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && dropUncertainOnce) {
        dropUncertainOnce = false;
        const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
        // Mark the remote delivery as already dispatched to Gateway (active running turn on Host C!)
        await hubC.store.db.run(
          "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
          [accepted.messageId, accepted.botId],
        );
        throw new Error("simulated_lost_ack_active_remote_turn");
      }
      if (routePath === "/api/bot-messages/dispatch/stop") {
        stopCallsToC += 1;
        if (failStopOnce) {
          failStopOnce = false;
          throw new Error("simulated_transient_stop_network_error");
        }
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    dropUncertainOnce = true;
    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r4_go_cancel",
      ticketId: cancelUncertainTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toThrow("simulated_lost_ack_active_remote_turn");

    // (a) Cancel while Host C stop RPC hits transient error -> MUST stay status='working', paused=true (pending!)
    //     and MUST retain durable marker (NOT falsely report cancelled!).
    failStopOnce = true;
    const cancelPendingNet = await hubA.dispatch.update(owner, "disp", {
      ticketId: cancelUncertainTicket.id,
      status: "cancelled",
    });
    expect(stopCallsToC).toBe(1);
    expect(cancelPendingNet.status).toBe("working");
    expect(cancelPendingNet.paused).toBe(true);
    const markerKept = await hubA.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      [`dispatch:uncertain-start:${cancelUncertainTicket.id}`],
    );
    expect(markerKept).toBeTruthy();

    // (b) Sweep retries /dispatch/stop -> Host C records stop_requested='cancel' on the active remote ticket;
    //     source reconciles remoteTicketId and STILL stays working/paused until worker confirms stop!
    await hubA.dispatch.sweep();
    expect(stopCallsToC).toBeGreaterThanOrEqual(2);
    const remoteCancelRow = await hubC.store.db.get<{ id: string; input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT id,input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C then cancel after lost ack"],
    );
    expect(remoteCancelRow?.stop_requested).toBe("cancel");
    const afterStopSent = await hubA.dispatch.show(owner, cancelUncertainTicket.id);
    expect(afterStopSent.status).toBe("working");
    expect(afterStopSent.paused).toBe(true);
    expect(afterStopSent.attempts.at(-1)?.remoteTicketId).toBe(remoteCancelRow!.id);
    expect(afterStopSent.attempts.at(-1)?.stopRequested).toBe("cancel");

    // (c) Worker on Host C finishes stopping (delivery failed/interrupted) -> next sweep confirms and settles to cancelled!
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [remoteCancelRow!.input_message_id, remoteCancelRow!.bot_id],
    );
    await hubA.dispatch.sweep();
    const settledCancelled = await hubA.dispatch.show(owner, cancelUncertainTicket.id);
    expect(settledCancelled.status).toBe("cancelled");

    // --- 7. R5: Concurrent background status reconcile + same-requestId retry race MUST NOT
    //        return 409 or send a spurious /dispatch/stop that cancels the live reconciled attempt! ---
    const reconcileRetryRaceTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r5_race_create",
      title: "Uncertain reconcile vs retry race",
      request: "Execute on C and interleave status reconcile with retry",
      conversationId: home.id,
    });
    let raceDropFirstRun = true;
    let raceHoldStatus = false;
    let raceHoldRetryRun = false;
    let raceStatusArrived!: () => void;
    const raceStatusArrivedPromise = new Promise<void>(r => { raceStatusArrived = r; });
    let raceReleaseStatus!: () => void;
    const raceStatusGate = new Promise<void>(r => { raceReleaseStatus = r; });
    let raceRetryRunArrived!: () => void;
    const raceRetryRunArrivedPromise = new Promise<void>(r => { raceRetryRunArrived = r; });
    let raceReleaseRetryRun!: () => void;
    const raceRetryRunGate = new Promise<void>(r => { raceReleaseRetryRun = r; });
    let raceStopCalls = 0;

    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && raceDropFirstRun) {
        raceDropFirstRun = false;
        await origCallPeer(host, sourceBot, routePath, data, requestId);
        throw new Error("simulated_r5_lost_ack");
      }
      if (routePath === "/api/bot-messages/dispatch/status" && raceHoldStatus) {
        raceHoldStatus = false;
        const reply = await origCallPeer(host, sourceBot, routePath, data, requestId);
        raceStatusArrived();
        await raceStatusGate;
        return reply;
      }
      if (routePath === "/api/bot-messages/dispatch/run" && raceHoldRetryRun) {
        raceHoldRetryRun = false;
        const reply = await origCallPeer(host, sourceBot, routePath, data, requestId);
        raceRetryRunArrived();
        await raceRetryRunGate;
        return reply;
      }
      if (routePath === "/api/bot-messages/dispatch/stop") {
        raceStopCalls += 1;
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r5_race_go",
      ticketId: reconcileRetryRaceTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toThrow("simulated_r5_lost_ack");

    // Start background sweep (/dispatch/status) FIRST, wait until /dispatch/status is in-flight
    // with Host C's reply, THEN start same-requestId retry (/dispatch/run) concurrently.
    raceHoldStatus = true;
    raceHoldRetryRun = true;
    const sweepRace = hubA.dispatch.sweep();
    await raceStatusArrivedPromise;
    const retryRace = hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r5_race_go",
      ticketId: reconcileRetryRaceTicket.id,
      hostId: idC,
      engine: "codex",
    });
    await raceRetryRunArrivedPromise;

    // Release background status reconcile FIRST so it commits the working attempt before retry commits!
    raceReleaseStatus();
    await sweepRace;
    const afterBgReconcile = await hubA.dispatch.show(owner, reconcileRetryRaceTicket.id);
    expect(afterBgReconcile.status).toBe("working");
    expect(afterBgReconcile.attempts).toHaveLength(1);

    // Now release the same-requestId retry: it MUST succeed idempotently with ZERO /dispatch/stop calls!
    raceReleaseRetryRun();
    const retryResult = await retryRace;
    expect(retryResult.status).toBe("working");
    expect(retryResult.attempts).toHaveLength(1);
    expect(retryResult.attempts[0]?.remoteTicketId).toBe(afterBgReconcile.attempts[0]?.remoteTicketId);
    expect(raceStopCalls).toBe(0);
    const raceRemoteRow = await hubC.store.db.get<{ id: string; status: string; stop_requested: string | null }>(
      "SELECT id,status,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C and interleave status reconcile with retry"],
    );
    expect(raceRemoteRow?.status).toBe("working");
    expect(raceRemoteRow?.stop_requested).toBeNull();

    // --- 8. R5: Missing peer in networkPeers() OR 403/410 on /dispatch/stop MUST NOT falsely mark
    //        a live remote task cancelled or delete its durable uncertain-start marker! ---
    const missingPeerTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r5_missing_peer_create",
      title: "Missing peer cancel job",
      request: "Execute on C then omit C from peers and return 403/410 before recovering",
      conversationId: home.id,
    });
    const origNetworkPeers = hubA.dispatch.remote!.networkPeers.bind(hubA.dispatch.remote!);
    let omitHostCFromPeers = false;
    let injectedStopStatus: number | undefined;
    let missingPeerStopCalls = 0;
    let dropMissingPeerRun = true;

    hubA.dispatch.remote!.networkPeers = async () => {
      const peers = await origNetworkPeers();
      if (!omitHostCFromPeers) return peers;
      return peers.filter(p => messageHostId(p.publicKey) !== idC);
    };
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && dropMissingPeerRun) {
        dropMissingPeerRun = false;
        const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
        await hubC.store.db.run(
          "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
          [accepted.messageId, accepted.botId],
        );
        throw new Error("simulated_r5_missing_peer_lost_ack");
      }
      if (routePath === "/api/bot-messages/dispatch/stop") {
        missingPeerStopCalls += 1;
        if (injectedStopStatus !== undefined) {
          const code = injectedStopStatus === 403 ? "bot_message_not_authorized" : "bot_deleted";
          const status = injectedStopStatus;
          injectedStopStatus = undefined;
          throw new HubError(code, status);
        }
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r5_missing_peer_go",
      ticketId: missingPeerTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toThrow("simulated_r5_missing_peer_lost_ack");

    // (a) Cancel while Host C is temporarily missing from networkPeers():
    //     MUST stay status='working', paused=true and retain durable marker (0 stop calls, NOT cancelled!).
    omitHostCFromPeers = true;
    const cancelledWhilePeerMissing = await hubA.dispatch.update(owner, "disp", {
      ticketId: missingPeerTicket.id,
      status: "cancelled",
    });
    expect(cancelledWhilePeerMissing.status).toBe("working");
    expect(cancelledWhilePeerMissing.paused).toBe(true);
    expect(missingPeerStopCalls).toBe(0);
    expect(await hubA.store.db.get("SELECT value FROM meta WHERE key=?", [`dispatch:uncertain-start:${missingPeerTicket.id}`])).toBeTruthy();

    // (b) Restore peer, but /dispatch/stop returns 403 then 410:
    //     neither 403 nor 410 proves the remote task stopped -> MUST stay working/paused & retain marker!
    omitHostCFromPeers = false;
    injectedStopStatus = 403;
    await hubA.dispatch.sweep();
    expect(missingPeerStopCalls).toBe(1);
    const after403 = await hubA.dispatch.show(owner, missingPeerTicket.id);
    expect(after403.status).toBe("working");
    expect(after403.paused).toBe(true);
    expect(await hubA.store.db.get("SELECT value FROM meta WHERE key=?", [`dispatch:uncertain-start:${missingPeerTicket.id}`])).toBeTruthy();

    injectedStopStatus = 410;
    await hubA.dispatch.sweep();
    expect(missingPeerStopCalls).toBe(2);
    const after410 = await hubA.dispatch.show(owner, missingPeerTicket.id);
    expect(after410.status).toBe("working");
    expect(after410.paused).toBe(true);
    expect(await hubA.store.db.get("SELECT value FROM meta WHERE key=?", [`dispatch:uncertain-start:${missingPeerTicket.id}`])).toBeTruthy();

    // (c) Auth/peer healthy again -> sweep delivers /dispatch/stop to Host C, Host C records stop_requested='cancel',
    //     source reconciles remoteTicketId and STILL waits for worker stop confirmation!
    await hubA.dispatch.sweep();
    expect(missingPeerStopCalls).toBeGreaterThanOrEqual(3);
    const remoteMissingRow = await hubC.store.db.get<{ id: string; input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT id,input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C then omit C from peers and return 403/410 before recovering"],
    );
    expect(remoteMissingRow?.stop_requested).toBe("cancel");
    const afterRecoveredStop = await hubA.dispatch.show(owner, missingPeerTicket.id);
    expect(afterRecoveredStop.status).toBe("working");
    expect(afterRecoveredStop.paused).toBe(true);
    expect(afterRecoveredStop.attempts.at(-1)?.remoteTicketId).toBe(remoteMissingRow!.id);

    // (d) Even after attempt is reconciled, omitting peer or getting 403/410 on notifyStop MUST NOT prematurely cancel!
    omitHostCFromPeers = true;
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, missingPeerTicket.id)).status).toBe("working");
    omitHostCFromPeers = false;
    injectedStopStatus = 403;
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, missingPeerTicket.id)).status).toBe("working");

    // (e) Worker on Host C finishes stopping -> sweep confirms and settles to cancelled!
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [remoteMissingRow!.input_message_id, remoteMissingRow!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, missingPeerTicket.id)).status).toBe("cancelled");

    // --- 9. R6: Pause then Cancel while the pause /dispatch/stop reply is in flight MUST preserve
    //        cancel intent, send /dispatch/stop(action='cancel') to Host C, and settle to cancelled! ---
    const pauseThenCancelTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r6_pause_cancel_create",
      title: "Pause overtaken by cancel job",
      request: "Execute on C, lose ack, pause then cancel before pause ack returns",
      conversationId: home.id,
    });
    let r6DropRun = true;
    let r6HoldPauseStop = true;
    let r6PauseAckEntered!: () => void;
    const r6PauseAckEnteredPromise = new Promise<void>(r => { r6PauseAckEntered = r; });
    let r6ReleasePauseAck!: () => void;
    const r6PauseAckGate = new Promise<void>(r => { r6ReleasePauseAck = r; });
    const r6StopActions: string[] = [];

    hubA.dispatch.remote!.networkPeers = origNetworkPeers;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && r6DropRun) {
        r6DropRun = false;
        const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
        await hubC.store.db.run(
          "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
          [accepted.messageId, accepted.botId],
        );
        throw new Error("simulated_r6_lost_ack");
      }
      if (routePath === "/api/bot-messages/dispatch/stop") {
        const stopBody = data as { action?: string };
        r6StopActions.push(String(stopBody.action));
        const reply = await origCallPeer(host, sourceBot, routePath, data, requestId);
        if (stopBody.action === "pause" && r6HoldPauseStop) {
          r6HoldPauseStop = false;
          r6PauseAckEntered();
          await r6PauseAckGate;
        }
        return reply;
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r6_pause_cancel_go",
      ticketId: pauseThenCancelTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toThrow("simulated_r6_lost_ack");

    // Step 1: Owner clicks pause -> Host C receives pause, pause reply is held on the wire.
    const pausePromise = hubA.dispatch.action("owner", pauseThenCancelTicket.id, {
      requestId: "req_r6_action_pause",
      action: "pause",
    });
    await r6PauseAckEnteredPromise;

    // Step 2: Before pause reply returns, owner clicks cancel -> durable marker upgrades pause -> cancel!
    const cancelPromise = hubA.dispatch.action("owner", pauseThenCancelTicket.id, {
      requestId: "req_r6_action_cancel",
      action: "cancel",
    });
    await vi.waitFor(async () => {
      const m = await hubA.store.db.get<{ value: string }>(
        "SELECT value FROM meta WHERE key=?",
        [`dispatch:uncertain-start:${pauseThenCancelTicket.id}`],
      );
      expect(JSON.parse(m!.value).stopRequested).toBe("cancel");
    }, { timeout: 3_000 });

    // Step 3: Release the older pause reply -> MUST preserve cancel intent and send action='cancel' to Host C!
    r6ReleasePauseAck();
    await Promise.all([pausePromise, cancelPromise]);

    const afterPauseCancel = await hubA.dispatch.show(owner, pauseThenCancelTicket.id);
    expect(afterPauseCancel.status).toBe("working");
    expect(afterPauseCancel.paused).toBe(true);
    expect(afterPauseCancel.attempts.at(-1)?.stopRequested).toBe("cancel");
    expect(r6StopActions).toContain("cancel");
    const r6RemoteRow = await hubC.store.db.get<{ id: string; input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT id,input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, lose ack, pause then cancel before pause ack returns"],
    );
    expect(r6RemoteRow?.stop_requested).toBe("cancel");

    // Step 4: Sweep also sends cancel (never downgrades to pause), and once C worker stops it settles to cancelled!
    await hubA.dispatch.sweep();
    expect(r6StopActions.at(-1)).toBe("cancel");
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [r6RemoteRow!.input_message_id, r6RemoteRow!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, pauseThenCancelTicket.id)).status).toBe("cancelled");

    // --- 10. R7: Persisted cancel during a same-requestId retry MUST survive BOTH a second lost ack
    //         AND a 403 rejection on the retry, so subsequent sweep delivers cancel to Host C! ---
    const r7LostRetryTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r7_lost_retry_create",
      title: "Cancel during retry with 2nd lost ack",
      request: "Execute on C, lose 1st ack, cancel during retry, lose 2nd ack",
      conversationId: home.id,
    });
    let r7RunCount = 0;
    let r7RetryEntered!: () => void;
    const r7RetryEnteredPromise = new Promise<void>(r => { r7RetryEntered = r; });
    let r7ReleaseRetry!: () => void;
    const r7RetryGate = new Promise<void>(r => { r7ReleaseRetry = r; });
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run") {
        r7RunCount += 1;
        if (r7RunCount === 1) {
          const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
          await hubC.store.db.run(
            "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
            [accepted.messageId, accepted.botId],
          );
          throw new Error("simulated_r7_first_lost_ack");
        }
        if (r7RunCount === 2) {
          await origCallPeer(host, sourceBot, routePath, data, requestId);
          r7RetryEntered();
          await r7RetryGate;
          throw new Error("simulated_r7_second_lost_ack");
        }
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r7_lost_retry_go",
      ticketId: r7LostRetryTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toThrow("simulated_r7_first_lost_ack");

    const retry2Promise = hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r7_lost_retry_go",
      ticketId: r7LostRetryTicket.id,
      hostId: idC,
      engine: "codex",
    });
    await r7RetryEnteredPromise;
    await hubA.dispatch.action("owner", r7LostRetryTicket.id, {
      requestId: "req_r7_cancel_during_retry2",
      action: "cancel",
    });
    r7ReleaseRetry();
    await expect(retry2Promise).rejects.toThrow("simulated_r7_second_lost_ack");

    // Durable cancel intent MUST still be present in uncertain marker (NOT overwritten)!
    const r7Marker1 = await hubA.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      [`dispatch:uncertain-start:${r7LostRetryTicket.id}`],
    );
    expect(JSON.parse(r7Marker1!.value).stopRequested).toBe("cancel");

    await hubA.dispatch.sweep();
    const r7Remote1 = await hubC.store.db.get<{ id: string; input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT id,input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, lose 1st ack, cancel during retry, lose 2nd ack"],
    );
    expect(r7Remote1?.stop_requested).toBe("cancel");
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [r7Remote1!.input_message_id, r7Remote1!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r7LostRetryTicket.id)).status).toBe("cancelled");

    // Case B: Cancel during retry that receives real 403 (temporary grant revoke on Host C)
    // MUST NOT delete the uncertain marker; once grant is restored, sweep cancels Host C!
    const r7DeniedRetryTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r7_denied_retry_create",
      title: "Cancel during retry with 403",
      request: "Execute on C, lose 1st ack, cancel during retry, retry hits 403",
      conversationId: home.id,
    });
    let r7bRunCount = 0;
    let r7bRetryEntered!: () => void;
    const r7bRetryEnteredPromise = new Promise<void>(r => { r7bRetryEntered = r; });
    let r7bReleaseRetry!: () => void;
    const r7bRetryGate = new Promise<void>(r => { r7bReleaseRetry = r; });
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run") {
        r7bRunCount += 1;
        if (r7bRunCount === 1) {
          const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
          await hubC.store.db.run(
            "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
            [accepted.messageId, accepted.botId],
          );
          throw new Error("simulated_r7b_first_lost_ack");
        }
        if (r7bRunCount === 2) {
          r7bRetryEntered();
          await r7bRetryGate;
          return origCallPeer(host, sourceBot, routePath, data, requestId);
        }
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r7_denied_retry_go",
      ticketId: r7DeniedRetryTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toThrow("simulated_r7b_first_lost_ack");

    const retry2DeniedPromise = hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r7_denied_retry_go",
      ticketId: r7DeniedRetryTicket.id,
      hostId: idC,
      engine: "codex",
    });
    await r7bRetryEnteredPromise;
    await hubA.dispatch.action("owner", r7DeniedRetryTicket.id, {
      requestId: "req_r7b_cancel_during_retry2",
      action: "cancel",
    });
    // Temporarily revoke remote dispatch grant on Host C so retry #2 gets a real 403!
    await updateCrossHostDispatchGrants(
      { store: hubC.store, auth: hubC.auth, network: hubC.network, attachments: hubC.attachments, conversationCreated: () => {}, stop: async () => undefined },
      "owner", "dev_c",
      { operation: "cross-host-dispatch-grant", sourceHost: idA, sourceBot: "disp", allowed: false },
      async () => undefined, async () => undefined,
    );
    r7bReleaseRetry();
    await expect(retry2DeniedPromise).rejects.toMatchObject({ status: 403 });

    // Uncertain marker with stopRequested='cancel' MUST STILL exist!
    const r7Marker2 = await hubA.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      [`dispatch:uncertain-start:${r7DeniedRetryTicket.id}`],
    );
    expect(JSON.parse(r7Marker2!.value).stopRequested).toBe("cancel");

    // Restore grant on Host C -> sweep delivers cancel and settles after worker stops!
    await updateCrossHostDispatchGrants(
      { store: hubC.store, auth: hubC.auth, network: hubC.network, attachments: hubC.attachments, conversationCreated: () => {}, stop: async () => undefined },
      "owner", "dev_c",
      { operation: "cross-host-dispatch-grant", sourceHost: idA, sourceBot: "disp", allowed: true },
      async () => undefined, async () => undefined,
    );
    await hubA.dispatch.sweep();
    const r7Remote2 = await hubC.store.db.get<{ id: string; input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT id,input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, lose 1st ack, cancel during retry, retry hits 403"],
    );
    expect(r7Remote2?.stop_requested).toBe("cancel");
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [r7Remote2!.input_message_id, r7Remote2!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r7DeniedRetryTicket.id)).status).toBe("cancelled");

    // --- 11. R8: Owner cancel while the FIRST /dispatch/run reply is still in flight MUST NOT
    //         publish premature cancelled; even if compensation stop hits 403, late reply records
    //         a durable attempt with stopRequested='cancel' so sweep retries after auth recovery! ---
    const r8FirstStartTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r8_first_start_create",
      title: "Cancel during first in-flight start",
      request: "Execute on C, hold first ack, cancel while in flight, 403 on stop, then recover",
      conversationId: home.id,
    });
    let r8FirstRunEntered!: () => void;
    const r8FirstRunEnteredPromise = new Promise<void>(r => { r8FirstRunEntered = r; });
    let r8ReleaseFirstRun!: () => void;
    const r8FirstRunGate = new Promise<void>(r => { r8ReleaseFirstRun = r; });
    let r8HoldFirstRun = true;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && r8HoldFirstRun) {
        r8HoldFirstRun = false;
        const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
        await hubC.store.db.run(
          "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
          [accepted.messageId, accepted.botId],
        );
        r8FirstRunEntered();
        await r8FirstRunGate;
        return accepted;
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    const firstStartDispatch = hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r8_first_start_go",
      ticketId: r8FirstStartTicket.id,
      hostId: idC,
      engine: "codex",
    });
    await r8FirstRunEnteredPromise;

    // Owner cancels while first /dispatch/run reply is still in flight -> MUST return working/paused (NOT cancelled!)
    const cancelledInFlight = await hubA.dispatch.action("owner", r8FirstStartTicket.id, {
      requestId: "req_r8_cancel_first_inflight",
      action: "cancel",
    });
    expect(cancelledInFlight.status).toBe("working");
    expect(cancelledInFlight.paused).toBe(true);

    // Temporarily revoke remote grant on Host C BEFORE releasing the late first reply -> compensation stop hits 403!
    await updateCrossHostDispatchGrants(
      { store: hubC.store, auth: hubC.auth, network: hubC.network, attachments: hubC.attachments, conversationCreated: () => {}, stop: async () => undefined },
      "owner", "dev_c",
      { operation: "cross-host-dispatch-grant", sourceHost: idA, sourceBot: "disp", allowed: false },
      async () => undefined, async () => undefined,
    );
    r8ReleaseFirstRun();
    await expect(firstStartDispatch).rejects.toMatchObject({ code: "ticket_paused", status: 409 });

    // Source MUST STILL be working/paused with durable remoteTicketId + stopRequested='cancel' (NOT premature cancelled)!
    const after403Stop = await hubA.dispatch.show(owner, r8FirstStartTicket.id);
    expect(after403Stop.status).toBe("working");
    expect(after403Stop.paused).toBe(true);
    expect(after403Stop.attempts.at(-1)?.remoteTicketId).toBeTruthy();
    expect(after403Stop.attempts.at(-1)?.stopRequested).toBe("cancel");

    // Restore grant on Host C -> sweep retries /dispatch/stop(cancel) -> Host C records cancel -> settles after worker stops!
    await updateCrossHostDispatchGrants(
      { store: hubC.store, auth: hubC.auth, network: hubC.network, attachments: hubC.attachments, conversationCreated: () => {}, stop: async () => undefined },
      "owner", "dev_c",
      { operation: "cross-host-dispatch-grant", sourceHost: idA, sourceBot: "disp", allowed: true },
      async () => undefined, async () => undefined,
    );
    await hubA.dispatch.sweep();
    const r8Remote = await hubC.store.db.get<{ id: string; input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT id,input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, hold first ack, cancel while in flight, 403 on stop, then recover"],
    );
    expect(r8Remote?.stop_requested).toBe("cancel");
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [r8Remote!.input_message_id, r8Remote!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r8FirstStartTicket.id)).status).toBe("cancelled");

    // --- 12. R9: Local reply-signature verification 403 (bot_message_reply_signature_invalid) after
    //         Host C already accepted MUST NOT be treated as a definite pre-execution rejection:
    //         an in-flight cancel MUST retain working/paused + marker so sweep stops Host C! ---
    const r9SigTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r9_sig_create",
      title: "Reply signature 403 after remote accept",
      request: "Execute on C, cancel while in flight, then fail local reply signature check",
      conversationId: home.id,
    });
    let r9HoldOnce = true;
    let r9Entered!: () => void;
    const r9EnteredPromise = new Promise<void>(r => { r9Entered = r; });
    let r9Release!: () => void;
    const r9Gate = new Promise<void>(r => { r9Release = r; });
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && r9HoldOnce) {
        r9HoldOnce = false;
        const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
        await hubC.store.db.run(
          "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
          [accepted.messageId, accepted.botId],
        );
        r9Entered();
        await r9Gate;
        // Simulate local post-transmission reply signature check failure (bot-message-transport.ts:86)
        throw new HubError("bot_message_reply_signature_invalid", 403);
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };

    const r9Dispatch = hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r9_sig_go",
      ticketId: r9SigTicket.id,
      hostId: idC,
      engine: "codex",
    });
    await r9EnteredPromise;

    const r9CancelledPending = await hubA.dispatch.action("owner", r9SigTicket.id, {
      requestId: "req_r9_sig_cancel",
      action: "cancel",
    });
    expect(r9CancelledPending.status).toBe("working");
    expect(r9CancelledPending.paused).toBe(true);

    r9Release();
    await expect(r9Dispatch).rejects.toMatchObject({ code: "bot_message_reply_signature_invalid", status: 403 });

    // MUST stay working/paused with durable cancel marker intact (NEVER premature cancelled!)
    const r9AfterSigErr = await hubA.dispatch.show(owner, r9SigTicket.id);
    expect(r9AfterSigErr.status).toBe("working");
    expect(r9AfterSigErr.paused).toBe(true);
    const r9Marker = await hubA.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      [`dispatch:uncertain-start:${r9SigTicket.id}`],
    );
    expect(JSON.parse(r9Marker!.value).stopRequested).toBe("cancel");

    // Sweep sends verified /dispatch/stop(cancel) to Host C and settles only after C confirms stop!
    await hubA.dispatch.sweep();
    const r9Remote = await hubC.store.db.get<{ id: string; input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT id,input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, cancel while in flight, then fail local reply signature check"],
    );
    expect(r9Remote?.stop_requested).toBe("cancel");
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [r9Remote!.input_message_id, r9Remote!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r9SigTicket.id)).status).toBe("cancelled");

    // --- 13. R10a: Generic route 404 {} (bot_message_peer_rejected) on /dispatch/stop MUST NOT
    //         falsely settle uncertain OR confirmed remote tickets to cancelled (#88). ---
    // 13a. Uncertain-start ticket hitting route 404 (bot_message_peer_rejected) on /dispatch/stop
    const r10UncertainTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r10_uncertain_create",
      title: "Route 404 on uncertain stop",
      request: "Execute on C, drop ack, then return route 404 on stop",
      conversationId: home.id,
    });
    let r10DropOnce = true;
    let r10Route404OnStop = true;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && r10DropOnce) {
        r10DropOnce = false;
        const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
        await hubC.store.db.run(
          "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
          [accepted.messageId, accepted.botId],
        );
        throw new HubError("bot_message_transport_timeout", 504);
      }
      if (routePath === "/api/bot-messages/dispatch/stop" && r10Route404OnStop) {
        throw new HubError("bot_message_peer_rejected", 404);
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };
    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r10_uncertain_go",
      ticketId: r10UncertainTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toMatchObject({ code: "bot_message_transport_timeout", status: 504 });
    const r10UncertainCancelled = await hubA.dispatch.action("owner", r10UncertainTicket.id, {
      requestId: "req_r10_uncertain_cancel",
      action: "cancel",
    });
    expect(r10UncertainCancelled.status).toBe("working");
    expect(r10UncertainCancelled.paused).toBe(true);
    await hubA.dispatch.sweep();
    // MUST stay working/paused with uncertain marker intact!
    expect((await hubA.dispatch.show(owner, r10UncertainTicket.id)).status).toBe("working");
    const r10UncertainMarker = await hubA.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      [`dispatch:uncertain-start:${r10UncertainTicket.id}`],
    );
    expect(r10UncertainMarker).toBeTruthy();
    const r10UncertainRemoteBefore = await hubC.store.db.get<{ input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, drop ack, then return route 404 on stop"],
    );
    expect(r10UncertainRemoteBefore?.stop_requested).toBeNull();
    // Recover route -> sweep sends /dispatch/stop(cancel) and settles after C stops
    r10Route404OnStop = false;
    await hubA.dispatch.sweep();
    const r10UncertainRemoteAfter = await hubC.store.db.get<{ input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, drop ack, then return route 404 on stop"],
    );
    expect(r10UncertainRemoteAfter?.stop_requested).toBe("cancel");
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [r10UncertainRemoteAfter!.input_message_id, r10UncertainRemoteAfter!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r10UncertainTicket.id)).status).toBe("cancelled");

    // 13b. Confirmed remote attempt hitting route 404 (bot_message_peer_rejected) on /dispatch/stop
    const r10ConfirmedTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r10_confirmed_create",
      title: "Route 404 on confirmed stop",
      request: "Execute on C, confirm attempt, then return route 404 on stop",
      conversationId: home.id,
    });
    hubA.dispatch.remote!.callPeer = origCallPeer;
    const r10Started = await hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r10_confirmed_go",
      ticketId: r10ConfirmedTicket.id,
      hostId: idC,
      engine: "codex",
    });
    expect(r10Started.status).toBe("working");
    const r10ConfirmedRemote = await hubC.store.db.get<{ input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, confirm attempt, then return route 404 on stop"],
    );
    await hubC.store.db.run(
      "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
      [r10ConfirmedRemote!.input_message_id, r10ConfirmedRemote!.bot_id],
    );
    r10Route404OnStop = true;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/stop" && r10Route404OnStop) {
        throw new HubError("bot_message_peer_rejected", 404);
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };
    const r10ConfirmedCancel = await hubA.dispatch.action("owner", r10ConfirmedTicket.id, {
      requestId: "req_r10_confirmed_cancel",
      action: "cancel",
    });
    expect(r10ConfirmedCancel.status).toBe("working");
    expect(r10ConfirmedCancel.paused).toBe(true);
    expect(r10ConfirmedCancel.attempts.at(-1)?.stopRequested).toBe("cancel");
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r10ConfirmedTicket.id)).status).toBe("working");
    expect((await hubC.store.db.get<{ stop_requested: string | null }>(
      "SELECT stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, confirm attempt, then return route 404 on stop"],
    ))?.stop_requested).toBeNull();
    r10Route404OnStop = false;
    await hubA.dispatch.sweep();
    expect((await hubC.store.db.get<{ stop_requested: string | null }>(
      "SELECT stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, confirm attempt, then return route 404 on stop"],
    ))?.stop_requested).toBe("cancel");
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [r10ConfirmedRemote!.input_message_id, r10ConfirmedRemote!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r10ConfirmedTicket.id)).status).toBe("cancelled");

    // --- 14. R10b: Pre-creation /dispatch/stop commits a durable stop tombstone on Host C so a
    //         slow remoteDispatchWorker cannot create a working ticket after source settles cancelled,
    //         and read-only /dispatch/status while worker prep is in flight returns 409 instead of
    //         clearing the uncertain marker (#88). ---
    const origWorkersC = hubC.dispatch.workers!;
    const r10PreCreateTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r10_precreate_create",
      title: "Pre-creation cancel tombstone",
      request: "Pause worker prep on C, timeout run, cancel, then release prep",
      conversationId: home.id,
    });
    let r10PrepEntered!: () => void;
    const r10PrepEnteredPromise = new Promise<void>(r => { r10PrepEntered = r; });
    let r10ReleasePrep!: () => void;
    const r10PrepGate = new Promise<void>(r => { r10ReleasePrep = r; });
    (hubC.dispatch as { workers: unknown }).workers = {
      ...origWorkersC,
      remoteDispatchWorker: async () => {
        r10PrepEntered();
        await r10PrepGate;
        return "w_c_codex";
      },
    };
    let r10RealRunPromise: Promise<unknown> | undefined;
    let r10TimeoutOnce = true;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && r10TimeoutOnce) {
        r10TimeoutOnce = false;
        r10RealRunPromise = origCallPeer(host, sourceBot, routePath, data, requestId);
        await r10PrepEnteredPromise;
        throw new HubError("bot_message_transport_timeout", 504);
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };
    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r10_precreate_go",
      ticketId: r10PreCreateTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toMatchObject({ code: "bot_message_transport_timeout", status: 504 });

    // Read-only status sweep BEFORE cancel MUST see 409 dispatch_run_in_progress and retain uncertain marker!
    await hubA.dispatch.sweep();
    const r10MarkerDuringPrep = await hubA.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      [`dispatch:uncertain-start:${r10PreCreateTicket.id}`],
    );
    expect(r10MarkerDuringPrep).toBeTruthy();

    // Now owner cancels -> Host C persists durable stop tombstone and returns 404 ticket_not_found -> Source settles cancelled!
    await hubA.dispatch.action("owner", r10PreCreateTicket.id, {
      requestId: "req_r10_precreate_cancel",
      action: "cancel",
    });
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r10PreCreateTicket.id)).status).toBe("cancelled");

    // Release Host C's paused remoteDispatchWorker -> MUST reject with 409 ticket_cancelled and create ZERO ticket/chat!
    r10ReleasePrep();
    await expect(r10RealRunPromise!).rejects.toMatchObject({ code: "ticket_cancelled", status: 409 });
    const r10GhostTickets = await hubC.store.db.all(
      "SELECT id FROM remote_dispatch_tickets WHERE request=?",
      ["Pause worker prep on C, timeout run, cancel, then release prep"],
    );
    expect(r10GhostTickets).toHaveLength(0);
    const r10GhostChats = await hubC.store.db.all(
      "SELECT id FROM conversations WHERE title='Pre-creation cancel tombstone'",
    );
    expect(r10GhostChats).toHaveLength(0);

    // --- 15. R11: Read-only /dispatch/status 404 ticket_not_found while an earlier /dispatch/run is
    //         still delayed BEFORE Host C's dispatch handler MUST NOT clear uncertain-start:
    //         owner cancel afterward MUST still send /dispatch/stop so Host C persists the stop
    //         tombstone and rejects the late /dispatch/run with 409 ticket_cancelled (#88). ---
    const r11DelayedTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r11_delayed_create",
      title: "Delayed before remote handler",
      request: "Delay run before C handler, read-only status 404, cancel, then deliver late run",
      conversationId: home.id,
    });
    let r11LateRunArgs: Parameters<typeof origCallPeer> | undefined;
    let r11Status404Seen = false;
    let r11DelayOnce = true;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      if (routePath === "/api/bot-messages/dispatch/run" && r11DelayOnce) {
        r11DelayOnce = false;
        // Hold the exact request before it ever reaches Host C's handler; source times out.
        r11LateRunArgs = [host, sourceBot, routePath, data, requestId];
        throw new HubError("bot_message_transport_timeout", 504);
      }
      if (routePath === "/api/bot-messages/dispatch/status") {
        try {
          return await origCallPeer(host, sourceBot, routePath, data, requestId);
        } catch (err) {
          if (err instanceof HubError && err.status === 404 && err.code === "ticket_not_found") {
            r11Status404Seen = true;
          }
          throw err;
        }
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };
    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r11_delayed_go",
      ticketId: r11DelayedTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toMatchObject({ code: "bot_message_transport_timeout", status: 504 });

    // Read-only sweep gets genuine 404 ticket_not_found from Host C -> MUST NOT clear uncertain-start!
    await hubA.dispatch.sweep();
    expect(r11Status404Seen).toBe(true);
    const r11MarkerAfterReadOnly404 = await hubA.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      [`dispatch:uncertain-start:${r11DelayedTicket.id}`],
    );
    expect(r11MarkerAfterReadOnly404).toBeTruthy();

    // Owner cancels afterward -> MUST still send /dispatch/stop to Host C (writing durable tombstone) and settle cancelled!
    await hubA.dispatch.action("owner", r11DelayedTicket.id, {
      requestId: "req_r11_delayed_cancel",
      action: "cancel",
    });
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r11DelayedTicket.id)).status).toBe("cancelled");

    // Late arrival of the original /dispatch/run on Host C MUST reject with 409 ticket_cancelled and create ZERO ticket/chat!
    await expect(origCallPeer(...r11LateRunArgs!)).rejects.toMatchObject({ code: "ticket_cancelled", status: 409 });
    expect(await hubC.store.db.all(
      "SELECT id FROM remote_dispatch_tickets WHERE request=?",
      ["Delay run before C handler, read-only status 404, cancel, then deliver late run"],
    )).toHaveLength(0);
    expect(await hubC.store.db.all(
      "SELECT id FROM conversations WHERE title='Delayed before remote handler'",
    )).toHaveLength(0);

    // --- 16. R12: 64 retained earlier-key read-only uncertain markers MUST NOT starve either an
    //         explicit pause/cancel stop retry at #65 (prioritized immediately on sweep 1) OR a
    //         read-only uncertain start at #65 (reached via bounded rotating keyset pagination) (#88). ---
    const padTicketIds: string[] = [];
    const nowR12 = Date.now();
    for (let i = 0; i < 64; i++) {
      const padId = `tk_000_pad_${String(i).padStart(2, "0")}`;
      padTicketIds.push(padId);
      await hubA.store.db.run(
        "INSERT INTO dispatch_tickets(id,dispatcher_bot_id,conversation_id,request_id,title,request,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
        [padId, "disp", home.id, `r12_pad_${i}`, `Retained uncertain ${i}`, `Retained read-only uncertain request ${i}`, "queued", nowR12, nowR12],
      );
      await hubA.store.db.run(
        "INSERT INTO meta(key,value) VALUES(?,?)",
        [
          `dispatch:uncertain-start:${padId}`,
          JSON.stringify({
            hostId: idC,
            hostName: "Studio Idle",
            remoteRequestId: `r12_pad_req_${i}`,
            requestId: `r12_pad_${i}`,
            engine: "codex",
            model: "",
            effort: "",
            title: `Retained uncertain ${i}`,
            request: `Retained read-only uncertain request ${i}`,
            hostSelectionReason: "manual",
            at: nowR12,
          }),
        ],
      );
    }

    // 16a. 65th ticket with explicit cancel after temporary route 404 -> MUST be retried on sweep 1!
    const r12StopTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r12_stop_create",
      title: "Fairness stop ticket #65",
      request: "Execute on C, drop ack, route 404 on stop, then recover behind 64 markers",
      conversationId: home.id,
    });
    let r12DropStopOnce = true;
    let r12FailStopRoute = true;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      const payload = data as { remoteRequestId?: string } | undefined;
      if (routePath === "/api/bot-messages/dispatch/status" && payload?.remoteRequestId?.startsWith("r12_pad_req_")) {
        throw new HubError("ticket_not_found", 404);
      }
      if (routePath === "/api/bot-messages/dispatch/run" && r12DropStopOnce) {
        r12DropStopOnce = false;
        const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
        await hubC.store.db.run(
          "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
          [accepted.messageId, accepted.botId],
        );
        throw new HubError("bot_message_transport_timeout", 504);
      }
      if (routePath === "/api/bot-messages/dispatch/stop" && r12FailStopRoute) {
        throw new HubError("bot_message_peer_rejected", 404);
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };
    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r12_stop_go",
      ticketId: r12StopTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toMatchObject({ code: "bot_message_transport_timeout", status: 504 });
    await hubA.dispatch.action("owner", r12StopTicket.id, {
      requestId: "req_r12_stop_cancel",
      action: "cancel",
    });
    expect((await hubC.store.db.get<{ stop_requested: string | null }>(
      "SELECT stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, drop ack, route 404 on stop, then recover behind 64 markers"],
    ))?.stop_requested).toBeNull();

    // Recover route -> VERY FIRST sweep MUST deliver stop to #65 despite 64 earlier read-only markers!
    r12FailStopRoute = false;
    await hubA.dispatch.sweep();
    const r12StopRemote = await hubC.store.db.get<{ input_message_id: string; bot_id: string; stop_requested: string | null }>(
      "SELECT input_message_id,bot_id,stop_requested FROM remote_dispatch_tickets WHERE request=?",
      ["Execute on C, drop ack, route 404 on stop, then recover behind 64 markers"],
    );
    expect(r12StopRemote?.stop_requested).toBe("cancel");
    await hubC.store.db.run(
      "UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?",
      [r12StopRemote!.input_message_id, r12StopRemote!.bot_id],
    );
    await hubA.dispatch.sweep();
    expect((await hubA.dispatch.show(owner, r12StopTicket.id)).status).toBe("cancelled");

    // 16b. 65th read-only uncertain ticket behind the 64 earlier markers -> MUST be reached across
    //      bounded rotating sweeps (<=3 sweeps with page size 32) and recover its remote attempt!
    const r12StatusTicket = await hubA.dispatch.create(owner, "disp", {
      requestId: "req_r12_status_create",
      title: "Fairness read-only ticket #65",
      request: "Execute on C, drop ack, recover via rotating read-only pagination behind 64 markers",
      conversationId: home.id,
    });
    let r12DropStatusOnce = true;
    hubA.dispatch.remote!.callPeer = async (host, sourceBot, routePath, data, requestId) => {
      const payload = data as { remoteRequestId?: string } | undefined;
      if (routePath === "/api/bot-messages/dispatch/status" && payload?.remoteRequestId?.startsWith("r12_pad_req_")) {
        throw new HubError("ticket_not_found", 404);
      }
      if (routePath === "/api/bot-messages/dispatch/run" && r12DropStatusOnce) {
        r12DropStatusOnce = false;
        const accepted = await origCallPeer(host, sourceBot, routePath, data, requestId) as { messageId: string; botId: string };
        await hubC.store.db.run(
          "UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?",
          [accepted.messageId, accepted.botId],
        );
        throw new HubError("bot_message_transport_timeout", 504);
      }
      return origCallPeer(host, sourceBot, routePath, data, requestId);
    };
    await expect(hubA.dispatch.dispatch(owner, "disp", {
      requestId: "req_r12_status_go",
      ticketId: r12StatusTicket.id,
      hostId: idC,
      engine: "codex",
    })).rejects.toMatchObject({ code: "bot_message_transport_timeout", status: 504 });
    for (let s = 0; s < 3; s++) {
      await hubA.dispatch.sweep();
      if ((await hubA.dispatch.show(owner, r12StatusTicket.id)).status === "working") break;
    }
    const r12Recovered = await hubA.dispatch.show(owner, r12StatusTicket.id);
    expect(r12Recovered.status).toBe("working");
    expect(r12Recovered.attempts.at(-1)?.remoteTicketId).toBeTruthy();
    // All 64 earlier unconfirmed read-only markers MUST remain retained (never cleared on 404)!
    const retainedPadCount = await hubA.store.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'dispatch:uncertain-start:tk_000_pad_%'",
    );
    expect(retainedPadCount?.n).toBe(64);

    // Clean up synthetic pad markers & restore workers/callPeer cleanly
    await hubA.store.db.run("DELETE FROM meta WHERE key LIKE 'dispatch:uncertain-start:tk_000_pad_%'");
    await hubA.store.db.run("DELETE FROM dispatch_tickets WHERE id LIKE 'tk_000_pad_%'");
    (hubC.dispatch as { workers: unknown }).workers = origWorkersC;
    hubA.dispatch.remote!.callPeer = origCallPeer;
  }, 45_000);
});
