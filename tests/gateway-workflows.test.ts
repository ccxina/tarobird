import type { CodexAdapter, EngineStreamEvent } from "../src/codex/adapter.js";
import { backgroundTaskNotice } from "../src/client-protocol/background-task.js";
import { forwardedBlocks, messageAttachmentIds } from "../src/client-protocol/forwarding.js";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClaudeStreamAdapter } from "../src/codex/claude-stream-adapter.js";
import { blocksText, type CardElement, type Message } from "../src/client-protocol/index.js";
import { notificationPreferencesSchema } from "../src/client-protocol/push.js";
import { attachGateway } from "../src/gateway/service.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { channelProfile, withChannelProfile } from "../src/gateway/platform-profile.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { requestCoreApproval } from "../src/core/card-actions.js";
import { CronStore } from "../src/state/cron-store.js";
import { buildCoreCronExecutor, sendCoreCronFailureNotification } from "../src/core/cron.js";
import type { CoreChannelLike, CoreBridgeLike } from "../src/core/types.js";
import { BoardStore } from "../src/state/board-store.js";
import { MiniBusStore } from "../src/state/mini-bus-store.js";
import { buildCoreConversationKey, stableCoreNumericId } from "../src/core/message-normalizer.js";
import { Bridge, type AccessStoreLike } from "../src/runtime/bridge.js";
import { SessionManager } from "../src/runtime/session-manager.js";
import { SessionStore } from "../src/state/session-store.js";
import { anyRun, nativeRun, RUN_CAPABILITY } from "../src/client-protocol/run.js";
import { RunJournal } from "../src/hub/run-journal.js";
import { FileWorkflowStore } from "../src/state/file-workflow-store.js";
import * as delivery from "../src/core/delivery.js";
import { TeamworkOrchestrator } from "../client/src/teamwork/orchestrator.js";
import type { TeamworkOrchestratorCallbacks } from "../client/src/teamwork/orchestrator.js";
import { workflowConfig } from "../client/src/teamwork/storage.js";
import { bootstrapTrusted, deviceFields, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { TEAMWORK_BACKGROUND_CAPABILITY } from "../src/client-protocol/teamwork-turn.js";

it.each([false, true])("updates a late Claude answer receipt in place without another prompt or terminal revival (delayed send receipt: %s)", async (delayReceipt) => {
  let origin!: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async input => { origin = input; return { text: "Background work started" }; });
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  let releaseReceipt!: () => void;
  const receiptGate = new Promise<void>(resolve => { releaseReceipt = resolve; });
  if (delayReceipt) {
    const sendCard = gateway.send.bind(gateway);
    vi.spyOn(gateway, "send").mockImplementation(async (...args) => {
      const sent = await sendCard(...args);
      if (JSON.stringify(args[1]).includes("askq_submit")) await receiptGate;
      return sent;
    });
  }
  const c = await hub.store.createConversation("owner", ["alpha"], "Background question", "background_question");
  await send(c.id, "Start the report", "start_report");
  await until(async () => !runtime.chatQueue.isBusy(`lark:${c.id}`));
  // Persistent CLI callbacks run after the original turn and outside its ALS.
  const answer = withChannelProfile("feishu", () => origin.onApprovalRequest!({ engine: "claude", toolName: "AskUserQuestion",
    supportsAnswerProgress: true, toolInput: { questions: [{ question: "Which version?", header: "Version", options: [{ label: "Latest" }] }] } }));
  let card!: Message;
  await until(async () => { card = (await hub.store.snapshot("owner", c.id)).messages.find(m => buttons(m).some(b => b.name === "askq_submit"))!; return !!card; });
  expect(JSON.stringify(card.blocks)).toContain("tarocub_questions");
  const submit = buttons(card).find(b => b.name === "askq_submit")!;
  const submissions = Promise.all([tap(card, submit, "submit_answer", { q0: "0" }), tap(card, submit, "submit_answer", { q0: "0" })]);
  if (delayReceipt) await new Promise(resolve => setTimeout(resolve, 50));
  releaseReceipt();
  await submissions;
  const decision = await answer;
  expect(decision.behavior).toBe("allow"); if (decision.behavior !== "allow") throw new Error("not accepted");
  expect(decision.onAnswerProgress).toBeTypeOf("function");
  const read = async () => (await hub.store.snapshot("owner", c.id)).messages.find(m => m.id === card.id)!;
  await until(async () => blocksText((await read()).blocks).includes("no need to submit again"));
  decision.onAnswerProgress!({ phase: "sent" });
  decision.onAnswerProgress!({ phase: "working", toolName: "Bash" });
  await until(async () => blocksText((await read()).blocks).includes("running a command"));
  expect(blocksText((await read()).blocks)).toContain("Latest");
  expect(buttons(await read())).toHaveLength(0);
  const version = (await read()).version;
  for (let i = 0; i < 20; i++) decision.onAnswerProgress!({ phase: "working", toolName: "Bash" });
  expect((await read()).version).toBe(version);
  decision.onAnswerProgress!({ phase: "interrupted" });
  decision.onAnswerProgress!({ phase: "working", toolName: "Read" });
  decision.onAnswerProgress!({ phase: "finished" });
  await until(async () => blocksText((await read()).blocks).includes("follow-up was interrupted"));
  expect(blocksText((await read()).blocks)).not.toContain("generated the follow-up");
  expect(engine).toHaveBeenCalledTimes(1);
  expect((await hub.store.snapshot("owner", c.id)).messages.filter(m => blocksText(m.blocks).includes("Version"))).toHaveLength(1);
});

it("keeps an immediately approved command in its original card while the send receipt is pending", async () => {
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: async () => ({ text: "unused" }) } });
  const conversation = await hub.store.createConversation("owner", ["alpha"], "Approval receipt", "approval_receipt");
  let releaseReceipt!: () => void;
  const gate = new Promise<void>(resolve => { releaseReceipt = resolve; });
  const sendCard = gateway.send.bind(gateway);
  vi.spyOn(gateway, "send").mockImplementation(async (...args) => {
    const sent = await sendCard(...args);
    if (JSON.stringify(args[1]).includes('"cctb_lark":"approval"')) await gate;
    return sent;
  });
  const decision = requestCoreApproval({ channel: gateway, runtime, chatId: conversation.id, locale: "en",
    request: { engine: "claude", toolName: "Bash", toolInput: { command: "echo approval-fixture" } } });
  let card!: Message;
  await until(async () => { card = (await hub.store.snapshot("owner", conversation.id)).messages.find(message => buttons(message).length > 0)!; return !!card; });
  const allow = buttons(card).find(button => button.value?.decision === "allow_once")!;
  const submitted = tap(card, allow, "approval_receipt_submit");
  await new Promise(resolve => setTimeout(resolve, 50));
  releaseReceipt();
  await submitted;
  expect((await decision).behavior).toBe("allow");
  await until(async () => buttons((await hub.store.snapshot("owner", conversation.id)).messages.find(message => message.id === card.id)!).length === 0);
  expect((await hub.store.snapshot("owner", conversation.id)).messages).toHaveLength(1);
});

let root: string; let stateDir: string; let hub: HubServer; let gateway: GatewayChannel | undefined; let secret: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "gateway-workflows-")); stateDir = path.join(root, "instance"); await mkdir(stateDir);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "en" }));
  hub = await HubServer.start({ stateDir: path.join(root, "hub") }); secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','Alpha',?)", [hashSecret(secret)]);
});
afterEach(async () => {
  await gateway?.disconnect();
  gateway = undefined;
  await hub.close();
  // A detached report can finish writing its fixture journal while shutdown drains.
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});
const until = async (check: () => Promise<boolean>) => { const end = Date.now() + 10_000; while (!await check()) { if (Date.now() > end) throw new Error("workflow_timeout"); await new Promise((resolve) => setTimeout(resolve, 20)); } };
const options = () => ({ stateDir, botId: "alpha", secret, engine: "codex" as const, url: hub.instanceUrl.replace("http", "ws") + "/instance" });
async function send(conversationId: string, text: string, clientMsgId: string) { await hub.store.sendMessage("owner", { conversationId, clientMsgId, text, attachments: [], mentions: ["alpha"] }); await until(async () => (await hub.store.pendingForBot("alpha")).length === 0); }
function buttons(message: Message): CardElement[] { const walk = (elements: CardElement[]): CardElement[] => elements.flatMap((item) => [item, ...walk(item.children ?? [])]); return message.blocks.flatMap((block) => block.type === "card" ? walk(block.elements).filter((element) => element.type === "button") : []); }
async function tap(message: Message, button: CardElement, receiptId: string, values: Record<string, string> = {}) { return gateway!.transport.onCall!("interaction", { receiptId, conversationId: message.conversationId, messageId: message.id, userId: "owner", actionId: button.actionId!, value: button.value ?? {}, values }); }

it("keeps the original Codex attachment publisher after another input finishes", async () => {
  const workspace = path.join(stateDir, "workspace");
  await mkdir(workspace);
  const artifact = path.join(workspace, "result.txt");
  await writeFile(artifact, "background result");
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async () => ({ text: "Received" }));
  gateway = await attachGateway({ ...options(), runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: engine } });
  const chat = await hub.store.createConversation("owner", ["alpha"], "Work", "background_result");
  await send(chat.id, "Prepare my file", "first_input");
  await send(chat.id, "Continue with a separate request", "second_input");
  expect(engine).toHaveBeenCalledTimes(2);
  const publisher = engine.mock.calls[0]![0].appPlatformTools?.codexBackgroundArtifacts;
  expect(publisher).toBeDefined();
  const published = await publisher!.call({ name: "app_send_file", arguments: { path: artifact, kind: "file" },
    callId: "background_file", sessionId: "fixture_thread", abortSignal: publisher!.signal });
  expect(published.isError).not.toBe(true);
  const { messages } = await hub.store.snapshot("owner", chat.id);
  const input = messages.find(message => message.clientMsgId === "first_input")!;
  const deliveries = messages.filter(message => message.blocks.some(block => block.type === "file"));
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]!.replyTo).toBe(input.id);
  const file = deliveries[0]!.blocks.find(block => block.type === "file")!;
  expect(await gateway.downloadResource!(file.attachmentId)).toEqual(Buffer.from("background result"));
});

