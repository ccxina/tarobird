import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import type { Conversation, Message } from "../src/client-protocol/index.js";
import { GROUP_HANDOFF_MAX_PER_PAIR } from "../src/client-protocol/group-handoff.js";

let root: string, hub: HubServer, room: Conversation;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "group-handoff-"));
  hub = await HubServer.start({ stateDir: root });
  for (const [id, name] of [["a", "Writer"], ["b", "Reviewer"], ["c", "Tester"], ["outsider", "Outsider"]]) {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, name, "fixture"]);
  }
  room = await hub.store.createConversation("owner", ["a", "b", "c"], "Project room", "room", { type: "group" });
});
afterEach(async () => { await hub.close(); await rm(root, { recursive: true, force: true }); });

let seq = 0;
const post = async (text: string, mentions: string[], conversationId = room.id) =>
  (await hub.store.sendMessage("owner", { conversationId, clientMsgId: `post_${++seq}`, text, attachments: [], mentions })).message;
/** A member's turn on `input`: its published reply, then the worker's receipt. */
async function turn(botId: string, input: Message, text: string, outcome: "completed" | "cancelled" = "completed") {
  if (text) await hub.store.publishBotMessage(botId, { conversationId: input.conversationId, replyTo: input.id, blocks: [{ type: "text", text }], status: "complete" });
  await hub.store.acknowledgeDelivery(botId, input.id);
  await hub.groupHandoffs.localTurnSettled(botId, input.id, { outcome });
}
const handoffs = () => hub.store.db.all<{ id: string; kind: string; from_key: string; to_key: string; status: string; line_message_id: string; root_message_id: string; question_id: string | null }>(
  "SELECT id, kind, from_key, to_key, status, line_message_id, root_message_id, question_id FROM group_handoffs ORDER BY created_at, rowid");
const line = async (id: string) => hub.store.messageForUser("owner", id);
const pending = (botId: string) => hub.store.db.all<{ message_id: string }>("SELECT message_id FROM deliveries WHERE bot_id=? AND status='pending'", [botId]).then(rows => rows.map(row => row.message_id));

it("hands off one-way on a plain @Name, with Orca's turn body, the speaker's Bot authority and admission on delivery", async () => {
  const request = await post("@Writer 写一份发布说明，写完给审稿人看", ["a"]);
  await turn("a", request, "初稿写好了。\n\n@Reviewer 请审一下第二段。");
  const [asked] = await handoffs();
  expect(asked).toMatchObject({ kind: "asked", from_key: "local:a", to_key: "local:b", status: "queued", root_message_id: request.id });
  const askedLine = await line(asked!.line_message_id);
  expect(askedLine).toMatchObject({ authorType: "system", mentions: ["b"], groupRecipientKeys: ["local:b"] });
  expect(askedLine.blocks).toEqual([{ type: "text", text: "Writer 请 Reviewer 接手 · Writer asked Reviewer" }]);
  expect(await pending("b")).toEqual([askedLine.id]);
  expect(await hub.store.db.get("SELECT 1 AS posted FROM group_room_posts WHERE message_id=?", [askedLine.id])).toEqual({ posted: 1 });

  const delivered = await hub.groupHandoffs.deliveryMessage("b", askedLine);
  const body = delivered.blocks[0];
  expect(body?.type === "text" && body.text).toMatch(/^\[TaroBird group hand-off\] You are responding in the shared group "Project room" as "Reviewer"\./u);
  expect(body?.type === "text" && body.text).toContain("Writer mentioned you with @Reviewer in its reply");
  expect(body?.type === "text" && body.text).toContain("This hand-off is one-way");
  expect(body?.type === "text" && body.text).toContain(`Original request from`);
  expect(body?.type === "text" && body.text).toContain("写一份发布说明");
  expect(body?.type === "text" && body.text).toContain("<quoted_room_history>");
  // The woken turn is a Bot's request, never the owner's typed prompt.
  expect(delivered.botSource).toMatchObject({ botId: "a", botName: "Writer", requestId: asked!.id, hops: 1 });
  expect(await hub.store.db.get("SELECT status, admitted_at > 0 AS admitted FROM group_handoffs WHERE id=?", [asked!.id])).toEqual({ status: "admitted", admitted: 1 });
  // Another member never receives this member's body.
  expect(await hub.groupHandoffs.deliveryMessage("c", askedLine)).toBe(askedLine);

  // A replayed receipt wakes no one again.
  await hub.groupHandoffs.localTurnSettled("a", request.id, { outcome: "completed" });
  expect(await handoffs()).toHaveLength(1);

  // One-way: the woken member's result does not wake the member that handed off.
  await turn("b", askedLine, "审完了，第二段把版本号改成 1.8.0 即可。");
  expect(await handoffs()).toEqual([expect.objectContaining({ kind: "asked", status: "answered" })]);
  expect(await pending("a")).toEqual([]);
});

