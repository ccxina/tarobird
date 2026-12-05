import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CROSS_HOST_GROUPS_CAPABILITY } from "../src/client-protocol/group-members.js";
import { GROUP_MAIL_ASSIGN_ROUTE } from "../src/client-protocol/group-assign.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { buildCoreConversationKey } from "../src/core/message-normalizer.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import { attachGateway } from "../src/gateway/service.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import type { GroupPeerEndpoint, GroupPeerTransport } from "../src/hub/group-cross-host.js";
import { HubServer } from "../src/hub/server.js";
import { readGroupWorkItems } from "../src/hub/group-work-items.js";
import { startHubControl } from "../src/hub/service.js";
import { initializeHost } from "../src/host-cli/setup.js";
import { runGroupAssignCommand, type GroupAssignOptions } from "../src/host-cli/group-assign.js";
import { bootstrapTrusted } from "./helpers/pairing-invite.js";

type Turn = Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
type Reply = { text: string };

async function until(check: () => Promise<boolean> | boolean, milliseconds = 20_000): Promise<void> {
  const end = Date.now() + milliseconds;
  while (!await check()) { if (Date.now() > end) throw new Error("condition_timeout"); await new Promise(resolve => setTimeout(resolve, 25)); }
}

/** Two real Hubs: the room lives on `room`; its project lead is a Bot on
 * `member`, a cross-Host member reached by signed group mail. */
let roomRoot: string, memberRoot: string, room: HubServer, member: HubServer;
let stopControl: (() => Promise<void>) | undefined;
const gateways: Array<Awaited<ReturnType<typeof attachGateway>>> = [];
const sockets: WebSocket[] = [];

const botDir = (root: string, botId: string) => path.join(root, "bots", botId);
async function addBot(hub: HubServer, root: string, botId: string, name: string, handler?: (turn: Turn) => Promise<Reply>) {
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT OR REPLACE INTO bots(id,name,engine,secret_hash,online) VALUES(?,?,'claude',?,0)", [botId, name, hashSecret(secret)]);
  await mkdir(botDir(root, botId), { recursive: true });
  await writeFile(path.join(botDir(root, botId), "config.json"), JSON.stringify({ engine: "claude", locale: "zh", approvalMode: "bypass" }));
  await writeFile(path.join(botDir(root, botId), "gateway.key"), secret, { mode: 0o600 }); await chmod(path.join(botDir(root, botId), "gateway.key"), 0o600);
  if (!handler) return;
  gateways.push(await attachGateway({ stateDir: botDir(root, botId), botId, secret, engine: "claude", url: hub.instanceUrl.replace("http", "ws") + "/instance",
    runtime: createCoreServiceRuntime(), bridge: { handleAuthorizedMessage: handler as unknown as CoreBridgeLike["handleAuthorizedMessage"] } }));
  await until(async () => (await hub.store.db.get<{ online: number }>("SELECT online FROM bots WHERE id=?", [botId]))?.online === 1);
}

/** The CLI exactly as a Bot's engine runs it on its own Host during a turn. */
const assignAs = (botId: string, options: GroupAssignOptions) => {
  vi.stubEnv("TAROBOT_ACTIVE_INSTANCE", botId); vi.stubEnv("TAROBOT_ACTIVE_STATE_DIR", botDir(memberRoot, botId)); vi.stubEnv("TAROBOT_MESSAGE_ID", undefined);
  return runGroupAssignCommand(memberRoot, undefined, options);
};
const failure = (promise: Promise<unknown>) => promise.then(() => ({ code: "ok", message: "" }), (error: { code?: string; message: string }) => ({ code: error.code ?? error.message, message: error.message }));
/** The submission a review step quotes, not the room history around it. */
const submission = (turn: Turn) => { const start = turn.text.indexOf("Latest submission"), end = turn.text.indexOf("Original request", start); return start < 0 ? "" : turn.text.slice(start, end < 0 ? undefined : end); };
const contextOf = (turn: Turn) => /--context-message (msg_[A-Za-z0-9_-]+)/.exec(turn.turnInstructions ?? "")?.[1] ?? "";
const tasks = () => room.store.db.all<{ id: string; requester_key: string; worker_key: string; request_id: string; brief: string; input_id: string }>(
  "SELECT id,requester_key,worker_key,request_id,brief,input_id FROM group_project_tasks ORDER BY rowid");

