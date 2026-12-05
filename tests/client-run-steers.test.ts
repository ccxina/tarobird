import { describe, expect, it } from "vitest";
import type { Block, Message } from "../src/client-protocol/index.js";
import { foldRunSteers, placeRunSteers } from "../client/src/run-steers.js";
import { runProse } from "../client/src/run-presentation.js";
import { applyCoreEngineEvent, cleanCardText, markStreamTextBoundary, resolveCoreFinalAnswerText, initialCoreRunState, renderCoreRunCard, renderCoreRunCardCompact, streamTextCount, type CoreRunState } from "../src/core/card-renderer.js";
import { withChannelProfile } from "../src/core/channel-profile.js";
import { translateCard } from "../src/gateway/card-translator.js";
import type { RunSummary } from "../src/client-protocol/run.js";
import { createRunRecord, summarizeRun } from "../src/core/run-record.js";

const prompt = (id: string, createdAt: number): Message => ({ id, conversationId: "chat", authorType: "user", authorId: "owner", version: 1, createdAt, status: "complete", blocks: [{ type: "text", text: "开始任务" }] });
const reply = (id: string, replyTo: string, createdAt: number, botId = "alpha"): Message => ({ id, conversationId: "chat", authorType: "bot", authorId: botId, replyTo, version: 1, createdAt, status: "streaming", blocks: [{ type: "card", elements: [{ type: "markdown", text: "处理中" }], extra: {
  nativeRun: { version: 1, id: `run_${id}`, revision: 1, phase: "working", startedAt: createdAt, updatedAt: createdAt, count: 1, completed: 0, failed: 0, truncated: false },
} }] });
const steer = (id: string, createdAt: number, steering: Partial<Extract<Block, { type: "steering" }>> = {}): Message => ({ id, conversationId: "chat", authorType: "user", authorId: "owner", version: 2, createdAt, status: "complete", blocks: [
  { type: "text", text: `补充 ${id}` },
  { type: "steering", botId: "alpha", targetId: "target", outcome: "accepted", sourceMessageId: "p1", ...steering },
] });

