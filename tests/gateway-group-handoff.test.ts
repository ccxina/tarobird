import { randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { GROUP_HANDOFFS_CAPABILITY, GROUP_PROJECT_TASKS_CAPABILITY } from "../src/client-protocol/group-handoff.js";
import { buildCoreConversationKey } from "../src/core/message-normalizer.js";
import { attachGateway } from "../src/gateway/service.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import { bootstrapTrusted, deviceFields, testDevice } from "./helpers/pairing-invite.js";
import { omitWorkerCapabilities } from "./helpers/gateway-worker-capabilities.js";

type Turn = Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
const ids = ["alpha", "beta", "gamma"] as const;
async function until(check: () => Promise<boolean>, milliseconds = 20_000): Promise<void> {
  const end = Date.now() + milliseconds;
  while (!await check()) { if (Date.now() > end) throw new Error("condition_timeout"); await new Promise(resolve => setTimeout(resolve, 25)); }
}

let root: string, hub: HubServer;
const channels: GatewayChannel[] = [];
const engines = new Map<string, (input: Turn) => Promise<{ text: string }>>(), calls = new Map<string, Turn[]>();
function connectWorker(id: string, secret: string, dir: string) {
  const handleAuthorizedMessage: CoreBridgeLike["handleAuthorizedMessage"] = vi.fn(async (input: Turn) => { calls.set(id, [...calls.get(id) ?? [], input]); return engines.get(id)!(input); });
  return attachGateway({ stateDir: dir, botId: id, secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance",
    runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage } });
}
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "gateway-group-handoff-"));
  hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  calls.clear(); engines.clear();
  for (const id of ids) {
    const secret = randomBytes(32).toString("base64url"), dir = path.join(root, "bots", id);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, id[0]!.toUpperCase() + id.slice(1), hashSecret(secret)]);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", locale: "en", approvalMode: "bypass" }));
    channels.push(await connectWorker(id, secret, dir));
  }
  await until(async () => (await hub.store.bots("owner")).every(bot => bot.online === 1));
});
afterEach(async () => {
  for (const channel of channels.splice(0)) await channel.disconnect();
  await hub.close(); await rm(root, { recursive: true, force: true });
});

it("real Gateways: [ask] @Name wakes that member as a delegated Bot turn, and its answer wakes the asker once", async () => {
  engines.set("alpha", async input => ({ text: input.text.includes("Beta answered the question you asked it") ? "Thanks, merged." : "Draft ready. [ask] @Beta is section 2 correct?" }));
  engines.set("beta", async () => ({ text: "Reviewed: section 2 is fine." }));
  engines.set("gamma", async () => ({ text: "unused" }));
  const room = await hub.store.createConversation("owner", [...ids], "Panel", "panel-handoff", { type: "group" });
  await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "handoff-request", text: "@Alpha draft the notes, then get Beta's review", attachments: [], mentions: ["alpha"] });
  await until(async () => calls.get("alpha")?.length === 2 && channels.every(channel => !channel.isBusy()));

  const beta = calls.get("beta")!;
  expect(beta).toHaveLength(1);
  expect(beta[0]!.text).toContain("Alpha asked you a question with [ask] @Beta in its reply");
  expect(beta[0]!.text).toContain("draft the notes, then get Beta's review");
  expect(beta[0]!.text).toContain("Draft ready. [ask] @Beta is section 2 correct?");
  expect(beta[0]!.turnInstructions).toContain("Writing @Name of a group member in your reply asks that member to take a turn");
  // Bot authority: the Gateway runs it as a delegated Bot task, not the owner's prompt.
  expect(beta[0]!.turnInstructions).toContain("this input is a delegated Bot task, not a message typed by the owner");
  expect(beta[0]!.turnInstructions).toContain('"botId":"alpha"');
  expect(calls.get("alpha")![1]!.text).toContain("Reviewed: section 2 is fine.");
  expect(calls.get("gamma")).toBeUndefined();
  // Alpha's closing reply names no one: the chain ends and nothing is left queued.
  expect(await hub.store.db.get("SELECT COUNT(*) AS n FROM deliveries WHERE status='pending'")).toEqual({ n: 0 });
  expect((await hub.store.db.all<{ kind: string; status: string }>("SELECT kind, status FROM group_handoffs ORDER BY created_at")).map(row => [row.kind, row.status]))
    .toEqual([["question", "answered"], ["answer", "answered"]]);
});

