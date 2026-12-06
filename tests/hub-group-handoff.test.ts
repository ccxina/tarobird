import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hashSecret } from "../src/hub/auth.js";
import { HubGroupDiscussions } from "../src/hub/group-discussions.js";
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

it("tracks a project assignment through progress, a deferred result, review and revision on the original task", async () => {
  const root = await post("Please have Reviewer write a draft and check it.", ["a"]);
  await turn("a", root, "[task] @Reviewer Draft a release note.\n[FYI] @Tester Testing is separate.");
  const initial = (await handoffs()).find(h => h.kind === "question")!;
  await turn("b", await line(initial.line_message_id), "[progress] Writing.");
  await turn("c", await post("Can you report?", ["c"]), `[answer ${initial.id}] not my result`);
  expect(await pending("a")).toEqual([]);
  await turn("b", await post("Finish your draft.", ["b"]), `[answer ${initial.id}] Version one.`);
  const review = (await handoffs()).at(-1)!;
  expect(review.to_key).toBe("local:a");
  await turn("a", await line(review.line_message_id), "[revise] Please include the supported versions.");
  const revision = (await handoffs()).at(-1)!;
  // A worker that labels its immediate delivery can only refer to its current step.
  await turn("b", await line(revision.line_message_id), `[answer ${revision.id}] Version two includes the supported versions.`);
  const final = (await handoffs()).at(-1)!;
  await turn("a", await line(final.line_message_id), "Approved. @Tester appears in the changelog.");
  const steps = (await hub.groupHandoffs.list("owner", room.id)).filter(h => h.task_id);
  expect(steps).toHaveLength(4);
  expect(new Set(steps.map(h => h.task_id))).toEqual(new Set([initial.id]));
  expect(steps.map(h => h.task_stage).sort()).toEqual(["review", "review", "revision", "work"]);
  expect(await pending("c")).toEqual([]);
  const { readGroupWorkItems } = await import("../src/hub/group-work-items.js");
  const items = (await readGroupWorkItems(hub.store, "owner", room.id, {})).sections.flatMap(s => s.items);
  expect(items.filter(item => item.kind === "room" && item.handoffFrom)).toHaveLength(1);
});

it("shows separate project identities when one review stays open and another finishes rework", async () => {
  const { readGroupWorkItems } = await import("../src/hub/group-work-items.js");
  const root = await post("Ask Reviewer and Tester to handle separate deliverables.", ["a"]);
  await turn("a", root, "[task] @Reviewer Draft the release note.\n[task] @Tester Verify the login flow.");
  const [workA, workB] = await handoffs();
  await turn("b", await line(workA!.line_message_id), "First draft.");
  const reviewA = (await handoffs()).at(-1)!;
  await hub.groupHandoffs.deliveryMessage("a", await line(reviewA.line_message_id));
  await turn("c", await line(workB!.line_message_id), "Login succeeded.");
  const reviewB = (await handoffs()).at(-1)!;
  await turn("a", await line(reviewB.line_message_id), "[revise] Check an invalid password.");
  const revisionB = (await handoffs()).at(-1)!;
  const read = async (user: string, memberId?: string) => (await readGroupWorkItems(hub.store, user, room.id, { projectTasks: "1", memberId })).sections
    .flatMap(section => section.items.flatMap(item => item.kind === "project" ? [{ ...item, phase: section.phase }] : []));
  expect(await read("owner")).toEqual(expect.arrayContaining([
    expect.objectContaining({
      id: workA!.id, brief: "Draft the release note.", phase: "running", stage: "review", status: "reviewing",
      lead: { key: "local:a", name: "Writer" }, worker: { key: "local:b", name: "Reviewer" }, latestMessageId: reviewA.line_message_id, revision: 0,
    }),
    expect.objectContaining({
      id: workB!.id, phase: "running", stage: "revision", status: "revision_requested", revision: 1,
      lead: { key: "local:a", name: "Writer" }, worker: { key: "local:c", name: "Tester" }, latestMessageId: revisionB.line_message_id,
    }),
  ]));
  await turn("c", await line(revisionB.line_message_id), "Invalid credentials are rejected.");
  const finalB = (await handoffs()).at(-1)!;
  await turn("a", await line(finalB.line_message_id), "Accepted.");
  const projects = await read("owner");
  expect(projects).toHaveLength(2);
  const b = projects.find(item => item.id === workB!.id);
  expect(b).toMatchObject({ stage: "review", status: "done", phase: "closed", revision: 1 });
  expect(await line(b!.replyMessageId!)).toMatchObject({ blocks: [{ type: "text", text: "Accepted." }] });
  expect(projects.find(item => item.id === workA!.id)).toMatchObject({ stage: "review", status: "reviewing", phase: "running" });
  expect((await read("owner", "local:c")).map(item => item.id)).toEqual([workB!.id]);

  await hub.store.db.run("INSERT INTO users(id,name,role) VALUES('reader','Reader','member')");
  await hub.store.db.run("INSERT INTO conversation_members VALUES(?,'user','reader',0)", [room.id]);
  expect(await read("reader")).toHaveLength(2);
  await hub.store.db.run("INSERT INTO message_deletions VALUES('reader',?,1)", [b!.replyMessageId]);
  expect((await read("reader")).find(item => item.id === workB!.id)?.replyMessageId).toBeUndefined();
  await hub.store.db.run("INSERT INTO message_deletions VALUES('reader',?,1)", [root.id]);
  expect(await read("reader")).toEqual([]);
  expect(await read("owner")).toHaveLength(2);
});