describe("owner steers inside the reply card of their turn", () => {
  it("moves a taken steer into its turn's reply card, oldest first, without changing records", () => {
    const messages = [prompt("p1", 1), reply("r1", "p1", 2), steer("s1", 3), steer("s2", 4)], copy = structuredClone(messages);
    const fold = foldRunSteers(messages);
    expect(fold.messages.map(m => m.id)).toEqual(["p1", "r1"]);
    expect(fold.byCard.get("r1")?.map(m => m.id)).toEqual(["s1", "s2"]);
    expect(fold.anchors.get("s2")).toBe("r1");
    expect(messages).toEqual(copy);
  });
  it("keeps a steer on its own row without a recorded turn, a definite receipt, or a loaded reply card", () => {
    const messages = [prompt("p1", 1), reply("r1", "p1", 2),
      steer("old", 3, { sourceMessageId: undefined }),
      steer("pending", 4, { outcome: "pending" }),
      steer("unknown", 5, { outcome: "unknown" }),
      steer("other_turn", 6, { sourceMessageId: "p9" }),
      steer("other_bot", 7, { botId: "beta" }),
      steer("self", 8, { sourceMessageId: "self" })];
    expect(foldRunSteers(messages).messages.map(m => m.id)).toEqual(messages.map(m => m.id));
  });
  it("keeps a later withdrawn or dropped input in sending order inside the card", () => {
    const messages = [prompt("p1", 1), reply("r1", "p1", 2),
      steer("received", 3, { mode: "message", nativeInput: { state: "received" } }),
      steer("cancelled", 4, { mode: "message", nativeInput: { state: "cancelled" } }),
      steer("dropped", 5, { mode: "message", nativeInput: { state: "dropped" } }),
      steer("not_applied", 6, { application: { status: "dropped", reason: "turn_failed" } }),
      steer("queued", 7, { mode: "message", nativeInput: { state: "queued" } })];
    const fold = foldRunSteers(messages);
    expect(fold.messages.map(m => m.id)).toEqual(["p1", "r1"]);
    expect(fold.byCard.get("r1")?.map(m => m.id)).toEqual(["received", "cancelled", "dropped", "not_applied", "queued"]);
  });
  it("keeps steers selectable as individual messages and visible with unreadable run metadata", () => {
    const card = reply("r1", "p1", 2), input = steer("s1", 3);
    expect(foldRunSteers([card, input], false).messages).toEqual([card, input]);
    const laterCard = reply("later", "p1", 5);
    expect(foldRunSteers([input, laterCard]).messages).toEqual([input, laterCard]);
    const block = card.blocks[0] as Extract<Block, { type: "card" }>;
    block.extra = { nativeRun: { version: 2 } };
    expect(foldRunSteers([card, input]).messages).toEqual([card, input]);
  });
  it("never folds a Bot's steer, a forwarded copy or a deleted record", () => {
    const fromBot = { ...steer("bot", 3), botSource: { hostId: "h", hostName: "H", botId: "beta", botName: "Beta", hops: 1 } } as Message;
    const forwarded = { ...steer("fwd", 4), forwardedFrom: { messageId: "x", conversationId: "c", conversationTitle: "t", authorName: "a", createdAt: 1 } } as Message;
    const deleted = { ...steer("gone", 5), status: "deleted" } as Message;
    const messages = [prompt("p1", 1), reply("r1", "p1", 2), fromBot, forwarded, deleted];
    expect(foldRunSteers(messages).anchors.size).toBe(0);
  });
  it("puts a steer in the reply card that was current when it was sent", () => {
    // An answered question card continues the turn in a second reply card.
    const messages = [prompt("p1", 1), reply("r1", "p1", 2), steer("before", 3), reply("r2", "p1", 5), steer("after", 6)];
    const fold = foldRunSteers(messages);
    expect(fold.byCard.get("r1")?.map(m => m.id)).toEqual(["before"]);
    expect(fold.byCard.get("r2")?.map(m => m.id)).toEqual(["after"]);
  });
  it("prefers the reply card the host recorded as taking the steer", () => {
    // An answer was submitted first (its continuation card exists), but the
    // engine took the later steer while the first card was still live.
    const first = reply("r1", "p1", 2);
    (first.blocks[0] as Extract<Block, { type: "card" }>).extra!.runSteerMarks = [{ requestId: "req_late", beforeText: 1 }] as never;
    const messages = [prompt("p1", 1), first, reply("r2", "p1", 5), { ...steer("late", 6), clientMsgId: "req_late" }];
    expect(foldRunSteers(messages).byCard.get("r1")?.map(m => m.id)).toEqual(["late"]);
  });
  it("keeps final text intact and removes a delivery directive that spans a steer", () => {
    const start = initialCoreRunState("test");
    const first = applyCoreEngineEvent(start, { type: "assistant_text", text: "Ready\n[send.", delta: true });
    const marked = markStreamTextBoundary(first, "en");
    const next = applyCoreEngineEvent(marked, { type: "assistant_text", text: "batch=private-fixture.png]\nFurther details.", delta: true });
    expect(next.blocks).toHaveLength(1);
    const block = next.blocks[0];
    if (block?.kind !== "text") throw new Error("Expected assistant text");
    expect(resolveCoreFinalAnswerText(next, "")).toBe(block.content);
    const card = withChannelProfile("gateway", () => translateCard(renderCoreRunCard(next, "en")));
    const visible = runProse(card).filter(part => part.id?.startsWith("md_")).map(part => part.text).join("");
    expect(visible).toBe(cleanCardText(block.content, "en", { streaming: true }));
    expect(visible).not.toContain("private-fixture");
  });

  it("places a timed-out but applied input using the exact identity of its host mark", () => {
    const first = reply("one", "p1", 1), second = reply("two", "p2", 2);
    const block = first.blocks[0] as Extract<Block, { type: "card" }>;
    block.extra!.runSteerMarks = [{ requestId: "req", targetId: "target", userId: "owner", beforeText: 1 }];
    const uncertain = { ...steer("s", 3, { sourceMessageId: undefined, outcome: "unknown", application: { status: "applied", via: "fold" } }), clientMsgId: "req" };
    expect(foldRunSteers([first, second, uncertain]).anchors.get("s")).toBe("one");
    for (const [property, value] of [["authorId", "another"], ["clientMsgId", "other"], ["conversationId", "elsewhere"]]) {
      expect(foldRunSteers([first, { ...uncertain, [property]: value }]).anchors.size).toBe(0);
    }
    for (const changes of [{ targetId: "other" }, { botId: "other" }, { sourceMessageId: "p2" }, { outcome: "rejected" as const }, { application: undefined }]) {
      const input = { ...uncertain, blocks: uncertain.blocks.map(b => b.type === "steering" ? { ...b, ...changes } : b) };
      expect(foldRunSteers([first, input]).anchors.size).toBe(0);
    }
    (second.blocks[0] as Extract<Block, { type: "card" }>).extra!.runSteerMarks = block.extra!.runSteerMarks;
    expect(foldRunSteers([first, second, uncertain]).anchors.size).toBe(0);
    block.extra!.runSteerMarks = [{ requestId: "req", beforeText: 1 }];
    expect(foldRunSteers([first, uncertain]).anchors.size).toBe(0);
  });
  it("does not use a background or plain text reply as the turn's card", () => {
    const plain: Message = { ...reply("plain", "p1", 2), blocks: [{ type: "text", text: "普通回复" }] };
    const messages = [prompt("p1", 1), plain, steer("s1", 3)];
    expect(foldRunSteers(messages).messages.map(m => m.id)).toEqual(["p1", "plain", "s1"]);
  });
});