async function ownerPost(conversationId: string, clientMsgId: string, text: string, mentions: string[]): Promise<string> {
  const kp = generateKeyPairSync("ed25519");
  const publicKey = kp.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  await bootstrapTrusted(room.auth, { deviceId: "dev_owner", name: "Test Device", platform: "web", publicKey });
  const ws = new WebSocket(room.url.replace("http", "ws") + "/ws"); sockets.push(ws);
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  const frames: Record<string, unknown>[] = [];
  ws.on("message", raw => frames.push(JSON.parse(raw.toString())));
  const next = async (match: (frame: Record<string, unknown>) => boolean) => { await until(() => frames.some(match)); return frames.find(match)!; };
  const nonce = randomBytes(32).toString("base64url");
  ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: "dev_owner", nonce, protocolVersions: [1], capabilities: [CROSS_HOST_GROUPS_CAPABILITY], cursors: {} }));
  const challenge = await next(frame => frame.type === "challenge");
  ws.send(JSON.stringify({ v: 1, type: "auth", signature: sign(null, deviceProof("dev_owner", challenge.nonce as string, nonce), kp.privateKey).toString("base64") }));
  await next(frame => frame.type === "sync.complete");
  ws.send(JSON.stringify({ v: 1, type: "message.send", clientMsgId, conversationId, text, attachments: [], mentions }));
  const ack = await next(frame => frame.clientMsgId === clientMsgId || frame.type === "error");
  expect(ack.type).toBe("message.ack");
  return ack.messageId as string;
}

let group: { id: string }, lead: { memberKey: string; sessionId: string };
async function project(leadHandler: (turn: Turn) => Promise<Reply>, workers: Record<string, (turn: Turn) => Promise<Reply>> = {}) {
  await addBot(member, memberRoot, "lead", "Lead", leadHandler);
  await addBot(member, memberRoot, "other", "Other");
  await member.crossHostGroups.grantPeerBot(room.auth.publicKey, "lead");
  for (const [id, name] of [["writer", "Writer"], ["reviewer", "Reviewer"]] as const) {
    await addBot(room, roomRoot, id, name, workers[id] ?? (async () => ({ text: `${name} done.` })));
  }
  group = await room.store.createConversation("owner", ["writer", "reviewer"], "Project", "project", { type: "group" });
  lead = await room.crossHostGroups.addMember("owner", group.id, { hostId: "member_host", botId: "lead", historyVisibility: { kind: "none" } });
}

beforeEach(async () => {
  for (const key of ["TAROBOT_ACTIVE_INSTANCE", "TAROBOT_INSTANCE", "TAROBOT_ACTIVE_STATE_DIR", "TAROBOT_STATE_DIR", "TAROBOT_MESSAGE_ID"]) vi.stubEnv(key, undefined);
  roomRoot = await mkdtemp(path.join(os.tmpdir(), "assign-room-")); memberRoot = await mkdtemp(path.join(os.tmpdir(), "assign-member-"));
  room = await HubServer.start({ stateDir: roomRoot });
  await initializeHost(memberRoot, "Member"); member = await HubServer.start({ stateDir: memberRoot });
  stopControl = await startHubControl(memberRoot, { running: true, pid: process.pid, url: member.url, instanceUrl: member.instanceUrl, publicKey: member.auth.publicKey }, () => {},
    { enrollController: value => member.enrollLocalController(value) });
  room.crossHostGroups.registerPeer({ hostId: "member_host", hostName: "Member host", publicKey: member.auth.publicKey, url: member.url });
  member.crossHostGroups.registerPeer({ hostId: "room_host", hostName: "Room host", publicKey: room.auth.publicKey, url: room.url });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  while (sockets.length) sockets.pop()!.close();
  while (gateways.length) await gateways.pop()!.disconnect().catch(() => undefined);
  await stopControl?.(); stopControl = undefined;
  await room.close(); await member.close();
  await rm(roomRoot, { recursive: true, force: true }); await rm(memberRoot, { recursive: true, force: true });
});