it("returns a tracked [ask] question's answer to the asker once, and records [FYI] without waking", async () => {
  const request = await post("@Writer 改第二段，拿不准就问审稿人", ["a"]);
  await turn("a", request, "[ask] @Reviewer 第二段的版本号对吗？\n[FYI] @Tester 我在改第二段，先别测。");
  const rows = await handoffs();
  expect(rows.map(row => [row.kind, row.from_key, row.to_key, row.status])).toEqual([
    ["told", "local:a", "local:c", "recorded"], ["question", "local:a", "local:b", "queued"]]);
  const toldLine = await line(rows[0]!.line_message_id);
  expect(toldLine.blocks).toEqual([{ type: "text", text: "Writer 告知 Tester · Writer told Tester" }]);
  expect(await hub.store.db.get("SELECT 1 FROM group_room_posts WHERE message_id=?", [toldLine.id])).toBeUndefined();
  expect(await pending("c")).toEqual([]);
  const questionLine = await line(rows[1]!.line_message_id);
  expect(questionLine.blocks).toEqual([{ type: "text", text: "Writer 向 Reviewer 提问 · Writer asked Reviewer a question" }]);
  const questionBody = (await hub.groupHandoffs.deliveryMessage("b", questionLine)).blocks[0];
  expect(questionBody?.type === "text" && questionBody.text).toContain("Writer asked you a question with [ask] @Reviewer");
  expect(questionBody?.type === "text" && questionBody.text).toContain("your reply is returned to Writer automatically");

  // A plain @asker inside the answer adds no second wake: the answer itself returns.
  await turn("b", questionLine, "不对，改成 1.8.0。@Writer 记得同步 README。");
  const after = await handoffs();
  expect(after.map(row => [row.kind, row.from_key, row.to_key])).toEqual([
    ["told", "local:a", "local:c"], ["question", "local:a", "local:b"], ["answer", "local:b", "local:a"]]);
  expect(after[1]!.status).toBe("answered");
  const answerLine = await line(after[2]!.line_message_id);
  // Written when queued: nothing claims the asker read it yet.
  expect(answerLine.blocks).toEqual([{ type: "text", text: "Reviewer 回复了 Writer 的提问 · Reviewer answered Writer" }]);
  expect(after[2]!.status).toBe("queued");
  expect(await pending("a")).toEqual([answerLine.id]);
  const answerBody = (await hub.groupHandoffs.deliveryMessage("a", answerLine)).blocks[0];
  expect(answerBody?.type === "text" && answerBody.text).toContain("Reviewer answered the question you asked it with [ask] @Reviewer");
  expect(answerBody?.type === "text" && answerBody.text).toContain("1.8.0");
  expect(await hub.store.db.get("SELECT status FROM group_handoffs WHERE id=?", [after[2]!.id])).toEqual({ status: "admitted" });

  // The asker's turn on the answer returns nothing further on its own.
  await turn("a", answerLine, "好的，已改。");
  expect(await handoffs()).toHaveLength(3);
});

it("records progress without waking anyone and lets a question back replace the automatic answer", async () => {
  const request = await post("@Writer 先做个计划", ["a"]);
  await turn("a", request, "[ask] @Reviewer 帮我看计划");
  const [asked] = await handoffs();
  await turn("b", await line(asked!.line_message_id), "[进度] 正在看，@Writer 稍等");
  expect(await handoffs()).toEqual([expect.objectContaining({ status: "progress" })]);
  expect(await hub.store.db.get("SELECT progress_text FROM group_handoffs")).toEqual({ progress_text: "[进度] 正在看，@Writer 稍等" });
  expect(await pending("a")).toEqual([]);

  const second = await post("@Writer 再来一轮", ["a"]);
  await turn("a", second, "[ask] @Reviewer 第二轮");
  const askedAgain = (await handoffs()).at(-1)!;
  await turn("b", await line(askedAgain.line_message_id), "[ask] @Writer 你说的第二轮指哪一节？");
  const rows = (await handoffs()).filter(row => row.root_message_id === second.id);
  // One wake for the asker: the question back, not a second automatic answer.
  expect(rows.map(row => [row.kind, row.from_key, row.to_key])).toEqual([["question", "local:a", "local:b"], ["question", "local:b", "local:a"]]);
});

