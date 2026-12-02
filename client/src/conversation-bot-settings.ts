import type { Conversation } from "../../src/client-protocol/index.js";
import type { Bot, HubConnection } from "./connection.js";

export type SidebarBotSettingsRequest =
  | { kind: "bot"; id: string }
  | { kind: "conversation"; id: string };

export type HostedSidebarBotSettingsRequest = SidebarBotSettingsRequest & {
  hostId?: string;
  connection?: HubConnection;
};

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
 * shortcut inside one host's sidebar. */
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

/** Resolve the visible row to focus when sidebar Bot Settings closes.
 * When a live remote global pin/unpin or folder move unmounts the original row
 * element, locates the moved row within the invoking Host's DOM scope so rows
 * with identical IDs on other Hosts are never matched. */
export function findSidebarBotSettingsReturnTarget(
  root: ParentNode | null,
  origin: Pick<HostedSidebarBotSettingsRequest, "kind" | "id" | "hostId"> | undefined,
  trigger: HTMLElement | null,
): HTMLElement | null {
  const isVisible = (node: HTMLElement | null): node is HTMLElement =>
    !!node && node.isConnected && node.getClientRects().length > 0;
  if (!origin) return isVisible(trigger) && (!root || root.contains(trigger)) ? trigger : null;
  if (isVisible(trigger) && (!root || root.contains(trigger))) return trigger;
  const scope = root ?? (typeof document !== "undefined" ? document : null);
  if (!scope) return null;
  const matchesHost = (node: HTMLElement) =>
    !origin.hostId || node.closest<HTMLElement>("[data-host-id]")?.dataset.hostId === origin.hostId;
  if (origin.kind === "conversation") {
    const rows = [...scope.querySelectorAll<HTMLElement>(".conversation-row[data-conversation-id]")];
    return rows.find(
      node => node.dataset.conversationId === origin.id && matchesHost(node) && isVisible(node),
    ) ?? null;
  }
  const bots = [...scope.querySelectorAll<HTMLElement>(".bot-tree[data-bot-id] .bot-identity")];
  return bots.find(
    node => node.closest<HTMLElement>(".bot-tree")?.dataset.botId === origin.id && matchesHost(node) && isVisible(node),
  ) ?? null;
}
