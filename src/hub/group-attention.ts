import { GROUP_ATTENTION_PAGE_SIZE, groupAttentionQuerySchema, type GroupAttentionDetail, type GroupAttentionEntry, type GroupAttentionPage } from "../client-protocol/group-attention.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

type PendingCard = {
  id: string; conversation_id: string; topic_title: string; bot_id: string; bot_name: string;
  created_at: number; version: number; group_attention_kind: GroupAttentionEntry["kind"];
};
const VISIBLE_ROOMS = `
  FROM conversations room JOIN conversation_members reader ON reader.conversation_id=room.id
    AND reader.member_type='user' AND reader.member_id=?
  WHERE (room.id=? OR room.parent_id=?) AND room.type='group' AND room.hidden=0 AND room.archived=0
`;
const CARD_COLUMNS = `SELECT m.id,m.conversation_id,room.title AS topic_title,b.id AS bot_id,b.name AS bot_name,
  m.created_at,m.version,m.group_attention_kind`;
export const pendingGroupCardFilter = (readerId: string) => `
    m.author_type='bot' AND b.deleted_at IS NULL AND m.forwarded_json IS NULL AND m.bot_source_json IS NULL AND m.history_json IS NULL
    AND m.status NOT IN ('deleted','error') AND m.group_attention_kind IS NOT NULL AND m.group_attention_version=m.version
    AND NOT EXISTS (SELECT 1 FROM message_deletions hide WHERE hide.user_id=${readerId} AND hide.message_id=m.id)
    AND EXISTS (SELECT 1 FROM conversation_members member WHERE member.conversation_id=m.conversation_id
      AND member.member_type='bot' AND member.member_id=m.author_id)
`;
const VISIBLE_CARD_SCOPE = `
  CROSS JOIN conversations room ON room.id=m.conversation_id
  CROSS JOIN conversation_members reader ON reader.conversation_id=room.id
    AND reader.member_type='user' AND reader.member_id=?
  CROSS JOIN bots b ON b.id=m.author_id
  WHERE (room.id=? OR room.parent_id=?) AND room.type='group' AND room.hidden=0 AND room.archived=0
    AND ${pendingGroupCardFilter("reader.member_id")}
`;

async function requireAttentionGroup(store: HubStore, userId: string, groupId: string, validate?: TransactionGuard) {
  await validate?.();
  await store.requireMember(userId, groupId);
  const group = await store.conversationInTransaction(groupId);
  if (group.type !== "group" || group.parentId || group.hidden) throw new HubError("group_required", 400);
  return group;
}

function describe(row: PendingCard): GroupAttentionEntry {
  return {
    messageId: row.id, conversationId: row.conversation_id, topicTitle: row.topic_title,
    botId: row.bot_id, botName: row.bot_name, at: row.created_at, version: row.version, kind: row.group_attention_kind,
  };
}

export function readGroupAttention(store: HubStore, userId: string, groupId: string, input: unknown, validate?: TransactionGuard): Promise<GroupAttentionPage> {
  const cursor = groupAttentionQuerySchema.parse(input);
  return store.db.serial(async () => {
    const group = await requireAttentionGroup(store, userId, groupId, validate);
    if (group.archived) return { groupId, items: [] };
    const at = "afterAt" in cursor ? cursor.afterAt : 0;
    const id = "afterId" in cursor ? cursor.afterId : "";
    const scope = [userId, groupId, groupId];
    const rooms = await store.db.all<{ id: string }>(`SELECT room.id ${VISIBLE_ROOMS}`, scope);
    const limit = GROUP_ATTENTION_PAGE_SIZE + 1;
    let visible: PendingCard[] = [];
    for (const room of rooms) {
      // Each seek returns only actionable, visible cards. Published clients
      // can open the dock from the first response without following a cursor.
      const head = await store.db.all<PendingCard>(`${CARD_COLUMNS}
        FROM messages m INDEXED BY messages_group_pending_attention ${VISIBLE_CARD_SCOPE}
        AND m.conversation_id=? AND (m.created_at,m.id)>(?,?)
        ORDER BY m.created_at,m.id LIMIT ?`, [...scope, room.id, at, id, limit]);
      visible = visible.concat(head).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : Number(a.id > b.id)))
        .slice(0, limit);
    }
    const items = visible.slice(0, GROUP_ATTENTION_PAGE_SIZE).map(describe);
    if (visible.length > items.length) {
      const last = items.at(-1)!;
      return { groupId, items, next: { afterAt: last.at, afterId: last.messageId } };
    }
    return { groupId, items };
  });
}

export function readGroupAttentionCard(store: HubStore, userId: string, groupId: string, messageId: string, validate?: TransactionGuard): Promise<GroupAttentionDetail> {
  return store.db.serial(async () => {
    const group = await requireAttentionGroup(store, userId, groupId, validate);
    const row = !group.archived && await store.db.get<PendingCard>(`${CARD_COLUMNS}
      FROM messages m ${VISIBLE_CARD_SCOPE} AND m.id=?`, [userId, groupId, groupId, messageId]);
    if (!row) throw new HubError("group_attention_not_found", 404);
    // Preserve the actual card version, action IDs and source room. Unknown or
    // obsolete actions are still rechecked by the Hub on interaction.submit.
    const message = await store.messageForUserInTransaction(userId, messageId);
    return { groupId, entry: describe(row), message };
  });
}
