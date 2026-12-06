import { z } from "zod";

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const teamworkHostKeySchema = z.string().min(1).max(128);
export const TEAMWORK_STOP_CAPABILITY = "teamwork.stop.v1";
export const TEAMWORK_PEER_STOP_PATH = "/api/bot-messages/teamwork-stop";
export const TEAMWORK_PEER_STOP_TARGET = "teamwork_stop";

export const teamworkWorkBindingSchema = z.object({
  sourceKey: teamworkHostKeySchema,
  scopeId: id,
}).strict();
export type TeamworkWorkBinding = z.infer<typeof teamworkWorkBindingSchema>;

export const teamworkStopInputSchema = z.object({ conversationId: id, messageId: id }).strict();
export const teamworkWorkOutcomeSchema = z.enum(["cancelled", "pending", "unsupported", "unattributed", "settled"]);
export type TeamworkWorkOutcome = z.infer<typeof teamworkWorkOutcomeSchema>;
export const teamworkTaskStopReceiptSchema = z.object({
  taskId: id,
  outcome: teamworkWorkOutcomeSchema,
}).strict();
export type TeamworkTaskStopReceipt = z.infer<typeof teamworkTaskStopReceiptSchema>;
export const teamworkWorkerStopSchema = z.object({
  foreground: teamworkWorkOutcomeSchema,
  background: z.array(teamworkTaskStopReceiptSchema).max(128).default([]),
  backgroundUnknown: z.enum(["pending", "unsupported", "unattributed"]).optional(),
}).strict();
export type TeamworkWorkerStop = z.infer<typeof teamworkWorkerStopSchema>;

export const teamworkCancellationSchema = z.object({
  cancelled: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  unsupported: z.number().int().nonnegative(),
  unattributed: z.number().int().nonnegative(),
  settled: z.number().int().nonnegative(),
}).strict();
export type TeamworkCancellation = z.infer<typeof teamworkCancellationSchema>;

export function emptyTeamworkCancellation(): TeamworkCancellation {
  return { cancelled: 0, pending: 0, unsupported: 0, unattributed: 0, settled: 0 };
}