it("delivers a deferred answer only once, from the member who owns that question", async () => {
  const root = await post("Get a second opinion", ["a"]);
  await turn("a", root, "[ask] @Reviewer Check the draft");
  const [question] = await hub.store.db.all<{id:string; line_message_id:string}>("SELECT id,line_message_id FROM group_handoffs WHERE kind='question'");
  await turn("b", await line(question!.line_message_id), "[progress] Waiting for the build.");
  await turn("c", await post("Report what you saw", ["c"]), `[answer ${question!.id}] Unrelated report`);
  expect(await handoffs()).toHaveLength(1);
  const result = `[answer ${question!.id}] The build passed.`;
  await turn("b", await post("Report the result", ["b"]), result);
  await turn("b", await post("Repeat the update", ["b"]), result);
  const records = await handoffs();
  expect(records.map(record => [record.kind, record.status, record.root_message_id])).toEqual([
    ["question","answered",root.id], ["answer","queued",root.id],
  ]);
});

it("ignores non-members, self, code, failed or unaccepted turns, withdrawn requests, delegated inputs and parallel posts", async () => {
  const request = await post("@Writer go", ["a"]);
  await turn("a", request, "```\n@Reviewer in code\n```\n> @Tester quoted\n@Writer self, @Outsider not here");
  expect(await handoffs()).toEqual([]);
  expect(await hub.store.db.get("SELECT outcome FROM group_handoff_turns WHERE input_message_id=?", [request.id])).toEqual({ outcome: "none" });

  const stopped = await post("@Writer again", ["a"]);
  await turn("a", stopped, "@Reviewer please", "cancelled");
  expect(await handoffs()).toEqual([]);

  // Membership alone never settles: Reviewer was not addressed by this post.
  const notMine = await post("@Writer only you", ["a"]);
  await hub.store.publishBotMessage("b", { conversationId: room.id, replyTo: notMine.id, blocks: [{ type: "text", text: "@Tester go" }], status: "complete" });
  await hub.groupHandoffs.localTurnSettled("b", notMine.id, { outcome: "completed" });
  expect(await handoffs()).toEqual([]);
  expect(await hub.store.db.get("SELECT 1 FROM group_handoff_turns WHERE input_message_id=? AND speaker_key='local:b'", [notMine.id])).toBeUndefined();

  // A person who withdraws the request ends its chain.
  const withdrawn = await post("@Writer draft", ["a"]);
  await turn("a", withdrawn, "@Reviewer review");
  const [queued] = await handoffs();
  await hub.store.deleteMessages("owner", room.id, { messageIds: [withdrawn.id] });
  await turn("b", await line(queued!.line_message_id), "@Tester test it");
  expect((await handoffs()).map(row => row.to_key)).toEqual(["local:b"]);
  expect(await hub.store.db.get("SELECT outcome FROM group_handoff_turns WHERE input_message_id=?", [queued!.line_message_id])).toEqual({ outcome: "withdrawn" });
  await hub.store.db.run("DELETE FROM group_handoffs");

  // A retired Bot is no longer a member that can be woken.
  await hub.store.db.run("UPDATE bots SET deleted_at=? WHERE id='c'", [Date.now()]);
  const third = await post("@Writer third", ["a"]);
  await turn("a", third, "@Tester run it");
  expect(await handoffs()).toEqual([]);

  // A delegated Bot input is not a person's room request.
  const delegated = await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "bm_delegated", text: "task", attachments: [], mentions: ["a"],
    botSource: { hostId: "host_x", hostName: "x", botId: "other", botName: "Other", requestId: "req_1", hops: 1 } });
  await turn("a", delegated.message, "@Reviewer please");
  expect(await handoffs()).toEqual([]);

  // Parallel replies are independent answers: their @Names route no one.
  await hub.store.db.run("UPDATE bots SET deleted_at=NULL WHERE id='c'");
  const current = await hub.store.groupSettings("owner", room.id);
  await hub.store.updateGroup("owner", room.id, { title: room.title, expectedTitle: room.title, botIds: room.botIds, expectedBotIds: room.botIds,
    policy: { ...current.policy, mode: "parallel" }, expectedRevision: current.revision });
  const broadcast = await post("everyone answer", []);
  expect(await pending("b")).toContain(broadcast.id);
  await turn("b", broadcast, "@Writer you take the rest");
  expect(await handoffs()).toEqual([]);
  expect(await hub.store.db.get("SELECT outcome FROM group_handoff_turns WHERE input_message_id=?", [broadcast.id])).toEqual({ outcome: "not_a_room_request" });
});

