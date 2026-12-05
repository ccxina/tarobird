import { z } from "zod";
import { idSchema } from "./index.js";

export const MAX_RUN_STEER_MARKS = 64;
export const runSteerMarksSchema = z.array(z.object({
  requestId: idSchema,
  userId: idSchema.optional(),
  targetId: idSchema.optional(),
  beforeText: z.number().int().nonnegative(),
}).strict()).max(MAX_RUN_STEER_MARKS);

export type RunSteerMark = z.infer<typeof runSteerMarksSchema>[number];
export type SteerInputIdentity = Required<Omit<RunSteerMark, "beforeText">>;
