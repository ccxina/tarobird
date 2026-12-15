import { z } from "zod";
import { idSchema } from "./index.js";

export const restartBlockerSchema = z.object({
  type: z.enum(["run", "approval", "async_question", "native_choice", "batch", "queue", "cron", "bus", "transport", "native_work"]),
  count: z.number().int().positive().safe(),
}).strict();

export const botRestartCancelSchema = z.object({ generation: idSchema }).strict();
export const botRestartStatusSchema = z.object({
  phase: z.enum(["none", "requesting", "unconfirmed", "waiting", "retiring", "replacing", "replaced", "cancelled"]),
  generation: idSchema.optional(),
  waitedSeconds: z.number().int().nonnegative().optional(),
  blockers: z.array(restartBlockerSchema).max(10).nullable(),
  canCancel: z.boolean(),
  maintenance: z.enum(["host_drain", "cli_update"]).optional(),
});

export type RestartBlocker = z.infer<typeof restartBlockerSchema>;
export type BotRestartStatus = z.infer<typeof botRestartStatusSchema>;