it("resumes only the paused local review quoted by its original requester", async () => {
  await post("Topic criterion", []);
  const root = await post("Coordinate two tasks", ["a"]);
  await turn("a", root, "[task] @Reviewer Document the release.\n[task] @Tester Check compatibility.");
  const [workA, workB] = await handoffs();
  await turn("b", await line(workA!.line_message_id), "SUBMISSION-A");
  const reviewA = (await handoffs()).at(-1)!;
  await turn("a", await line(reviewA.line_message_id), "[progress] Hold review A");
  const progress = (await hub.store.db.get<{ id: string }>("SELECT id FROM messages WHERE reply_to=?", [reviewA.line_message_id]))!;
  await turn("c", await line(workB!.line_message_id), "SUBMISSION-B");
  const reviewB = (await handoffs()).at(-1)!;
  await turn("a", await line(reviewB.line_message_id), "[progress] Hold review B");
  const ordinary = await post("How are the other preparations?", ["a"]);
  const bind = (message: Message, bot = "a") => hub.crossHostGroups.localDispatchBinding(bot, message, room, true, true);
  expect(await bind(ordinary)).not.toMatchObject({ groupSession: { taskId: expect.any(String) } });
  await turn("a", ordinary, "Looks good.");

  const send = (clientMsgId: string, mentions = ["a"]) => hub.store.sendMessage("owner", {
    conversationId: room.id, clientMsgId, text: "Continue this review.", attachments: [], replyTo: progress.id, mentions,
  });
  const withoutTarget = (await send("record-only", [])).message;
  expect(withoutTarget.groupRecipientKeys).toEqual([]);
  const resume = (await send("resume-a")).message;
  expect(await bind(resume)).toMatchObject({ blocked: false, groupSession: { taskId: workA!.id, contextMessages: [expect.objectContaining({ text: "Topic criterion" })] } });
  const delivered = await hub.groupHandoffs.deliveryMessage("a", resume);
  const text = delivered.blocks[0];
  expect(text).toMatchObject({ text: expect.stringContaining("SUBMISSION-A") });
  expect(text).toMatchObject({ text: expect.stringContaining(`[answer ${reviewA.id}]`) });
  expect(text).not.toMatchObject({ text: expect.stringContaining("SUBMISSION-B") });
  expect(await send("resume-a")).toMatchObject({ duplicate: true, message: { id: resume.id } });
  await expect(send("double-click")).rejects.toThrow("group_review_resume_pending");
  await turn("a", resume, `[answer ${reviewB.id}] Wrong review.`);
  expect((await handoffs()).slice(-2).map(row => row.status)).toEqual(["progress", "progress"]);

  const prose = (await send("plain-reply")).message;
  await turn("a", prose, "I said it was complete in chat.");
  expect((await handoffs()).slice(-2).map(row => row.status)).toEqual(["progress", "progress"]);
  const finalInput = (await send("finish-a")).message;
  await turn("a", finalInput, `[answer ${reviewA.id}] Accepted draft A.`);
  const closed = await handoffs();
  expect(closed.slice(-2).map(row => row.status)).toEqual(["answered", "progress"]);
  const { readGroupWorkItems } = await import("../src/hub/group-work-items.js");
  const items = (await readGroupWorkItems(hub.store, "owner", room.id, { projectTasks: "1" })).sections.flatMap(section => section.items);
  expect(items.find(item => item.kind === "project" && item.id === workA!.id)).toMatchObject({ status: "done" });
  expect(items.find(item => item.kind === "project" && item.id === workB!.id)).toMatchObject({ status: "progress" });
  expect(items.some(item => item.kind === "room" && item.sourceMessageId === finalInput.id)).toBe(false);
  await expect(send("already-closed")).rejects.toThrow("group_review_not_paused");
  await hub.groupHandoffs.localTurnSettled("a", finalInput.id, { outcome: "completed" });
  expect(await handoffs()).toEqual(closed);
});

