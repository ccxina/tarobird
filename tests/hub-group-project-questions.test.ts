import { GROUP_QUESTION_WAIT_MS, HubGroupHandoffs } from "../src/hub/group-handoffs.js";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../src/client-protocol/index.js";
import { HubPromptQueue } from "../src/hub/prompt-queue.js";
import { HubServer } from "../src/hub/server.js";

let directory: string;
let hub: HubServer;
let queue: HubPromptQueue;
let room: Conversation;
let postNumber: number;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "group-project-questions-"));
  hub = await HubServer.start({ stateDir: directory });
  queue = new HubPromptQueue(hub.store);
  for (const bot of ["lead", "worker1", "worker2"]) {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [bot, bot, "fixture"]);
  }
  room = await hub.store.createConversation("owner", ["lead", "worker1", "worker2"], "File exchange", "exchange", { type: "group" });
  postNumber = 0;
});

afterEach(async () => {
  await hub.close();
  await rm(directory, { recursive: true, force: true });
});

const handoffs = () => hub.groupHandoffs.list("owner", room.id);
const post = (text: string, to: string) => hub.store.sendMessage("owner", {
  conversationId: room.id, clientMsgId: `post_${++postNumber}`, text, attachments: [], mentions: [to],
});
const claim = (bot: string) => queue.claim(bot, false, false, () => true, true, true, true, undefined, true);
const bind = (bot: string, input: Message) => hub.crossHostGroups.localDispatchBinding(bot, input, room, true, true);
const textOf = (message: Message) => message.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");

async function take(bot: string, messageId?: string): Promise<Message> {
  const claimed = await claim(bot);
  expect(claimed, `${bot} should have one delivery`).toHaveLength(1);
  if (messageId) expect(claimed[0]!.id).toBe(messageId);
  return claimed[0]!;
}

async function settle(bot: string, input: Message) {
  await hub.store.acknowledgeDelivery(bot, input.id);
  await hub.groupHandoffs.localTurnSettled(bot, input.id, { outcome: "completed" });
}

async function turn(bot: string, input: Message, text: string) {
  await hub.store.publishBotMessage(bot, {
    conversationId: input.conversationId, replyTo: input.id, blocks: [{ type: "text", text }], status: "complete",
  });
  await settle(bot, input);
}

