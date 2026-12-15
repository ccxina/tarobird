import { expect, it } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { ConnectedHost } from "../src/host-connections.js";
import type { ConversationActivity } from "../src/storage.js";
import { buildTrayActivity, currentTrayConversation, readTrayReplyAuthors } from "../src/windows-tray-activity.js";

const chat = (id: string, createdAt: number, patch: Partial<Conversation> = {}): Conversation => ({
  id, title: "private first prompt", workspacePath: "/private/files", ownerId: "owner",
  type: "direct", botIds: ["bot"], archived: false, createdAt, ...patch,
});
const activity = (patch: Partial<ConversationActivity> = {}): ConversationActivity => ({ preview: "private message", at: 1, lastContentSeq: 1, unread: {}, ...patch });
const running = () => activity({ workingReplies: { live: 1 } });
const reply = (status: NonNullable<ConversationActivity["replies"]>[string]["status"], id = "live") => ({ id, status, at: 1, createdAt: 1 });
function host(id: string, name = "Host", registrationId = "original") {
  const authorized = new Set<string>();
  const connection = { state: { status: "online" }, identity: { pendingPairing: false }, isClosed: false, isReadOnly: false, isNetworkBlocked: false,
    sessionEpoch: 1, hasLiveConversation: (conversationId: string) => authorized.has(conversationId) };
  return { authorized, connection, entry: { host: { id, name, registrationId, state: "ready", publicKey: id }, connection } as unknown as ConnectedHost };
}
function directory(registration: string, conversations: Conversation[], entries: Record<string, ConversationActivity>) {
  return { registration, traySession: 1, conversations, activity: entries, bots: [{ id: "bot", name: "Same Bot" }, { id: "another", name: "Other Bot" }] };
}

it("keeps distinct active conversations of one Bot and the same Bot name on a second Host", () => {
  const a = host("hub_00000001"), b = host("hub_00000002");
  a.authorized.add("first").add("second").add("queued").add("unread");
  b.authorized.add("first");
  const dirs = {
    [a.entry.host.id]: directory("original", [chat("first", 1), chat("second", 2), chat("queued", 3), chat("unread", 4)], {
      first: running(), second: running(), queued: activity({ replies: { bot: reply("pending") } }),
      unread: activity({ replies: { bot: reply("complete") }, unread: { live: 1 } }),
    }),
    [b.entry.host.id]: directory("original", [chat("first", 1)], { first: running() }),
  };
  const build = () => buildTrayActivity([a.entry, b.entry], dirs, "");
  const initial = build().rows;
  expect(initial.map(row => [row.hostName, row.conversationId, row.botName, row.number])).toEqual([
    ["Host · 00000001", "first", "Same Bot", 1], ["Host · 00000001", "second", "Same Bot", 2], ["Host · 00000002", "first", "Same Bot", 1],
  ]);
  expect(JSON.stringify(initial)).not.toMatch(/private|title|workspacePath|preview/i);
  dirs[a.entry.host.id]!.activity.first = activity({ workingReplies: {}, replies: { bot: reply("complete") }, unread: { live: 1 } });
  expect(build().rows).toEqual(initial.slice(1));
  dirs[a.entry.host.id]!.activity.second = activity({ workingReplies: {}, replies: { bot: reply("error") } });
  expect(build().rows).toEqual(initial.slice(2));
  dirs[b.entry.host.id]!.activity.first = activity({ workingReplies: {}, replies: { bot: reply("deleted") } });
  expect(build()).toEqual({ rows: [], more: 0 });
});