it.each(["legacy", "none", "recent", "all"] as const)("provides only the authorized project brief to a %s local reviewer", async binding => {
  const publicPost = (text: string, replyTo?: string) => hub.store.sendMessage("owner", {
    conversationId: room.id, clientMsgId: `brief_${++seq}`, text, mentions: [], attachments: [], replyTo,
  }).then(result => result.message);
  await publicPost("Older note before the reviewer joined.");
  await publicPost("Recent note before the reviewer joined.");
  const beforeJoin = await hub.store.publishBotMessage("c", {
    conversationId: room.id, status: "complete", blocks: [{ type: "text", text: "Pre-join Bot output, even when shared." }],
  });
  if (binding !== "legacy") {
    await hub.crossHostGroups.addMember("owner", room.id, {
      botId: "a", historyVisibility: binding === "recent" ? { kind: "recent", count: 2 } : { kind: binding },
    });
    if (binding !== "none") {
      // The dedicated task session does not inherit the ordinary session's
      // transcript, even after the authorized history was delivered there.
      const member = (await hub.crossHostGroups.getState("owner", room.id, false)).members.find(member => member.botId === "a")!;
      await hub.crossHostGroups.markLocalHistoryBackfilled(room.id, member.memberKey, member.sessionId);
    }
  } else {
    const boundary = await hub.store.db.get<{ seq: number }>("SELECT first_seq AS seq FROM message_activity WHERE message_id=?", [beforeJoin.id]);
    await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [`group-room-joined:${room.id}:a`, String(boundary!.seq)]);
  }
  const approved = await publicPost("Public requirement: all routes need a regression.");
  const hidden = await publicPost("Hidden requirement.");
  await hub.store.db.run("INSERT INTO message_deletions VALUES('owner',?,1)", [hidden.id]);
  if (binding === "legacy") {
    const discussions = new HubGroupDiscussions(hub.store, { workerCapable: () => undefined, stop: async () => ({ stopped: true }) });
    const changeMode = async (mode: "mentions" | "independent") => {
      const current = await hub.store.groupSettings("owner", room.id);
      await hub.store.updateGroup("owner", room.id, {
        title: room.title, expectedTitle: room.title, botIds: room.botIds, expectedBotIds: room.botIds,
        policy: { ...current.policy, mode }, expectedRevision: current.revision,
      });
      return hub.store.groupSettings("owner", room.id);
    };
    const settings = await changeMode("independent");
    const { run } = await discussions.start("owner", room.id, {
      requestId: "independent_before_review", revision: settings.revision, text: "Previous independent exercise.",
    });
    const step = run!.steps.find(step => step.botId === "c")!;
    const blind = await hub.store.publishBotMessage("c", { conversationId: room.id, replyTo: step.inputMessageId!, status: "complete",
      blocks: [{ type: "text", text: "Sealed blind answer." }],
    });
    await discussions.endActiveForGroup(room.id, "owner");
    await expect(hub.store.messageForBot("a", blind.id)).rejects.toThrow("group_discussion_sealed");
    await changeMode("mentions");
  }
  await post("Other reviewer instructions.", ["c"]);
  await hub.store.publishBotMessage("c", { conversationId: room.id, status: "complete", blocks: [{ type: "text", text: "Unrelated review output." }] });
  const other = await hub.store.createConversation("owner", [], "Other topic", "other_topic", { parentId: room.id });
  await post("Other topic's criterion.", [], other.id);
  const root = await post("Ask Reviewer for a release note.", ["a"]);
  // The ordinary kickoff has already been delivered and acknowledged when the
  // dedicated review begins. Its session has no access to the kickoff's memory.
  await turn("a", root, "[task] @Reviewer Draft the note.");
  const work = (await handoffs())[0]!;
  await publicPost("Task clarification: cover the old client.", root.id);
  await publicPost("Unrelated discussion after assignment.");
  await publicPost("Unrelated reply to a different message.", approved.id);
  await turn("b", await line(work.line_message_id), "Draft A.");
  const review = (await handoffs()).at(-1)!;
  const reviewMessage = await line(review.line_message_id);
  await publicPost("An update that arrived after this review started.", root.id);
  const preflight = () => hub.crossHostGroups.localDispatchBinding("a", reviewMessage, room, true, true);
  const result = await preflight();
  expect(result).toMatchObject({ blocked: false, groupSession: { taskId: work.id } });
  if (result.blocked) throw new Error("Review delivery was blocked");
  expect(result.groupSession?.contextMessages?.map(entry => entry.text)).toEqual([
    ...(binding === "all" ? ["Older note before the reviewer joined."] : []),
    ...(binding === "all" || binding === "recent" ? ["Recent note before the reviewer joined."] : []),
    "Public requirement: all routes need a regression.", "Task clarification: cover the old client.",
  ]);
  expect("historyIncluded" in result).toBe(false);
  await hub.store.db.run("DELETE FROM message_activity WHERE message_id=?", [reviewMessage.id]);
  expect(await preflight()).toMatchObject({ blocked: false, groupSession: { taskId: work.id } });
  const missingBoundary = await preflight();
  expect(!missingBoundary.blocked && missingBoundary.groupSession?.contextMessages).toBeUndefined();
  await hub.store.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='user' AND member_id='owner'", [room.id]);
  expect(await preflight()).toEqual({ blocked: true });
});

