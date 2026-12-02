import { describe, expect, it } from "vitest";
import type { Bot } from "../client/src/connection.js";
import {
  isLiveConversation,
  resolveConversationSettingsBots,
  resolveSidebarBotSettingsTargets,
} from "../client/src/conversation-bot-settings.js";

const makeBot = (id: string, name: string, engine = "codex"): Bot => ({
  id,
  name,
  engine,
  model: "",
  effort: "",
  online: 1,
});

describe("conversation Bot settings target resolution", () => {
  const alpha = makeBot("alpha", "Alpha", "codex");
  const beta = makeBot("beta", "Beta", "claude");
  const botsById = new Map<string, Bot>([
    [alpha.id, alpha],
    [beta.id, beta],
  ]);
  const labels = new Map<string, string>([
    ["alpha", "Alpha · primary"],
    ["beta", "Beta"],
  ]);

  it("checks live status for conversations and parent-archived topics", () => {
    const conversations = new Map([
      ["direct", { archived: false }],
      ["archived-direct", { archived: true }],
      ["group", { archived: false }],
      ["archived-group", { archived: true }],
      ["live-topic", { archived: false, parentId: "group" }],
      ["orphaned-topic", { archived: false, parentId: "archived-group" }],
    ]);
    expect(isLiveConversation(conversations.get("direct"), conversations)).toBe(true);
    expect(isLiveConversation(conversations.get("archived-direct"), conversations)).toBe(false);
    expect(isLiveConversation(conversations.get("live-topic"), conversations)).toBe(true);
    expect(isLiveConversation(conversations.get("orphaned-topic"), conversations)).toBe(false);
    expect(isLiveConversation(undefined, conversations)).toBe(false);
  });

  it("resolves direct and multi-Bot group members in conversation order without duplicates or non-local IDs", () => {
    expect(
      resolveConversationSettingsBots({ botIds: ["beta"] }, botsById, labels).map((b) => [b.id, b.name]),
    ).toEqual([["beta", "Beta"]]);

    expect(
      resolveConversationSettingsBots(
        { botIds: ["beta", "remote-or-deleted", "alpha", "beta"] },
        botsById,
        labels,
      ).map((b) => [b.id, b.name]),
    ).toEqual([
      ["beta", "Beta"],
      ["alpha", "Alpha · primary"],
    ]);

    expect(resolveConversationSettingsBots({ botIds: ["deleted-only"] }, botsById, labels)).toEqual([]);
    expect(resolveConversationSettingsBots({ botIds: [] }, botsById, labels)).toEqual([]);
    expect(resolveConversationSettingsBots(undefined, botsById, labels)).toEqual([]);
  });

  it("resolves both Bot-row and conversation-row sidebar requests and drops archived targets", () => {
    const conversations = new Map([
      ["chat-b", { archived: false, botIds: ["beta"] }],
      ["group-ab", { archived: false, botIds: ["alpha", "beta"] }],
      ["archived-chat", { archived: true, botIds: ["alpha"] }],
      ["archived-group", { archived: true, botIds: ["alpha", "beta"] }],
      ["topic-archived-parent", { archived: false, parentId: "archived-group", botIds: ["alpha", "beta"] }],
    ]);

    expect(
      resolveSidebarBotSettingsTargets({ kind: "bot", id: "alpha" }, conversations, botsById, labels).map((b) => [b.id, b.name]),
    ).toEqual([["alpha", "Alpha · primary"]]);
    expect(
      resolveSidebarBotSettingsTargets({ kind: "bot", id: "missing" }, conversations, botsById, labels),
    ).toEqual([]);
    expect(
      resolveSidebarBotSettingsTargets({ kind: "conversation", id: "chat-b" }, conversations, botsById, labels).map((b) => b.id),
    ).toEqual(["beta"]);
    expect(
      resolveSidebarBotSettingsTargets({ kind: "conversation", id: "group-ab" }, conversations, botsById, labels).map((b) => b.id),
    ).toEqual(["alpha", "beta"]);
    expect(
      resolveSidebarBotSettingsTargets({ kind: "conversation", id: "archived-chat" }, conversations, botsById, labels),
    ).toEqual([]);
    expect(
      resolveSidebarBotSettingsTargets({ kind: "conversation", id: "topic-archived-parent" }, conversations, botsById, labels),
    ).toEqual([]);
    expect(
      resolveSidebarBotSettingsTargets(undefined, conversations, botsById, labels),
    ).toEqual([]);
  });
});
