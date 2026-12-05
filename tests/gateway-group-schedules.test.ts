import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GROUP_SCHEDULES_CAPABILITY } from "../src/client-protocol/group-schedules.js";
import { blocksText, messageSchema } from "../src/client-protocol/index.js";
import type { ScheduleMutation, ScheduleSettings } from "../src/client-protocol/schedules.js";
import { sendCoreCronFailureNotification } from "../src/core/cron.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import type { CoreBridgeLike } from "../src/core/types.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { attachGateway } from "../src/gateway/service.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { CronScheduler } from "../src/runtime/cron-scheduler.js";
import { CronStore } from "../src/state/cron-store.js";

type Turn = Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
const ids = ["alpha", "beta", "gamma"] as const;
const tool = (name: string, payload: Record<string, unknown>) => `[tool:${JSON.stringify({ name, payload })}]`;
async function until(check: () => Promise<boolean>, milliseconds = 20_000): Promise<void> {
  const end = Date.now() + milliseconds;
  while (!await check()) { if (Date.now() > end) throw new Error("condition_timeout"); await new Promise(resolve => setTimeout(resolve, 25)); }
}
async function token(hub: HubServer, id: string) {
  const keys = generateKeyPairSync("ed25519"), nonce = randomBytes(32).toString("base64url");
  const pair = await hub.auth.pair({ deviceId: id, name: id, platform: "web", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") }, id);
  await hub.auth.approve(pair.code, "local-owner", "owner");
  const challenge = await hub.auth.challenge(id, id, nonce, id);
  return (await hub.auth.authenticate(id, sign(null, deviceProof(id, challenge.nonce, nonce), keys.privateKey).toString("base64"))).token;
}

let root: string, hub: HubServer, alpha: GatewayChannel, store: CronStore, scheduler: CronScheduler;
const channels: GatewayChannel[] = [];
const engines = new Map<string, (input: Turn) => Promise<{ text: string }>>(), calls = new Map<string, Turn[]>();
const idle = () => until(async () => channels.every(channel => !channel.isBusy())
  && (await hub.store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries WHERE status='pending'"))!.n === 0);

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "gateway-group-schedules-"));
  hub = await HubServer.start({ stateDir: path.join(root, "hub") });
  calls.clear(); engines.clear(); ownerToken = undefined;
  for (const id of ids) {
    const secret = randomBytes(32).toString("base64url"), dir = path.join(root, "bots", id);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [id, id[0]!.toUpperCase() + id.slice(1), hashSecret(secret)]);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", locale: "en", approvalMode: "bypass", timezone: "UTC" }));
    const runtime = createCoreServiceRuntime();
    const handleAuthorizedMessage: CoreBridgeLike["handleAuthorizedMessage"] = vi.fn(async (input: Turn) => {
      calls.set(id, [...calls.get(id) ?? [], input]);
      return engines.get(id)?.(input) ?? { text: `${id} ok` };
    });
    const channel = await attachGateway({ stateDir: dir, botId: id, secret, engine: "codex", url: hub.instanceUrl.replace("http", "ws") + "/instance",
      runtime, bridge: { handleAuthorizedMessage } });
    channels.push(channel);
    if (id === "alpha") {
      // The same scheduler wiring as the production worker.
      alpha = channel; store = new CronStore(dir);
      scheduler = new CronScheduler({ store, stateDir: dir, instanceName: id, executorManagesAdmission: true,
        executor: (job, signal, lifecycle) => channel.runCron!(job, signal, lifecycle),
        onJobFailure: async (job, detail) => { await channel.inConversation(job.larkChatId ?? "", () => sendCoreCronFailureNotification(channel, job, detail)); } });
      await scheduler.start(); runtime.cronRuntime = { store, scheduler };
    }
  }
  await until(async () => (await hub.store.bots("owner")).every(bot => bot.online === 1) && alpha.transport.capabilities.length > 0);
});
afterEach(async () => {
  await scheduler.stop();
  for (const channel of channels.splice(0)) await channel.disconnect();
  await hub.close(); await rm(root, { recursive: true, force: true });
});