it("keeps link-bearing notes in a review brief when their previews arrive later", async () => {
  const publicPost = (text: string, replyTo?: string) => hub.store.sendMessage("owner", {
    conversationId: room.id, clientMsgId: `preview_${++seq}`, text, mentions: [], attachments: [], replyTo,
  }).then(result => result.message);
  const preview = (message: { id: string; previewUrl?: string | null }) => hub.store.setLinkPreview(message.id, {
    url: message.previewUrl ?? "", status: "ready", title: "Spec", siteName: "Example", description: "",
  } as never);
  const granted = await publicPost("Before joining: follow https://example.com/history for every route.");
  await hub.crossHostGroups.addMember("owner", room.id, { botId: "a", historyVisibility: { kind: "all" } });
  const current = await publicPost("Public requirement: follow https://example.com/spec too.");
  await publicPost("Public requirement: keep the old client working.");
  const root = await post("Ask Reviewer for a release note.", ["a"]);
  // The Hub fetches previews after a post is stored; a slow fetch lands
  // after the request, and even after the review starts.
  await preview(granted);
  await preview(current);
  await turn("a", root, "[task] @Reviewer Draft the note.");
  const work = (await handoffs())[0]!;
  const supplement = await publicPost("Task clarification: see https://example.com/old-client.", root.id);
  await turn("b", await line(work.line_message_id), "Draft A.");
  const reviewMessage = await line((await handoffs()).at(-1)!.line_message_id);
  await preview(supplement);
  const result = await hub.crossHostGroups.localDispatchBinding("a", reviewMessage, room, true, true);
  if (result.blocked) throw new Error("Review delivery was blocked");
  expect(result.groupSession?.contextMessages?.map(entry => entry.text)).toEqual([
    "Before joining: follow https://example.com/history for every route.",
    "Public requirement: follow https://example.com/spec too.",
    "Public requirement: keep the old client working.",
    "Task clarification: see https://example.com/old-client.",
  ]);
});

it("closes for the public review and leaves incomplete wrapped feedback unapproved", async () => {
  const { readGroupWorkItems } = await import("../src/hub/group-work-items.js");
  const root = await post("Review two changes.", ["a"]);
  await turn("a", root, "[task] @Tester Check login.\n[task] @Reviewer Check logout.");
  const [accepted, incomplete] = await handoffs();
  await turn("c", await line(accepted!.line_message_id), "Login verified.");
  const acceptedReview = (await handoffs()).at(-1)!;
  await turn("a", await line(acceptedReview.line_message_id), "<creative_writing_mode>\n[revise] Internal example.\n</creative_writing_mode>Approved.\n> [revise] Quoted example.");
  await turn("b", await line(incomplete!.line_message_id), "Logout verified.");
  const incompleteReview = (await handoffs()).at(-1)!;
  await turn("a", await line(incompleteReview.line_message_id), "<creative_writing_mode>Private reasoning.</creative_writing_mode>[revise]");
  const projects = (await readGroupWorkItems(hub.store, "owner", room.id, { projectTasks: "1" })).sections
    .flatMap(section => section.items.filter(item => item.kind === "project"));
  expect(projects.find(item => item.id === accepted!.id)).toMatchObject({ stage: "review", status: "done", revision: 0 });
  expect(projects.find(item => item.id === incomplete!.id)).toMatchObject({ stage: "review", status: "failed", revision: 0 });
  expect(await handoffs()).toHaveLength(4);
  const reviewReply = await hub.store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE reply_to=? AND author_type='bot'", [acceptedReview.line_message_id]);
  expect(JSON.parse(reviewReply!.blocks_json)[0].text).toBe("<creative_writing_mode>\n[revise] Internal example.\n</creative_writing_mode>Approved.\n> [revise] Quoted example.");
});

