import type { Conversation } from "../../src/client-protocol/index.js";
import type { Bot } from "./connection.js";

/** Conversations whose title, host or Bot names contain the query, plus the
 * group a matching topic belongs to and the topics of a matching group. */
export function conversationsMatching(conversations: Conversation[], bots: Bot[], query: string, hostName?: string): Conversation[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return conversations;
  const matches = new Set(conversations.filter(c => [c.title, hostName, ...c.botIds.map(id => bots.find(bot => bot.id === id)?.name ?? id)].join(" ").toLocaleLowerCase().includes(needle)).map(c => c.id));
  const parents = new Set(conversations.filter(c => matches.has(c.id)).map(c => c.parentId));
  return conversations.filter(c => matches.has(c.id) || !!c.parentId && matches.has(c.parentId) || parents.has(c.id));
}