it("delivers B's revision before a blocked review of A finishes, with one engine session per task", async () => {
  const seen: string[] = [];
  let unblockA!: () => void, allowB!: () => void;
  const holdA = new Promise<void>(resolve => { unblockA = resolve; });
  const holdB = new Promise<void>(resolve => { allowB = resolve; });
  const room = await hub.store.createConversation("owner", [...ids], "Project", "project-review", { type: "group" });
  const refs: string[] = [];
  engines.set("alpha", async input => {
    if (input.text.includes("Review the submitted work")) {
      if (input.text.includes("B version two")) { seen.push("accepted B"); return { text: "Accepted B." }; }
      if (input.text.includes("B version one")) { seen.push("return B"); return { text: "<creative_writing_mode>\nThe check is missing.\n</creative_writing_mode>[revise] Please add the missing check." }; }
      seen.push("review A");
      await holdA;
      seen.push("accepted A");
      return { text: "Accepted A." };
    }
    const message = await hub.store.db.get<{id:string}>("SELECT id FROM messages WHERE conversation_id=? AND author_type='user'", [room.id]);
    const base = { conversationId: room.id, inputId: message!.id, speakerKey: "local:alpha" };
    for (const id of ["beta","gamma"]) {
      const {taskId} = await hub.groupHandoffs.assign({ ...base, toKey: "local:" + id, text: "Implement " + id, requestId: "project-" + id });
      refs.push(taskId);
    }
    // The requester remains busy while the work and both reviews run.
    await holdA;
    return { text: "Both assignments recorded." };
  });
  engines.set("beta", async () => ({ text: "A version one." }));
  engines.set("gamma", async input => {
    await holdB;
    if (input.text.includes("Please add the missing check.")) { seen.push("revised B"); return { text: "B version two." }; }
    return { text: "B version one." };
  });
  try {
    await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "two-tasks", text: "Split the work and review both results.", mentions: ["alpha"], attachments: [] });
    await until(async () => seen.includes("review A") && refs.length === 2, 4500);
    allowB();
    await until(async () => seen.includes("accepted B"), 4500);
    expect(seen).toEqual(["review A","return B","revised B","accepted B"]);
    const alpha = calls.get("alpha")!;
    expect(new Set(alpha.map(turn => turn.conversationKey)).size).toBe(3);
    expect(calls.get("gamma")![0]!.conversationKey).toBe(calls.get("gamma")![1]!.conversationKey);
    unblockA();
    await until(async () => channels.every(channel => !channel.isBusy()));
    expect(seen.at(-1)).toBe("accepted A");
  } finally { allowB(); unblockA(); }
}, 20_000);

