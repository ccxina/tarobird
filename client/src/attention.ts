import type { Message } from '../../src/client-protocol/index.js';
import { pendingCardActionKind, type PendingCardActionKind } from '../../src/client-protocol/message-clear.js';

/** A local projection of an actionable request, never of a running turn. */
export type MessageAttention = { kind: PendingCardActionKind; at: number };

/** Resolved cards drop or disable their actions. A completed message can
 * still contain an unresolved question. */
export function messageAttention(message: Message): MessageAttention | undefined {
  if (message.authorType !== 'bot' || message.forwardedFrom || message.status === 'deleted' || message.status === 'error') return;
  const kind = pendingCardActionKind(message.blocks);
  return kind ? { kind, at: message.createdAt } : undefined;
}

export type AttentionTarget = MessageAttention & { conversationId: string; messageId: string; topicTitle?: string };

/** Oldest request first gives an unchanged target until it is resolved. Each
 * owning host supplies its own activity; IDs never cross a cache boundary. */
export function attentionTargets(
  conversations: Array<{ id: string; title: string }>,
  activity: Record<string, { attention?: Record<string, MessageAttention> }>,
): AttentionTarget[] {
  return conversations.flatMap((conversation, index) => Object.entries(activity[conversation.id]?.attention ?? {})
    .map(([messageId, value]) => ({ ...value, conversationId: conversation.id, messageId, ...(index ? { topicTitle: conversation.title } : {}) })))
    .sort((a, b) => a.at - b.at || a.messageId.localeCompare(b.messageId) || a.conversationId.localeCompare(b.conversationId));
}
