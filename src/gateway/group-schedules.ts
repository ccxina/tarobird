import { GROUP_SCHEDULE_UNREGISTERED, GROUP_SCHEDULES_CAPABILITY, groupScheduleFireResultSchema } from "../client-protocol/group-schedules.js";
import { CronAccessDeniedError } from "../runtime/cron-errors.js";
import type { CronExecutionResult, CronExecutor } from "../runtime/cron-scheduler.js";
import type { CronJobRecord } from "../state/cron-store-schema.js";
import type { CronStore } from "../state/cron-store.js";

/** The room no longer accepts this schedule's input: it was archived, the Bot
 * or the schedule's registered creator left it, or it is not a group room.
 * The job is disabled like any schedule whose chat lost authorization. */
const ROOM_UNAVAILABLE = new Set(["bot_forbidden", "bot_deleted", "conversation_archived", "conversation_forbidden",
  "conversation_not_found", "group_schedule_not_group"]);

/** Orca parity: an agent-mode schedule in a group room or topic fires as a
 * visible input there. Direct chats, reminders, muted runs, and an older Hub
 * keep the legacy private run. */
export function isGroupScheduleRun(job: CronJobRecord, hubCapabilities: readonly string[]): boolean {
  return job.channel === "lark" && !!job.larkChatId?.startsWith("gw_") && job.chatType === "group"
    && job.deliveryMode !== "notify" && !job.mute && hubCapabilities.includes(GROUP_SCHEDULES_CAPABILITY);
}

/** Wraps the Gateway's cron executor. A group firing only asks the Hub to post
 * the input; the Bot then answers it through its ordinary room delivery, so
 * the engine never runs inside the scheduler for it. */
export function withGroupScheduleRuns(
  hub: { capabilities: readonly string[]; request(method: string, params: unknown): Promise<unknown> },
  cronStore: () => Pick<CronStore, "get"> | undefined,
  legacy: CronExecutor,
): CronExecutor {
  return async (job, signal, lifecycle): Promise<void | CronExecutionResult> => {
    if (!isGroupScheduleRun(job, hub.capabilities)) return legacy(job, signal, lifecycle);
    const started = lifecycle?.deferTimeoutUntilStarted();
    signal?.throwIfAborted();
    // Admission first: claims a one-shot, or rejects a recurring job that was
    // edited, disabled or removed since this firing was scheduled.
    await started?.();
    signal?.throwIfAborted();
    const claim = job.runOnce ? (await cronStore()?.get(job.id))?.runOnceExecution : undefined;
    if (job.runOnce && !claim) throw new Error("schedule_conflict");
    // Stable for this one firing: a replayed request, or a second worker of
    // the same Bot firing the same minute, returns the input already posted.
    const fireId = claim ? `once:${claim.id}` : `cron:${job.updatedAt}:${new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString()}`;
    try {
      // Names the job only; the Hub decides whose post this is from its own
      // record of the App mutation that created or last edited it.
      groupScheduleFireResultSchema.parse(await hub.request("groupSchedule.fire", {
        conversationId: job.larkChatId, jobId: job.id, fireId, prompt: job.prompt,
        ...(job.description ? { title: job.description } : {}), ...(job.locale ? { locale: job.locale } : {}),
      }));
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      // Made in chat, by an older Host, or changed outside the App: the Hub
      // will not attribute it to anyone, so it keeps the private run. The
      // admission above is memoized, so the legacy run does not claim again.
      if (code === GROUP_SCHEDULE_UNREGISTERED) return legacy(job, signal, lifecycle);
      if (ROOM_UNAVAILABLE.has(code)) throw new CronAccessDeniedError(`group schedule room unavailable: ${code}`);
      throw error;
    }
    return { outcome: "completed" };
  };
}
