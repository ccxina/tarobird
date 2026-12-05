import { remoteGroupQuestionSchema } from "../../src/client-protocol/group-members.js";
import { timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";

export async function checkRemoteGroupQuestion(connection: HubConnection, groupId: string, conversationId: string, questionId: string) {
  const checked = remoteGroupQuestionSchema.parse(await connection.http(`/api/groups/${groupId}/questions/${questionId}/retry`, {
    method: "POST", body: "{}", signal: timeoutSignal(20_000),
  }));
  if (checked.id !== questionId || checked.groupId !== groupId || checked.conversationId !== conversationId) throw new Error("group_room_question_scope_mismatch");
  return checked;
}
