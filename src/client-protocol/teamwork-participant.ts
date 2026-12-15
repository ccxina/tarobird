import { z } from "zod";
import { idSchema } from "./index.js";
import { teamworkEntryNodes, teamworkWorkflowConfigSchema, TEAMWORK_GOAL_MAX, type TeamworkWorkflowConfig } from "./teamwork.js";
import { teamworkHostKeySchema } from "./teamwork-stop.js";

export const TEAMWORK_CONTINUE_CAPABILITY = "teamwork.continue.v1";
export const TEAMWORK_PARTICIPANT_CAPABILITY = "teamwork.participant.v1";
export const TEAMWORK_PARTICIPANT_ROUTE = "/api/group-mail/teamwork-step";
export const teamworkParticipantId = z.string().regex(/^twp_[a-f0-9]{32}$/);

export function teamworkCoordinator(config: Pick<TeamworkWorkflowConfig, "nodes" | "edges">): string | undefined {
  return teamworkEntryNodes(config.nodes, config.edges)[0]?.hostPublicKey;
}

export const teamworkParticipantLookup = z.object({ originKey: teamworkHostKeySchema, workflowId: idSchema }).strict();
export const teamworkParticipantRequest = teamworkParticipantLookup.extend({
  revision: idSchema,
  config: teamworkWorkflowConfigSchema,
  goal: z.string().trim().min(1).max(TEAMWORK_GOAL_MAX),
  runId: teamworkParticipantId,
}).strict();
export type TeamworkParticipantRequest = z.infer<typeof teamworkParticipantRequest>;