it("caps ping-pong per pair and per request with one paused line, and a person's Stop holds the chain", async () => {
  const request = await post("@Writer 和 Reviewer 来回讨论", ["a"]);
  let input: Message = request;
  let speaker = "a";
  for (let i = 0; i < 10; i++) {
    const other = speaker === "a" ? "Reviewer" : "Writer";
    await turn(speaker, input, `@${other} 第 ${i} 轮`);
    const next = (await handoffs()).at(-1);
    if (!next || next.line_message_id === input.id || (await hub.store.db.get("SELECT 1 FROM group_handoff_turns WHERE input_message_id=?", [next.line_message_id]))) break;
    input = await line(next.line_message_id);
    speaker = speaker === "a" ? "b" : "a";
  }
  const rows = await handoffs();
  for (const pair of [["local:a", "local:b"], ["local:b", "local:a"]]) {
    expect(rows.filter(row => row.from_key === pair[0] && row.to_key === pair[1]).length).toBe(GROUP_HANDOFF_MAX_PER_PAIR);
  }
  const notices = await hub.store.db.all("SELECT id FROM messages WHERE author_type='system' AND client_msg_id LIKE 'ghp_%'");
  expect(notices).toHaveLength(1);

  // Stop: a queued woken turn is withdrawn, and the chain wakes no one after it.
  const fresh = await post("@Writer 新任务", ["a"]);
  await turn("a", fresh, "@Reviewer @Tester 请看");
  const queued = (await handoffs()).filter(row => row.root_message_id === fresh.id);
  expect(queued).toHaveLength(2);
  await hub.groupHandoffs.stop([room.id]);
  expect((await handoffs()).filter(row => row.root_message_id === fresh.id).map(row => row.status)).toEqual(["stopped", "stopped"]);
  expect(await pending("b")).not.toContain(queued[0]!.line_message_id);
  const later = await post("@Writer 停止后的新请求", ["a"]);
  await turn("a", later, "@Reviewer 继续");
  expect((await handoffs()).filter(row => row.root_message_id === later.id)).toHaveLength(1);
});

it("asks a remote member through the group-mail question and returns its answer with the remote Bot as source", async () => {
  await hub.store.db.run(
    `INSERT INTO group_session_members(conversation_id,group_id,member_key,kind,host_id,host_name,host_public_key,bot_id,session_id,
      session_title,name_snapshot,avatar_snapshot,engine_snapshot,joined_at,joined_after_seq,history_visibility_json,active)
     VALUES(?,?,?,'remote',?,'Peer host',NULL,'qa','peer_session','Private chat','Remote QA',NULL,'codex',?,0,'{"kind":"none"}',1)`,
    [room.id, room.id, "remote:peer_host:qa", "peer_host", Date.now()]);
  const request = await post("@Writer 写完让 Remote QA 测", ["a"]);
  await turn("a", request, "写完了，[ask] @Remote QA 请跑一遍回归");
  const [asked] = await handoffs();
  expect(asked).toMatchObject({ kind: "question", to_key: "remote:peer_host:qa" });
  expect(asked!.question_id).toBeTruthy();
  const question = await hub.store.db.get<{ source_message_id: string; request_id: string; member_key: string }>(
    "SELECT source_message_id, request_id, member_key FROM group_remote_questions WHERE id=?", [asked!.question_id]);
  expect(question).toMatchObject({ source_message_id: asked!.line_message_id, member_key: "remote:peer_host:qa" });
  const text = await hub.store.db.serial(() => hub.groupHandoffs.remoteQuestionTextInTransaction(asked!.line_message_id, "remote:peer_host:qa"));
  expect(text).toContain("Writer asked you a question with [ask] @Remote QA");

  // The remote member's answer arrives over the verified peer route: a plain
  // @Tester hands off one-way, and the answer returns to the asker.
  const peer = { hostId: "peer_host", hostName: "Peer host", publicKey: "fixture_public_key_0000", url: "https://peer.invalid" };
  await hub.crossHostGroups.handlePeerReply(peer, { requestId: question!.request_id, groupId: room.id, conversationId: room.id, botId: "qa", sessionId: "peer_session", text: "回归通过。@Tester 请补一条 UI 用例" });
  await vi.waitFor(async () => expect(await handoffs()).toHaveLength(3), { timeout: 3000 });
  const rows = await handoffs();
  expect(rows.slice(1).map(row => [row.kind, row.from_key, row.to_key])).toEqual([["asked", "remote:peer_host:qa", "local:c"], ["answer", "remote:peer_host:qa", "local:a"]]);
  expect(rows[0]!.status).toBe("answered");
  const answered = await hub.groupHandoffs.deliveryMessage("a", await line(rows[2]!.line_message_id));
  expect(answered.botSource).toMatchObject({ hostId: "peer_host", hostName: "Peer host", botId: "qa", botName: "Remote QA", hops: 1 });
});