it("lets a cross-Host lead complete one task and its rework while the other review stays open", async () => {
  const seen: string[] = [];
  const reviews: Turn[] = [];
  const criterion = "Public criterion: cite the current version.";
  let release!: () => void;
  const finish = new Promise<void>(resolve => { release = resolve; });
  let releaseReview!: () => void;
  const heldReview = new Promise<void>(resolve => { releaseReview = resolve; });
  const during: Record<string, unknown> = {};
  await project(async turn => {
    if (turn.text.includes("Review the submitted work")) {
      reviews.push(turn);
      const result = submission(turn);
      if (result.includes("Test list collected")) {
        during.otherSubmissionInReview = turn.text.includes("Release note v1");
        await until(() => seen.includes("held writer review"));
        seen.push("revise reviewer");
        return { text: "[revise] Include the failed login case." };
      }
      if (result.includes("Release note v1")) {
        // A review step answers in its reply; it cannot fan out.
        during.reviewAssign = (await failure(assignAs("lead", { to: "Reviewer", text: "x", "context-message": contextOf(turn), "request-id": "from-review" }))).code;
        seen.push("held writer review");
        await heldReview;
        seen.push("revise writer"); return { text: "[revise] Add the version number." };
      }
      seen.push(result.includes("Release note v2") ? "accept writer" : result.includes("Test list with failed login") ? "accept reviewer" : "unexpected review");
      return { text: "Accepted." };
    }
    // An ordinary remote room input in the lead's own member session.
    during.conversationKey = turn.conversationKey;
    during.peerTasks = await member.store.db.get("SELECT COUNT(*) AS n FROM group_project_inbox");
    const context = contextOf(turn);
    const writer = await assignAs("lead", { to: "Writer", text: "Draft the release note", "context-message": context, "request-id": "lead-writer" });
    const reviewer = await assignAs("lead", { to: "@reviewer", text: "Collect the test list", "context-message": context, "request-id": "lead-reviewer" });
    const replay = await assignAs("lead", { to: "writer", text: "Draft the release note", "context-message": context, "request-id": "lead-writer" });
    during.results = [writer.to, reviewer.to, replay.taskId === writer.taskId, writer.taskId !== reviewer.taskId, writer.conversationId === topic.id];
    during.conflict = (await failure(assignAs("lead", { to: "Reviewer", text: "Draft the release note", "context-message": context, "request-id": "lead-writer" }))).code;
    // Both members start their own work while this turn is still running.
    await until(() => seen.includes("writer started") && seen.includes("reviewer started"));
    during.leadStillLive = await member.store.db.get("SELECT status, dispatched FROM deliveries WHERE message_id=? AND bot_id='lead'", [context]);
    during.context = context;
    await finish;
    return { text: "Assigned to Writer and Reviewer." };
  }, {
    writer: async turn => {
      if (submission(turn).includes("Add the version number")) { seen.push("writer revised"); return { text: "Release note v2 with version 1.7.1." }; }
      seen.push("writer started"); return { text: "Release note v1." };
    },
    reviewer: async turn => {
      if (submission(turn).includes("Include the failed login case")) { seen.push("reviewer revised"); return { text: "Test list with failed login." }; }
      seen.push("reviewer started"); return { text: "Test list collected." };
    },
  });

  const topic = await room.store.createConversation("owner", [], "Launch topic", "launch_topic", { parentId: group.id });
  const sister = await room.store.createConversation("owner", [], "Other topic", "sister_topic", { parentId: group.id });
  await addBot(room, roomRoot, "private_only", "Private");
  const privateChat = await room.store.createConversation("owner", ["private_only"], "Private chat", "private_chat");
  for (const [conversationId, text] of [[sister.id, "Separate topic criterion."], [privateChat.id, "Private chat criterion."], [topic.id, criterion]] as const) {
    await room.store.sendMessage("owner", { conversationId, clientMsgId: `brief_${conversationId}`, text, mentions: [], attachments: [] });
  }
  // The second review's first delivery never reaches its peer. Use the normal
  // retry with the same receipt while the first review remains in flight.
  const transport = room.crossHostGroups["transport"] as GroupPeerTransport;
  let rejectReview = true;
  room.crossHostGroups.setTransport(async (peer, method, route, headers, body) => {
    if (rejectReview && route === "/api/group-mail/task" && body?.includes("Test list collected.")) {
      rejectReview = false;
      throw new Error("connect ECONNREFUSED");
    }
    return transport(peer, method, route, headers, body);
  });
  const post = await ownerPost(topic.id, "kickoff", "@Lead split this: Writer drafts, Reviewer collects tests.", [lead.memberKey]);
  await until(() => seen.includes("writer started") && seen.includes("reviewer started"));
  release();
  try {
    const failedReview = () => room.store.db.get<{ id: string; request_id: string }>(`
      SELECT q.id,q.request_id FROM group_remote_questions q
      JOIN group_handoffs h ON h.question_id=q.id JOIN group_project_task_steps s ON s.handoff_id=h.id
      WHERE s.stage='review' AND q.status='failed'`);
    await until(async () => seen.includes("held writer review") && !!await failedReview());
    const failed = (await failedReview())!;
    await room.crossHostGroups.reconcileOrRetryQuestion("owner", group.id, failed.id);
    expect(await member.store.db.get("SELECT COUNT(*) AS n FROM group_mail_inbox WHERE request_id=?", [failed.request_id])).toEqual({ n: 1 });
    await until(() => seen.includes("accept reviewer"), 30_000);
    const read = async () => (await readGroupWorkItems(room.store, "owner", group.id, { projectTasks: "1" })).sections
      .flatMap(section => section.items.filter(item => item.kind === "project"));
    await until(async () => (await read()).some(item => item.worker.key === "local:reviewer" && item.status === "done"));
    expect(await read()).toEqual(expect.arrayContaining([
      expect.objectContaining({ worker: { key: "local:writer", name: "Writer" }, stage: "review", status: "ready_for_review", revision: 0 }),
      expect.objectContaining({ worker: { key: "local:reviewer", name: "Reviewer" }, stage: "review", status: "done", revision: 1,
        lead: expect.objectContaining({ key: lead.memberKey, name: "Lead", hostName: expect.any(String) }) }),
    ]));
    expect(seen).toContain("held writer review");
    expect(seen).not.toContain("revise writer");

    const held = (await read()).find(item => item.worker.key === "local:writer")!;
    const question = await room.store.db.get<{ id: string; request_id: string }>(
      "SELECT id,request_id FROM group_remote_questions WHERE source_message_id=? AND member_key=?", [held.latestMessageId, lead.memberKey]);
    // Simulate losing a peer's acceptance receipt after delivery. Retrying the
    // same phase asks the existing peer before sending a new delivery.
    await room.store.db.run("UPDATE group_remote_questions SET status='uncertain' WHERE id=?", [question!.id]);
    expect((await read()).find(item => item.id === held.id)).toMatchObject({ status: "delivery_uncertain", retryQuestionId: question!.id });
    await room.crossHostGroups.reconcileOrRetryQuestion("owner", group.id, question!.id);
    const reconciled = (await read()).find(item => item.id === held.id);
    expect(reconciled?.status).toBe("ready_for_review");
    expect(reconciled?.retryQuestionId).toBeUndefined();
    expect(await member.store.db.get("SELECT COUNT(*) AS n FROM group_mail_inbox WHERE request_id=?", [question!.request_id])).toEqual({ n: 1 });
  } finally { releaseReview(); }
  await until(() => seen.includes("accept writer"), 30_000);

  expect(during.conversationKey).toBe(buildCoreConversationKey(lead.sessionId));
  expect(during.peerTasks).toEqual({ n: 0 });
  expect(during.results).toEqual([{ key: "local:writer", name: "Writer" }, { key: "local:reviewer", name: "Reviewer" }, true, true, true]);
  expect(during.conflict).toBe("idempotency_conflict");
  expect(during.leadStillLive).toEqual({ status: "pending", dispatched: 1 });
  expect(during.reviewAssign).toBe("group_task_use_review_reply");
  expect(during.otherSubmissionInReview).toBe(false);
  expect(reviews).toHaveLength(4);
  for (const review of reviews) {
    expect(review.text).toContain(criterion);
    expect(review.text).not.toMatch(/Separate topic criterion|Private chat criterion/u);
    if (submission(review).includes("Release note")) expect(review.text).not.toMatch(/Test list collected|failed login case|Test list with failed login/u);
    else expect(review.text).not.toMatch(/Release note v[12]|Add the version number/u);
  }
  expect([...seen].sort()).toEqual(["accept reviewer", "accept writer", "held writer review", "reviewer revised", "reviewer started", "revise reviewer", "revise writer", "writer revised", "writer started"]);
  expect(seen.indexOf("writer revised")).toBeGreaterThan(seen.indexOf("revise writer"));
  expect(seen.indexOf("accept writer")).toBeGreaterThan(seen.indexOf("writer revised"));

  // The room Hub owns both tasks; the lead is its cross-Host member, on the person's post.
  const created = await tasks();
  expect(created.map(task => [task.requester_key, task.worker_key, task.request_id, task.input_id])).toEqual([
    [lead.memberKey, "local:writer", "lead-writer", post], [lead.memberKey, "local:reviewer", "lead-reviewer", post]]);
  const readSteps = () => room.store.db.all<{ task_id: string; stage: string; status: string }>(
    "SELECT s.task_id,s.stage,h.status FROM group_project_task_steps s JOIN group_handoffs h ON h.id=s.handoff_id ORDER BY h.rowid");
  await until(async () => { const all = await readSteps(); return all.length === 8 && all.every(step => step.status === "answered"); });
  const steps = await readSteps();
  expect(steps.filter(step => step.task_id === created[0]!.id).map(step => step.stage)).toEqual(["work", "review", "revision", "review"]);
  expect(steps.filter(step => step.task_id === created[1]!.id).map(step => step.stage)).toEqual(["work", "review", "revision", "review"]);
  expect(steps.every(step => step.status === "answered")).toBe(true);
  // Reviews ran in the lead's own Host as signed project tasks.
  expect(await member.store.db.get("SELECT COUNT(*) AS n FROM group_project_inbox")).toEqual({ n: 4 });

  // After the lead's turn settled, neither Host accepts its old context.
  await until(async () => !!await room.store.db.get("SELECT 1 FROM group_remote_questions WHERE source_message_id=? AND answer_message_id IS NOT NULL", [post]));
  expect((await failure(assignAs("lead", { to: "Writer", text: "One more", "context-message": during.context as string, "request-id": "late" }))).code).toBe("group_assign_context_not_active");
  const question = (await member.store.db.get<{ request_id: string; group_id: string; conversation_id: string; session_id: string }>(
    "SELECT request_id,group_id,conversation_id,session_id FROM group_mail_inbox WHERE delivered_message_id=?", [during.context]))!;
  const source = { requestId: question.request_id, groupId: question.group_id, conversationId: question.conversation_id, sessionId: question.session_id, peerKey: room.auth.publicKey };
  expect((await failure(member.crossHostGroups.sendMemberAssign("lead", source, { to: "Writer", text: "One more", assignmentId: "late-signed" }))).code).toBe("group_assign_context_not_active");
  expect(await tasks()).toHaveLength(2);
}, 60_000);

