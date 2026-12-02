import type { Conversation } from "../../src/client-protocol/index.js";
import type { Bot } from "./connection.js";

export type SidebarBotSettingsRequest =
  | { kind: "bot"; id: string }
  | { kind: "conversation"; id: string };

/** True when a conversation (and its parent group, for topics) is not archived. */
export function isLiveConversation(
  conversation: Pick<Conversation, "archived" | "parentId"> | undefined,
  conversationsById: ReadonlyMap<string, Pick<Conversation, "archived">>,
): boolean {
  return !!conversation && !conversation.archived
    && (!conversation.parentId || !conversationsById.get(conversation.parentId)?.archived);
}

/** Resolve the host-local Bots eligible for Bot Settings from a conversation.
 * Keeps the conversation's member order (first Bot selected by default,
 * matching ConversationDetails) and deduplicates repeated IDs. */
export function resolveConversationSettingsBots(
  conversation: Pick<Conversation, "botIds"> | undefined,
  botsById: ReadonlyMap<string, Bot>,
  labels: ReadonlyMap<string, string>,
): Bot[] {
  if (!conversation) return [];
  const seen = new Set<string>();
  const resolved: Bot[] = [];
  for (const id of conversation.botIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const bot = botsById.get(id);
    if (bot) resolved.push({ ...bot, name: labels.get(bot.id) ?? bot.name });
  }
  return resolved;
}

/** Resolve live Bot Settings targets for either a Bot-row or conversation-row
 * shortcut inside one host's ConversationList. */
export function resolveSidebarBotSettingsTargets(
  request: SidebarBotSettingsRequest | undefined,
  conversationsById: ReadonlyMap<string, Pick<Conversation, "archived" | "parentId" | "botIds">>,
  botsById: ReadonlyMap<string, Bot>,
  labels: ReadonlyMap<string, string>,
): Bot[] {
  if (!request) return [];
  if (request.kind === "bot") {
    const bot = botsById.get(request.id);
    return bot ? [{ ...bot, name: labels.get(bot.id) ?? bot.name }] : [];
  }
  const conversation = conversationsById.get(request.id);
  if (!isLiveConversation(conversation, conversationsById)) return [];
  return resolveConversationSettingsBots(conversation, botsById, labels);
}
