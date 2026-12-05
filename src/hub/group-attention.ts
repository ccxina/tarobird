import { GROUP_ATTENTION_PAGE_SIZE, groupAttentionQuerySchema, type GroupAttentionDetail, type GroupAttentionEntry, type GroupAttentionPage } from "../client-protocol/group-attention.js";
import { pendingCardActionKind } from "../client-protocol/message-clear.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

type Candidate = { id: string; conversation_id: string; topic_title: string; bot_id: string; bot_name: string; created_at: number; version: number };
const PAGE_SCAN_SIZE = 64;
// Keep the SQL predicate a superset of the shared card classifier. A disabled
// ancestor or an invalid native form may still reject a candidate below.
const VISIBLE_CARDS = `
  SELECT m.id,m.conversation_id,room.title AS topic_title,b.id AS bot_id,b.name AS bot_name,m.created_at,m.version
  FROM conversations room JOIN conversation_members reader ON reader.conversation_id=room.id
    AND reader.member_type='user' AND reader.member_id=?
  JOIN messages m ON m.conversation_id=room.id
  JOIN bots b ON b.id=m.author_id AND b.deleted_at IS NULL
  WHERE (room.id=? OR room.parent_id=?) AND room.type='group' AND room.hidden=0 AND room.archived=0
    AND m.author_type='bot' AND m.forwarded_json IS NULL AND m.bot_source_json IS NULL AND m.history_json IS NULL
    AND m.status NOT IN ('deleted','error')
    AND NOT EXISTS (SELECT 1 FROM message_deletions hide WHERE hide.user_id=reader.member_id AND hide.message_id=m.id)
    AND EXISTS (SELECT 1 FROM conversation_members member WHERE member.conversation_id=room.id
      AND member.member_type='bot' AND member.member_id=m.author_id)
    AND (instr(m.blocks_json,'"askq_submit"') > 0 OR instr(m.blocks_json,'"approval"') > 0 OR instr(m.blocks_json,'"ask_user_question"') > 0)
    AND EXISTS (SELECT 1 FROM json_tree(m.blocks_json) node WHERE node.key='actionId' AND node.type='text'
      AND json_extract(m.blocks_json,node.path||'.type')='button'
      AND COALESCE(json_extract(m.blocks_json,node.path||'.disabled'),0)=0
      AND COALESCE(json_extract(m.blocks_json,node.path||'.url'),'')='')
`;

async function requireAttentionGroup(store: HubStore, userId: string, groupId: string, validate?: TransactionGuard) {
  await validate?.();
  await store.requireMember(userId, groupId);
  const group = await store.conversationInTransaction(groupId);
  if (group.type !== "group" || group.parentId || group.hidden) throw new HubError("group_required", 400);
  return group;
}

async function describe(store: HubStore, row: Candidate): Promise<GroupAttentionEntry | undefined> {
  const content = await store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [row.id]);
  const kind = content && pendingCardActionKind(JSON.parse(content.blocks_json));
  return kind ? {
    messageId: row.id, conversationId: row.conversation_id, topicTitle: row.topic_title,
    botId: row.bot_id, botName: row.bot_name, at: row.created_at, version: row.version, kind,
  } : undefined;
}

export function readGroupAttention(store: HubStore, userId: string, groupId: string, input: unknown, validate?: TransactionGuard): Promise<GroupAttentionPage> {
  const cursor = groupAttentionQuerySchema.parse(input);
  return store.db.serial(async () => {
    const group = await requireAttentionGroup(store, userId, groupId, validate);
    const items: GroupAttentionEntry[] = [];
    if (group.archived) return { groupId, items };
    let at = "afterAt" in cursor ? cursor.afterAt : 0;
    let id = "afterId" in cursor ? cursor.afterId : "";
    while (items.length <= GROUP_ATTENTION_PAGE_SIZE) {
      const batch: Candidate[] = await store.db.all<Candidate>(`${VISIBLE_CARDS}
        AND (m.created_at>? OR (m.created_at=? AND m.id>?))
        ORDER BY m.created_at,m.id LIMIT ?`, [userId, groupId, groupId, at, at, id, PAGE_SCAN_SIZE]);
      if (!batch.length) break;
      for (const row of batch) {
        const entry = await describe(store, row);
        if (entry) items.push(entry);
        if (items.length > GROUP_ATTENTION_PAGE_SIZE) {
          items.pop();
          const last = items.at(-1)!;
          return { groupId, items, next: { afterAt: last.at, afterId: last.messageId } };
        }
      }
      at = batch.at(-1)!.created_at;
      id = batch.at(-1)!.id;
      if (batch.length < PAGE_SCAN_SIZE) break;
    }
    return { groupId, items };
  });
}

export function readGroupAttentionCard(store: HubStore, userId: string, groupId: string, messageId: string, validate?: TransactionGuard): Promise<GroupAttentionDetail> {
  return store.db.serial(async () => {
    const group = await requireAttentionGroup(store, userId, groupId, validate);
    const row = !group.archived && await store.db.get<Candidate>(`${VISIBLE_CARDS} AND m.id=?`, [userId, groupId, groupId, messageId]);
    const entry = row ? await describe(store, row) : undefined;
    if (!entry) throw new HubError("group_attention_not_found", 404);
    // Preserve the actual card version, action IDs and source room. Unknown or
    // obsolete actions are still rechecked by the Hub on interaction.submit.
    const message = await store.messageForUserInTransaction(userId, messageId);
    return { groupId, entry, message };
  });
}
