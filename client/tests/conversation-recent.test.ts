import { expect, it } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import { buildConversationRows, buildRecentRows, type InboxHost } from "../src/conversation-inbox.js";
import { isUnreadSelectionTarget, isWorkingConversation, sidebarWorkingTotal } from "../src/conversation-unread.js";
import type { ConversationActivity } from "../src/storage.js";

const chat = (id: string, createdAt: number, overrides: Partial<Conversation> = {}): Conversation => ({
  id, title: id, createdAt, ownerId: "owner", type: "direct", botIds: [], archived: false, ...overrides,
});
const activity = (at: number, overrides: Partial<ConversationActivity> = {}): ConversationActivity => ({
  at, preview: "", unread: {}, lastContentSeq: 1, ...overrides,
});
const host = (id: string, conversations: Conversation[], entries: InboxHost["activity"]): InboxHost => ({
  id, name: id, conversations, activity: entries, pins: [], bots: [],
  connection: { state: { status: "online" } } as InboxHost["connection"],
});

it("orders content activity across Hosts while preserving legacy timestamps", () => {
  const a = host("a", [chat("old", 1), chat("legacy-event", 2)], {
    old: activity(40, { lastMessageAt: 10 }),
    "legacy-event": activity(30),
  });
  const b = host("b", [chat("new", 4), chat("legacy-message", 3), chat("empty", 15)], {
    new: activity(20, { lastMessageAt: 20 }),
    "legacy-message": activity(0, { lastMessageAt: 35 }),
  });
  b.globalPins = ["new"];
  b.pins = ["empty"];
  expect(buildRecentRows([a, b]).map(row => [row.conversation.id, row.hostId, row.sortAt, row.activityAt])).toEqual([
    ["old", "a", 40, 40], ["legacy-message", "b", 35, 35], ["legacy-event", "a", 30, 30],
    ["new", "b", 20, 20], ["empty", "b", 15, 0],
  ]);
  expect(buildConversationRows([a, b]).find(row => row.conversation.id === "old")?.sortAt).toBe(10);
});

it("gives each live topic its own details and leaves group folding to the regular list", () => {
  const group = chat("group", 1, { type: "group" });
  const a = host("a", [
    group, chat("first", 2, { type: "group", parentId: group.id }), chat("second", 3, { type: "group", parentId: group.id }),
    chat("archived-topic", 4, { type: "group", parentId: group.id, archived: true }),
    chat("archived-group", 5, { type: "group", archived: true }),
    chat("hidden-child", 6, { type: "group", parentId: "archived-group" }),
    chat("orphan", 7, { type: "group", parentId: "missing" }),
  ], {
    group: activity(8, { preview: "Group message", unread: { own: 1 } }),
    first: activity(30, { preview: "Topic message", unread: { one: 1, two: 2 } }),
    second: activity(20, { unread: { three: 1 } }),
    "archived-topic": activity(90), "hidden-child": activity(100), orphan: activity(110),
  });
  const rows = buildRecentRows([a]);
  expect(rows.map(row => row.conversation.id)).toEqual(["first", "second", "group"]);
  expect(rows[0]).toMatchObject({ parentTitle: group.title, preview: "Topic message", activityAt: 30, unread: 2, unreadTarget: "first" });
  expect(rows[2]).toMatchObject({ topicTitles: [], preview: "Group message", activityAt: 8, sortAt: 8, unread: 1, unreadTarget: group.id });
  const regular = buildConversationRows([a]);
  expect(regular).toHaveLength(1);
  expect(regular[0]).toMatchObject({ preview: "Topic message", previewTopic: "first", activityAt: 30, unread: 4 });
});

it("counts matching topics and only retains the selected conversation's own match", () => {
  const group = chat("group", 1, { type: "group" });
  const a = host("a", [group, chat("first", 2, { type: "group", parentId: group.id }), chat("second", 3, { type: "group", parentId: group.id })], {
    first: activity(10, { workingReplies: { one: 10 }, unread: { one: 1 } }),
    second: activity(20, { workingReplies: { two: 20 } }),
  });
  const working = buildRecentRows([a], isWorkingConversation);
  expect(working.map(row => [row.conversation.id, row.parentTitle])).toEqual([["second", group.title], ["first", group.title]]);
  expect(sidebarWorkingTotal(a, false, true)).toBe(2);
  expect(sidebarWorkingTotal(a, false)).toBe(1);
  expect(isUnreadSelectionTarget(a.conversations, a.activity, [], group.id, "recent")).toBe(false);
  expect(isUnreadSelectionTarget(a.conversations, a.activity, [], "first", "recent")).toBe(true);
  expect(isUnreadSelectionTarget(a.conversations, a.activity, [], group.id, "conversations")).toBe(true);
});
