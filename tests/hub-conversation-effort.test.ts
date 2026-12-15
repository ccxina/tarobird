import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { HubServer } from "../src/hub/server.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { attachGateway } from "../src/gateway/service.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { resolveEngineOverride } from "../src/state/instance-config.js";
import { nodeFrameReader } from "../src/client-protocol/fragments-node.js";
import { CONVERSATION_SYNC_CAPABILITY } from "../src/client-protocol/snapshot.js";
import { CONVERSATION_EFFORT_CAPABILITY } from "../src/client-protocol/effort.js";
import { CONVERSATION_MODEL_CAPABILITY } from "../src/client-protocol/model.js";
import { bootstrapTrusted } from "./helpers/pairing-invite.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { CodexAppServerAdapter } from "../src/codex/app-server-adapter.js";

async function pairWs(hub: HubServer, deviceId: string, role: "owner" | "member" = "owner") {
  const keys = generateKeyPairSync("ed25519");
  await bootstrapTrusted(hub.auth, {
    deviceId,
    name: `Device ${deviceId}`,
    platform: "web",
    publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  });
  if (role === "member") {
    await hub.store.db.run("UPDATE devices SET user_id='member' WHERE id=?", [deviceId]);
  }
  const ws = new WebSocket(hub.url.replace("http", "ws") + "/ws");
  const frames: any[] = [];
  const reader = nodeFrameReader();
  ws.on("message", (raw: Buffer) => {
    const frame = reader.read(raw.toString());
    if (frame) frames.push(frame);
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const next = async (type: string) => {
    let frame: any;
    await vi.waitFor(() => {
      const idx = frames.findIndex((f) => f.type === type);
      expect(idx).toBeGreaterThanOrEqual(0);
      frame = frames.splice(idx, 1)[0];
    });
    return frame;
  };
  const clientNonce = randomBytes(32).toString("base64url");
  ws.send(JSON.stringify({
    v: 1,
    type: "hello",
    deviceId,
    nonce: clientNonce,
    protocolVersions: [1],
    capabilities: ["cards.v1", CONVERSATION_SYNC_CAPABILITY],
    cursors: {},
  }));
  const challenge = await next("challenge");
  ws.send(JSON.stringify({
    v: 1,
    type: "auth",
    signature: sign(null, deviceProof(deviceId, challenge.nonce, clientNonce), keys.privateKey).toString("base64"),
  }));
  const ready = await next("ready");
  await next("sync.complete");
  return {
    ws,
    frames,
    ready,
    token: ready.sessionToken as string,
    close: () => ws.terminate(),
  };
}

describe("per-conversation reasoning effort override (#343)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) {
      await cleanups.pop()!().catch(() => undefined);
    }
  });

  it("keeps Antigravity selections when its catalog becomes unavailable before saving", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agy-save-catalog-"));
    const hub = await HubServer.start({ stateDir: root });
    cleanups.push(async () => {
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });
    const owner = await pairWs(hub, "owner_agy_catalog");
    cleanups.push(async () => { owner.close(); });
    const botId = "bot_agy_catalog";
    const model = "gemini-4-neon-high";
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'antigravity',?,'high')",
      [botId, "Catalog fixture", hashSecret(randomBytes(32).toString("hex")), model],
    );
    const chat = await hub.store.createConversation("owner", [botId], "Preset selection", "fixture-agy-catalog-save");
    await hub.store.updateConversationEffort("owner", chat.id, botId, "low");
    const gateway = hub as unknown as { callBot(id: string, method: string): Promise<unknown> };
    const rpc = vi.spyOn(gateway, "callBot").mockImplementation(async (_id, method) => {
      if (method !== "model.get") throw new Error("unexpected settings write");
      return { ok: true, settings: {
        scope: "bot", revision: "a".repeat(64), engine: "antigravity", model, effort: "high",
        choices: [{ id: "", efforts: [""] }], customEfforts: [], activeTurns: 0, catalogStatus: "unavailable",
      } };
    });
    for (const scope of ["conversation", "global"]) {
      for (const [field, value] of [["effort", "medium"], ["model", "gemini-4-hydrogen-high"]] as const) {
        const res = await fetch(`${hub.url}/api/conversations/${chat.id}/${field}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ botId, scope, [field]: value }),
        });
        expect(res.status).toBe(409);
        expect.soft(await res.json()).toMatchObject({ error: `${field}_catalog_unavailable` });
      }
    }
    expect((await hub.store.conversation("owner", chat.id)).effortOverrides?.[botId]).toBe("low");
    expect(rpc.mock.calls.map(call => call[1])).toEqual(Array(4).fill("model.get"));
  });

  it("applies per-conversation effort across overlapping turns, preserves selected model, syncs across paired devices, handles mid-turn changes, and reverts to current Bot default when cleared", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conv-effort-"));
    const hubDir = path.join(root, "hub");
    const botDir = path.join(root, "bot-codex");
    await mkdir(botDir, { recursive: true });
    const botConfigPath = path.join(botDir, "config.json");
    const initialConfig = { engine: "codex", model: "gpt-5.4", effort: "medium", locale: "zh" };
    await writeFile(botConfigPath, JSON.stringify(initialConfig, null, 2));

    let hub = await HubServer.start({ stateDir: hubDir });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-5.4','medium')",
      ["codex_bot", "Codex Bot", hashSecret(secret)],
    );

    const observedTurns: Array<{
      chatId: string;
      text: string;
      effectiveModel?: string;
      effectiveEffort?: string;
      rawOverride?: { model?: string; effort?: string };
    }> = [];
    const turnGates = new Map<string, { started: Promise<void>; release: () => void }>();
    const createGate = (label: string) => {
      let markStarted!: () => void;
      let release!: () => void;
      const started = new Promise<void>((r) => { markStarted = r; });
      const wait = new Promise<void>((r) => { release = r; });
      turnGates.set(label, { started, release });
      return { started, release, markStarted, wait };
    };
    const gateA = createGate("overlap-A");
    const gateB = createGate("overlap-B");
    const gateMid = createGate("mid-turn-1");
    let markSecondTurnObserved!: () => void;
    const secondTurnObserved = new Promise<void>((resolve) => { markSecondTurnObserved = resolve; });

    const attachBot = () => attachGateway({
      stateDir: botDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId: "codex_bot",
      engine: "codex",
      model: "gpt-5.4",
      effort: "medium",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async (input) => {
          const cfg = JSON.parse(await readFile(botConfigPath, "utf8")) as { model?: string; effort?: string };
          const resolved = resolveEngineOverride("codex", { model: cfg.model, effort: cfg.effort }, input.engineOverride);
          const text = input.text.trim();
          observedTurns.push({
            chatId: input.conversationKey,
            text,
            effectiveModel: resolved.model,
            effectiveEffort: resolved.effort,
            rawOverride: input.engineOverride,
          });
          if (text === "overlap-A") { gateA.markStarted(); await gateA.wait; }
          if (text === "overlap-B") { gateB.markStarted(); await gateB.wait; }
          if (text === "mid-turn-1") { gateMid.markStarted(); await gateMid.wait; }
          if (text === "mid-turn-2") markSecondTurnObserved();
          return { text: `ok:${resolved.model}:${resolved.effort}` };
        },
      },
    });
    let gw = await attachBot();
    cleanups.push(async () => {
      gateA.release(); gateB.release(); gateMid.release();
      await gw.disconnect().catch(() => undefined);
      await hub.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    });

    const convA = await hub.store.createConversation("owner", ["codex_bot"], "Chat A", "chat-a");
    const convB = await hub.store.createConversation("owner", ["codex_bot"], "Chat B", "chat-b");

    const device1 = await pairWs(hub, "dev-1");
    const device2 = await pairWs(hub, "dev-2");
    cleanups.push(async () => { device1.close(); device2.close(); });
    expect(device1.ready.serverCapabilities).toContain(CONVERSATION_EFFORT_CAPABILITY);

    const api = async (token: string, route: string, method: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    // 1. Set Chat A to High via per-conversation endpoint; Bot config and Chat B stay Medium.
    device2.frames.length = 0;
    const setHigh = await api(device1.token, `/api/conversations/${convA.id}/effort`, "PUT", { botId: "codex_bot", effort: "high" });
    expect(setHigh.status).toBe(200);
    expect(setHigh.json.conversation.effortOverrides).toEqual({ codex_bot: "high" });
    expect(JSON.parse(await readFile(botConfigPath, "utf8"))).toEqual(initialConfig);

    // Second paired device receives live conversation.updated AND a fresh third device sees High on ready.
    await vi.waitFor(() => {
      expect(device2.frames.some((f) => f.type === "conversation.updated" && f.conversation.id === convA.id && f.conversation.effortOverrides?.codex_bot === "high")).toBe(true);
    });
    const device3 = await pairWs(hub, "dev-3");
    cleanups.push(async () => { device3.close(); });
    expect(device3.ready.conversations.find((c: any) => c.id === convA.id)?.effortOverrides).toEqual({ codex_bot: "high" });
    expect(device3.ready.conversations.find((c: any) => c.id === convB.id)?.effortOverrides).toBeUndefined();

    // Newly created Chat C inherits Bot default (no override).
    const convC = await hub.store.createConversation("owner", ["codex_bot"], "Chat C", "chat-c");
    expect(convC.effortOverrides).toBeUndefined();

    // 2. Overlapping concurrent turns in Chat A (High) and Chat B (Medium) on the SAME Bot.
    const sendChat = async (conversationId: string, text: string) => {
      const sent = await hub.store.sendMessage("owner", { conversationId, clientMsgId: `m_${randomBytes(6).toString("hex")}`, text, attachments: [] });
      await (hub as any).dispatchPending("codex_bot");
      return sent.message;
    };
    await sendChat(convA.id, "overlap-A");
    await sendChat(convB.id, "overlap-B");
    await Promise.all([gateA.started, gateB.started]);
    // Both turns are active concurrently right now!
    gateA.release();
    gateB.release();
    await vi.waitFor(() => {
      expect(observedTurns.find((t) => t.text === "overlap-A")).toMatchObject({ effectiveModel: "gpt-5.4", effectiveEffort: "high", rawOverride: { effort: "high" } });
      expect(observedTurns.find((t) => t.text === "overlap-B")).toMatchObject({ effectiveModel: "gpt-5.4", effectiveEffort: "medium", rawOverride: undefined });
    });

    // 3. Change Bot default from Medium -> Low: Chat B & C follow Low; Chat A keeps High.
    const botEffortRes = await api(device1.token, "/api/bots/codex_bot/effort", "GET");
    expect(botEffortRes.status).toBe(200);
    const setBotLow = await api(device1.token, "/api/bots/codex_bot/effort", "PUT", {
      revision: botEffortRes.json.revision,
      effort: "low",
    });
    expect(setBotLow.status).toBe(200);
    expect(JSON.parse(await readFile(botConfigPath, "utf8"))).toMatchObject({ model: "gpt-5.4", effort: "low" });

    await sendChat(convC.id, "inherit-C-low");
    await sendChat(convA.id, "still-A-high");
    await vi.waitFor(() => {
      expect(observedTurns.find((t) => t.text === "inherit-C-low")).toMatchObject({ effectiveModel: "gpt-5.4", effectiveEffort: "low" });
      expect(observedTurns.find((t) => t.text === "still-A-high")).toMatchObject({ effectiveModel: "gpt-5.4", effectiveEffort: "high" });
    });

    // 4. Clear Chat A's override -> Chat A now inherits the CURRENT Bot default (Low).
    const clearA = await api(device1.token, `/api/conversations/${convA.id}/effort`, "PUT", { botId: "codex_bot", effort: "" });
    expect(clearA.status).toBe(200);
    expect(clearA.json.conversation.effortOverrides).toBeUndefined();

    // 5. Mid-turn change: Turn 1 starts at Low; while running, change A to xhigh; Turn 2 receives xhigh.
    await sendChat(convA.id, "mid-turn-1");
    await gateMid.started;
    const midUpdate = await api(device1.token, `/api/conversations/${convA.id}/effort`, "PUT", { botId: "codex_bot", effort: "xhigh" });
    expect(midUpdate.status).toBe(200);
    // Queue Turn 2 while Turn 1 is still running.
    await sendChat(convA.id, "mid-turn-2");
    gateMid.release();
    await secondTurnObserved;
    expect(observedTurns.find((t) => t.text === "mid-turn-1")).toMatchObject({ effectiveModel: "gpt-5.4", effectiveEffort: "low" });
    expect(observedTurns.find((t) => t.text === "mid-turn-2")).toMatchObject({ effectiveModel: "gpt-5.4", effectiveEffort: "xhigh" });

    // 6. Persistence across Hub restart.
    await gw.disconnect();
    device1.close(); device2.close(); device3.close();
    await hub.close();
    hub = await HubServer.start({ stateDir: hubDir });
    const persisted = await hub.store.conversation("owner", convA.id);
    expect(persisted.effortOverrides).toEqual({ codex_bot: "xhigh" });
    gw = await attachBot();
  });

  it("refuses unsupported effort levels, offline/non-owner/archived updates without ever touching Bot settings, and isolates multi-Bot groups", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conv-effort-guard-"));
    const codexDir = path.join(root, "codex");
    const claudeDir = path.join(root, "claude");
    await mkdir(codexDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    const codexConfig = { engine: "codex", model: "gpt-5.4", effort: "medium", locale: "zh" };
    const claudeConfig = { engine: "claude", model: "claude-haiku-4-5-20251001", locale: "zh" };
    await writeFile(path.join(codexDir, "config.json"), JSON.stringify(codexConfig));
    await writeFile(path.join(claudeDir, "config.json"), JSON.stringify(claudeConfig));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const codexSecret = randomBytes(32).toString("base64url");
    const claudeSecret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-5.4','medium')", ["codex_bot", "Codex", hashSecret(codexSecret)]);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'claude','claude-haiku-4-5-20251001','')", ["claude_haiku", "Claude Haiku", hashSecret(claudeSecret)]);
    await hub.store.db.run("INSERT INTO users(id,name,role) VALUES('member','Member','member')");
    await hub.store.db.run("INSERT INTO bot_grants(user_id,bot_id) VALUES('member','codex_bot')");

    const claudeTurns: Array<{ override?: { model?: string; effort?: string } }> = [];
    const gwCodex = await attachGateway({
      stateDir: codexDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret: codexSecret,
      botId: "codex_bot",
      engine: "codex",
      model: "gpt-5.4",
      effort: "medium",
      runtime: createCoreServiceRuntime(),
      bridge: { handleAuthorizedMessage: async () => ({ text: "ok" }) },
    });
    const gwClaude = await attachGateway({
      stateDir: claudeDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret: claudeSecret,
      botId: "claude_haiku",
      engine: "claude",
      model: "claude-haiku-4-5-20251001",
      effort: "",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async (input) => {
          claudeTurns.push({ override: input.engineOverride });
          return { text: "ok" };
        },
      },
    });
    cleanups.push(async () => {
      await gwCodex.disconnect().catch(() => undefined);
      await gwClaude.disconnect().catch(() => undefined);
      await hub.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    });

    const owner = await pairWs(hub, "owner-dev");
    const member = await pairWs(hub, "member-dev", "member");
    cleanups.push(async () => { owner.close(); member.close(); });

    const group = await hub.store.createConversation("owner", ["codex_bot", "claude_haiku"], "Mixed Group", "mixed-group", { type: "group" });
    const memberChat = await hub.store.createConversation("member", ["codex_bot"], "Member Chat", "member-chat");

    const put = async (token: string, convId: string, body: unknown) => {
      const res = await fetch(`${hub.url}/api/conversations/${convId}/effort`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    // 1. Model that does not support effort (Claude haiku) rejects any non-empty effort without mutating config.
    const haikuRefusal = await put(owner.token, group.id, { botId: "claude_haiku", effort: "high" });
    expect(haikuRefusal.status).toBe(409);
    expect(haikuRefusal.json.error).toBe("effort_incompatible");
    expect(JSON.parse(await readFile(path.join(claudeDir, "config.json"), "utf8"))).toEqual(claudeConfig);

    // 2. Unsupported level on Codex (e.g. "off") rejects without mutating Bot config.
    const codexRefusal = await put(owner.token, group.id, { botId: "codex_bot", effort: "off" });
    expect(codexRefusal.status).toBe(409);
    expect(codexRefusal.json.error).toBe("effort_incompatible");
    expect(JSON.parse(await readFile(path.join(codexDir, "config.json"), "utf8"))).toEqual(codexConfig);

    // 3. Valid override for codex_bot in multi-Bot group does NOT leak to claude_haiku.
    const okGroup = await put(owner.token, group.id, { botId: "codex_bot", effort: "xhigh" });
    expect(okGroup.status).toBe(200);
    expect(okGroup.json.conversation.effortOverrides).toEqual({ codex_bot: "xhigh" });
    await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "msg-haiku", text: "Hello haiku", attachments: [], mentions: ["claude_haiku"] });
    await (hub as any).dispatchPending("claude_haiku");
    await vi.waitFor(() => expect(claudeTurns).toHaveLength(1));
    expect(claudeTurns[0]!.override).toBeUndefined();

    // 4. Non-owner is refused cleanly.
    const nonOwner = await put(member.token, memberChat.id, { botId: "codex_bot", effort: "high" });
    expect(nonOwner.status).toBe(403);

    // 5. Archived conversation is refused cleanly.
    await hub.store.updateConversation("owner", group.id, { archived: true });
    const archived = await put(owner.token, group.id, { botId: "codex_bot", effort: "low" });
    expect(archived.status).toBe(409);
    expect(archived.json.error).toBe("conversation_archived");

    // 6. Offline Bot rejects setting a new override without mutating Bot config, but still allows clearing an existing override.
    await hub.store.updateConversation("owner", group.id, { archived: false });
    await gwCodex.disconnect();
    const offlineSet = await put(owner.token, group.id, { botId: "codex_bot", effort: "low" });
    expect(offlineSet.status).toBe(503);
    expect(JSON.parse(await readFile(path.join(codexDir, "config.json"), "utf8"))).toEqual(codexConfig);
    const offlineClear = await put(owner.token, group.id, { botId: "codex_bot", effort: "" });
    expect(offlineClear.status).toBe(200);
    expect(offlineClear.json.conversation.effortOverrides).toBeUndefined();

    // 7. Pi bots keep a single per-conversation thinking source (native /pi-session):
    // PUT /api/conversations/:id/effort is refused cleanly without writing effort_overrides_json.
    const piSecret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'pi','openai/gpt-5','medium')", ["pi_bot", "Pi Bot", hashSecret(piSecret)]);
    const piChat = await hub.store.createConversation("owner", ["pi_bot"], "Pi Direct", "pi-direct");
    const piSet = await put(owner.token, piChat.id, { botId: "pi_bot", effort: "high" });
    expect(piSet.status).toBe(409);
    expect(piSet.json.error).toBe("effort_pi_session_managed");
    const piClear = await put(owner.token, piChat.id, { botId: "pi_bot", effort: "" });
    expect(piClear.status).toBe(409);
    expect(piClear.json.error).toBe("effort_pi_session_managed");
    expect((await hub.store.conversation("owner", piChat.id)).effortOverrides).toBeUndefined();
    const piModelSet = await fetch(`${hub.url}/api/conversations/${piChat.id}/model`, {
      method: "PUT",
      headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
      body: JSON.stringify({ botId: "pi_bot", model: "openai/gpt-5" }),
    });
    expect(piModelSet.status).toBe(409);
    expect((await piModelSet.json() as { error: string }).error).toBe("model_pi_session_managed");
  });

  it("supports per-conversation model & effort with independent resets and field-independent Global changes (including equal-to-default override clearing, archived chats, and cross-Bot isolation) (#343)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conv-model-global-"));
    const bot1Dir = path.join(root, "bot-1");
    const bot2Dir = path.join(root, "bot-2");
    await mkdir(bot1Dir, { recursive: true });
    await mkdir(bot2Dir, { recursive: true });
    const bot1Initial = { engine: "codex", model: "gpt-6.1-sol", effort: "medium", locale: "zh" };
    const bot2Initial = { engine: "codex", model: "gpt-6.1-sol", effort: "medium", locale: "zh" };
    await writeFile(path.join(bot1Dir, "config.json"), JSON.stringify(bot1Initial));
    await writeFile(path.join(bot2Dir, "config.json"), JSON.stringify(bot2Initial));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret1 = randomBytes(32).toString("base64url");
    const secret2 = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')", ["bot_1", "Bot One", hashSecret(secret1)]);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')", ["bot_2", "Bot Two", hashSecret(secret2)]);

    const observed: Array<{ botId: string; text: string; model?: string; effort?: string }> = [];
    let releaseA!: () => void;
    let releaseB!: () => void;
    let markA!: () => void;
    let markB!: () => void;
    const startedA = new Promise<void>((r) => { markA = r; });
    const startedB = new Promise<void>((r) => { markB = r; });
    const waitA = new Promise<void>((r) => { releaseA = r; });
    const waitB = new Promise<void>((r) => { releaseB = r; });

    const attach = (botId: string, dir: string, secret: string) => attachGateway({
      stateDir: dir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId,
      engine: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async (input) => {
          const cfg = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")) as { model?: string; effort?: string };
          const resolved = resolveEngineOverride("codex", { model: cfg.model, effort: cfg.effort }, input.engineOverride);
          const text = input.text.trim();
          observed.push({ botId, text, model: resolved.model, effort: resolved.effort });
          if (text === "concurrent-A") { markA(); await waitA; }
          if (text === "concurrent-B") { markB(); await waitB; }
          return { text: `ok:${resolved.model}:${resolved.effort}` };
        },
      },
    });
    const gw1 = await attach("bot_1", bot1Dir, secret1);
    const gw2 = await attach("bot_2", bot2Dir, secret2);
    cleanups.push(async () => {
      releaseA(); releaseB();
      await gw1.disconnect().catch(() => undefined);
      await gw2.disconnect().catch(() => undefined);
      await hub.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    });

    const owner = await pairWs(hub, "dev-owner");
    const dev2 = await pairWs(hub, "dev-peer");
    cleanups.push(async () => { owner.close(); dev2.close(); });
    expect(owner.ready.serverCapabilities).toContain(CONVERSATION_MODEL_CAPABILITY);
    expect(owner.ready.serverCapabilities).toContain(CONVERSATION_EFFORT_CAPABILITY);

    const chatA = await hub.store.createConversation("owner", ["bot_1"], "Chat A", "a");
    const chatB = await hub.store.createConversation("owner", ["bot_1"], "Chat B", "b");
    const chatArchived = await hub.store.createConversation("owner", ["bot_1"], "Archived D", "d");
    const groupBoth = await hub.store.createConversation("owner", ["bot_1", "bot_2"], "Shared Group", "g", { type: "group" });
    const bot2Chat = await hub.store.createConversation("owner", ["bot_2"], "Bot Two Chat", "b2");

    const api = async (route: string, body: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    // 1. Local changes (Global OFF): set B -> gpt-6-astra + high; A stays gpt-6.1-sol + medium.
    expect((await api(`/api/conversations/${chatB.id}/model`, { botId: "bot_1", model: "gpt-6-astra", scope: "conversation" })).status).toBe(200);
    expect((await api(`/api/conversations/${chatB.id}/effort`, { botId: "bot_1", effort: "high", scope: "conversation" })).status).toBe(200);
    expect(JSON.parse(await readFile(path.join(bot1Dir, "config.json"), "utf8"))).toEqual(bot1Initial);

    // Concurrent turns on A (gpt-6.1-sol / medium) and B (gpt-6-astra / high) on the SAME Bot!
    const send = async (conversationId: string, botId: string, text: string) => {
      await hub.store.sendMessage("owner", { conversationId, clientMsgId: `m_${randomBytes(6).toString("hex")}`, text, attachments: [] });
      await (hub as any).dispatchPending(botId);
    };
    await send(chatA.id, "bot_1", "concurrent-A");
    await send(chatB.id, "bot_1", "concurrent-B");
    await Promise.all([startedA, startedB]);
    releaseA(); releaseB();
    await vi.waitFor(() => {
      expect(observed.find((x) => x.text === "concurrent-A")).toMatchObject({ botId: "bot_1", model: "gpt-6.1-sol", effort: "medium" });
      expect(observed.find((x) => x.text === "concurrent-B")).toMatchObject({ botId: "bot_1", model: "gpt-6-astra", effort: "high" });
    });

    // New conversation C inherits Bot default (gpt-6.1-sol / medium).
    const chatC = await hub.store.createConversation("owner", ["bot_1"], "Chat C", "c");
    expect(chatC.modelOverrides).toBeUndefined();
    expect(chatC.effortOverrides).toBeUndefined();

    // Independent reset: reset B's model to "" -> B keeps effort=high; then restore model=gpt-6-astra and reset effort="" -> keeps model=gpt-6-astra.
    const resetModelB = await api(`/api/conversations/${chatB.id}/model`, { botId: "bot_1", model: "", scope: "conversation" });
    expect(resetModelB.status).toBe(200);
    expect(resetModelB.json.conversation.modelOverrides).toBeUndefined();
    expect(resetModelB.json.conversation.effortOverrides).toEqual({ bot_1: "high" });

    expect((await api(`/api/conversations/${chatB.id}/model`, { botId: "bot_1", model: "gpt-6-astra", scope: "conversation" })).status).toBe(200);
    const resetEffortB = await api(`/api/conversations/${chatB.id}/effort`, { botId: "bot_1", effort: "", scope: "conversation" });
    expect(resetEffortB.status).toBe(200);
    expect(resetEffortB.json.conversation.modelOverrides).toEqual({ bot_1: "gpt-6-astra" });
    expect(resetEffortB.json.conversation.effortOverrides).toBeUndefined();

    // 2. Global changes ON:
    // Give A, archived D, shared group (both bot_1 and bot_2), and bot_2's own chat explicit overrides.
    expect((await api(`/api/conversations/${chatA.id}/model`, { botId: "bot_1", model: "gpt-6-astra" })).status).toBe(200);
    expect((await api(`/api/conversations/${chatA.id}/effort`, { botId: "bot_1", effort: "high" })).status).toBe(200);
    expect((await api(`/api/conversations/${chatArchived.id}/model`, { botId: "bot_1", model: "gpt-6-astra" })).status).toBe(200);
    expect((await api(`/api/conversations/${chatArchived.id}/effort`, { botId: "bot_1", effort: "low" })).status).toBe(200);
    await hub.store.updateConversation("owner", chatArchived.id, { archived: true });
    expect((await api(`/api/conversations/${groupBoth.id}/model`, { botId: "bot_1", model: "gpt-6-astra" })).status).toBe(200);
    expect((await api(`/api/conversations/${groupBoth.id}/model`, { botId: "bot_2", model: "gpt-6-astra" })).status).toBe(200);
    expect((await api(`/api/conversations/${groupBoth.id}/effort`, { botId: "bot_2", effort: "xhigh" })).status).toBe(200);
    expect((await api(`/api/conversations/${bot2Chat.id}/model`, { botId: "bot_2", model: "gpt-6-astra" })).status).toBe(200);
    expect((await api(`/api/conversations/${bot2Chat.id}/effort`, { botId: "bot_2", effort: "xhigh" })).status).toBe(200);

    // 2a. Global MODEL change on bot_1 from B picking "gpt-6.1-sol" (WHICH ALREADY EQUALS BOT DEFAULT!):
    // MUST STILL clear model overrides on A, B, archived D, and groupBoth[bot_1],
    // MUST PRESERVE compatible effort overrides on A (high) and archived D (low),
    // and MUST NOT touch bot_2 anywhere (including in shared groupBoth)!
    const globalModelEqualDefault = await api(`/api/conversations/${chatB.id}/model`, {
      botId: "bot_1",
      model: "gpt-6.1-sol",
      scope: "global",
    });
    expect(globalModelEqualDefault.status).toBe(200);
    expect(JSON.parse(await readFile(path.join(bot1Dir, "config.json"), "utf8"))).toMatchObject({ model: "gpt-6.1-sol", effort: "medium" });
    expect((await hub.store.conversation("owner", chatA.id)).modelOverrides).toBeUndefined();
    expect((await hub.store.conversation("owner", chatA.id)).effortOverrides).toEqual({ bot_1: "high" });
    expect((await hub.store.conversation("owner", chatB.id)).modelOverrides).toBeUndefined();
    expect((await hub.store.conversation("owner", chatArchived.id)).modelOverrides).toBeUndefined();
    expect((await hub.store.conversation("owner", chatArchived.id)).effortOverrides).toEqual({ bot_1: "low" });
    expect((await hub.store.conversation("owner", groupBoth.id)).modelOverrides).toEqual({ bot_2: "gpt-6-astra" });
    expect((await hub.store.conversation("owner", groupBoth.id)).effortOverrides).toEqual({ bot_2: "xhigh" });
    expect((await hub.store.conversation("owner", bot2Chat.id)).modelOverrides).toEqual({ bot_2: "gpt-6-astra" });
    expect((await hub.store.conversation("owner", bot2Chat.id)).effortOverrides).toEqual({ bot_2: "xhigh" });

    // 2b. Re-apply a local model override on A (gpt-6-astra), then do a GLOBAL EFFORT change to "low" from B:
    // MUST update Bot 1 default effort to "low", clear effort overrides on A/B/archived D,
    // MUST PRESERVE A's model override (gpt-6-astra), and MUST NOT touch bot_2!
    expect((await api(`/api/conversations/${chatA.id}/model`, { botId: "bot_1", model: "gpt-6-astra", scope: "conversation" })).status).toBe(200);
    const globalEffort = await api(`/api/conversations/${chatB.id}/effort`, {
      botId: "bot_1",
      effort: "low",
      scope: "global",
    });
    expect(globalEffort.status).toBe(200);
    expect(JSON.parse(await readFile(path.join(bot1Dir, "config.json"), "utf8"))).toMatchObject({ model: "gpt-6.1-sol", effort: "low" });
    expect((await hub.store.conversation("owner", chatA.id)).effortOverrides).toBeUndefined();
    expect((await hub.store.conversation("owner", chatA.id)).modelOverrides).toEqual({ bot_1: "gpt-6-astra" });
    expect((await hub.store.conversation("owner", chatArchived.id)).effortOverrides).toBeUndefined();
    expect((await hub.store.conversation("owner", bot2Chat.id)).effortOverrides).toEqual({ bot_2: "xhigh" });

    // 2c. Turning Global changes OFF and doing a local edit on B MUST NOT resurrect A's old effort override!
    expect((await api(`/api/conversations/${chatB.id}/effort`, { botId: "bot_1", effort: "high", scope: "conversation" })).status).toBe(200);
    await send(chatA.id, "bot_1", "after-global-A");
    await send(chatB.id, "bot_1", "after-global-B");
    await vi.waitFor(() => {
      // A kept its model override (gpt-6-astra) and inherited the global effort (low)!
      expect(observed.find((x) => x.text === "after-global-A")).toMatchObject({ botId: "bot_1", model: "gpt-6-astra", effort: "low" });
      // B uses global model (gpt-6.1-sol) and its new local effort (high)!
      expect(observed.find((x) => x.text === "after-global-B")).toMatchObject({ botId: "bot_1", model: "gpt-6.1-sol", effort: "high" });
    });

    // 3. Unsupported model rejects cleanly without mutating Bot config or conversation!
    const badModel = await api(`/api/conversations/${chatB.id}/model`, { botId: "bot_1", model: "nonexistent-model-xyz", scope: "conversation" });
    expect(badModel.status).toBe(409);
    expect(badModel.json.error).toBe("model_unavailable");
    expect((await hub.store.conversation("owner", chatB.id)).modelOverrides).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(bot1Dir, "config.json"), "utf8"))).toMatchObject({ model: "gpt-6.1-sol", effort: "low" });
  });

  it("verifies real Codex CLI 0.172+ loopback Responses: deferred engine-default reset while busy AND concurrent model+effort + Global changes (#343)", async () => {
    let codexAvailable = false;
    try {
      execFileSync("codex", ["--version"], { stdio: "ignore", timeout: 5_000 });
      codexAvailable = true;
    } catch {
      codexAvailable = false;
    }
    if (!codexAvailable) return;

    const root = await mkdtemp(path.join(os.tmpdir(), "codex-live-343-"));
    const codexHome = path.join(root, "codex-home");
    const botDir = path.join(root, "bot-codex");
    const workspaceDir = path.join(root, "workspace");
    await mkdir(codexHome, { recursive: true });
    await mkdir(botDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    // Synthetic loopback OpenAI Responses provider recording exact model & reasoning.effort per request.
    const recordedRequests: Array<{ model?: string; effort?: string; inputText: string }> = [];
    let holdGate: { match: string; started: () => void; wait: Promise<void> } | null = null;
    const provider = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        model?: string;
        reasoning?: { effort?: string };
        input?: unknown;
      };
      const inputText = JSON.stringify(body.input ?? "");
      recordedRequests.push({
        model: body.model,
        effort: body.reasoning?.effort,
        inputText,
      });

      const responseId = `resp_${recordedRequests.length}`;
      const itemId = `msg_${recordedRequests.length}`;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const sse = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      sse("response.created", { type: "response.created", response: { id: responseId, status: "in_progress" } });
      if (holdGate && inputText.includes(holdGate.match)) {
        const g = holdGate;
        holdGate = null;
        g.started();
        await g.wait;
      }
      const replyText = `seen:${body.model}:${body.reasoning?.effort ?? "none"}`;
      sse("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: itemId, type: "message", role: "assistant", status: "in_progress", content: [] },
      });
      sse("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta: replyText,
      });
      sse("response.output_text.done", {
        type: "response.output_text.done",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        text: replyText,
      });
      sse("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: itemId,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: replyText }],
        },
      });
      sse("response.completed", {
        type: "response.completed",
        response: {
          id: responseId,
          status: "completed",
          output: [{
            id: itemId,
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: replyText }],
          }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      });
      res.end();
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const providerPort = (provider.address() as AddressInfo).port;

    // Isolated CODEX_HOME config.toml with true native default effort = "low" and loopback provider.
    await writeFile(
      path.join(codexHome, "config.toml"),
      [
        'model = "gpt-6.1-sol"',
        'model_reasoning_effort = "low"',
        'model_provider = "loopback"',
        "",
        "[model_providers.loopback]",
        'name = "Loopback"',
        `base_url = "http://127.0.0.1:${providerPort}/v1"`,
        'wire_api = "responses"',
        'env_key = "LOOPBACK_API_KEY"',
      ].join("\n") + "\n",
      "utf8",
    );

    const botConfigPath = path.join(botDir, "config.json");
    await writeFile(botConfigPath, JSON.stringify({ engine: "codex", approvalMode: "bypass", model: "gpt-6.1-sol", effort: "medium", locale: "zh" }), "utf8");

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["codex_live", "Codex Live", hashSecret(secret)],
    );

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      LOOPBACK_API_KEY: "test-loopback-key",
    };
    const adapter = new CodexAppServerAdapter(
      "codex",
      workspaceDir,
      childEnv,
      undefined,
      undefined,
      codexHome,
      botConfigPath,
    );
    const threadByConv = new Map<string, string>();
    const gw = await attachGateway({
      stateDir: botDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId: "codex_live",
      engine: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async (input) => {
          const sid = threadByConv.get(input.conversationKey) ?? `tarobot-${input.conversationKey}`;
          const res = await adapter.sendUserMessage(sid, {
            text: input.text,
            files: [],
            engineOverride: input.engineOverride,
            onEngineEvent: (ev) => {
              if (ev.type === "session" && ev.sessionId) threadByConv.set(input.conversationKey, ev.sessionId);
            },
          });
          if (res.sessionId) threadByConv.set(input.conversationKey, res.sessionId);
          return { text: res.text };
        },
      },
    });
    const owner = await pairWs(hub, "live-owner");
    cleanups.push(async () => {
      owner.close();
      await gw.disconnect().catch(() => undefined);
      await adapter.destroy().catch(() => undefined);
      await hub.close().catch(() => undefined);
      await new Promise<void>((r) => provider.close(() => r()));
      await rm(root, { recursive: true, force: true });
    });

    const convA = await hub.store.createConversation("owner", ["codex_live"], "Live A", "live-a");
    const convB = await hub.store.createConversation("owner", ["codex_live"], "Live B", "live-b");

    const api = async (route: string, method: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method,
        headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };
    const countCompletedBotMessages = async (conversationId: string): Promise<number> => {
      const row = await hub.store.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ? AND author_type = 'bot' AND status = 'complete'",
        [conversationId],
      );
      return row?.count ?? 0;
    };
    const sendAndWait = async (conversationId: string, text: string) => {
      const beforeReq = recordedRequests.length;
      const beforeMsg = await countCompletedBotMessages(conversationId);
      await hub.store.sendMessage("owner", { conversationId, clientMsgId: `live_${randomBytes(6).toString("hex")}`, text, attachments: [] });
      await (hub as any).dispatchPending("codex_live");
      await vi.waitFor(async () => {
        expect(recordedRequests.length).toBeGreaterThan(beforeReq);
        expect(await countCompletedBotMessages(conversationId)).toBeGreaterThan(beforeMsg);
      }, { timeout: 25_000 });
    };

    // Part 1: SolXH R3 exact sequence — medium / high / medium(B held busy) / low / medium / low(Bot reset to "") / low(after B done)
    await sendAndWait(convA.id, "turn-1-a-default");
    expect((await api(`/api/conversations/${convA.id}/effort`, "PUT", { botId: "codex_live", effort: "high" })).status).toBe(200);
    await sendAndWait(convA.id, "turn-2-a-high");

    // Start B and hold it streaming in-flight at provider!
    let markBStarted!: () => void;
    let releaseB!: () => void;
    const bStarted = new Promise<void>((r) => { markBStarted = r; });
    const bWait = new Promise<void>((r) => { releaseB = r; });
    holdGate = { match: "turn-3-b-busy", started: markBStarted, wait: bWait };
    const beforeBMsg = await countCompletedBotMessages(convB.id);
    await hub.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: `live_b_${randomBytes(4).toString("hex")}`, text: "turn-3-b-busy", attachments: [] });
    await (hub as any).dispatchPending("codex_live");
    await bStarted;

    // While B is busy: Bot -> low, clear A -> A gets low!
    let botEff = await api("/api/bots/codex_live/effort", "GET");
    expect((await api("/api/bots/codex_live/effort", "PUT", { revision: botEff.json.revision, effort: "low" })).status).toBe(200);
    expect((await api(`/api/conversations/${convA.id}/effort`, "PUT", { botId: "codex_live", effort: "" })).status).toBe(200);
    await sendAndWait(convA.id, "turn-4-a-low");

    // While B is STILL busy: Bot -> medium -> A gets medium!
    botEff = await api("/api/bots/codex_live/effort", "GET");
    expect((await api("/api/bots/codex_live/effort", "PUT", { revision: botEff.json.revision, effort: "medium" })).status).toBe(200);
    await sendAndWait(convA.id, "turn-5-a-medium");

    // While B is STILL busy: Bot -> "" (Engine default, which is "low" in config.toml!) -> A MUST get "low" immediately!
    botEff = await api("/api/bots/codex_live/effort", "GET");
    expect((await api("/api/bots/codex_live/effort", "PUT", { revision: botEff.json.revision, effort: "" })).status).toBe(200);
    await sendAndWait(convA.id, "turn-6-a-engine-default-busy");

    // Release B, let it complete, then run A again -> A still gets "low"!
    releaseB();
    await vi.waitFor(async () => {
      expect(await countCompletedBotMessages(convB.id)).toBeGreaterThan(beforeBMsg);
    }, { timeout: 25_000 });
    await sendAndWait(convA.id, "turn-7-a-engine-default-idle");

    expect(recordedRequests.slice(0, 7).map((r) => r.effort)).toEqual(["medium", "high", "medium", "low", "medium", "low", "low"]);
    expect(recordedRequests.slice(0, 7).every((r) => r.model === "gpt-6.1-sol")).toBe(true);

    // Part 2: Expanded #343 — per-conversation model+effort (B = gpt-6-astra / high vs A = gpt-6.1-sol / low) + Global model=gpt-6.1-sol preserving B's effort=high!
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "codex_live", model: "gpt-6-astra", scope: "conversation" })).status).toBe(200);
    expect((await api(`/api/conversations/${convB.id}/effort`, "PUT", { botId: "codex_live", effort: "high", scope: "conversation" })).status).toBe(200);
    await sendAndWait(convB.id, "turn-8-b-astra-high");
    await sendAndWait(convA.id, "turn-9-a-still-default");
    expect(recordedRequests[7]).toMatchObject({ model: "gpt-6-astra", effort: "high" });
    expect(recordedRequests[8]).toMatchObject({ model: "gpt-6.1-sol", effort: "low" });

    // Global model=gpt-6.1-sol clears B's model override while preserving B's effort=high!
    expect((await api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "codex_live", model: "gpt-6.1-sol", scope: "global" })).status).toBe(200);
    await sendAndWait(convB.id, "turn-10-b-global-model-kept-high");
    expect(recordedRequests[9]).toMatchObject({ model: "gpt-6.1-sol", effort: "high" });

    // Part 3 (#343 R9): Delay adapter.loadRuntimeOptions by 400ms (>250ms) on a plain conversation turn
    // while launching a failing global Astra save (SQLite 500 + compensation to Sol).
    // Without a premature timer, global model.set MUST wait for adapter config handoff AND committedConfig
    // locks the turn to Sol — real Codex CLI MUST send gpt-6.1-sol (NEVER uncommitted gpt-6-astra)!
    const origLoadRuntime = (adapter as any).loadRuntimeOptions.bind(adapter);
    let delayOnce = true;
    let enteredLoad!: () => void;
    const loadEntered = new Promise<void>((r) => { enteredLoad = r; });
    (adapter as any).loadRuntimeOptions = async (...args: unknown[]) => {
      if (delayOnce) {
        delayOnce = false;
        enteredLoad();
        await new Promise((r) => setTimeout(r, 400));
      }
      return origLoadRuntime(...args);
    };
    const origUpdateClear = hub.store.updateBotAndClearConversationOverrides.bind(hub.store);
    let failDbOnce = true;
    hub.store.updateBotAndClearConversationOverrides = async (...args) => {
      if (failDbOnce) {
        failDbOnce = false;
        throw new Error("simulated_sqlite_busy_r9_codex");
      }
      return origUpdateClear(...args);
    };
    const beforeR9Req = recordedRequests.length;
    const beforeR9Msg = await countCompletedBotMessages(convA.id);
    await hub.store.sendMessage("owner", { conversationId: convA.id, clientMsgId: `live_r9_${randomBytes(4).toString("hex")}`, text: "turn-11-a-delayed-config-read", attachments: [] });
    await (hub as any).dispatchPending("codex_live");
    await loadEntered;

    // Immediately launch failing global Astra save while adapter.loadRuntimeOptions is held for 400ms!
    const failingR9Global = api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "codex_live", model: "gpt-6-astra", scope: "global" });
    // Even after 300ms (past the old 250ms window!), config.json MUST STILL be gpt-6.1-sol!
    await new Promise((r) => setTimeout(r, 300));
    expect(JSON.parse(await readFile(botConfigPath, "utf8")).model).toBe("gpt-6.1-sol");

    const failingR9Res = await failingR9Global;
    expect(failingR9Res.status).toBe(500);
    expect(JSON.parse(await readFile(botConfigPath, "utf8")).model).toBe("gpt-6.1-sol");
    await vi.waitFor(async () => {
      expect(recordedRequests.length).toBeGreaterThan(beforeR9Req);
      expect(await countCompletedBotMessages(convA.id)).toBeGreaterThan(beforeR9Msg);
    }, { timeout: 25_000 });
    expect(recordedRequests[beforeR9Req]).toMatchObject({ model: "gpt-6.1-sol" });
    hub.store.updateBotAndClearConversationOverrides = origUpdateClear;

    // Part 4 (#343 R10): When turn-startup handoff stalls past the settings RPC deadline,
    // Gateway MUST cancel the timed-out model.set BEFORE returning 504 so releasing the
    // stalled turn later NEVER writes Astra to config.json after Hub already returned 504!
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "codex_live", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    expect((await hub.store.conversation("owner", convB.id)).modelOverrides).toEqual({ codex_live: "gpt-6-luna" });

    let enteredR10Load!: () => void;
    const r10LoadEntered = new Promise<void>((r) => { enteredR10Load = r; });
    let releaseR10Load!: () => void;
    const r10LoadGate = new Promise<void>((r) => { releaseR10Load = r; });
    let pauseR10Once = true;
    (adapter as any).loadRuntimeOptions = async (...args: unknown[]) => {
      if (pauseR10Once) {
        pauseR10Once = false;
        enteredR10Load();
        await r10LoadGate;
      }
      return origLoadRuntime(...args);
    };
    const origCallBot = (hub as any).callBot.bind(hub);
    let seenDefaultModelSetTimeout: number | undefined;
    (hub as any).callBot = (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "codex_live" && method === "model.set") {
        seenDefaultModelSetTimeout = timeoutMs;
        // Exercise the exact same wire-level timeoutMs + Gateway deadline abort quickly.
        return origCallBot(id, method, params, 700);
      }
      return origCallBot(id, method, params, timeoutMs);
    };

    try {
      const beforeR10Req = recordedRequests.length;
      const beforeR10Msg = await countCompletedBotMessages(convA.id);
      await hub.store.sendMessage("owner", { conversationId: convA.id, clientMsgId: `live_r10_${randomBytes(4).toString("hex")}`, text: "turn-12-a-stalled-past-rpc-timeout", attachments: [] });
      await (hub as any).dispatchPending("codex_live");
      await r10LoadEntered;

      // Global Astra save MUST time out with HTTP 504 while loadRuntimeOptions is still paused!
      const timedOutGlobal = await api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "codex_live", model: "gpt-6-astra", scope: "global" });
      expect(seenDefaultModelSetTimeout).toBe(18_000);
      expect(timedOutGlobal.status).toBe(504);
      expect(JSON.parse(await readFile(botConfigPath, "utf8")).model).toBe("gpt-6.1-sol");
      expect((await hub.store.conversation("owner", convB.id)).modelOverrides).toEqual({ codex_live: "gpt-6-luna" });

      // Release the stalled turn: turn 12 sends Sol, AND Gateway MUST NEVER write Astra afterward!
      releaseR10Load();
      await vi.waitFor(async () => {
        expect(recordedRequests.length).toBeGreaterThan(beforeR10Req);
        expect(await countCompletedBotMessages(convA.id)).toBeGreaterThan(beforeR10Msg);
      }, { timeout: 25_000 });
      expect(recordedRequests[beforeR10Req]).toMatchObject({ model: "gpt-6.1-sol" });

      // Give any hypothetical post-handoff write plenty of time to surface — config.json MUST stay Sol!
      await new Promise((r) => setTimeout(r, 150));
      expect(JSON.parse(await readFile(botConfigPath, "utf8")).model).toBe("gpt-6.1-sol");
      expect((await hub.store.conversation("owner", convB.id)).modelOverrides).toEqual({ codex_live: "gpt-6-luna" });

      // Follow-up real Codex CLI turn on convA MUST STILL send gpt-6.1-sol (never leaked Astra)!
      const beforeFollowupReq = recordedRequests.length;
      await sendAndWait(convA.id, "turn-13-a-after-504-still-sol");
      expect(recordedRequests[beforeFollowupReq]).toMatchObject({ model: "gpt-6.1-sol" });
    } finally {
      releaseR10Load();
      (adapter as any).loadRuntimeOptions = origLoadRuntime;
      (hub as any).callBot = origCallBot;
    }
  }, 90_000);

  it("validates cross-conversation model compatibility on global effort & local effort reset, keeps global save atomic on DB failure, and enforces answered Codex CLI catalog (#343 R5)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hub-conv-r5-343-"));
    const botDir = path.join(root, "bot-codex");
    await mkdir(botDir, { recursive: true });
    const configPath = path.join(botDir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }), "utf8");

    const hub = await HubServer.start({ stateDir: root });
    cleanups.push(async () => {
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const owner = await pairWs(hub, "owner_r5");
    cleanups.push(async () => { owner.close(); });

    const bot = { id: "bot_r5" };
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      [bot.id, "Codex R5", hashSecret(randomBytes(16).toString("hex"))],
    );
    const convA = await hub.store.createConversation("owner", [bot.id], "Chat A", "r5-chat-a");
    const convB = await hub.store.createConversation("owner", [bot.id], "Chat B", "r5-chat-b");

    // Wire real modelSettings / effortSettings against botDir/config.json via stub callBot RPC.
    const { modelSettings } = await import("../src/runtime/model-settings.js");
    const { effortSettings } = await import("../src/runtime/effort-settings.js");
    const origCallBot = (hub as any).callBot.bind(hub);
    const prevDiscovery = process.env.TAROBOT_MODEL_DISCOVERY;
    const prevCodexExec = process.env.CODEX_EXECUTABLE;
    process.env.TAROBOT_MODEL_DISCOVERY = "0";
    cleanups.push(async () => {
      if (prevDiscovery === undefined) delete process.env.TAROBOT_MODEL_DISCOVERY;
      else process.env.TAROBOT_MODEL_DISCOVERY = prevDiscovery;
      if (prevCodexExec === undefined) delete process.env.CODEX_EXECUTABLE;
      else process.env.CODEX_EXECUTABLE = prevCodexExec;
    });
    (hub as any).callBot = async (id: string, method: string, params: unknown) => {
      if (id === bot.id) {
        if (method === "model.get") return modelSettings(botDir, "codex", 0);
        if (method === "model.set") return modelSettings(botDir, "codex", 0, params);
        if (method === "effort.get") return effortSettings(botDir, "codex", 0);
        if (method === "effort.set") return effortSettings(botDir, "codex", 0, params);
      }
      return origCallBot(id, method, params);
    };

    const api = async (route: string, method: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method,
        headers: { Authorization: `Bearer ${owner.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    // 1. Conversation B overrides model to gpt-6-luna (does NOT support "ultra") with effort "high".
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: bot.id, model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    expect((await api(`/api/conversations/${convB.id}/effort`, "PUT", { botId: bot.id, effort: "high", scope: "conversation" })).status).toBe(200);

    // Global effort = "ultra" from A MUST be rejected (409 effort_incompatible) because B's preserved gpt-6-luna cannot run ultra!
    const badGlobalEffort = await api(`/api/conversations/${convA.id}/effort`, "PUT", { botId: bot.id, effort: "ultra", scope: "global" });
    expect(badGlobalEffort.status).toBe(409);
    expect(badGlobalEffort.json?.error).toBe("effort_incompatible");
    expect(JSON.parse(await readFile(configPath, "utf8")).effort).toBe("medium");
    expect((await hub.store.conversationForBot(bot.id, convB.id)).effortOverrides?.[bot.id]).toBe("high");

    // 2. If Bot default is separately changed to Sol/Ultra via Bot settings, B's local reset to "Use Bot default" ("")
    //    MUST ALSO be rejected (409 effort_incompatible) and preserve B's "high"!
    const effBefore = await api(`/api/bots/${bot.id}/effort`, "GET");
    expect((await api(`/api/bots/${bot.id}/effort`, "PUT", { revision: effBefore.json.revision, effort: "ultra" })).status).toBe(200);
    const badLocalReset = await api(`/api/conversations/${convB.id}/effort`, "PUT", { botId: bot.id, effort: "", scope: "conversation" });
    expect(badLocalReset.status).toBe(409);
    expect(badLocalReset.json?.error).toBe("effort_incompatible");
    expect((await hub.store.conversationForBot(bot.id, convB.id)).effortOverrides?.[bot.id]).toBe("high");
    // Reset Bot default back to medium for next check.
    const effUltra = await api(`/api/bots/${bot.id}/effort`, "GET");
    expect((await api(`/api/bots/${bot.id}/effort`, "PUT", { revision: effUltra.json.revision, effort: "medium" })).status).toBe(200);

    // 3. Atomic Global save: inject SQLite failure on updating conversations during Global model = gpt-6-astra!
    //    Response MUST be 500 AND config.json, bots table, AND convB's override MUST ALL stay untouched!
    const origDbRun = hub.store.db.run.bind(hub.store.db);
    let failOnce = true;
    (hub.store.db as any).run = async (sql: string, params?: unknown[]) => {
      if (failOnce && sql.includes("UPDATE conversations SET model_overrides_json")) {
        failOnce = false;
        throw new Error("injected_sqlite_failure");
      }
      return origDbRun(sql, params as any);
    };
    const failedGlobal = await api(`/api/conversations/${convA.id}/model`, "PUT", { botId: bot.id, model: "gpt-6-astra", scope: "global" });
    (hub.store.db as any).run = origDbRun;
    expect(failedGlobal.status).toBe(500);
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");
    expect((await hub.store.bots("owner")).find((b) => b.id === bot.id)?.model).toBe("gpt-6.1-sol");
    expect((await hub.store.conversationForBot(bot.id, convB.id)).modelOverrides?.[bot.id]).toBe("gpt-6-luna");

    // 4. Answered Codex CLI `model/list` returning ONLY Sol/Medium MUST govern selectable models and reject unlisted gpt-6-astra!
    const mockCodex = path.join(root, "mock-codex-subset.mjs");
    await writeFile(mockCodex, `#!/usr/bin/env node
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  else if (msg.method === "model/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { data: [{ model: "gpt-6.1-sol", displayName: "Custom Sol Only", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }] },
    }) + "\\n");
  }
});
`, "utf8");
    const { chmod } = await import("node:fs/promises");
    await chmod(mockCodex, 0o755);
    const { resetModelDiscoveryCacheForTest } = await import("../src/runtime/cli-model-discovery.js");
    resetModelDiscoveryCacheForTest();
    process.env.TAROBOT_MODEL_DISCOVERY = "1";
    process.env.CODEX_EXECUTABLE = mockCodex;

    const getCatalog = await api(`/api/bots/${bot.id}/model`, "GET");
    expect(getCatalog.status).toBe(200);
    expect(getCatalog.json.choices.map((c: { id: string }) => c.id)).toEqual(["", "gpt-6.1-sol"]);
    expect(getCatalog.json.choices[1]).toMatchObject({ id: "gpt-6.1-sol", label: "Custom Sol Only", efforts: ["", "medium"] });
    const unlistedAttempt = await api(`/api/conversations/${convA.id}/model`, "PUT", { botId: bot.id, model: "gpt-6-astra", scope: "conversation" });
    expect(unlistedAttempt.status).toBe(409);
    expect(unlistedAttempt.json?.error).toBe("model_unavailable");
  });

  it("keeps concurrent group-chat edits intact on global rejection, hides uncommitted state from live turns, and reconciles lost Gateway acks (#343 R6)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hub-conv-r6-343-"));
    const botADir = path.join(root, "bot-a");
    const botBDir = path.join(root, "bot-b");
    await mkdir(botADir, { recursive: true });
    await mkdir(botBDir, { recursive: true });
    const configAPath = path.join(botADir, "config.json");
    const configBPath = path.join(botBDir, "config.json");
    await writeFile(configAPath, JSON.stringify({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }), "utf8");
    await writeFile(configBPath, JSON.stringify({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }), "utf8");

    const hub = await HubServer.start({ stateDir: root });
    const prevDiscovery = process.env.TAROBOT_MODEL_DISCOVERY;
    process.env.TAROBOT_MODEL_DISCOVERY = "0";
    cleanups.push(async () => {
      if (prevDiscovery === undefined) delete process.env.TAROBOT_MODEL_DISCOVERY;
      else process.env.TAROBOT_MODEL_DISCOVERY = prevDiscovery;
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const owner = await pairWs(hub, "owner_r6");
    cleanups.push(async () => { owner.close(); });

    const secretA = randomBytes(16).toString("hex");
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["bot_a", "Bot A", hashSecret(secretA)],
    );
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["bot_b", "Bot B", hashSecret(randomBytes(16).toString("hex"))],
    );
    const groupConv = await hub.store.createConversation("owner", ["bot_a", "bot_b"], "Group R6", "r6-group", { type: "group" });

    const { modelSettings } = await import("../src/runtime/model-settings.js");
    const { effortSettings } = await import("../src/runtime/effort-settings.js");
    const origCallBot = (hub as any).callBot.bind(hub);

    let pauseSetA: (() => void) | undefined;
    let setAStarted!: () => void;
    let setAStartedPromise = new Promise<void>((r) => { setAStarted = r; });
    let forceRejectA = false;
    let dropAckAfterPersistA = false;

    (hub as any).callBot = async (id: string, method: string, params: unknown) => {
      const dir = id === "bot_a" ? botADir : id === "bot_b" ? botBDir : undefined;
      if (!dir) return origCallBot(id, method, params);
      if (method === "model.get") return modelSettings(dir, "codex", 0);
      if (method === "effort.get") return effortSettings(dir, "codex", 0);
      if (method === "effort.set") return effortSettings(dir, "codex", 0, params);
      if (method === "model.set") {
        if (id === "bot_a" && forceRejectA) {
          setAStarted();
          await new Promise<void>((resolve) => { pauseSetA = resolve; });
          return { ok: false, error: "model_conflict" };
        }
        if (id === "bot_a" && dropAckAfterPersistA) {
          await modelSettings(dir, "codex", 0, params);
          throw new Error("simulated_lost_ack");
        }
        return modelSettings(dir, "codex", 0, params);
      }
      return origCallBot(id, method, params);
    };

    const api = async (route: string, method: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method,
        headers: { Authorization: `Bearer ${owner.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    // 1. Bot A has Luna override in groupConv. Suspend Bot A's Global Astra save on Gateway.
    expect((await api(`/api/conversations/${groupConv.id}/model`, "PUT", { botId: "bot_a", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    forceRejectA = true;
    const pendingGlobalA = api(`/api/conversations/${groupConv.id}/model`, "PUT", { botId: "bot_a", model: "gpt-6-astra", scope: "global" });
    await setAStartedPromise;

    // While Bot A's Gateway RPC is pending:
    // (a) Bot B saves local Astra in the SAME group chat -> 200.
    expect((await api(`/api/conversations/${groupConv.id}/model`, "PUT", { botId: "bot_b", model: "gpt-6-astra", scope: "conversation" })).status).toBe(200);
    // (b) Reading groupConv for a live turn on Bot A MUST still see committed Luna (NOT intermediate Sol)!
    const midConv = await hub.store.conversationForBot("bot_a", groupConv.id);
    expect(midConv.modelOverrides).toEqual({ bot_a: "gpt-6-luna", bot_b: "gpt-6-astra" });

    // Now Bot A's Gateway RPC returns definite 409 conflict:
    pauseSetA!();
    const globalARes = await pendingGlobalA;
    expect(globalARes.status).toBe(409);
    forceRejectA = false;

    // BOTH Bot A's Luna AND Bot B's concurrent Astra MUST remain intact (zero clobbering)!
    const afterRejectConv = await hub.store.conversationForBot("bot_a", groupConv.id);
    expect(afterRejectConv.modelOverrides).toEqual({ bot_a: "gpt-6-luna", bot_b: "gpt-6-astra" });

    // 2. Lost Gateway ack after Gateway persisted Astra: Hub probes live Gateway model.get,
    //    confirms Astra persisted, commits SQLite cleanly (clearing ONLY Bot A's Luna, keeping Bot B's Astra)!
    dropAckAfterPersistA = true;
    const lostAckRes = await api(`/api/conversations/${groupConv.id}/model`, "PUT", { botId: "bot_a", model: "gpt-6-astra", scope: "global" });
    dropAckAfterPersistA = false;
    expect(lostAckRes.status).toBe(200);
    expect(JSON.parse(await readFile(configAPath, "utf8")).model).toBe("gpt-6-astra");
    expect((await hub.store.bots("owner")).find((b) => b.id === "bot_a")?.model).toBe("gpt-6-astra");
    expect((await hub.store.conversationForBot("bot_a", groupConv.id)).modelOverrides).toEqual({ bot_b: "gpt-6-astra" });
  });

  it("retains pending global reconciliation markers across transient SQLite errors and holds Bot turns until global save settles/compensates (#343 R7)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hub-conv-r7-343-"));
    const botDir = path.join(root, "bot-r7");
    await mkdir(botDir, { recursive: true });
    const configPath = path.join(botDir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }), "utf8");

    const hub = await HubServer.start({ stateDir: root });
    const prevDiscovery = process.env.TAROBOT_MODEL_DISCOVERY;
    process.env.TAROBOT_MODEL_DISCOVERY = "0";
    const secret = randomBytes(16).toString("hex");
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["bot_r7", "Bot R7", hashSecret(secret)],
    );

    const seenModelsAtTurn: string[] = [];
    const gw = await attachGateway({
      stateDir: botDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId: "bot_r7",
      engine: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async () => {
          const cfg = JSON.parse(await readFile(configPath, "utf8")) as { model?: string };
          seenModelsAtTurn.push(cfg.model ?? "");
          return { text: `ok:${cfg.model}` };
        },
      },
    });
    const owner = await pairWs(hub, "owner_r7");
    cleanups.push(async () => {
      if (prevDiscovery === undefined) delete process.env.TAROBOT_MODEL_DISCOVERY;
      else process.env.TAROBOT_MODEL_DISCOVERY = prevDiscovery;
      owner.close();
      await gw.disconnect().catch(() => undefined);
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const convA = await hub.store.createConversation("owner", ["bot_r7"], "Conv A R7", "r7-a");
    const convNoOverride = await hub.store.createConversation("owner", ["bot_r7"], "Conv Plain R7", "r7-plain");

    const api = async (route: string, method: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method,
        headers: { Authorization: `Bearer ${owner.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    // --- Part 1: Global save persists Astra on Gateway, ack pauses while a plain-chat turn is submitted,
    //     then SQLite fails -> Hub compensates Gateway back to Sol BEFORE dispatching the queued turn! ---
    const origCallBot = (hub as any).callBot.bind(hub);
    const origUpdateClear = hub.store.updateBotAndClearConversationOverrides.bind(hub.store);
    let pauseFirstModelSetAck = true;
    let modelSetPersisted!: () => void;
    const persistedPromise = new Promise<void>((r) => { modelSetPersisted = r; });
    let releaseModelSetAck!: () => void;
    const ackGate = new Promise<void>((r) => { releaseModelSetAck = r; });

    (hub as any).callBot = async (id: string, method: string, params: unknown, timeoutMs?: number) => {
      const res = await origCallBot(id, method, params, timeoutMs);
      if (id === "bot_r7" && method === "model.set" && pauseFirstModelSetAck) {
        pauseFirstModelSetAck = false;
        modelSetPersisted();
        await ackGate;
      }
      return res;
    };
    let failDbOnce = true;
    hub.store.updateBotAndClearConversationOverrides = async (...args) => {
      if (failDbOnce) {
        failDbOnce = false;
        throw new Error("simulated_sqlite_busy");
      }
      return origUpdateClear(...args);
    };

    const failingGlobal = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r7", model: "gpt-6-astra", scope: "global" });
    await persistedPromise;
    // Gateway config.json temporarily has Astra right now while the ack is suspended:
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6-astra");

    // Submit a user turn on convNoOverride DURING the pending global save!
    await hub.store.sendMessage("owner", { conversationId: convNoOverride.id, clientMsgId: "r7_mid_turn", text: "Hello mid-save", attachments: [] });
    const pendingTurnDispatch = (hub as any).dispatchPending("bot_r7");
    await new Promise((r) => setTimeout(r, 60));
    // Turn MUST still be held (NOT dispatched with uncommitted Astra)!
    expect(seenModelsAtTurn).toEqual([]);

    // Release ack -> SQLite fails -> HTTP 500 -> Gateway compensates back to Sol -> turn dispatches on Sol!
    releaseModelSetAck();
    const failingRes = await failingGlobal;
    expect(failingRes.status).toBe(500);
    await pendingTurnDispatch;
    await vi.waitFor(() => {
      expect(seenModelsAtTurn).toEqual(["gpt-6.1-sol"]);
    }, { timeout: 5_000 });
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");

    // Restore original hooks
    (hub as any).callBot = origCallBot;
    hub.store.updateBotAndClearConversationOverrides = origUpdateClear;

    // --- Part 2: Pending reconciliation marker survives a transient SQLite failure and succeeds on retry ---
    expect((await api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r7", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    await hub.store.botStatus("bot_r7", { engine: "codex", model: "gpt-6-astra", effort: "medium" });
    const markerKey = "pending-global-clear:bot_r7:model";
    await hub.store.db.serial(() => hub.store.db.run(
      "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [markerKey, JSON.stringify({ model: "gpt-6-astra", effort: "medium", priorModel: "gpt-6.1-sol" })],
    ));

    // Inject transient SQLite error on first reconciliation attempt -> marker MUST be preserved!
    hub.store.updateBotAndClearConversationOverrides = async () => { throw new Error("transient_sqlite_io"); };
    await (hub as any).reconcilePendingGlobalOverrides("bot_r7");
    const keptMarker = await hub.store.db.serial(() => hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [markerKey]));
    expect(keptMarker).toBeTruthy();
    expect((await hub.store.conversation("owner", convA.id)).modelOverrides).toEqual({ bot_r7: "gpt-6-luna" });

    // Clear fault and retry reconciliation -> Luna override cleared and marker retired!
    hub.store.updateBotAndClearConversationOverrides = origUpdateClear;
    await (hub as any).reconcilePendingGlobalOverrides("bot_r7");
    const retiredMarker = await hub.store.db.serial(() => hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [markerKey]));
    expect(retiredMarker).toBeUndefined();
    expect((await hub.store.conversation("owner", convA.id)).modelOverrides).toBeUndefined();
  });

  it("blocks global settings mutation until an already-entered group-chat dispatch finishes reading config on Gateway (#343 R8)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hub-conv-r8-343-"));
    const botADir = path.join(root, "bot-r8-a");
    await mkdir(botADir, { recursive: true });
    const configPath = path.join(botADir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }), "utf8");

    const hub = await HubServer.start({ stateDir: root });
    const prevDiscovery = process.env.TAROBOT_MODEL_DISCOVERY;
    process.env.TAROBOT_MODEL_DISCOVERY = "0";
    const secretA = randomBytes(16).toString("hex");
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["bot_r8_a", "Bot R8 A", hashSecret(secretA)],
    );
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["bot_r8_b", "Bot R8 B", hashSecret(randomBytes(16).toString("hex"))],
    );

    const seenModelsAtTurn: string[] = [];
    const gw = await attachGateway({
      stateDir: botADir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret: secretA,
      botId: "bot_r8_a",
      engine: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async () => {
          // Small async yield mimicking real engine config read latency after dispatch
          await new Promise((r) => setTimeout(r, 15));
          const cfg = JSON.parse(await readFile(configPath, "utf8")) as { model?: string };
          seenModelsAtTurn.push(cfg.model ?? "");
          return { text: `r8-ok:${cfg.model}` };
        },
      },
    });
    const owner = await pairWs(hub, "owner_r8");
    cleanups.push(async () => {
      if (prevDiscovery === undefined) delete process.env.TAROBOT_MODEL_DISCOVERY;
      else process.env.TAROBOT_MODEL_DISCOVERY = prevDiscovery;
      owner.close();
      await gw.disconnect().catch(() => undefined);
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const groupConv = await hub.store.createConversation("owner", ["bot_r8_a", "bot_r8_b"], "Group R8", "r8-group", { type: "group" });
    const convOther = await hub.store.createConversation("owner", ["bot_r8_a"], "Conv Other R8", "r8-other");

    const api = async (route: string, method: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method,
        headers: { Authorization: `Bearer ${owner.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    // Wait for bot_r8_a to complete instance.hello (ready + initial dispatch settled) before hooking.
    await vi.waitFor(async () => {
      expect((hub as any).bots.get("bot_r8_a")?.ready).toBe(true);
      expect(Boolean((await hub.store.bots("owner")).find((b) => b.id === "bot_r8_a")?.online)).toBe(true);
    }, { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 30));
    await (hub as any).dispatchPending("bot_r8_a");

    // Pause ONLY our explicit group-chat dispatchBot("bot_r8_a") inside reconcilePendingGlobalOverrides!
    const origReconcile = (hub as any).reconcilePendingGlobalOverrides.bind(hub);
    let armReconcilePause = false;
    let enteredReconcile!: () => void;
    const reconcileEntered = new Promise<void>((r) => { enteredReconcile = r; });
    let releaseReconcile!: () => void;
    const reconcileGate = new Promise<void>((r) => { releaseReconcile = r; });
    (hub as any).reconcilePendingGlobalOverrides = async (id: string) => {
      if (id === "bot_r8_a" && armReconcilePause) {
        armReconcilePause = false;
        enteredReconcile();
        await reconcileGate;
      }
      return origReconcile(id);
    };

    // Inject SQLite failure + brief ack hold on the subsequent global Astra save
    const origCallBot = (hub as any).callBot.bind(hub);
    const origUpdateClear = hub.store.updateBotAndClearConversationOverrides.bind(hub.store);
    let modelSetAttempted = false;
    let modelSetPersisted!: () => void;
    const persistedPromise = new Promise<void>((r) => { modelSetPersisted = r; });
    let releaseModelSetAck!: () => void;
    const ackGate = new Promise<void>((r) => { releaseModelSetAck = r; });
    let holdFirstModelSet = true;
    (hub as any).callBot = async (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "bot_r8_a" && method === "model.set") modelSetAttempted = true;
      const res = await origCallBot(id, method, params, timeoutMs);
      if (id === "bot_r8_a" && method === "model.set" && holdFirstModelSet) {
        holdFirstModelSet = false;
        modelSetPersisted();
        await ackGate;
      }
      return res;
    };
    let failDbOnce = true;
    hub.store.updateBotAndClearConversationOverrides = async (...args) => {
      if (failDbOnce) {
        failDbOnce = false;
        throw new Error("simulated_sqlite_busy_r8");
      }
      return origUpdateClear(...args);
    };

    // 1. Send a group-chat message to bot_r8_a; arm pause before triggering dispatch so the
    //    exact push dispatch for this message pauses inside reconcilePendingGlobalOverrides.
    await hub.store.sendMessage("owner", {
      conversationId: groupConv.id,
      clientMsgId: "r8_group_turn",
      text: "@Bot R8 A hello before global save",
      mentions: ["bot_r8_a"],
      attachments: [],
    });
    armReconcilePause = true;
    const dispatchPromise = (hub as any).dispatchPending("bot_r8_a");
    await reconcileEntered;

    // 2. While dispatchBot is paused inside reconcilePendingGlobalOverrides, launch the failing global Astra save!
    const failingGlobal = api(`/api/conversations/${convOther.id}/model`, "PUT", { botId: "bot_r8_a", model: "gpt-6-astra", scope: "global" });
    await new Promise((r) => setTimeout(r, 60));

    // Global save MUST be blocked behind the already-entered dispatch: Gateway config.json is STILL Sol!
    expect(modelSetAttempted).toBe(false);
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");

    // 3. Release the paused dispatch -> Hub sends instance.message AND immediately sends model.set(Astra) right behind it.
    //    Gateway MUST wait for the already-dispatched turn to read committed Sol BEFORE applying model.set(Astra)!
    releaseReconcile();
    await persistedPromise;
    // By the time model.set(Astra) wrote Astra to config.json, the group turn MUST ALREADY have read Sol!
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6-astra");
    expect(seenModelsAtTurn).toEqual(["gpt-6.1-sol"]);

    // 4. Release model.set ack -> SQLite fails -> HTTP 500 -> Gateway compensates back to Sol!
    releaseModelSetAck();
    const failingRes = await failingGlobal;
    await dispatchPromise;
    expect(failingRes.status).toBe(500);
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");
    expect(seenModelsAtTurn).toEqual(["gpt-6.1-sol"]);

    // 5. Same race on direct-chat pull path (queue.take): pause inside instanceRequest("queue.take")
    //    (which runs inside acquireBotDispatch on Hub), launch failing global Astra save, verify
    //    Gateway waits for the pulled turn to read committed Sol BEFORE applying model.set(Astra)!
    await new Promise((r) => setTimeout(r, 40));
    await (hub as any).dispatchPending("bot_r8_a");
    let enteredPullTake!: () => void;
    const pullTakeEntered = new Promise<void>((r) => { enteredPullTake = r; });
    let releasePullTake!: () => void;
    const pullTakeGate = new Promise<void>((r) => { releasePullTake = r; });
    let armPullPause = false;
    const origInstanceRequest = (hub as any).instanceRequest.bind(hub);
    (hub as any).instanceRequest = async (id: string, method: string, params: unknown, ws: unknown) => {
      if (id === "bot_r8_a" && method === "queue.take" && armPullPause) {
        armPullPause = false;
        enteredPullTake();
        await pullTakeGate;
      }
      return origInstanceRequest(id, method, params, ws);
    };
    (hub as any).reconcilePendingGlobalOverrides = origReconcile;
    modelSetAttempted = false;
    holdFirstModelSet = true;
    failDbOnce = true;
    let pullModelSetPersisted!: () => void;
    const pullPersistedPromise = new Promise<void>((r) => { pullModelSetPersisted = r; });
    let releasePullModelSetAck!: () => void;
    const pullAckGate = new Promise<void>((r) => { releasePullModelSetAck = r; });
    (hub as any).callBot = async (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "bot_r8_a" && method === "model.set") modelSetAttempted = true;
      const res = await origCallBot(id, method, params, timeoutMs);
      if (id === "bot_r8_a" && method === "model.set" && holdFirstModelSet) {
        holdFirstModelSet = false;
        pullModelSetPersisted();
        await pullAckGate;
      }
      return res;
    };

    try {
      armPullPause = true;
      await hub.store.sendMessage("owner", {
        conversationId: convOther.id,
        clientMsgId: "r8_direct_pull_turn",
        text: "direct pull turn before global save",
        attachments: [],
      });
      await (hub as any).dispatchPending("bot_r8_a");
      await pullTakeEntered;

      const failingGlobalPull = api(`/api/conversations/${groupConv.id}/model`, "PUT", { botId: "bot_r8_a", model: "gpt-6-astra", scope: "global" });
      await new Promise((r) => setTimeout(r, 60));
      expect(modelSetAttempted).toBe(false);
      expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");

      releasePullTake();
      await pullPersistedPromise;
      expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6-astra");
      expect(seenModelsAtTurn).toEqual(["gpt-6.1-sol", "gpt-6.1-sol"]);

      releasePullModelSetAck();
      const failingPullRes = await failingGlobalPull;
      expect(failingPullRes.status).toBe(500);
      expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");
      expect(seenModelsAtTurn).toEqual(["gpt-6.1-sol", "gpt-6.1-sol"]);
    } finally {
      releasePullTake();
      releasePullModelSetAck();
    }
  });

  it("cancels timed-out global effort.set and disconnected model.set before mutating config.json (#343 R10)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "hub-conv-r10-343-"));
    const botDir = path.join(root, "bot-r10");
    await mkdir(botDir, { recursive: true });
    const configPath = path.join(botDir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }), "utf8");

    const hub = await HubServer.start({ stateDir: root });
    const prevDiscovery = process.env.TAROBOT_MODEL_DISCOVERY;
    process.env.TAROBOT_MODEL_DISCOVERY = "0";
    const secret = randomBytes(16).toString("hex");
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["bot_r10", "Bot R10", hashSecret(secret)],
    );

    let enteredGate!: () => void;
    let gateEntered = new Promise<void>((r) => { enteredGate = r; });
    let releaseGate!: () => void;
    let turnGate = new Promise<void>((r) => { releaseGate = r; });
    let holdNextTurn = false;
    const gw = await attachGateway({
      stateDir: botDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId: "bot_r10",
      engine: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async () => {
          if (holdNextTurn) {
            holdNextTurn = false;
            enteredGate();
            await turnGate;
          }
          return { text: "r10-ok" };
        },
      },
    });
    const owner = await pairWs(hub, "owner_r10");
    cleanups.push(async () => {
      releaseGate();
      if (prevDiscovery === undefined) delete process.env.TAROBOT_MODEL_DISCOVERY;
      else process.env.TAROBOT_MODEL_DISCOVERY = prevDiscovery;
      owner.close();
      await gw.disconnect().catch(() => undefined);
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const convA = await hub.store.createConversation("owner", ["bot_r10"], "Conv A R10", "r10-a");
    const convB = await hub.store.createConversation("owner", ["bot_r10"], "Conv B R10", "r10-b");
    const api = async (route: string, method: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method,
        headers: { Authorization: `Bearer ${owner.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    await vi.waitFor(async () => {
      expect((hub as any).bots.get("bot_r10")?.ready).toBe(true);
    }, { timeout: 5_000 });

    // Set convB effort override to low
    expect((await api(`/api/conversations/${convB.id}/effort`, "PUT", { botId: "bot_r10", effort: "low", scope: "conversation" })).status).toBe(200);

    // Shorten effort.set RPC timeout to 500ms while turn startup is blocked
    const origCallBot = (hub as any).callBot.bind(hub);
    (hub as any).callBot = (id: string, method: string, params: unknown, timeoutMs?: number) =>
      origCallBot(id, method, params, method === "effort.set" ? 500 : timeoutMs);

    holdNextTurn = true;
    await hub.store.sendMessage("owner", { conversationId: convA.id, clientMsgId: "r10_eff_msg", text: "stall for effort timeout", attachments: [] });
    await (hub as any).dispatchPending("bot_r10");
    await gateEntered;

    const effRes = await api(`/api/conversations/${convA.id}/effort`, "PUT", { botId: "bot_r10", effort: "high", scope: "global" });
    expect(effRes.status).toBe(504);
    expect(JSON.parse(await readFile(configPath, "utf8")).effort).toBe("medium");

    // Release stalled turn: config.json MUST STILL be medium (never mutated to high!) and convB keeps low!
    releaseGate();
    await new Promise((r) => setTimeout(r, 120));
    expect(JSON.parse(await readFile(configPath, "utf8")).effort).toBe("medium");
    expect((await hub.store.conversation("owner", convB.id)).effortOverrides).toEqual({ bot_r10: "low" });
    (hub as any).callBot = origCallBot;
  });
});
