import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AntigravityAcpAdapter,
  type AgyAcpChildProcess,
  type SpawnAgyAcp,
} from "../src/codex/antigravity-acp-adapter.js";
import { forwardedBlocks } from "../src/client-protocol/forwarding.js";
import { nativeRun, runOutcomeHint } from "../src/client-protocol/run.js";
import { runPlanPreview } from "../src/client-protocol/run-plan.js";
import { stopCoreConversation } from "../src/core/card-actions.js";
import { createCoreRunCardController } from "../src/core/message-handler.js";
import { buildCoreConversationKey } from "../src/core/message-normalizer.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { attachGateway } from "../src/gateway/service.js";
import { runBotMessagesCommand } from "../src/host-cli/bot-messages.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { initializeHost } from "../src/host-cli/setup.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { HubStore } from "../src/hub/store.js";

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

class FakeReadable extends EventEmitter {
  emitData(chunk: string): void { this.emit("data", chunk); }
  end(): void { this.emit("end"); }
}

class FakeWritable extends EventEmitter {
  constructor(private readonly onWrite?: (chunk: string) => void) { super(); }
  write(chunk: string | Uint8Array, callback?: (error?: Error | null) => void): boolean {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    this.onWrite?.(text);
    callback?.(null);
    return true;
  }
  end(chunkOrCb?: string | Uint8Array | (() => void), cb?: () => void): void {
    if (typeof chunkOrCb === "string" || chunkOrCb instanceof Uint8Array) this.write(chunkOrCb);
    (typeof chunkOrCb === "function" ? chunkOrCb : cb)?.();
  }
  destroy(): void {}
}

class FakeAcpServer {
  readonly prompts: JsonRpcMessage[] = [];
  readonly pendingPrompts = new Map<number | string, JsonRpcMessage>();
  private buffer = "";

  constructor(private readonly stdout: FakeReadable, public readonly sessionId: string) {}

  receive(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) this.handle(JSON.parse(line) as JsonRpcMessage);
  }

  send(msg: JsonRpcMessage): void { this.stdout.emitData(`${JSON.stringify(msg)}\n`); }

  sendUpdate(update: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: this.sessionId, update } });
  }

  text(text: string): void {
    this.sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  }

  tool(toolCallId: string, status: "in_progress" | "completed" | "failed", title = "run_command", output?: string): void {
    if (status === "in_progress") {
      this.sendUpdate({ sessionUpdate: "tool_call", toolCallId, title, status, rawInput: { command: "echo ok" } });
      return;
    }
    this.sendUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId,
      title,
      status,
      ...(output !== undefined ? { rawOutput: { stdout: output } } : {}),
    });
  }

  respondPrompt(stopReason = "end_turn"): void {
    const entry = [...this.pendingPrompts.entries()].at(-1);
    if (!entry) throw new Error("no pending prompt");
    this.pendingPrompts.delete(entry[0]);
    this.send({ jsonrpc: "2.0", id: entry[0], result: { stopReason } });
  }

  private handle(msg: JsonRpcMessage): void {
    if (msg.id === undefined) {
      if (msg.method === "session/cancel") {
        for (const [id] of [...this.pendingPrompts]) {
          this.pendingPrompts.delete(id);
          this.send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
        }
      }
      return;
    }
    if (msg.method === "initialize") {
      this.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } });
      return;
    }
    if (msg.method === "session/new") {
      this.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: this.sessionId, configOptions: [], modes: { currentModeId: "default" } } });
      return;
    }
    if (msg.method === "session/resume" || msg.method === "session/close") {
      this.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "session/prompt") {
      this.prompts.push(msg);
      this.pendingPrompts.set(msg.id, msg);
    }
  }
}

class FakeAcpChild extends EventEmitter implements AgyAcpChildProcess {
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  readonly stdin: FakeWritable;
  readonly server: FakeAcpServer;
  constructor(public readonly pid: number, sessionId: string) {
    super();
    this.server = new FakeAcpServer(this.stdout, sessionId);
    this.stdin = new FakeWritable((chunk) => this.server.receive(chunk));
  }
}

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

let root: string;
let hub: HubServer | undefined;
let control: (() => Promise<void>) | undefined;
const gateways: GatewayChannel[] = [];
const adapters: AntigravityAcpAdapter[] = [];

beforeEach(async () => {
  for (const key of ["TAROBOT_ACTIVE_INSTANCE", "TAROBOT_INSTANCE", "TAROBOT_ACTIVE_STATE_DIR", "TAROBOT_STATE_DIR", "TAROBOT_MESSAGE_ID"]) {
    vi.stubEnv(key, undefined);
  }
  root = await mkdtemp(path.join(os.tmpdir(), "delegated-outcomes-"));
  await initializeHost(root, "Local");
  hub = await HubServer.start({ stateDir: root });
  control = await startHubControl(
    root,
    { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey },
    () => {},
    { enrollController: (value) => hub!.enrollLocalController(value) },
  );
  const client = await LocalHostClient.connect(root, { enroll: true });
  client.close();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const gw of gateways.splice(0)) await gw.disconnect();
  for (const adapter of adapters.splice(0)) await adapter.destroy();
  await control?.();
  control = undefined;
  await hub?.close();
  hub = undefined;
  await rm(root, { recursive: true, force: true });
});

async function setupBot(botId: string, engine = "antigravity"): Promise<{ secret: string; stateDir: string; configPath: string }> {
  const secret = randomBytes(32).toString("base64url");
  const stateDir = path.join(root, "bots", botId);
  await mkdir(stateDir, { recursive: true });
  const configPath = path.join(stateDir, "config.json");
  await writeFile(configPath, JSON.stringify({ engine, approvalMode: "bypass", locale: "zh" }));
  await hub!.store.db.run("INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,?)", [botId, botId, hashSecret(secret), engine]);
  return { secret, stateDir, configPath };
}

function makeAdapterBridge(adapter: AntigravityAcpAdapter): CoreBridgeLike {
  const sessions = new Map<string, string>();
  return {
    handleAuthorizedMessage: async (input) => {
      const key = String(input.conversationKey ?? input.chatId);
      const sessionId = sessions.get(key) ?? `tarobot-${key}`;
      const result = await adapter.sendUserMessage(sessionId, {
        text: input.text ?? "",
        files: [],
        abortSignal: input.abortSignal,
        locale: input.locale,
        onProgress: input.onProgress,
        onEngineEvent: input.onEngineEvent,
      });
      if (result.sessionId) sessions.set(key, result.sessionId);
      return { text: result.text };
    },
  };
}