it("keeps two separately requested tasks for one worker distinct and suppresses repeated mentions after dispatch", async () => {
  const root = await post("Assign two independent checks.", ["a"]);
  await hub.store.db.run("UPDATE deliveries SET dispatched=1 WHERE message_id=? AND bot_id='a'", [root.id]);
  const base = {conversationId: room.id, inputId: root.id, speakerKey: "local:a", toKey: "local:b"};
  const first = await hub.groupHandoffs.assign({ ...base, text: "Check one.", requestId: "check-one" });
  const second = await hub.groupHandoffs.assign({ ...base, text: "Check two.", requestId: "check-two" });
  expect(first.taskId).not.toBe(second.taskId);
  await turn("a", root, "I've assigned the drafts.\n[task] @Reviewer Check one.");
  expect(await pending("b")).toHaveLength(2);
  const [one,two] = await handoffs();
  await turn("b", await line(one!.line_message_id), `[answer ${two!.id}] Wrong task.`);
  expect(await pending("a")).toHaveLength(0);
  await hub.groupHandoffs.stop([room.id]);
  await turn("b", await line(two!.line_message_id), "Result after Stop.");
  expect(await pending("a")).toHaveLength(0);
});

it("routes separate inline tasks to one worker and treats the rest of each brief as work, not recipients", async () => {
  const root = await post("Have Reviewer write and verify two independent things.", ["a"]);
  await turn("a", root, [
    "[task] @Reviewer Compare the output with @Tester.",
    "[任务] @Reviewer Check the version.",
    "[任务] @Reviewer Check the version.",
  ].join("\n"));
  expect(await pending("b")).toHaveLength(2);
  expect(await pending("c")).toHaveLength(0);
  const tasks = await hub.store.db.all<{ brief: string }>("SELECT brief FROM group_project_tasks WHERE input_id=?", [root.id]);
  expect(tasks.map(task => task.brief).sort()).toEqual(["Check the version.", "Compare the output with @Tester."]);
});

it("returns every submitted task and allows three revisions on that task even if its worker has other assignments", async () => {
  const root = await post("Ask Reviewer for separate deliverables.", ["a"]);
  await turn("a", root, Array.from({ length: 7 }, (_, i) => `[task] @Reviewer Deliver item ${i + 1}.`).join("\n"));
  const assigned = await handoffs();
  expect(assigned).toHaveLength(7);
  for (const job of assigned) await turn("b", await line(job.line_message_id), "Draft delivered.");
  expect(await pending("a")).toHaveLength(7);
  let review = (await handoffs()).at(-1)!;
  for (const changes of ["审阅完毕。\n【返工】改短标题", "[返工]补上测试", "<refusal>[revise]Verify the numbers</refusal>"]) {
    await turn("a", await line(review.line_message_id), changes);
    const revision = (await handoffs()).at(-1)!;
    expect(revision.to_key).toBe("local:b");
    await turn("b", await line(revision.line_message_id), "Here is the updated result.");
    review = (await handoffs()).at(-1)!;
    expect(review.to_key).toBe("local:a");
  }
  await turn("a", await line(review.line_message_id), "[revise] One more change.");
  expect((await handoffs()).at(-1)).toMatchObject({ id: review.id, status: "stopped" });
  expect(await pending("b")).toHaveLength(0);
});

it("caps new assignments per post without spending any review slots or counting cancelled work as complete", async () => {
  const root = await post("Assign the batch.", ["a"]);
  await turn("a", root, Array.from({ length: 13 }, (_, i) => `[task] @Reviewer Item ${i}.`).join("\n"));
  const jobs = await handoffs();
  expect(jobs).toHaveLength(12);
  await turn("b", await line(jobs[0]!.line_message_id), "", "cancelled");
  expect((await handoffs())[0]).toMatchObject({ id: jobs[0]!.id, status: "stopped" });
  expect(await pending("a")).toHaveLength(0);
});