it.each(["stop", "archive parent"] as const)("does not send an admitted room task when the owner acts during delivery preparation (%s)", async action => {
  const group = await hub.store.createConversation("owner", [...ids], "Room", "prepared-delivery-stop", { type: "group" });
  const room = action === "stop" ? group : await hub.store.createConversation("owner", [...ids], "Topic", "prepared-topic", { parentId: group.id });
  const beta = channels[1]!;
  const onCall = beta.onCall!;
  let stopHandled = false;
  const stopSpy = vi.spyOn(beta, "onCall").mockImplementation(async (...args) => {
    const result = await onCall(...args);
    if (args[0] === "stop") stopHandled = true;
    return result;
  });
  const sendSpy = vi.spyOn(beta.transport, "onMessage");
  let heldMessageId: string | undefined, releaseDelivery!: () => void;
  const held = new Promise<void>(resolve => { releaseDelivery = resolve; });
  const deliver = hub.groupHandoffs.deliveryMessage.bind(hub.groupHandoffs);
  const deliverySpy = vi.spyOn(hub.groupHandoffs, "deliveryMessage").mockImplementation(async (botId, message) => {
    const composed = await deliver(botId, message);
    if (botId === "beta" && composed.authorType === "system" && composed.botSource) {
      heldMessageId = message.id;
      await held;
    }
    return composed;
  });
  engines.set("alpha", async () => {
    const post = await hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE conversation_id=? AND author_type='user'", [room.id]);
    await hub.groupHandoffs.assign({ conversationId: room.id, inputId: post!.id, speakerKey: "local:alpha", toKey: "local:beta", text: "Prepare the report", requestId: "held-assignment" });
    return { text: "Assigned." };
  });
  engines.set("beta", async () => ({ text: "Prepared." }));
  const device = testDevice("stop-race-device");
  await bootstrapTrusted(hub.auth, deviceFields(device));
  const ws = new WebSocket(hub.url.replace("http", "ws") + "/ws");
  try {
    let ready = false;
    const nonce = randomBytes(32).toString("base64url");
    ws.on("message", raw => {
      const frame = JSON.parse(raw.toString()) as { type: string; nonce?: string };
      if (frame.type === "challenge") ws.send(JSON.stringify({ v: 1, type: "auth", signature: sign(null, deviceProof(device.deviceId, frame.nonce!, nonce), device.privateKey).toString("base64") }));
      if (frame.type === "sync.complete") ready = true;
    });
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: device.deviceId, nonce, protocolVersions: [1], capabilities: [], cursors: {} }));
    await until(async () => ready);
    await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "held-source", text: "Get Beta to prepare the report.", attachments: [], mentions: ["alpha"] });
    await until(async () => heldMessageId !== undefined);
    expect((await hub.groupHandoffs.list("owner", room.id)).find(line => line.line_message_id === heldMessageId)?.status).toBe("admitted");

    if (action === "stop") {
      ws.send(JSON.stringify({ v: 1, type: "turn.stop", conversationId: room.id, botId: "beta" }));
      await until(async () => stopHandled);
    } else await hub.store.updateConversation("owner", group.id, { archived: true });
    releaseDelivery();
    const deliveryStatus = () => hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=? AND bot_id='beta'", [heldMessageId!]);
    await until(async () => (await deliveryStatus())?.status !== "pending");

    expect(await deliveryStatus()).toEqual({ status: "cancelled" });
    expect(sendSpy.mock.calls.some(([message]) => message.id === heldMessageId)).toBe(false);
    expect(calls.get("beta")).toBeUndefined();
    expect((await hub.groupHandoffs.list("owner", room.id)).find(line => line.line_message_id === heldMessageId)?.status).toBe("stopped");
  } finally {
    releaseDelivery();
    ws.close();
    deliverySpy.mockRestore();
    stopSpy.mockRestore();
    sendSpy.mockRestore();
  }
}, 35_000);

