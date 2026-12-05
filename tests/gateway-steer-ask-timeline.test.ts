import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareMessages } from "../client/src/message-lru-cache.js";
import { foldRunSteers } from "../client/src/run-steers.js";
import { blocksText, type Block, type CardElement, type Message } from "../src/client-protocol/index.js";
import { hasPendingCardAction } from "../src/client-protocol/message-clear.js";
import type { NativeInputObserver } from "../src/client-protocol/native-input.js";
import { isRunActive, nativeRun } from "../src/client-protocol/run.js";
import { EngineSteeringRejectedError, type EngineStreamEvent } from "../src/codex/adapter.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { attachGateway } from "../src/gateway/service.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { HubStore } from "../src/hub/store.js";
import { deferred } from "./helpers/deferred.js";
import { bootstrapTrusted } from "./helpers/pairing-invite.js";

function visibleMessages(messages: Message[]): Message[] {
  return messages.filter((m) => m.status !== "deleted");
}

function buttons(message: Message): CardElement[] {
  const walk = (elements: CardElement[]): CardElement[] => elements.flatMap((item) => [item, ...walk(item.children ?? [])]);
  return message.blocks.flatMap((block) => block.type === "card" ? walk(block.elements).filter((el) => el.type === "button") : []);
}

function hasStopButton(message: Message): boolean {
  return buttons(message).some((b) => (b.value as Record<string, unknown> | undefined)?.cctb_lark === "stop");
}

function runPhaseOf(message: Message): string | undefined {
  for (const block of message.blocks) {
    if (block.type === "card") {
      const run = nativeRun(block);
      if (run) return run.phase;
    }
  }
  return undefined;
}

function steeringOf(message: Message | undefined): Extract<Block, { type: "steering" }> | undefined {
  return message?.blocks.find((block): block is Extract<Block, { type: "steering" }> => block.type === "steering");
}

function segmentIndexOf(message: Message): number | undefined {
  for (const block of message.blocks) {
    if (block.type !== "card") continue;
    const segment = block.extra?.nativeRunSegment as { index?: number } | undefined;
    if (segment) return segment.index;
  }
  return undefined;
}