/** A schedule mutation through the App's own HTTP entry, as the owner. */
let ownerToken: Promise<string> | undefined;
async function mutateSchedule(mutation: ScheduleMutation): Promise<{ ok: true; id?: string }> {
  const auth = await (ownerToken ??= token(hub, "device_schedules"));
  const response = await fetch(hub.url + "/api/bots/alpha/schedules", { method: "POST", headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mutation, locale: "en" }) });
  expect(response.status).toBe(200);
  return await response.json() as { ok: true; id?: string };
}
const settingsFor = (title: string, prompt: string, timing: ScheduleSettings["timing"] = { kind: "cron", expression: "0 9 * * 1-5" }): ScheduleSettings =>
  ({ title, prompt, timezone: "UTC", timing, sessionMode: "new_per_run" });
async function createSchedule(conversationId: string, requestId: string, title: string, prompt: string, timing?: ScheduleSettings["timing"]) {
  const result = await mutateSchedule({ action: "create", conversationId, requestId, settings: settingsFor(title, prompt, timing) });
  const job = (await store.list()).find(value => value.description === title)!;
  expect(result).toEqual({ ok: true, id: job.id });
  return job;
}
const scheduledPosts = (conversationId: string) => hub.store.db.all<{ id: string; author_id: string; author_type: string; client_msg_id: string }>(
  "SELECT id,author_id,author_type,client_msg_id FROM messages WHERE conversation_id=? AND client_msg_id LIKE 'gsched_%'", [conversationId]);
const roomText = async (conversationId: string) => blocksText((await hub.store.snapshot("owner", conversationId)).messages.flatMap(m => m.blocks));
/** Engine runs of a firing: the prompt under the scheduled-run rules (a later
 * hand-off answer may quote the prompt, but it is an ordinary turn). */
const scheduledCalls = (id: string, prompt: string) => (calls.get(id) ?? [])
  .filter(call => call.text.includes(prompt) && call.instructions?.includes("This scheduled run must not create, remove, or modify schedules."));

