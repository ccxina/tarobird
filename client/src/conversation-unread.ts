import type { Conversation } from '../../src/client-protocol/index.js';
import type { ConversationActivity, SidebarLayout } from './storage.js';
import { agentSignal } from './agent-state.js';
import { buildConversationRows, buildRecentRows, navigationItems, type InboxHost } from './conversation-inbox.js';
import { overviewGroup } from './conversation-overview-groups.js';
import { listedConversations } from './dispatcher.js';

export type UnreadHostMatch = {
  /** Live conversation IDs matching the active filter (or retainedId for unread/pending). */
  matchingIds: Set<string>;
  /** Live conversations needed to render matching items and resolve parent titles. */
  conversations: Conversation[];
  /** Bot IDs with at least one non-globally-pinned matching direct conversation. */
  botIds: Set<string>;
  /** Top-level group IDs that should render (own match or non-globally-pinned matching topic). */
  groupIds: Set<string>;
};

/** The desktop sidebar's filters beside 全部: unread messages, pending questions/approvals, or working turns. */
export type InboxFilter = 'unread' | 'pending' | 'working';

/** Open questions and command approvals waiting for the owner in one conversation. */
export function pendingAttentionFor(activity: ConversationActivity | undefined): number {
  return Object.keys(activity?.attention ?? {}).length;
}

/** Whether a single conversation is classified as Working by Conversation Overview
 * (an active streaming turn, or a turn paused for a question or approval). */
export function isWorkingConversation(activity: ConversationActivity | undefined): boolean {
  return overviewGroup(agentSignal([activity]).state) === 'working';
}

function filterCount(filter: InboxFilter, activity: ConversationActivity | undefined): number {
  if (filter === 'pending') return pendingAttentionFor(activity);
  if (filter === 'working') return isWorkingConversation(activity) ? 1 : 0;
  return Object.keys(activity?.unread ?? {}).length;
}

/** An explicitly retained, already-read chat does not contribute to a filter badge. */
export function hasHiddenInboxFilterMatches(
  filter: InboxFilter | undefined,
  match: UnreadHostMatch | undefined,
  visible: readonly Conversation[],
  activity: Readonly<Record<string, ConversationActivity>>,
): boolean {
  if (!filter || filter === 'working' || !match || match.conversations.length === visible.length) return false;
  const visibleIds = new Set(visible.map(chat => chat.id));
  return match.conversations.some(chat => !visibleIds.has(chat.id) && filterCount(filter, activity[chat.id]) > 0);
}

function liveUnreadConversations(all: readonly Conversation[], activity: Readonly<Record<string, ConversationActivity>>): Conversation[] {
  const conversations = listedConversations(all, activity);
  const roots = new Set(conversations.filter(chat => !chat.archived && !chat.parentId).map(chat => chat.id));
  return conversations.filter(chat => !chat.archived && (!chat.parentId || roots.has(chat.parentId)));
}

/** Count the canonical inbox, independently of search, folding and Bot presence.
 * Archived history retains its unread state for restoration but has no badge.
 * A topic is visible only with its live root; stale activity has no target.
 * Hidden ticket conversations count only while the device lists them or while
 * they wait for the owner. */
export function conversationUnreadTotal(all: readonly Conversation[], activity: Readonly<Record<string, ConversationActivity>>): number {
  let count = 0;
  for (const chat of liveUnreadConversations(all, activity)) {
    count += Object.keys(activity[chat.id]?.unread ?? {}).length;
  }
  return count;
}

/** The 待处理 badge: questions and approvals waiting for the owner across live conversations,
 * with the same live/archived and topic rules as `conversationUnreadTotal`. */
export function conversationPendingQuestionTotal(all: readonly Conversation[], activity: Readonly<Record<string, ConversationActivity>>): number {
  let count = 0;
  for (const chat of liveUnreadConversations(all, activity)) count += pendingAttentionFor(activity[chat.id]);
  return count;
}

/** The 工作中 badge for one Host: counts the exact visible sidebar Working entries,
 * preserving globally pinned topics as distinct rows while applying the same
 * per-conversation working classification and disconnected-Bot visibility as Conversation Overview. */
export function sidebarWorkingTotal(host: InboxHost, showDisconnectedBots: boolean, recent = false): number {
  const match = filterUnreadHostItems(host.conversations, host.activity, host.globalPins, undefined, 'working');
  const listed = navigationItems({ ...host, conversations: match.conversations }, showDisconnectedBots);
  const buildRows = recent ? buildRecentRows : buildConversationRows;
  return buildRows([{ ...host, conversations: listed.conversations }]).filter(
    row => match.matchingIds.has(row.conversation.id) || !recent && match.groupIds.has(row.conversation.id),
  ).length;
}

/** Determine which conversations, Bots, and groups remain visible under the
 * desktop Unread, Pending, or Working filter, using the same live/archived rules as
 * `conversationUnreadTotal`. Keeps `retainedId` visible while an unread or pending
 * chat is being read; Working updates live as turns start and finish without retention. */
export function filterUnreadHostItems(
  all: readonly Conversation[],
  activity: Readonly<Record<string, ConversationActivity>>,
  globalPins: readonly string[] = [],
  retainedId?: string,
  filter: InboxFilter = 'unread',
): UnreadHostMatch {
  const live = liveUnreadConversations(all, activity);
  const globals = new Set(globalPins);
  const retain = filter === 'working' ? undefined : retainedId;
  const matchingIds = new Set<string>();
  for (const chat of live) {
    if (filterCount(filter, activity[chat.id]) > 0 || retain !== undefined && chat.id === retain) {
      matchingIds.add(chat.id);
    }
  }
  const botIds = new Set<string>();
  const groupIds = new Set<string>();
  const neededParentIds = new Set<string>();
  for (const chat of live) {
    if (!matchingIds.has(chat.id)) continue;
    if (chat.type === 'direct' && !chat.parentId && chat.botIds[0] && !globals.has(chat.id)) {
      botIds.add(chat.botIds[0]);
    }
    if (chat.type === 'group' && !chat.parentId) {
      groupIds.add(chat.id);
    }
    if (chat.parentId) {
      neededParentIds.add(chat.parentId);
      if (!globals.has(chat.id)) {
        groupIds.add(chat.parentId);
      }
    }
  }
  const conversations = live.filter(chat => matchingIds.has(chat.id) || neededParentIds.has(chat.id));
  return { matchingIds, conversations, botIds, groupIds };
}

/** Whether opening `conversationId` targets an unread (or pending) item in the current layout
 * (so it should stay retained in the filtered list while being read). Working never retains
 * completed conversations so finished turns leave the list immediately. */
export function isUnreadSelectionTarget(
  all: readonly Conversation[],
  activity: Readonly<Record<string, ConversationActivity>>,
  globalPins: readonly string[] = [],
  conversationId: string,
  layout: SidebarLayout,
  filter: InboxFilter = 'unread',
): boolean {
  if (!conversationId || filter === 'working') return false;
  const match = filterUnreadHostItems(all, activity, globalPins, undefined, filter);
  if (match.matchingIds.has(conversationId)) return true;
  return layout === 'conversations' && match.groupIds.has(conversationId);
}