it("keeps pending questions and approvals distinct and targets the exact live group topic", () => {
  const { entry, authorized } = host("hub_00000001");
  authorized.add("group").add("question").add("approval").add("archived").add("orphan");
  const conversations = [
    chat("group", 1, { type: "group" }), chat("question", 2, { type: "group", parentId: "group", botIds: ["another", "bot"] }),
    chat("approval", 3, { type: "group", parentId: "group" }), chat("archived", 4, { archived: true }),
    chat("orphan", 5, { type: "group", parentId: "missing" }), chat("revoked", 6),
  ];
  const dirs = { [entry.host.id]: directory("original", conversations, {
    question: activity({ workingReplies: { concurrent: 1 }, attention: { live: { kind: "question", at: 1 } }, replies: { another: reply("complete") } }),
    approval: activity({ attention: { live: { kind: "approval", at: 1 } } }), archived: running(), orphan: running(), revoked: running(),
  }) };
  const { rows } = buildTrayActivity([entry], dirs, "");
  expect(rows.map(row => [row.conversationId, row.kind, row.state, row.botName])).toEqual([
    ["question", "topic", "question", "Other Bot"], ["approval", "topic", "approval", "Same Bot"],
  ]);
  expect(currentTrayConversation([entry], dirs, "", rows[0]!)).toBe(true);
  authorized.delete("group");
  expect(currentTrayConversation([entry], dirs, "", rows[0]!)).toBe(false);
  expect(buildTrayActivity([entry], dirs, "").rows).toEqual([]);
});

it("drops activity and rejects stale targets on disconnect, revoked access, re-pairing, or session replacement", () => {
  const { entry, connection, authorized } = host("hub_00000001");
  authorized.add("chat");
  const dirs = { [entry.host.id]: directory("original", [chat("chat", 1)], { chat: running() }) };
  const build = () => buildTrayActivity([entry], dirs, "");
  const target = build().rows[0]!;
  expect(target).toBeDefined();
  const inactive = () => {
    expect(build().rows).toEqual([]);
    expect(currentTrayConversation([entry], dirs, "", target)).toBe(false);
  };
  connection.state.status = "offline"; inactive(); connection.state.status = "online";
  connection.isNetworkBlocked = true; inactive(); connection.isNetworkBlocked = false;
  connection.isReadOnly = true; inactive(); connection.isReadOnly = false;
  connection.identity.pendingPairing = true; inactive(); connection.identity.pendingPairing = false;
  connection.sessionEpoch++; inactive(); connection.sessionEpoch--;
  entry.host.registrationId = "replaced"; inactive(); entry.host.registrationId = "original";
  expect(currentTrayConversation([entry], dirs, "", target)).toBe(true);
  authorized.delete("chat"); inactive();
});

it("looks up the actual authors of active group replies even when a newer reply exists", async () => {
  const { entry, authorized } = host("hub_00000001");
  authorized.add("group").add("topic");
  const conversations = [chat("group", 1, { type: "group" }),
    chat("topic", 2, { type: "group", parentId: "group", botIds: ["bot", "another"], remoteMemberCount: 1 })];
  const entries = { topic: activity({ workingReplies: { older: 1, remote: 1, wrongTopic: 1 }, replies: { another: reply("complete", "newer") } }) };
  const calls: string[] = [];
  const connection = {
    hasLiveConversation: (id: string) => authorized.has(id),
    cache: { trayReplyAuthor: async (id: string) => {
      calls.push(id);
      return id === "remote" ? { conversationId: "topic", authorId: "not-in-local-directory", remoteName: "Remote Bot" }
        : { conversationId: id === "older" ? "topic" : "other-topic", authorId: "another" };
    } },
  };
  const trayAuthors = await readTrayReplyAuthors(connection, conversations, entries, {});
  expect(Object.keys(trayAuthors).sort()).toEqual(["older", "remote"]);
  const dirs = { [entry.host.id]: { ...directory("original", conversations, entries), trayAuthors } };
  expect(buildTrayActivity([entry], dirs, "").rows[0]?.botName).toBe("Other Bot, Remote Bot");
  calls.length = 0;
  entries.topic.workingReplies = { older: 2, remote: 2 };
  expect(await readTrayReplyAuthors(connection, conversations, entries, trayAuthors)).toEqual(trayAuthors);
  expect(calls).toEqual([]);
  entries.topic.workingReplies = {};
  expect(await readTrayReplyAuthors(connection, conversations, entries, trayAuthors)).toEqual({});
});
