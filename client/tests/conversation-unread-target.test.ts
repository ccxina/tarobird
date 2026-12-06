import { describe, expect, it } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { ConversationActivity } from "../src/storage.js";
import { unreadTargetId } from "../src/conversation-inbox.js";

const chat = (id: string, parentId?: string) => ({ id, title: id, type: "group", botIds: [], createdAt: 0, ...(parentId ? { parentId } : {}) }) as unknown as Conversation;
const activity = (lastMessageAt: number, unread: number): ConversationActivity => {
  const ids = Array.from({ length: unread }, (_, i) => `m${lastMessageAt}-${i}`);
  return {
    preview: "", at: lastMessageAt, lastMessageAt, lastContentSeq: unread,
    unread: Object.fromEntries(ids.map((id, i) => [id, i + 1])),
    unreadMessageTimes: Object.fromEntries(ids.map(id => [id, lastMessageAt])),
  };
};

describe("unreadTargetId", () => {
  const group = chat("group"), a = chat("a", "group"), b = chat("b", "group");
  it("opens the conversation with the newest unread among the group and its topics", () => {
    expect(unreadTargetId(group, [a, b], { group: activity(10, 3), a: activity(30, 5), b: activity(20, 1) })).toBe("a");
    expect(unreadTargetId(group, [a, b], { group: activity(40, 1), a: activity(30, 5) })).toBe("group");
  });
  it("skips newer activity that is already read", () => {
    expect(unreadTargetId(group, [a, b], { group: activity(10, 2), a: activity(50, 0), b: activity(20, 1) })).toBe("b");
  });
  it("opens the group discussion when nothing is unread", () => {
    expect(unreadTargetId(group, [a, b], { a: activity(50, 0) })).toBe("group");
    expect(unreadTargetId(group, [], {})).toBe("group");
  });
});