it("distinguishes the exact App Teamwork input's execution, queue, cancellation and missing evidence", async () => {
  const runtime = createCoreServiceRuntime();
  let draining = false;
  const release = Promise.withResolvers<void>();
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async () => {
    await release.promise;
    return { text: "Video rendered" };
  });
  gateway = await attachGateway({ ...options(), runtime, isQueueAdmissionPaused: () => draining, bridge: { handleAuthorizedMessage: engine } });
  try {
    const chat = await hub.store.createConversation("owner", ["alpha"], "Rendering", "teamwork_running");
    const otherChat = await hub.store.createConversation("owner", ["alpha"], "Other conversation", "teamwork_other");
    const owner = testDevice("tw_status_owner");
    const member = testDevice("tw_status_member");
    await hub.store.db.run("INSERT INTO users VALUES('member','Member','member')");
    await bootstrapTrusted(hub.auth, deviceFields(owner));
    await bootstrapTrusted(hub.auth, deviceFields(member), "member");
    const [ownerLogin, memberLogin] = await Promise.all([loginFor(hub.auth, owner), loginFor(hub.auth, member)]);
    const dispatch = (clientMsgId: string) => fetch(`${hub.url}/api/teamworks/dispatch`, {
      method: "POST", headers: { Authorization: `Bearer ${ownerLogin.token}` },
      body: JSON.stringify({ conversationId: chat.id, clientMsgId, targetBot: "alpha", text: "Render a video", attachments: [] }),
    });
    const read = (clientMsgId: string, conversationId = chat.id, token = ownerLogin.token, botId = "alpha") =>
      fetch(`${hub.url}/api/teamworks/input-status?${new URLSearchParams({ clientMsgId, conversationId, botId })}`,
        { headers: { Authorization: `Bearer ${token}` } });
    const receipt = (clientMsgId: string, token = ownerLogin.token) =>
      fetch(`${hub.url}/api/teamworks/input-status?${new URLSearchParams({ clientMsgId, conversationId: chat.id, botId: "alpha", receiptOnly: "1" })}`,
        { headers: { Authorization: `Bearer ${token}` } });
    const replies = (token: string) =>
      fetch(`${hub.url}/api/teamworks/reply-status?${new URLSearchParams({
        conversationId: chat.id, botId: "alpha", parentId: "absent_parent", replyId: "absent_reply", count: "1",
      })}`, { headers: { Authorization: `Bearer ${token}` } });
    expect((await replies(memberLogin.token)).status).toBe(403);
    expect(await (await replies(ownerLogin.token)).json()).toEqual({ complete: false });
    expect(await (await receipt("render_first")).json()).toEqual({ received: false });
    expect((await receipt("render_first", memberLogin.token)).status).toBe(403);
    expect((await dispatch("render_first")).status).toBe(200);
    await until(async () => engine.mock.calls.length === 1);
    expect((await dispatch("render_queued")).status).toBe(200);
    expect(await (await receipt("render_first")).json()).toEqual({ received: true });
    expect(await (await read("render_first")).json()).toEqual({ state: "running" });
    expect(await (await read("render_queued")).json()).toEqual({ state: "queued" });
    expect(await (await read("render_first", otherChat.id)).json()).toEqual({ state: "inactive" });
    expect(await (await read("render_first", chat.id, ownerLogin.token, "other_bot")).json()).toEqual({ state: "inactive" });
    expect((await read("render_first", chat.id, memberLogin.token)).status).toBe(403);
    const onCall = gateway.transport.onCall!;
    const timedOut = vi.spyOn(gateway.transport, "onCall").mockImplementation(async (method, ...args) => {
      if (method === "teamwork.inputStatus") throw new Error("gateway_call_timeout");
      return onCall(method, ...args);
    });
    expect(await (await read("render_first")).json()).toEqual({ state: "unknown" });
    timedOut.mockRestore();
    expect(await (await read("render_first")).json()).toEqual({ state: "running" });

    const probeEntered = Promise.withResolvers<void>();
    const returnProbe = Promise.withResolvers<void>();
    const pauseProbe = vi.spyOn(gateway.transport, "onCall").mockImplementation(async (method, ...args) => {
      const result = await onCall(method, ...args);
      if (method === "teamwork.inputStatus") {
        probeEntered.resolve();
        await returnProbe.promise;
      }
      return result;
    });
    const pendingState = read("render_first");
    try {
      await probeEntered.promise;
      await hub.store.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='user' AND member_id='owner'", [chat.id]);
    } finally {
      returnProbe.resolve();
      pauseProbe.mockRestore();
    }
    expect((await pendingState).status).toBe(403);
    await hub.store.db.run("INSERT INTO conversation_members(conversation_id,member_type,member_id) VALUES(?,'user','owner')", [chat.id]);

    runtime.activeRuns.get(buildCoreConversationKey(chat.id))!.abortController.abort();
    expect(await (await read("render_first")).json()).toEqual({ state: "inactive" });

    const queuedId = (await hub.store.snapshot("owner", chat.id)).messages.find(message => message.clientMsgId === "render_queued")!.id;
    await hub.store.db.run("UPDATE deliveries SET status='cancelled' WHERE message_id=? AND dispatched=0", [queuedId]);
    // A locally queued delivery might already have crossed into the Gateway.
    // In that case a queue-card cancellation must also stop affirming its liveness.
    runtime.chatQueue.cancel(buildCoreConversationKey(chat.id), queuedId);
    expect(await (await read("render_queued")).json()).toEqual({ state: "inactive" });

    draining = true;
    expect((await dispatch("render_during_drain")).status).toBe(200);
    // Model a push already in flight when admission paused. The Hub wrote
    // dispatched=1 but the Gateway never admitted this input.
    await hub.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id=(SELECT id FROM messages WHERE client_msg_id='render_during_drain')");
    expect(await (await read("render_during_drain")).json()).toEqual({ state: "unknown" });
    expect(await (await read("render_first")).json()).toEqual({ state: "inactive" });
  } finally {
    release.resolve();
  }
});

it.each(["direct", "group"] as const)("admits an App Teamwork dispatch only from the owner and to the selected member (%s)", async type => {
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('beta','Beta',?)", [hashSecret(secret)]);
  const conversation = await hub.store.createConversation("owner", type === "group" ? ["alpha", "beta"] : ["alpha"],
    "Teamwork dispatch", "teamwork_dispatch", { type });
  await hub.store.db.run("INSERT INTO users VALUES('member','Member','member')");
  const owner = testDevice("tw_authenticated_owner");
  const member = testDevice("tw_authenticated_member");
  await bootstrapTrusted(hub.auth, deviceFields(owner));
  await bootstrapTrusted(hub.auth, deviceFields(member), "member");
  const [ownerLogin, memberLogin] = await Promise.all([loginFor(hub.auth, owner), loginFor(hub.auth, member)]);
  const dispatch = (token: string, targetBot: string) => fetch(`${hub.url}/api/teamworks/dispatch`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ conversationId: conversation.id, clientMsgId: "tw_dispatch_once", targetBot, text: "Run this step", attachments: [] }),
  });
  expect((await dispatch(memberLogin.token, "alpha")).status).toBe(403);
  expect((await dispatch(ownerLogin.token, "other_bot")).status).toBe(409);
  const sent = await dispatch(ownerLogin.token, "alpha");
  expect(sent.status).toBe(200);
  const receipt = await sent.json();
  expect(await (await dispatch(ownerLogin.token, "alpha")).json()).toEqual(receipt);
  const messages = (await hub.store.snapshot("owner", conversation.id)).messages;
  expect(messages).toHaveLength(1);
  expect(messages[0]).not.toHaveProperty("teamworkBackground");
  expect(messages[0]).not.toHaveProperty("teamworkTurn");
  expect(await hub.store.pendingForBot("beta")).toEqual([]);
  if (type === "group") {
    expect(await hub.store.db.get("SELECT 1 AS posted FROM group_room_posts WHERE message_id=?", [receipt.messageId]))
      .toEqual({ posted: 1 });
    await hub.store.publishBotMessage("alpha", { conversationId: conversation.id, replyTo: receipt.messageId,
      blocks: [{ type: "text", text: "@Beta Please review this result." }], status: "complete" });
    await hub.store.acknowledgeDelivery("alpha", receipt.messageId);
    await hub.groupHandoffs.localTurnSettled("alpha", receipt.messageId, { outcome: "completed" });
    expect(await hub.store.pendingForBot("beta")).toMatchObject([{ authorType: "system", mentions: ["beta"] }]);
  }
});