it.each(["groups assign", "inline [task]"] as const)("exchanges both workers' file contents through project questions after %s", async entry => {
  const { message: request } = await post("Write one expression to your own file, ask your peer for theirs, append the answer, then report the completed file.", "lead");
  const lead = await take("lead", request.id);
  const workers = [
    { bot: "worker1", peer: "worker2", own: "7+5=12", incoming: "5+6=11" },
    { bot: "worker2", peer: "worker1", own: "5+6=11", incoming: "7+5=12" },
  ].map(worker => ({ ...worker, brief: `Exchange arithmetic with @${worker.peer} using group messages only.`, file: path.join(directory, worker.bot, "math.txt") }));
  const assigned = new Map<string, string>();
  if (entry === "groups assign") {
    for (const worker of workers) {
      const receipt = await hub.groupAssign.assign("lead", {
        contextMessage: lead.id, to: worker.bot, text: worker.brief, requestId: `assign-${worker.bot}`,
      }, async () => {});
      assigned.set(worker.bot, receipt.taskId);
    }
    await turn("lead", lead, "Both tasks are assigned.");
  } else {
    await turn("lead", lead, workers.map(worker => `[task] @${worker.bot} ${worker.brief}`).join("\n"));
  }

  const assignments = await handoffs();
  expect(assignments).toHaveLength(2);
  const work = [];
  for (const worker of workers) {
    const assignment = assignments.find(row => row.to_key === `local:${worker.bot}` && row.task_stage === "work");
    expect(assignment).toBeDefined();
    if (entry === "groups assign") expect(assignment!.task_id).toBe(assigned.get(worker.bot));
    const input = await take(worker.bot, assignment!.line_message_id);
    const binding = await bind(worker.bot, input);
    expect(binding).toMatchObject({ blocked: false, groupSession: { taskId: assignment!.task_id, sessionId: expect.any(String) } });
    const sessionId = !binding.blocked ? binding.groupSession!.sessionId : undefined;
    await mkdir(path.dirname(worker.file));
    await writeFile(worker.file, worker.own + "\n");
    work.push({ ...worker, assignment: assignment!, input, sessionId });
  }

  for (const worker of work) {
    await turn(worker.bot, worker.input, `[ask] @${worker.peer} What expression did you write?`);
    await hub.groupHandoffs.localTurnSettled(worker.bot, worker.input.id, { outcome: "completed" });
  }
  const readAsks = (rows: typeof assignments) => rows.filter(row => row.kind === "question" && row.from_key !== "local:lead");
  const asks = readAsks(await handoffs());
  expect(asks).toHaveLength(2);
  expect((await handoffs()).filter(row => row.task_stage === "review")).toEqual([]);
  expect(await claim("lead")).toEqual([]);

  const questions = [];
  for (const worker of work) {
    const ask = asks.find(row => row.to_key === `local:${worker.bot}`);
    expect(ask).toMatchObject({ from_key: `local:${worker.peer}`, status: "queued", root_message_id: request.id });
    const question = await take(worker.bot, ask!.line_message_id);
    const delivered = await hub.groupHandoffs.deliveryMessage(worker.bot, question);
    expect(delivered.botSource).toMatchObject({ botId: worker.peer });
    expect(textOf(delivered)).toContain("What expression did you write?");
    questions.push({ worker, question });
  }
  for (const { worker, question } of questions) {
    const ownLine = (await readFile(worker.file, "utf8")).trim();
    await turn(worker.bot, question, ownLine);
    await hub.groupHandoffs.localTurnSettled(worker.bot, question.id, { outcome: "completed" });
  }

  const answered = await handoffs();
  expect(answered.filter(row => row.task_stage === "review")).toEqual([]);
  expect(answered.filter(row => row.kind === "answer")).toHaveLength(2);
  expect(readAsks(answered).map(row => row.status)).toEqual(["answered", "answered"]);
  expect(await claim("lead")).toEqual([]);

  for (const worker of work) {
    const answer = answered.find(row => row.kind === "answer" && row.to_key === `local:${worker.bot}`);
    expect(answer).toMatchObject({ from_key: `local:${worker.peer}`, task_id: worker.assignment.task_id, task_stage: "work" });
    expect(await hub.store.db.get("SELECT task_id,stage FROM group_project_task_steps WHERE handoff_id=?", [answer!.id]))
      .toEqual({ task_id: worker.assignment.task_id, stage: "work" });
    const input = await take(worker.bot, answer!.line_message_id);
    expect(await bind(worker.bot, input)).toMatchObject({
      blocked: false, groupSession: { taskId: worker.assignment.task_id, sessionId: worker.sessionId },
    });
    const delivered = await hub.groupHandoffs.deliveryMessage(worker.bot, input);
    expect(delivered.botSource).toMatchObject({ botId: worker.peer });
    const received = textOf(delivered).match(/\b\d+\+\d+=\d+\b/u)?.[0];
    expect(received).toBe(worker.incoming);
    await appendFile(worker.file, received + "\n");
    const completed = await readFile(worker.file, "utf8");
    expect(completed).toBe(`${worker.own}\n${worker.incoming}\n`);
    await turn(worker.bot, input, `math.txt has two lines:\n${completed}Exchanged with @${worker.peer}.`);
    await hub.groupHandoffs.localTurnSettled(worker.bot, input.id, { outcome: "completed" });
  }

  const reviews = (await handoffs()).filter(row => row.task_stage === "review");
  expect(reviews).toHaveLength(2);
  expect(new Set(reviews.map(row => row.task_id))).toEqual(new Set(work.map(worker => worker.assignment.task_id)));
  const reviewInputs = await claim("lead");
  expect(reviewInputs).toHaveLength(2);
  for (const worker of work) {
    const review = reviews.find(row => row.task_id === worker.assignment.task_id);
    expect(review).toMatchObject({ from_key: `local:${worker.bot}`, to_key: "local:lead", status: "queued" });
    const input = reviewInputs.find(message => message.id === review!.line_message_id);
    expect(input).toBeDefined();
    const delivered = await hub.groupHandoffs.deliveryMessage("lead", input!);
    expect(textOf(delivered)).toContain(JSON.stringify(`math.txt has two lines:\n${worker.own}\n${worker.incoming}\nExchanged with @${worker.peer}.`));
    await turn("lead", input!, "Accepted the two-line file.");
    expect(await claim(worker.bot)).toEqual([]);
  }
  expect(await hub.store.db.get("SELECT COUNT(*) AS count FROM group_project_tasks")).toEqual({ count: 2 });
});

