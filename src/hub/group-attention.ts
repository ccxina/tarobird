import { GROUP_ATTENTION_PAGE_SIZE, groupAttentionQuerySchema, type GroupAttentionDetail, type GroupAttentionEntry, type GroupAttentionPage } from "../client-protocol/group-attention.js";
import { pendingCardActionKind } from "../client-protocol/message-clear.js";
import { GROUP_ATTENTION_CANDIDATE_PREDICATE } from "./database.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

type CandidateKey = { id: string; created_at: number };
type Candidate = CandidateKey & { conversation_id: string; topic_title: string; bot_id: string; bot_name: string; version: number; blocks_json: string };
const PAGE_SCAN_SIZE = 64;
const VISIBLE_ROOMS = `
  FROM conversations room JOIN conversation_members reader ON reader.conversation_id=room.id
    AND reader.member_type='user' AND reader.member_id=?
  WHERE (room.id=? OR room.parent_id=?) AND room.type='group' AND room.hidden=0 AND room.archived=0
`;
// Callers constrain m to a known set of primary keys. Check room and sender
// membership and personal deletions before loading any actual card content.
const VISIBLE_CARDS = `
  SELECT m.id,m.conversation_id,room.title AS topic_title,b.id AS bot_id,b.name AS bot_name,m.created_at,m.version,m.blocks_json
  FROM messages m CROSS JOIN conversations room ON room.id=m.conversation_id
  CROSS JOIN conversation_members reader ON reader.conversation_id=room.id
    AND reader.member_type='user' AND reader.member_id=?
  CROSS JOIN bots b ON b.id=m.author_id AND b.deleted_at IS NULL
  WHERE (room.id=? OR room.parent_id=?) AND room.type='group' AND room.hidden=0 AND room.archived=0
    AND m.author_type='bot' AND m.forwarded_json IS NULL AND m.bot_source_json IS NULL AND m.history_json IS NULL
    AND m.status NOT IN ('deleted','error')
    AND NOT EXISTS (SELECT 1 FROM message_deletions hide WHERE hide.user_id=reader.member_id AND hide.message_id=m.id)
    AND EXISTS (SELECT 1 FROM conversation_members member WHERE member.conversation_id=room.id
      AND member.member_type='bot' AND member.member_id=m.author_id)
`;

async function requireAttentionGroup(store: HubStore, userId: string, groupId: string, validate?: TransactionGuard) {
  await validate?.();
  await store.requireMember(userId, groupId);
  const group = await store.conversationInTransaction(groupId);
  if (group.type !== "group" || group.parentId || group.hidden) throw new HubError("group_required", 400);
  return group;
}

function describe(row: Candidate): GroupAttentionEntry | undefined {
  const kind = pendingCardActionKind(JSON.parse(row.blocks_json));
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
    const at = "afterAt" in cursor ? cursor.afterAt : 0;
    const id = "afterId" in cursor ? cursor.afterId : "";
    const rooms = await store.db.all<{ id: string }>(`SELECT room.id ${VISIBLE_ROOMS}`, [userId, groupId, groupId]);
    let candidates: CandidateKey[] = [];
    for (const room of rooms) {
      // Seek each authorized room's index. Merge only its bounded head into
      // the group page, then materialize bodies for at most PAGE_SCAN_SIZE IDs.
      const head = await store.db.all<CandidateKey>(`SELECT id,created_at FROM messages INDEXED BY messages_group_attention
        WHERE conversation_id=? AND (${GROUP_ATTENTION_CANDIDATE_PREDICATE}) AND (created_at,id)>(?,?)
        ORDER BY created_at,id LIMIT ?`, [room.id, at, id, PAGE_SCAN_SIZE + 1]);
      candidates = candidates.concat(head).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : Number(a.id > b.id)))
        .slice(0, PAGE_SCAN_SIZE + 1);
    }
    const batch = candidates.slice(0, PAGE_SCAN_SIZE);
    if (!batch.length) return { groupId, items };
    const visible = await store.db.all<Candidate>(`${VISIBLE_CARDS} AND m.id IN (${batch.map(() => "?").join(",")})
      ORDER BY m.created_at,m.id`, [userId, groupId, groupId, ...batch.map(row => row.id)]);
    for (const row of visible) {
      const entry = describe(row);
      if (!entry) continue;
      if (items.length === GROUP_ATTENTION_PAGE_SIZE) {
        const last = items.at(-1)!;
        return { groupId, items, next: { afterAt: last.at, afterId: last.messageId } };
      }
      items.push(entry);
    }
    if (candidates.length > PAGE_SCAN_SIZE) {
      const last = batch.at(-1)!;
      return { groupId, items, next: { afterAt: last.created_at, afterId: last.id } };
    }
    return { groupId, items };
  });
}

export function readGroupAttentionCard(store: HubStore, userId: string, groupId: string, messageId: string, validate?: TransactionGuard): Promise<GroupAttentionDetail> {
  return store.db.serial(async () => {
    const group = await requireAttentionGroup(store, userId, groupId, validate);
    const row = !group.archived && await store.db.get<Candidate>(`${VISIBLE_CARDS} AND m.id=?`, [userId, groupId, groupId, messageId]);
    const entry = row ? describe(row) : undefined;
    if (!entry) throw new HubError("group_attention_not_found", 404);
    // Preserve the actual card version, action IDs and source room. Unknown or
    // obsolete actions are still rechecked by the Hub on interaction.submit.
    const message = await store.messageForUserInTransaction(userId, messageId);
    return { groupId, entry, message };
  });
}
