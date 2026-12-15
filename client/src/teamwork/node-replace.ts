import type { TeamworkNode, TeamworkWorkflowConfig } from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { conversationSortAt } from "../conversation-inbox.js";
import { isDispatcher } from "../dispatcher.js";
import type { AssistantTarget } from "./assistant-plan.js";

export type TeamworkAgentTarget = Pick<
  TeamworkNode,
  "hostId" | "hostPublicKey" | "hostName" | "botId" | "botName"
> & {
  key?: string;
  conversationId?: string;
  conversationTitle?: string;
};

export interface NodeReplaceTarget extends AssistantTarget {
  hostOnline: boolean;
  memberBotIds?: readonly string[];
  memberBotNames?: readonly string[];
}

/**
 * Build candidate targets for the in-place node Agent picker, aligned strictly with
 * the Team work left palette:
 * - Includes all ready, non-blocked Hosts (both online and offline, carrying `hostOnline`).
 * - Lists each managed, non-deleted, non-dispatcher Bot once under its Host.
 * - Lists each non-archived, non-hidden conversation with >= 1 Bot ONCE per Host
 *   (deduplicating multi-Bot group chats instead of emitting one row per member Bot),
 *   ordered by recency.
 */
export function buildNodeReplaceTargets(hosts: readonly AdhdHost[]): NodeReplaceTarget[] {
  const result: NodeReplaceTarget[] = [];
  for (const { host, connection, directory, blocked } of hosts) {
    if (blocked || host.state !== "ready") continue;
    const hostOnline = connection?.state.status === "online";
    const rawBots = directory?.bots ?? connection?.state.bots ?? [];
    const bots = rawBots.filter(bot => bot.managed && !bot.deletedAt && !isDispatcher(bot));
    const botsById = new Map(bots.map(bot => [bot.id, bot]));
    const rawBotsById = new Map(rawBots.map(bot => [bot.id, bot]));

    for (const bot of bots) {
      result.push({
        key: JSON.stringify([host.publicKey, bot.id]),
        hostId: host.id,
        hostPublicKey: host.publicKey,
        hostName: host.name,
        hostOnline,
        botId: bot.id,
        botName: bot.name,
      });
    }

    const chatsByRecency = (directory?.conversations ?? [])
      .filter(chat => !chat.archived && !chat.hidden && chat.botIds.length > 0)
      .sort(
        (a, b) =>
          conversationSortAt(directory?.activity[b.id], b.createdAt) -
          conversationSortAt(directory?.activity[a.id], a.createdAt),
      );

    const seenConversationIds = new Set<string>();
    for (const chat of chatsByRecency) {
      if (seenConversationIds.has(chat.id)) continue;
      seenConversationIds.add(chat.id);
      const memberBotIds = [...new Set(chat.botIds)];
      const primaryBotId = memberBotIds.find(id => botsById.has(id)) ?? memberBotIds[0]!;
      const primaryBot = botsById.get(primaryBotId) ?? rawBotsById.get(primaryBotId);
      const memberBotNames = memberBotIds.map(
        id => botsById.get(id)?.name ?? rawBotsById.get(id)?.name ?? id,
      );
      result.push({
        key: JSON.stringify([host.publicKey, "conversation", chat.id]),
        hostId: host.id,
        hostPublicKey: host.publicKey,
        hostName: host.name,
        hostOnline,
        botId: primaryBotId,
        botName: primaryBot?.name ?? primaryBotId,
        memberBotIds,
        memberBotNames,
        conversationId: chat.id,
        conversationTitle: chat.title,
      });
    }
  }
  return result;
}

/**
 * Returns true when `target` represents the exact same agent binding already on `node`.
 * - A conversation-bound node matches only the same host + Bot + conversationId.
 * - A Bot-bound node (fresh or auto-allocated workflow conversation) matches the same
 *   host + Bot without a conversationId.
 */
export function isCurrentNodeAgent(node: TeamworkNode, target: TeamworkAgentTarget): boolean {
  if (node.hostPublicKey !== target.hostPublicKey || node.botId !== target.botId) return false;
  const targetConversationId = target.conversationId?.trim() || undefined;
  if (node.kind === "conversation") {
    return Boolean(targetConversationId) && node.conversationId === targetConversationId;
  }
  return !targetConversationId;
}

/**
 * Replace a single Team work node's bound agent (Bot or existing conversation) in place.
 *
 * Kept unchanged: `node.id`, `node.x`, `node.y`, `node.role`, all other nodes, and all
 * incoming & outgoing edges (with their task prompts, relations, merge policies, rounds,
 * payload modes, curve styles, and ports).
 *
 * Replaced: `kind`, `hostId`, `hostPublicKey`, `hostName`, `botId`, `botName`,
 * `conversationId` (cleared when picking a Bot without a conversationId so the next run
 * allocates a fresh workflow conversation), and `conversationTitle`.
 *
 * Returns `config` unchanged (same reference) if the node does not exist or if `target`
 * matches the node's exact current binding.
 */