it.each([
  "App workflow on older Host fast task with task API", "App workflow on older Host fast task without task API",
  "App workflow on older Host fast task without journal", "App workflow on older Host fast task reviewed",
  "App workflow on older Host fast task with empty review", "App workflow on older Host foreground",
  "App workflow on older Host fast task reviewed with stale cache", "App workflow on older Host fast task with previous turn review",
  "foreground", "foreground sweep", "foreground sweep mid-turn", "foreground sweep mid-turn unanswered", "foreground stale stream", "reviewed", "failed reviewed", "stopped reviewed",
  "late start", "unconfirmed", "review engine error", "unconfirmed with late sibling", "stopped", "restarted", "ordinary chat",
  "App workflow", "App workflow without a confirmed review", "App workflow on older Host",
  "ordinary native single", "ordinary native gallery", "ordinary native mixed", "ordinary native cancelled", "ordinary native stopped", "ordinary native failed task", "ordinary native missing", "ordinary native chain",
  "App workflow native file", "App workflow missing native file", "Host workflow native file", "Host workflow missing native file",
  "App workflow native batch", "Host workflow native batch", "Host workflow native batch missing", "Host workflow native batch failed sibling", "Host workflow native batch aborted review", "Host workflow native batch stopped workflow",
  "App workflow native batch in two transfers", "Host workflow native batch in two transfers",
] as const)("routes the Claude background result to its owner (%s)", async scenario => {
  const author = await hub.store.createConversation("owner", ["alpha"], "Author", "author_fixture");
  const reader = await hub.store.createConversation("owner", ["alpha"], "Reader", "reader_fixture");
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => { child.emit("close", 0); },
  });
  const ordinaryArtifacts = scenario.startsWith("ordinary native");
  const teamworkBatch = scenario.includes("native batch");
  const largeBatch = scenario.endsWith("in two transfers");
  const nativeFile = ordinaryArtifacts || teamworkBatch || scenario.includes("native file");
  const started = vi.fn();
  const nativeResponses: Array<{ response: { request_id: string; response: { mcp_response: {
    result: { isError?: boolean; content: Array<{ text: string }> };
  } } } }> = [];
  child.stdin.on("data", (data: Buffer) => {
    if (!nativeFile) {
      started(data);
      return;
    }
    const request = JSON.parse(data.toString());
    if (request.type === "user") started(data);
    if (request.type === "control_response" && request.response?.response?.mcp_response?.result) nativeResponses.push(request);
    if (request.request?.subtype === "initialize") {
      child.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: request.request_id } }) + "\n");
      child.stdout.write(JSON.stringify({ type: "control_request", request_id: "list", request: {
        subtype: "mcp_message", server_name: "tarocub_app",
        message: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      } }) + "\n");
    }
  });
  const adapter = new ClaudeStreamAdapter("claude", { spawnFn: () => child, historyHelper: null,
    ...(scenario.startsWith("foreground sweep") ? { taskNotificationStartGraceMs: 5 } : {}),
  });
  const interim = "The command is still running. I will reply when it finishes.";
  const deliverable = "Verified deliverable from the background operation.";
  const readInputs: string[] = [];
  const consumedFiles: string[] = [];
  let engineAnswered = false;
  let appRun: ReturnType<TeamworkOrchestrator["start"]> | undefined;
  let appOrchestrator: TeamworkOrchestrator | undefined;
  let appCallbacks: TeamworkOrchestratorCallbacks | undefined;
  const legacy = scenario.includes("older Host");
  const fastLegacy = scenario.includes("fast task");
  const staleCache = scenario.includes("stale cache") || scenario.includes("previous turn review");
  const previousTurn = scenario.includes("previous turn review");
  const reviewed = scenario.includes("task reviewed") || previousTurn;
  let cachedForeground: Message[] | undefined;
  const appRead = Promise.withResolvers<void>();
  const otherEntered = Promise.withResolvers<void>();
  const otherRelease = Promise.withResolvers<void>();
  const authorReview = Promise.withResolvers<void>();
  let legacyTaskRunning = true;
  let taskReads = 0;
  const fixtureSession = "3d8d6d42-74a0-4df0-8f90-21d4817fa195";
  try {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "claude", locale: "en" }));
    gateway = await attachGateway({ ...options(), engine: "claude", runtime: createCoreServiceRuntime({
      prepareVideoInput: async () => ({ mode: "direct", durationSeconds: null, framePaths: [] }),
    }), bridge: {
      listTasks: async ({ conversationKey }) => {
        expect(conversationKey).toBe(buildCoreConversationKey(author.id));
        taskReads++;
        if (scenario.endsWith("stopped workflow")) return { supported: true, foregroundStopScope: "subagents", tasks: [] };
        return { supported: true, tasks: legacyTaskRunning
          ? [{ id: "live_task", label: "Another pending report", kind: "shell", mode: "background", status: "running", canStop: true, updatedAt: Date.now() }]
          : [] };
      },
      handleAuthorizedMessage: async input => {
        if (input.text === "Keep a different conversation active") {
          otherEntered.resolve();
          await otherRelease.promise;
          return { text: "Other conversation finished." };
        }
        if (input.conversationKey === buildCoreConversationKey(reader.id)) {
          readInputs.push(input.text);
          if (nativeFile) {
            expect(input.files).toHaveLength(largeBatch ? 17 : teamworkBatch ? 5 : 1);
            const contents = await Promise.all(input.files.map(file => readFile(file, "utf8")));
            consumedFiles.push(...contents);
            return { text: contents.join("\n") };
          }
          return { text: "Reader finished." };
        }
        const result = await adapter.sendUserMessage(fixtureSession, {
          text: input.text, files: [], abortSignal: input.abortSignal,
          onEngineEvent: async event => {
            await input.onEngineEvent?.(event);
            if (event.type === "task_notification" && event.taskId === "author-task" && event.backgroundArtifacts?.length) authorReview.resolve();
          },
          ...(nativeFile ? {
            inputOwnerKey: input.conversationKey, appPlatformTools: input.appPlatformTools,
            teamworkBackgroundArtifactSignal: input.teamworkBackgroundArtifactSignal,
          } : {}),
        });
        engineAnswered = true;
        return result;
      },
    } });
    const workflow = await hub.teamworks.create("owner", { config: {
      name: "Two-node fixture", questionPolicy: "auto_resolve",
      nodes: [author, reader].map((conversation, index) => ({
        id: index === 0 ? "author" : "reader", kind: "conversation", hostId: "local_fixture",
        hostPublicKey: hub.auth.publicKey, hostName: "Fixture Host", botId: "alpha", botName: "Fixture Bot",
        conversationId: conversation.id, x: index * 100, y: 0,
      })),
      edges: [{ id: "handoff", fromNodeId: "author", toNodeId: "reader" }],
    } });
    const ordinary = ordinaryArtifacts || scenario === "ordinary chat";
    if (scenario.startsWith("App workflow")) {
      const device = testDevice("teamwork_app_owner");
      await bootstrapTrusted(hub.auth, deviceFields(device));
      const { token } = await loginFor(hub.auth, device);
      const request = (route: string, init?: RequestInit) =>
        fetch(hub.url + route, { ...init, headers: { Authorization: `Bearer ${token}` } });
      const historyView = (messages: Message[]) => messages.map(message => {
        const report = message.blocks.some(block => block.type === "card" && backgroundTaskNotice(block));
        const otherTurn = previousTurn && (report || message.blocks.some(block => block.type === "file"));
        return {
          ...message,
          ...(otherTurn ? { replyTo: "previous_input" } : {}),
          blocks: message.blocks.map(block => {
            if (block.type !== "card" || !backgroundTaskNotice(block)) return block;
            const { scopedTask: _optional, ...extra } = block.extra ?? {};
            return { ...block, extra };
          }),
        };
      });
      const connection = {
        state: { status: "online", engineTasksAvailable: !scenario.includes("without task API"),
          bots: [{ id: "alpha", engine: "claude" }],
          hostCapabilities: legacy ? [RUN_CAPABILITY] : [TEAMWORK_BACKGROUND_CAPABILITY] },
        send: (frame: Parameters<typeof hub.store.sendMessage>[1]) => hub.store.sendMessage("owner", frame),
        http: async (route: string, init: RequestInit) => {
          if (scenario.includes("without journal") && /^\/api\/messages\/[^/]+\/run\?/.test(route)) {
            throw new Error("run_not_found");
          }
          const response = await request(route, init);
          if (!response.ok) throw new Error(await response.text());
          const value = await response.json();
          return reviewed && route.startsWith(`/api/conversations/${author.id}/messages`)
            ? { ...value, messages: historyView(value.messages) }
            : value;
        },
        beginFileTransfer: () => () => undefined,
        file: async (id: string) => {
          const response = await request(`/api/attachments/${id}`);
          if (!response.ok) throw new Error(await response.text());
          return { blob: await response.blob(), dispose: () => undefined };
        },
        cache: { messages: async (id: string) => {
          if (fastLegacy && id === author.id) await appRead.promise;
          const messages = (await hub.store.snapshot("owner", id)).messages;
          if (id === author.id && cachedForeground) return cachedForeground;
          if (reviewed) return historyView(messages);
          if (!scenario.includes("without journal")) return messages;
          return messages.map(message => ({ ...message, blocks: message.blocks.map(block =>
            block.type === "card" ? { ...block, extra: undefined } : block) }));
        } },
        subscribe: () => () => undefined,
      };
      const hosts = [{ host: { publicKey: hub.auth.publicKey, id: "local_fixture" }, connection }] as unknown as ReturnType<TeamworkOrchestratorCallbacks["getHosts"]>;
      appOrchestrator = new TeamworkOrchestrator();
      appCallbacks = { getHosts: () => hosts, onRunUpdate: () => undefined, onNodeConversationBound: () => undefined };
      appRun = appOrchestrator.start({ workflowId: workflow.id, workflow: workflowConfig(workflow), goal: "Produce and consume one artifact",
        callbacks: appCallbacks });
      void appRun.catch(() => undefined);
    }
    const run = ordinary || appRun ? undefined : await hub.teamworkRunner.start("owner", workflow.id, { goal: "Produce and consume one artifact" });
    if (ordinary) await hub.store.sendMessage("owner", { conversationId: author.id, clientMsgId: "ordinary_input", attachments: [],
      text: "[TAROBIRD_TEAMWORK_AUTONOMOUS] run=fixture node=author policy=auto_resolve\nPlease run the command." });
    const snapshot = async () => (await hub.teamworks.detail("owner", workflow.id)).runs.find(entry => entry.id === run?.id)!;
    const replies = async () => (await hub.store.snapshot("owner", author.id)).messages.filter(message => message.authorType === "bot");
    await until(async () => started.mock.calls.length > 0);
    const frame = (data: object) => child.stdout.write(JSON.stringify({ session_id: fixtureSession, ...data }) + "\n");
    const startTask = (taskId = "author-task", callId = "call-author") => frame({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: callId, task_type: "local_bash" });
    const finishTask = (status: string, taskId = "author-task", callId = "call-author") => frame({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: callId, status, summary: "Command exited" });
    const launch = (callId: string) => frame({ type: "assistant", message: { content: [
      { type: "tool_use", id: callId, name: "Bash", input: { command: "sleep 90", run_in_background: true } },
    ] } });
    const assistantText = (text: string) => frame({ type: "assistant", message: { content: [{ type: "text", text }] } });
    const completedOnce = async () => {
      await vi.waitFor(async () => expect((await snapshot()).status).toBe("completed"), { timeout: 4_500 });
      expect((await snapshot()).nodeStates.author?.fullOutput).toBe(deliverable);
      expect(readInputs).toHaveLength(1);
      expect(readInputs[0]).toContain(deliverable);
      expect(readInputs[0]).not.toContain(interim);
    };
    frame({ type: "system", subtype: "init" });
    if (scenario === "App workflow on older Host foreground") {
      frame({ type: "assistant", message: { content: [{
        type: "tool_use", id: "foreground-only", name: "Bash", input: { command: "echo fixture" },
      }] } });
      frame({ type: "user", message: { content: [{
        type: "tool_result", tool_use_id: "foreground-only", content: "fixture",
      }] } });
      assistantText(deliverable);
      frame({ type: "result", subtype: "success", is_error: false, result: deliverable });
      expect((await appRun!).status).toBe("completed");
      expect(readInputs).toHaveLength(1);
      expect(readInputs[0]).toContain(deliverable);
      return;
    }
    launch("call-author");
    if (scenario !== "late start") startTask();
    if (scenario === "unconfirmed with late sibling" || scenario === "Host workflow native batch failed sibling") {
      launch("call-sibling");
      startTask("sibling-task", "call-sibling");
    }
    if (scenario === "foreground" || scenario === "foreground sweep") {
      finishTask("completed");
      assistantText(deliverable);
      frame({ type: "result", subtype: "success", is_error: false, result: deliverable });
      await until(async () => engineAnswered);
      if (scenario === "foreground sweep") {
        await new Promise(resolve => setTimeout(resolve, 25));
        await adapter.getHistoryState(fixtureSession);
      }
      await completedOnce();
      finishTask("completed");
      frame({ type: "result", subtype: "success", is_error: false, result: deliverable,
        task_id: "author-task", origin: { kind: "task-notification" } });
      await adapter.destroy();
      expect((await replies()).filter(message => blocksText(message.blocks).includes(deliverable))).toHaveLength(1);
      expect(readInputs).toHaveLength(1);
      return;
    }
    if (scenario === "foreground sweep mid-turn" || scenario === "foreground sweep mid-turn unanswered") {
      const answers = scenario === "foreground sweep mid-turn";
      if (!answers) assistantText(interim);
      finishTask("completed");
      // The turn keeps working past the grace window, so a Host sweep settles
      // the system-only notification before this turn's own result.
      await new Promise(resolve => setTimeout(resolve, 25));
      await adapter.getHistoryState(fixtureSession);
      if (answers) {
        frame({ type: "assistant", message: { content: [{ type: "tool_use", id: "poll", name: "Bash", input: { command: "tail render.log" } }] } });
        frame({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "poll", content: "render done" }] } });
        assistantText(deliverable);
      }
      frame({ type: "result", subtype: "success", is_error: false, result: answers ? deliverable : interim });
      if (answers) {
        await completedOnce();
        await adapter.destroy();
        expect((await replies()).filter(message => blocksText(message.blocks).includes(deliverable))).toHaveLength(1);
        expect(readInputs).toHaveLength(1);
      } else {
        await until(async () => (await snapshot()).status === "failed");
        expect(readInputs).toEqual([]);
      }
      return;
    }
    if (scenario === "foreground stale stream") {
      frame({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: interim } } });
      finishTask("completed");
      // Claude repeats the pre-receipt stream in its full assistant frame.
    }
    if (fastLegacy) {
      assistantText(interim);
      if (!staleCache) finishTask("completed");
      frame({ type: "result", subtype: "success", is_error: false, result: interim });
      await until(async () => engineAnswered);
      // Delay the first App snapshot until the actual Host has persisted the
      // terminal foreground card and its journal, after the command ended.
      let foreground: Message | undefined;
      await until(async () => {
        foreground = (await replies()).find(reply => reply.status === "complete"
          && reply.blocks.some(block => block.type === "card" && nativeRun(block)?.phase === "done"));
        return !!foreground;
      });
      expect(foreground!.blocks.some(block => block.type === "card"
        && block.elements.some(element => element.id === "run_background_note"))).toBe(staleCache);
      const journal = await new RunJournal(hub.store).read("owner", foreground!.id, 0);
      expect(journal.entries.map(entry => entry.name)).toContain("background_task_started");
      if (staleCache) {
        cachedForeground = (await hub.store.snapshot("owner", author.id)).messages;
        finishTask("completed");
      } else {
        expect(journal.entries.map(entry => entry.name)).toContain("background_task_finished");
      }
      if (reviewed || scenario.includes("empty review")) {
        frame({ type: "user", origin: { kind: "task-notification" }, message: { content: [{
          type: "text", text: "<task-notification><task-id>author-task</task-id><status>completed</status></task-notification>",
        }] } });
        let reviewText: string | undefined;
        if (reviewed) {
          const workspace = path.join(stateDir, "workspace");
          const file = path.join(workspace, "legacy-review.txt");
          await mkdir(workspace, { recursive: true });
          await writeFile(file, "Old Host reviewed file");
          reviewText = `${deliverable}\n\n[send-file:${file}]`;
          assistantText(reviewText);
        }
        frame({ type: "result", subtype: "success", is_error: false, task_id: "author-task",
          ...(reviewText ? { result: reviewText } : {}), origin: { kind: "task-notification" } });
        await until(async () => (await replies()).some(reply => reply.status === "complete" &&
          reply.blocks.some(block => block.type === "card" && backgroundTaskNotice(block)?.status === "done")));
        if (reviewed) await until(async () => (await replies()).some(reply =>
          reply.replyTo === foreground!.replyTo && reply.blocks.some(block => block.type === "file")));
      }
      appRead.resolve();
      const result = await appRun!;
      if (reviewed && !previousTurn) {
        expect(result.status).toBe("completed");
        expect(result.nodeStates.author?.roundsCompleted).toBe(1);
        expect(started).toHaveBeenCalledTimes(1);
        expect(readInputs).toHaveLength(1);
        expect(readInputs[0]).toContain(deliverable);
        expect(readInputs[0]).not.toContain(interim);
        const message = (await hub.store.snapshot("owner", reader.id)).messages.find(item => item.authorType === "user");
        const files = message?.blocks.filter(block => block.type === "file");
        expect(files).toHaveLength(1);
        const file = await hub.attachments.download({ userId: "owner" }, files![0]!.attachmentId!);
        expect(await readFile(file.path, "utf8")).toBe("Old Host reviewed file");
      } else {
        expect(readInputs).toEqual([]);
        expect(result.status).toBe("failed");
        expect(result.nodeStates.author?.error).toContain("尚未交付给下游");
        if (scenario.endsWith("fast task with task API")) {
          await expect(appOrchestrator!.retryNode({
            workflow: workflowConfig(workflow), run: result, nodeId: "author", callbacks: appCallbacks!,
          })).rejects.toThrow("teamwork_previous_turn_unconfirmed");
        }
      }
      return;
    }
    assistantText(interim);
    frame({ type: "result", subtype: "success", is_error: false, result: interim });
    await until(async () => engineAnswered);
    if (nativeFile) {
      const unrelated = await hub.store.createConversation("owner", ["alpha"], "Unrelated", "unrelated_fixture");
      const workspace = path.join(stateDir, "workspace");
      if (ordinaryArtifacts || teamworkBatch) {
        await mkdir(workspace, { recursive: true });
        const kinds = largeBatch ? Array<string>(17).fill("file") : scenario.endsWith("gallery") ? Array<string>(5).fill("image")
          : scenario.endsWith("single") ? ["file"] : ["file", "image", "video", "audio", "image"];
        const artifacts = kinds.map((kind, i) => ({
          path: path.join(workspace, `sample-${i}.${kind === "image" ? "png" : kind === "video" ? "mp4" : kind === "audio" ? "mp3" : "txt"}`),
          kind, caption: `Item ${i + 1}`,
        }));
        for (const file of artifacts) await writeFile(file.path, file.caption);
        if (scenario.endsWith("missing")) artifacts[1]!.path = path.join(workspace, "missing.txt");
        const name = kinds.length === 1 ? "app_send_file" : "app_send_batch";
        const args = kinds.length === 1 ? artifacts[0]! : { artifacts, caption: "Review output" };
        if (scenario.endsWith("mixed") || scenario === "Host workflow native batch") {
          await hub.store.sendMessage("owner", { conversationId: unrelated.id, clientMsgId: "other_input",
            text: "Keep a different conversation active", attachments: [] });
          await otherEntered.promise;
        }
        const status = scenario.endsWith("stopped") ? "stopped" : scenario.endsWith("failed task") ? "failed" : "completed";
        const chained = scenario.endsWith("chain");
        const reviewTask = chained ? "chain-task" : "author-task";
        const notify = (taskId: string, taskStatus: string) => frame({ type: "user", origin: { kind: "task-notification" }, message: { content: [{
          type: "text", text: `<task-notification><task-id>${taskId}</task-id><status>${taskStatus}</status></task-notification>`,
        }] } });
        if (chained) {
          // The first review starts another command; that command's own review sends the files.
          finishTask("completed");
          notify("author-task", "completed");
          launch("call-chain");
          startTask("chain-task", "call-chain");
          frame({ type: "result", subtype: "success", is_error: false, result: "Started the follow-up.", task_id: "author-task", origin: { kind: "task-notification" } });
          await until(async () => (await replies()).some(message => JSON.stringify(message.blocks).includes("Started the follow-up.")));
          finishTask(status, "chain-task", "call-chain");
        } else finishTask(status);
        notify(reviewTask, status);
        const tool = { type: "tool_use", id: "review-delivery", name: `mcp__tarocub_app__${name}`, input: args };
        frame({ type: "assistant", parent_tool_use_id: "foreign-child", message: { content: [{ ...tool, id: "child" }] } });
        frame({ type: "assistant", message: { content: [{ ...tool, id: "recipient", input: { ...args, conversationId: unrelated.id } }, tool] } });
        const rpc = (id: string, data: unknown, toolId = tool.id) => frame({ type: "control_request", request_id: id, request: {
          subtype: "mcp_message", server_name: "tarocub_app", message: { jsonrpc: "2.0", id,
            method: "tools/call", params: { name, arguments: data, _meta: { "claudecode/toolUseId": toolId } } },
        } });
        rpc("child", args, "child");
        rpc("recipient", { ...args, conversationId: unrelated.id }, "recipient");
        rpc("foreign", { ...args, conversationId: unrelated.id });
        rpc("send", args);
        rpc("replay", args);
        const received = (id: string) => nativeResponses.find(item => item.response.request_id === id)?.response.response.mcp_response.result;
        await until(async () => !!received("replay"));
        for (const denied of ["child", "recipient", "foreign"]) expect(received(denied)?.isError).toBe(true);
        if (status === "stopped") expect(received("send")?.isError).toBe(true);
        else {
          expect(received("send")?.content[0]?.text).toContain("Queued");
          expect(received("send")?.content[0]?.text).toContain("No publication receipt yet");
        }
        expect(received("replay")).toEqual(received("send"));
        const sent = async () => (await replies()).filter(message => message.blocks.some(block =>
          block.type === "file" || block.type === "audio" || block.type === "card" && block.elements.some(e => e.type === "image")));
        expect(await sent()).toHaveLength(0);
        expect(readInputs).toEqual([]);
        if (scenario.endsWith("stopped workflow")) {
          expect(await hub.teamworkRunner.stop("owner", workflow.id, run!.id, { cancellationReceipt: true }))
            .toMatchObject({ status: "stopped", cancellation: { unsupported: 0 } });
        }
        const terminal = { type: "result", subtype: "success", task_id: reviewTask,
          is_error: scenario.endsWith("cancelled") || scenario.endsWith("aborted review"),
          ...(scenario === "App workflow native batch" ? {} : {
            result: status === "stopped" ? "Review finished" : `Review finished\n[send-file:${workspace}/./${path.basename(artifacts[0]!.path)}]`,
          }), origin: { kind: "task-notification" } };
        frame(terminal);
        frame(terminal);
        if (scenario.endsWith("failed sibling")) {
          await authorReview.promise;
          expect(await sent()).toHaveLength(0);
          expect(readInputs).toEqual([]);
          finishTask("failed", "sibling-task", "call-sibling");
          frame({ type: "user", origin: { kind: "task-notification" }, message: { content: [{
            type: "text", text: "<task-notification><task-id>sibling-task</task-id><status>failed</status></task-notification>",
          }] } });
          frame({ ...terminal, is_error: true, task_id: "sibling-task", result: "Sibling review failed" });
        }
        if (teamworkBatch) {
          if (!appRun) await until(async () => (await snapshot()).status !== "running");
          const outcome = appRun ? await appRun : await snapshot();
          rpc("late", args);
          await until(async () => !!received("late"));
          expect(received("late")?.isError).toBe(true);
          if (scenario.endsWith("missing") || scenario.endsWith("failed sibling") || scenario.endsWith("aborted review") || scenario.endsWith("stopped workflow")) {
            expect(outcome.status).toBe(scenario.endsWith("stopped workflow") ? "stopped" : "failed");
            expect(readInputs).toEqual([]);
            expect(await sent()).toHaveLength(0);
            return;
          }
          expect(outcome.nodeStates.author?.status).toBe("completed");
          const readerMessages = (await hub.store.snapshot("owner", reader.id)).messages.filter(message => message.authorType === "user");
          expect(outcome.nodeStates.reader, JSON.stringify(outcome.nodeStates.reader)).toMatchObject({ status: "completed" });
          expect(outcome.status).toBe("completed");
          expect(readInputs).toHaveLength(1);
          expect(readInputs[0]).not.toContain(interim);
          expect(readerMessages).toHaveLength(1);
          const receivedFiles = await Promise.all([...messageAttachmentIds(readerMessages[0]!.blocks)].map(async id => {
            const attachment = await hub.attachments.download({ userId: "owner" }, id);
            return readFile(attachment.path, "utf8");
          }));
          expect(receivedFiles).toEqual(artifacts.map(artifact => artifact.caption));
          expect(consumedFiles.sort()).toEqual([...receivedFiles].sort());
        }
        if (scenario.endsWith("missing") || scenario.endsWith("cancelled") || scenario.endsWith("stopped")) {
          await until(async () => (await replies()).some(message => JSON.stringify(message.blocks).includes("Review finished")));
          expect(await sent()).toHaveLength(0);
          if (status !== "stopped") await until(async () => (await replies()).some(m => /not be confirmed|unconfirmed/i.test(JSON.stringify(m.blocks))));
          expect(await sent()).toHaveLength(0);
        } else {
          await until(async () => (await sent()).length > 0);
          const messages = await sent();
          expect(messages).toHaveLength(1);
          const original = (await hub.store.snapshot("owner", author.id)).messages.find(m => m.authorType === "user");
          expect(original?.id).toBeTruthy();
          expect(messages[0]!.replyTo).toBe(original!.id);
          // Cards group adjacent images; mixed batches keep their interleaved positions.
          const items = messages[0]!.blocks.flatMap(b => b.type === "file" || b.type === "audio" ? [b.name]
            : b.type === "card" ? b.elements.filter(e => e.type === "image").map(e => e.text) : []);
          expect(items).toEqual(artifacts.map(a => a.kind === "image" ? a.caption : path.basename(a.path)));
          const content = JSON.stringify(messages[0]!.blocks);
          for (const artifact of artifacts) expect(content).toContain(artifact.caption);
          if (kinds.length > 1) expect(content).toContain("Review output");
        }
        expect((await hub.store.snapshot("owner", unrelated.id)).messages.some(m => m.blocks.some(b =>
          b.type === "file" || b.type === "audio" || b.type === "card" && b.elements.some(e => e.type === "image")))).toBe(false);
        otherRelease.resolve();
        return;
      }
      const artifact = path.join(workspace, "review.txt");
      const missing = scenario.includes("missing");
      await mkdir(workspace, { recursive: true });
      if (!missing) await writeFile(artifact, "reviewed artifact");
      finishTask("completed");
      frame({ type: "user", origin: { kind: "task-notification" }, message: { content: [{
        type: "text", text: "<task-notification><task-id>author-task</task-id><status>completed</status></task-notification>",
      }] } });
      const args = { path: artifact, kind: "file" };
      frame({ type: "assistant", message: { content: [{
        type: "tool_use", id: "file-call", name: "mcp__tarocub_app__app_send_file", input: args,
      }] } });
      const rpc = (requestId: string, input: typeof args) => frame({ type: "control_request", request_id: requestId, request: {
        subtype: "mcp_message", server_name: "tarocub_app", message: { jsonrpc: "2.0", id: requestId,
          method: "tools/call", params: { name: "app_send_file", arguments: input, _meta: { "claudecode/toolUseId": "file-call" } } },
      } });
      rpc("changed", { ...args, path: path.join(workspace, "another.txt") });
      rpc("artifact", args);
      rpc("replay", args);
      const controlResult = (id: string) => {
        const response = nativeResponses.find(item => item.response.request_id === id);
        return response?.response.response.mcp_response.result;
      };
      await until(async () => !!controlResult("replay") && !!controlResult("artifact") && !!controlResult("changed"));
      expect(controlResult("changed").isError).toBe(true);
      expect(controlResult("artifact").isError).toBeUndefined();
      expect(controlResult("artifact").content[0].text).toContain("Queued");
      expect(controlResult("replay")).toEqual(controlResult("artifact"));
      expect(readInputs).toHaveLength(0);
      expect((await replies()).flatMap(message => message.blocks).filter(block => block.type === "file")).toHaveLength(0);
      // The terminal frame carries no fabricated model answer. The file is
      // the whole deliverable, declared by the review's App tool invocation.
      frame({ type: "result", subtype: "success", is_error: false, task_id: "author-task", origin: { kind: "task-notification" } });
      if (!appRun) await until(async () => (await snapshot()).status !== "running");
      const completed = appRun ? await appRun : await snapshot();
      rpc("late", args);
      await until(async () => !!controlResult("late"));
      expect(controlResult("late").isError).toBe(true);
      const originalFiles = (await replies()).flatMap(message => message.blocks)
        .filter(block => block.type === "file");
      if (missing) {
        expect(completed.status).toBe("failed");
        expect(readInputs).toHaveLength(0);
        expect(originalFiles).toHaveLength(0);
        expect((await replies()).map(message => blocksText(message.blocks)).join("\n")).toMatch(/review\.txt|not found/i);
      } else {
        expect(completed.status).toBe("completed");
        expect(readInputs).toHaveLength(1);
        expect(readInputs[0]).not.toContain(interim);
        expect(consumedFiles).toEqual(["reviewed artifact"]);
        expect(originalFiles).toHaveLength(1);
        const authorMessages = (await hub.store.snapshot("owner", author.id)).messages;
        const authorInputs = authorMessages.filter(message => message.authorType === "user");
        expect(authorInputs).toHaveLength(1);
        const producerMessages = authorMessages.filter(message => message.authorType === "bot"
          && message.blocks.some(block => block.type === "file"));
        expect(producerMessages.map(message => message.replyTo)).toEqual([authorInputs[0]!.id]);
        const inputs = (await hub.store.snapshot("owner", reader.id)).messages.filter(message => message.authorType === "user");
        expect(inputs).toHaveLength(1);
        const files = inputs[0]!.blocks.filter(block => block.type === "file");
        expect(files).toMatchObject([{ name: "review.txt" }]);
        const saved = await hub.attachments.download({ userId: "owner" }, files[0]!.attachmentId!);
        expect(await readFile(saved.path, "utf8")).toBe("reviewed artifact");
      }
      expect((await hub.store.snapshot("owner", unrelated.id)).messages).toHaveLength(0);
      return;
    }
    if (appRun) {
      // The App polls at 1.2s. Show it the foreground boundary before releasing the review.
      await new Promise(resolve => setTimeout(resolve, 1500));
      expect(readInputs).toEqual([]);
      if (scenario === "App workflow on older Host") {
        const blocked = await appRun;
        expect(blocked.status).toBe("failed");
        expect(blocked.nodeStates.author?.error).toContain("未确认后台任务的最终结果");
        const retry = () => appOrchestrator!.retryNode({ workflow: workflowConfig(workflow), run: blocked, nodeId: "author", callbacks: appCallbacks! });
        await expect(retry()).rejects.toThrow("teamwork_previous_turn_unconfirmed");
        finishTask("completed");
        frame({ type: "result", subtype: "success", is_error: false, result: deliverable, origin: { kind: "task-notification" } });
        await until(async () => (await replies()).some(message => blocksText(message.blocks).includes(deliverable)));
        expect(readInputs).toEqual([]);
        await expect(retry()).rejects.toThrow("teamwork_previous_turn_unconfirmed");
        legacyTaskRunning = false;
        const priorInputs = started.mock.calls.length;
        const retried = retry();
        void retried.catch(() => undefined);
        await Promise.race([retried, until(async () => started.mock.calls.length > priorInputs)]);
        assistantText(deliverable);
        frame({ type: "result", subtype: "success", is_error: false, result: deliverable });
        await retried;
        expect(blocked.status).toBe("completed");
        expect(taskReads).toBe(2);
        expect(readInputs).toHaveLength(1);
        expect(readInputs[0]).toContain(deliverable);
        return;
      }
      if (scenario === "App workflow without a confirmed review") {
        finishTask("completed");
        frame({ type: "result", subtype: "success", is_error: false, result: "", origin: { kind: "task-notification" } });
        const blocked = await appRun;
        expect(blocked.status).toBe("failed");
        expect((await replies()).some(message => blocksText(message.blocks).includes("final result could not be confirmed"))).toBe(true);
        expect(readInputs).toEqual([]);
        return;
      }
      const workspace = path.join(stateDir, "workspace");
      await mkdir(workspace, { recursive: true });
      const artifact = path.join(workspace, "review.txt");
      await writeFile(artifact, "reviewed artifact");
      finishTask("completed");
      const result = `${deliverable}\n\n[send-file:${artifact}]`;
      frame({ type: "result", subtype: "success", is_error: false, result, origin: { kind: "task-notification" } });
      const completed = await appRun;
      expect(completed.status).toBe("completed");
      expect(completed.nodeStates.author?.fullOutput).toContain(deliverable);
      expect(readInputs).toHaveLength(1);
      expect(readInputs[0]).toContain(deliverable);
      expect(readInputs[0]).not.toContain(interim);
      const inputs = (await hub.store.snapshot("owner", reader.id)).messages.filter(message => message.authorType === "user");
      expect(inputs).toHaveLength(1);
      const files = inputs[0]!.blocks.filter(block => block.type === "file");
      expect(files).toMatchObject([{ name: "review.txt" }]);
      const saved = await hub.attachments.download({ userId: "owner" }, files[0]!.attachmentId!);
      expect(await readFile(saved.path, "utf8")).toBe("reviewed artifact");
      return;
    }
    if (scenario === "reviewed" || scenario === "late start" || scenario === "foreground stale stream") {
      // Give the Hub time to observe a premature ACK before releasing Claude's review.
      await new Promise(resolve => setTimeout(resolve, 2200));
      expect((await snapshot()).nodeStates.author?.status).toBe("running");
      expect(readInputs).toEqual([]);
    }
    if (ordinary) {
      await until(async () => (await hub.store.pendingForBot("alpha")).length === 0);
      expect((await replies()).some(message => blocksText(message.blocks).includes(interim))).toBe(true);
    }
    if (scenario === "late start") startTask();
    if (scenario === "stopped") {
      const inputId = (await snapshot()).nodeStates.author?.lastInputMessageId;
      if (!inputId) throw new Error("Expected the author node's input before stopping");
      // This fixture never advertised the Claude interrupt receipt contract.
      // A scoped stop fences the handoff but cannot kill the whole worker.
      expect(await hub.teamworkRunner.stop("owner", workflow.id, run!.id, { cancellationReceipt: true }))
        .toMatchObject({ status: "stopped", cancellation: { unsupported: 1, unattributed: 1 } });
      expect((await hub.store.pendingForBot("alpha")).map(message => message.id)).toContain(inputId);
    }
    if (scenario === "restarted") {
      const port = Number(new URL(hub.instanceUrl).port);
      await hub.close();
      hub = await HubServer.start({ stateDir: path.join(root, "hub"), port });
      expect(await snapshot()).toMatchObject({ status: "failed", error: "teamwork_hub_interrupted" });
    }

    if (scenario !== "foreground stale stream") {
      finishTask(scenario === "failed reviewed" ? "failed" : scenario === "stopped reviewed" ? "stopped" : "completed");
    }
    if (scenario === "reviewed") {
      frame({ type: "assistant", message: { content: [{ type: "tool_use", id: "collect", name: "TaskOutput", input: { task_id: "author-task" } }] } });
      frame({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "collect", content: "<task_id>author-task</task_id><status>completed</status>" }] } });
      expect((await snapshot()).nodeStates.author?.status).toBe("running");
    }
    const unconfirmed = scenario === "unconfirmed" || scenario === "unconfirmed with late sibling" || scenario === "review engine error";
    if (scenario === "review engine error") {
      const acknowledge = hub.store.acknowledgeDelivery.bind(hub.store);
      vi.spyOn(hub.store, "acknowledgeDelivery").mockImplementation(async (...args) => {
        if (args[2]?.outcome === "incomplete") await new Promise(resolve => setTimeout(resolve, 1800));
        return acknowledge(...args);
      });
    }
    frame({ type: "result", subtype: "success", is_error: scenario === "review engine error",
      result: scenario === "review engine error" ? "The review could not finish." : unconfirmed ? "" : deliverable,
      origin: { kind: "task-notification" } });
    if (scenario === "reviewed" || scenario === "late start" || scenario === "failed reviewed" || scenario === "stopped reviewed" || scenario === "foreground stale stream") {
      await completedOnce();
    } else if (unconfirmed) {
      await until(async () => (await snapshot()).status === "failed");
      expect((await snapshot()).nodeStates.author).toMatchObject({ error: "bot_turn_incomplete" });
      expect((await replies()).some(message => blocksText(message.blocks).includes("final result could not be confirmed"))).toBe(true);
      if (scenario === "unconfirmed with late sibling") {
        finishTask("completed", "sibling-task", "call-sibling");
        frame({ type: "result", subtype: "success", is_error: false, result: deliverable,
          task_id: "sibling-task", origin: { kind: "task-notification" } });
        await until(async () => (await replies()).some(message => blocksText(message.blocks).includes(deliverable)));
        expect((await replies()).filter(message => blocksText(message.blocks).includes(deliverable))).toHaveLength(1);
        expect((await snapshot()).status).toBe("failed");
      }
      expect(readInputs).toEqual([]);
      return;
    } else {
      await until(async () => (await replies()).some(message => blocksText(message.blocks).includes(deliverable)));
      if (run) expect((await snapshot()).status).toBe(scenario === "stopped" ? "stopped" : "failed");
      expect(readInputs).toEqual([]);
    }
    expect((await replies()).filter(message => blocksText(message.blocks).includes(deliverable))).toHaveLength(1);
  } finally {
    otherRelease.resolve();
    appOrchestrator?.stop();
    appRead.resolve();
    await appRun?.catch(() => undefined);
    await adapter.destroy();
  }
}, 15_000);