it("refuses foreign turns, revoked grants, forged peers and stopped rooms; separates an older room Host from an uncertain result", async () => {
  const checks: Record<string, unknown> = {};
  let done = false;
  await project(async turn => {
    if (turn.text.includes("Review the submitted work")) return { text: "Accepted." };
    const context = contextOf(turn);
    const attempt = (botId: string, requestId: string, to = "Writer") => failure(assignAs(botId, { to, text: "Draft", "context-message": context, "request-id": requestId }));
    // Another Bot on the member's Host cannot borrow the lead's turn.
    checks.foreign = (await attempt("other", "foreign")).code;
    // Targets resolve on the room's Host.
    checks.unknown = (await attempt("lead", "unknown", "Nobody")).code;
    checks.self = (await attempt("lead", "self", "Lead")).code;
    // The member Host owner's grant to the room Host must still stand.
    await member.store.db.run("UPDATE meta SET value=json_set(value,'$.revoked',json('true')) WHERE key LIKE 'bot-messages:grant:%'");
    checks.revoked = (await attempt("lead", "revoked")).code;
    await member.crossHostGroups.grantPeerBot(room.auth.publicKey, "lead");

    const real = member.crossHostGroups["transport"] as GroupPeerTransport;
    const via = (override: GroupPeerTransport) => member.crossHostGroups.setTransport(async (peer, method, route, headers, body) =>
      route === GROUP_MAIL_ASSIGN_ROUTE ? override(peer, method, route, headers, body) : real(peer, method, route, headers, body));
    // An older room Host: explicitly unsupported, nothing assigned, [task] is the way.
    via(async () => ({ status: 404, json: { error: "not_found" } }));
    checks.old = await attempt("lead", "old-host");
    // Unreachable: not sent.
    via(async () => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1"), { code: "ECONNREFUSED" }); });
    checks.offline = (await attempt("lead", "offline")).code;
    // The room Hub committed but the response was lost: uncertain, never [task].
    via(async (peer, method, route, headers, body) => { await real(peer, method, route, headers, body); throw new Error("socket hang up"); });
    checks.lost = await attempt("lead", "lost-response");
    checks.afterLost = (await tasks()).map(task => task.request_id);
    member.crossHostGroups.setTransport(real);
    const retried = await assignAs("lead", { to: "Writer", text: "Draft", "context-message": context, "request-id": "lost-response" });
    checks.retried = [retried.taskId === (await tasks())[0]?.id, (await tasks()).length];

    // The room Hub itself checks the signed peer against its own question.
    const inbox = (await member.store.db.get<{ request_id: string; group_id: string; conversation_id: string; session_id: string }>(
      "SELECT request_id,group_id,conversation_id,session_id FROM group_mail_inbox WHERE delivered_message_id=?", [context]))!;
    const body = { requestId: inbox.request_id, groupId: inbox.group_id, conversationId: inbox.conversation_id, botId: "lead", sessionId: inbox.session_id,
      to: "Writer", text: "Draft", assignmentId: "forged" };
    const memberPeer: GroupPeerEndpoint = { hostId: "member_host", hostName: "Member host", publicKey: member.auth.publicKey, url: member.url, manualPeer: true };
    checks.otherSession = (await failure(room.groupAssign.assignFromPeer(memberPeer, { ...body, sessionId: "another_session" }))).code;
    checks.otherBot = (await failure(room.groupAssign.assignFromPeer(memberPeer, { ...body, botId: "other" }))).code;
    const stranger = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    checks.otherHost = (await failure(room.groupAssign.assignFromPeer({ ...memberPeer, hostId: "third_host", publicKey: stranger }, body))).code;
    checks.speakerOverride = (await failure(room.groupAssign.assignFromPeer(memberPeer, { ...body, speakerKey: "local:writer" }))).code;

    // A person's Stop holds the room: the lead's open question no longer speaks.
    await room.crossHostGroups.stopGroup("owner", group.id);
    checks.stopped = (await attempt("lead", "after-stop")).code;
    done = true;
    return { text: "Checked." };
  });

  await ownerPost(group.id, "kickoff", "@Lead plan the release.", [lead.memberKey]);
  await until(() => done, 30_000);

  expect(checks.foreign).toBe("group_assign_context_not_active");
  expect(checks.unknown).toBe("group_assign_target_not_found");
  expect(checks.self).toBe("group_assign_self");
  expect(checks.revoked).toBe("group_assign_remote_peer_unauthorized");
  expect(checks.old).toMatchObject({ code: "group_assign_room_host_unsupported", message: expect.stringContaining("[task] @") });
  expect(checks.offline).toBe("group_assign_room_host_unavailable");
  expect(checks.lost).toMatchObject({ code: "group_assign_result_uncertain", message: expect.stringContaining("同一 --request-id") });
  expect((checks.lost as { message: string }).message).toContain("不要再写成 [task]");
  // The lost response had been committed exactly once; the retry found it.
  expect(checks.afterLost).toEqual(["lost-response"]);
  expect(checks.retried).toEqual([true, 1]);
  expect(checks.otherSession).toBe("group_question_identity_mismatch");
  expect(checks.otherBot).toBe("group_question_identity_mismatch");
  expect(checks.otherHost).toBe("group_question_identity_mismatch");
  expect(checks.speakerOverride).toMatch(/unrecognized_keys|Unrecognized key/u);
  expect(checks.stopped).toBe("group_assignment_stopped");
  expect((await tasks()).map(task => task.request_id)).toEqual(["lost-response"]);
}, 60_000);