describe("where a steer sits among the reply's text", () => {
  const card = (marks?: unknown): Extract<Block, { type: "card" }> => ({ type: "card", elements: [], ...(marks ? { extra: { runSteerMarks: marks as never } } : {}) });
  const withId = (message: Message, clientMsgId: string): Message => ({ ...message, clientMsgId });
  it("puts each steer of a live reply after the text streamed before it was taken", () => {
    const first = withId(steer("s1", 3), "req_1"), second = withId(steer("s2", 4), "req_2"), newest = withId(steer("s3", 5), "req_3");
    const placed = placeRunSteers([first, second, newest], card([{ requestId: "req_1", beforeText: 1 }, { requestId: "req_2", beforeText: 0 }]), "working", [{ id: "md_0" }, { id: "md_1" }]);
    expect(placed.before.get(1)?.map(m => m.id)).toEqual(["s1"]);
    expect(placed.before.get(0)?.map(m => m.id)).toEqual(["s2"]);
    // Not recorded yet: the newest input, after everything shown.
    expect(placed.tail.map(m => m.id)).toEqual(["s3"]);
    expect(placed.top).toEqual([]);
  });
  it("keeps the positions of different members who used the same request id", () => {
    const first = withId(steer("first", 3), "same");
    const second = { ...withId(steer("second", 4), "same"), authorId: "member" };
    const marks = [
      { userId: "owner", targetId: "target", requestId: "same", beforeText: 1 },
      { userId: "member", targetId: "target", requestId: "same", beforeText: 2 },
    ];
    const placement = placeRunSteers([first, second], card(marks), "working", [{ id: "md_0" }, { id: "md_1" }]);
    expect(placement.before.get(1)?.map(s => s.id)).toEqual(["first"]);
    expect(placement.tail.map(s => s.id)).toEqual(["second"]);
  });
  it("puts a steer taken after the last streamed text below it", () => {
    const placed = placeRunSteers([withId(steer("s1", 3), "req_1")], card([{ requestId: "req_1", beforeText: 2 }]), "working", [{ id: "md_0" }, { id: "md_1" }]);
    expect(placed.tail.map(m => m.id)).toEqual(["s1"]);
  });
  it("puts every steer above a finished reply's final answer", () => {
    const placed = placeRunSteers([withId(steer("s1", 3), "req_1"), steer("s2", 4)], card([{ requestId: "req_1", beforeText: 1 }]), "done", [{ id: "md_3" }]);
    expect(placed.top.map(m => m.id)).toEqual(["s1", "s2"]);
    expect(placed.before.size).toBe(0); expect(placed.tail).toEqual([]);
  });
  it("also puts a steer above an older delivery card that has no answer marker", () => {
    const placed = placeRunSteers([withId(steer("s1", 3), "req_1")], card(), "delivering", [{}]);
    expect(placed.top.map(m => m.id)).toEqual(["s1"]);
  });
  it("ignores malformed marks", () => {
    const placed = placeRunSteers([withId(steer("s1", 3), "req_1")], card([{ requestId: 5, beforeText: "x" }, null]), "working", [{ id: "md_0" }]);
    expect(placed.tail.map(m => m.id)).toEqual(["s1"]);
  });
});