it("a group schedule fires as the creator's visible room input that only its Bot answers, once, with room context and hand-offs", async () => {
  const room = await hub.store.createConversation("owner", [...ids], "Ops room", "ops-room", { type: "group" });
  // Gamma is the room's default responder: an un-addressed post goes to it,
  // but a firing is explicitly Alpha's.
  const settings = await hub.store.groupSettings("owner", room.id);
  await hub.store.updateGroup("owner", room.id, { title: room.title, botIds: room.botIds, expectedTitle: room.title, expectedBotIds: room.botIds,
    expectedRevision: settings.revision, policy: { mode: "designated", maxRounds: 1, botOrder: [...ids] },
    designatedMemberKey: "local:gamma", expectedDesignatedMemberKey: settings.designatedMemberKey });
  engines.set("gamma", async () => ({ text: "Noted: the launch budget is 42." }));
  await hub.store.sendMessage("owner", { conversationId: room.id, clientMsgId: "budget-note", text: "Remember the launch budget is 42", attachments: [], mentions: [] });
  await until(async () => calls.get("gamma")?.length === 1); await idle();

  const prompt = "Summarize the room for today";
  engines.set("alpha", async input => ({ text: input.text.includes("Beta answered the question you asked it")
    ? "Thanks, digest final."
    : `Digest: budget 42. [ask] @Beta can you confirm the budget?\n${tool("cron.add", { in: "10m", prompt: "spawn another digest" })}` }));
  engines.set("beta", async () => ({ text: "Confirmed: 42." }));
  const job = await createSchedule(room.id, "digest", "Daily digest", prompt);
  expect(job).toMatchObject({ chatType: "group", larkChatId: room.id, deliveryMode: "agent" });

  await scheduler.runJobNow(job.id);
  await until(async () => (calls.get("alpha")?.length ?? 0) >= 2); await idle();

  // One visible input, authored by the schedule's creator, labelled, delivered only to Alpha.
  const posts = await scheduledPosts(room.id);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ author_type: "user", author_id: "owner" });
  expect(await hub.store.db.all("SELECT bot_id FROM deliveries WHERE message_id=?", [posts[0]!.id])).toEqual([{ bot_id: "alpha" }]);
  const text = await roomText(room.id);
  expect(text).toContain(`⏰ Scheduled task · Daily digest\n${prompt}`);
  expect(text).toContain("Digest: budget 42.");

  // The engine ran once for the firing, as an ordinary room turn: room context
  // (Gamma's earlier exchange) and the scheduled-run rules, not a private cron run.
  const fired = scheduledCalls("alpha", prompt);
  expect(fired).toHaveLength(1);
  expect(fired[0]!.text).toContain("[Earlier posts in group");
  expect(fired[0]!.text).toContain("Noted: the launch budget is 42.");
  expect(fired[0]!.instructions).toContain("This scheduled run must not create, remove, or modify schedules.");
  expect(fired[0]!.conversationKey).toBe(`lark:${room.id}`);

  // The reply's hand-off reached Beta, and Beta's answer came back to Alpha.
  expect(calls.get("beta")).toHaveLength(1);
  expect(calls.get("beta")![0]!.text).toContain("Alpha asked you a question with [ask] @Beta in its reply");
  expect(calls.get("alpha")!.at(-1)!.text).toContain("Confirmed: 42.");
  expect(calls.get("alpha")!.at(-1)!.instructions).not.toContain("This scheduled run must not");
  expect(calls.get("gamma")).toHaveLength(1);

  // A schedule cannot copy itself from inside its own run.
  expect(await store.list()).toHaveLength(1);
  expect(text).toContain("Scheduled runs cannot create, remove, toggle, or run other schedules; the request was ignored.");
  const after = (await store.get(job.id))!;
  expect(after).toMatchObject({ enabled: true, failureCount: 0 });

  // A replayed firing returns the same input and runs nothing again.
  const run = (await hub.store.db.get<{ fire_id: string; message_id: string }>("SELECT fire_id,message_id FROM group_schedule_runs WHERE job_id=?", [job.id]))!;
  const replay = { conversationId: room.id, jobId: job.id, fireId: run.fire_id, prompt, title: "Daily digest", locale: "en" };
  expect(await alpha.transport.request("groupSchedule.fire", replay)).toEqual({ messageId: run.message_id, duplicate: true });
  await expect(alpha.transport.request("groupSchedule.fire", { ...replay, prompt: "Different prompt" })).rejects.toThrow("idempotency_conflict");
  // The firing Bot is the authenticated worker, never a parameter: Beta
  // naming Alpha's task posts nothing for anyone.
  await expect(channels[1]!.transport.request("groupSchedule.fire", replay)).rejects.toThrow("group_schedule_unregistered");
  await idle();
  expect(scheduledCalls("alpha", prompt)).toHaveLength(1);
  expect(await scheduledPosts(room.id)).toHaveLength(1);

  // Where every member answers un-addressed posts, a firing still wakes only its own Bot.
  const latest = await hub.store.groupSettings("owner", room.id);
  await hub.store.updateGroup("owner", room.id, { title: room.title, botIds: room.botIds, expectedTitle: room.title, expectedBotIds: room.botIds,
    expectedRevision: latest.revision, policy: { mode: "parallel", maxRounds: 1, botOrder: [...ids] } });
  const [betaCalls, gammaCalls] = [calls.get("beta")!.length, calls.get("gamma")!.length];
  const parallel = await createSchedule(room.id, "parallel", "Parallel digest", "Parallel room check");
  await scheduler.runJobNow(parallel.id); await until(async () => scheduledCalls("alpha", "Parallel room check").length === 1); await idle();
  const [last] = (await scheduledPosts(room.id)).filter(post => !posts.some(first => first.id === post.id));
  expect(await hub.store.db.all("SELECT bot_id FROM deliveries WHERE message_id=?", [last!.id])).toEqual([{ bot_id: "alpha" }]);
  expect([calls.get("beta")!.length, calls.get("gamma")!.length]).toEqual([betaCalls, gammaCalls]);
}, 45_000);

