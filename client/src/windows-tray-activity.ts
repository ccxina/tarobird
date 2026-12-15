import type { Conversation } from "../../src/client-protocol/index.js";
import { agentSignal } from "./agent-state.js";
import { filterUnreadHostItems } from "./conversation-unread.js";
import { networkHostBlocked, type ConnectedHost } from "./host-connections.js";
import type { ClientCache, ConversationActivity, TrayReplyAuthor } from "./storage.js";

export const MAX_TRAY_ACTIVITY = 64;

export type TrayConversationTarget = { hostId: string; registrationId: string; conversationId: string };
export type TrayActivity = TrayConversationTarget & {
  hostName: string;
  botName: string;
  kind: "direct" | "group" | "topic";
  number: number;
  state: "running" | "question" | "approval";
};
export type TrayReplyAuthors = Record<string, TrayReplyAuthor>;
type TrayDirectory = {
  registration: string;
  traySession?: number;
  conversations: readonly Conversation[];
  activity: Record<string, ConversationActivity>;
  bots: readonly { id: string; name: string }[];
  trayAuthors?: TrayReplyAuthors;
};

function liveDirectory(entry: ConnectedHost, directory: TrayDirectory | undefined, localHostKey: string): TrayDirectory | undefined {
  const { connection, host } = entry;
  if (host.state !== "ready" || networkHostBlocked(entry, localHostKey) || !connection
    || connection.state.status !== "online" || connection.state.syncProgress || connection.isClosed || connection.isReadOnly || connection.identity.pendingPairing
    || !directory || directory.registration !== host.registrationId || directory.traySession !== connection.sessionEpoch) return;
  return directory;
}

function name(raw: string | undefined, limit = 48): string {
  if (!raw || /[\\/]/u.test(raw)) return "";
  return Array.from(raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim()).slice(0, limit).join("");
}

const kindOf = (chat: Conversation): TrayActivity["kind"] => chat.parentId ? "topic" : chat.type;

function activeReplyIds(activity: ConversationActivity): string[] {
  const running = activity.workingReplies === undefined
    ? Object.values(activity.replies ?? {}).filter(reply => reply.status === "streaming").map(reply => reply.id)
    : Object.keys(activity.workingReplies);
  return [...new Set([...running, ...Object.keys(activity.attention ?? {})])];
}

/** The sidebar stores the latest reply per Bot, which can be newer than a
 * still-running group reply. Read each active message's author once and
 * retain only these small fields while that reply or request is active. */
export async function readTrayReplyAuthors(
  connection: { hasLiveConversation(id: string): boolean; cache: Pick<ClientCache, "trayReplyAuthor"> },
  conversations: readonly Conversation[],
  activity: Record<string, ConversationActivity>,
  previous: TrayReplyAuthors,
): Promise<TrayReplyAuthors> {
  const authors: TrayReplyAuthors = Object.create(null);
  const reads: Promise<void>[] = [];
  for (const chat of conversations) {
    const item = activity[chat.id];
    if (!item || chat.type !== "group" || chat.archived || !connection.hasLiveConversation(chat.id)) continue;
    for (const id of activeReplyIds(item)) {
      const known = previous[id];
      if (known?.conversationId === chat.id) authors[id] = known;
      else reads.push(connection.cache.trayReplyAuthor(id).then(author => {
        if (author?.conversationId === chat.id) authors[id] = author;
      }));
    }
  }
  if (reads.length) await Promise.all(reads);
  return authors;
}

function botNameFor(chat: Conversation, activity: ConversationActivity, bots: Map<string, string>, authors: TrayReplyAuthors | undefined): string {
  if (chat.type === "direct") return bots.get(chat.botIds[0] ?? "") ?? "";
  const recent = new Map(Object.entries(activity.replies ?? {}).map(([botId, reply]) => [reply.id, botId]));
  const names = activeReplyIds(activity).map(id => {
    const author = authors?.[id];
    return name(author?.remoteName) || bots.get(author?.authorId ?? recent.get(id) ?? "");
  }).filter(Boolean);
  return name([...new Set(names)].sort().join(", ") || (chat.botIds.length === 1 && !chat.remoteMemberCount ? bots.get(chat.botIds[0]!) : undefined));
}

export function buildTrayActivity(
  entries: readonly ConnectedHost[],
  directories: Readonly<Record<string, TrayDirectory>>,
  localHostKey: string,
): { rows: TrayActivity[]; more: number } {
  const hostNames = new Map<string, number>();
  for (const { host } of entries) {
    const label = name(host.name);
    hostNames.set(label, (hostNames.get(label) ?? 0) + 1);
  }
  const rows: TrayActivity[] = [];
  for (const entry of entries) {
    const { host, connection } = entry;
    const directory = liveDirectory(entry, directories[host.id], localHostKey);
    if (!directory || !connection) continue;
    const live = directory.conversations.filter(chat => connection.hasLiveConversation(chat.id));
    const match = filterUnreadHostItems(live, directory.activity, [], undefined, "working");
    if (!match.matchingIds.size) continue;
    const bots = new Map([...directory.bots, ...(connection.state.dispatchWorkers ?? [])].map(bot => [bot.id, name(bot.name)]));
    const hostLabel = name(host.name);
    const hostName = hostLabel && hostNames.get(hostLabel) === 1 ? hostLabel : [hostLabel, host.id.slice(4, 12)].filter(Boolean).join(" · ");
    const numbers = new Map<TrayActivity["kind"], number>();
    // Number from the conversation directory so finishing another reply never
    // renumbers a still-active row. Conversation titles can contain prompts.
    const chats = live.filter(chat => !chat.archived).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const chat of chats) {
      const kind = kindOf(chat);
      const number = (numbers.get(kind) ?? 0) + 1;
      numbers.set(kind, number);
      const activity = directory.activity[chat.id];
      if (!activity || !match.matchingIds.has(chat.id)) continue;
      const signal = agentSignal([activity]);
      const state = signal.state === "ask"
        ? Object.values(activity.attention ?? {}).some(request => request.kind === "question") ? "question" : "approval"
        : "running";
      rows.push({ hostId: host.id, registrationId: host.registrationId, conversationId: chat.id, hostName, botName: botNameFor(chat, activity, bots, directory.trayAuthors), kind, number, state });
    }
  }
  return { rows: rows.slice(0, MAX_TRAY_ACTIVITY), more: Math.max(0, rows.length - MAX_TRAY_ACTIVITY) };
}

export function currentTrayConversation(entries: readonly ConnectedHost[], directories: Readonly<Record<string, TrayDirectory>>, localHostKey: string, target: TrayConversationTarget): boolean {
  const entry = entries.find(value => value.host.id === target.hostId && value.host.registrationId === target.registrationId);
  if (!entry?.connection?.hasLiveConversation(target.conversationId)) return false;
  const directory = liveDirectory(entry, directories[target.hostId], localHostKey);
  if (!directory) return false;
  const chat = directory.conversations.find(conversation => conversation.id === target.conversationId);
  return !!chat && !chat.archived && (!chat.parentId || (entry.connection.hasLiveConversation(chat.parentId)
    && directory.conversations.some(parent => parent.id === chat.parentId && !parent.archived)));
}