describe("steer placement with rendered Gateway cards", () => {
  const progress: CoreRunState = {
    ...initialCoreRunState("chat"),
    blocks: [
      { kind: "text", content: "Earlier progress.", streaming: false },
      { kind: "tool", tool: { toolName: "Read", status: "done" } },
      { kind: "text", content: "Later progress.", streaming: true },
    ],
  };
  const render = (state: CoreRunState, renderer = renderCoreRunCard) => withChannelProfile("gateway", () => {
    const { appRun: _appRun, ...card } = renderer(state, "en");
    return translateCard(card);
  });
  const place = (block: Extract<Block, { type: "card" }>, beforeText: number, phase: RunSummary["phase"]) => {
    const marked = { ...block, extra: { ...block.extra, runSteerMarks: [{ requestId: "req_1", beforeText }] } };
    const input = { ...steer("s1", 3), clientMsgId: "req_1" };
    return placeRunSteers([input], marked, phase, runProse(block));
  };

  it.each(["interrupted", "runtime_limit", "idle_timeout"] as const)("keeps the original paragraph spacing without steers after %s", status => {
    for (const renderer of [renderCoreRunCard, renderCoreRunCardCompact]) {
      const block = render({ ...progress, status, nativeRun: createRunRecord() }, renderer);
      expect(runProse(block).map(entry => entry.text)).toEqual(["Earlier progress.\n\nLater progress."]);
    }
  });

  it.each(["interrupted", "runtime_limit", "idle_timeout"] as const)("keeps the original progress boundaries after %s", status => {
    const beforeText = withChannelProfile("gateway", () => streamTextCount({ ...progress, blocks: progress.blocks.slice(0, 2) }, "en"));
    for (const renderer of [renderCoreRunCard, renderCoreRunCardCompact]) {
      const nativeRun = createRunRecord();
      const block = render({ ...progress, status, nativeRun, steerMarkLocale: "en" }, renderer);
      expect(runProse(block).map(entry => [entry.id, entry.text])).toEqual([
        ["md_0", "Earlier progress."], ["md_1", "Later progress."],
      ]);
      const phase = summarizeRun(nativeRun, status).phase;
      expect(place(block, beforeText, phase).before.get(1)?.map(message => message.id)).toEqual(["s1"]);
      expect(place(block, 2, phase).tail.map(message => message.id)).toEqual(["s1"]);
      expect(block.elements.some(entry => entry.id === "run_stop_notice")).toBe(true);
    }
  });

  it("keeps the boundary inside one continued narration block when it stops", () => {
    const state = withChannelProfile("gateway", () => {
      const initial = initialCoreRunState("chat");
      const first = applyCoreEngineEvent(initial, { type: "assistant_text", text: "Earlier progress." });
      const marked = markStreamTextBoundary(first, "en");
      return applyCoreEngineEvent(marked, { type: "assistant_text", text: " Later progress.", delta: true });
    });
    expect(state.blocks).toHaveLength(1);
    const block = render({ ...state, status: "interrupted", nativeRun: createRunRecord() });
    expect(runProse(block).map(entry => [entry.id, entry.text])).toEqual([
      ["md_0", "Earlier progress."], ["md_1", " Later progress."],
    ]);
    expect(place(block, 1, "stopped").before.get(1)?.map(message => message.id)).toEqual(["s1"]);
  });

  it("preserves terminal-only text without shifting the streamed text indices", () => {
    const blocks: CoreRunState["blocks"] = [
      { kind: "text", content: "citeturn2search5", streaming: false },
      ...progress.blocks,
    ];
    const block = render({ ...progress, status: "interrupted", blocks, nativeRun: createRunRecord(), steerMarkLocale: "en" });
    expect(runProse(block).map(entry => [entry.id, entry.text])).toEqual([
      [undefined, "(Source link unavailable)"],
      ["md_0", "Earlier progress."],
      ["md_1", "Later progress."],
    ]);
    expect(place(block, 1, "stopped").before.get(2)?.map(message => message.id)).toEqual(["s1"]);
  });

  it("places a steer above an unstreamed final answer as soon as delivery starts", () => {
    const state: CoreRunState = { ...progress, resultText: "A new final answer." };
    for (const status of ["delivering", "done"] as const) {
      for (const renderer of [renderCoreRunCard, renderCoreRunCardCompact]) {
        const block = render({ ...state, status }, renderer);
        expect(runProse(block).map(entry => entry.text)).toEqual([state.resultText]);
        expect(place(block, 2, status).top.map(message => message.id)).toEqual(["s1"]);
      }
    }
  });

  it("keeps a delivered answer above the warnings and below the steer if the run stops or delivery fails", () => {
    const state: CoreRunState = { ...progress, status: "delivering", resultText: "Later progress. The answer is final." };
    const nativeRun = createRunRecord();
    nativeRun.phase = "stopping";
    for (const renderer of [renderCoreRunCard, renderCoreRunCardCompact]) {
      const stopping = render({ ...state, nativeRun }, renderer);
      expect(place(stopping, 2, summarizeRun(nativeRun, state.status).phase).top.map(message => message.id)).toEqual(["s1"]);
      const failed = render({ ...state, status: "delivery_error", errorText: "Could not send attachment." }, renderer);
      expect(place(failed, 2, "error").top.map(message => message.id)).toEqual(["s1"]);
      expect(runProse(failed).map(entry => entry.text)).toEqual([state.resultText, "⚠️ Could not send attachment."]);
    }
  });

  it.each(["partial", "error"] as const)("keeps a steer after earlier progress and before the %s warning", status => {
    for (const renderer of [renderCoreRunCard, renderCoreRunCardCompact]) {
      const block = render({ ...progress, status, errorText: "Connection lost." }, renderer);
      expect(runProse(block)[0]).toMatchObject({ id: "md_1", text: "Later progress." });
      expect(place(block, 2, status).before.get(1)?.map(message => message.id)).toEqual(["s1"]);
    }
  });

  it("keeps marks when recovery retains the live card and appends a notice", () => {
    const block = render(progress);
    block.elements.push({ type: "markdown", text: "Host was restarted." });
    expect(place(block, 1, "interrupted").before.get(1)?.map(message => message.id)).toEqual(["s1"]);
  });
});