it("continues the original local task when a remote peer answers its question", async () => {
  const peer = { hostId: "peer_host", hostName: "Peer host", publicKey: "fixture_public_key_0000", url: "https://peer.invalid" };
  const memberKey = "remote:peer_host:qa";
  await hub.store.db.run(
    `INSERT INTO group_session_members(conversation_id,group_id,member_key,kind,host_id,host_name,host_public_key,bot_id,session_id,
      session_title,name_snapshot,avatar_snapshot,engine_snapshot,joined_at,joined_after_seq,history_visibility_json,active)
     VALUES(?,?,?,'remote',?,'Peer host',NULL,'qa','peer_session','Private chat','Remote QA',NULL,'codex',?,0,'{"kind":"none"}',1)`,
    [room.id, room.id, memberKey, peer.hostId, Date.now()]);
  await post("Get the release check from QA and report it.", "lead");
  await turn("lead", await take("lead"), "[task] @worker1 Obtain the QA result.");
  const [work] = await handoffs();
  await turn("worker1", await take("worker1", work!.line_message_id), "[ask] @Remote QA Did the release check pass?");
  const question = (await handoffs()).find(row => row.from_key === "local:worker1" && row.to_key === memberKey);
  expect(question).toMatchObject({ kind: "question", question_id: expect.any(String) });
  expect(await claim("lead")).toEqual([]);
  const remoteQuestion = await hub.store.db.get<{ request_id: string }>(
    "SELECT request_id FROM group_remote_questions WHERE id=? AND source_message_id=? AND member_key=?",
    [question!.question_id, question!.line_message_id, memberKey]);
  expect(remoteQuestion).toBeDefined();
  const questionText = await hub.store.db.serial(() => hub.groupHandoffs.remoteQuestionTextInTransaction(question!.line_message_id, memberKey));
  expect(questionText).toContain("Did the release check pass?");

  const reply = {
    requestId: remoteQuestion!.request_id, groupId: room.id, conversationId: room.id,
    botId: "qa", sessionId: "peer_session", text: "The release check passed.",
  };
  await hub.crossHostGroups.handlePeerReply(peer, reply);
  await vi.waitFor(async () => {
    expect((await handoffs()).filter(row => row.kind === "answer")).toHaveLength(1);
  }, { timeout: 3000 });
  await hub.crossHostGroups.handlePeerReply(peer, reply);
  const answers = (await handoffs()).filter(row => row.kind === "answer");
  expect(answers).toEqual([expect.objectContaining({ from_key: memberKey, to_key: "local:worker1", task_id: work!.task_id, task_stage: "work" })]);
  const input = await take("worker1", answers[0]!.line_message_id);
  expect(await bind("worker1", input)).toMatchObject({ blocked: false, groupSession: { taskId: work!.task_id } });
  const delivered = await hub.groupHandoffs.deliveryMessage("worker1", input);
  expect(delivered.botSource).toMatchObject({ hostId: peer.hostId, botId: "qa" });
  expect(textOf(delivered)).toContain(reply.text);
  await turn("worker1", input, "QA confirmed the release check passed.");
  expect((await handoffs()).filter(row => row.task_stage === "review")).toEqual([
    expect.objectContaining({ task_id: work!.task_id, to_key: "local:lead" }),
  ]);
});