it.each(["confirm", "cancel", "unsupported"] as const)("honors restart decision %s and preserves queued messages", async decision => {
  const chat = await hub.store.createConversation("owner", ["alpha"], "Restart fixture", "direct");
  const conversationKey = buildCoreConversationKey(chat.id);
  const scope = { conversationKey, chatId: stableCoreNumericId(conversationKey) };
  const runtime = createCoreServiceRuntime();
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "claude", locale: "en" }));
  const sessionId = "restart-fixture";
  const seen: string[] = [];
  let interrupted = false, finishFirst = () => {}, observeExit = () => {};
  const restart = vi.fn(async (_sessionId: string, options?: { beforeStop?: () => unknown }) => {
    // As the real adapters do: the running work is stopped before the process is signalled.
    await options?.beforeStop?.();
    await new Promise<void>(resolve => { observeExit = resolve; });
    return { outcome: "closed" as const };
  });
  const adapter: CodexAdapter = {
    createSession: async () => ({ sessionId }),
    sendUserMessage: async (id, input) => {
      expect(id).toBe(sessionId);
      seen.push(input.text);
      if (seen.length === 1) await new Promise<void>(resolve => {
        finishFirst = resolve;
        input.abortSignal?.addEventListener("abort", () => { interrupted = true; resolve(); }, { once: true });
      });
      return { text: "Fixture reply", sessionId };
    },
    ...(decision === "unsupported" ? {} : { restartSession: restart }),
    listTasks: async () => ({ supported: true, tasks: [{ id: "background", label: "Check draft",
      kind: "subagent", mode: "background", status: "running", canStop: true, updatedAt: Date.now() }] }),
  };
  const sessions = new SessionManager(new SessionStore(path.join(stateDir, "session.json")), adapter);
  await sessions.bindSession(scope, sessionId);
  const bridge = new Bridge({} as AccessStoreLike, sessions, adapter);
  gateway = await attachGateway({ ...options(), engine: "claude", runtime, bridge });
  const queue = async (text: string, id: string) => (await hub.store.sendMessage("owner", {
    conversationId: chat.id, clientMsgId: id, text, attachments: [],
  })).message;
  const messages = async () => (await hub.store.snapshot("owner", chat.id)).messages;
  try {
    await queue("first", "first");
    await until(async () => seen.length === 1);
    await queue("second", "second");
    const command = await queue("/restart", "restart");
    if (decision === "unsupported") {
      await until(async () => (await messages()).some(message => message.replyTo === command.id && blocksText(message.blocks).includes("does not support /restart")));
      expect(interrupted).toBe(false);
      expect(restart).not.toHaveBeenCalled();
      finishFirst();
      await until(async () => seen.length === 2);
      return;
    }
    let card!: Message;
    await until(async () => {
      card = (await messages()).find(message => message.replyTo === command.id && buttons(message).some(button => button.name === "askq_submit"))!;
      return !!card;
    });
    expect(blocksText(card.blocks)).toContain("Check draft");
    expect(interrupted).toBe(false);
    expect(restart).not.toHaveBeenCalled();
    const duplicate = await queue("/restart", "duplicate");
    await queue("third", "third");
    await until(async () => (await messages()).some(message => message.replyTo === duplicate.id && blocksText(message.blocks).includes("Another session operation")));
    const submit = buttons(card).find(button => button.name === "askq_submit")!;
    await tap(card, submit, "restart_decision", { q0: decision === "confirm" ? "0" : "1" });
    if (decision === "cancel") {
      await until(async () => (await messages()).some(message => message.replyTo === command.id && blocksText(message.blocks).includes("Restart cancelled")));
      expect(interrupted).toBe(false);
      expect(restart).not.toHaveBeenCalled();
      expect(seen).toEqual(["first"]);
      finishFirst();
    } else {
      await until(async () => interrupted && restart.mock.calls.length === 1);
      expect(seen).toEqual(["first"]);
      expect((await messages()).some(message => blocksText(message.blocks).includes("old engine process has exited"))).toBe(false);
      observeExit();
      await until(async () => (await messages()).some(message => message.replyTo === command.id && blocksText(message.blocks).includes("old engine process has exited")));
    }
    await until(async () => seen.length === 3);
    expect(seen).toEqual(["first", "second", "third"]);
    expect(await sessions.getExistingSession(scope)).toEqual({ sessionId });
  } finally {
    finishFirst();
    observeExit();
  }
}, 15_000);
async function emitScopedReport(callback: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0]["onEngineEvent"], id: string, text: string) {
  const scope = { id, kind: "background" as const };
  await callback?.({ type: "scoped", scope, origin: "bound", event: { type: "tool_use", toolName: "Read", toolUseId: "read" } });
  await callback?.({ type: "scoped", scope, origin: "bound", event: { type: "tool_result", toolUseId: "read", output: "Verified" } });
  await callback?.({ type: "scoped", scope, origin: "bound", event: { type: "scope_status", status: "done" } });
  await callback?.({ type: "task_notification", scopeId: id, origin: "bound", status: "completed", text });
}

