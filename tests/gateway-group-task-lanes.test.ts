import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../src/client-protocol/index.js";
import type { CodexAdapter } from "../src/codex/adapter.js";
import { buildCoreConversationKey, buildCoreGroupTaskKey } from "../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { attachGateway } from "../src/gateway/service.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { Bridge } from "../src/runtime/bridge.js";
import { SessionManager } from "../src/runtime/session-manager.js";
import { SessionStore } from "../src/state/session-store.js";

const botId = "worker", source = { hostId: "peer", hostName: "Peer", botId: "lead", botName: "Lead", requestId: "mail_one", hops: 1 };
const taskId = (char: string) => `gho_${char.repeat(32)}`;
let root: string, workspace: string, hub: HubServer, gateway: GatewayChannel, sessions: SessionStore, room: Conversation, direct: Conversation;
let engine: ReturnType<typeof vi.fn<CodexAdapter["sendUserMessage"]>>;
const held = new Map<string, Promise<void>>(), releases: Array<() => void> = [];
const callFor = (text: string) => engine.mock.calls.find(([, input]) => input.text === text);

function hold(text: string): void {
  held.set(text, new Promise(resolve => { releases.push(resolve); }));
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "group-task-lanes-"));
  const stateDir = path.join(root, "bot");
  workspace = path.join(root, "workspace");
  await Promise.all([mkdir(stateDir), mkdir(workspace)]);
  const secret = randomBytes(32).toString("base64url");
  hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, "Worker", hashSecret(secret)]);
  room = await hub.store.createConversation("owner", [botId], "Room", "room", { type: "group" });
  direct = await hub.store.createConversation("owner", [botId], "Member", "member", { workspacePath: workspace });
  await hub.store.updateConversationModel("owner", direct.id, botId, "mock-member-model");
  sessions = new SessionStore(path.join(stateDir, "session.json"));
  engine = vi.fn<CodexAdapter["sendUserMessage"]>(async (sessionId, input) => {
    await held.get(input.text);
    input.abortSignal?.throwIfAborted();
    return { text: `Finished ${input.text}`, sessionId };
  });
  const adapter: CodexAdapter = { createSession: vi.fn(), sendUserMessage: engine };
  const bridge = new Bridge({ load: async () => ({ multiChat: true, policy: "allowlist", allowlist: [], pairedUsers: [], pendingPairs: [] }), issuePairingCode: async () => { throw new Error("unused"); } }, new SessionManager(sessions, adapter), adapter);
  gateway = await attachGateway({ stateDir, botId, secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge });
  await expect.poll(async () => (await hub.store.bots("owner"))[0]?.online).toBe(1);
});

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  held.clear();
  await gateway?.disconnect();
  await hub?.close();
  await rm(root, { recursive: true, force: true });
});

// Supply the instance frame directly so the test targets Gateway behavior.
// The input, reply, stop RPC and receipt still use the real Hub and its store.
async function deliver(conversation: Conversation, text: string, id: string, options: { peer?: boolean; clientMsgId?: string; bindingId?: string } = {}): Promise<string> {
  const handoffSource = options.peer ? source : { ...source, requestId: `gho_${randomBytes(16).toString("hex")}` };
  const message = await hub.store.db.transaction(async () => {
    const input = options.peer
      ? await hub.store.sendMessageInTransaction("owner", { conversationId: conversation.id, clientMsgId: options.clientMsgId ?? `gmail_${source.requestId}`, text, attachments: [], mentions: [botId], botSource: source })
      : await hub.store.insertGroupHandoffLineInTransaction({ conversationId: conversation.id, clientMsgId: handoffSource.requestId, text, deliverTo: botId, mentions: [botId], recipientKeys: [], roomPost: false });
    await hub.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id=?", [input.message.id, botId]);
    return input.message;
  });
  const transport = gateway.transport as unknown as { receive(frame: unknown): Promise<void> };
  const delivered: Message = { ...message, botSource: handoffSource };
  await transport.receive({ v: 1, type: "instance.message", message: delivered, conversation, groupSession: {
    sessionId: options.bindingId ?? direct.id, groupTitle: room.title, sessionTitle: direct.title, taskId: id, ...(options.peer ? { peerTask: true } : {}),
  } });
  return message.id;
}

const stop = (conversationId: string, messageId?: string) => (hub as unknown as { callBot(botId: string, method: string, params: object): Promise<unknown> }).callBot(botId, "stop", { conversationId, ...(messageId ? { messageId } : {}) });
const outcome = async (messageId: string) => {
  const row = await hub.store.db.get<{ outcome_json: string | null }>("SELECT outcome_json FROM deliveries WHERE message_id=? AND bot_id=?", [messageId, botId]);
  return row?.outcome_json && JSON.parse(row.outcome_json);
};

it("uses room-specific model and effort for task work and revisions while keeping the member workspace", async () => {
  const topic = { ...room, modelOverrides: { [botId]: "room-model" }, effortOverrides: { [botId]: "high" as const } };
  for (const text of ["work from the room", "review in the room"]) {
    const input = await deliver(topic, text, taskId("c"));
    await expect.poll(() => outcome(input)).toMatchObject({ outcome: "completed" });
    expect(callFor(text)?.[1]).toMatchObject({ engineOverride: { model: "room-model", effort: "high" }, workspaceOverride: workspace });
  }
});