it("uses the final edited question and resumes the same revision after a deferred answer", async () => {
  await post("Prepare a release note and verify its supported version.", "lead");
  await turn("lead", await take("lead"), "[task] @worker1 Prepare the release note.");
  const [work] = await handoffs();
  await turn("worker1", await take("worker1", work!.line_message_id), "Draft release note.");
  const review = (await handoffs()).find(row => row.task_stage === "review");
  await turn("lead", await take("lead", review!.line_message_id), "[revise] Confirm the supported version.");
  const revision = (await handoffs()).find(row => row.task_stage === "revision");
  const revisionInput = await take("worker1", revision!.line_message_id);

  const streaming = await hub.store.publishBotMessage("worker1", {
    conversationId: room.id, replyTo: revisionInput.id,
    blocks: [{ type: "text", text: "[ask] @lead Is 1.7 supported?" }], status: "streaming",
  });
  await hub.store.publishBotMessage("worker1", {
    conversationId: room.id, id: streaming.id, version: streaming.version + 1,
    blocks: [{ type: "text", text: "[ask] @worker2 Which version is supported?" }], status: "complete",
  });
  await settle("worker1", revisionInput);
  await hub.groupHandoffs.localTurnSettled("worker1", revisionInput.id, { outcome: "completed" });
  const question = (await handoffs()).find(row => row.from_key === "local:worker1" && row.kind === "question");
  expect(question).toMatchObject({ to_key: "local:worker2", status: "queued" });
  expect(await claim("lead")).toEqual([]);
  const questionInput = await take("worker2", question!.line_message_id);
  const questionText = textOf(await hub.groupHandoffs.deliveryMessage("worker2", questionInput));
  expect(questionText).toContain("Which version is supported?");
  expect(questionText).not.toContain("Is 1.7 supported?");
  await turn("worker2", questionInput, "[progress] Checking the release manifest.");
  expect((await handoffs()).find(row => row.id === question!.id)).toMatchObject({ status: "progress" });
  expect(await claim("worker1")).toEqual([]);
  expect(await claim("lead")).toEqual([]);

  const answer = `[answer ${question!.id}] The supported version is 1.8.`;
  for (const request of ["Send your verification update.", "Repeat your verification update."]) {
    const { message } = await post(request, "worker2");
    await turn("worker2", await take("worker2", message.id), answer);
  }
  const rows = await handoffs();
  expect(rows.filter(row => row.task_stage === "review")).toHaveLength(1);
  const continuations = rows.filter(row => row.kind === "answer" && row.to_key === "local:worker1");
  expect(continuations).toEqual([expect.objectContaining({ task_id: work!.task_id, task_stage: "revision" })]);
  const input = await take("worker1", continuations[0]!.line_message_id);
  expect(await bind("worker1", input)).toMatchObject({ blocked: false, groupSession: { taskId: work!.task_id } });
  expect(textOf(await hub.groupHandoffs.deliveryMessage("worker1", input))).toContain("The supported version is 1.8.");
  await turn("worker1", input, "Revised release note supports 1.8.");
  expect((await handoffs()).filter(row => row.task_stage === "review" && row.status === "queued")).toEqual([
    expect.objectContaining({ task_id: work!.task_id, to_key: "local:lead" }),
  ]);
  expect(await claim("worker1")).toEqual([]);
});

async function askInTask(text = "[ask] @worker2 Check this value.") {
  await post("Compare the results.", "lead");
  await turn("lead", await take("lead"), "[task] @worker1 Check the calculation.");
  const work = (await handoffs())[0]!;
  await turn("worker1", await take("worker1"), text);
  return { work, question: (await handoffs()).find(row => row.to_key === "local:worker2")! };
}

