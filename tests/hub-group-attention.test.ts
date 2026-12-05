import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { GROUP_ATTENTION_PAGE_SIZE, groupAttentionDetailSchema, groupAttentionPageSchema } from "../src/client-protocol/group-attention.js";
import { groupWorkItemsSchema, type GroupWorkItem } from "../src/client-protocol/group-work-items.js";
import type { Block } from "../src/client-protocol/index.js";
import { readGroupAttention, readGroupAttentionCard } from "../src/hub/group-attention.js";
import { HubStore } from "../src/hub/store.js";
import { HubServer } from "../src/hub/server.js";
import { readGroupWorkItems } from "../src/hub/group-work-items.js";
import { bootstrapTrusted, deviceFields, loginFor, testDevice } from "./helpers/pairing-invite.js";

const approval = (disabled = false): Block => ({ type: "card", title: "Approval", elements: [{
  type: "column", disabled, children: [{
    type: "button", text: "Allow once", actionId: "allow_exact", value: { cctb_lark: "approval", decision: "allow_once", requestId: "approval_id" },
  }],
}] });
const question: Block = { type: "card", title: "Question", elements: [{
  type: "form", extra: { tarocub_questions: { version: 1, requestId: "question_id", questions: [{
    header: "Pick", question: "Which version?", multiSelect: false, required: true, allowFreeText: false, options: [{ label: "A" }],
  }] } },
  children: [{ type: "button", name: "askq_submit", actionId: "answer_exact", extra: { form_action_type: "submit" } }],
}] };
const pendingRows = (items: readonly GroupWorkItem[]) => items.filter(item => item.kind === "attention");

