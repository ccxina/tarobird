import { z } from "zod";
import { idSchema } from "./index.js";

/** Hub → worker (`instance.ready`): an agent-mode schedule in a group room or
 * topic may fire as a visible room input (`groupSchedule.fire`) instead of a
 * private engine run. Workers without it, and Hubs without it, keep the
 * legacy cron run. */
export const GROUP_SCHEDULES_CAPABILITY = "groups.schedules.v1";

/** Worker → Hub: one firing of one of this Bot's own schedules. `fireId` is
 * stable for that firing, so a replayed request returns the same input. The
 * request never names a user: the Hub posts as the user who registered this
 * job, room and content through the App, or answers
 * `GROUP_SCHEDULE_UNREGISTERED` and the worker keeps its private run. */
export const groupScheduleFireSchema = z.object({
  conversationId: idSchema,
  jobId: z.string().regex(/^[a-f0-9]{8}$/),
  fireId: z.string().min(1).max(128).regex(/^[A-Za-z0-9:._-]+$/),
  prompt: z.string().min(1).max(4000),
  title: z.string().max(200).optional(),
  locale: z.string().max(16).optional(),
}).strict();
export type GroupScheduleFire = z.infer<typeof groupScheduleFireSchema>;

/** The Hub has no matching, enabled registration for this job: it was made
 * in chat or by an older Host, changed outside the App, or turned off. */
export const GROUP_SCHEDULE_UNREGISTERED = "group_schedule_unregistered";

export const groupScheduleFireResultSchema = z.object({ messageId: idSchema, duplicate: z.boolean() });
export type GroupScheduleFireResult = z.infer<typeof groupScheduleFireResultSchema>;

/** Hub-stamped on the delivery of a scheduled room input to its own Bot only.
 * Never derived from text or a client message ID. */
export const groupScheduleTurnSchema = z.object({ jobId: z.string().regex(/^[a-f0-9]{8}$/), fireId: z.string().min(1).max(128) });
export type GroupScheduleTurn = z.infer<typeof groupScheduleTurnSchema>;

const LABELS: Record<string, string> = { zh: "⏰ 定时任务", en: "⏰ Scheduled task", ja: "⏰ 定期タスク" };

/** The visible room text: a short label (with the schedule's title, when set)
 * followed by the schedule's prompt, which is what the Bot answers. */
export function groupScheduleText(input: Pick<GroupScheduleFire, "prompt" | "title" | "locale">): string {
  const label = LABELS[(input.locale ?? "zh").slice(0, 2)] ?? LABELS.en!;
  const title = input.title?.trim();
  return `${label}${title ? ` · ${title}` : ""}\n${input.prompt}`;
}
