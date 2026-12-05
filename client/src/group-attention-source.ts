import { groupAttentionDetailSchema } from "../../src/client-protocol/group-attention.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import { messageAttention } from "./attention.js";
import type { HubConnection } from "./connection.js";

export async function readGroupAttentionSource(connection: HubConnection, groupId: string, conversationId: string, messageId: string, signal: AbortSignal) {
  const card = groupAttentionDetailSchema.parse(await connection.http(`/api/groups/${groupId}/attention/${messageId}`, {
    signal: anySignal([signal, timeoutSignal(8_000)]),
  }));
  if (card.groupId !== groupId || card.entry.messageId !== messageId || card.entry.conversationId !== conversationId
    || card.message.id !== messageId || card.message.conversationId !== conversationId || card.entry.version !== card.message.version
    || !messageAttention(card.message)) {
    throw new Error("group_attention_scope_mismatch");
  }
  return card.message;
}
