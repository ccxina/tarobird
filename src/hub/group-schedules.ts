import { createHash } from "node:crypto";
import type { Conversation, Message } from "../client-protocol/index.js";
import { GROUP_SCHEDULE_UNREGISTERED, groupScheduleFireSchema, groupScheduleText, type GroupScheduleFireResult, type GroupScheduleTurn } from "../client-protocol/group-schedules.js";
import type { ScheduleMutation } from "../client-protocol/schedules.js";
import { HubError, type HubStore } from "./store.js";

/** `group_schedule_runs` (database.ts) keeps each posted firing for a week
 * so a replayed request settles to the same input. */
const RETENTION_MS = 7 * 24 * 60 * 60_000;
const ACTIVE_DISCUSSION = "('running','pausing','paused','ending')";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** The visible content a user approved: the same trimmed prompt and title the
 * worker stores and later fires. */
const contentHash = (prompt: string, title: string | undefined) => digest(["group-schedule-content", prompt, title ?? ""]);
type RunRow = { conversation_id: string; message_id: string; payload_hash: string };
type Registration = { conversation_id: string; user_id: string; content_hash: string; enabled: number; single_use: number };

/** Orca parity for automations in a group room: a firing of a Bot's own
 * agent-mode schedule becomes a post by the schedule's creator, addressed only
 * to that Bot, which then answers it through the ordinary room delivery (room
 * context, hand-offs, queue, Stop). Nothing here runs an engine.
 *
 * Authority comes only from `group_schedule_registrations`, which only the
 * App's authenticated schedule route writes: the user, room and content of
 * the task they created or last edited there. A worker's request names a job;
 * it never names the person the post is attributed to. */
export class HubGroupSchedules {
  constructor(private readonly store: HubStore) {}

  /** Called after the Bot accepted the user's schedule mutation. A schedule
   * without a registration (older worker, created in chat, edited elsewhere)
   * keeps the worker's private run. */
  async recordMutation(botId: string, userId: string, conversation: Pick<Conversation, "id" | "type">, mutation: ScheduleMutation, result: { ok: boolean; id?: string; enabled?: boolean }): Promise<void> {
    if (!result.ok || conversation.type !== "group") return;
    const db = this.store.db;
    await db.transaction(async () => {
      const mutationHash = digest(mutation);
      const previous = await db.get<{ payload_hash: string }>(
        "SELECT payload_hash FROM group_schedule_mutations WHERE bot_id=? AND user_id=? AND request_id=?", [botId, userId, mutation.requestId]);
      if (previous) {
        if (previous.payload_hash !== mutationHash) throw new HubError("schedule_conflict", 409);
        return;
      }
      await db.run("INSERT INTO group_schedule_mutations(bot_id,user_id,request_id,payload_hash) VALUES(?,?,?,?)",
        [botId, userId, mutation.requestId, mutationHash]);
      const now = Date.now();
      if (mutation.action === "remove") {
        await db.run("DELETE FROM group_schedule_registrations WHERE bot_id=? AND job_id=? AND conversation_id=?", [botId, mutation.id, conversation.id]);
      } else if (mutation.action === "enabled") {
        await db.run("UPDATE group_schedule_registrations SET enabled=?, updated_at=? WHERE bot_id=? AND job_id=? AND conversation_id=?",
          [mutation.enabled ? 1 : 0, now, botId, mutation.id, conversation.id]);
      } else {
        const jobId = mutation.action === "create" ? result.id : mutation.id;
        if (!jobId || !/^[a-f0-9]{8}$/.test(jobId)) return;
        // Editing a legacy job does not turn it on. An older worker may not
        // report its state, so only a new create is enabled by default.
        const enabled = mutation.action === "create" || result.enabled === true;
        await db.run(`INSERT INTO group_schedule_registrations(bot_id,job_id,conversation_id,user_id,content_hash,enabled,single_use,updated_at) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(bot_id,job_id) DO UPDATE SET conversation_id=excluded.conversation_id, user_id=excluded.user_id, content_hash=excluded.content_hash, single_use=excluded.single_use, updated_at=excluded.updated_at`,
          [botId, jobId, conversation.id, userId, contentHash(mutation.settings.prompt, mutation.settings.title), enabled ? 1 : 0, mutation.settings.timing.kind === "once" ? 1 : 0, now]);
      }
    });
  }