it("runs distinct formal tasks concurrently, resumes revisions in the same native session and publishes to the room", async () => {
  await hub.store.sendMessage("owner", { conversationId: direct.id, text: "owner-chat", clientMsgId: "owner-chat", attachments: [] });
  await expect.poll(() => callFor("owner-chat"), { timeout: 8000 }).toBeDefined();
  hold("first");
  const first = await deliver(room, "first", taskId("a"));
  const second = await deliver(room, "second", taskId("b"));
  await expect.poll(() => callFor("first"), { timeout: 8000 }).toBeDefined();
  await expect.poll(() => outcome(second), { timeout: 8000 }).toMatchObject({ outcome: "completed" });
  const [firstNative, firstTurn] = callFor("first")!;
  expect(firstNative).not.toBe(callFor("second")![0]);
  expect(firstNative).not.toBe(callFor("owner-chat")![0]);
  expect(firstTurn).toMatchObject({ engineOverride: { model: "mock-member-model" }, workspaceOverride: workspace });
  expect(firstTurn.authoredText).toBeUndefined();
  expect(firstTurn.appPlatformTools).toBeDefined();
  expect(await sessions.findByConversationKey(buildCoreConversationKey(room.id))).toBeNull();
  const revised = await deliver(room, "revision", taskId("a"));
  expect(callFor("revision")).toBeUndefined();
  releases[0]!();
  await expect.poll(() => outcome(revised), { timeout: 8000 }).toMatchObject({ outcome: "completed" });
  expect(callFor("revision")![0]).toBe(firstNative);
  expect((await sessions.findByConversationKey(buildCoreGroupTaskKey(room.id, direct.id, taskId("a"))))?.codexSessionId).toBe(firstNative);
  for (const id of [first, second, revised]) {
    const published = await hub.store.db.get<{ conversation_id: string }>("SELECT conversation_id FROM messages WHERE author_type='bot' AND reply_to=?", [id]);
    expect(published?.conversation_id).toBe(room.id);
  }
}, 15_000);

it("bounds active tasks per Bot and cancels queued revisions and tasks without crossing a room boundary", async () => {
  const otherRoom = await hub.store.createConversation("owner", [botId], "Other room", "other", { type: "group" });
  hold("running-a"); hold("running-b");
  const first = await deliver(room, "running-a", taskId("a"));
  await deliver(room, "running-b", taskId("b"));
  await expect.poll(() => engine.mock.calls.length, { timeout: 8000 }).toBe(2);
  const waiting = await deliver(room, "waiting-c", taskId("c"));
  const revision = await deliver(room, "waiting-revision", taskId("a"));
  const other = await deliver(otherRoom, "other-room", taskId("d"));
  expect(await stop(otherRoom.id, first)).toEqual({ stopped: false });
  expect(await stop(room.id, revision)).toEqual({ stopped: true });
  await expect.poll(() => outcome(revision), { timeout: 8000 }).toMatchObject({ outcome: "cancelled" });
  expect(callFor("running-a")![1].abortSignal?.aborted).toBe(false);
  expect(callFor("other-room")).toBeUndefined();
  expect(await stop(room.id)).toEqual({ stopped: true });
  expect(callFor("running-a")![1].abortSignal?.aborted).toBe(true);
  expect(callFor("running-b")![1].abortSignal?.aborted).toBe(true);
  await expect.poll(() => outcome(waiting), { timeout: 8000 }).toMatchObject({ outcome: "cancelled" });
  for (const release of releases) release();
  await expect.poll(() => outcome(other), { timeout: 8000 }).toMatchObject({ outcome: "completed" });
  expect(engine.mock.calls.map(([, input]) => input.text).sort()).toEqual(["other-room", "running-a", "running-b"]);
}, 15_000);

it("requires the exact signed-mail direct input envelope and preserves delegated authority on peer tasks", async () => {
  const invalid = await deliver(direct, "malformed-mail", taskId("a"), { peer: true, clientMsgId: "gmail_different" });
  await expect.poll(async () => (await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=?", [invalid]))?.status, { timeout: 8000 }).toBe("failed");
  expect(callFor("malformed-mail")).toBeUndefined();
  const valid = await deliver(direct, "valid-peer-task", taskId("b"), { peer: true });
  await expect.poll(() => outcome(valid), { timeout: 8000 }).toMatchObject({ outcome: "completed" });
  const [native, turn] = callFor("valid-peer-task")!;
  expect(turn.authoredText).toBeUndefined();
  expect(turn.turnInstructions).toContain("delegated Bot task");
  expect((await sessions.findByConversationKey(buildCoreGroupTaskKey(direct.id, direct.id, taskId("b"))))?.codexSessionId).toBe(native);
  expect(await sessions.findByConversationKey(buildCoreConversationKey(direct.id))).toBeNull();
}, 15_000);

it("fails a local task whose member binding disappeared instead of executing in the room or Bot default", async () => {
  const id = await deliver(room, "missing-binding", taskId("a"), { bindingId: "gw_missing" });
  await expect.poll(async () => (await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=?", [id]))?.status, { timeout: 8000 }).toBe("failed");
  expect(engine).not.toHaveBeenCalled();
}, 15_000);

it("cancels a formal frame already received while Gateway boot is still holding delivery", async () => {
  const transport = gateway.transport as unknown as { boot?: Promise<void>; pendingGroupTaskHandoffs: Set<unknown> };
  const originalBoot = transport.boot;
  let releaseBoot!: () => void;
  transport.boot = new Promise(resolve => { releaseBoot = resolve; });
  const pending = deliver(room, "boot-held", taskId("a"));
  try {
    await expect.poll(() => transport.pendingGroupTaskHandoffs.size, { timeout: 8000 }).toBe(1);
    expect(await stop(room.id)).toEqual({ stopped: true });
    expect(engine).not.toHaveBeenCalled();
  } finally {
    transport.boot = originalBoot;
    releaseBoot();
    await pending;
  }
  const id = await pending;
  await expect.poll(() => outcome(id), { timeout: 8000 }).toMatchObject({ outcome: "cancelled" });
  expect(engine).not.toHaveBeenCalled();
}, 15_000);