it("applies inside a topic with the topic's own room", async () => {
  const topic = await hub.store.createConversation("owner", [], "Topic", "topic", { parentId: room.id });
  const request = await post("@Writer topic work", ["a"], topic.id);
  await turn("a", request, "@Tester 请看");
  const [asked] = await handoffs();
  expect(asked).toMatchObject({ to_key: "local:c" });
  expect((await line(asked!.line_message_id)).conversationId).toBe(topic.id);
});

type Frame = Record<string, any>;
class Worker {
  frames: Frame[] = [];
  constructor(readonly ws: WebSocket) { ws.on("message", raw => this.frames.push(JSON.parse(raw.toString()))); }
  send(frame: object) { this.ws.send(JSON.stringify({ v: 1, ...frame })); }
  async next(type: string, pred: (f: Frame) => boolean = () => true, ms = 5000) {
    const until = Date.now() + ms;
    for (;;) {
      const i = this.frames.findIndex(f => f.type === type && pred(f));
      if (i >= 0) return this.frames.splice(i, 1)[0]!;
      if (Date.now() > until) throw new Error(`Missing ${type}`);
      await new Promise(r => setTimeout(r, 5));
    }
  }
  async request(method: string, params: unknown) {
    const id = `rq_${randomBytes(6).toString("hex")}`;
    this.send({ type: "instance.request", id, method, params });
    const result = await this.next("instance.result", f => f.id === id);
    expect(result.error).toBeUndefined();
    return result.result;
  }
}

it("runs the chain over the real worker socket: publish + ack asks, the woken worker gets the Hub body as a Bot input, its ack returns the answer", async () => {
  const sockets: WebSocket[] = [];
  try {
    const workers = new Map<string, Worker>();
    for (const botId of ["a", "b"]) {
      const secret = randomBytes(32).toString("base64url");
      await hub.store.db.run("UPDATE bots SET secret_hash=? WHERE id=?", [hashSecret(secret), botId]);
      const ws = new WebSocket(hub.instanceUrl.replace("http", "ws") + "/instance");
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      const worker = new Worker(ws);
      worker.send({ type: "instance.hello", botId, secret, engine: "codex", model: "", effort: "", capabilities: [] });
      await worker.next("instance.ready");
      workers.set(botId, worker);
    }
    const a = workers.get("a")!, b = workers.get("b")!;
    const request = await post("@Writer 写一段，写完交给 Reviewer", ["a"]);
    await a.next("instance.message", f => f.message?.id === request.id);
    await a.request("publish", { conversationId: room.id, replyTo: request.id, blocks: [{ type: "text", text: "写好了，[ask] @Reviewer 请审" }], status: "complete" });
    await a.request("ack", { messageId: request.id, turnOutcome: { outcome: "completed" } });

    const woken = await b.next("instance.message", f => f.message?.authorType === "system");
    expect(woken.message.blocks[0].text).toContain("Writer asked you a question with [ask] @Reviewer");
    expect(woken.message.botSource).toMatchObject({ botId: "a", botName: "Writer", hops: 1 });
    expect(woken.message.blocks[0].text).toContain("写一段，写完交给 Reviewer");
    await b.request("publish", { conversationId: room.id, replyTo: woken.message.id, blocks: [{ type: "text", text: "审过了，没问题" }], status: "complete" });
    await b.request("ack", { messageId: woken.message.id, turnOutcome: { outcome: "completed" } });

    const back = await a.next("instance.message", f => f.message?.authorType === "system");
    expect(back.message.blocks[0].text).toContain("Reviewer answered the question you asked it");
    expect(back.message.blocks[0].text).toContain("审过了，没问题");
  } finally {
    sockets.forEach(socket => socket.terminate());
  }
});