it("answers a blocking Claude free-text question through interaction while ordinary text remains queued", async () => {
  let received: unknown;
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async input => {
    if (engine.mock.calls.length > 1) return { text: "Queued follow-up completed" };
    received = await input.onApprovalRequest!({ engine: "claude", toolName: "AskUserQuestion", toolInput: { questions: [{ question: "Which report format?", header: "Format", options: [{ label: "Plain text" }, { label: "Spreadsheet" }] }] } });
    return { text: "Answer received" };
  });
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), engine: "claude", runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Free text answer", "free_text_answer");
  await hub.store.sendMessage("owner", { conversationId: c.id, clientMsgId: "question_origin", text: "Prepare a report", attachments: [] });
  let card!: Message;
  await until(async () => { card = (await hub.store.snapshot("owner", c.id)).messages.find(m => buttons(m).some(b => b.name === "askq_submit"))!; return !!card; });
  const queued = await hub.store.sendMessage("owner", { conversationId: c.id, clientMsgId: "ordinary_while_waiting", text: "Another ordinary task", attachments: [] });
  expect(await hub.store.db.get("SELECT dispatched,status FROM deliveries WHERE message_id=?", [queued.message.id])).toEqual({ dispatched: 0, status: "pending" });
  expect(engine).toHaveBeenCalledTimes(1);
  await tap(card, buttons(card).find(b => b.name === "askq_submit")!, "free_text_submission", { q0_other: "PDF with diagrams" });
  await until(async () => !(await hub.store.pendingForBot("alpha")).length);
  expect(JSON.stringify(received)).toContain("PDF with diagrams");
  expect(engine).toHaveBeenCalledTimes(2); expect(engine.mock.calls[1]![0].text).toContain("Another ordinary task");
  expect(runtime.pendingApprovals.size).toBe(0);
});