export function replaceTeamworkNodeAgent(
  config: TeamworkWorkflowConfig,
  nodeId: string,
  target: TeamworkAgentTarget,
): TeamworkWorkflowConfig {
  const index = config.nodes.findIndex(node => node.id === nodeId);
  if (index < 0) return config;
  const current = config.nodes[index]!;
  if (isCurrentNodeAgent(current, target)) return config;

  const conversationId = target.conversationId?.trim() || undefined;
  const nextKind: TeamworkNode["kind"] = conversationId ? "conversation" : "bot";
  const nextNode: TeamworkNode = {
    id: current.id,
    kind: nextKind,
    hostId: target.hostId,
    hostPublicKey: target.hostPublicKey,
    hostName: target.hostName,
    botId: target.botId,
    botName: target.botName,
    ...(conversationId ? { conversationId } : {}),
    conversationTitle: conversationId ? (target.conversationTitle ?? "") : "",
    role: current.role,
    x: current.x,
    y: current.y,
  };

  const nodes = config.nodes.slice();
  nodes[index] = nextNode;
  return {
    ...config,
    nodes,
  };
}

const fold = (value: string) => value.normalize("NFKC").toLocaleLowerCase();

/** Every space-separated word must match the conversation title, Bot name(s), engine(s), host name or key tail. */
export function matchAgentTargets<
  T extends AssistantTarget & { memberBotIds?: readonly string[]; memberBotNames?: readonly string[] },
>(
  targets: readonly T[],
  query: string,
  botEngine?: (hostPublicKey: string, botId: string) => string | undefined,
): T[] {
  const words = fold(query).split(/\s+/u).filter(Boolean);
  if (!words.length) return [...targets];
  return targets.filter(option => {
    const botIds = option.memberBotIds?.length ? option.memberBotIds : [option.botId];
    const botNames = option.memberBotNames?.length ? option.memberBotNames : [option.botName];
    const engines = botIds.map(id => botEngine?.(option.hostPublicKey, id) ?? "").filter(Boolean);
    const text = fold([
      option.conversationId ? (option.conversationTitle ?? "") : "",
      ...botNames,
      ...engines,
      option.hostName,
      option.hostPublicKey.slice(-8),
    ].join("\n"));
    return words.every(word => text.includes(word));
  });
}

export interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ViewportBox {
  left: number;
  top: number;
  width: number;
  height: number;
  windowHeight?: number;
}

export interface PopoverPlacement {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  placement: "below" | "above" | "right" | "left" | "clamped";
}

/**
 * Compute viewport-clamped fixed coordinates for a desktop node-anchored popover so it
 * never clips off any edge of the visible viewport.
 */
export function computeReplacePopoverPosition(
  anchor: RectBox,
  card: RectBox,
  viewport: ViewportBox,
  options?: { width?: number; preferredHeight?: number; margin?: number; gap?: number },
): PopoverPlacement {
  const margin = options?.margin ?? 12;
  const gap = options?.gap ?? 8;
  const preferredWidth = options?.width ?? 344;
  const preferredHeight = options?.preferredHeight ?? 440;
  const windowHeight = viewport.windowHeight ?? (viewport.top + viewport.height);

  const width = Math.max(240, Math.min(preferredWidth, Math.floor(viewport.width - margin * 2)));
  const minLeft = viewport.left + margin;
  const maxLeft = Math.max(minLeft, viewport.left + viewport.width - width - margin);
  const clampX = (x: number) => Math.round(Math.min(maxLeft, Math.max(minLeft, x)));

  const viewTop = viewport.top + margin;
  const viewBottom = viewport.top + viewport.height - margin;
  const totalRoom = Math.max(180, Math.floor(viewBottom - viewTop));

  const spaceBelow = Math.floor(viewBottom - (card.bottom + gap));
  const spaceAbove = Math.floor((card.top - gap) - viewTop);
  const spaceRight = Math.floor((viewport.left + viewport.width - margin) - (card.right + gap));
  const spaceLeft = Math.floor((card.left - gap) - (viewport.left + margin));

  if (spaceBelow >= 340 || (spaceBelow >= 220 && spaceBelow >= spaceAbove)) {
    const top = Math.round(Math.max(viewTop, card.bottom + gap));
    const maxHeight = Math.min(preferredHeight, Math.max(180, Math.floor(viewBottom - top)));
    return { left: clampX(card.left), top, width, maxHeight, placement: "below" };
  }

  if (spaceAbove >= 220) {
    const bottomEdge = Math.min(viewBottom, card.top - gap);
    const maxHeight = Math.min(preferredHeight, Math.max(180, Math.floor(bottomEdge - viewTop)));
    const bottom = Math.round(Math.max(margin, windowHeight - bottomEdge));
    return { left: clampX(card.left), bottom, width, maxHeight, placement: "above" };
  }

  if (spaceRight >= width) {
    const maxHeight = Math.min(preferredHeight, totalRoom);
    const top = Math.round(Math.min(viewBottom - maxHeight, Math.max(viewTop, anchor.top)));
    return { left: clampX(card.right + gap), top, width, maxHeight, placement: "right" };
  }

  if (spaceLeft >= width) {
    const maxHeight = Math.min(preferredHeight, totalRoom);
    const top = Math.round(Math.min(viewBottom - maxHeight, Math.max(viewTop, anchor.top)));
    return { left: clampX(card.left - gap - width), top, width, maxHeight, placement: "left" };
  }

  const maxHeight = Math.min(preferredHeight, totalRoom);
  return { left: clampX(card.left), top: Math.round(viewTop), width, maxHeight, placement: "clamped" };
}
