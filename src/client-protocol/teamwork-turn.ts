import { z } from "zod";

// This context is attached only by a Hub workflow runner. Ordinary message text and
// client-supplied request IDs never select a question policy.
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const teamworkTurnSchema = z.object({
  runId: id,
  nodeId: id,
  goal: z.string().max(1000),
  policy: z.literal("auto_resolve"),
}).strict();
export type TeamworkTurn = z.infer<typeof teamworkTurnSchema>;