it("streams a native goal card, reports status and clears the same bridge goal", async () => {
  const goal = { threadId: "goal_fixture", objective: "Finish the fixture", status: "complete" as const, tokenBudget: null, tokensUsed: 123, timeUsedSeconds: 1, createdAt: 0, updatedAt: 1 };
  const clear = vi.fn(async () => ({ cleared: true })); const engine = vi.fn(async () => ({ text: "ordinary" }));
  const bridge: CoreBridgeLike = { handleAuthorizedMessage: engine, watchThreadGoal: async function (input) { expect(this).toBe(bridge); expect(input.objective).toBe(goal.objective); expect(channelProfile()).toBe("gateway"); await input.onEngineEvent?.({ type: "assistant_text", text: "Goal progress fixture", delta: true }); return { goal }; }, getThreadGoal: async () => ({ goal }), clearThreadGoal: clear };
  const runtime = createCoreServiceRuntime(); gateway = await attachGateway({ ...options(), bridge, runtime });
  const c = await hub.store.createConversation("owner", ["alpha"], "Goals", "create");
  await send(c.id, `/goal ${goal.objective}`, "goal"); await until(async () => !runtime.activeRuns.has(`lark:${c.id}`));
  // Native completion retains the goal and usage until the user's clear.
  expect(clear).not.toHaveBeenCalled();
  await send(c.id, "/goal status", "status"); await send(c.id, "/goal clear", "clear");
  const body = (await hub.store.snapshot("owner", c.id)).messages.filter((m) => m.authorType === "bot").map((m) => blocksText(m.blocks)).join("\n");
  expect(body).toContain(goal.objective); expect(body).toContain("123"); expect(body).toContain("Goal progress fixture"); expect(clear).toHaveBeenCalledTimes(1); expect(engine).not.toHaveBeenCalled();
});

it("sanitizes actual engine choice cards, submits once and closes the original buttons", async () => {
  let choiceEvent: ((event: EngineStreamEvent) => void | Promise<void>) | undefined;
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>().mockResolvedValueOnce({ text: '[tool:{"name":"lark.card","payload":{"card":{"schema":"2.0","body":{"elements":[{"tag":"button","text":{"tag":"plain_text","content":"Continue"},"value":{"cctb_lark":"choice","label":"Continue","value":"continue_fixture","conversationKey":"lark:untrusted_other"}}]}}}}]' }).mockImplementation(async input => { choiceEvent = input.onEngineEvent; await emitScopedReport(input.onEngineEvent, "choice_review", "Choice background report"); return { text: "Choice accepted" }; });
  const runtime = createCoreServiceRuntime(); gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Choice", "create"); await send(c.id, "Show choices", "question");
  const card = (await hub.store.snapshot("owner", c.id)).messages.find((message) => buttons(message).some((button) => button.text === "Continue"))!; expect(card).toBeDefined();
  const button = buttons(card).find((button) => button.text === "Continue")!; expect(button.value).toMatchObject({ conversationKey: `lark:${c.id}`, value: "continue_fixture" });
  await Promise.all([tap(card, button, "choice_tap"), tap(card, button, "choice_tap")]);
  await until(async () => engine.mock.calls.length === 2 && !runtime.chatQueue.isBusy(`lark:${c.id}`));
  expect(engine.mock.calls[1]![0].text).toContain("continue_fixture"); expect(engine.mock.calls[1]![0].conversationKey).toBe(`lark:${c.id}`);
  expect(engine.mock.calls[1]![0].requestOutputDir).toBe(path.join(stateDir, "workspace", ".tarobot-out", card.id));
  const settled = (await hub.store.snapshot("owner", c.id)).messages.find((message) => message.id === card.id)!;
  expect(buttons(settled).every((button) => button.disabled)).toBe(true);
  const background = (await hub.store.snapshot("owner", c.id)).messages.find(message => blocksText(message.blocks).includes("Choice background report"))!;
  expect(background.blocks.some(block => block.type === "card" && backgroundTaskNotice(block)?.origin === "bound" && block.extra?.scopedRun)).toBe(true);
  expect(background.replyTo).toBe(card.id); expect(buttons(background)).toHaveLength(0);
  expect(JSON.parse(JSON.stringify(settled.blocks).replaceAll(c.id, "conversation_fixture"))).toMatchSnapshot("preserved_choice_submitted");
  await tap(card, button, "choice_repeat_new_id"); expect(engine).toHaveBeenCalledTimes(2);
  await withChannelProfile("feishu", () => choiceEvent?.({ type: "task_notification", origin: "unattributed", text: "## Late choice report" }));
  const lateChoice = (await hub.store.snapshot("owner", c.id)).messages.find(m => blocksText(m.blocks).includes("Late choice report"))!;
  expect(lateChoice.replyTo).toBeUndefined();
  expect(lateChoice.blocks.some(b => b.type === "card" && backgroundTaskNotice(b)?.origin === "unattributed")).toBe(true);
  expect(blocksText(lateChoice.blocks)).toContain("## Late choice report");

});

it("creates a board task and applies its actual translated Ready button", async () => {
  const engine = vi.fn(async () => ({ text: "unused" })); gateway = await attachGateway({ ...options(), runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Board", "create"); await send(c.id, "/board add Verify client board", "add");
  const board = new BoardStore(stateDir); const task = (await board.listTasks())[0]!; expect(task.title).toBe("Verify client board"); expect(task.status).toBe("todo");
  await send(c.id, `/board show ${task.id}`, "show");
  const card = (await hub.store.snapshot("owner", c.id)).messages.find((message) => buttons(message).some((button) => JSON.stringify(button.value).includes(`/board ready ${task.id}`)))!;
  expect(card).toBeDefined(); const button = buttons(card).find((button) => JSON.stringify(button.value).includes(`/board ready ${task.id}`))!;
  await tap(card, button, "board_ready"); await until(async () => (await board.getTask(task.id))?.status === "ready");
  expect(engine).not.toHaveBeenCalled();
});

it.each(["AskUserQuestion", "Bash"])("stopping a pending %s closes the same native card without CardKit", async (toolName) => {
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: async (input) => {
    await input.onApprovalRequest!({ engine: "claude", toolName, toolInput: toolName === "AskUserQuestion" ? { questions: [{ question: "Choose one", options: [{ label: "First" }, { label: "Second" }] }] } : { command: "echo fixture" } });
    return { text: "Stopped approval fixture" };
  } } });
  expect("rawClient" in gateway).toBe(false);
  const c = await hub.store.createConversation("owner", ["alpha"], "Pending approval", "create");
  await hub.store.sendMessage("owner", { conversationId: c.id, clientMsgId: "ask", text: "Ask a question", attachments: [] });
  await until(async () => !![...runtime.pendingApprovals.values()][0]?.managedCard);
  const handle = [...runtime.pendingApprovals.values()][0]!.managedCard!; expect(handle.native).toBe(true);
  await gateway.onCall!("stop", { conversationId: c.id });
  await until(async () => (await hub.store.pendingForBot("alpha")).length === 0 && runtime.pendingApprovals.size === 0);
  await until(async () => { const card = (await hub.store.snapshot("owner", c.id)).messages.find((message) => message.id === handle.messageId)!; return card.version > 1 && buttons(card).length === 0; });
  const card = (await hub.store.snapshot("owner", c.id)).messages.find((message) => message.id === handle.messageId)!;
  expect(blocksText(card.blocks)).toMatch(/取消|cancelled/);
  expect(card.blocks).toMatchSnapshot(`${toolName}_cancelled`);
});

it.each(["AskUserQuestion", "Bash"])("a late %s send receipt cannot resurrect a cancelled native card", async (toolName) => {
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: async (input) => {
    await input.onApprovalRequest!({ engine: "claude", toolName, toolInput: toolName === "AskUserQuestion" ? { questions: [{ question: "Choose one", options: [{ label: "First" }, { label: "Second" }] }] } : { command: "echo fixture" } });
    return { text: "Cancelled before receipt" };
  } } });
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); let lateId: string | undefined;
  const originalSend = gateway.send.bind(gateway);
  vi.spyOn(gateway, "send").mockImplementation(async (to, content, opts) => {
    const pending = [...runtime.pendingApprovals.values()][0];
    const hold = pending && JSON.stringify(content).includes(pending.requestId);
    const receipt = await originalSend(to, content, opts);
    if (hold) { lateId = receipt.messageId; await gate; }
    return receipt;
  });
  const c = await hub.store.createConversation("owner", ["alpha"], "Late card", "create");
  try {
    await hub.store.sendMessage("owner", { conversationId: c.id, clientMsgId: "ask", text: "Ask", attachments: [] });
    await until(async () => !!lateId); expect([...runtime.pendingApprovals.values()][0]?.managedCard).toBeUndefined();
    await gateway.onCall!("stop", { conversationId: c.id });
    await until(async () => runtime.pendingApprovals.size === 0); release();
    await until(async () => { const message = (await hub.store.snapshot("owner", c.id)).messages.find((m) => m.id === lateId)!; return message.version > 1 && buttons(message).length === 0; });
    const message = (await hub.store.snapshot("owner", c.id)).messages.find((m) => m.id === lateId)!; expect(blocksText(message.blocks)).toMatch(/取消|cancelled/);
  } finally { release(); }
});

it("registers and removes a mini-bus peer within the client's group scope", async () => {
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "en", groupMode: { enabled: true } }));
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('beta','Beta',?)", [hashSecret("fixture-beta")]);
  const engine = vi.fn(async () => ({ text: "unused" })); gateway = await attachGateway({ ...options(), runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha", "beta"], "Mini group", "create"); const mini = new MiniBusStore(stateDir); const chatId = stableCoreNumericId(`lark-group:${c.id}`);
  await send(c.id, "/mini here editor", "here"); expect(await mini.getPeer(chatId, "editor")).toMatchObject({ conversationKey: `lark:${c.id}` });
  await send(c.id, "/mini list", "list"); expect((await hub.store.snapshot("owner", c.id)).messages.some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("editor"))).toBe(true);
  await send(c.id, "/mini remove editor", "remove"); expect(await mini.getPeer(chatId, "editor")).toBeNull(); expect(engine).not.toHaveBeenCalled();
});

