import { describe, expect, it } from "vitest";
import type { Message } from "../src/client-protocol/index.js";
import { extractBotTurnSnapshot, type TrackedBotTurn } from "../client/src/plugin-bot-bridge.js";

const turn: TrackedBotTurn = {
  turnId: "turn_one", conversationId: "chat_one", clientMsgId: "plugin_one", botId: "bot_one", userId: "user_one",
};
const input: Message = {
  id: "input_one", conversationId: turn.conversationId, clientMsgId: turn.clientMsgId,
  authorType: "user", authorId: "user_one", status: "complete", blocks: [], version: 1, createdAt: 2,
};
const reply: Message = {
  id: "reply_one", conversationId: turn.conversationId, replyTo: input.id,
  authorType: "bot", authorId: "bot_one", status: "streaming", version: 1, createdAt: 4,
  blocks: [
    { type: "text", text: "Plugin answer" },
    { type: "run", phase: "tool", elapsedMs: 20, tools: [{ id: "tool_one", name: "plugin tool", status: "running" }], todos: [{ text: "Review plugin input", done: false }] },
  ],
};
const intervening: Message = { ...input, id: "input_two", clientMsgId: "other_input", createdAt: 3 };
const unrelated: Message = {
  ...reply, id: "unrelated", replyTo: undefined, status: "error",
  blocks: [
    { type: "text", text: "Other turn response" },
    { type: "run", phase: "tool", elapsedMs: 20, tools: [{ id: "tool_two", name: "other tool", status: "error", detail: "Other turn details" }], todos: [{ text: "Other task", done: true }] },
  ],
};
const snapshot = (messages: Message[]) => extractBotTurnSnapshot(turn, messages, new Map());

describe("Plugin Bot reply attribution", () => {
  it("rejects unbound, foreign, wrong-Bot and deleted replies even next to the plugin input", () => {
    expect(snapshot([
      input, unrelated, { ...unrelated, id: "other_reply", replyTo: intervening.id },
      { ...reply, id: "wrong_bot", authorId: "other_bot" },
      { ...reply, id: "wrong_chat", conversationId: "other_chat" },
      { ...reply, id: "deleted_reply", status: "deleted" },
    ])).toMatchObject({ status: "queued", text: "", tools: [], todos: [] });
  });

  it("includes exact reply text and progress after an intervening user message", () => {
    expect(snapshot([input, intervening, reply, unrelated])).toMatchObject({
      status: "streaming",
      text: "Plugin answer",
      tools: [{ name: "plugin tool", status: "running" }],
      todos: [{ text: "Review plugin input", done: false }],
    });
    expect(snapshot([input, intervening, unrelated, { ...reply, status: "complete" }])).toMatchObject({
      status: "complete", text: "Plugin answer",
    });
  });

  it("requires a live user input carrying the tracked client message ID", () => {
    expect(snapshot([{ ...input, authorType: "bot" }, reply]).text).toBe("");
    expect(snapshot([{ ...input, status: "deleted" }, reply]).text).toBe("");
    expect(snapshot([reply]).text).toBe("");
  });
});