  async fire(botId: string, raw: unknown): Promise<GroupScheduleFireResult> {
    const input = groupScheduleFireSchema.parse(raw);
    const db = this.store.db;
    const payloadHash = digest([input.conversationId, input.prompt, input.title ?? null, input.locale ?? null]);
    const committed = await db.transaction(async () => {
      const prior = await db.get<RunRow>("SELECT conversation_id,message_id,payload_hash FROM group_schedule_runs WHERE bot_id=? AND job_id=? AND fire_id=?", [botId, input.jobId, input.fireId]);
      // A replay returns the input it already posted, even after a later
      // membership change: the firing happened once and is not re-run.
      if (prior) {
        if (prior.payload_hash !== payloadHash || prior.conversation_id !== input.conversationId) throw new HubError("idempotency_conflict", 409);
        return { result: { messageId: prior.message_id, duplicate: true } };
      }
      // Only this Bot's own task, registered by a user for this room with this
      // exact content, and not turned off or removed since.
      const registration = await db.get<Registration>("SELECT conversation_id,user_id,content_hash,enabled,single_use FROM group_schedule_registrations WHERE bot_id=? AND job_id=?", [botId, input.jobId]);
      if (!registration || !registration.enabled || registration.conversation_id !== input.conversationId
        || registration.content_hash !== contentHash(input.prompt, input.title)) throw new HubError(GROUP_SCHEDULE_UNREGISTERED, 409);
      const conversation = await this.store.conversationInTransaction(input.conversationId);
      if (conversation.type !== "group" || conversation.ticket || conversation.hidden) throw new HubError("group_schedule_not_group", 409);
      if (conversation.archived || conversation.parentId && (await this.store.conversationInTransaction(conversation.parentId)).archived) throw new HubError("conversation_archived", 409);
      // The Bot and the registered creator must both still be in the room.
      await this.store.requireBot(botId, conversation.id);
      await this.store.requireMember(registration.user_id, conversation.id);
      if (await db.get(`SELECT 1 FROM group_discussions WHERE conversation_id=? AND status IN ${ACTIVE_DISCUSSION}`, [conversation.id])) {
        throw new HubError("group_discussion_active", 409);
      }
      const userId = registration.user_id;
      const sent = await this.store.sendMessageInTransaction(userId, {
        conversationId: conversation.id,
        clientMsgId: `gsched_${digest([botId, input.jobId, input.fireId]).slice(0, 32)}`,
        text: groupScheduleText(input), attachments: [], previewUrl: null,
        // Explicitly addressed: never fanned out to every member or rerouted
        // to the room's default responder.
        mentions: [`local:${botId}`], parallelCapable: true, designatedCapable: true,
      });
      if (sent.duplicate) throw new HubError("idempotency_conflict", 409);
      const now = Date.now();
      await db.run(`INSERT INTO group_schedule_runs(bot_id,job_id,fire_id,conversation_id,user_id,message_id,payload_hash,created_at)
        VALUES(?,?,?,?,?,?,?,?)`, [botId, input.jobId, input.fireId, conversation.id, userId, sent.message.id, payloadHash, now]);
      if (registration.single_use) {
        await db.run("UPDATE group_schedule_registrations SET enabled=0,updated_at=? WHERE bot_id=? AND job_id=?", [now, botId, input.jobId]);
      }
      await db.run("DELETE FROM group_schedule_runs WHERE created_at<?", [now - RETENTION_MS]);
      await db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [now, `bot:${botId}`, "group.schedule_fired",
        JSON.stringify({ conversationId: conversation.id, jobId: input.jobId, messageId: sent.message.id })]);
      return { result: { messageId: sent.message.id, duplicate: false }, event: sent.event };
    });
    if (committed.event) this.store.emitCommitted([committed.event]);
    return committed.result;
  }

  /** The scheduled-run marker for this Bot's own delivery of the input. */
  async deliveryMessage<T extends Message>(botId: string, message: T): Promise<T & { groupSchedule?: GroupScheduleTurn }> {
    if (message.authorType !== "user" || message.botSource || !message.clientMsgId?.startsWith("gsched_")) return message;
    const row = await this.store.db.serial(() => this.store.db.get<{ job_id: string; fire_id: string }>(
      "SELECT job_id,fire_id FROM group_schedule_runs WHERE message_id=? AND bot_id=? AND conversation_id=?", [message.id, botId, message.conversationId]));
    return row ? { ...message, groupSchedule: { jobId: row.job_id, fireId: row.fire_id } } : message;
  }
}