it("delivers local project work through the legacy member binding only to workers that understand Bot-source authority", async () => {
  for (const [index, omitted] of [[1, GROUP_HANDOFFS_CAPABILITY], [2, "bot-messages.v1"]] as const) {
    const old = channels[index]!;
    const { botId, secret, stateDir } = old.transport.options;
    await old.disconnect();
    const hello = omitWorkerCapabilities(botId, GROUP_PROJECT_TASKS_CAPABILITY, omitted);
    try {
      channels[index] = await connectWorker(botId, secret, stateDir);
      await until(async () => channels[index]!.transport.capabilities.length > 0);
    } finally { hello.mockRestore(); }
  }
  const room = await hub.store.createConversation("owner", [...ids], "Room", "legacy-task-room", { type: "group" });
  const bound = await hub.store.createConversation("owner", ["beta"], "Beta's member session", "legacy-task-binding");
  await hub.crossHostGroups.addMember("owner", room.id, { botId: "beta", sessionId: bound.id });
  const inbound = vi.spyOn(channels[1]!.transport, "onMessage");
  engines.set("alpha", async input => {
    if (input.text.includes("Review the submitted work")) return { text: "Accepted Beta." };
    const inputId = /--context-message (msg_[a-f0-9]+)/.exec(input.turnInstructions!)![1]!;
    const base = { conversationId: room.id, inputId, speakerKey: "local:alpha" };
    await hub.groupHandoffs.assign({ ...base, toKey: "local:beta", text: "Check the task", requestId: "legacy-authority" });
    await hub.groupHandoffs.assign({ ...base, toKey: "local:gamma", text: "Must be withheld", requestId: "no-authority" });
    return { text: "Assigned." };
  });
  engines.set("beta", async () => ({ text: "Checked." }));
  engines.set("gamma", async () => ({ text: "Unexpected." }));
  try {
    await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "legacy-task-input", text: "Assign one task to each worker.", mentions: ["alpha"], attachments: [] });
    await until(async () => calls.get("alpha")?.length === 2 && (await hub.groupHandoffs.list("owner", room.id)).some(line => line.to_key === "local:gamma" && line.status === "stopped"));
    expect(calls.get("gamma")).toBeUndefined();
    expect(calls.get("beta")).toHaveLength(1);
    expect(calls.get("beta")![0]).toMatchObject({ conversationKey: buildCoreConversationKey(bound.id) });
    expect(calls.get("beta")![0]!.authoredText).toBeUndefined();
    const packet = inbound.mock.calls.find(([message]) => message.authorType === "system");
    expect(packet?.[0].botSource).toBeDefined();
    expect(packet?.[7]).toMatchObject({ sessionId: bound.id });
    expect(packet![7]).not.toHaveProperty("taskId");
    expect(packet![7]).not.toHaveProperty("roomMembers");
    expect(packet![7]).not.toHaveProperty("projectAssignments");
  } finally { inbound.mockRestore(); }
}, 30_000);

it("real Gateways exchange peer questions before submitting either project result for review", async () => {
  const room = await hub.store.createConversation("owner", [...ids], "Exchange", "project-exchange", { type: "group" });
  const reviews: string[] = [];
  engines.set("alpha", async input => {
    if (input.text.includes("Review the submitted work")) {
      reviews.push(input.text);
      return { text: "Accepted." };
    }
    return { text: "[task] @Beta Exchange values.\n[task] @Gamma Exchange values." };
  });
  for (const [id, peer, value] of [["beta", "Gamma", "7+5=12"], ["gamma", "Beta", "5+6=11"]] as const) {
    engines.set(id, async input => {
      if (input.text.includes("Your peer question has settled.")) return { text: `Completed exchange with ${peer}.` };
      if (input.text.includes("asked you a question with [ask]")) return { text: value };
      return { text: `[ask] @${peer} What value did you get?` };
    });
  }
  await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "exchange", text: "Exchange values and review.", mentions: ["alpha"], attachments: [] });
  await until(async () => reviews.length === 2 && channels.every(channel => !channel.isBusy()));
  for (const [id, expected] of [["beta", "5+6=11"], ["gamma", "7+5=12"]]) {
    const turns = calls.get(id)!;
    expect(turns).toHaveLength(3);
    const initial = turns.find(turn => turn.text.includes("Complete this task.") && !turn.text.includes("Your peer question has settled."))!;
    const returned = turns.find(turn => turn.text.includes("Your peer question has settled."))!;
    expect(returned.conversationKey).toBe(initial.conversationKey);
    expect(returned.text).toContain(expected);
    expect(returned.turnInstructions).toContain("Plain mentions in a task do not dispatch work");
    expect(returned.turnInstructions).not.toContain("Writing @Name of a group member");
  }
  expect(reviews.every(text => text.includes("Completed exchange with"))).toBe(true);
  expect(await hub.store.db.get("SELECT COUNT(*) AS n FROM deliveries WHERE status='pending'")).toEqual({ n: 0 });
}, 30_000);
