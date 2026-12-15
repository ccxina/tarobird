import type { TeamworkAutonomousTurnContext } from "../client-protocol/teamwork-question.js";

export {
  formatAutonomousQuestionAuditMarkdown,
  isSideEffectConfirmationCard,
  isSideEffectConfirmationQuestion,
  matchUpstreamAnswerToOptions,
  resolveAutonomousAskUserQuestion,
  TEAMWORK_AUTO_RESOLVE_ANSWER_NOTE,
  type AutonomousQuestionResolution,
  type NormalizedTeamworkQuestion,
  type NormalizedTeamworkQuestionOption,
  type TeamworkAutonomousTurnContext,
} from "../client-protocol/teamwork-question.js";

const activeAutonomousTurns = new Map<string, TeamworkAutonomousTurnContext>();

export function registerTeamworkAutonomousTurn(conversationKey: string, messageId: string, context: TeamworkAutonomousTurnContext): () => void {
  const key = JSON.stringify([conversationKey, messageId]);
  activeAutonomousTurns.set(key, context);
  return () => {
    if (activeAutonomousTurns.get(key) === context) {
      activeAutonomousTurns.delete(key);
    }
  };
}

export function getTeamworkAutonomousTurn(conversationKey?: string, messageId?: string): TeamworkAutonomousTurnContext | undefined {
  if (!conversationKey || !messageId) return undefined;
  return activeAutonomousTurns.get(JSON.stringify([conversationKey, messageId]));
}
