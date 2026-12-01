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
import { bootstrapTrusted } from "./helpers/pairing-invite.js";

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
    await vi.waitFor(() => {
      expect(observedTurns.find((t) => t.text === "mid-turn-1")).toMatchObject({ effectiveModel: "gpt-5.4", effectiveEffort: "low" });
      expect(observedTurns.find((t) => t.text === "mid-turn-2")).toMatchObject({ effectiveModel: "gpt-5.4", effectiveEffort: "xhigh" });
    });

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
    const claudeConfig = { engine: "claude", model: "haiku", locale: "zh" };
    await writeFile(path.join(codexDir, "config.json"), JSON.stringify(codexConfig));
    await writeFile(path.join(claudeDir, "config.json"), JSON.stringify(claudeConfig));

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const codexSecret = randomBytes(32).toString("base64url");
    const claudeSecret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-5.4','medium')", ["codex_bot", "Codex", hashSecret(codexSecret)]);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'claude','haiku','')", ["claude_haiku", "Claude Haiku", hashSecret(claudeSecret)]);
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
      model: "haiku",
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
  });
});