it("runs fan, ask and verify through the shared Agent Bus dispatcher with Gateway replies", async () => {
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "en", disableRuntimeTimeout: true }));
  const delegate = vi.fn(async () => ({ success: true, text: "peer answer" }));
  let original!: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async input => { expect(channelProfile()).toBe("gateway"); original ??= input; return { text: "draft answer" }; });
  const runtime = createCoreServiceRuntime({ busRuntime: { loadBusConfig: async () => ({ peers: "*" as const, maxDepth: 3, port: 0, secret: "fixture-secret", parallel: ["beta"], chain: [], verifier: "beta", crew: null }), delegateToInstance: delegate } });
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const conversation = await hub.store.createConversation("owner", ["alpha"], "Bus workflows", "create");
  for (const [id, text] of [["fan", "/fan compare this"], ["ask", "/ask beta inspect this"], ["verify", "/verify check this"]]) {
    await hub.store.sendMessage("owner", { conversationId: conversation.id, clientMsgId: id!, text: text!, attachments: [] });
    await until(async () => (await hub.store.pendingForBot("alpha")).length === 0);
  }
  expect(engine).toHaveBeenCalledTimes(2); expect(delegate).toHaveBeenCalledTimes(3);
  expect(engine.mock.calls.every(([input]) => input.disableRuntimeTimeout === true)).toBe(true);
  expect(delegate).toHaveBeenNthCalledWith(1, expect.objectContaining({ targetInstance: "beta", prompt: "compare this" }));
  expect(delegate).toHaveBeenNthCalledWith(2, expect.objectContaining({ targetInstance: "beta", prompt: "inspect this" }));
  expect(delegate).toHaveBeenNthCalledWith(3, expect.objectContaining({ targetInstance: "beta", prompt: expect.stringContaining("draft answer") }));
  const messages = (await hub.store.snapshot("owner", conversation.id)).messages.filter((message) => message.authorType === "bot");
  expect(messages.map((message) => blocksText(message.blocks)).join("\n")).toContain("peer answer"); expect(messages.every((message) => message.conversationId === conversation.id)).toBe(true);
  await withChannelProfile("feishu", () => emitScopedReport(original.onEngineEvent, "bus_review", "Original bus follow-up"));
  const updated = (await hub.store.snapshot("owner", conversation.id)).messages;
  const report = updated.find(m => m.blocks.some(b => b.type === "card" && b.extra?.scopedRun))!;
  expect(report.replyTo).toBe(updated.find(m => m.clientMsgId === "fan")!.id);
  expect(blocksText(report.blocks)).toContain("Original bus follow-up"); expect(buttons(report)).toHaveLength(0);
  expect(runtime.activeRuns.size).toBe(0);
});

it("three actual cron reminders become three independent client messages and push records", async () => {
  const engine = vi.fn(async () => ({ text: "must not invoke the engine for reminders" }));
  gateway = await attachGateway({ ...options(), runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: engine } });
  const conversation = await hub.store.createConversation("owner", ["alpha"], "Reminders", "create"); const store = new CronStore(stateDir); const now = Date.now();
  await hub.store.db.run("INSERT INTO devices VALUES('device','owner','Fixture','android','fixture',0,?,?,?)", [now, now, JSON.stringify({ provider: "fcm", token: "fixture_" + "x".repeat(40) })]);
  await hub.store.db.run("INSERT INTO device_preferences VALUES('device',?)", [JSON.stringify(notificationPreferencesSchema.parse({ enabled: true }))]);
  const job = await store.add({ channel: "lark", chatId: 1, userId: 2, chatType: "private", cronExpr: "0 9 * * *", prompt: "Reminder fixture", larkChatId: conversation.id, conversationKey: `lark:${conversation.id}`, deliveryMode: "notify" });
  for (let i = 0; i < 3; i++) await gateway.runCron!(job);
  const messages = (await hub.store.snapshot("owner", conversation.id)).messages; expect(messages).toHaveLength(3); expect(new Set(messages.map((message) => message.id)).size).toBe(3);
  const pushes = await hub.store.db.all<{ payload_json: string }>("SELECT payload_json FROM push_outbox"); expect(pushes).toHaveLength(3); expect(new Set(pushes.map((row) => JSON.parse(row.payload_json).messageId)).size).toBe(3); expect(engine).not.toHaveBeenCalled();
});

it("keeps muted scheduled tasks silent even if the engine calls native file delivery", async () => {
  const workspace = path.join(stateDir, "workspace"); await mkdir(workspace);
  const artifact = path.join(workspace, "silent.txt"); await writeFile(artifact, "scheduled artifact");
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    await input.appPlatformTools!.call({ name: "app_send_file", arguments: { path: artifact, kind: "file" }, callId: "muted-file", sessionId: "cron-thread", abortSignal: input.abortSignal! });
    return { text: "Scheduled result" };
  });
  gateway = await attachGateway({ ...options(), runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: engine } });
  const conversation = await hub.store.createConversation("owner", ["alpha"], "Silent task", "create");
  const job = await new CronStore(stateDir).add({ channel: "lark", chatId: 1, userId: 2, chatType: "private", cronExpr: "0 9 * * *", prompt: "Prepare a file silently", larkChatId: conversation.id, conversationKey: `lark:${conversation.id}`, deliveryMode: "agent", mute: true });
  await gateway.runCron!(job);
  expect(engine).toHaveBeenCalledTimes(1);
  expect(engine.mock.calls[0]![0].requestOutputDir).toBe(path.join(stateDir, "workspace", ".tarobot-out", `cron-${job.id}`));
  expect((await hub.store.snapshot("owner", conversation.id)).messages).toHaveLength(0);
});

it("reports a real Hub upload limit as unpublished and succeeds after reducing the file", async () => {
  await hub.close(); hub = await HubServer.start({ stateDir: path.join(root, "hub"), maxFileBytes: 4 });
  const workspace = path.join(stateDir, "workspace"); await mkdir(workspace);
  const artifact = path.join(workspace, "limited.txt"); await writeFile(artifact, "too large");
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    const call = (callId: string) => input.appPlatformTools!.call({ name: "app_send_file", arguments: { path: artifact, kind: "file" }, callId, sessionId: "limited-thread", abortSignal: input.abortSignal! });
    expect(JSON.parse((await call("large")).text)).toMatchObject({ error: "too-large", published: false, status: 413 });
    await writeFile(artifact, "ok");
    expect(JSON.parse((await call("small")).text)).toMatchObject({ delivered: true, size: 2 });
    return { text: "Sent the smaller file" };
  });
  gateway = await attachGateway({ ...options(), runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: engine } });
  const conversation = await hub.store.createConversation("owner", ["alpha"], "Limited upload", "create");
  await send(conversation.id, "Prepare a file", "question");
  const files = (await hub.store.snapshot("owner", conversation.id)).messages.flatMap((message) => message.blocks).filter((block) => block.type === "file");
  expect(files).toHaveLength(1); expect(await gateway.downloadResource(files[0]!.attachmentId)).toEqual(Buffer.from("ok"));
});

it("scheduled long answers retain Gateway instructions and never use overflow documents, including failed card delivery", async () => {
  const answer = "定时任务结果".repeat(9000) + "\nCRON-END";
  const forbidden = vi.fn(async (): Promise<never> => { throw new Error("feishu_cli_forbidden"); });
  const runtime = createCoreServiceRuntime({ createDocument: forbidden, createChat: forbidden, detectLarkCli: forbidden });
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: async (input) => { expect(channelProfile()).toBe("gateway"); expect(input.instructions).toContain("TaroBird App"); expect(input.instructions).not.toContain("tarocub gdocs"); return { text: answer }; } } });
  const conversation = await hub.store.createConversation("owner", ["alpha"], "Scheduled answer", "create"); const store = new CronStore(stateDir);
  const job = await store.add({ channel: "lark", chatId: 1, userId: 2, chatType: "private", cronExpr: "0 9 * * *", prompt: "Long result", larkChatId: conversation.id, conversationKey: `lark:${conversation.id}`, deliveryMode: "agent" });
  // A lost/invalid card must fall back to native text, never a Feishu document.
  vi.spyOn(gateway, "updateCard").mockRejectedValue(new Error("fixture_card_update_failed"));
  const send = gateway.send.bind(gateway); vi.spyOn(gateway, "send").mockImplementation(async (to, content, opts) => { if (typeof content === "object" && content && "card" in content) throw new Error("fixture_card_send_failed"); return send(to, content, opts); });
  await gateway.runCron!(job); const body = (await hub.store.snapshot("owner", conversation.id)).messages.map((message) => blocksText(message.blocks)).join("\n");
  expect(body).toContain(answer); expect(forbidden).not.toHaveBeenCalled();
}, 20_000);

it("cannot route a failed or unavailable Gateway cron to the real Feishu surface", async () => {
  const store = new CronStore(stateDir); const job = await store.add({ channel: "lark", chatId: 1, userId: 2, cronExpr: "0 9 * * *", prompt: "Scheduled fixture", larkChatId: "gw_fixture", deliveryMode: "notify" });
  const send = vi.fn(async () => ({ messageId: "forbidden" })); const channel: CoreChannelLike = { send, stream: async () => ({ messageId: "forbidden" }), updateCard: async () => undefined, downloadResource: async () => Buffer.alloc(0) };
  await expect(sendCoreCronFailureNotification(channel, job, "Gateway offline")).rejects.toThrow("gateway_channel_required");
  await expect(buildCoreCronExecutor({ channel, stateDir, runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async () => ({ text: "never" }) } })(job)).rejects.toThrow("gateway_channel_required");
  expect(send).not.toHaveBeenCalled();
});


it("answers a live native async question without waiting behind its own turn", async () => {
  const runtime = createCoreServiceRuntime();
  let answer!: (result: { text: string }) => void;
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async (input) => {
    const completion = new Promise<{ text: string }>(resolve => { answer = resolve; });
    await input.onEngineEvent?.({ type: "user_input_request", toolName: "request_user_input_async", requestId: "native-question", toolInput: { questions: [{ title: "How should I handle these items?" }, { title: "Choose a color", options: ["Orange", "Blue"] }] } });
    return completion;
  });
  const steer = vi.fn<NonNullable<CoreBridgeLike["steerActiveTurn"]>>(async input => {
    expect(input.isCurrentTurn?.()).toBe(true);
    expect(input.text).toContain("Orange");
    expect(input.text).toContain("Keep the separate items");
    answer({ text: "QUESTION_OK Orange" }); return true;
  });
  gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine, supportsSteering: () => true, steerActiveTurn: steer } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Async question", "create_async");
  await hub.store.sendMessage("owner", { conversationId: c.id, clientMsgId: "async_question", text: "Ask me", attachments: [] });
  await until(async () => [...runtime.pendingApprovals.values()].some(card => Boolean(card.managedCard)));
  const card = (await hub.store.snapshot("owner", c.id)).messages.find(m => buttons(m).some(b => b.name === "askq_submit"))!;
  const button = buttons(card).find(b => b.name === "askq_submit")!;
  expect(card).toBeDefined();
  const formValues = { q0_other: "Keep the separate items", q1: "0" };
  await tap(card, button, "async_answer", formValues);
  await until(async () => !runtime.chatQueue.isBusy(`lark:${c.id}`));
  await tap(card, button, "async_answer_duplicate", formValues);
  expect(steer).toHaveBeenCalledTimes(1); expect(engine).toHaveBeenCalledTimes(1);
  expect((await hub.store.snapshot("owner", c.id)).messages.some(m => blocksText(m.blocks).includes("QUESTION_OK Orange"))).toBe(true);
});