async function items() {
  const { readGroupWorkItems } = await import("../src/hub/group-work-items.js");
  return (await readGroupWorkItems(hub.store, "owner", room.id, { projectTasks: "1" })).sections.flatMap(section => section.items);
}

it("shows the wait and actual delivery in Items, times out once and leaves a late reply in the room", async () => {
  const { work, question } = await askInTask();
  const state = async () => (await items()).find(item => item.kind === "room" && item.sourceMessageId === question.line_message_id);
  expect(await state()).toMatchObject({ handoffKind: "question", handoffFrom: "worker1", memberName: "worker2", status: "queued" });
  expect((await items()).find(item => item.kind === "project")).toMatchObject({ id: work.task_id, status: "progress" });
  const waiting = await take("worker2");
  expect(textOf(waiting)).toContain("worker1 is waiting for worker2");
  await hub.groupHandoffs.deliveryMessage("worker2", waiting);
  expect(await state()).toMatchObject({ status: "delivered" });
  const future = Date.now() + GROUP_QUESTION_WAIT_MS + 1;
  await Promise.all([hub.groupHandoffs.sweepQuestions(future), hub.groupHandoffs.sweepQuestions(future)]);
  expect(await state()).toMatchObject({ status: "failed" });
  const resume = await take("worker1");
  expect(textOf(resume)).toContain("worker1 timed out waiting for worker2");
  const prompt = await hub.groupHandoffs.deliveryMessage("worker1", resume);
  expect(textOf(prompt)).toContain("Timed out waiting for a reply");
  expect(prompt.botSource?.botId).not.toBe("worker2");
  expect(await bind("worker1", resume)).toMatchObject({ groupSession: { taskId: work.task_id } });
  await turn("worker2", waiting, "[ask] @lead Here is the late answer.");
  await hub.groupHandoffs.sweepQuestions(future);
  expect(await state()).toMatchObject({ status: "failed" });
  expect(await handoffs()).toHaveLength(3);
  expect(await claim("lead")).toEqual([]);
  await turn("worker1", resume, "I could not verify this value.");
  expect((await handoffs())[0]).toMatchObject({ task_id: work.task_id, task_stage: "review" });
});

it("retries only the dispatch signal of an unclaimed question once, survives restart and respects a stopped asker", async () => {
  const { question } = await askInTask();
  await hub.close();
  hub = await HubServer.start({ stateDir: directory });
  queue = new HubPromptQueue(hub.store);
  const halfway = Date.now() + GROUP_QUESTION_WAIT_MS / 2 + 1;
  const dispatch = vi.fn();
  const sweeper = new HubGroupHandoffs(hub.store, {
    dispatch, deliverRemote: async () => [], source: async () => ({ hostId: "test", hostName: "test" }),
  });
  await Promise.all([sweeper.sweepQuestions(halfway), sweeper.sweepQuestions(halfway)]);
  expect(dispatch.mock.calls).toEqual([["worker2"]]);
  expect(await handoffs()).toHaveLength(2);
  await sweeper.stop([room.id], "local:worker1");
  await sweeper.sweepQuestions(halfway);
  await sweeper.sweepQuestions(halfway + GROUP_QUESTION_WAIT_MS);
  expect((await handoffs()).find(row => row.id === question.id)).toMatchObject({ status: "stopped" });
  expect(await claim("worker1")).toEqual([]);
  expect(await claim("worker2")).toEqual([]);
});