describe("delegated turn outcomes & Antigravity runtime policy end-to-end (#371)", () => {
  it("reports polling timeout vs runtime_limit on the same delegated message, preserves progress in card & reopened history, and stays backward compatible", async () => {
    await setupBot("sender", "codex");
    const { secret, stateDir, configPath } = await setupBot("receiver", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "receiver" });

    const children: FakeAcpChild[] = [];
    const spawnFn: SpawnAgyAcp = () => {
      const child = new FakeAcpChild(9000 + children.length, SESSION_A);
      children.push(child);
      return child;
    };
    // Shortened turnTimeoutMs (650ms) with periodic progress every 120ms (< 400ms inactivity) triggers runtime_limit cleanly.
    const adapter = new AntigravityAcpAdapter("agy", {
      workspacePath: stateDir,
      configPath,
      brainDir: path.join(stateDir, "brain"),
      spawnFn,
      killProcessTreeFn: () => {},
      turnTimeoutMs: 650,
      inactivityTimeoutMs: 400,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(adapter);

    const gateway = await attachGateway({
      stateDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId: "receiver",
      engine: "antigravity",
      runtime: createCoreServiceRuntime(),
      bridge: makeAdapterBridge(adapter),
    });
    gateways.push(gateway);

    const taskFile = path.join(root, "task-limit.txt");
    await writeFile(taskFile, "Review PR #1 through PR #5.");
    const sent: any = await runBotMessagesCommand(root, "send", {
      to: "Local/receiver",
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_runtime_limit_1",
    });
    const to = `${sent.hostId}/${sent.botId}/${sent.conversationId}`;
    await waitFor(() => children[0]?.server.prompts.length === 1);
    const server = children[0]!.server;

    // Emit verifiable periodic progress so inactivity does NOT trip before the shortened runtime limit.
    let progressTick = 0;
    const progressTimer = setInterval(() => {
      progressTick += 1;
      server.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: `call_${progressTick}`,
        name: "run_command",
        kind: "execute",
        title: `check PR #${progressTick}`,
        status: "in_progress",
        rawInput: { CommandLine: `echo pr-${progressTick}` },
      });
      server.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: `call_${progressTick}`,
        status: "completed",
        rawOutput: { output: `pr-${progressTick}-ok`, exit_code: 0 },
      });
      if (progressTick === 1) {
        server.text("Completed PR #1 and #2. Next I will inspect PR #3.");
      }
    }, 120);

    try {
      await waitFor(() => progressTick >= 1);
      // 1. Caller polling timeout while the delegated turn is still actively progressing.
      const pollingTimeout: any = await runBotMessagesCommand(root, "wait", {
        to,
        message: sent.messageId,
        "source-bot": "sender",
        timeout: "0",
      });
      expect(pollingTimeout).toMatchObject({
        status: "timeout",
        deliveryStatus: "pending",
        replyReceived: false,
        turnOutcome: "pending",
      });
      // Still only 1 submission on the worker (never resubmitted).
      expect(server.prompts).toHaveLength(1);

      // 2. Re-wait on the EXACT SAME delegated messageId after the engine stops at its runtime limit.
      const settled: any = await runBotMessagesCommand(root, "wait", {
        to,
        message: sent.messageId,
        "source-bot": "sender",
        timeout: "5",
      });
      // Legacy callers keep status="completed" + text + files; structured callers read replyReceived + turnOutcome + limitMinutes.
      expect(settled).toMatchObject({
        status: "completed",
        replyReceived: true,
        turnOutcome: "runtime_limit",
        limitMinutes: 1,
      });
      expect(settled.text).toContain("Completed PR #1 and #2. Next I will inspect PR #3.");
      expect(server.prompts).toHaveLength(1);
    } finally {
      clearInterval(progressTimer);
    }

    // 3. Verify the persisted conversation card for the EXACT SAME message live AND after reopening HubStore (revisited history).
    const readPersistedCard = async (store: HubStore) => {
      const list = await store.listMessages("owner", sent.conversationId);
      const replyMsg = list.messages.find((m) => m.authorType === "bot" && m.replyTo === sent.messageId);
      expect(replyMsg).toBeDefined();
      const card = replyMsg!.blocks.find((b) => b.type === "card");
      expect(card && card.type === "card").toBe(true);
      if (!card || card.type !== "card") throw new Error("missing card");
      return { replyMsg: replyMsg!, card };
    };

    const live = await readPersistedCard(hub!.store);
    const liveRun = nativeRun(live.card);
    expect(liveRun?.phase).toBe("interrupted");
    expect(runOutcomeHint(live.card, liveRun)).toEqual({
      runId: liveRun!.id,
      revision: liveRun!.revision,
      reason: "runtime_limit",
      limitMinutes: 1,
    });
    expect(JSON.stringify(live.card)).toContain("Completed PR #1 and #2. Next I will inspect PR #3.");
    expect(JSON.stringify(live.card)).toContain("run_stop_notice");
    expect(JSON.stringify(live.card)).toContain("已达运行时限");
    // Forwarding strips internal runOutcome hint cleanly.
    const forwarded = forwardedBlocks([live.card]);
    expect(forwarded[0]?.type === "card" ? forwarded[0].extra?.runOutcome : undefined).toBeUndefined();

    // Outgoing trace marks the delegation as non-success (not falsely "replied").
    const comms = await hub!.botMessages.listConversationComms("owner", sent.conversationId);
    expect(comms.items.every((item) => item.status !== "replied")).toBe(true);

    // Close Hub and reopen SQLite directly to verify revisited history reads the exact same runtime_limit outcome.
    await gateway.disconnect();
    gateways.length = 0;
    await control?.();
    control = undefined;
    await hub!.close();
    hub = undefined;

    const reopened = await HubStore.open(root);
    try {
      const revisited = await readPersistedCard(reopened);
      const revisitedRun = nativeRun(revisited.card);
      expect(revisitedRun?.phase).toBe("interrupted");
      expect(runOutcomeHint(revisited.card, revisitedRun)).toEqual({
        runId: revisitedRun!.id,
        revision: revisitedRun!.revision,
        reason: "runtime_limit",
        limitMinutes: 1,
      });
    } finally {
      await reopened.db.close();
    }
  }, 20_000);

  it("distinguishes inactivity_timeout, cancelled, genuine failed (before/after output), incomplete (no reply / non-done), and active-work completed with attachments & archive re-read", async () => {
    await setupBot("sender", "codex");
    const { secret: agySecret, stateDir: agyDir, configPath: agyConfig } = await setupBot("agybot", "antigravity");
    const { secret: ctlSecret, stateDir: ctlDir } = await setupBot("ctlbot", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "agybot" });
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "ctlbot" });

    // A. Real AntigravityAcpAdapter with default policy (turnTimeoutMs omitted = null) and 220ms inactivity watchdog.
    const agyChildren: FakeAcpChild[] = [];
    const agyAdapter = new AntigravityAcpAdapter("agy", {
      workspacePath: agyDir,
      configPath: agyConfig,
      brainDir: path.join(agyDir, "brain"),
      spawnFn: () => {
        const child = new FakeAcpChild(9100 + agyChildren.length, SESSION_A);
        agyChildren.push(child);
        return child;
      },
      killProcessTreeFn: () => {},
      inactivityTimeoutMs: 220,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(agyAdapter);
    const agyGw = await attachGateway({
      stateDir: agyDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret: agySecret,
      botId: "agybot",
      engine: "antigravity",
      runtime: createCoreServiceRuntime(),
      bridge: makeAdapterBridge(agyAdapter),
    });
    gateways.push(agyGw);

    // 1. Active work under default Antigravity policy continues with verifiable tool results past 600ms (> 2.5x inactivity) and finishes cleanly with an attachment.
    const task1 = path.join(root, "t1.txt");
    await writeFile(task1, "Active work finishing cleanly");
    const sentOk: any = await runBotMessagesCommand(root, "send", {
      to: "Local/agybot",
      "source-bot": "sender",
      "text-file": task1,
      "request-id": "req_active_ok",
    });
    const agyTo = `${sentOk.hostId}/${sentOk.botId}/${sentOk.conversationId}`;
    await waitFor(() => agyChildren[0]?.server.prompts.length === 1);
    for (let step = 1; step <= 6; step++) {
      await sleep(100);
      agyChildren[0]!.server.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: `ok_call_${step}`,
        name: "run_command",
        kind: "execute",
        title: `step ${step}`,
        status: "in_progress",
      });
      agyChildren[0]!.server.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: `ok_call_${step}`,
        status: "completed",
        rawOutput: { output: `ok-${step}`, exit_code: 0 },
      });
    }
    expect(agyChildren[0]!.server.prompts).toHaveLength(1);
    const artifactBytes = Buffer.from("verified-report-payload");
    const artifactId = await hub!.attachments.importForBot("agybot", {
      conversationId: sentOk.conversationId,
      name: "summary.txt",
      mime: "text/plain",
      size: artifactBytes.length,
      sha256: createHash("sha256").update(artifactBytes).digest("hex"),
    }, artifactBytes);
    await hub!.store.publishBotMessage("agybot", {
      conversationId: sentOk.conversationId,
      replyTo: sentOk.messageId,
      blocks: [{ type: "file", attachmentId: artifactId, name: "summary.txt", mime: "text/plain", size: artifactBytes.length }],
    });
    agyChildren[0]!.server.text("Final verified report complete.");
    agyChildren[0]!.server.respondPrompt("end_turn");

    const okWait: any = await runBotMessagesCommand(root, "wait", {
      to: agyTo,
      message: sentOk.messageId,
      "source-bot": "sender",
      out: path.join(root, "downloads"),
      timeout: "5",
    });
    expect(okWait).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "completed",
    });
    expect(okWait.files).toHaveLength(1);
    expect((await readFile(okWait.files[0].path)).equals(artifactBytes)).toBe(true);
    expect(okWait.files[0].sha256).toBe(createHash("sha256").update(artifactBytes).digest("hex"));

    // 2. Genuinely idle turn after partial progress stops as inactivity_timeout (NOT failed, NOT completed).
    const task2 = path.join(root, "t2.txt");
    await writeFile(task2, "Turn that goes silent");
    const sentIdle: any = await runBotMessagesCommand(root, "send", {
      to: agyTo,
      "source-bot": "sender",
      "text-file": task2,
      "request-id": "req_inactivity",
    });
    await waitFor(() => agyChildren[0]?.server.prompts.length === 2);
    agyChildren[0]!.server.text("Started step 1, waiting for upstream tool.");
    const idleWait: any = await runBotMessagesCommand(root, "wait", {
      to: agyTo,
      message: sentIdle.messageId,
      "source-bot": "sender",
      timeout: "5",
    });
    expect(idleWait).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "inactivity_timeout",
      limitMinutes: 1,
    });
    const idleMsgs = await hub!.store.listMessages("owner", sentIdle.conversationId);
    const idleCard = idleMsgs.messages.find((m) => m.replyTo === sentIdle.messageId)?.blocks.find((b) => b.type === "card");
    expect(idleCard && idleCard.type === "card" ? runOutcomeHint(idleCard, nativeRun(idleCard)) : undefined).toMatchObject({
      reason: "inactivity_timeout",
      limitMinutes: 1,
    });

    // Archiving preserves exact-ID re-read semantics for the completed message and reuses downloaded attachment.
    await hub!.store.updateConversation("owner", sentOk.conversationId, { archived: true });
    const archivedReRead: any = await runBotMessagesCommand(root, "wait", {
      to: agyTo,
      message: sentOk.messageId,
      "source-bot": "sender",
      out: path.join(root, "downloads"),
      timeout: "0",
    });
    expect(archivedReRead).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "completed",
    });
    expect(archivedReRead.files[0].path).toBe(okWait.files[0].path);

    // B. Controllable Gateway + Core runtime for manual cancel, genuine failure (before/after output), and incomplete cases.
    let mode: "cancel" | "fail_empty" | "fail_partial" = "cancel";
    let cancelReady!: () => void;
    let cancelConversationKey = "";
    const cancelReadyPromise = new Promise<void>((resolve) => { cancelReady = resolve; });
    const ctlRuntime = createCoreServiceRuntime();
    const ctlGw = await attachGateway({
      stateDir: ctlDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret: ctlSecret,
      botId: "ctlbot",
      engine: "antigravity",
      runtime: ctlRuntime,
      bridge: {
        handleAuthorizedMessage: async (input) => {
          if (mode === "cancel") {
            cancelConversationKey = input.conversationKey ?? buildCoreConversationKey(String(input.chatId));
            await input.onEngineEvent?.({ type: "assistant_text", text: "Halfway through manual-stop task.", delta: false });
            await input.onProgress?.("Halfway through manual-stop task.");
            cancelReady();
            await new Promise<void>((resolve) => {
              if (input.abortSignal?.aborted) { resolve(); return; }
              input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            });
            throw new Error("Task was stopped by user");
          }
          if (mode === "fail_empty") {
            throw new Error("Upstream API 500 Internal Server Error");
          }
          await input.onEngineEvent?.({ type: "assistant_text", text: "Partial work before engine crash.", delta: false });
          await input.onProgress?.("Partial work before engine crash.");
          throw new Error("Upstream connection reset by peer");
        },
      },
    });
    gateways.push(ctlGw);

    // 3. Manual stop -> cancelled (distinct from runtime_limit, inactivity_timeout, failed, completed).
    const task3 = path.join(root, "t3.txt");
    await writeFile(task3, "Run cancelable task");
    const sentCancel: any = await runBotMessagesCommand(root, "send", {
      to: "Local/ctlbot",
      "source-bot": "sender",
      "text-file": task3,
      "request-id": "req_cancel",
    });
    const ctlTo = `${sentCancel.hostId}/${sentCancel.botId}/${sentCancel.conversationId}`;
    await cancelReadyPromise;
    await stopCoreConversation(ctlRuntime, cancelConversationKey);
    const cancelWait: any = await runBotMessagesCommand(root, "wait", {
      to: ctlTo,
      message: sentCancel.messageId,
      "source-bot": "sender",
      timeout: "5",
    });
    expect(cancelWait).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "cancelled",
    });
    expect(cancelWait.text).toContain("Halfway through manual-stop task.");

    // 4. Genuine engine failure before any text -> failed (card phase === "error").
    mode = "fail_empty";
    const sentFailEmpty: any = await runBotMessagesCommand(root, "send", {
      to: ctlTo,
      "source-bot": "sender",
      "text-file": task3,
      "request-id": "req_fail_empty",
    });
    const failEmptyWait: any = await runBotMessagesCommand(root, "wait", {
      to: ctlTo,
      message: sentFailEmpty.messageId,
      "source-bot": "sender",
      timeout: "5",
    });
    expect(failEmptyWait).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "failed",
    });
    const ctlMsgs1 = await hub!.store.listMessages("owner", sentFailEmpty.conversationId);
    const failEmptyCard = ctlMsgs1.messages.find((m) => m.replyTo === sentFailEmpty.messageId)?.blocks.find((b) => b.type === "card");
    expect(failEmptyCard && failEmptyCard.type === "card" ? nativeRun(failEmptyCard)?.phase : undefined).toBe("error");
    expect(failEmptyCard && failEmptyCard.type === "card" ? runOutcomeHint(failEmptyCard, nativeRun(failEmptyCard)) : undefined).toBeUndefined();

    // 5. Genuine engine failure after partial output -> failed (card phase === "partial").
    mode = "fail_partial";
    const sentFailPartial: any = await runBotMessagesCommand(root, "send", {
      to: ctlTo,
      "source-bot": "sender",
      "text-file": task3,
      "request-id": "req_fail_partial",
    });
    const failPartialWait: any = await runBotMessagesCommand(root, "wait", {
      to: ctlTo,
      message: sentFailPartial.messageId,
      "source-bot": "sender",
      timeout: "5",
    });
    expect(failPartialWait).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "failed",
    });
    expect(failPartialWait.text).toContain("Partial work before engine crash.");
    const ctlMsgs2 = await hub!.store.listMessages("owner", sentFailPartial.conversationId);
    const failPartialCard = ctlMsgs2.messages.find((m) => m.replyTo === sentFailPartial.messageId)?.blocks.find((b) => b.type === "card");
    expect(failPartialCard && failPartialCard.type === "card" ? nativeRun(failPartialCard)?.phase : undefined).toBe("partial");

    // 6. Accepted delivery with NO reply OR non-done disconnected card -> incomplete (NEVER completed).
    await setupBot("orphanbot", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "orphanbot" });
    const sentNoReply: any = await runBotMessagesCommand(root, "send", {
      to: "Local/orphanbot",
      "source-bot": "sender",
      "text-file": task3,
      "request-id": "req_no_reply",
    });
    const orphanTo = `${sentNoReply.hostId}/${sentNoReply.botId}/${sentNoReply.conversationId}`;
    await hub!.store.acknowledgeDelivery("orphanbot", sentNoReply.messageId);
    const noReplyWait: any = await runBotMessagesCommand(root, "wait", {
      to: orphanTo,
      message: sentNoReply.messageId,
      "source-bot": "sender",
      timeout: "0",
    });
    expect(noReplyWait).toMatchObject({
      status: "completed",
      replyReceived: false,
      turnOutcome: "incomplete",
    });

    const sentProgressOnly: any = await runBotMessagesCommand(root, "send", {
      to: orphanTo,
      "source-bot": "sender",
      "text-file": task3,
      "request-id": "req_progress_only_working",
    });
    await hub!.store.publishBotMessage("orphanbot", {
      conversationId: sentProgressOnly.conversationId,
      replyTo: sentProgressOnly.messageId,
      blocks: [{
        type: "card",
        summary: "Progress only",
        elements: [{ type: "markdown", text: "Still checking..." }],
        extra: {
          nativeRun: {
            version: 1,
            id: "run_progress_1",
            revision: 2,
            phase: "working",
            startedAt: Date.now() - 1000,
            updatedAt: Date.now(),
            count: 1,
            completed: 0,
            failed: 0,
            truncated: false,
          },
        },
      }],
    });
    await hub!.store.acknowledgeDelivery("orphanbot", sentProgressOnly.messageId);
    const progressOnlyWait: any = await runBotMessagesCommand(root, "wait", {
      to: orphanTo,
      message: sentProgressOnly.messageId,
      "source-bot": "sender",
      timeout: "0",
    });
    expect(progressOnlyWait).toMatchObject({
      status: "timeout",
      deliveryStatus: "pending",
      replyReceived: false,
      turnOutcome: "pending",
    });
  }, 30_000);

  it("preserves authoritative runtime_limit beyond 200-reply truncation and when run-card publishing falls back to plain text (#371 R1 P2-3 & P2-4)", async () => {
    await setupBot("sender", "codex");
    await setupBot("truncbot", "antigravity");
    const { secret: fbSecret, stateDir: fbDir, configPath: fbConfig } = await setupBot("fallbackbot", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "truncbot" });
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "fallbackbot" });

    const taskFile = path.join(root, "task-edge.txt");
    await writeFile(taskFile, "Verify truncation and card fallback outcomes.");

    // P2-3: 200 text replies + 201st authoritative runtime_limit card (with NULL delivery outcome_json).
    const sentTrunc: any = await runBotMessagesCommand(root, "send", {
      to: "Local/truncbot",
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_trunc_201",
    });
    const truncTo = `${sentTrunc.hostId}/${sentTrunc.botId}/${sentTrunc.conversationId}`;
    for (let i = 1; i <= 200; i++) {
      await hub!.store.publishBotMessage("truncbot", {
        conversationId: sentTrunc.conversationId,
        replyTo: sentTrunc.messageId,
        blocks: [{ type: "text", text: `Progress line ${i}` }],
      });
    }
    const now = Date.now();
    await hub!.store.publishBotMessage("truncbot", {
      conversationId: sentTrunc.conversationId,
      replyTo: sentTrunc.messageId,
      blocks: [{
        type: "card",
        summary: "已达运行时限",
        elements: [{ type: "markdown", text: "Stopped at runtime limit on step 201." }],
        extra: {
          nativeRun: {
            version: 1,
            id: "run_trunc_201",
            revision: 5,
            phase: "interrupted",
            startedAt: now - 60_000,
            updatedAt: now,
            endedAt: now,
            count: 200,
            completed: 200,
            failed: 0,
            truncated: false,
          },
          runOutcome: {
            runId: "run_trunc_201",
            revision: 5,
            reason: "runtime_limit",
            limitMinutes: 1,
          },
        },
      }],
    });
    await hub!.store.acknowledgeDelivery("truncbot", sentTrunc.messageId);

    const truncWait: any = await runBotMessagesCommand(root, "wait", {
      to: truncTo,
      message: sentTrunc.messageId,
      "source-bot": "sender",
      timeout: "0",
    });
    expect(truncWait).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "runtime_limit",
      limitMinutes: 1,
      truncated: true,
    });
    expect(truncWait.text).toContain("Progress line 1");

    // P2-4a: Run card publication fails -> falls back to plain text replies -> 500ms runtime limit still reports runtime_limit + limitMinutes: 1!
    const origPublish = hub!.store.publishBotMessage.bind(hub!.store);
    const publishSpy = vi.spyOn(hub!.store, "publishBotMessage").mockImplementation(async (botId, input, validate) => {
      if (botId === "fallbackbot" && input.blocks.some((b) => b.type === "card")) {
        throw new Error("simulated_card_publish_failure");
      }
      return origPublish(botId, input, validate);
    });

    const fbChildren: FakeAcpChild[] = [];
    const fbAdapter = new AntigravityAcpAdapter("agy", {
      workspacePath: fbDir,
      configPath: fbConfig,
      brainDir: path.join(fbDir, "brain"),
      spawnFn: () => {
        const child = new FakeAcpChild(9200 + fbChildren.length, SESSION_A);
        fbChildren.push(child);
        return child;
      },
      killProcessTreeFn: () => {},
      turnTimeoutMs: 500,
      inactivityTimeoutMs: 300,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(fbAdapter);

    const fbGw = await attachGateway({
      stateDir: fbDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret: fbSecret,
      botId: "fallbackbot",
      engine: "antigravity",
      runtime: createCoreServiceRuntime(),
      bridge: makeAdapterBridge(fbAdapter),
    });
    gateways.push(fbGw);

    const sentFb: any = await runBotMessagesCommand(root, "send", {
      to: "Local/fallbackbot",
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_card_fallback_rl",
    });
    const fbTo = `${sentFb.hostId}/${sentFb.botId}/${sentFb.conversationId}`;
    await waitFor(() => fbChildren[0]?.server.prompts.length === 1);
    const fbServer = fbChildren[0]!.server;
    let tick = 0;
    const progressPulse = setInterval(() => {
      tick += 1;
      fbServer.text(`Fallback progress ${tick}. `);
    }, 120);
    try {
      const fbWait: any = await runBotMessagesCommand(root, "wait", {
        to: fbTo,
        message: sentFb.messageId,
        "source-bot": "sender",
        timeout: "5",
      });
      expect(fbWait).toMatchObject({
        status: "completed",
        replyReceived: true,
        turnOutcome: "runtime_limit",
        limitMinutes: 1,
      });
      // Confirm history indeed only contains fallback text messages (no run card).
      const fbMsgs = await hub!.store.listMessages("owner", sentFb.conversationId);
      const botReplies = fbMsgs.messages.filter((m) => m.authorType === "bot" && m.replyTo === sentFb.messageId);
      expect(botReplies.length).toBeGreaterThanOrEqual(2);
      expect(botReplies.every((m) => m.blocks.every((b) => b.type !== "card"))).toBe(true);
    } finally {
      clearInterval(progressPulse);
      publishSpy.mockRestore();
    }

    // P2-4b: Missing terminal evidence (explicit incomplete delivery outcome) with a fallback placeholder reply MUST NOT infer completed.
    const sentIncomplete: any = await runBotMessagesCommand(root, "send", {
      to: truncTo,
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_missing_evidence",
    });
    await hub!.store.publishBotMessage("truncbot", {
      conversationId: sentIncomplete.conversationId,
      replyTo: sentIncomplete.messageId,
      blocks: [{ type: "text", text: "任务处理中，可发送 /stop 停止。" }],
    });
    await hub!.store.acknowledgeDelivery("truncbot", sentIncomplete.messageId, { outcome: "incomplete" });
    const incompleteWait: any = await runBotMessagesCommand(root, "wait", {
      to: truncTo,
      message: sentIncomplete.messageId,
      "source-bot": "sender",
      timeout: "0",
    });
    expect(incompleteWait).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "incomplete",
    });
  }, 30_000);

  it("handles terminal card-update failures without hanging wait, preserves scoped background waits, and classifies file-workflow capacity rejection accurately (#371 R2 P2-1 & P2-2)", async () => {
    await setupBot("sender", "codex");
    const { secret: staleSecret, stateDir: staleDir, configPath: staleConfig } = await setupBot("stalebot", "antigravity");
    const { secret: zipSecret, stateDir: zipDir } = await setupBot("zipbot", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "stalebot" });
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "zipbot" });

    // R2 P2-1: Initial run card succeeds & streams partial progress ("answering"), then ONLY terminal card updates fail.
    // 500ms runtime limit MUST settle the stale foreground card, emit a readable stop notice, and immediately return runtime_limit in wait --json!
    const origPublish = hub!.store.publishBotMessage.bind(hub!.store);
    const publishSpy = vi.spyOn(hub!.store, "publishBotMessage").mockImplementation(async (botId, input, validate) => {
      if (botId === "stalebot" && input.blocks.some((b) => {
        if (b.type !== "card") return false;
        const run = nativeRun(b);
        return Boolean(run && !["thinking", "working", "answering"].includes(run.phase));
      })) {
        throw new Error("simulated_terminal_card_update_failure");
      }
      return origPublish(botId, input, validate);
    });

    const staleChildren: FakeAcpChild[] = [];
    const staleAdapter = new AntigravityAcpAdapter("agy", {
      workspacePath: staleDir,
      configPath: staleConfig,
      brainDir: path.join(staleDir, "brain"),
      spawnFn: () => {
        const child = new FakeAcpChild(9300 + staleChildren.length, SESSION_A);
        staleChildren.push(child);
        return child;
      },
      killProcessTreeFn: () => {},
      turnTimeoutMs: 500,
      inactivityTimeoutMs: 300,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(staleAdapter);
    const staleGw = await attachGateway({
      stateDir: staleDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret: staleSecret,
      botId: "stalebot",
      engine: "antigravity",
      runtime: createCoreServiceRuntime(),
      bridge: makeAdapterBridge(staleAdapter),
    });
    gateways.push(staleGw);

    const taskFile = path.join(root, "task-stale.txt");
    await writeFile(taskFile, "Run task whose terminal card patch fails.");
    const sentStale: any = await runBotMessagesCommand(root, "send", {
      to: "Local/stalebot",
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_stale_card_rl",
    });
    const staleTo = `${sentStale.hostId}/${sentStale.botId}/${sentStale.conversationId}`;
    await waitFor(() => staleChildren[0]?.server.prompts.length === 1);
    const staleServer = staleChildren[0]!.server;
    let tick = 0;
    const pulse = setInterval(() => {
      tick += 1;
      staleServer.text(`Live answering progress ${tick}. `);
    }, 120);
    try {
      const staleWait: any = await runBotMessagesCommand(root, "wait", {
        to: staleTo,
        message: sentStale.messageId,
        "source-bot": "sender",
        timeout: "5",
      });
      // Must NOT hang in timeout/pending; must report runtime_limit + limitMinutes: 1.
      expect(staleWait).toMatchObject({
        status: "completed",
        replyReceived: true,
        turnOutcome: "runtime_limit",
        limitMinutes: 1,
      });
      expect(staleWait.text).toContain("运行上限");

      // Persisted history card is settled out of `answering` into `interrupted` + `runtime_limit`!
      const staleMsgs = await hub!.store.listMessages("owner", sentStale.conversationId);
      const staleCards = staleMsgs.messages
        .filter((m) => m.authorType === "bot" && m.replyTo === sentStale.messageId)
        .flatMap((m) => m.blocks)
        .filter((b): b is Extract<typeof b, { type: "card" }> => b.type === "card" && Boolean(nativeRun(b)));
      expect(staleCards.length).toBeGreaterThanOrEqual(1);
      for (const card of staleCards) {
        const run = nativeRun(card)!;
        expect(run.phase).toBe("interrupted");
        expect(runOutcomeHint(card, run)).toMatchObject({ reason: "runtime_limit", limitMinutes: 1 });
      }
    } finally {
      clearInterval(pulse);
      publishSpy.mockRestore();
    }

    // Positive contrast: even when a foreground turn has a persisted `deliveryOutcome`, a genuinely active
    // bound background `scopedRun` card STILL keeps `messages wait` pending until it finishes.
    await setupBot("bgbot", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "bgbot" });
    const sentBg: any = await runBotMessagesCommand(root, "send", {
      to: "Local/bgbot",
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_scoped_still_active",
    });
    const bgTo = `${sentBg.hostId}/${sentBg.botId}/${sentBg.conversationId}`;
    const bgNow = Date.now();
    await hub!.store.publishBotMessage("bgbot", {
      conversationId: sentBg.conversationId,
      replyTo: sentBg.messageId,
      blocks: [{
        type: "card",
        summary: "Subagent working",
        elements: [{ type: "markdown", text: "Background worker running..." }],
        extra: {
          scopedRun: {
            version: 1,
            id: "run_scoped_1",
            revision: 1,
            phase: "working",
            startedAt: bgNow,
            updatedAt: bgNow,
            count: 1,
            completed: 0,
            failed: 0,
            truncated: false,
          },
        },
      }],
    });
    await hub!.store.acknowledgeDelivery("bgbot", sentBg.messageId, { outcome: "completed" });
    const bgWait: any = await runBotMessagesCommand(root, "wait", {
      to: bgTo,
      message: sentBg.messageId,
      "source-bot": "sender",
      timeout: "0",
    });
    expect(bgWait).toMatchObject({
      status: "timeout",
      deliveryStatus: "pending",
      replyReceived: false,
      turnOutcome: "pending",
    });

    // R2 P2-2: 4 synthetic ZIPs in the same conversation -> first 3 await /continue (`incomplete`),
    // 4th rejected at file-task capacity (`failed`) with 0 engine calls, keeping legacy status="completed" and reply text.
    let zipBridgeCalls = 0;
    const zipGw = await attachGateway({
      stateDir: zipDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret: zipSecret,
      botId: "zipbot",
      engine: "antigravity",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async () => {
          zipBridgeCalls += 1;
          return { text: "unexpected engine call" };
        },
      },
    });
    gateways.push(zipGw);

    const zip = new AdmZip();
    zip.addFile("notes.txt", Buffer.from("synthetic zip entry"));
    const zipPath = path.join(root, "batch.zip");
    await writeFile(zipPath, zip.toBuffer());
    const zipPrompt = path.join(root, "zip-prompt.txt");
    await writeFile(zipPrompt, "Inspect archive");

    let zipTo = "Local/zipbot";
    const zipWaits: any[] = [];
    for (let i = 1; i <= 4; i++) {
      const sentZip: any = await runBotMessagesCommand(root, "send", {
        to: zipTo,
        "source-bot": "sender",
        "text-file": zipPrompt,
        file: [zipPath],
        "request-id": `req_zip_${i}`,
      });
      zipTo = `${sentZip.hostId}/${sentZip.botId}/${sentZip.conversationId}`;
      const waited: any = await runBotMessagesCommand(root, "wait", {
        to: zipTo,
        message: sentZip.messageId,
        "source-bot": "sender",
        timeout: "10",
      });
      zipWaits.push(waited);
    }
    expect(zipBridgeCalls).toBe(0);
    // First 3 unpacked & awaiting /continue -> incomplete (not completed engine task).
    for (let i = 0; i < 3; i++) {
      expect(zipWaits[i]).toMatchObject({ status: "completed", replyReceived: true, turnOutcome: "incomplete" });
    }
    // 4th rejected at capacity -> failed (NEVER completed), preserving legacy status="completed" and reply text.
    expect(zipWaits[3]).toMatchObject({ status: "completed", replyReceived: true, turnOutcome: "failed" });
    expect(zipWaits[3].text).toContain("Too many active file tasks");
  }, 30_000);

  it("preserves published progress under Hub 503, emits only unpublished delta without duplicating prefix, guards non-delivery minimal overwrite, honors ACK incomplete, and keeps nativeRunPlan coherent (#371 R3 & R4)", async () => {
    await setupBot("sender", "codex");
    const { secret: minSecret, stateDir: minDir, configPath: minConfig } = await setupBot("minbot", "antigravity");
    const { secret: deltaSecret, stateDir: deltaDir, configPath: deltaConfig } = await setupBot("deltabot", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "minbot" });
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "deltabot" });

    // R4 P2 (and R3 P2-1): Live answering progress lands on the card; reject full/compact/fresh
    // terminal cards (minimal WOULD be accepted), AND inject Hub 503 on follow-up plain markdown!
    // The card body MUST NOT be destructively wiped by minimal; ACK settles it in-place with
    // runtime_limit while keeping the original progress intact in both history and wait --json.
    const PROGRESS_MARKER = "已核对第 1–4 项资产，准备核对第 5 项。";
    let rejectedLargerTerminalCards = 0;
    let minimalTerminalCardsAccepted = 0;
    let rejectedFollowupMarkdown = 0;
    const origPublish = hub!.store.publishBotMessage.bind(hub!.store);
    const publishSpy = vi.spyOn(hub!.store, "publishBotMessage").mockImplementation(async (botId, input, validate) => {
      if (botId === "minbot") {
        const terminalCard = input.blocks.find((b) => {
          if (b.type !== "card") return false;
          const run = nativeRun(b);
          return Boolean(run && !["thinking", "working", "answering"].includes(run.phase));
        });
        if (terminalCard && terminalCard.type === "card") {
          const serialized = JSON.stringify(terminalCard.elements);
          if (serialized.includes(PROGRESS_MARKER)) {
            rejectedLargerTerminalCards += 1;
            throw new Error("simulated_full_compact_fresh_terminal_card_rejected");
          }
          minimalTerminalCardsAccepted += 1;
        }
        if (input.blocks.every((b) => b.type === "text")) {
          rejectedFollowupMarkdown += 1;
          throw new Error("simulated_hub_503_followup_rejected");
        }
      }
      return origPublish(botId, input, validate);
    });

    const minChildren: FakeAcpChild[] = [];
    const minAdapter = new AntigravityAcpAdapter("agy", {
      workspacePath: minDir,
      configPath: minConfig,
      brainDir: path.join(minDir, "brain"),
      spawnFn: () => {
        const child = new FakeAcpChild(9400 + minChildren.length, SESSION_A);
        minChildren.push(child);
        return child;
      },
      killProcessTreeFn: () => {},
      turnTimeoutMs: 650,
      inactivityTimeoutMs: 400,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(minAdapter);
    const minGw = await attachGateway({
      stateDir: minDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret: minSecret,
      botId: "minbot",
      engine: "antigravity",
      runtime: createCoreServiceRuntime(),
      bridge: makeAdapterBridge(minAdapter),
    });
    gateways.push(minGw);

    const minTaskFile = path.join(root, "task-minimal-card.txt");
    await writeFile(minTaskFile, "Audit assets and report live progress.");
    const sentMin: any = await runBotMessagesCommand(root, "send", {
      to: "Local/minbot",
      "source-bot": "sender",
      "text-file": minTaskFile,
      "request-id": "req_min_card_rl_503",
    });
    const minTo = `${sentMin.hostId}/${sentMin.botId}/${sentMin.conversationId}`;
    await waitFor(() => minChildren[0]?.server.prompts.length === 1);
    const minServer = minChildren[0]!.server;
    minServer.text(PROGRESS_MARKER);
    await waitFor(async () => {
      const list = await hub!.store.listMessages("owner", sentMin.conversationId);
      return list.messages.some((m) =>
        m.authorType === "bot" && m.replyTo === sentMin.messageId && JSON.stringify(m.blocks).includes(PROGRESS_MARKER),
      );
    });
    let pulseCount = 0;
    const pulse = setInterval(() => {
      pulseCount += 1;
      minServer.text(` 第 ${pulseCount} 步心跳进展。`);
    }, 150);
    try {
      const minWait: any = await runBotMessagesCommand(root, "wait", {
        to: minTo,
        message: sentMin.messageId,
        "source-bot": "sender",
        timeout: "6",
      });
      expect(rejectedLargerTerminalCards).toBeGreaterThanOrEqual(3);
      // Must NOT destructively overwrite published card progress with minimal card!
      expect(minimalTerminalCardsAccepted).toBe(0);
      expect(rejectedFollowupMarkdown).toBeGreaterThanOrEqual(1);
      expect(minWait).toMatchObject({
        status: "completed",
        replyReceived: true,
        turnOutcome: "runtime_limit",
        limitMinutes: 1,
      });
      // Original published progress MUST survive in wait text & history even under Hub 503!
      expect(minWait.text).toContain(PROGRESS_MARKER);

      const history = await hub!.store.listMessages("owner", sentMin.conversationId);
      const replies = history.messages.filter((m) => m.authorType === "bot" && m.replyTo === sentMin.messageId);
      const settledCard = replies
        .flatMap((m) => m.blocks)
        .find((b): b is Extract<typeof b, { type: "card" }> => b.type === "card" && Boolean(nativeRun(b)));
      expect(settledCard).toBeDefined();
      const settledRun = nativeRun(settledCard!)!;
      expect(settledRun.phase).toBe("interrupted");
      expect(runOutcomeHint(settledCard!, settledRun)).toMatchObject({ reason: "runtime_limit", limitMinutes: 1 });
      expect(JSON.stringify(settledCard!.elements)).toContain(PROGRESS_MARKER);
    } finally {
      clearInterval(pulse);
      publishSpy.mockRestore();
    }

    // R4 P3: Part 1 lands on the live card; Part 2 arrives locally while live card updates for Part 2
    // AND all terminal card updates are rejected, allowing plain Markdown. ACK settles the old card
    // keeping Part 1 intact, and follow-up emits ONLY unpublished Part 2 (zero Part 1 duplication!).
    const PART_1 = "第一段已确认上卡进展。";
    const PART_2 = "第二段仅在本地的晚到进展。";
    let blockDeltaCards = false;
    const deltaSpy = vi.spyOn(hub!.store, "publishBotMessage").mockImplementation(async (botId, input, validate) => {
      if (botId === "deltabot" && blockDeltaCards && input.blocks.some((b) => b.type === "card")) {
        throw new Error("simulated_card_updates_frozen_after_part1");
      }
      return origPublish(botId, input, validate);
    });
    const deltaChildren: FakeAcpChild[] = [];
    const deltaAdapter = new AntigravityAcpAdapter("agy", {
      workspacePath: deltaDir,
      configPath: deltaConfig,
      brainDir: path.join(deltaDir, "brain"),
      spawnFn: () => {
        const child = new FakeAcpChild(9420 + deltaChildren.length, SESSION_A);
        deltaChildren.push(child);
        return child;
      },
      killProcessTreeFn: () => {},
      turnTimeoutMs: 550,
      inactivityTimeoutMs: 2_000,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(deltaAdapter);
    const deltaGw = await attachGateway({
      stateDir: deltaDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret: deltaSecret,
      botId: "deltabot",
      engine: "antigravity",
      runtime: createCoreServiceRuntime(),
      bridge: makeAdapterBridge(deltaAdapter),
    });
    gateways.push(deltaGw);

    const deltaTaskFile = path.join(root, "task-delta-progress.txt");
    await writeFile(deltaTaskFile, "Stream two segments then hit runtime limit.");
    const sentDelta: any = await runBotMessagesCommand(root, "send", {
      to: "Local/deltabot",
      "source-bot": "sender",
      "text-file": deltaTaskFile,
      "request-id": "req_delta_no_dup",
    });
    const deltaTo = `${sentDelta.hostId}/${sentDelta.botId}/${sentDelta.conversationId}`;
    await waitFor(() => deltaChildren[0]?.server.prompts.length === 1);
    const deltaServer = deltaChildren[0]!.server;
    deltaServer.text(PART_1);
    await waitFor(async () => {
      const list = await hub!.store.listMessages("owner", sentDelta.conversationId);
      return list.messages.some((m) =>
        m.authorType === "bot" && m.replyTo === sentDelta.messageId && JSON.stringify(m.blocks).includes(PART_1),
      );
    });
    // Freeze ALL card updates (live Part 2 + all terminal cards), allowing plain Markdown follow-up.
    blockDeltaCards = true;
    deltaServer.text(`\n\n${PART_2}`);
    try {
      const deltaWait: any = await runBotMessagesCommand(root, "wait", {
        to: deltaTo,
        message: sentDelta.messageId,
        "source-bot": "sender",
        timeout: "6",
      });
      expect(deltaWait).toMatchObject({
        status: "completed",
        replyReceived: true,
        turnOutcome: "runtime_limit",
        limitMinutes: 1,
      });
      const countOccurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
      expect(countOccurrences(deltaWait.text, PART_1)).toBe(1);
      expect(countOccurrences(deltaWait.text, PART_2)).toBe(1);
      expect(deltaWait.text).toContain("停止前的最后进展（非最终结果）");
      expect(deltaWait.text).toContain("运行上限");
    } finally {
      deltaSpy.mockRestore();
    }

    // Non-delivery surface (`settledByDeliveryAck = false`, e.g. Feishu / cron):
    // commit-before-overwrite MUST skip minimal overwrite when backup markdown fails (503),
    // and perform minimal overwrite ONLY AFTER backup markdown succeeds.
    for (const backupSucceeds of [false, true]) {
      const markdownSent: string[] = [];
      let minimalCalls = 0;
      let lastCardBody = "";
      const fakeChannel: any = {
        profile: "feishu",
        send: async (_to: string, payload: any) => {
          if (payload.card) {
            const serialized = JSON.stringify(payload.card);
            if (serialized.includes("运行上限")) throw new Error("reject_fresh_terminal_card");
            lastCardBody = serialized;
            return { messageId: "card_1" };
          }
          if (!backupSucceeds) throw new Error("simulated_backup_503");
          markdownSent.push(String(payload.markdown ?? payload.text ?? ""));
          return { messageId: `md_${markdownSent.length}` };
        },
        updateCard: async (_id: string, card: any) => {
          const serialized = JSON.stringify(card);
          if (serialized.includes("已核对非投递进展") && serialized.includes("运行上限")) {
            throw new Error("reject_large_terminal_card");
          }
          if (!serialized.includes("已核对非投递进展") && serialized.includes("运行上限")) {
            minimalCalls += 1;
          }
          lastCardBody = serialized;
        },
      };
      const ctrl = (await createCoreRunCardController({
        channel: fakeChannel,
        chatId: "chat_non_delivery",
        conversationKey: "feishu:chat_non_delivery",
        bridgeChatType: "private",
        locale: "zh",
        elementStream: false,
      }))!;
      await ctrl.apply({ type: "assistant_text", text: "已核对非投递进展", delta: true });
      await waitFor(() => lastCardBody.includes("已核对非投递进展"));
      await ctrl.runtimeLimit(1);
      if (!backupSucceeds) {
        expect(minimalCalls).toBe(0);
        expect(lastCardBody).toContain("已核对非投递进展");
      } else {
        expect(markdownSent).toHaveLength(1);
        expect(markdownSent[0]).toContain("停止前的最后进展（非最终结果）");
        expect(markdownSent[0]).toContain("已核对非投递进展");
        expect(minimalCalls).toBe(1);
      }
    }

    // R3 P2-2: Stale active foreground card + ACK `incomplete` MUST report `turnOutcome: "incomplete"`, NOT `"failed"`.
    await setupBot("incbot", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "incbot" });
    const incPrompt = path.join(root, "inc-prompt.txt");
    await writeFile(incPrompt, "Ack incomplete with stale foreground card.");
    const sentInc: any = await runBotMessagesCommand(root, "send", {
      to: "Local/incbot",
      "source-bot": "sender",
      "text-file": incPrompt,
      "request-id": "req_ack_incomplete_stale",
    });
    const incTo = `${sentInc.hostId}/${sentInc.botId}/${sentInc.conversationId}`;
    await hub!.store.publishBotMessage("incbot", {
      id: "msg_inc_stale_card",
      conversationId: sentInc.conversationId,
      replyTo: sentInc.messageId,
      status: "streaming",
      blocks: [{
        type: "card",
        summary: "正在输出",
        elements: [{ type: "markdown", text: "Incomplete partial draft" }],
        extra: {
          nativeRun: {
            version: 1,
            id: "run_inc_stale",
            revision: 2,
            phase: "answering",
            startedAt: Date.now() - 1000,
            updatedAt: Date.now(),
            count: 1,
            completed: 1,
            failed: 0,
            truncated: false,
          },
        },
      }],
    });
    await hub!.store.acknowledgeDelivery("incbot", sentInc.messageId, { outcome: "incomplete" });
    const incWait: any = await runBotMessagesCommand(root, "wait", {
      to: incTo,
      message: sentInc.messageId,
      "source-bot": "sender",
      timeout: "2",
    });
    expect(incWait).toMatchObject({
      status: "completed",
      replyReceived: true,
      turnOutcome: "incomplete",
    });

    // R3 P3: ACK settlement bumping `nativeRun.revision` MUST preserve valid `nativeRunPlan`
    // at the bumped revision and clear stale active `current` + `nativeRunThinking` metadata.
    const planPrompt = path.join(root, "plan-prompt.txt");
    await writeFile(planPrompt, "Ack runtime_limit on active card with plan and current tool.");
    const sentPlan: any = await runBotMessagesCommand(root, "send", {
      to: incTo,
      "source-bot": "sender",
      "text-file": planPrompt,
      "request-id": "req_ack_plan_revision",
    });
    const now = Date.now();
    await hub!.store.publishBotMessage("incbot", {
      id: "msg_plan_stale_card",
      conversationId: sentPlan.conversationId,
      replyTo: sentPlan.messageId,
      status: "streaming",
      blocks: [{
        type: "card",
        summary: "执行中",
        elements: [{ type: "markdown", text: "Plan step 1 done, working on step 2." }],
        extra: {
          nativeRun: {
            version: 1,
            id: "run_plan_stale",
            revision: 3,
            phase: "working",
            startedAt: now - 5000,
            updatedAt: now,
            count: 2,
            completed: 1,
            failed: 0,
            current: {
              seq: 4,
              revision: 3,
              kind: "tool",
              status: "running",
              at: now - 1000,
              name: "exec_command",
            },
            truncated: false,
          },
          nativeRunPlan: {
            version: 1,
            runId: "run_plan_stale",
            revision: 3,
            seq: 2,
            items: [
              { content: "核对配置", status: "completed" },
              { content: "校验发布结果", status: "in_progress" },
            ],
          },
          nativeRunThinking: {
            version: 1,
            runId: "run_plan_stale",
            revision: 3,
            seq: 3,
            text: "Checking step 2...",
            truncated: false,
          },
        },
      }],
    });
    await hub!.store.acknowledgeDelivery("incbot", sentPlan.messageId, { outcome: "runtime_limit", limitMinutes: 1 });
    const planHistory = await hub!.store.listMessages("owner", sentPlan.conversationId);
    const settledPlanMsg = planHistory.messages.find((m) => m.id === "msg_plan_stale_card");
    expect(settledPlanMsg).toBeDefined();
    expect(settledPlanMsg!.status).toBe("complete");
    const settledPlanBlock = settledPlanMsg!.blocks.find((b): b is Extract<typeof b, { type: "card" }> => b.type === "card")!;
    const settledPlanRun = nativeRun(settledPlanBlock)!;
    expect(settledPlanRun.revision).toBe(4);
    expect(settledPlanRun.phase).toBe("interrupted");
    expect(settledPlanRun.endedAt).toEqual(expect.any(Number));
    expect(settledPlanRun.current).toBeUndefined();
    expect(runOutcomeHint(settledPlanBlock, settledPlanRun)).toMatchObject({
      runId: "run_plan_stale",
      revision: 4,
      reason: "runtime_limit",
      limitMinutes: 1,
    });
    const parsedPlan = runPlanPreview(settledPlanBlock, settledPlanRun);
    expect(parsedPlan).toBeDefined();
    expect(parsedPlan!.revision).toBe(4);
    expect(parsedPlan!.items).toHaveLength(2);
    expect(parsedPlan!.items.map((item) => item.content)).toEqual(["核对配置", "校验发布结果"]);
    expect(settledPlanBlock.extra?.nativeRunThinking).toBeUndefined();
  }, 30_000);

  it("preserves all published progress segments across full-to-compact fallback and blocks lossy compact overwrites without durable backup (#371 R5 P2)", async () => {
    await setupBot("sender", "codex");
    const { secret: compactSecret, stateDir: compactDir, configPath: compactConfig } = await setupBot("compactbot", "antigravity");
    await runBotMessagesCommand(root, "allow", { from: "Local/sender", bot: "compactbot" });

    // R5 P2: Two progress segments separated by a tool event both land on the live card;
    // reject ONLY the full terminal card (which carries the collapsed process panel) and allow
    // the compact terminal card -> BOTH segments MUST survive in card history and wait --json!
    const SEG_1 = "第一段工具前已发布进展。";
    const SEG_2 = "第二段工具后已发布进展。";
    let rejectedFullTerminal = 0;
    let acceptedCompactTerminal = 0;
    const origPublish = hub!.store.publishBotMessage.bind(hub!.store);
    const publishSpy = vi.spyOn(hub!.store, "publishBotMessage").mockImplementation(async (botId, input, validate) => {
      if (botId === "compactbot") {
        const terminalCard = input.blocks.find((b) => {
          if (b.type !== "card") return false;
          const run = nativeRun(b);
          return Boolean(run && !["thinking", "working", "answering"].includes(run.phase));
        });
        if (terminalCard && terminalCard.type === "card") {
          const hasProcessPanel = terminalCard.elements.some((el) => el.type === "collapsible");
          if (hasProcessPanel) {
            rejectedFullTerminal += 1;
            throw new Error("simulated_full_terminal_card_rejected");
          }
          acceptedCompactTerminal += 1;
        }
      }
      return origPublish(botId, input, validate);
    });

    const compactChildren: FakeAcpChild[] = [];
    const compactAdapter = new AntigravityAcpAdapter("agy", {
      workspacePath: compactDir,
      configPath: compactConfig,
      brainDir: path.join(compactDir, "brain"),
      spawnFn: () => {
        const child = new FakeAcpChild(9450 + compactChildren.length, SESSION_A);
        compactChildren.push(child);
        return child;
      },
      killProcessTreeFn: () => {},
      turnTimeoutMs: 700,
      inactivityTimeoutMs: 2_000,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(compactAdapter);
    const compactGw = await attachGateway({
      stateDir: compactDir,
      url: hub!.instanceUrl.replace("http", "ws") + "/instance",
      secret: compactSecret,
      botId: "compactbot",
      engine: "antigravity",
      runtime: createCoreServiceRuntime(),
      bridge: makeAdapterBridge(compactAdapter),
    });
    gateways.push(compactGw);

    const taskFile = path.join(root, "task-compact-two-segments.txt");
    await writeFile(taskFile, "Stream two progress segments separated by a tool call.");
    const sentCompact: any = await runBotMessagesCommand(root, "send", {
      to: "Local/compactbot",
      "source-bot": "sender",
      "text-file": taskFile,
      "request-id": "req_compact_two_segments",
    });
    const compactTo = `${sentCompact.hostId}/${sentCompact.botId}/${sentCompact.conversationId}`;
    await waitFor(() => compactChildren[0]?.server.prompts.length === 1);
    const compactServer = compactChildren[0]!.server;
    compactServer.text(SEG_1);
    compactServer.tool("tool_seg_mid", "in_progress", "run_command");
    compactServer.tool("tool_seg_mid", "completed", "run_command", "ok");
    compactServer.text(SEG_2);
    // Confirm BOTH segments landed on the live card before runtime limit fires.
    await waitFor(async () => {
      const list = await hub!.store.listMessages("owner", sentCompact.conversationId);
      return list.messages.some((m) => {
        if (m.authorType !== "bot" || m.replyTo !== sentCompact.messageId) return false;
        const json = JSON.stringify(m.blocks);
        return json.includes(SEG_1) && json.includes(SEG_2);
      });
    });

    try {
      const waited: any = await runBotMessagesCommand(root, "wait", {
        to: compactTo,
        message: sentCompact.messageId,
        "source-bot": "sender",
        timeout: "6",
      });
      expect(rejectedFullTerminal).toBe(1);
      expect(acceptedCompactTerminal).toBe(1);
      expect(waited).toMatchObject({
        status: "completed",
        replyReceived: true,
        turnOutcome: "runtime_limit",
        limitMinutes: 1,
      });
      const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
      expect(count(waited.text, SEG_1)).toBe(1);
      expect(count(waited.text, SEG_2)).toBe(1);
      expect(waited.text).toContain("运行上限");

      const history = await hub!.store.listMessages("owner", sentCompact.conversationId);
      const settledCard = history.messages
        .filter((m) => m.authorType === "bot" && m.replyTo === sentCompact.messageId)
        .flatMap((m) => m.blocks)
        .find((b): b is Extract<typeof b, { type: "card" }> => b.type === "card" && Boolean(nativeRun(b)));
      expect(settledCard).toBeDefined();
      const settledRun = nativeRun(settledCard!)!;
      expect(settledRun.phase).toBe("interrupted");
      expect(runOutcomeHint(settledCard!, settledRun)).toMatchObject({ reason: "runtime_limit", limitMinutes: 1 });
      const cardJson = JSON.stringify(settledCard!.elements);
      expect(cardJson).toContain(SEG_1);
      expect(cardJson).toContain(SEG_2);
    } finally {
      publishSpy.mockRestore();
    }

    // Content-verified overwrite guard: when a compact terminal card WOULD drop an earlier
    // published segment (e.g. `partial` failure after [SEG_A, tool, SEG_B] where compact keeps
    // only SEG_B), commit-before-overwrite blocks the lossy compact overwrite if backup fails (503)
    // and allows it ONLY after durable backup succeeds.
    for (const backupSucceeds of [false, true]) {
      const SEG_A = "第一段崩溃前已上卡进展。";
      const SEG_B = "第二段崩溃前已上卡进展。";
      const markdownSent: string[] = [];
      let lossyCompactUpdates = 0;
      let lastCardBody = "";
      const fakeChannel: any = {
        profile: "feishu",
        send: async (_to: string, payload: any) => {
          if (payload.card) {
            const serialized = JSON.stringify(payload.card);
            if (serialized.includes("engine_crashed_after_partial")) throw new Error("reject_fresh_terminal_card");
            lastCardBody = serialized;
            return { messageId: "card_partial_1" };
          }
          if (!backupSucceeds) throw new Error("simulated_backup_503");
          markdownSent.push(String(payload.markdown ?? payload.text ?? ""));
          return { messageId: `md_partial_${markdownSent.length}` };
        },
        updateCard: async (_id: string, card: any) => {
          const serialized = JSON.stringify(card);
          if (serialized.includes("engine_crashed_after_partial")) {
            const hasProcessPanel = serialized.includes("collapsible_panel");
            if (hasProcessPanel) throw new Error("reject_full_partial_card");
            if (!serialized.includes(SEG_A)) lossyCompactUpdates += 1;
          }
          lastCardBody = serialized;
        },
      };
      const ctrl = (await createCoreRunCardController({
        channel: fakeChannel,
        chatId: "chat_lossy_compact",
        conversationKey: "feishu:chat_lossy_compact",
        bridgeChatType: "private",
        locale: "zh",
        elementStream: false,
      }))!;
      await ctrl.apply({ type: "assistant_text", text: SEG_A, delta: true });
      await ctrl.apply({ type: "tool_use", toolUseId: "t1", toolName: "run_command" });
      await ctrl.apply({ type: "tool_result", toolUseId: "t1", toolName: "run_command", output: "ok" });
      await ctrl.apply({ type: "assistant_text", text: SEG_B, delta: true });
      await waitFor(() => lastCardBody.includes(SEG_A) && lastCardBody.includes(SEG_B));
      await ctrl.fail("engine_crashed_after_partial");
      if (!backupSucceeds) {
        expect(lossyCompactUpdates).toBe(0);
        expect(lastCardBody).toContain(SEG_A);
        expect(lastCardBody).toContain(SEG_B);
      } else {
        expect(markdownSent).toHaveLength(1);
        expect(markdownSent[0]).toContain(SEG_A);
        expect(markdownSent[0]).toContain(SEG_B);
        expect(lossyCompactUpdates).toBe(1);
      }
    }

    // R7 P2: Short Feishu progress card with `正在输出` footer (rendered as notation markdown without
    // `run_legacy_footer` ID) MUST settle directly in-place on `runtimeLimit` with 0 backup calls
    // even when Markdown fallback returns 503.
    {
      const SHORT_PROGRESS = "已完成前 2 步短文本核对，正在准备第 3 步。";
      let shortTerminalUpdates = 0;
      let shortBackupAttempts = 0;
      let shortCardBody = "";
      const shortChannel: any = {
        profile: "feishu",
        send: async (_to: string, payload: any) => {
          if (payload.card) {
            shortCardBody = JSON.stringify(payload.card);
            return { messageId: "card_short_feishu" };
          }
          shortBackupAttempts += 1;
          throw new Error("simulated_unnecessary_backup_503");
        },
        updateCard: async (_id: string, card: any) => {
          const serialized = JSON.stringify(card);
          if (serialized.includes("运行上限")) shortTerminalUpdates += 1;
          shortCardBody = serialized;
        },
      };
      const shortCtrl = (await createCoreRunCardController({
        channel: shortChannel,
        chatId: "chat_short_feishu",
        conversationKey: "feishu:chat_short_feishu",
        bridgeChatType: "private",
        locale: "zh",
        elementStream: false,
      }))!;
      await shortCtrl.apply({ type: "assistant_text", text: SHORT_PROGRESS, delta: true });
      await waitFor(() => shortCardBody.includes(SHORT_PROGRESS) && shortCardBody.includes("正在输出"));
      await shortCtrl.runtimeLimit(1);
      expect(shortTerminalUpdates).toBe(1);
      expect(shortBackupAttempts).toBe(0);
      expect(shortCardBody).toContain(SHORT_PROGRESS);
      expect(shortCardBody).toContain("运行上限");
      expect(shortCardBody).not.toContain("正在输出");
    }

    // R6 P2 & R7 P3: >5,000-char progress rendered via Feishu rolling-tail preview (both whole-card
    // update and real `managedCards.updateElement` CardKit streaming) MUST track actual rendered
    // tail slices so a prefix-truncated compact terminal card cannot overwrite the visible tail on
    // backup 503, and only overwrites AFTER all backup chunks succeed.
    const LONG_PREFIX = `LONG_PREFIX_START\n${"早期日志步骤核对记录。".repeat(650)}\n`;
    const VISIBLE_TAIL = "SUBSTANTIVE_ROLLING_TAIL_RESULT_20261202";
    const LONG_PROGRESS = `${LONG_PREFIX}${VISIBLE_TAIL}`;
    for (const mode of ["whole-card", "element-stream"] as const) {
      for (const backupSucceeds of [false, true]) {
        const markdownSent: string[] = [];
        const events: string[] = [];
        let terminalCompactOverwrites = 0;
        let elementUpdateCalls = 0;
        let lastCardBody = "";
        let lastElementContent = "";
        const fakeChannel: any = {
          profile: "feishu",
          send: async (_to: string, payload: any) => {
            if (payload.card) {
              const serialized = JSON.stringify(payload.card);
              if (serialized.includes("运行上限")) throw new Error("reject_fresh_terminal_card");
              lastCardBody = serialized;
              return { messageId: `card_rolling_${mode}` };
            }
            if (!backupSucceeds) throw new Error("simulated_rolling_backup_503");
            markdownSent.push(String(payload.markdown ?? payload.text ?? ""));
            events.push("backup_markdown");
            return { messageId: `md_rolling_${markdownSent.length}` };
          },
          updateCard: async (_id: string, card: any) => {
            const serialized = JSON.stringify(card);
            if (serialized.includes("运行上限")) {
              if (serialized.includes("collapsible_panel")) throw new Error("reject_full_terminal_card");
              terminalCompactOverwrites += 1;
              events.push("compact_overwrite");
            }
            lastCardBody = serialized;
          },
          ...(mode === "element-stream"
            ? {
                managedCards: {
                  send: async (_chatId: string, card: object) => {
                    const serialized = JSON.stringify(card);
                    if (serialized.includes("运行上限")) return undefined;
                    lastCardBody = serialized;
                    return { messageId: "msg_entity_rolling_1", cardId: "card_entity_rolling_1", sequence: 1 };
                  },
                  update: async (_handle: any, card: object) => {
                    const serialized = JSON.stringify(card);
                    if (serialized.includes("运行上限")) {
                      if (serialized.includes("collapsible_panel")) return false;
                      terminalCompactOverwrites += 1;
                      events.push("compact_overwrite");
                    }
                    lastCardBody = serialized;
                    return true;
                  },
                  updateElement: async (_handle: any, _elementId: string, content: string) => {
                    elementUpdateCalls += 1;
                    lastElementContent = content;
                    lastCardBody = content;
                    if (content.includes(VISIBLE_TAIL)) events.push("element_tail");
                    return true;
                  },
                },
              }
            : {}),
        };
        const ctrl = (await createCoreRunCardController({
          channel: fakeChannel,
          chatId: `chat_rolling_${mode}`,
          conversationKey: `feishu:chat_rolling_${mode}`,
          bridgeChatType: "private",
          locale: "zh",
          elementStream: mode === "element-stream",
        }))!;
        if (mode === "element-stream") {
          await ctrl.apply({ type: "assistant_text", text: "初始段。", delta: true });
          await waitFor(() => lastCardBody.includes("初始段。"));
          // Let the leading-edge full patch finish recording `remoteStructureSig` / `remoteLiveElementId`.
          await new Promise((resolve) => setTimeout(resolve, 30));
          await ctrl.apply({ type: "assistant_text", text: `\n${LONG_PROGRESS}`, delta: true });
          // Strictly assert the rolling tail was delivered through `managedCards.updateElement`!
          await waitFor(() => elementUpdateCalls > 0 && lastElementContent.includes(VISIBLE_TAIL));
          expect(events).toContain("element_tail");
        } else {
          await ctrl.apply({ type: "assistant_text", text: LONG_PROGRESS, delta: true });
          await waitFor(() => lastCardBody.includes(VISIBLE_TAIL));
        }
        await ctrl.runtimeLimit(1);
        if (!backupSucceeds) {
          expect(terminalCompactOverwrites).toBe(0);
          expect(lastCardBody).toContain(VISIBLE_TAIL);
        } else {
          expect(markdownSent.length).toBeGreaterThanOrEqual(1);
          const combinedBackup = markdownSent.join("\n");
          expect(combinedBackup).toContain("停止前的最后进展（非最终结果）");
          expect(combinedBackup).toContain(VISIBLE_TAIL);
          expect(combinedBackup).toContain("LONG_PREFIX_START");
          expect(terminalCompactOverwrites).toBe(1);
          // Every backup chunk must land BEFORE the compact terminal overwrite!
          expect(events.indexOf("compact_overwrite")).toBeGreaterThan(events.lastIndexOf("backup_markdown"));
        }
      }
    }
  }, 30_000);
});