// Drive the real App message handler and Hub storage: an old callback must keep
// its own request; recovery without an owner must never quote the new prompt.
it("preserves Claude background report provenance through stored cards and forwarding", async () => {
  let first: ((event: EngineStreamEvent) => Promise<void> | void) | undefined;
  let calls = 0;
  const bridge: CoreBridgeLike = { handleAuthorizedMessage: async input => {
    if (++calls === 1) { first = input.onEngineEvent; return { text: "First request acknowledged" }; }
    await first?.({ type: "task_notification", origin: "bound", status: "completed", taskId: "old", text: "## Report A\n\n~~~ts\nconst answer = 42;\n~~~" });
    await input.onEngineEvent?.({ type: "task_notification", origin: "unattributed", taskId: "recovered", text: "Recovered report" });
    return { text: "Answer B" };
  } };
  const runtime = createCoreServiceRuntime();
  gateway = await attachGateway({ ...options(), bridge, runtime });
  const chat = await hub.store.createConversation("owner", ["alpha"], "Reports", "create_reports");
  await send(chat.id, "Original request A", "a");
  await until(async () => (await hub.store.snapshot("owner", chat.id)).messages.some(m => blocksText(m.blocks).includes("First request acknowledged")));
  await send(chat.id, "New request B", "b");
  await until(async () => (await hub.store.snapshot("owner", chat.id)).messages.some(m => blocksText(m.blocks).includes("Answer B")));
  const messages = (await hub.store.snapshot("owner", chat.id)).messages;
  const original = messages.find(m => m.clientMsgId === "a")!;
  const report = messages.find(m => m.blocks.some(b => b.type === "card" && backgroundTaskNotice(b)?.origin === "bound"))!;
  expect(report.replyTo).toBe(original.id);
  expect(blocksText(report.blocks)).toContain("const answer = 42;");
  expect(JSON.stringify(report.blocks)).toContain("background_context");
  const recovered = messages.find(m => m.blocks.some(b => b.type === "card" && backgroundTaskNotice(b)?.origin === "unattributed"))!;
  expect(recovered.replyTo).toBeUndefined();
  expect(blocksText(recovered.blocks)).toContain("Background task update");
  expect(blocksText(recovered.blocks)).toContain("could not be confirmed");
  const snapshot = forwardedBlocks(report.blocks, new Map());
  expect(snapshot.some(b => b.type === "card" && backgroundTaskNotice(b))).toBe(false);
  expect(blocksText(snapshot)).toContain("Report A");
  expect(JSON.stringify(snapshot)).not.toContain("background_context");
  // Invoke a retained callback from OUTSIDE the Gateway's AsyncLocalStorage
  // dispatch, as a long-lived CLI subprocess or scheduler can do later.
  await first?.({ type: "task_notification", origin: "bound", status: "completed", text: "## Late report\n\nFull **formatting**." });
  const late = (await hub.store.snapshot("owner", chat.id)).messages.find(m => blocksText(m.blocks).includes("Late report"))!;
  expect(late.blocks.some(b => b.type === "card" && backgroundTaskNotice(b)?.origin === "bound")).toBe(true);
  expect(blocksText(late.blocks)).toContain("## Late report");
});

it("persists unconfirmed delivery on a static callback report with a missing attachment", async () => {
  let callback: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0]["onEngineEvent"];
  gateway = await attachGateway({ ...options(), runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: async input => { callback = input.onEngineEvent; return { text: "Started background work" }; } } });
  const chat = await hub.store.createConversation("owner", ["alpha"], "Failed artifact", "failed_artifact");
  await send(chat.id, "Prepare artifact", "start_artifact");
  await until(async () => (await hub.store.snapshot("owner", chat.id)).messages.some(message => blocksText(message.blocks).includes("Started background work")));
  await callback?.({ type: "task_notification", origin: "bound", status: "completed", text: `Final legacy artifact\n[send-file:${path.join(root, "missing.txt")}]` });
  const report = (await hub.store.snapshot("owner", chat.id)).messages.find(message => message.blocks.some(block => block.type === "card" && backgroundTaskNotice(block)));
  expect(report?.blocks.some(block => block.type === "card" && backgroundTaskNotice(block)?.delivery === "unconfirmed")).toBe(true);
});

it("stores an old callback's complete scoped review on one read-only report while a new request runs", async () => {
  let first!: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
  const review = { id: "review_origin_a", kind: "background" as const, label: "Original report" };
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async input => {
    if (engine.mock.calls.length === 1) { first = input; return { text: "Original task started" }; }
    await first.onEngineEvent?.({ type: "scoped", scope: review, origin: "bound", event: { type: "tool_use", toolName: "Read", toolUseId: "read_report", toolInput: { file_path: "report.md" } } });
    await first.onEngineEvent?.({ type: "scoped", scope: review, origin: "bound", event: { type: "thinking", text: "Review evidence from original request" } });
    await input.onEngineEvent?.({ type: "assistant_text", text: "Current request answer" });
    await first.onEngineEvent?.({ type: "scoped", scope: review, origin: "bound", event: { type: "tool_result", toolUseId: "read_report", output: "Original evidence verified" } });
    await first.onEngineEvent?.({ type: "scoped", scope: review, origin: "bound", event: { type: "scope_status", status: "done" } });
    await first.onEngineEvent?.({ type: "task_notification", scopeId: review.id, origin: "bound", status: "completed", text: "Final original report" });
    return { text: "Current request answer" };
  });
  const runtime = createCoreServiceRuntime(); gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Scoped reports", "scoped_reports");
  await send(c.id, "Original request", "origin_a"); await send(c.id, "Current request", "current_b");
  const messages = (await hub.store.snapshot("owner", c.id)).messages;
  const origin = messages.find(m => m.clientMsgId === "origin_a")!;
  const reports = messages.filter(m => m.blocks.some(b => b.type === "card" && b.extra?.scopedRun));
  expect(reports).toHaveLength(1); const report = reports[0]!;
  expect(report.replyTo).toBe(origin.id); expect(blocksText(report.blocks)).toContain("Final original report"); expect(buttons(report)).toHaveLength(0);
  expect(report.blocks.some(b => b.type === "card" && b.extra?.scopedTask && (b.extra.scopedTask as { label: string }).label === review.label)).toBe(true);
  expect(report.blocks.some(b => b.type === "card" && anyRun(b)?.phase === "done")).toBe(true);
  const journal = await new RunJournal(hub.store).read("owner", report.id, 0, "", true);
  expect(journal.entries).toContainEqual(expect.objectContaining({ scope: review, text: "Review evidence from original request" }));
  expect(journal.entries).toContainEqual(expect.objectContaining({ scope: review, callId: "read_report", output: "Original evidence verified", status: "done" }));
  expect(messages.filter(m => blocksText(m.blocks).includes("Final original report"))).toHaveLength(1);
  const current = messages.find(m => blocksText(m.blocks).includes("Current request answer"))!;
  expect(JSON.stringify(await new RunJournal(hub.store).read("owner", current.id, 0, "", true))).not.toContain("Original evidence");
});

it("retains scoped process and final reports from scheduled tasks while muted runs remain silent", async () => {
  let callback: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0]["onEngineEvent"];
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async input => { callback = input.onEngineEvent; return { text: "Scheduled task started" }; });
  gateway = await attachGateway({ ...options(), runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Scheduled scopes", "scheduled_scopes");
  const store = new CronStore(stateDir);
  const job = await store.add({ channel: "lark", chatId: 1, userId: 2, chatType: "private", cronExpr: "0 9 * * *", prompt: "Check report", larkChatId: c.id, conversationKey: `lark:${c.id}`, deliveryMode: "agent" });
  await gateway.runCron!(job);
  expect(callback).toBeTypeOf("function");
  const scope = { id: "scheduled_review", kind: "background" as const };
  await withChannelProfile("feishu", async () => {
    await callback?.({ type: "scoped", scope, origin: "bound", event: { type: "tool_use", toolName: "Read", toolUseId: "cron_read" } });
    await callback?.({ type: "scoped", scope, origin: "bound", event: { type: "scope_status", status: "done" } });
    await callback?.({ type: "task_notification", scopeId: scope.id, origin: "bound", status: "completed", text: "Scheduled final report" });
  });
  const messages = (await hub.store.snapshot("owner", c.id)).messages;
  const reports = messages.filter(m => m.blocks.some(b => b.type === "card" && b.extra?.scopedRun));
  expect(reports).toHaveLength(1); expect(blocksText(reports[0]!.blocks)).toContain("Scheduled final report");
  expect(buttons(reports[0]!)).toHaveLength(0);
  await gateway.runCron!({ ...job, mute: true });
  expect(callback).toBeUndefined();
  expect((await hub.store.snapshot("owner", c.id)).messages).toHaveLength(messages.length);
});

it("keeps an archive continuation's late scoped report on its original continuation card request", async () => {
  let origin!: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async input => { origin = input; return { text: "Archive analysis started" }; });
  const runtime = createCoreServiceRuntime(); gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Archive scope", "archive_scope");
  const conversationKey = `lark:${c.id}`, now = new Date().toISOString(), store = new FileWorkflowStore(stateDir);
  const extractedPath = path.join(stateDir, "workspace", "archive"); await mkdir(extractedPath, { recursive: true });
  await store.append({ uploadId: "archive_scope_fixture", chatId: stableCoreNumericId(conversationKey), userId: stableCoreNumericId("user:gwuser_owner"),
    kind: "archive", status: "awaiting_continue", sourceFiles: [], derivedFiles: [], summary: "An archive with report data", extractedPath, createdAt: now, updatedAt: now });
  const sent = await gateway.send(c.id, { card: { schema: "2.0", body: { elements: [{ tag: "button", text: { tag: "plain_text", content: "Continue Analysis" }, value: {
    cctb_lark: "continue_archive", conversationKey, bridgeChatType: "private", uploadId: "archive_scope_fixture",
  } }] } } });
  const card = (await hub.store.snapshot("owner", c.id)).messages.find(m => m.id === sent.messageId)!;
  await tap(card, buttons(card)[0]!, "archive_continue");
  await until(async () => engine.mock.calls.length === 1 && !runtime.chatQueue.isBusy(conversationKey));
  expect(origin.requestOutputDir).toBe(path.join(stateDir, "workspace", ".tarobot-out", card.id));
  expect((await store.find("archive_scope_fixture"))?.status).toBe("completed");
  await withChannelProfile("feishu", () => emitScopedReport(origin.onEngineEvent, "archive_review", "Archive background report"));
  const reports = (await hub.store.snapshot("owner", c.id)).messages.filter(m => m.blocks.some(b => b.type === "card" && b.extra?.scopedRun));
  expect(reports).toHaveLength(1); expect(reports[0]!.replyTo).toBe(card.id);
  expect(blocksText(reports[0]!.blocks)).toContain("Archive background report"); expect(buttons(reports[0]!)).toHaveLength(0);
  expect(runtime.activeRuns.size).toBe(0);
});

it("closes a message callback's process card when final report delivery throws", async () => {
  let origin!: Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
  const engine = vi.fn<CoreBridgeLike["handleAuthorizedMessage"]>(async input => { origin = input; return { text: "Report started" }; });
  const runtime = createCoreServiceRuntime(); gateway = await attachGateway({ ...options(), runtime, bridge: { handleAuthorizedMessage: engine } });
  const c = await hub.store.createConversation("owner", ["alpha"], "Failed scoped delivery", "failed_scoped_delivery");
  await send(c.id, "Start report", "start_failed_report");
  const scope = { id: "failed_delivery_review", kind: "background" as const };
  await origin.onEngineEvent?.({ type: "scoped", scope, origin: "bound", event: { type: "scope_status", status: "running" } });
  await origin.onEngineEvent?.({ type: "scoped", scope, origin: "bound", event: { type: "scope_status", status: "done" } });
  const failedDelivery = vi.spyOn(delivery, "deliverCoreResponse").mockRejectedValueOnce(new Error("final delivery unavailable"));
  try {
    await origin.onEngineEvent?.({ type: "task_notification", scopeId: scope.id, origin: "bound", status: "completed", text: "Unavailable final report" });
    const reports = (await hub.store.snapshot("owner", c.id)).messages.filter(m => m.blocks.some(b => b.type === "card" && b.extra?.scopedRun));
    expect(reports).toHaveLength(1);
    expect(reports[0]!.blocks.some(b => b.type === "card" && anyRun(b)?.phase === "partial")).toBe(true);
    expect(blocksText(reports[0]!.blocks)).toContain("could not be fully delivered");
    expect(blocksText(reports[0]!.blocks)).not.toContain("Unavailable final report");
  } finally { failedDelivery.mockRestore(); }
});