it("keeps each result attributed when one peer times out and another answers", async () => {
  const { question } = await askInTask("[提问] @worker2 Check A.\n[ask] @lead Check B.\n[ask] @Absent Check C.");
  await hub.store.db.run("UPDATE group_question_waits SET expires_at=0 WHERE handoff_id=?", [question.id]);
  await hub.groupHandoffs.sweepQuestions();
  expect(await claim("worker1")).toEqual([]);
  expect(await claim("worker2")).toEqual([]);
  expect((await items()).find(item => item.kind === "room" && item.memberName === "worker2")).toMatchObject({ status: "failed" });
  const lead = await take("lead");
  const questionText = textOf(await hub.groupHandoffs.deliveryMessage("lead", lead));
  expect(questionText).toContain("Check B.");
  expect(questionText).not.toContain("Check A.");
  expect(questionText).not.toContain("Check C.");
  await turn("lead", lead, "B is correct.");
  const returned = await take("worker1");
  expect(textOf(returned)).toContain("worker1 timed out waiting for worker2");
  expect(textOf(returned)).toContain("lead answered worker1");
  expect(textOf(returned)).toContain("Some questions were not delivered");
  const prompt = await hub.groupHandoffs.deliveryMessage("worker1", returned);
  expect(textOf(prompt)).toContain("B is correct.");
  expect(textOf(prompt)).toContain("At least one member did not answer");
  expect(prompt.botSource?.botId).not.toBe("lead");
  expect((await handoffs()).filter(row => row.kind === "answer")).toHaveLength(1);
});

it("does not let a hidden deferred answer bypass the original person's room scope", async () => {
  const { question } = await askInTask();
  await turn("worker2", await take("worker2"), "[progress] Checking.");
  await post("Tell us when you know.", "worker2");
  const later = await take("worker2");
  await hub.store.db.run("INSERT INTO message_deletions(user_id,message_id,deleted_at) VALUES(?,?,?)", ["owner", later.id, Date.now()]);
  await turn("worker2", later, `[answer ${question.id}] Withdrawn.`);
  expect(await claim("worker1")).toEqual([]);
  await post("What was the answer?", "worker2");
  await turn("worker2", await take("worker2"), `[answer ${question.id}] Confirmed.`);
  const returned = await hub.groupHandoffs.deliveryMessage("worker1", await take("worker1"));
  expect(textOf(returned)).toContain("Confirmed.");
  expect((await items()).find(item => item.kind === "room" && item.memberName === "worker2")).toMatchObject({ status: "answered" });
});

it("returns failure to the same task on a cancelled question, without forwarding to review", async () => {
  const { work } = await askInTask();
  const input = await take("worker2");
  await hub.groupHandoffs.localTurnSettled("worker2", input.id, { outcome: "cancelled" });
  await hub.groupHandoffs.sweepQuestions(Date.now() + GROUP_QUESTION_WAIT_MS);
  const returned = await take("worker1");
  expect(textOf(returned)).toContain("worker1 received no answer from worker2");
  expect(await bind("worker1", returned)).toMatchObject({ groupSession: { taskId: work.task_id } });
  expect(await claim("lead")).toEqual([]);
});

it("submits examples or past-tense descriptions without consulting another member", async () => {
  const { work } = await askInTask("I sent [ask] @worker2 yesterday.\n> [ask] @worker2 quoted\n```\n[ask] @worker2 example\n```\nReady.");
  expect(await claim("worker2")).toEqual([]);
  expect((await handoffs())[0]).toMatchObject({ task_id: work.task_id, task_stage: "review" });
});

it("keeps a consulting review open and quotes the worker's submission when the user later resumes it", async () => {
  await post("Review the document.", "lead");
  await turn("lead", await take("lead"), "[task] @worker1 Write the document.");
  await turn("worker1", await take("worker1"), "Original submission.");
  await turn("lead", await take("lead"), "[ask] @worker2 Verify the version.");
  const waiting = (await items()).find(item => item.kind === "project");
  expect(waiting).toMatchObject({ stage: "review", status: "progress" });
  expect(waiting).not.toHaveProperty("replyMessageId");
  await turn("worker2", await take("worker2"), "Version verified.");
  const review = await take("lead");
  await turn("lead", review, "[progress] Need more time.");
  const paused = (await items()).find(item => item.kind === "project")!;
  if (paused.kind !== "project") throw new Error("missing project");
  expect(paused.replyMessageId).toBeTruthy();
  await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "resume", text: "Finish.", attachments: [], mentions: ["lead"], replyTo: paused.replyMessageId });
  const resume = await take("lead");
  const text = textOf(await hub.groupHandoffs.deliveryMessage("lead", resume));
  expect(text).toContain("Original submission.");
  expect(text).not.toContain("Version verified.");
  const ref = (await handoffs()).find(row => row.line_message_id === review.id)!;
  await turn("lead", resume, `[answer ${ref.id}] Accepted.`);
  expect((await items()).find(item => item.kind === "project")).toMatchObject({ status: "done" });
});

