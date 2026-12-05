import { z } from "zod";

// Only the Hub workflow runner can select this question policy. The App runner
// uses a separate settlement-only context.
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const teamworkTurnSchema = z.object({
  runId: id,
  nodeId: id,
  goal: z.string().max(1000),
  policy: z.literal("auto_resolve"),
}).strict();
export type TeamworkTurn = z.infer<typeof teamworkTurnSchema>;

export const TEAMWORK_BACKGROUND_CAPABILITY = "teamwork.background.v1";
export const clientTeamworkTurn = { policy: "client_background" } as const;
export const storedTeamworkTurnSchema = z.discriminatedUnion("policy", [
  teamworkTurnSchema,
  z.object({ policy: z.literal("client_background") }).strict(),
]);
export type StoredTeamworkTurn = z.infer<typeof storedTeamworkTurnSchema>;
