import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { GROUP_ATTENTION_PAGE_SIZE, groupAttentionDetailSchema, groupAttentionPageSchema } from "../src/client-protocol/group-attention.js";
import type { Block } from "../src/client-protocol/index.js";
import { readGroupAttention, readGroupAttentionCard } from "../src/hub/group-attention.js";
import { HubStore } from "../src/hub/store.js";
import { HubServer } from "../src/hub/server.js";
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
    const publish = (roomId: string, block: Block, status: "complete" | "error" = "complete") =>
      store.publishBotMessage("writer", { conversationId: roomId, blocks: [block], status });
    const early = await publish(group.id, approval());
    const topic = await publish(visible.id, question);
    const hidden = await publish(visible.id, approval());
    const sealed = await publish(secret.id, question);
    const retired = await publish(archive.id, question);
    const privateCard = await publish(direct.id, question);
    const unrelatedCard = await publish(unrelated.id, question);
    const invalid = await publish(group.id, approval(true));
    const failed = await publish(group.id, approval(), "error");
    const excluded = await publish(group.id, approval());
    await store.db.run("UPDATE messages SET history_json=? WHERE id=?", [JSON.stringify({ excludedBy: "fixture" }), excluded.id]);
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
    for (const card of [hidden, sealed, retired, privateCard, unrelatedCard, invalid, failed, excluded]) {
      expect((await get(`${route}/${card.id}`)).status).toBe(404);
    }
    await expect(readGroupAttention(store, "outsider", group.id, {})).rejects.toMatchObject({ status: 403 });
    expect((await readGroupAttention(store, "owner", group.id, {})).items.map(item => item.messageId))
      .toEqual([early.id, topic.id, hidden.id, sealed.id]);
    await store.publishBotMessage("writer", { conversationId: visible.id, id: topic.id, blocks: [{ type: "text", text: "Answered" }], status: "complete" });
    expect((await readGroupAttention(store, "viewer", group.id, {})).items.map(item => item.messageId)).toEqual([early.id]);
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
      expect(plan.map(row => row.detail), attempt).toEqual([
        expect.stringMatching(/SEARCH messages USING (?:COVERING )?INDEX messages_group_attention \(conversation_id=\?.*created_at/),
      ]);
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

test("bounds reads through disabled cards and follows empty pages to an old authorized approval", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-group-attention-bounds-"));
  const store = await HubStore.open(root);
  try {
    await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('writer','Writer','fixture')");
    await store.db.run("INSERT INTO users(id,name,role) VALUES('viewer','Viewer','member')");
    const group = await store.createConversation("owner", ["writer"], "Group", "bounded", { type: "group" });
    const topic = await store.createConversation("owner", [], "Visible topic", "visible", { parentId: group.id });
    const privateTopic = await store.createConversation("owner", [], "Private topic", "private", { parentId: group.id });
    for (const room of [group, topic]) await store.db.run("INSERT INTO conversation_members VALUES(?,'user','viewer',0)", [room.id]);
    const old = await store.publishBotMessage("writer", { conversationId: topic.id, blocks: [approval()], status: "complete" });
    const forbidden = await store.publishBotMessage("writer", { conversationId: privateTopic.id, blocks: [approval()], status: "complete" });
    await store.db.run(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<512)
      INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,created_at)
      SELECT printf('disabled_%03d',n),?,?, 'bot',?,'complete',1,? FROM rows`,
    [topic.id, "writer", JSON.stringify([approval(true)]), old.createdAt - 1]);
    await store.db.run(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<2000)
      INSERT INTO messages(id,conversation_id,author_id,author_type,blocks_json,status,version,created_at)
      SELECT printf('ordinary_%04d',n),?,?,'bot',?,'complete',1,? FROM rows`,
    [topic.id, "writer", JSON.stringify([{ type: "text", text: "Ordinary output" }]), old.createdAt + 1]);

    const query = store.db.all.bind(store.db);
    const lists = vi.spyOn(store.db, "all");
    const lookups = vi.spyOn(store.db, "get");
    const first = await readGroupAttention(store, "viewer", group.id, {});
    expect(lookups.mock.calls.filter(([sql]) => /\bFROM messages\b/.test(sql))).toHaveLength(0);
    const bodyReads = lists.mock.calls.filter(([sql]) => /^\s*SELECT [^\n]*m\.blocks_json\s+FROM messages m\b/.test(sql));
    expect(bodyReads).toHaveLength(1);
    const [sql, params] = bodyReads[0]!;
    expect(params?.slice(3)).toEqual(Array.from({ length: 64 }, (_, i) => `disabled_${String(i + 1).padStart(3, "0")}`));
    const plan = await query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params);
    expect(plan[0]?.detail).toMatch(/SEARCH m USING (?:COVERING )?INDEX sqlite_autoindex_messages_1 \(id=\?\)/);

    let page = first;
    for (let n = 1; n <= 8; n++) {
      expect(page).toEqual({ groupId: group.id, items: [], next: { afterAt: old.createdAt - 1, afterId: `disabled_${String(n * 64).padStart(3, "0")}` } });
      page = await readGroupAttention(store, "viewer", group.id, page.next);
    }
    expect(lookups.mock.calls.some(([sql]) => /\bFROM messages\b/.test(sql))).toBe(false);
    expect(page.items.map(entry => entry.messageId)).toEqual([old.id]);
    expect(page.next).toBeUndefined();
    expect(await readGroupAttentionCard(store, "viewer", group.id, old.id)).toMatchObject({ message: { id: old.id } });
    await expect(readGroupAttentionCard(store, "viewer", group.id, forbidden.id)).rejects.toMatchObject({ status: 404 });
  } finally {
    await store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});