it("reserves the last return slot instead of dropping an ordinary answer at the per-pair limit", async () => {
  await post("Clarify the draft.", "lead");
  for (let i = 0; i < 3; i++) {
    await turn("lead", await take("lead"), "[ask] @worker1 Check this.");
    await turn("worker1", await take("worker1"), i === 2 ? "[ask] @lead Do you need more?" : "Checked.");
  }
  const returned = await take("lead");
  expect(textOf(await hub.groupHandoffs.deliveryMessage("lead", returned))).toContain("Do you need more?");
  expect((await handoffs())[0]).toMatchObject({ kind: "answer", to_key: "local:lead" });
  expect(await handoffs()).toHaveLength(6);
});

it("does not wake a project peer on a quoted directive or dispatch to a name in the question body", async () => {
  const { question } = await askInTask("<creative_writing_mode>\n[ask] @lead hidden\n</creative_writing_mode>[ask] @worker2 Check the note by @lead.");
  expect(question).toMatchObject({ to_key: "local:worker2" });
  const body = textOf(await hub.groupHandoffs.deliveryMessage("worker2", await take("worker2")));
  expect(body).not.toContain("@lead hidden");
  expect(body).toContain("Check the note by @lead.");
  expect(await claim("lead")).toEqual([]);
  expect(await handoffs()).toHaveLength(2);
});

it("keeps every respondent and both ends of long answers in one bounded continuation", async () => {
  const peers = Array.from({ length: 12 }, (_, i) => "peer" + i);
  for (const id of peers) await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, id, "fixture"]);
  room = await hub.store.createConversation("owner", ["lead", "worker1", ...peers], "Fan out", "fan-out", { type: "group" });
  await askInTask(peers.map(name => `[ask] @${name} Please check.`).join("\n"));
  for (const id of peers) await turn(id, await take(id), `start-${id} ${"答".repeat(3950)} end-${id}.`);
  const text = textOf(await hub.groupHandoffs.deliveryMessage("worker1", await take("worker1")));
  expect(Buffer.byteLength(text)).toBeLessThan(200 * 1024);
  for (const id of peers) {
    expect(text).toContain(`start-${id} `);
    expect(text).toContain(`end-${id}.`);
  }
});

it("renews an ordinary question on progress and returns one explicit failure after silence", async () => {
  await post("Find out the version.", "lead");
  await turn("lead", await take("lead"), "[ask] @worker1 Which version?");
  const question = (await handoffs())[0]!;
  const input = await take("worker1");
  await hub.store.db.run("UPDATE group_question_waits SET expires_at=? WHERE handoff_id=?", [Date.now() + 1000, question.id]);
  await turn("worker1", input, "[progress] Still checking.");
  const now = Date.now();
  await hub.groupHandoffs.sweepQuestions(now + 2000);
  expect(await claim("lead")).toEqual([]);
  await hub.groupHandoffs.sweepQuestions(now + GROUP_QUESTION_WAIT_MS + 1);
  const notice = await take("lead");
  expect(textOf(await hub.groupHandoffs.deliveryMessage("lead", notice))).toContain("Timed out waiting for a reply");
  await post("Any update?", "worker1");
  await turn("worker1", await take("worker1"), `[answer ${question.id}] A late result.`);
  expect(await handoffs()).toHaveLength(2);
  expect((await items()).find(item => item.kind === "room" && item.sourceMessageId === input.id)).toMatchObject({ status: "failed" });
});