it("topics fire in the topic; legacy direct, muted and older-Hub runs stay private; archived, removed and busy rooms never run", async () => {
  const room = await hub.store.createConversation("owner", ["alpha", "beta"], "Team", "team-room", { type: "group" });
  const topic = await hub.store.createConversation("owner", ["alpha", "beta"], "Release topic", "release-topic", { parentId: room.id });
  const topicJob = await createSchedule(topic.id, "topic", "Topic check", "Check the release topic");
  await scheduler.runJobNow(topicJob.id); await until(async () => scheduledCalls("alpha", "Check the release topic").length === 1); await idle();
  expect(await scheduledPosts(topic.id)).toHaveLength(1);
  expect(await scheduledPosts(room.id)).toHaveLength(0);
  // A one-time task fires once under its scheduler claim, then stays done.
  const once = await createSchedule(topic.id, "once", "Once check", "One time topic check", { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() });
  await scheduler.runJobNow(once.id); await until(async () => scheduledCalls("alpha", "One time topic check").length === 1); await idle();
  const onceRun = (await hub.store.db.get<{ fire_id: string }>("SELECT fire_id FROM group_schedule_runs WHERE job_id=?", [once.id]))!;
  // Keyed by the scheduler's one-time claim, which a completed run then clears.
  expect(onceRun.fire_id).toMatch(/^once:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(await store.get(once.id)).toMatchObject({ enabled: false });
  await scheduler.runJobNow(once.id); await idle();
  expect(scheduledCalls("alpha", "One time topic check")).toHaveLength(1);
  expect(await scheduledPosts(topic.id)).toHaveLength(2);

  // A direct chat keeps the legacy private run: no visible input, engine run by the scheduler.
  const direct = await hub.store.createConversation("owner", ["alpha"], "Alpha", "alpha-direct");
  const directJob = await createSchedule(direct.id, "direct", "Direct check", "Check my inbox");
  await scheduler.runJobNow(directJob.id); await until(async () => scheduledCalls("alpha", "Check my inbox").length === 1); await idle();
  expect(await scheduledPosts(direct.id)).toHaveLength(0);
  expect(scheduledCalls("alpha", "Check my inbox")[0]!.text).not.toContain("Scheduled task");

  // A muted group job and an older Hub keep the legacy run too.
  const muted = await store.add({ channel: "lark", chatId: topicJob.chatId, userId: topicJob.userId, chatType: "group", conversationKey: topicJob.conversationKey,
    larkChatId: topic.id, cronExpr: "0 9 * * 1-5", prompt: "Muted group check", description: "Muted", mute: true });
  await scheduler.runJobNow(muted.id); await until(async () => scheduledCalls("alpha", "Muted group check").length === 1); await idle();
  const capabilities = alpha.transport.capabilities;
  alpha.transport.capabilities = capabilities.filter(value => value !== GROUP_SCHEDULES_CAPABILITY);
  const legacy = await createSchedule(room.id, "legacy", "Legacy hub", "Old hub group check");
  await scheduler.runJobNow(legacy.id); await until(async () => scheduledCalls("alpha", "Old hub group check").length === 1); await idle();
  alpha.transport.capabilities = capabilities;
  expect(scheduledCalls("alpha", "Old hub group check")[0]!.text).not.toContain("Scheduled task");
  expect(scheduledCalls("alpha", "Muted group check")[0]!.text).not.toContain("Scheduled task");
  expect(await scheduledPosts(room.id)).toHaveLength(0);
  expect(await scheduledPosts(topic.id)).toHaveLength(2);
  // An older Gateway strips the Hub's marker; it is never trusted from elsewhere.
  expect(messageSchema.parse({ ...(await hub.store.snapshot("owner", topic.id)).messages[0], groupSchedule: { jobId: "00000000", fireId: "x" } })).not.toHaveProperty("groupSchedule");

  // During a running discussion the firing is refused (and retried by the next fire), not queued into it.
  let release!: () => void; const hold = new Promise<void>(resolve => { release = resolve; });
  engines.set("alpha", async input => { if (input.text.includes("Pick a database")) await hold; return { text: "alpha view" }; });
  const settings = await hub.store.groupSettings("owner", room.id);
  await hub.store.updateGroup("owner", room.id, { title: room.title, botIds: room.botIds, expectedTitle: room.title, expectedBotIds: room.botIds,
    expectedRevision: settings.revision, policy: { mode: "sequential", maxRounds: 1, botOrder: ["alpha", "beta"] } });
  const revision = (await hub.groupDiscussions.view("owner", room.id)).settings.revision;
  await hub.groupDiscussions.start("owner", room.id, { requestId: "busy", revision, text: "Pick a database" });
  await until(async () => (calls.get("alpha") ?? []).some(call => call.text.includes("Pick a database")));
  const busy = await createSchedule(room.id, "busy", "Busy room", "Busy room check");
  await scheduler.runJobNow(busy.id);
  expect(await store.get(busy.id)).toMatchObject({ enabled: true, failureCount: 1 });
  expect((await store.get(busy.id))!.lastError).toContain("group_discussion_active");
  release(); await idle();
  expect(scheduledCalls("alpha", "Busy room check")).toHaveLength(0);

  // A removed Bot or an archived room disables the job without posting or running anything.
  await hub.store.updateConversation("owner", topic.id, { archived: true });
  await scheduler.runJobNow(topicJob.id);
  expect((await store.get(topicJob.id))!.lastError).toContain("conversation_archived");
  const current = (await hub.store.conversations("owner")).find(value => value.id === room.id)!;
  const latest = await hub.store.groupSettings("owner", room.id);
  await hub.store.updateGroup("owner", room.id, { title: room.title, botIds: ["beta"], expectedTitle: room.title, expectedBotIds: current.botIds,
    expectedRevision: latest.revision, policy: { mode: "mentions", maxRounds: 1, botOrder: ["beta"] } });
  await scheduler.runJobNow(busy.id);
  expect(await store.get(busy.id)).toMatchObject({ enabled: false });
  expect((await store.get(busy.id))!.lastError).toContain("bot_forbidden");
  await idle();
  expect(await scheduledPosts(room.id)).toHaveLength(0);
  expect(await scheduledPosts(topic.id)).toHaveLength(2);
  expect(scheduledCalls("alpha", "Busy room check")).toHaveLength(0);
  expect(scheduledCalls("alpha", "Check the release topic")).toHaveLength(1);
}, 60_000);

it("Stop on the whole group cancels a firing's turn like any room turn, and the firing never runs again", async () => {
  const room = await hub.store.createConversation("owner", ["alpha", "beta"], "Night room", "night-room", { type: "group" });
  let started = false;
  engines.set("alpha", async input => {
    if (input.text.includes("Long nightly job")) {
      started = true;
      await new Promise<void>(resolve => { if (input.abortSignal?.aborted) resolve(); else input.abortSignal?.addEventListener("abort", () => resolve(), { once: true }); });
      input.abortSignal?.throwIfAborted();
    }
    return { text: "alpha ok" };
  });
  const job = await createSchedule(room.id, "nightly", "Nightly", "Long nightly job");
  await scheduler.runJobNow(job.id);
  // The firing settled when the input was posted; the turn is ordinary room work now.
  expect(await store.get(job.id)).toMatchObject({ enabled: true, failureCount: 0 });
  await until(async () => started);
  const auth = await token(hub, "device_stop");
  const stopped = await fetch(`${hub.url}/api/groups/${room.id}/stop`, { method: "POST", headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" }, body: "{}" });
  expect(stopped.status).toBe(200);
  await idle();
  const [post] = await scheduledPosts(room.id);
  expect(await hub.store.db.all("SELECT bot_id,status FROM deliveries WHERE message_id=?", [post!.id])).not.toContainEqual(expect.objectContaining({ status: "pending" }));
  expect(scheduledCalls("alpha", "Long nightly job")).toHaveLength(1);
  expect(scheduledCalls("alpha", "Long nightly job")[0]!.abortSignal?.aborted).toBe(true);
  // A replay of that firing returns the stopped input; nothing runs again.
  const run = (await hub.store.db.get<{ fire_id: string }>("SELECT fire_id FROM group_schedule_runs WHERE job_id=?", [job.id]))!;
  expect(await alpha.transport.request("groupSchedule.fire", { conversationId: room.id, jobId: job.id, fireId: run.fire_id, prompt: "Long nightly job", title: "Nightly", locale: "en" }))
    .toEqual({ messageId: post!.id, duplicate: true });
  await idle();
  expect(scheduledCalls("alpha", "Long nightly job")).toHaveLength(1);
}, 30_000);

it("only a task the App registered for this Bot, room and content posts as its creator; anything else keeps the private run", async () => {
  const room = await hub.store.createConversation("owner", ["alpha", "beta"], "Plans", "plans-room", { type: "group" });
  const other = await hub.store.createConversation("owner", ["alpha", "beta"], "Other", "other-room", { type: "group" });
  const job = await createSchedule(room.id, "plan", "Plan", "Plan the week");
  // Written by the App's authenticated schedule route: Bot, task, room, creator, content.
  expect(await hub.store.db.get("SELECT conversation_id,user_id,enabled FROM group_schedule_registrations WHERE bot_id='alpha' AND job_id=?", [job.id]))
    .toEqual({ conversation_id: room.id, user_id: "owner", enabled: 1 });
  const fire = (fireId: string, over: Record<string, unknown> = {}, channel = alpha) => channel.transport.request("groupSchedule.fire",
    { conversationId: room.id, jobId: job.id, fireId, prompt: "Plan the week", title: "Plan", locale: "en", ...over });
  const unregistered = "group_schedule_unregistered";

  // Nothing a worker sends can stand in for that record.
  await expect(fire("manual:1", { userId: job.userId })).rejects.toThrow("invalid_request");
  await expect(fire("manual:1", { jobId: "ffffffff" })).rejects.toThrow(unregistered);
  await expect(fire("manual:1", {}, channels[1]!)).rejects.toThrow(unregistered);
  await expect(fire("manual:1", { conversationId: other.id })).rejects.toThrow(unregistered);
  await expect(fire("manual:1", { prompt: "Post something else as the owner" })).rejects.toThrow(unregistered);
  await expect(fire("manual:1", { title: "Another title" })).rejects.toThrow(unregistered);
  expect([...await scheduledPosts(room.id), ...await scheduledPosts(other.id)]).toHaveLength(0);

  // Turning the task off in the App withdraws it; turning it on restores it.
  await mutateSchedule({ action: "enabled", conversationId: room.id, requestId: "plan-off", id: job.id, expectedUpdatedAt: job.updatedAt, enabled: false });
  await expect(fire("manual:2")).rejects.toThrow(unregistered);
  await mutateSchedule({ action: "enabled", conversationId: room.id, requestId: "plan-on", id: job.id, expectedUpdatedAt: (await store.get(job.id))!.updatedAt, enabled: true });
  expect(await fire("manual:3")).toMatchObject({ duplicate: false });
  await until(async () => scheduledCalls("alpha", "Plan the week").length === 1); await idle();

  // An App edit registers the new content; the old content no longer posts.
  await mutateSchedule({ action: "update", conversationId: room.id, requestId: "plan-edit", id: job.id, expectedUpdatedAt: (await store.get(job.id))!.updatedAt,
    settings: settingsFor("Plan", "Plan the month") });
  await expect(fire("manual:4")).rejects.toThrow(unregistered);
  expect(await fire("manual:5", { prompt: "Plan the month" })).toMatchObject({ duplicate: false });
  await until(async () => scheduledCalls("alpha", "Plan the month").length === 1); await idle();
  const posts = await scheduledPosts(room.id);
  expect(posts.map(post => [post.author_type, post.author_id])).toEqual([["user", "owner"], ["user", "owner"]]);

  // Removing it in the App ends it.
  await mutateSchedule({ action: "remove", conversationId: room.id, requestId: "plan-remove", id: job.id, expectedUpdatedAt: (await store.get(job.id))!.updatedAt });
  expect(await hub.store.db.get("SELECT 1 FROM group_schedule_registrations WHERE job_id=?", [job.id])).toBeFalsy();
  await expect(fire("manual:6", { prompt: "Plan the month" })).rejects.toThrow(unregistered);

  // Through the scheduler: a task made in chat (even carrying the owner's own
  // numeric reference), one naming someone else, a one-time chat task, and an
  // App task whose content changed elsewhere all keep the private run. Nothing
  // is posted under anyone's name, and none of them is turned off.
  const base = { channel: "lark" as const, chatId: job.chatId, chatType: "group" as const, conversationKey: job.conversationKey, larkChatId: room.id,
    cronExpr: "0 9 * * 1-5", deliveryMode: "agent" as const };
  const chatMade = await store.add({ ...base, userId: job.userId, prompt: "Chat made check", description: "Chat made" });
  const stranger = await store.add({ ...base, userId: job.userId + 1, prompt: "Stranger check", description: "Stranger" });
  const onceInChat = await store.add({ ...base, userId: job.userId, prompt: "One time chat check", description: "Once in chat", runOnce: true,
    targetAt: new Date(Date.now() + 3_600_000).toISOString() });
  const tampered = await createSchedule(room.id, "tamper", "Tamper", "Approved text");
  await store.update(tampered.id, { prompt: "Changed outside the App" }, tampered.updatedAt);
  for (const [id, prompt] of [[chatMade.id, "Chat made check"], [stranger.id, "Stranger check"], [onceInChat.id, "One time chat check"], [tampered.id, "Changed outside the App"]] as const) {
    await scheduler.runJobNow(id); await until(async () => scheduledCalls("alpha", prompt).length === 1); await idle();
    expect(scheduledCalls("alpha", prompt)[0]!.text).not.toContain("Scheduled task");
    expect((await store.get(id))!.failureCount).toBe(0);
  }
  for (const id of [chatMade.id, stranger.id, tampered.id]) expect(await store.get(id)).toMatchObject({ enabled: true });
  expect(await store.get(onceInChat.id)).toMatchObject({ enabled: false });
  await scheduler.runJobNow(onceInChat.id); await idle();
  expect(scheduledCalls("alpha", "One time chat check")).toHaveLength(1);
  expect(await scheduledPosts(room.id)).toHaveLength(2);

  // A registered task whose creator has since left the room is turned off without posting.
  const left = await createSchedule(room.id, "left", "Left", "Former member check");
  await hub.store.db.run("INSERT INTO users(id,name,role) VALUES('former','Former','member')");
  await hub.store.db.run("UPDATE group_schedule_registrations SET user_id='former' WHERE job_id=?", [left.id]);
  await scheduler.runJobNow(left.id);
  expect(await store.get(left.id)).toMatchObject({ enabled: false });
  expect((await store.get(left.id))!.lastError).toContain("conversation_forbidden");
  await idle();
  expect(scheduledCalls("alpha", "Former member check")).toHaveLength(0);
  expect(await scheduledPosts(room.id)).toHaveLength(2);
}, 60_000);