test("finds old unresolved cards across authorized topics, with exact source and action IDs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-group-attention-"));
  const hub = await HubServer.start({ stateDir: root });
  const { store } = hub;
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('writer','Writer','fixture')");
    await store.db.run("INSERT INTO users(id,name,role) VALUES('viewer','Viewer','member'),('outsider','Other owner','owner')");
    const group = await store.createConversation("owner", ["writer"], "Release group", "group", { type: "group" });
    const visible = await store.createConversation("owner", [], "Visible topic", "visible", { parentId: group.id });
    const secret = await store.createConversation("owner", [], "Other topic", "secret", { parentId: group.id });
    const archive = await store.createConversation("owner", [], "Archived topic", "archive", { parentId: group.id });
    const direct = await store.createConversation("owner", ["writer"], "Private session", "private");
    const unrelated = await store.createConversation("owner", ["writer"], "Unrelated group", "unrelated", { type: "group" });
    for (const room of [group, visible, archive, direct, unrelated]) {
      await store.db.run("INSERT INTO conversation_members VALUES(?,'user','viewer',0)", [room.id]);
    }
    await store.db.run("UPDATE conversations SET archived=1 WHERE id=?", [archive.id]);
    const publish = (roomId: string, block: Block, status: "complete" | "error" = "complete", replyTo?: string) =>
      store.publishBotMessage("writer", { conversationId: roomId, blocks: [block], status, replyTo });
    const early = await publish(group.id, approval());
    const topic = await publish(visible.id, question);
    const visiblePrompt = (await store.sendMessage("owner", {
      conversationId: visible.id, clientMsgId: "visible_prompt", text: "Check the plan", mentions: ["writer"], attachments: [],
    })).message;
    const hidden = await publish(visible.id, approval(), "complete", visiblePrompt.id);
    const sealed = await publish(secret.id, question);
    const retired = await publish(archive.id, question);
    const privateCard = await publish(direct.id, question);
    const unrelatedCard = await publish(unrelated.id, question);
    const invalid = await publish(group.id, approval(true));
    const failed = await publish(group.id, approval(), "error");
    const excluded = await publish(group.id, approval());
    await store.db.run("UPDATE messages SET history_json=? WHERE id=?", [JSON.stringify({ excludedBy: "fixture" }), excluded.id]);
    const mirrored = await publish(group.id, approval());
    await store.db.run("UPDATE messages SET bot_source_json=? WHERE id=?", [JSON.stringify({ hostId: "peer", botId: "writer", botName: "Writer" }), mirrored.id]);
    await store.db.run("INSERT INTO message_deletions VALUES('viewer',?,1)", [hidden.id]);
    for (let n = 0; n < 55; n++) await publish(group.id, { type: "text", text: `Recent reply ${n}` });

    expect((await store.listMessages("viewer", group.id)).messages.some(message => message.id === early.id)).toBe(false);
    const device = testDevice("dev_viewer");
    await bootstrapTrusted(hub.auth, deviceFields(device), "viewer");
    const { token } = await loginFor(hub.auth, device);
    const route = `${hub.url}/api/groups/${group.id}/attention`;
    const get = (url: string) => fetch(url, { headers: { authorization: `Bearer ${token}` } });
    const list = await get(route);
    expect(list.status).toBe(200);
    const result = groupAttentionPageSchema.parse(await list.json());
    expect(result.items.map(item => [item.messageId, item.kind])).toEqual([[early.id, "approval"], [topic.id, "question"]]);
    expect(result.items[1]).toMatchObject({ conversationId: visible.id, topicTitle: visible.title, botId: "writer" });
    const source = await get(`${route}/${topic.id}`);
    expect(source.status).toBe(200);
    const detail = groupAttentionDetailSchema.parse(await source.json());
    expect(detail.message).toMatchObject({ id: topic.id, conversationId: visible.id, blocks: [question] });
    for (const card of [hidden, sealed, retired, privateCard, unrelatedCard, invalid, failed, excluded, mirrored]) {
      expect((await get(`${route}/${card.id}`)).status).toBe(404);
    }
    const workRoute = `${hub.url}/api/groups/${group.id}/work-items?needsYou=1&attention=1`;
    const items = async (url = workRoute) => {
      const response = await get(url);
      expect(response.status).toBe(200);
      return groupWorkItemsSchema.parse(await response.json());
    };
    const needsYou = await items();
    expect(needsYou.attention).toBe("1");
    expect(needsYou.members).toEqual([{ id: "local:writer", name: "Writer" }]);
    expect(pendingRows(needsYou.sections.flatMap(section => section.items)).map(row => [row.sourceMessageId, row.status, row.title]).sort()).toEqual([
      [early.id, "approval", "Approval"], [topic.id, "question", "Question"],
    ].sort());
    const allRoute = `${hub.url}/api/groups/${group.id}/work-items?attention=1`;
    const all = await items(allRoute);
    expect(all.attention).toBe("1");
    expect(all.sections.find(section => section.phase === "running")).toEqual(needsYou.sections.find(section => section.phase === "running"));
    // A card this reader hid cannot replace the still-visible original delivery.
    const planned = [{ kind: "room", sourceMessageId: visiblePrompt.id, memberKey: "local:writer" }];
    expect(all.sections.find(section => section.phase === "planned")?.items).toMatchObject(planned);
    const legacy = await items(allRoute.split("?")[0]!);
    expect(legacy.sections.flatMap(section => section.items)).toMatchObject(planned);
    const remoteFilter = await items(`${workRoute}&memberId=remote:peer:writer`);
    expect(remoteFilter.sections.every(section => section.total === 0)).toBe(true);
    expect((await fetch(workRoute)).status).toBe(401);
    await expect(readGroupWorkItems(store, "outsider", group.id, { needsYou: "1", attention: "1" })).rejects.toMatchObject({ status: 403 });
    await expect(readGroupAttention(store, "outsider", group.id, {})).rejects.toMatchObject({ status: 403 });
    expect((await readGroupAttention(store, "owner", group.id, {})).items.map(item => item.messageId))
      .toEqual([early.id, topic.id, hidden.id, sealed.id]);
    await store.publishBotMessage("writer", { conversationId: visible.id, id: topic.id, blocks: [{ type: "text", text: "Answered" }], status: "complete" });
    expect((await readGroupAttention(store, "viewer", group.id, {})).items.map(item => item.messageId)).toEqual([early.id]);
    expect(pendingRows((await items()).sections.flatMap(section => section.items)).map(row => row.sourceMessageId)).toEqual([early.id]);
    expect(pendingRows((await items(allRoute)).sections.flatMap(section => section.items)).map(row => row.sourceMessageId)).toEqual([early.id]);
    await expect(readGroupAttentionCard(store, "viewer", group.id, topic.id)).rejects.toMatchObject({ status: 404 });
    await expect(readGroupAttention(store, "viewer", group.id, {}, async () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("pages active group requests by their exact source without repeating or skipping cards", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-group-attention-pages-"));
  const store = await HubStore.open(root);
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('writer','Writer','fixture')");
    const group = await store.createConversation("owner", ["writer"], "Group", "group", { type: "group" });
    const ids: string[] = [];
    for (let n = 0; n < GROUP_ATTENTION_PAGE_SIZE + 2; n++) {
      const message = await store.publishBotMessage("writer", { conversationId: group.id, blocks: [approval()], status: "complete" });
      ids.push(message.id);
    }
    const first = await readGroupAttention(store, "owner", group.id, {});
    expect(first.items.map(item => item.messageId)).toEqual(ids.slice(0, GROUP_ATTENTION_PAGE_SIZE));
    const second = await readGroupAttention(store, "owner", group.id, first.next);
    expect(second.items.map(item => item.messageId)).toEqual(ids.slice(GROUP_ATTENTION_PAGE_SIZE));
    expect(second.next).toBeUndefined();
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('reviewer','Reviewer','fixture')");
    await store.db.run("INSERT INTO conversation_members VALUES(?,'bot','reviewer',0)", [group.id]);
    const review = await store.publishBotMessage("reviewer", { conversationId: group.id, blocks: [approval()], status: "complete" });
    const needsYou = { needsYou: "1", attention: "1" };
    const byWriter = async (running: string) => (await readGroupWorkItems(store, "owner", group.id, { ...needsYou, memberId: "local:writer", running })).sections[0]!;
    const newest = await byWriter("0"), next = await byWriter("1");
    expect(newest.total).toBe(ids.length);
    expect(next.total).toBe(ids.length);
    expect(new Set(pendingRows([...newest.items, ...next.items]).map(row => row.sourceMessageId)).size).toBe(40);
    const onlyReviewer = (await readGroupWorkItems(store, "owner", group.id, { ...needsYou, memberId: "local:reviewer" })).sections[0]!;
    expect(onlyReviewer.total).toBe(1);
    expect(pendingRows(onlyReviewer.items).map(row => row.sourceMessageId)).toEqual([review.id]);
    const legacy = await readGroupWorkItems(store, "owner", group.id, { needsYou: "1" });
    expect(legacy.sections.every(section => section.total === 0)).toBe(true);
  } finally {
    await store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("seeks the candidate index on open and idle polls of a large text-only group", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-group-attention-empty-"));
  const store = await HubStore.open(root);
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('writer','Writer','fixture')");
    const group = await store.createConversation("owner", ["writer"], "Group", "ordinary", { type: "group" });
    await store.db.run(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<50000)
      INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,created_at)
      SELECT printf('ordinary_%05d',n),?,'writer','bot',?,'complete',1,n FROM rows`,
    [group.id, JSON.stringify([{ type: "text", text: "Ordinary output" }])]);

    const query = store.db.all.bind(store.db);
    const lists = vi.spyOn(store.db, "all");
    const lookups = vi.spyOn(store.db, "get");
    for (const attempt of ["open", "idle poll", "next idle poll"]) {
      lists.mockClear();
      lookups.mockClear();
      expect(await readGroupAttention(store, "owner", group.id, {}), attempt).toEqual({ groupId: group.id, items: [] });
      const messageQueries = lists.mock.calls.filter(([sql]) => /\b(?:FROM|JOIN) messages\b/.test(sql));
      expect(messageQueries, attempt).toHaveLength(1);
      expect(lookups.mock.calls.some(([sql]) => /\bFROM messages\b/.test(sql)), attempt).toBe(false);
      const [sql, params] = messageQueries[0]!;
      const plan = await query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params);
      expect(plan[0]?.detail, attempt).toMatch(/SEARCH m USING (?:COVERING )?INDEX messages_group_pending_attention \(conversation_id=\?.*created_at/);
      expect(plan.some(row => /\bSCAN (?:m|messages)\b/.test(row.detail)), attempt).toBe(false);
      expect(sql, attempt).not.toContain("blocks_json");
      // The partial index evaluates its predicate on writes. The hot read
      // must have no body predicate left to evaluate row by row.
      const bytecode = await query<{ p4: string | null }>(`EXPLAIN ${sql}`, params);
      expect(bytecode.some(op => /^(?:instr|json_\w+)\(/i.test(op.p4 ?? "")), attempt).toBe(false);
    }
  } finally {
    await store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("backfills legacy cards and excludes disabled bodies from regular approval reads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-group-attention-bounds-"));
  let store = await HubStore.open(root);
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('writer','Writer','fixture')");
    await store.db.run("INSERT INTO users(id,name,role) VALUES('viewer','Viewer','member')");
    const group = await store.createConversation("owner", ["writer"], "Group", "bounded", { type: "group" });
    const topic = await store.createConversation("owner", [], "Visible topic", "visible", { parentId: group.id });
    const privateTopic = await store.createConversation("owner", [], "Private topic", "private", { parentId: group.id });
    for (const room of [group, topic]) await store.db.run("INSERT INTO conversation_members VALUES(?,'user','viewer',0)", [room.id]);
    const old = await store.publishBotMessage("writer", { conversationId: topic.id, blocks: [approval()], status: "complete" });
    const oldQuestion = await store.publishBotMessage("writer", { conversationId: topic.id, blocks: [question], status: "complete" });
    // The previous Host did not populate the projection on a newly written card.
    await store.db.run("UPDATE messages SET group_attention_kind=NULL,group_attention_version=NULL WHERE id IN (?,?)", [old.id, oldQuestion.id]);
    const stale = await store.publishBotMessage("writer", { conversationId: topic.id, blocks: [approval()], status: "complete" });
    // An older writer can replace a card without updating the projection.
    await store.db.run("UPDATE messages SET blocks_json=?,version=version+1 WHERE id=?", [JSON.stringify([approval(true)]), stale.id]);
    const forbidden = await store.publishBotMessage("writer", { conversationId: privateTopic.id, blocks: [approval()], status: "complete" });
    await store.db.run(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<512)
      INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,created_at)
      SELECT printf('disabled_%03d',n),?,?, 'bot',?,'complete',1,? FROM rows`,
    [topic.id, "writer", JSON.stringify([approval(true)]), old.createdAt - 1]);
    await store.db.run(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<2000)
      INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,created_at)
      SELECT printf('ordinary_%04d',n),?,?,'bot',?,'complete',1,? FROM rows`,
    [topic.id, "writer", JSON.stringify([{ type: "text", text: "Ordinary output" }]), old.createdAt + 1]);

    await store.db.close();
    store = await HubStore.open(root);
    const lists = vi.spyOn(store.db, "all");
    const lookups = vi.spyOn(store.db, "get");
    const first = await readGroupAttention(store, "viewer", group.id, {});
    expect(first.items.map(entry => [entry.messageId, entry.kind])).toEqual([[old.id, "approval"], [oldQuestion.id, "question"]]);
    expect(first.next).toBeUndefined();
    const messageQueries = lists.mock.calls.filter(([sql]) => /\bFROM messages\b/.test(sql));
    expect(messageQueries).toHaveLength(2);
    expect(messageQueries.every(([sql, params]) => !sql.includes("blocks_json") && params?.at(-1) === GROUP_ATTENTION_PAGE_SIZE + 1)).toBe(true);
    expect(lookups.mock.calls.filter(([sql]) => /\bFROM messages\b/.test(sql))).toHaveLength(0);
    expect(await store.messageForUser("viewer", "disabled_064")).toMatchObject({ id: "disabled_064" });
    await expect(readGroupAttentionCard(store, "viewer", group.id, stale.id)).rejects.toMatchObject({ status: 404 });
    expect(await readGroupAttentionCard(store, "viewer", group.id, old.id)).toMatchObject({ message: { id: old.id } });
    await expect(readGroupAttentionCard(store, "viewer", group.id, forbidden.id)).rejects.toMatchObject({ status: 404 });
  } finally {
    await store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an old dock finds the first actionable card in one request after disabled and hidden cards", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-group-attention-legacy-"));
  const hub = await HubServer.start({ stateDir: root });
  const { store } = hub;
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('writer','Writer','fixture')");
    await store.db.run("INSERT INTO users(id,name,role) VALUES('viewer','Viewer','member')");
    const group = await store.createConversation("owner", ["writer"], "Group", "legacy", { type: "group" });
    await store.db.run("INSERT INTO conversation_members VALUES(?,'user','viewer',0)", [group.id]);
    const publish = (disabled: boolean) => store.publishBotMessage("writer", {
      conversationId: group.id, blocks: [approval(disabled)], status: "complete",
    });
    for (let n = 0; n < 64; n++) await publish(true);
    const hidden = await publish(false);
    await store.db.run("INSERT INTO message_deletions VALUES('viewer',?,1)", [hidden.id]);
    const visible = await publish(false);

    const device = testDevice("dev_legacy_dock");
    await bootstrapTrusted(hub.auth, deviceFields(device), "viewer");
    const { token } = await loginFor(hub.auth, device);
    const response = await fetch(`${hub.url}/api/groups/${group.id}/attention`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    // The released dock only shows its entry point when items is nonempty.
    const first = groupAttentionPageSchema.parse(await response.json());
    expect(first.items.map(entry => entry.messageId)).toEqual([visible.id]);
    expect(first.next).toBeUndefined();
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("only exposed approvals can become cursors across hidden cards and a topic the reader left", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-group-attention-private-cursor-"));
  const store = await HubStore.open(root);
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('writer','Writer','fixture')");
    await store.db.run("INSERT INTO users(id,name,role) VALUES('viewer','Viewer','member')");
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('departed_writer','Former writer','fixture')");
    const group = await store.createConversation("owner", ["writer", "departed_writer"], "Group", "cursor", { type: "group" });
    const departed = await store.createConversation("owner", [], "Former topic", "former", { parentId: group.id });
    for (const room of [group, departed]) await store.db.run("INSERT INTO conversation_members VALUES(?,'user','viewer',0)", [room.id]);
    const publish = (room: string) => store.publishBotMessage("writer", {
      conversationId: room, blocks: [approval()], status: "complete",
    });
    const hidden: string[] = [];
    for (let n = 0; n < 65; n++) {
      const card = await publish(group.id);
      hidden.push(card.id);
      await store.db.run("INSERT INTO message_deletions VALUES('viewer',?,1)", [card.id]);
    }
    const formerCard = await publish(departed.id);
    const removedAuthor = await store.publishBotMessage("departed_writer", { conversationId: group.id, blocks: [approval()], status: "complete" });
    await store.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='bot' AND member_id='departed_writer'", [group.id]);
    await store.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='user' AND member_id='viewer'", [departed.id]);
    const ids: string[] = [];
    for (let n = 0; n < GROUP_ATTENTION_PAGE_SIZE + 2; n++) ids.push((await publish(group.id)).id);

    const first = await readGroupAttention(store, "viewer", group.id, {});
    expect(hidden.concat(formerCard.id, removedAuthor.id)).not.toContain(first.next?.afterId);
    expect(first.items.map(entry => entry.messageId)).toEqual(ids.slice(0, GROUP_ATTENTION_PAGE_SIZE));
    const last = first.items.at(-1)!;
    expect(first.next).toEqual({ afterId: last.messageId, afterAt: last.at });
    const second = await readGroupAttention(store, "viewer", group.id, first.next);
    expect(second.items.map(entry => entry.messageId)).toEqual(ids.slice(GROUP_ATTENTION_PAGE_SIZE));
    expect(second.next).toBeUndefined();
    await expect(readGroupAttentionCard(store, "viewer", group.id, hidden[63]!)).rejects.toMatchObject({ status: 404 });
    await expect(readGroupAttentionCard(store, "viewer", group.id, formerCard.id)).rejects.toMatchObject({ status: 404 });
    await expect(readGroupAttentionCard(store, "viewer", group.id, removedAuthor.id)).rejects.toMatchObject({ status: 404 });
    expect(await readGroupAttentionCard(store, "viewer", group.id, ids[0]!)).toMatchObject({ message: { id: ids[0] } });
    await store.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='user' AND member_id='viewer'", [group.id]);
    await expect(readGroupAttention(store, "viewer", group.id, first.next)).rejects.toMatchObject({ status: 403 });
  } finally {
    await store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});