/** Where the owner's steers were taken in this reply card: after `beforeText` streamed text elements. */
function steerMarksOf(message: Message | undefined): Array<{ requestId: string; beforeText: number }> {
  for (const block of message?.blocks ?? []) {
    if (block.type === "card" && block.extra?.nativeRun !== undefined) return (block.extra.runSteerMarks as Array<{ requestId: string; beforeText: number }> | undefined) ?? [];
  }
  return [];
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe("steering and ask-card continuation timeline ordering (#381)", () => {
  let root: string;
  let stateDir: string;
  let hub: HubServer;
  let gateway: GatewayChannel | undefined;
  let secret: string;
  const sockets: WebSocket[] = [];
  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "steer-ask-timeline-"));
    stateDir = path.join(root, "instance");
    await mkdir(stateDir);
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
    hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('alpha','Alpha','omp',?)", [hashSecret(secret)]);
  });

  afterEach(async () => {
    sockets.splice(0).forEach((s) => s.terminate());
    await gateway?.disconnect();
    gateway = undefined;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });

  const until = async (check: () => Promise<boolean> | boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!await check()) {
      if (Date.now() > deadline) throw new Error("timeline_test_timeout");
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  it("accepts matching late terminal frames once after reopening the native segment store", async () => {
    const chat = await hub.store.createConversation("owner", ["alpha"], "Native segments");
    const sent = await hub.store.sendMessage("owner", {
      conversationId: chat.id, clientMsgId: "segment_start", text: "Start", attachments: [], mentions: ["alpha"],
    });
    const card = (index: number, text: string, phase = "working") => [{
      type: "card" as const, elements: [{ type: "markdown" as const, text }],
      extra: { nativeRunSegment: { index }, nativeRun: {
        version: 1, id: "run_fixture", revision: 1, phase, startedAt: 1, updatedAt: 1,
        count: 0, completed: 0, failed: 0, truncated: false,
      } },
    }];
    const segment = (index: number) => ({
      id: `msg_segment_${index}`, version: 1, conversationId: chat.id,
      replyTo: sent.message.id, status: "streaming" as const, blocks: card(index, "Partial"),
    });
    await hub.store.publishBotMessage("alpha", segment(0));
    await expect(hub.store.db.transaction(async () => {
      await hub.store.publishBotMessageInTransaction("alpha", segment(1));
      throw new Error("fixture seal rollback");
    })).rejects.toThrow("fixture seal rollback");
    const rolledBack = await hub.store.db.get("SELECT status, version, auto_sealed_version FROM messages WHERE id=?", [segment(0).id]);
    expect(rolledBack).toEqual({ status: "streaming", version: 1, auto_sealed_version: null });
    for (let index = 1; index < 4; index++) await hub.store.publishBotMessage("alpha", segment(index));
    const late = { ...segment(0), version: 2, status: "complete" as const, blocks: card(0, "Final", "done") };
    const reopened = await HubStore.open(path.join(root, "hub"));
    try {
      // A rejected transaction must retain the exception for the next attempt.
      await expect(reopened.db.transaction(async () => {
        await reopened.publishBotMessageInTransaction("alpha", late);
        throw new Error("fixture rollback");
      })).rejects.toThrow("fixture rollback");
      const stale = await reopened.publishBotMessage("alpha", { ...late, version: 1 });
      expect(stale.version).toBe(2);
      expect(blocksText(stale.blocks)).not.toContain("Final");
      const accepted = await reopened.publishBotMessage("alpha", late);
      expect(accepted.version).toBe(3);
      expect(blocksText(accepted.blocks)).toContain("Final");
      expect(await reopened.publishBotMessage("alpha", { ...late, blocks: card(0, "Duplicate", "done") })).toEqual(accepted);
      expect(await reopened.publishBotMessage("alpha", { ...segment(1), version: 2, status: "deleted", blocks: [] }))
        .toMatchObject({ version: 3, status: "deleted", blocks: [] });
      expect(await reopened.publishBotMessage("alpha", { ...late, ...segment(1), version: 2, status: "complete" }))
        .toMatchObject({ version: 3, status: "deleted" });
      const newest = await reopened.db.get<{ status: string }>("SELECT status FROM messages WHERE id=?", [segment(3).id]);
      expect(newest?.status).toBe("streaming");
      const marked = () => reopened.db.all("SELECT id FROM messages WHERE auto_sealed_version IS NOT NULL");
      expect(await marked()).toEqual([{ id: segment(2).id }]);
      await reopened.db.run("DELETE FROM messages WHERE id=?", [segment(2).id]);
      expect(await marked()).toEqual([]);
    } finally {
      await reopened.db.close();
    }
  });

  it("migrates old message rows without inventing a same-version exception", async () => {
    const chat = await hub.store.createConversation("owner", ["alpha"], "Legacy message");
    const input = {
      id: "msg_legacy_done", version: 2, conversationId: chat.id,
      status: "complete" as const, blocks: [{ type: "text" as const, text: "Saved reply" }],
    };
    const original = await hub.store.publishBotMessage("alpha", input);
    await hub.store.db.exec("ALTER TABLE messages DROP COLUMN auto_sealed_version");
    const reopened = await HubStore.open(path.join(root, "hub"));
    try {
      expect(await reopened.db.get("SELECT auto_sealed_version FROM messages WHERE id=?", [input.id]))
        .toEqual({ auto_sealed_version: null });
      expect(await reopened.publishBotMessage("alpha", { ...input, status: "deleted", blocks: [] })).toEqual(original);
    } finally {
      await reopened.db.close();
    }
  });

  async function ownerHeaders(): Promise<{ Authorization: string; "Content-Type": string }> {
    const device = { deviceId: "owner_dev", name: "owner", platform: "web" as const, publicKey };
    await bootstrapTrusted(hub.auth, device);
    const ws = new WebSocket(hub.url.replace("http", "ws") + "/ws");
    sockets.push(ws);
    const frames: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => {
      const f = JSON.parse(raw.toString()) as Record<string, unknown>;
      frames.push(f);
      if (f.type === "snapshot.message") ws.send(JSON.stringify({ v: 1, type: "snapshot.ack", id: f.id, count: Number(f.index) + 1 }));
    });
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const next = async (type: string) => {
      await until(() => frames.some((f) => f.type === type));
      const idx = frames.findIndex((f) => f.type === type);
      return frames.splice(idx, 1)[0]!;
    };
    const nonce = randomBytes(32).toString("base64url");
    ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: "owner_dev", nonce, protocolVersions: [1], capabilities: ["cards.v1"], cursors: {} }));
    const challenge = await next("challenge");
    ws.send(JSON.stringify({ v: 1, type: "auth", signature: sign(null, deviceProof("owner_dev", String(challenge.nonce), nonce), keys.privateKey).toString("base64") }));
    const ready = await next("ready");
    await next("sync.complete");
    return { Authorization: `Bearer ${String(ready.sessionToken)}`, "Content-Type": "application/json" };
  }

  async function tap(message: Message, button: CardElement, receiptId: string, values: Record<string, string> = {}) {
    return gateway!.transport.onCall!("interaction", {
      receiptId,
      conversationId: message.conversationId,
      messageId: message.id,
      userId: "owner",
      actionId: button.actionId!,
      value: button.value ?? {},
      values,
    });
  }

  async function submitViaHub(message: Message, button: CardElement, clientActionId: string, values: Record<string, string> = {}) {
    const ws = sockets[sockets.length - 1];
    if (!ws) throw new Error("owner_ws_not_connected");
    let acked = false;
    const onMessage = (raw: Buffer) => {
      const f = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (f.type === "interaction.ack" && f.clientActionId === clientActionId) acked = true;
    };
    ws.on("message", onMessage);
    try {
      ws.send(JSON.stringify({
        v: 1,
        type: "interaction.submit",
        clientActionId,
        conversationId: message.conversationId,
        messageId: message.id,
        actionId: button.actionId!,
        values,
      }));
      await until(() => acked);
    } finally {
      ws.off("message", onMessage);
    }
  }

  async function steerStatus(headers: Record<string, string>, conversationId: string): Promise<{ supported: boolean; targetId?: string }> {
    const res = await fetch(`${hub.url}/api/conversations/${conversationId}/steer?botId=alpha`, { headers });
    expect(res.status).toBe(200);
    return await res.json() as { supported: boolean; targetId?: string };
  }

  async function ownerSteer(headers: Record<string, string>, conversationId: string, targetId: string | undefined, requestId: string, text: string, extra: Record<string, unknown> = {}): Promise<Message> {
    const res = await fetch(`${hub.url}/api/conversations/${conversationId}/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ botId: "alpha", requestId, targetId, text, ...extra }),
    });
    expect(res.status).toBe(200);
    return await res.json() as Message;
  }

  /** Every record of the conversation, tombstones included (a recalled card stays visible here). */
  const allMessages = async (conversationId: string) => (await hub.store.snapshot("owner", conversationId)).messages;
  const visible = async (conversationId: string) => visibleMessages(await allMessages(conversationId));

  /** An answered question card no longer holds the turn's next input, so a Bot may steer again. */
  const untilAskCardClosed = (conversationId: string, askCardId: string) => until(async () => {
    const card = (await allMessages(conversationId)).find((m) => m.id === askCardId);
    return Boolean(card) && !hasPendingCardAction(card!.blocks);
  });

  /**
   * A turn that Bot "beta" (same Host, granted) started in its direct conversation with "alpha".
   * Only a Bot-to-Bot steer still splits the reply card (an owner's steer stays in one card), so the
   * split and continuation-ordering tests drive their steers through `steer`.
   */
  async function startBotTurn(text: string) {
    const betaSecret = randomBytes(32).toString("base64url");
    await hub.profile.update({ name: "LocalHost", revision: 0 });
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('beta','Beta','codex',?)", [hashSecret(betaSecret)]);
    const guard = async () => undefined;
    await hub.botMessages.grant({ sourceHost: "LocalHost", sourceBot: "beta", targetBot: "alpha" }, guard);
    const resolved = await hub.botMessages.local({
      operation: "resolve", host: "LocalHost", bot: "alpha", requestId: "bot_turn_resolve", data: {},
    }, "beta", guard, true) as { conversationId: string };
    let sequence = 0;
    const deliver = async (body: string, delivery?: "steer") => await hub.botMessages.local({
      operation: "send", host: "LocalHost", bot: "alpha", conversation: resolved.conversationId, requestId: `bot_turn_send_${++sequence}`,
      data: { text: body, attachments: [], ...(delivery ? { delivery } : {}) },
    }, "beta", guard, true) as { conversationId: string; messageId: string; delivery?: { actual: string; reason?: string } };
    const first = await deliver(text);
    return {
      conversationId: resolved.conversationId,
      messageId: first.messageId,
      send: (body: string) => deliver(body),
      steer: async (body: string) => {
        const result = await deliver(body, "steer");
        expect(result.delivery).toMatchObject({ actual: "steered" });
        return result;
      },
    };
  }

  it.each([
    { engine: "omp" as const, accumulatedResult: false },
    { engine: "codex" as const, accumulatedResult: true },
    { engine: "deepseek" as const, accumulatedResult: true },
  ])("keeps one streaming reply card across an accepted owner steer ($engine, accumulated=$accumulatedResult)", async ({ engine, accumulatedResult }) => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine, locale: "zh" }));
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Steer timeline", "direct");
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;
    let steered = false;
    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine,
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async (steerInput) => {
          steered = true;
          if (engine === "omp") steerInput.onOutcome?.({ status: "applied", via: "fold" });
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "第一阶段：正在分析现有结构。", delta: true });
          await new Promise<void>((resolve) => { finishTurn = resolve; });
          // A cumulative result is exactly the streamed text of the whole turn (one card now holds all of it).
          await input.onEngineEvent?.({ type: "assistant_text", text: `${accumulatedResult ? "\n\n" : ""}第二阶段：已按引导切换方案 B。`, delta: true });
          return {
            text: accumulatedResult
              ? "第一阶段：正在分析现有结构。\n\n第二阶段：已按引导切换方案 B。"
              : "第二阶段：已按引导切换方案 B。",
          };
        },
      },
    });

    const { message: userMsg } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u1", text: "开始长任务", attachments: [], mentions: ["alpha"] });
    await until(async () => (await visible(chat.id)).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("第一阶段")));
    const replyId = (await visible(chat.id)).find((m) => m.authorType === "bot")!.id;

    const status = await steerStatus(headers, chat.id);
    expect(status.supported).toBe(true);
    expect(status.targetId).toBeTruthy();

    const steerMsg = await ownerSteer(headers, chat.id, status.targetId, "steer_1", "改用方案 B");
    expect(steered).toBe(true);
    // The Hub records which turn took the steer: the App shows it inside that turn's reply card.
    expect(steeringOf(steerMsg)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });

    // While the turn is STILL LIVE the steer is a plain record below the one reply card, which keeps streaming
    // and records where the steer was taken: after the one text element streamed so far.
    await until(async () => steerMarksOf((await visible(chat.id)).find((m) => m.id === replyId)).length > 0);
    const live = await visible(chat.id);
    expect(steerMarksOf(live[1])).toEqual([{ requestId: "steer_1", beforeText: 1, userId: "owner", targetId: expect.any(String) }]);
    expect(live.map((m) => m.id)).toEqual([userMsg.id, replyId, steerMsg.id]);
    expect(live[1]!.status).toBe("streaming");
    expect(isRunActive(runPhaseOf(live[1]!) as never)).toBe(true);
    expect(hasStopButton(live[1]!)).toBe(true);
    expect(emitEvent).toBeDefined();

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = await visible(chat.id);
    expect(msgs.map((m) => m.id)).toEqual([userMsg.id, replyId, steerMsg.id]);
    const reply = msgs[1]!;
    expect(reply.authorType).toBe("bot");
    expect(reply.status).toBe("complete");
    expect(runPhaseOf(reply)).toBe("done");
    expect(reply.replyTo).toBe(userMsg.id);
    expect(segmentIndexOf(reply) ?? 0).toBe(0);
    expect(occurrences(blocksText(reply.blocks), "第一阶段：正在分析现有结构。")).toBe(1);
    expect(occurrences(blocksText(reply.blocks), "第二阶段：已按引导切换方案 B。")).toBe(1);
    expect(steeringOf(msgs[2])).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    expect(steerMarksOf(reply)).toEqual([{ requestId: "steer_1", beforeText: 1, userId: "owner", targetId: expect.any(String) }]);
    // No continuation card was ever created, sealed or recalled for this turn.
    expect((await allMessages(chat.id)).filter((m) => m.authorType === "bot").map((m) => m.id)).toEqual([replyId]);
    for (let i = 1; i < msgs.length; i++) {
      expect(msgs[i]!.createdAt).toBeGreaterThan(msgs[i - 1]!.createdAt);
    }
  });

  it("does not split when an explicit steer is rejected", async () => {
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Rejected steer", "direct");
    const runtime = createCoreServiceRuntime();
    let finishTurn!: () => void;
    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => { throw new EngineSteeringRejectedError("queued"); },
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "正在执行主任务", delta: true });
          await new Promise<void>((resolve) => { finishTurn = resolve; });
          return { text: "主任务已完成" };
        },
      },
    });

    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_rej", text: "执行任务", attachments: [], mentions: ["alpha"] });
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("正在执行主任务")));

    const status = await steerStatus(headers, chat.id);
    const res = await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ botId: "alpha", requestId: "steer_rej", targetId: status.targetId, text: "不应拆分" }),
    });
    expect(res.status).toBe(200);
    // A rejected steer was never part of the turn: no turn is recorded on it.
    const rejected = steeringOf(await res.json() as Message);
    expect(rejected?.outcome).toBe("rejected");
    expect(rejected?.sourceMessageId).toBeUndefined();

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const botMsgs = msgs.filter((m) => m.authorType === "bot");
    expect(botMsgs).toHaveLength(1);
    expect(blocksText(botMsgs[0]!.blocks)).toContain("主任务已完成");
    expect(steerMarksOf(botMsgs[0])).toEqual([]);
  });

  it("keeps one reply card for Claude native inputs adopted after or before the steer call returns, withdrawn, or dropped", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "claude", locale: "zh" }));
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Claude native input", "direct");
    const runtime = createCoreServiceRuntime();
    const observers: NativeInputObserver[] = [];
    // How the engine reports each native input while the steer call is still running.
    type Plan = "queued" | "silent" | "adopted";
    const plans: Plan[] = [];
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;

    const steerRecord = async (requestId: string) => (await allMessages(chat.id)).find((m) => m.authorType === "user" && m.clientMsgId === requestId);
    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "claude",
      runtime,
      bridge: {
        supportsSteering: () => true,
        nativeInputCapability: async () => ({ sendNow: true, cancel: true, modelReceipt: true }),
        steerActiveTurn: async (input) => {
          const plan = plans.shift();
          if (input.nativeInput) {
            observers.push(input.nativeInput);
            if (plan === "queued") input.nativeInput.onProgress({ state: "queued" });
            if (plan === "adopted") {
              // Adoption lands on the Hub BEFORE this steer call returns.
              input.nativeInput.onProgress({ state: "queued" });
              input.nativeInput.onProgress({ state: "dequeued" });
              input.nativeInput.onProgress({ state: "received" });
              await until(async () => steeringOf(await steerRecord("ni_4"))?.nativeInput?.state === "received");
              expect(steeringOf(await steerRecord("ni_4"))?.outcome).toBe("accepted");
            }
          }
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "第一段输出", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "第一段输出\n\n采纳后的回复" };
        },
      },
    });

    const { message: userMsg } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_cl", text: "启动", attachments: [], mentions: ["alpha"] });
    await until(async () => (await visible(chat.id)).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("第一段输出")));
    const replyId = (await visible(chat.id)).find((m) => m.authorType === "bot")!.id;
    const botIds = async () => (await allMessages(chat.id)).filter((m) => m.authorType === "bot").map((m) => m.id);
    const settle = () => new Promise((r) => setTimeout(r, 80));

    const status = await steerStatus(headers, chat.id);
    // 1) Queued, then withdrawn: no second card.
    plans.push("queued");
    await ownerSteer(headers, chat.id, status.targetId, "ni_1", "先撤回这条", { mode: "message" });
    expect(observers).toHaveLength(1);
    observers[0]!.onProgress({ state: "cancelled" });
    await until(async () => steeringOf(await steerRecord("ni_1"))?.nativeInput?.state === "cancelled");
    await settle();
    expect(await botIds()).toEqual([replyId]);

    // 2) Queued, then dropped by the engine: no second card.
    plans.push("queued");
    await ownerSteer(headers, chat.id, status.targetId, "ni_2", "排队后被丢弃", { mode: "message" });
    expect(observers).toHaveLength(2);
    observers[1]!.onProgress({ state: "dropped", reason: "engine_exit" });
    await until(async () => steeringOf(await steerRecord("ni_2"))?.nativeInput?.state === "dropped");
    await settle();
    expect(await botIds()).toEqual([replyId]);

    // 3) The steer call returns first (accepted, turn recorded); adoption follows: still one card.
    plans.push("silent");
    const third = await ownerSteer(headers, chat.id, status.targetId, "ni_3", "返回后才采纳的补充", { mode: "message" });
    expect(observers).toHaveLength(3);
    expect(steeringOf(third)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    observers[2]!.onProgress({ state: "queued" });
    observers[2]!.onProgress({ state: "dequeued" });
    observers[2]!.onProgress({ state: "received" });
    await until(async () => steeringOf(await steerRecord("ni_3"))?.nativeInput?.state === "received");
    await settle();
    expect(steeringOf(await steerRecord("ni_3"))).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    expect(await botIds()).toEqual([replyId]);

    // 4) Adoption (dequeued/received) reaches the Hub before the steer call returns: the turn is still recorded.
    plans.push("adopted");
    const fourth = await ownerSteer(headers, chat.id, status.targetId, "ni_4", "返回前已采纳的补充", { mode: "message" });
    expect(observers).toHaveLength(4);
    expect(steeringOf(fourth)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id, nativeInput: { state: "received" } });
    await emitEvent?.({ type: "assistant_text", text: "\n\n采纳后的回复", delta: true });
    await until(async () => (await visible(chat.id)).some((m) => m.id === replyId && blocksText(m.blocks).includes("采纳后的回复")));
    const live = (await visible(chat.id)).find((m) => m.id === replyId)!;
    expect(live.status).toBe("streaming");
    expect(await botIds()).toEqual([replyId]);

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = await visible(chat.id);
    expect(await botIds()).toEqual([replyId]);
    expect(msgs.map((m) => m.id)).toEqual([userMsg.id, replyId, ...(await Promise.all(["ni_1", "ni_2", "ni_3", "ni_4"].map(async (id) => (await steerRecord(id))!.id)))]);
    const reply = msgs[1]!;
    expect(reply.status).toBe("complete");
    expect(runPhaseOf(reply)).toBe("done");
    expect(reply.replyTo).toBe(userMsg.id);
    expect(occurrences(blocksText(reply.blocks), "第一段输出")).toBe(1);
    expect(occurrences(blocksText(reply.blocks), "采纳后的回复")).toBe(1);
    for (const id of ["ni_3", "ni_4"]) expect(steeringOf(await steerRecord(id))).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    // Only adopted (dequeued/received) inputs are marked in the card; withdrawn or dropped ones are not.
    expect(steerMarksOf(reply)).toEqual([{ requestId: "ni_3", beforeText: 1, userId: "owner", targetId: expect.any(String) }, { requestId: "ni_4", beforeText: 1, userId: "owner", targetId: expect.any(String) }]);
  });

  it("keeps one reply card across consecutive mid-turn owner steers in strict chronological order", async () => {
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Multi steer", "direct");
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async (steerInput) => {
          steerInput.onOutcome?.({ status: "applied", via: "fold" });
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "段落一", delta: true });
          await new Promise<void>((resolve) => { finishTurn = resolve; });
          return { text: "段落一\n\n段落二\n\n段落三" };
        },
      },
    });

    const { message: userMsg } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_multi", text: "开始", attachments: [], mentions: ["alpha"] });
    await until(async () => (await visible(chat.id)).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("段落一")));
    const replyId = (await visible(chat.id)).find((m) => m.authorType === "bot")!.id;
    const liveReply = async () => (await visible(chat.id)).find((m) => m.id === replyId)!;

    const status = await steerStatus(headers, chat.id);
    const first = await ownerSteer(headers, chat.id, status.targetId, "ms_1", "第一次引导");
    expect(steeringOf(first)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    await emitEvent?.({ type: "assistant_text", text: "\n\n段落二", delta: true });
    await until(async () => blocksText((await liveReply()).blocks).includes("段落二"));
    expect((await liveReply()).status).toBe("streaming");

    const second = await ownerSteer(headers, chat.id, status.targetId, "ms_2", "第二次引导");
    expect(steeringOf(second)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    await emitEvent?.({ type: "assistant_text", text: "\n\n段落三", delta: true });
    await until(async () => blocksText((await liveReply()).blocks).includes("段落三"));
    const live = await liveReply();
    expect(live.status).toBe("streaming");
    const card = live.blocks.find(block => block.type === "card");
    const paragraphs = card?.elements.filter(element => element.id?.startsWith("md_")).map(element => element.text?.trim());
    expect((await allMessages(chat.id)).filter((m) => m.authorType === "bot").map((m) => m.id)).toEqual([replyId]);

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = await visible(chat.id);
    expect(msgs.map((m) => m.id)).toEqual([userMsg.id, replyId, first.id, second.id]);
    expect(blocksText(msgs[2]!.blocks)).toContain("第一次引导");
    expect(blocksText(msgs[3]!.blocks)).toContain("第二次引导");
    const reply = msgs[1]!;
    expect(reply.status).toBe("complete");
    expect(runPhaseOf(reply)).toBe("done");
    expect(reply.replyTo).toBe(userMsg.id);
    for (const part of ["段落一", "段落二", "段落三"]) expect(occurrences(blocksText(reply.blocks), part)).toBe(1);
    for (const steer of [msgs[2]!, msgs[3]!]) expect(steeringOf(steer)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    expect(paragraphs).toEqual(["段落一", "段落二", "段落三"]);
    // A steer starts a new live text element even when the model streams continuously.
    expect(steerMarksOf(reply)).toEqual([{ requestId: "ms_1", beforeText: 1, userId: "owner", targetId: expect.any(String) }, { requestId: "ms_2", beforeText: 2, userId: "owner", targetId: expect.any(String) }]);
    expect((await allMessages(chat.id)).filter((m) => m.authorType === "bot").map((m) => m.id)).toEqual([replyId]);
    for (let i = 1; i < msgs.length; i++) {
      expect(msgs[i]!.createdAt).toBeGreaterThan(msgs[i - 1]!.createdAt);
    }
  });

  it("retains the earliest 64 input positions when a reply receives further steers", async () => {
    const chat = await hub.store.createConversation("owner", ["alpha"], "Long-running turn", "long_turn");
    const runtime = createCoreServiceRuntime();
    let finish: (() => void) | undefined;
    gateway = await attachGateway({
      stateDir, url: hub.instanceUrl.replace("http", "ws") + "/instance", botId: "alpha", secret, engine: "omp", runtime,
      bridge: {
        handleAuthorizedMessage: async input => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "Working", delta: true });
          await new Promise<void>(resolve => { finish = resolve; });
          return { text: "Done" };
        },
      },
    });
    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "start_66", text: "Start", attachments: [], mentions: ["alpha"] });
    try {
      await until(() => !!finish && !!runtime.activeRuns.get(`lark:${chat.id}`)?.markSteer);
      const run = runtime.activeRuns.get(`lark:${chat.id}`)!;
      for (let index = 0; index < 66; index++) {
        await run.markSteer!({ userId: "owner", targetId: "target", requestId: `input_${index}` });
      }
    } finally { finish?.(); }
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));
    const card = (await visible(chat.id)).find(message => message.authorType === "bot");
    expect(steerMarksOf(card).map(mark => mark.requestId)).toEqual(Array.from({ length: 64 }, (_, index) => `input_${index}`));
  });

  it("places post-answer output below a blocking AskUserQuestion card and recalls empty pre-ask placeholders", async () => {
    const chat = await hub.store.createConversation("owner", ["alpha"], "Ask card order", "direct");
    const runtime = createCoreServiceRuntime();
    let mode: "with-preface" | "immediate-ask" = "with-preface";

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        handleAuthorizedMessage: async (input) => {
          if (mode === "with-preface") {
            await input.onEngineEvent?.({ type: "assistant_text", text: "先向你确认发布策略：", delta: true });
          } else {
            await input.onEngineEvent?.({ type: "tool_use", toolName: "AskUserQuestion", toolUseId: "ask_1", toolInput: {} });
          }
          await input.onApprovalRequest?.({
            engine: "omp",
            toolName: "AskUserQuestion",
            toolInput: {
              questions: [{
                header: "策略",
                question: "选择哪种策略？",
                options: [{ label: "稳妥模式" }, { label: "激进模式" }],
              }],
            },
          });
          await input.onEngineEvent?.({ type: "assistant_text", text: mode === "with-preface" ? "已按稳妥模式完成。" : "已直接按选择执行。", delta: true });
          return { text: mode === "with-preface" ? "先向你确认发布策略：\n\n已按稳妥模式完成。" : "已直接按选择执行。" };
        },
      },
    });

    // Case A: With pre-question text -> [M_user, M_bot1, M_ask, M_bot2]
    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_ask_1", text: "帮我发布", attachments: [], mentions: ["alpha"] });
    let askCard!: Message;
    await until(async () => {
      const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
      const found = msgs.find((m) => buttons(m).some((b) => b.name === "askq_submit"));
      if (found) { askCard = found; return true; }
      return false;
    });
    const submitBtn1 = buttons(askCard).find((b) => b.name === "askq_submit")!;
    await tap(askCard, submitBtn1, "ans_1", { q0: "0" });
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const turn1 = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    expect(turn1).toHaveLength(4);
    expect(blocksText(turn1[0]!.blocks)).toContain("帮我发布");
    expect(turn1[1]!.authorType).toBe("bot");
    expect(runPhaseOf(turn1[1]!)).toBe("done");
    expect(blocksText(turn1[1]!.blocks)).toContain("先向你确认发布策略：");
    expect(blocksText(turn1[1]!.blocks)).not.toContain("已按稳妥模式完成");
    expect(turn1[2]!.id).toBe(askCard.id);
    expect(turn1[3]!.authorType).toBe("bot");
    expect(runPhaseOf(turn1[3]!)).toBe("done");
    expect(blocksText(turn1[3]!.blocks)).toContain("已按稳妥模式完成。");
    expect(blocksText(turn1[3]!.blocks)).not.toContain("先向你确认发布策略");

    // Case B: Immediate AskUserQuestion with no pre-question text -> empty M_bot1 is recalled -> [M_user, M_ask, M_bot2]
    mode = "immediate-ask";
    const beforeCount = turn1.length;
    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_ask_2", text: "直接问我", attachments: [], mentions: ["alpha"] });
    let askCard2!: Message;
    await until(async () => {
      const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).slice(beforeCount);
      const found = msgs.find((m) => buttons(m).some((b) => b.name === "askq_submit"));
      if (found) { askCard2 = found; return true; }
      return false;
    });
    const submitBtn2 = buttons(askCard2).find((b) => b.name === "askq_submit")!;
    await tap(askCard2, submitBtn2, "ans_2", { q0: "1" });
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const turn2 = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).slice(beforeCount);
    expect(turn2).toHaveLength(3);
    expect(blocksText(turn2[0]!.blocks)).toContain("直接问我");
    expect(turn2[1]!.id).toBe(askCard2.id);
    expect(turn2[2]!.authorType).toBe("bot");
    expect(blocksText(turn2[2]!.blocks)).toContain("已直接按选择执行。");
    expect(turn2[2]!.createdAt).toBeGreaterThan(turn2[1]!.createdAt);
  });

  it("splits below an async user_input_request card answered into an active turn", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
    const chat = await hub.store.createConversation("owner", ["alpha"], "Async ask timeline", "direct");
    const runtime = createCoreServiceRuntime();
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "先整理现有条目，有两点需要确认：", delta: true });
          await input.onEngineEvent?.({
            type: "user_input_request",
            toolName: "request_user_input_async",
            requestId: "async_req_1",
            toolInput: { questions: [{ title: "输出格式？", options: ["表格", "清单"] }] },
          });
          await new Promise<void>((resolve) => { finishTurn = resolve; });
          await input.onEngineEvent?.({ type: "assistant_text", text: "收到，已按表格格式输出完毕。", delta: true });
          return { text: "先整理现有条目，有两点需要确认：\n\n收到，已按表格格式输出完毕。" };
        },
      },
    });

    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_async", text: "整理数据", attachments: [], mentions: ["alpha"] });
    let askCard!: Message;
    await until(async () => {
      const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
      const found = msgs.find((m) => buttons(m).some((b) => b.name === "askq_submit"));
      if (found) { askCard = found; return true; }
      return false;
    });

    const submitBtn = buttons(askCard).find((b) => b.name === "askq_submit")!;
    await tap(askCard, submitBtn, "async_ans_1", { q0: "0" });
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).filter((m) => m.authorType === "bot").length === 3);

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    expect(msgs).toHaveLength(4);
    expect(blocksText(msgs[1]!.blocks)).toContain("先整理现有条目");
    expect(msgs[2]!.id).toBe(askCard.id);
    expect(blocksText(msgs[3]!.blocks)).toContain("收到，已按表格格式输出完毕。");
    expect(blocksText(msgs[3]!.blocks)).not.toContain("先整理现有条目");
    expect(msgs[3]!.createdAt).toBeGreaterThan(msgs[2]!.createdAt);
  });

  it("folds an owner steer into the new run started by answering a question after the original turn ended", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Queued answer steer", "direct");
    const runtime = createCoreServiceRuntime();
    const finish = deferred<void>();
    let turns = 0;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          if (++turns === 1) {
            await input.onEngineEvent?.({
              type: "user_input_request",
              toolName: "request_user_input_async",
              requestId: "queued_question",
              toolInput: { questions: [{ title: "Choose a format", options: ["Table", "List"] }] },
            });
            return { text: "Waiting for a format." };
          }
          await input.onEngineEvent?.({ type: "assistant_text", text: "Preparing the answer.", delta: true });
          input.abortSignal?.addEventListener("abort", () => finish.resolve(), { once: true });
          await finish.promise;
          await input.onEngineEvent?.({ type: "assistant_text", text: "\n\nFollow-up complete.", delta: true });
          return { text: "Preparing the answer.\n\nFollow-up complete." };
        },
      },
    });

    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "queued_question_origin", text: "Prepare a report", attachments: [], mentions: ["alpha"] });
    const hasSubmit = (message: Message) => buttons(message).some(button => button.name === "askq_submit");
    await until(async () => (await visible(chat.id)).some(hasSubmit) && !runtime.activeRuns.has(`lark:${chat.id}`));
    const question = (await visible(chat.id)).find(hasSubmit)!;
    await submitViaHub(question, buttons(question).find(button => button.name === "askq_submit")!, "queued_answer_submit", { q0: "0" });
    const isFollowup = (message: Message) => message.authorType === "bot" && message.replyTo === question.id && !!runPhaseOf(message);
    await until(async () => (await visible(chat.id)).some(message => isFollowup(message) && blocksText(message.blocks).includes("Preparing the answer.")));
    const followup = (await visible(chat.id)).find(isFollowup)!;

    // A card reply anchor does not make the follow-up a run started by a Bot message.
    expect(await gateway.transport.onCall!("botMessage.steer.status", { conversationId: chat.id }))
      .toEqual({ supported: true, reason: "no_active_turn" });
    const status = await steerStatus(headers, chat.id);
    const steer = await ownerSteer(headers, chat.id, status.targetId, "queued_answer_steer", "Include an overview");
    expect(steeringOf(steer)).toMatchObject({ outcome: "accepted", sourceMessageId: question.id });
    await until(async () => steerMarksOf((await visible(chat.id)).find(message => message.id === followup.id)).length === 1);
    const timeline = await visible(chat.id);
    expect(foldRunSteers(timeline).anchors.get(steer.id)).toBe(followup.id);

    finish.resolve();
    await until(async () => (await visible(chat.id)).some(message => message.id === followup.id && message.status === "complete"));
    const replies = (await visible(chat.id)).filter(isFollowup);
    expect(replies.map(message => message.id)).toEqual([followup.id]);
    expect(blocksText(replies[0]!.blocks)).toContain("Follow-up complete.");
  });

  it("keeps the one reply card and creates no empty trailing card when an owner steer lands right before turn completion", async () => {
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Tail steer", "direct");
    const runtime = createCoreServiceRuntime();
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async (steerInput) => {
          steerInput.onOutcome?.({ status: "applied", via: "fold" });
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "主体工作已完成。", delta: true });
          await new Promise<void>((resolve) => { finishTurn = resolve; });
          // Turn ends with no new post-steer text (only accumulated pre-steer text).
          return { text: "主体工作已完成。" };
        },
      },
    });

    const { message: userMsg } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_tail", text: "执行", attachments: [], mentions: ["alpha"] });
    await until(async () => (await visible(chat.id)).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("主体工作已完成")));
    const replyId = (await visible(chat.id)).find((m) => m.authorType === "bot")!.id;

    const status = await steerStatus(headers, chat.id);
    const steerMsg = await ownerSteer(headers, chat.id, status.targetId, "tail_1", "收尾补充");
    expect(steeringOf(steerMsg)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    await new Promise((r) => setTimeout(r, 80));
    expect((await visible(chat.id)).map((m) => m.id)).toEqual([userMsg.id, replyId, steerMsg.id]);

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = await visible(chat.id);
    expect(msgs.map((m) => m.id)).toEqual([userMsg.id, replyId, steerMsg.id]);
    expect(msgs[1]!.status).toBe("complete");
    expect(runPhaseOf(msgs[1]!)).toBe("done");
    expect(occurrences(blocksText(msgs[1]!.blocks), "主体工作已完成。")).toBe(1);
    expect(blocksText(msgs[2]!.blocks)).toContain("收尾补充");
    expect(steerMarksOf(msgs[1])).toEqual([{ requestId: "tail_1", beforeText: 1, userId: "owner", targetId: expect.any(String) }]);
    // Nothing was created and then recalled: the only Bot record of the turn is the one reply card.
    expect((await allMessages(chat.id)).filter((m) => m.authorType === "bot").map((m) => m.id)).toEqual([replyId]);
  });

  it("splits below a Bot-to-Bot steer and preserves deduplicated messages wait reply aggregation", async () => {
    const betaSecret = randomBytes(32).toString("base64url");
    await hub.profile.update({ name: "LocalHost", revision: 0 });
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('beta','Beta','codex',?)", [hashSecret(betaSecret)]);
    const guard = async () => undefined;
    await hub.botMessages.grant({ sourceHost: "LocalHost", sourceBot: "beta", targetBot: "alpha" }, guard);
    const runtime = createCoreServiceRuntime();
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async (steerInput) => {
          steerInput.onOutcome?.({ status: "applied", via: "fold" });
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "阶段一完成", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          await input.onEngineEvent?.({ type: "assistant_text", text: "阶段二日志已核对", delta: true });
          return { text: "阶段一完成\n\n阶段二日志已核对" };
        },
      },
    });

    const resolved = await hub.botMessages.local({
      operation: "resolve",
      host: "LocalHost",
      bot: "alpha",
      requestId: "bot_resolve_1",
      data: {},
    }, "beta", guard, true) as { conversationId: string };

    const sent = await hub.botMessages.local({
      operation: "send",
      host: "LocalHost",
      bot: "alpha",
      conversation: resolved.conversationId,
      requestId: "bot_req_1",
      data: { text: "请核对服务", attachments: [] },
    }, "beta", guard, true) as { conversationId: string; messageId: string };

    await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("阶段一完成")));

    const steered = await hub.botMessages.local({
      operation: "send",
      host: "LocalHost",
      bot: "alpha",
      conversation: sent.conversationId,
      requestId: "bot_steer_1",
      data: { text: "顺便检查错误日志", attachments: [], delivery: "steer" },
    }, "beta", guard, true) as { delivery?: { actual: string } };
    expect(steered.delivery?.actual).toBe("steered");

    await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).filter((m) => m.authorType === "bot").length === 2);
    finishTurn();
    await until(async () => !runtime.activeRuns.has(`lark:${sent.conversationId}`) && (await hub.store.pendingForBot("alpha")).length === 0);

    const msgs = visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages);
    expect(msgs).toHaveLength(4);
    expect(blocksText(msgs[1]!.blocks)).toContain("阶段一完成");
    expect(blocksText(msgs[2]!.blocks)).toContain("顺便检查错误日志");
    expect(blocksText(msgs[3]!.blocks)).toContain("阶段二日志已核对");
    expect(blocksText(msgs[3]!.blocks)).not.toContain("阶段一完成");

    const waited = await hub.botMessages.local({
      operation: "wait",
      host: "LocalHost",
      bot: "alpha",
      conversation: sent.conversationId,
      requestId: "bot_wait_1",
      data: { messageId: sent.messageId },
    }, "beta", guard, true) as { status: string; text: string };
    expect(waited.status).toBe("completed");
    expect(waited.text).toContain("阶段一完成");
    expect(waited.text).toContain("阶段二日志已核对");
    expect(waited.text.match(/阶段一完成/g)).toHaveLength(1);
  });

  it("does not split when OMP accepts a steer RPC but later reports dropped", async () => {
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "OMP dropped steer", "direct");
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let reportOutcome: ((o: { status: "applied" | "dropped"; via?: "fold"; reason?: string }) => void) | undefined;
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          reportOutcome = steerInput.onOutcome as typeof reportOutcome;
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "原任务前半段", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "原任务前半段\n\n原任务收尾完成。" };
        },
      },
    });

    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_drop", text: "运行主任务", attachments: [], mentions: ["alpha"] });
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("原任务前半段")));

    const status = await steerStatus(headers, chat.id);
    const res = await fetch(`${hub.url}/api/conversations/${chat.id}/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ botId: "alpha", requestId: "drop_1", targetId: status.targetId, text: "来不及采纳的引导" }),
    });
    expect(res.status).toBe(200);

    // Engine keeps streaming original-task text and then drops the steer.
    await emitEvent?.({ type: "assistant_text", text: "\n\n原任务收尾完成。", delta: true });
    reportOutcome?.({ status: "dropped", reason: "not_started" });
    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const botMsgs = msgs.filter((m) => m.authorType === "bot");
    expect(botMsgs).toHaveLength(1);
    expect(blocksText(botMsgs[0]!.blocks)).toContain("原任务收尾完成。");
    // Never adopted: the card records no place for it.
    expect(steerMarksOf(botMsgs[0])).toEqual([]);
  });

  it("keeps adoption and post-steer deltas that arrive before the owner steer call returns in the same reply card", async () => {
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Early adoption", "direct");
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          // Adoption fires BEFORE the RPC returns, immediately followed by post-steer deltas.
          steerInput.onOutcome?.({ status: "applied", via: "fold" });
          await emitEvent?.({ type: "assistant_text", text: "采纳后的第一段输出", delta: true });
          await new Promise((r) => setTimeout(r, 150));
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "采纳前的旧输出", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "采纳后的第一段输出" };
        },
      },
    });

    const { message: userMsg } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_early", text: "开始", attachments: [], mentions: ["alpha"] });
    await until(async () => (await visible(chat.id)).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("采纳前的旧输出")));
    const replyId = (await visible(chat.id)).find((m) => m.authorType === "bot")!.id;

    const status = await steerStatus(headers, chat.id);
    const steerMsg = await ownerSteer(headers, chat.id, status.targetId, "early_1", "马上切段");
    expect(steeringOf(steerMsg)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    await until(async () => blocksText((await visible(chat.id)).find((m) => m.id === replyId)!.blocks).includes("采纳后的第一段输出"));
    const live = await visible(chat.id);
    expect(live.map((m) => m.id)).toEqual([userMsg.id, replyId, steerMsg.id]);
    expect(live[1]!.status).toBe("streaming");
    expect(blocksText(live[1]!.blocks)).toContain("采纳前的旧输出");

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = await visible(chat.id);
    expect(msgs.map((m) => m.id)).toEqual([userMsg.id, replyId, steerMsg.id]);
    expect(msgs[1]!.status).toBe("complete");
    expect(msgs[1]!.replyTo).toBe(userMsg.id);
    expect(occurrences(blocksText(msgs[1]!.blocks), "采纳前的旧输出")).toBe(1);
    expect(occurrences(blocksText(msgs[1]!.blocks), "采纳后的第一段输出")).toBe(1);
    expect(blocksText(msgs[2]!.blocks)).toContain("马上切段");
    // Marked at adoption, before the post-steer delta: after the one pre-steer text element.
    expect(steerMarksOf(msgs[1])).toEqual([{ requestId: "early_1", beforeText: 1, userId: "owner", targetId: expect.any(String) }]);
    expect((await allMessages(chat.id)).filter((m) => m.authorType === "bot").map((m) => m.id)).toEqual([replyId]);
  });

  it.each([
    { engine: "omp", failure: "timeout" },
    { engine: "omp", failure: "disconnect" },
    { engine: "claude", failure: "disconnect" },
  ] as const)("retains an adopted $engine input in its original reply after $failure", async ({ engine, failure }) => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine, locale: "zh" }));
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Timed-out steer", "direct");
    const runtime = createCoreServiceRuntime();
    const finishSteer = deferred<void>();
    const finishTurn = deferred<void>();
    const nativeMode = engine === "claude";
    let emitEvent: ((event: EngineStreamEvent) => void | Promise<void>) | undefined;
    let attempts = 0;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine,
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        nativeInputCapability: async () => ({ sendNow: true, cancel: true, modelReceipt: true }),
        steerActiveTurn: async input => {
          attempts++;
          if (input.nativeInput) {
            input.nativeInput.onProgress({ state: "queued" });
            input.nativeInput.onProgress({ state: "dequeued" });
            input.nativeInput.onProgress({ state: "received" });
          } else {
            input.onOutcome?.({ status: "applied", via: "fold" });
          }
          await emitEvent?.({ type: "assistant_text", text: "\n\nAdopting the supplement.", delta: true });
          await finishSteer.promise;
          return true;
        },
        handleAuthorizedMessage: async input => {
          if (input.text === "Start the next turn") return { text: "Next turn complete." };
          emitEvent = input.onEngineEvent;
          await emitEvent?.({ type: "assistant_text", text: "Working on the first turn.", delta: true });
          await finishTurn.promise;
          return { text: "Working on the first turn.\n\nAdopting the supplement." };
        },
      },
    });

    try {
      const { message: first } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "timeout_turn_1", text: "Start the first turn", attachments: [], mentions: ["alpha"] });
      const findReply = (messages: Message[], replyTo: string) => messages.find(message => message.authorType === "bot" && message.replyTo === replyTo && !!runPhaseOf(message));
      await until(async () => blocksText(findReply(await visible(chat.id), first.id)?.blocks ?? []).includes("Working on the first turn."));
      const status = await steerStatus(headers, chat.id);
      const requestId = "timeout_steer";
      const extra = nativeMode ? { mode: "message" } : {};
      const receipt = ownerSteer(headers, chat.id, status.targetId, requestId, "Include the appendix", extra);
      const adoption = nativeMode ? { nativeInput: { state: "received" } } : { application: { status: "applied", via: "fold" } };
      await until(async () => {
        const messages = await visible(chat.id);
        const control = steeringOf(messages.find(message => message.clientMsgId === requestId));
        const taken = nativeMode ? control?.nativeInput?.state === "received" : control?.application?.status === "applied";
        return taken && blocksText(findReply(messages, first.id)?.blocks ?? []).includes("Adopting the supplement.");
      });
      const pendingTimeline = await visible(chat.id);
      const pendingSteer = pendingTimeline.find(message => message.clientMsgId === requestId)!;
      expect(steeringOf(pendingSteer)?.outcome).toBe(nativeMode ? "accepted" : "pending");
      if (failure === "disconnect") gateway!.transport.reconnectAfterDeliveryFailure();
      const steer = await receipt;
      expect(steeringOf(steer)).toMatchObject(nativeMode ? { outcome: "accepted", ...adoption } : { outcome: "unknown", reason: "uncertain", ...adoption });
      expect(steeringOf(steer)?.sourceMessageId).toBeUndefined();

      const live = await visible(chat.id);
      const original = findReply(live, first.id)!;
      expect(foldRunSteers(live).anchors.get(steer.id)).toBe(original.id);
      expect(foldRunSteers(pendingTimeline).anchors.get(steer.id)).toBe(original.id);
      expect(steerMarksOf(original)).toEqual([{ requestId, userId: "owner", targetId: status.targetId, beforeText: 1 }]);

      if (failure === "disconnect") {
        await until(async () => (await fetch(`${hub.url}/api/conversations/${chat.id}/steer?botId=alpha`, { headers })).ok);
      }
      finishTurn.resolve();
      const { message: next } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "timeout_turn_2", text: "Start the next turn", attachments: [], mentions: ["alpha"] });
      await until(async () => findReply(await visible(chat.id), next.id)?.status === "complete");
      const timeline = await visible(chat.id);
      const nextReply = findReply(timeline, next.id)!;
      expect(timeline.filter(message => message.authorType === "bot" && message.replyTo === first.id).map(message => message.id)).toEqual([original.id]);
      expect(steerMarksOf(nextReply)).toEqual([]);
      expect(foldRunSteers(timeline).anchors.get(steer.id)).toBe(original.id);
      expect(foldRunSteers(timeline.filter(message => message.id !== original.id)).anchors.has(steer.id)).toBe(false);

      finishSteer.resolve();
      const rechecked = await ownerSteer(headers, chat.id, status.targetId, requestId, "Include the appendix", extra);
      expect(rechecked.id).toBe(steer.id);
      expect(steeringOf(rechecked)?.outcome).toBe("accepted");
      expect(steeringOf(rechecked)?.sourceMessageId).toBe(nativeMode ? undefined : first.id);
      expect(attempts).toBe(1);
    } finally {
      finishTurn.resolve();
      finishSteer.resolve();
    }
  }, 25_000);

  it("never truncates continuation text sharing a word or same-line prefix with the sealed segment", async () => {
    const runtime = createCoreServiceRuntime();
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "Checkpoint", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          // Continuation-only final text (no post-steer deltas) whose first word starts with "Checkpoint".
          return { text: "Checkpointing stays enabled." };
        },
      },
    });

    const bot = await startBotTurn("检查");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("Checkpoint")));

    await bot.steer("说明状态");
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).length === 4);

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    expect(msgs).toHaveLength(4);
    expect(blocksText(msgs[1]!.blocks)).toContain("Checkpoint");
    expect(blocksText(msgs[3]!.blocks)).toContain("Checkpointing stays enabled.");
    expect(blocksText(msgs[3]!.blocks)).not.toMatch(/^\s*ing stays enabled/);
  });

  it("retries failed pre-split card seals so the old card never stays streaming after the turn ends", async () => {
    const runtime = createCoreServiceRuntime();
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "旧卡已发布内容", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          await input.onEngineEvent?.({ type: "assistant_text", text: "新卡续答完成", delta: true });
          return { text: "新卡续答完成" };
        },
      },
    });

    const bot = await startBotTurn("开始");
    const chat = { id: bot.conversationId };
    let oldBotId = "";
    await until(async () => {
      const found = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => m.authorType === "bot" && blocksText(m.blocks).includes("旧卡已发布内容"));
      if (found) { oldBotId = found.id; return true; }
      return false;
    });

    // Inject two consecutive 503 seal failures (full + compact) for oldBotId during split, then recover.
    const originalUpdateCard = gateway.updateCard.bind(gateway);
    let injectedFailures = 0;
    gateway.updateCard = async (messageId, card, options) => {
      if (messageId === oldBotId && injectedFailures < 2) {
        injectedFailures++;
        throw new Error("fixture_503_seal_failure");
      }
      return await originalUpdateCard(messageId, card, options);
    };

    await bot.steer("触发封存重试");
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).length === 4);
    expect(injectedFailures).toBe(2);

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    expect(msgs).toHaveLength(4);
    expect(msgs[1]!.id).toBe(oldBotId);
    expect(msgs[1]!.status).toBe("complete");
    expect(runPhaseOf(msgs[1]!)).toBe("done");
    expect(blocksText(msgs[1]!.blocks)).toContain("旧卡已发布内容");
    expect(hasStopButton(msgs[1]!)).toBe(false);
    expect(msgs[3]!.status).toBe("complete");
    expect(runPhaseOf(msgs[3]!)).toBe("done");
    expect(blocksText(msgs[3]!.blocks)).toContain("新卡续答完成");
  });

  it("preserves intermediate output across consecutive adoptions while the first continuation card publish is paused (#381)", async () => {
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    const outcomes: Array<(o: { status: "applied"; via: "fold" }) => void> = [];
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          outcomes.push(steerInput.onOutcome as (o: { status: "applied"; via: "fold" }) => void);
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "BEFORE-FIRST", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "AFTER-SECOND", finalTextScope: "segment" };
        },
      },
    });

    const bot = await startBotTurn("开始多段");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("BEFORE-FIRST")));

    // Pause ONLY the creation of the first continuation card (second bot send) until after Steer 2 adopts.
    const originalSend = gateway.send.bind(gateway);
    let releaseSecondCard!: () => void;
    let secondCardPaused = false;
    let sendCount = 0;
    gateway.send = async (chatId, content, options) => {
      sendCount++;
      if (sendCount === 1) {
        secondCardPaused = true;
        await new Promise<void>((resolve) => { releaseSecondCard = resolve; });
      }
      return await originalSend(chatId, content, options);
    };

    await bot.steer("STEER-ONE");
    await until(() => outcomes.length === 1);
    outcomes[0]!({ status: "applied", via: "fold" });
    await until(() => secondCardPaused);

    // Middle text streams while card 2 publish is still in-flight, followed by Steer 2 adoption.
    await emitEvent?.({ type: "assistant_text", text: "BETWEEN-STEERS", delta: true });
    await bot.steer("STEER-TWO");
    await until(() => outcomes.length === 2);
    outcomes[1]!({ status: "applied", via: "fold" });
    await emitEvent?.({ type: "assistant_text", text: "AFTER-SECOND", delta: true });

    releaseSecondCard();
    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const texts = msgs.map((m) => blocksText(m.blocks));
    expect(texts).toHaveLength(6);
    expect(texts[0]).toContain("开始多段");
    expect(texts[1]).toContain("BEFORE-FIRST");
    expect(texts[2]).toContain("STEER-ONE");
    expect(texts[3]).toContain("BETWEEN-STEERS");
    expect(texts[3]).not.toContain("BEFORE-FIRST");
    expect(texts[3]).not.toContain("AFTER-SECOND");
    expect(texts[4]).toContain("STEER-TWO");
    expect(texts[5]).toContain("AFTER-SECOND");
    const listed = (await hub.store.listMessages("owner", chat.id)).messages.reverse().map((m) => blocksText(m.blocks));
    expect(listed.map((t) => t.trim())).toEqual(texts.map((t) => t.trim()));
  });

  it("preserves segment-scoped repeated headings on continuation card with 0 post-steer deltas (#381)", async () => {
    const runtimeA = createCoreServiceRuntime();
    let finishA!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime: runtimeA,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          steerInput.onOutcome?.({ status: "applied", via: "fold" }, { live: true });
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "Status", delta: true });
          await new Promise<void>((resolve) => { finishA = resolve; input.abortSignal?.addEventListener("abort", resolve, { once: true }); });
          return { text: "Status\nEverything is ready.", finalTextScope: "segment" };
        },
      },
    });
    const bot = await startBotTurn("状态");
    const chatA = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chatA.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("Status")));
    await bot.steer("补充详情");
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chatA.id)).messages).length === 4);
    finishA();
    await until(() => !runtimeA.activeRuns.has(`lark:${chatA.id}`));
    const msgsA = visibleMessages((await hub.store.snapshot("owner", chatA.id)).messages);
    expect(blocksText(msgsA[3]!.blocks)).toContain("Status");
    expect(blocksText(msgsA[3]!.blocks)).toContain("Everything is ready.");
  });

  it("strips cumulative turn results once without duplicating pre-steer narration when final text extends streamed continuation (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
    const runtimeB = createCoreServiceRuntime();
    let emitB: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishB!: () => void;
    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime: runtimeB,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          emitB = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "PRE-STEER-NARRATION", delta: true });
          await new Promise<void>((resolve) => { finishB = resolve; input.abortSignal?.addEventListener("abort", resolve, { once: true }); });
          return { text: "PRE-STEER-NARRATION\n\nCONTINUATION online.", finalTextScope: "turn" };
        },
      },
    });
    const bot = await startBotTurn("继续");
    const chatB = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chatB.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("PRE-STEER-NARRATION")));
    await bot.steer("改写");
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chatB.id)).messages).length === 4);
    await emitB?.({ type: "assistant_text", text: "CONTINUATION", delta: true });
    finishB();
    await until(() => !runtimeB.activeRuns.has(`lark:${chatB.id}`));
    const msgsB = visibleMessages((await hub.store.snapshot("owner", chatB.id)).messages);
    expect(blocksText(msgsB[1]!.blocks)).toContain("PRE-STEER-NARRATION");
    expect(blocksText(msgsB[3]!.blocks)).toContain("CONTINUATION online.");
    expect(blocksText(msgsB[3]!.blocks)).not.toContain("PRE-STEER-NARRATION");
  });

  it("strips cumulative turn prefix at most once when continuation repeats a heading (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
    const runtime = createCoreServiceRuntime();
    let finishTurn!: () => void;
    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "Status", delta: true });
          await new Promise<void>((resolve) => { finishTurn = resolve; input.abortSignal?.addEventListener("abort", resolve, { once: true }); });
          return { text: "Status\nStatus\nDone", finalTextScope: "turn" };
        },
      },
    });
    const bot = await startBotTurn("检查");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("Status")));
    await bot.steer("继续汇报");
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).length === 4);
    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));
    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    expect(blocksText(msgs[1]!.blocks)).toContain("Status");
    expect(blocksText(msgs[3]!.blocks)).toContain("Status");
    expect(blocksText(msgs[3]!.blocks)).toContain("Done");
  });

  it("atomically seals the superseded old card on Hub even when every client seal patch fails past turn end (#381)", async () => {
    const betaSecret = randomBytes(32).toString("base64url");
    await hub.profile.update({ name: "LocalHost", revision: 0 });
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('beta','Beta','codex',?)", [hashSecret(betaSecret)]);
    const guard = async () => undefined;
    await hub.botMessages.grant({ sourceHost: "LocalHost", sourceBot: "beta", targetBot: "alpha" }, guard);
    const runtime = createCoreServiceRuntime();
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "持久旧卡正文", delta: true });
          await new Promise<void>((resolve) => { finishTurn = resolve; input.abortSignal?.addEventListener("abort", resolve, { once: true }); });
          await input.onEngineEvent?.({ type: "assistant_text", text: "新卡完成正文", delta: true });
          return { text: "新卡完成正文" };
        },
      },
    });

    const resolved = await hub.botMessages.local({
      operation: "resolve",
      host: "LocalHost",
      bot: "alpha",
      requestId: "outage_resolve_1",
      data: {},
    }, "beta", guard, true) as { conversationId: string };
    const sent = await hub.botMessages.local({
      operation: "send",
      host: "LocalHost",
      bot: "alpha",
      conversation: resolved.conversationId,
      requestId: "outage_send_1",
      data: { text: "跨回合封卡检查", attachments: [] },
    }, "beta", guard, true) as { conversationId: string; messageId: string };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("持久旧卡正文")));
    const oldBotId = visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).find((m) => m.authorType === "bot")!.id;

    // Fail EVERY client-side updateCard for oldBotId until AFTER the turn has completely ended.
    const originalUpdateCard = gateway.updateCard.bind(gateway);
    let blockOldCard = true;
    gateway.updateCard = async (messageId, card, options) => {
      if (blockOldCard && messageId === oldBotId) {
        throw new Error("fixture_persistent_503");
      }
      return await originalUpdateCard(messageId, card, options);
    };

    const steered = await hub.botMessages.local({
      operation: "send",
      host: "LocalHost",
      bot: "alpha",
      conversation: sent.conversationId,
      requestId: "outage_steer_1",
      data: { text: "切换新卡", attachments: [], delivery: "steer" },
    }, "beta", guard, true) as { delivery?: { actual: string } };
    expect(steered.delivery?.actual).toBe("steered");
    await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).filter((m) => m.authorType === "bot").length === 2);

    finishTurn();
    await until(async () => !runtime.activeRuns.has(`lark:${sent.conversationId}`) && (await hub.store.pendingForBot("alpha")).length === 0);

    // Even BEFORE blockOldCard is lifted, Hub atomically sealed oldBotId when the continuation card / ACK committed,
    // and messages wait sees status === "completed" (0 stuck active cards).
    const msgsDuringOutage = visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages);
    expect(msgsDuringOutage[1]!.id).toBe(oldBotId);
    expect(msgsDuringOutage[1]!.status).toBe("complete");
    expect(runPhaseOf(msgsDuringOutage[1]!)).toBe("done");
    expect(blocksText(msgsDuringOutage[1]!.blocks)).toContain("持久旧卡正文");
    expect(hasStopButton(msgsDuringOutage[1]!)).toBe(false);

    const waited = await hub.botMessages.local({
      operation: "wait",
      host: "LocalHost",
      bot: "alpha",
      conversation: sent.conversationId,
      requestId: "outage_wait_1",
      data: { messageId: sent.messageId },
    }, "beta", guard, true) as { status: string; text: string };
    expect(waited.status).toBe("completed");
    expect(waited.text).toContain("持久旧卡正文");
    expect(waited.text).toContain("新卡完成正文");

    // Lifting the outage after turn end allows late Gateway retry to settle cleanly without reopening oldBotId.
    blockOldCard = false;
    await new Promise((r) => setTimeout(r, 350));
    const msgsAfterRecovery = visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages);
    expect(msgsAfterRecovery[1]!.status).toBe("complete");
    expect(runPhaseOf(msgsAfterRecovery[1]!)).toBe("done");
    expect(hasStopButton(msgsAfterRecovery[1]!)).toBe(false);
  });

  it("awaits in-flight frozen segments before deduplicating a cumulative turn final answer (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    const outcomes: Array<(o: { status: "applied"; via: "fold" }) => void> = [];
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          outcomes.push(steerInput.onOutcome as (o: { status: "applied"; via: "fold" }) => void);
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "BEFORE-FIRST", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "BEFORE-FIRST\n\nBETWEEN-STEERS\n\nAFTER-SECOND", finalTextScope: "turn" };
        },
      },
    });

    const bot = await startBotTurn("累计快速收尾");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("BEFORE-FIRST")));

    const originalSend = gateway.send.bind(gateway);
    let releaseMidPublish!: () => void;
    let midPaused = false;
    let sendCount = 0;
    gateway.send = async (chatId, content, options) => {
      sendCount++;
      if (sendCount === 1) {
        midPaused = true;
        await new Promise<void>((resolve) => { releaseMidPublish = resolve; });
      }
      return await originalSend(chatId, content, options);
    };

    await bot.steer("FIRST-STEER");
    await until(() => outcomes.length === 1);
    outcomes[0]!({ status: "applied", via: "fold" });
    await until(() => midPaused);

    await emitEvent?.({ type: "assistant_text", text: "BETWEEN-STEERS", delta: true });
    await bot.steer("SECOND-STEER");
    await until(() => outcomes.length === 2);
    outcomes[1]!({ status: "applied", via: "fold" });

    // End the turn FIRST (entering final-text resolution) BEFORE releasing the paused middle card publish.
    finishTurn();
    await new Promise((r) => setTimeout(r, 80));
    releaseMidPublish();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const texts = msgs.map((m) => blocksText(m.blocks));
    expect(texts).toHaveLength(6);
    expect(texts[1]).toContain("BEFORE-FIRST");
    expect(texts[2]).toContain("FIRST-STEER");
    expect(texts[3]).toContain("BETWEEN-STEERS");
    expect(texts[4]).toContain("SECOND-STEER");
    expect(texts[5]).toContain("AFTER-SECOND");
    expect(texts[5]).not.toContain("BEFORE-FIRST");
    expect(texts[5]).not.toContain("BETWEEN-STEERS");
  });

  it("never lets a late 503-retried older segment auto-seal a newer still-streaming segment (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    const outcomes: Array<(o: { status: "applied"; via: "fold" }) => void> = [];
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          outcomes.push(steerInput.onOutcome as (o: { status: "applied"; via: "fold" }) => void);
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "SEG-ZERO", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "SEG-TWO-LIVE\nSEG-TWO-DONE", finalTextScope: "segment" };
        },
      },
    });

    const bot = await startBotTurn("迟到补卡不封新卡");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("SEG-ZERO")));

    // Fail creation of Segment 1 (index 1) with 503 until Segment 2 (index 2) is live and streaming.
    const originalSend = gateway.send.bind(gateway);
    let failSeg1 = true;
    gateway.send = async (chatId, content, options) => {
      const seg = (content as { card?: { appRunSegment?: { index?: number } } }).card?.appRunSegment?.index;
      if (failSeg1 && seg === 1) {
        throw new Error("fixture_seg1_503");
      }
      return await originalSend(chatId, content, options);
    };

    await bot.steer("STEER-A");
    await until(() => outcomes.length === 1);
    outcomes[0]!({ status: "applied", via: "fold" });
    await emitEvent?.({ type: "assistant_text", text: "SEG-ONE-DELAYED", delta: true });

    await bot.steer("STEER-B");
    await until(() => outcomes.length === 2);
    outcomes[1]!({ status: "applied", via: "fold" });
    await emitEvent?.({ type: "assistant_text", text: "SEG-TWO-LIVE", delta: true });

    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("SEG-TWO-LIVE")));

    // Lift 503 while the turn is STILL running so Segment 1 retries and lands on Hub.
    failSeg1 = false;
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("SEG-ONE-DELAYED")));

    const liveMsgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const liveTexts = liveMsgs.map((m) => blocksText(m.blocks));
    expect(liveTexts).toHaveLength(6);
    expect(liveTexts[2]).toContain("STEER-A");
    expect(liveTexts[3]).toContain("SEG-ONE-DELAYED");
    expect(liveMsgs[3]!.status).toBe("complete");
    expect(runPhaseOf(liveMsgs[3]!)).toBe("done");
    expect(liveTexts[4]).toContain("STEER-B");
    expect(liveTexts[5]).toContain("SEG-TWO-LIVE");
    // Critical invariant: Segment 2 MUST remain actively streaming with its Stop button!
    expect(liveMsgs[5]!.status).toBe("streaming");
    expect(isRunActive(runPhaseOf(liveMsgs[5]!) as never)).toBe(true);
    expect(hasStopButton(liveMsgs[5]!)).toBe(true);

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));
    const finalMsgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    expect(finalMsgs).toHaveLength(6);
    expect(finalMsgs[5]!.status).toBe("complete");
    expect(runPhaseOf(finalMsgs[5]!)).toBe("done");
    expect(blocksText(finalMsgs[5]!.blocks)).toContain("SEG-TWO-DONE");
  });

  it("preserves repeated headings after a blocking AskUserQuestion split when finalTextScope is segment (#381)", async () => {
    const chat = await hub.store.createConversation("owner", ["alpha"], "Blocking ask heading", "direct");
    const runtime = createCoreServiceRuntime();
    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        handleAuthorizedMessage: async (input) => {
          await input.onEngineEvent?.({ type: "assistant_text", text: "Status", delta: true });
          const decision = await input.onApprovalRequest?.({
            engine: "omp",
            toolName: "AskUserQuestion",
            toolInput: {
              questions: [{ header: "Confirm", question: "Proceed?", multiSelect: false, options: [{ label: "Ready" }, { label: "Wait" }] }],
            },
            cwd: stateDir,
            sessionId: "omp-ask-e2e",
            abortSignal: input.abortSignal,
          });
          expect(decision?.behavior).toBe("allow");
          // 0 post-ask deltas: only final message_end text repeating "Status" heading.
          return { text: "Status\nEverything is ready.", finalTextScope: "segment" };
        },
      },
    });

    await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_ask_head", text: "确认继续", attachments: [], mentions: ["alpha"] });
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => buttons(m).some((b) => b.name === "askq_submit")));
    const askMsg = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => buttons(m).some((b) => b.name === "askq_submit"))!;
    const submitBtn = buttons(askMsg).find((b) => b.name === "askq_submit")!;
    await tap(askMsg, submitBtn, "ask_head_submit_1", { q0: "0" });

    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));
    const msgs = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    expect(msgs).toHaveLength(4);
    expect(blocksText(msgs[1]!.blocks)).toContain("Status");
    expect(blocksText(msgs[3]!.blocks)).toContain("Status");
    expect(blocksText(msgs[3]!.blocks)).toContain("Everything is ready.");
  });

  it("keeps an owner steer adopted before a late-submitted async answer in the live reply card and places the answer continuation after it, preserving original replyTo (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Late async ask after steer", "direct");
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;
    let steerReceived = 0;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => {
          steerReceived++;
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "前段内容", delta: true });
          await input.onEngineEvent?.({
            type: "user_input_request",
            toolName: "request_user_input_async",
            requestId: "async_late_1",
            toolInput: { questions: [{ title: "输出格式？", options: ["表格", "清单"] }] },
          });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "前段内容\n\n引导后中段\n\n答后续答", finalTextScope: "turn" };
        },
      },
    });

    const { message: userMsg } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_late_async", text: "原始问题", attachments: [], mentions: ["alpha"] });
    await until(async () => (await visible(chat.id)).some((m) => buttons(m).some((b) => b.name === "askq_submit")));
    const askCard = (await visible(chat.id)).find((m) => buttons(m).some((b) => b.name === "askq_submit"))!;
    const replyId = (await visible(chat.id)).find((m) => m.authorType === "bot" && m.id !== askCard.id)!.id;

    // 1. An owner steer is adopted BEFORE the async question card is answered: it stays in the live reply card.
    const status = await steerStatus(headers, chat.id);
    const steerMsg = await ownerSteer(headers, chat.id, status.targetId, "late_async_steer_1", "先补一节概览");
    expect(steeringOf(steerMsg)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    await until(() => steerReceived === 1);
    await emitEvent?.({ type: "assistant_text", text: "\n\n引导后中段", delta: true });
    await until(async () => blocksText((await visible(chat.id)).find((m) => m.id === replyId)!.blocks).includes("引导后中段"));
    const live = await visible(chat.id);
    expect(live.map((m) => m.id)).toEqual([userMsg.id, replyId, askCard.id, steerMsg.id]);
    expect(live[1]!.status).toBe("streaming");

    // 2. Now submit the async question card via Hub: the answer continuation still splits below it.
    const submitBtn = buttons(askCard).find((b) => b.name === "askq_submit")!;
    await submitViaHub(askCard, submitBtn, "late_async_ans_1", { q0: "0" });
    await until(() => steerReceived === 2);
    await emitEvent?.({ type: "assistant_text", text: "答后续答", delta: true });
    await until(async () => (await visible(chat.id)).some((m) => m.authorType === "bot" && m.id !== replyId && blocksText(m.blocks).includes("答后续答")));

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const snap = await visible(chat.id);
    const listed = (await hub.store.listMessages("owner", chat.id)).messages.reverse();
    const appSorted = [...snap].sort(compareMessages);
    expect(snap).toHaveLength(5);
    expect(listed.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    expect(appSorted.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    for (let i = 1; i < snap.length; i++) {
      expect(snap[i]!.createdAt).toBeGreaterThan(snap[i - 1]!.createdAt);
    }
    const texts = snap.map((m) => blocksText(m.blocks));
    expect(texts[0]).toContain("原始问题");
    expect(snap[1]!.id).toBe(replyId);
    expect(snap[1]!.status).toBe("complete");
    expect(texts[1]).toContain("前段内容");
    expect(texts[1]).toContain("引导后中段");
    expect(texts[1]).not.toContain("答后续答");
    expect(snap[2]!.id).toBe(askCard.id);
    expect(snap[3]!.id).toBe(steerMsg.id);
    expect(texts[3]).toContain("先补一节概览");
    expect(steeringOf(snap[3])).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    expect(texts[4]).toContain("答后续答");
    expect(texts[4]).not.toContain("前段内容");
    expect(texts[4]).not.toContain("引导后中段");
    expect(snap[1]!.replyTo).toBe(snap[0]!.id);
    expect(snap[4]!.replyTo).toBe(snap[0]!.id);
    expect(steerMarksOf(snap[1])).toEqual([{ requestId: "late_async_steer_1", beforeText: 1, userId: "owner", targetId: expect.any(String) }]);
    expect(steerMarksOf(snap[4])).toEqual([]);
  });

  it("keeps strict createdAt ordering between a steer, its delayed continuation, and an immediate queued user message under a fixed clock across Hub and App compareMessages (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let reportOutcome: ((o: { status: "applied"; via: "fold" }) => void) | undefined;
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          reportOutcome = steerInput.onOutcome as typeof reportOutcome;
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          if (input.text.includes("普通排队消息")) {
            return { text: "排队回复" };
          }
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "首段正文", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "引导续答正文", finalTextScope: "segment" };
        },
      },
    });

    const bot = await startBotTurn("原始问题");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("首段正文")));

    const originalSend = gateway.send.bind(gateway);
    let releaseContinuation!: () => void;
    let continuationPaused = false;
    let sendCount = 0;
    gateway.send = async (chatId, content, options) => {
      sendCount++;
      if (sendCount === 1) {
        continuationPaused = true;
        await new Promise<void>((resolve) => { releaseContinuation = resolve; });
      }
      return await originalSend(chatId, content, options);
    };

    const fixedNow = Date.now() + 5_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      await bot.steer("同毫秒引导");
      await until(() => Boolean(reportOutcome));

      // Immediately insert an ordinary queued user message under the exact same frozen clock ms.
      await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_fixed_q", text: "普通排队消息", attachments: [], mentions: ["alpha"] });

      // Now adopt the steer, emit continuation text, release continuation card publish, and finish turn 1.
      reportOutcome!({ status: "applied", via: "fold" });
      await until(() => continuationPaused);
      await emitEvent?.({ type: "assistant_text", text: "引导续答正文", delta: true });
      releaseContinuation();
      finishTurn();
    } finally {
      nowSpy.mockRestore();
    }

    await until(async () => !runtime.activeRuns.has(`lark:${chat.id}`) && (await hub.store.pendingForBot("alpha")).length === 0 && visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => blocksText(m.blocks).includes("排队回复")));

    const snap = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const listed = (await hub.store.listMessages("owner", chat.id)).messages.reverse();
    const appSorted = [...snap].sort(compareMessages);
    expect(listed.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    expect(appSorted.map((m) => m.id)).toEqual(snap.map((m) => m.id));

    const steerMsg = snap.find((m) => blocksText(m.blocks).includes("同毫秒引导"))!;
    const contMsg = snap.find((m) => blocksText(m.blocks).includes("引导续答正文"))!;
    const queuedMsg = snap.find((m) => blocksText(m.blocks).includes("普通排队消息"))!;
    expect(compareMessages(steerMsg, contMsg)).toBeLessThan(0);
    expect(compareMessages(contMsg, queuedMsg)).toBeLessThan(0);
    expect(queuedMsg.createdAt).toBeGreaterThan(contMsg.createdAt);
    expect(appSorted.indexOf(steerMsg)).toBeLessThan(appSorted.indexOf(contMsg));
    expect(appSorted.indexOf(contMsg)).toBeLessThan(appSorted.indexOf(queuedMsg));
  });

  it("keeps a delayed async question continuation before a subsequent adopted steer via action_deliveries anchor (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
    await ownerHeaders();
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    const outcomes: Array<(o: { status: "applied"; via: "fold" }) => void> = [];
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          outcomes.push(steerInput.onOutcome as (o: { status: "applied"; via: "fold" }) => void);
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "前段输出", delta: true });
          await input.onEngineEvent?.({
            type: "user_input_request",
            toolName: "request_user_input_async",
            requestId: "async_before_steer_1",
            toolInput: { questions: [{ title: "继续方式？", options: ["详细展开", "简要总结"] }] },
          });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "引导后输出", finalTextScope: "segment" };
        },
      },
    });

    const bot = await startBotTurn("原始提问");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => buttons(m).some((b) => b.name === "askq_submit")));
    const askCard = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => buttons(m).some((b) => b.name === "askq_submit"))!;

    // Pause ONLY segment 1 (the post-answer continuation card) until AFTER a subsequent steer and its segment 2 publish.
    const originalSend = gateway.send.bind(gateway);
    let releaseAnswerCont!: () => void;
    let answerContPaused = false;
    gateway.send = async (chatId, content, options) => {
      const seg = (content as { card?: { appRunSegment?: { index?: number } } }).card?.appRunSegment?.index;
      if (seg === 1 && !answerContPaused) {
        answerContPaused = true;
        await new Promise<void>((resolve) => { releaseAnswerCont = resolve; });
      }
      return await originalSend(chatId, content, options);
    };

    // 1. Submit the async question card via Hub and adopt the answer first.
    const submitBtn = buttons(askCard).find((b) => b.name === "askq_submit")!;
    await submitViaHub(askCard, submitBtn, "ans_before_steer_action_1", { q0: "0" });
    await until(() => outcomes.length === 1);
    outcomes[0]!({ status: "applied", via: "fold" });
    await until(() => answerContPaused);
    await emitEvent?.({ type: "assistant_text", text: "答后但引导前输出", delta: true });

    // 2. Send and adopt a subsequent steer while segment 1's card publish is still paused.
    // Steer 2 is already committed on Hub before segment 1 publishes. (A Bot steers only once the
    // question card is answered and closed.)
    await untilAskCardClosed(chat.id, askCard.id);
    await bot.steer("后来的引导");
    await until(() => outcomes.length === 2);
    outcomes[1]!({ status: "applied", via: "fold" });
    await emitEvent?.({ type: "assistant_text", text: "引导后输出", delta: true });
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => blocksText(m.blocks).includes("后来的引导")));

    // 3. Release the paused post-answer continuation card and finish the turn.
    releaseAnswerCont();
    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const snap = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const listed = (await hub.store.listMessages("owner", chat.id)).messages.reverse();
    const appSorted = [...snap].sort(compareMessages);
    expect(snap).toHaveLength(6);
    expect(listed.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    expect(appSorted.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    for (let i = 1; i < snap.length; i++) {
      expect(snap[i]!.createdAt).toBeGreaterThan(snap[i - 1]!.createdAt);
    }
    const texts = snap.map((m) => blocksText(m.blocks));
    expect(texts[0]).toContain("原始提问");
    expect(texts[1]).toContain("前段输出");
    expect(snap[2]!.id).toBe(askCard.id);
    expect(texts[3]).toContain("答后但引导前输出");
    expect(texts[4]).toContain("后来的引导");
    expect(texts[5]).toContain("引导后输出");
    expect(snap[3]!.replyTo).toBe(snap[0]!.id);
    expect(snap[5]!.replyTo).toBe(snap[0]!.id);
  });

  it("orders interleaved owner steer, delayed async question answer, and subsequent Bot steer strictly under a fixed clock (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
    const headers = await ownerHeaders();
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    const outcomes: Array<(o: { status: "applied"; via: "fold" }) => void> = [];
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          outcomes.push(steerInput.onOutcome as (o: { status: "applied"; via: "fold" }) => void);
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "阶段零", delta: true });
          await input.onEngineEvent?.({
            type: "user_input_request",
            toolName: "request_user_input_async",
            requestId: "async_combo_1",
            toolInput: { questions: [{ title: "选择方向？", options: ["方案甲", "方案乙"] }] },
          });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "阶段三再引导后", finalTextScope: "segment" };
        },
      },
    });

    // Steer 2 comes from a Bot (a Bot steer still splits); Steer 1 arrives while the question card is
    // open, which only the owner may do, and an owner's steer stays in the live reply card.
    const bot = await startBotTurn("总任务");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => buttons(m).some((b) => b.name === "askq_submit")));
    const askCard = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => buttons(m).some((b) => b.name === "askq_submit"))!;
    const replyId = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => m.authorType === "bot" && m.id !== askCard.id)!.id;

    // Fail segment 1 (the post-answer continuation) with 503 so segment 2 (after Steer 2)
    // ACTUALLY publishes to Hub FIRST, then lift 503 so segment 1 retries out of order.
    const originalSend = gateway.send.bind(gateway);
    let failSeg1 = true;
    gateway.send = async (chatId, content, options) => {
      const seg = (content as { card?: { appRunSegment?: { index?: number } } }).card?.appRunSegment?.index;
      if (failSeg1 && seg === 1) {
        throw new Error("fixture_seg1_503");
      }
      return await originalSend(chatId, content, options);
    };

    let steer1Id = "";
    const fixedNow = Date.now() + 5_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      // 1. The owner's Steer 1 arrives and adopts before the async question is answered: no split.
      const status = await steerStatus(headers, chat.id);
      const s1 = await ownerSteer(headers, chat.id, status.targetId, "combo_s1", "先导引导一");
      steer1Id = s1.id;
      expect(steeringOf(s1)).toMatchObject({ outcome: "accepted", sourceMessageId: bot.messageId });
      await until(() => outcomes.length === 1);
      outcomes[0]!({ status: "applied", via: "fold" });
      await emitEvent?.({ type: "assistant_text", text: "阶段一引导后", delta: true });
      await until(async () => blocksText(visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => m.id === replyId)!.blocks).includes("阶段一引导后"));

      // 2. Answer the async question via Hub; its continuation card publish transiently fails with 503.
      const submitBtn = buttons(askCard).find((b) => b.name === "askq_submit")!;
      await submitViaHub(askCard, submitBtn, "combo_ans_1", { q0: "0" });
      await until(() => outcomes.length === 2);
      outcomes[1]!({ status: "applied", via: "fold" });
      await emitEvent?.({ type: "assistant_text", text: "阶段二答后", delta: true });

      // 3. A Bot's Steer 2 arrives under the SAME frozen millisecond, adopts, and publishes segment 2 to Hub first.
      await untilAskCardClosed(chat.id, askCard.id);
      await bot.steer("后续引导二");
      await until(() => outcomes.length === 3);
      outcomes[2]!({ status: "applied", via: "fold" });
      await emitEvent?.({ type: "assistant_text", text: "阶段三再引导后", delta: true });
      await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("阶段三再引导后")));

      // 4. Lift 503 while still under the frozen clock so segment 1 retries and slots cleanly before Steer 2.
      failSeg1 = false;
      await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("阶段二答后")));
      finishTurn();
    } finally {
      nowSpy.mockRestore();
    }

    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const snap = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const listed = (await hub.store.listMessages("owner", chat.id)).messages.reverse();
    const appSorted = [...snap].sort(compareMessages);
    expect(snap).toHaveLength(7);
    expect(listed.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    expect(appSorted.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    for (let i = 1; i < snap.length; i++) {
      expect(snap[i]!.createdAt).toBeGreaterThanOrEqual(snap[i - 1]!.createdAt);
      expect(compareMessages(snap[i - 1]!, snap[i]!)).toBeLessThan(0);
    }
    const texts = snap.map((m) => blocksText(m.blocks));
    expect(texts[0]).toContain("总任务");
    expect(snap[1]!.id).toBe(replyId);
    expect(texts[1]).toContain("阶段零");
    expect(texts[1]).toContain("阶段一引导后");
    expect(snap[2]!.id).toBe(askCard.id);
    expect(snap[3]!.id).toBe(steer1Id);
    expect(texts[3]).toContain("先导引导一");
    expect(texts[4]).toContain("阶段二答后");
    expect(texts[5]).toContain("后续引导二");
    expect(texts[6]).toContain("阶段三再引导后");
    expect(snap[1]!.replyTo).toBe(snap[0]!.id);
    expect(snap[4]!.replyTo).toBe(snap[0]!.id);
    expect(snap[6]!.replyTo).toBe(snap[0]!.id);
    expect(segmentIndexOf(snap[4]!)).toBe(1);
    expect(segmentIndexOf(snap[6]!)).toBe(2);
    // Only the owner's steer is marked inside a card; the Bot's steer split the card instead.
    expect(steerMarksOf(snap[1])).toEqual([{ requestId: "combo_s1", beforeText: 1, userId: "owner", targetId: expect.any(String) }]);
    expect(steerMarksOf(snap[4])).toEqual([]);
    expect(steerMarksOf(snap[6])).toEqual([]);
  });

  it("keeps a delayed Codex async-question continuation before a subsequent steer without duplicating cumulative text (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
    await ownerHeaders();
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;
    const steeredTexts: string[] = [];

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async (steerInput) => {
          steeredTexts.push(steerInput.text);
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "前段输出", delta: true });
          await input.onEngineEvent?.({
            type: "user_input_request",
            toolName: "request_user_input_async",
            requestId: "codex_async_before_steer_1",
            toolInput: { questions: [{ title: "输出形式？", options: ["表格", "清单"] }] },
          });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "前段输出\n\n答后但引导前输出\n\n引导后输出", finalTextScope: "turn" };
        },
      },
    });

    const bot = await startBotTurn("原始任务");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => buttons(m).some((b) => b.name === "askq_submit")));
    const askCard = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => buttons(m).some((b) => b.name === "askq_submit"))!;

    // Segment 1 (the post-answer continuation) is delayed by 503s rather than a paused publish: Codex
    // awaits that card before the answer is confirmed, and a Bot may steer only after the question
    // card closes, so a never-returning publish would turn the later Bot steer into a queued message.
    const originalSend = gateway.send.bind(gateway);
    let failSeg1 = true;
    let seg1Failures = 0;
    gateway.send = async (chatId, content, options) => {
      const seg = (content as { card?: { appRunSegment?: { index?: number } } }).card?.appRunSegment?.index;
      if (failSeg1 && seg === 1) {
        seg1Failures++;
        throw new Error("fixture_answer_seg1_503");
      }
      return await originalSend(chatId, content, options);
    };

    // 1. Submit async question card via Hub; Codex accepts immediately while segment 1 card creation keeps failing.
    const submitBtn = buttons(askCard).find((b) => b.name === "askq_submit")!;
    await submitViaHub(askCard, submitBtn, "codex_ans_action_1", { q0: "0" });
    await until(() => steeredTexts.length === 1 && seg1Failures > 0);
    await untilAskCardClosed(chat.id, askCard.id);
    await emitEvent?.({ type: "assistant_text", text: "答后但引导前输出", delta: true });

    // 2. Send a subsequent steer while segment 1 is still unpublished; Codex adopts it and emits final text.
    await bot.steer("后来的引导");
    expect(steeredTexts).toHaveLength(2);
    await emitEvent?.({ type: "assistant_text", text: "引导后输出", delta: true });
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("引导后输出")));
    expect(visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => blocksText(m.blocks).includes("答后但引导前输出"))).toBe(false);

    // 3. Let segment 1 publish late and complete the turn.
    failSeg1 = false;
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("答后但引导前输出")));
    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const snap = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const listed = (await hub.store.listMessages("owner", chat.id)).messages.reverse();
    const appSorted = [...snap].sort(compareMessages);
    expect(snap).toHaveLength(6);
    expect(listed.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    expect(appSorted.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    for (let i = 1; i < snap.length; i++) {
      expect(snap[i]!.createdAt).toBeGreaterThanOrEqual(snap[i - 1]!.createdAt);
      expect(compareMessages(snap[i - 1]!, snap[i]!)).toBeLessThan(0);
    }
    const texts = snap.map((m) => blocksText(m.blocks));
    expect(texts[0]).toContain("原始任务");
    expect(texts[1]).toContain("前段输出");
    expect(snap[2]!.id).toBe(askCard.id);
    expect(texts[3]).toContain("答后但引导前输出");
    expect(texts[3]).not.toContain("引导后输出");
    expect(texts[4]).toContain("后来的引导");
    expect(texts[5]).toContain("引导后输出");
    expect(texts[5]).not.toContain("前段输出");
    expect(texts[5]).not.toContain("答后但引导前输出");
    expect(snap[3]!.replyTo).toBe(snap[0]!.id);
    expect(snap[5]!.replyTo).toBe(snap[0]!.id);
  });

  it("keeps an owner steer adopted before an earlier-submitted answer in the live reply card and splits the answer continuation below the question card (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));
    const headers = await ownerHeaders();
    const chat = await hub.store.createConversation("owner", ["alpha"], "Answer submitted first, steer adopted first", "direct");
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;
    let releaseAnswerAdoption!: () => void;
    let answerPending = false;
    let steerAdopted = false;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async (steerInput) => {
          if (steerInput.text.includes("request_user_input_async")) {
            // Answer arrives first from phone, but engine keeps its adoption pending until after desktop steer.
            answerPending = true;
            await new Promise<void>((resolve) => { releaseAnswerAdoption = resolve; });
            return true;
          }
          steerAdopted = true;
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "前段输出", delta: true });
          await input.onEngineEvent?.({
            type: "user_input_request",
            toolName: "request_user_input_async",
            requestId: "codex_submit_first_adopt_second_1",
            toolInput: { questions: [{ title: "输出形式？", options: ["表格", "清单"] }] },
          });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "前段输出\n\n引导后中段\n\n答后续答", finalTextScope: "turn" };
        },
      },
    });

    const { message: userMsg } = await hub.store.sendMessage("owner", { conversationId: chat.id, clientMsgId: "u_sub1_adopt2", text: "原始任务", attachments: [], mentions: ["alpha"] });
    await until(async () => (await visible(chat.id)).some((m) => buttons(m).some((b) => b.name === "askq_submit")));
    const askCard = (await visible(chat.id)).find((m) => buttons(m).some((b) => b.name === "askq_submit"))!;
    const replyId = (await visible(chat.id)).find((m) => m.authorType === "bot" && m.id !== askCard.id)!.id;
    const reply = async () => (await visible(chat.id)).find((m) => m.id === replyId)!;

    // 1. Submit the async question card via Hub first (recording earlier action_deliveries.created_at), while engine holds adoption pending.
    const submitBtn = buttons(askCard).find((b) => b.name === "askq_submit")!;
    await submitViaHub(askCard, submitBtn, "sub1_adopt2_action_1", { q0: "0" });
    await until(() => answerPending);

    // 2. A desktop owner steer is adopted FIRST: its output streams into the live reply card, which is not split.
    const status = await steerStatus(headers, chat.id);
    const steerMsg = await ownerSteer(headers, chat.id, status.targetId, "sub1_adopt2_steer_1", "先被采纳的引导");
    expect(steerAdopted).toBe(true);
    expect(steeringOf(steerMsg)).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    await emitEvent?.({ type: "assistant_text", text: "\n\n引导后中段", delta: true });
    await until(async () => blocksText((await reply()).blocks).includes("引导后中段"));
    expect((await reply()).status).toBe("streaming");
    expect((await allMessages(chat.id)).filter((m) => m.authorType === "bot").map((m) => m.id)).toEqual([replyId, askCard.id]);

    // 3. Now release the earlier-submitted answer adoption: the reply card is sealed and the answer
    // continuation (segment 1) splits below the question card and keeps streaming.
    releaseAnswerAdoption();
    await until(async () => (await reply()).status === "complete");
    await emitEvent?.({ type: "assistant_text", text: "答后续答", delta: true });
    await until(async () => (await visible(chat.id)).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("答后续答")));
    const liveSnap = await visible(chat.id);
    expect(liveSnap).toHaveLength(5);
    const liveSeg1 = liveSnap.find((m) => m.authorType === "bot" && blocksText(m.blocks).includes("答后续答"))!;
    expect(liveSeg1.status).toBe("streaming");
    expect(hasStopButton(liveSeg1)).toBe(true);

    finishTurn();
    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const snap = await visible(chat.id);
    const listed = (await hub.store.listMessages("owner", chat.id)).messages.reverse();
    const appSorted = [...snap].sort(compareMessages);
    expect(snap).toHaveLength(5);
    expect(listed.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    expect(appSorted.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    for (let i = 1; i < snap.length; i++) {
      expect(snap[i]!.createdAt).toBeGreaterThanOrEqual(snap[i - 1]!.createdAt);
      expect(compareMessages(snap[i - 1]!, snap[i]!)).toBeLessThan(0);
    }
    expect(snap.slice(0, 3).map((m) => m.id)).toEqual([userMsg.id, replyId, askCard.id]);
    const seg1 = snap.find((m) => m.authorType === "bot" && m.id !== replyId && m.id !== askCard.id)!;
    // The steer record's place relative to the answer continuation is not pinned here: an owner
    // steer adds no continuation anchor, so the continuation is placed by its answer receipt alone.
    expect(snap.slice(3).map((m) => m.id).sort()).toEqual([seg1.id, steerMsg.id].sort());
    expect(snap[1]!.status).toBe("complete");
    expect(blocksText(snap[1]!.blocks)).toContain("前段输出");
    expect(blocksText(snap[1]!.blocks)).toContain("引导后中段");
    expect(blocksText(snap[1]!.blocks)).not.toContain("答后续答");
    expect(blocksText(seg1.blocks)).toContain("答后续答");
    expect(blocksText(seg1.blocks)).not.toContain("前段输出");
    expect(blocksText(seg1.blocks)).not.toContain("引导后中段");
    expect(seg1.status).toBe("complete");
    expect(snap[1]!.replyTo).toBe(userMsg.id);
    expect(seg1.replyTo).toBe(userMsg.id);
    expect(steeringOf(snap.find((m) => m.id === steerMsg.id))).toMatchObject({ outcome: "accepted", sourceMessageId: userMsg.id });
    // Segment metadata follows adoption order 0 -> 1: the owner steer created no segment of its own,
    // it is marked inside the reply card that was live when it was taken.
    expect([segmentIndexOf(snap[1]!), segmentIndexOf(seg1)]).toEqual([0, 1]);
    expect(steerMarksOf(snap[1])).toEqual([{ requestId: "sub1_adopt2_steer_1", beforeText: 1, userId: "owner", targetId: expect.any(String) }]);
    expect(steerMarksOf(seg1)).toEqual([]);
    expect((await allMessages(chat.id)).filter((m) => m.authorType === "bot").map((m) => m.id).sort()).toEqual([replyId, askCard.id, seg1.id].sort());
  });

  it("keeps a delayed post-answer continuation before a subsequent steer arriving 1 ms after an already-published predecessor segment (#381)", async () => {
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "omp", locale: "zh" }));
    await ownerHeaders();
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    const outcomes: Array<{ text: string; resolve: (o: { status: "applied"; via: "fold" }) => void }> = [];
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "omp",
      runtime,
      bridge: {
        supportsSteering: () => true,
        supportsSteerOutcome: () => true,
        steerActiveTurn: async (steerInput) => {
          outcomes.push({ text: steerInput.text, resolve: steerInput.onOutcome as (o: { status: "applied"; via: "fold" }) => void });
          return true;
        },
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "前段输出", delta: true });
          await input.onEngineEvent?.({
            type: "user_input_request",
            toolName: "request_user_input_async",
            requestId: "tight_1ms_async_1",
            toolInput: { questions: [{ title: "呈现形式？", options: ["表格", "清单"] }] },
          });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "引导二后正文", finalTextScope: "segment" };
        },
      },
    });

    const bot = await startBotTurn("原始任务");
    const chat = { id: bot.conversationId };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => buttons(m).some((b) => b.name === "askq_submit")));
    const askCard = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => buttons(m).some((b) => b.name === "askq_submit"))!;

    // Pause ONLY segment 2 (the post-answer continuation) until AFTER Steer 2 is persisted on Hub.
    const originalSend = gateway.send.bind(gateway);
    let releaseSeg2!: () => void;
    let seg2Paused = false;
    gateway.send = async (chatId, content, options) => {
      const seg = (content as { card?: { appRunSegment?: { index?: number } } }).card?.appRunSegment?.index;
      if (seg === 2 && !seg2Paused) {
        seg2Paused = true;
        await new Promise<void>((resolve) => { releaseSeg2 = resolve; });
      }
      return await originalSend(chatId, content, options);
    };

    let clockNow = Date.now() + 5_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clockNow);
    try {
      // 1. Phone submits async question card first via Hub, while engine holds answer adoption pending.
      const submitBtn = buttons(askCard).find((b) => b.name === "askq_submit")!;
      await submitViaHub(askCard, submitBtn, "tight_1ms_action_1", { q0: "0" });
      await until(() => outcomes.length === 1);

      // 2. A Bot sends Steer 1 once the answered card closed; engine adopts Steer 1 FIRST and publishes middle segment (index 1) to Hub.
      await untilAskCardClosed(chat.id, askCard.id);
      await bot.steer("第一条引导");
      await until(() => outcomes.length === 2);
      outcomes.find((o) => o.text.includes("第一条引导"))!.resolve({ status: "applied", via: "fold" });
      await emitEvent?.({ type: "assistant_text", text: "引导一后中段", delta: true });
      await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("引导一后中段")));
      const seg1Msg = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).find((m) => m.authorType === "bot" && blocksText(m.blocks).includes("引导一后中段"))!;

      // 3. Engine now adopts the earlier-submitted answer (segment 2 paused), generating post-answer text.
      outcomes.find((o) => o.text.includes("request_user_input_async"))!.resolve({ status: "applied", via: "fold" });
      await until(() => seg2Paused);
      await emitEvent?.({ type: "assistant_text", text: "答后但引导二前正文", delta: true });

      // 4. Advance wall clock by literally 1 ms past the landed predecessor segment, then send and adopt Steer 2.
      clockNow = seg1Msg.createdAt + 1;
      await bot.steer("第二条引导");
      await until(() => outcomes.length === 3);
      outcomes.find((o) => o.text.includes("第二条引导"))!.resolve({ status: "applied", via: "fold" });
      await emitEvent?.({ type: "assistant_text", text: "引导二后正文", delta: true });
      await until(async () => visibleMessages((await hub.store.snapshot("owner", chat.id)).messages).some((m) => blocksText(m.blocks).includes("第二条引导")));

      // 5. Release segment 2 card creation and finish the turn.
      releaseSeg2();
      finishTurn();
    } finally {
      nowSpy.mockRestore();
    }

    await until(() => !runtime.activeRuns.has(`lark:${chat.id}`));

    const snap = visibleMessages((await hub.store.snapshot("owner", chat.id)).messages);
    const listed = (await hub.store.listMessages("owner", chat.id)).messages.reverse();
    const appSorted = [...snap].sort(compareMessages);
    expect(snap).toHaveLength(8);
    expect(listed.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    expect(appSorted.map((m) => m.id)).toEqual(snap.map((m) => m.id));
    for (let i = 1; i < snap.length; i++) {
      expect(snap[i]!.createdAt).toBeGreaterThanOrEqual(snap[i - 1]!.createdAt);
      expect(compareMessages(snap[i - 1]!, snap[i]!)).toBeLessThan(0);
    }
    // Proves exact ordering even when the landed predecessor segment and Steer 2
    // are literally 1 ms apart (zero free integer milliseconds between them),
    // including cursor pagination across the shared-millisecond boundary.
    expect(snap[6]!.createdAt - snap[4]!.createdAt).toBe(1);
    const pagedBeforeSeg2 = (await hub.store.listMessages("owner", chat.id, snap[5]!.id)).messages.reverse();
    expect(pagedBeforeSeg2.map((m) => m.id)).toEqual(snap.slice(0, 5).map((m) => m.id));
    const texts = snap.map((m) => blocksText(m.blocks));
    expect(texts[0]).toContain("原始任务");
    expect(texts[1]).toContain("前段输出");
    expect(snap[2]!.id).toBe(askCard.id);
    expect(texts[3]).toContain("第一条引导");
    expect(texts[4]).toContain("引导一后中段");
    expect(texts[5]).toContain("答后但引导二前正文");
    expect(texts[6]).toContain("第二条引导");
    expect(texts[7]).toContain("引导二后正文");
    expect(snap[4]!.replyTo).toBe(snap[0]!.id);
    expect(snap[5]!.replyTo).toBe(snap[0]!.id);
    expect(snap[7]!.replyTo).toBe(snap[0]!.id);
    const segMeta = [snap[1]!, snap[4]!, snap[5]!, snap[7]!].map((m) => {
      const card = m.blocks.find((b) => b.type === "card")!;
      return card.type === "card" ? card.extra?.nativeRunSegment : undefined;
    });
    expect(segMeta).toEqual([{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }]);
  });

  it("seals an old same-segment streaming card and completes bot messages wait when finalize falls back to a replacement complete card after 503 update and recall (#381)", async () => {
    const betaSecret = randomBytes(32).toString("base64url");
    await hub.profile.update({ name: "LocalHost", revision: 0 });
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('beta','Beta','codex',?)", [hashSecret(betaSecret)]);
    const guard = async () => undefined;
    await hub.botMessages.grant({ sourceHost: "LocalHost", sourceBot: "beta", targetBot: "alpha" }, guard);
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "首段正文", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "首段正文\n\n同段改发完成正文", finalTextScope: "turn" };
        },
      },
    });

    const resolved = await hub.botMessages.local({
      operation: "resolve",
      host: "LocalHost",
      bot: "alpha",
      requestId: "same_seg_resolve_1",
      data: {},
    }, "beta", guard, true) as { conversationId: string };
    const sent = await hub.botMessages.local({
      operation: "send",
      host: "LocalHost",
      bot: "alpha",
      conversation: resolved.conversationId,
      requestId: "same_seg_send_1",
      data: { text: "初始任务", attachments: [] },
    }, "beta", guard, true) as { conversationId: string; messageId: string };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("首段正文")));

    // Freeze clock so the segment 1 streaming card lands exactly 1 ms after the adopted steer.
    const fixedNow = Date.now() + 5_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const steered = await hub.botMessages.local({
        operation: "send",
        host: "LocalHost",
        bot: "alpha",
        conversation: sent.conversationId,
        requestId: "same_seg_steer_1",
        data: { text: "同段改发测试引导", attachments: [], delivery: "steer" },
      }, "beta", guard, true) as { delivery?: { actual: string } };
      expect(steered.delivery?.actual).toBe("steered");
      await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).filter((m) => m.authorType === "bot").length === 2);
      await emitEvent?.({ type: "assistant_text", text: "同段流式草稿", delta: true });
      await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("同段流式草稿")));

      const beforeFinish = visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages);
      const steerMsg = beforeFinish.find((m) => blocksText(m.blocks).includes("同段改发测试引导"))!;
      const oldSeg1 = beforeFinish.find((m) => m.authorType === "bot" && blocksText(m.blocks).includes("同段流式草稿"))!;
      expect(oldSeg1.createdAt - steerMsg.createdAt).toBe(1);

      // Fail ONLY oldSeg1's terminal updates and recall with 503 so finalize sends a fresh complete card for segment 1.
      const originalUpdateCard = gateway.updateCard.bind(gateway);
      const originalRecall = gateway.recallMessage!.bind(gateway);
      let failedUpdates = 0;
      let failedRecalls = 0;
      gateway.updateCard = async (messageId, card, options) => {
        if (messageId === oldSeg1.id) {
          failedUpdates++;
          throw new Error("fixture_same_seg_update_503");
        }
        return await originalUpdateCard(messageId, card, options);
      };
      gateway.recallMessage = async (messageId) => {
        if (messageId === oldSeg1.id) {
          failedRecalls++;
          throw new Error("fixture_same_seg_recall_503");
        }
        return await originalRecall(messageId);
      };

      finishTurn();
      await until(async () => !runtime.activeRuns.has(`lark:${sent.conversationId}`) && (await hub.store.pendingForBot("alpha")).length === 0);
      expect(failedUpdates).toBeGreaterThanOrEqual(2);
      expect(failedRecalls).toBe(1);

      const snap = visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages);
      const listed = (await hub.store.listMessages("owner", sent.conversationId)).messages.reverse();
      const appSorted = [...snap].sort(compareMessages);
      expect(listed.map((m) => m.id)).toEqual(snap.map((m) => m.id));
      expect(appSorted.map((m) => m.id)).toEqual(snap.map((m) => m.id));

      const settledOld = snap.find((m) => m.id === oldSeg1.id)!;
      const replacement = snap.find((m) => m.authorType === "bot" && m.id !== oldSeg1.id && blocksText(m.blocks).includes("同段改发完成正文"))!;
      expect(settledOld.status).toBe("complete");
      expect(runPhaseOf(settledOld)).toBe("done");
      expect(hasStopButton(settledOld)).toBe(false);
      expect(replacement.status).toBe("complete");
      expect(runPhaseOf(replacement)).toBe("done");
      expect(hasStopButton(replacement)).toBe(false);
      // Replacement card must never be sorted earlier than the old streaming card of the same segment.
      expect(compareMessages(settledOld, replacement)).toBeLessThan(0);
      expect(snap.indexOf(settledOld)).toBeLessThan(snap.indexOf(replacement));

      const waited = await hub.botMessages.local({
        operation: "wait",
        host: "LocalHost",
        bot: "alpha",
        conversation: sent.conversationId,
        requestId: "same_seg_wait_1",
        data: { messageId: sent.messageId },
      }, "beta", guard, true) as { status: string; activeReplies?: number; text: string };
      expect(waited.status).toBe("completed");
      expect(waited.text).toContain("同段改发完成正文");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("tombstones the superseded same-segment streaming card without duplicating text when finalize falls back after 503 updates and recall succeeds (#381)", async () => {
    const betaSecret = randomBytes(32).toString("base64url");
    await hub.profile.update({ name: "LocalHost", revision: 0 });
    await hub.store.db.run("INSERT INTO bots(id,name,engine,secret_hash) VALUES('beta','Beta','codex',?)", [hashSecret(betaSecret)]);
    const guard = async () => undefined;
    await hub.botMessages.grant({ sourceHost: "LocalHost", sourceBot: "beta", targetBot: "alpha" }, guard);
    const runtime = createCoreServiceRuntime();
    let emitEvent: ((e: EngineStreamEvent) => Promise<void>) | undefined;
    let finishTurn!: () => void;

    gateway = await attachGateway({
      stateDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      runtime,
      bridge: {
        supportsSteering: () => true,
        steerActiveTurn: async () => true,
        handleAuthorizedMessage: async (input) => {
          emitEvent = input.onEngineEvent;
          await input.onEngineEvent?.({ type: "assistant_text", text: "首段正文", delta: true });
          await new Promise<void>((resolve) => {
            finishTurn = resolve;
            input.abortSignal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "首段正文\n\n同段唯一终稿", finalTextScope: "turn" };
        },
      },
    });

    const resolved = await hub.botMessages.local({
      operation: "resolve",
      host: "LocalHost",
      bot: "alpha",
      requestId: "recall_ok_resolve_1",
      data: {},
    }, "beta", guard, true) as { conversationId: string };
    const sent = await hub.botMessages.local({
      operation: "send",
      host: "LocalHost",
      bot: "alpha",
      conversation: resolved.conversationId,
      requestId: "recall_ok_send_1",
      data: { text: "初始任务", attachments: [] },
    }, "beta", guard, true) as { conversationId: string; messageId: string };
    await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("首段正文")));

    const fixedNow = Date.now() + 5_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const steered = await hub.botMessages.local({
        operation: "send",
        host: "LocalHost",
        bot: "alpha",
        conversation: sent.conversationId,
        requestId: "recall_ok_steer_1",
        data: { text: "同段正常撤回引导", attachments: [], delivery: "steer" },
      }, "beta", guard, true) as { delivery?: { actual: string } };
      expect(steered.delivery?.actual).toBe("steered");
      await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).filter((m) => m.authorType === "bot").length === 2);
      await emitEvent?.({ type: "assistant_text", text: "同段唯一终稿", delta: true });
      await until(async () => visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages).some((m) => m.authorType === "bot" && blocksText(m.blocks).includes("同段唯一终稿")));

      const beforeFinish = visibleMessages((await hub.store.snapshot("owner", sent.conversationId)).messages);
      const steerMsg = beforeFinish.find((m) => blocksText(m.blocks).includes("同段正常撤回引导"))!;
      const oldSeg1 = beforeFinish.find((m) => m.authorType === "bot" && blocksText(m.blocks).includes("同段唯一终稿"))!;
      expect(oldSeg1.createdAt - steerMsg.createdAt).toBe(1);

      // Fail ONLY oldSeg1's terminal updates with 503; leave replacement send and recall completely healthy.
      const originalUpdateCard = gateway.updateCard.bind(gateway);
      let failedUpdates = 0;
      gateway.updateCard = async (messageId, card, options) => {
        if (messageId === oldSeg1.id) {
          failedUpdates++;
          throw new Error("fixture_update_only_503");
        }
        return await originalUpdateCard(messageId, card, options);
      };

      finishTurn();
      await until(async () => !runtime.activeRuns.has(`lark:${sent.conversationId}`) && (await hub.store.pendingForBot("alpha")).length === 0);
      expect(failedUpdates).toBeGreaterThanOrEqual(2);

      const allSnap = (await hub.store.snapshot("owner", sent.conversationId)).messages;
      const oldStored = allSnap.find((m) => m.id === oldSeg1.id)!;
      expect(oldStored.status).toBe("deleted");

      const visible = visibleMessages(allSnap);
      const listed = (await hub.store.listMessages("owner", sent.conversationId)).messages.reverse();
      const appSorted = [...visible].sort(compareMessages);
      expect(visible).toHaveLength(4);
      expect(listed.map((m) => m.id)).toEqual(visible.map((m) => m.id));
      expect(appSorted.map((m) => m.id)).toEqual(visible.map((m) => m.id));
      expect(visible.filter((m) => blocksText(m.blocks).includes("同段唯一终稿"))).toHaveLength(1);

      const waited = await hub.botMessages.local({
        operation: "wait",
        host: "LocalHost",
        bot: "alpha",
        conversation: sent.conversationId,
        requestId: "recall_ok_wait_1",
        data: { messageId: sent.messageId },
      }, "beta", guard, true) as { status: string; text: string };
      expect(waited.status).toBe("completed");
      expect(waited.text.split("同段唯一终稿").length - 1).toBe(1);

      // Also verify GatewayChannel.recallMessage retries against Hub's current version
      // when Hub advanced the version outside Gateway's cache (e.g. post-restart).
      const staleCard = await gateway.send(sent.conversationId, { text: "待撤回旧版本消息" });
      await hub.store.publishBotMessage("alpha", {
        id: staleCard.messageId,
        conversationId: sent.conversationId,
        blocks: [{ type: "text", text: "远端已升版" }],
        status: "complete",
        version: 2,
      });
      await gateway.recallMessage(staleCard.messageId);
      const recalledStored = (await hub.store.snapshot("owner", sent.conversationId)).messages.find((m) => m.id === staleCard.messageId)!;
      expect(recalledStored.status).toBe("deleted");
      expect(recalledStored.version).toBe(3);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
