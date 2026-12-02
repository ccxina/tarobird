import { describe, expect, it } from "vitest";
import type { Bot } from "../client/src/connection.js";
import {
  findSidebarBotSettingsReturnTarget,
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

  it("resolves return focus across detached migrated rows without matching another Host's duplicate ID", () => {
    type FakeNode = {
      isConnected: boolean;
      dataset: Record<string, string | undefined>;
      hostId?: string;
      botId?: string;
      visible: boolean;
      getClientRects: () => { length: number };
      closest: (selector: string) => FakeNode | null;
    };
    const makeNode = (opts: {
      connected?: boolean;
      visible?: boolean;
      conversationId?: string;
      hostId?: string;
      botId?: string;
    }): FakeNode => {
      const hostWrapper: FakeNode | null = opts.hostId
        ? {
            isConnected: opts.connected ?? true,
            dataset: { hostId: opts.hostId },
            visible: true,
            getClientRects: () => ({ length: 1 }),
            closest: () => null,
          }
        : null;
      const botWrapper: FakeNode | null = opts.botId
        ? {
            isConnected: opts.connected ?? true,
            dataset: { botId: opts.botId },
            visible: true,
            getClientRects: () => ({ length: 1 }),
            closest: () => null,
          }
        : null;
      return {
        isConnected: opts.connected ?? true,
        dataset: { conversationId: opts.conversationId },
        hostId: opts.hostId,
        botId: opts.botId,
        visible: opts.visible ?? true,
        getClientRects: () => ({ length: opts.visible === false ? 0 : 1 }),
        closest(selector: string) {
          if (selector === "[data-host-id]") return hostWrapper;
          if (selector === ".bot-tree") return botWrapper;
          return null;
        },
      };
    };

    const hostARow = makeNode({ conversationId: "same_chat", hostId: "hub_a" });
    const hostBHidden = makeNode({ conversationId: "same_chat", hostId: "hub_b", visible: false });
    const hostBPinned = makeNode({ conversationId: "same_chat", hostId: "hub_b", visible: true });
    const detachedTrigger = makeNode({ connected: false, conversationId: "same_chat", hostId: "hub_b" });
    const botA = makeNode({ botId: "alpha", hostId: "hub_a" });
    const botB = makeNode({ botId: "alpha", hostId: "hub_b" });

    const fakeRoot = {
      contains: (node: unknown) => node === hostARow || node === hostBHidden || node === hostBPinned || node === botA || node === botB,
      querySelectorAll(selector: string) {
        if (selector === ".conversation-row[data-conversation-id]") return [hostARow, hostBHidden, hostBPinned];
        if (selector === ".bot-tree[data-bot-id] .bot-identity") return [botA, botB];
        return [];
      },
    } as unknown as ParentNode;

    // Connected, visible trigger in root wins directly.
    expect(
      findSidebarBotSettingsReturnTarget(
        fakeRoot,
        { kind: "conversation", id: "same_chat", hostId: "hub_a" },
        hostARow as unknown as HTMLElement,
      ),
    ).toBe(hostARow);

    // Detached trigger falls back to visible row on the same host (ignoring hub_a's same_chat & hidden hub_b row).
    expect(
      findSidebarBotSettingsReturnTarget(
        fakeRoot,
        { kind: "conversation", id: "same_chat", hostId: "hub_b" },
        detachedTrigger as unknown as HTMLElement,
      ),
    ).toBe(hostBPinned);

    // Detached Bot trigger falls back strictly to the invoking host's Bot row.
    expect(
      findSidebarBotSettingsReturnTarget(
        fakeRoot,
        { kind: "bot", id: "alpha", hostId: "hub_b" },
        detachedTrigger as unknown as HTMLElement,
      ),
    ).toBe(botB);

    // Missing host returns null instead of focusing another host's same-ID row.
    expect(
      findSidebarBotSettingsReturnTarget(
        fakeRoot,
        { kind: "conversation", id: "same_chat", hostId: "hub_missing" },
        detachedTrigger as unknown as HTMLElement,
      ),
    ).toBeNull();
  });
});
