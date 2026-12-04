import type { Block } from "../client-protocol/index.js";
import type { GroupLocalSessionDispatch, GroupMemberSession } from "../client-protocol/group-members.js";
import { runFinalAnswer } from "../client-protocol/run.js";
import { activityEventColumns } from "./message-activity-sql.js";
import type { HubDatabase } from "./database.js";

type ContextLine = NonNullable<GroupLocalSessionDispatch["contextMessages"]>[number];
type Reader = Pick<GroupMemberSession, "botId" | "kind" | "memberKey" | "sessionId">;

export function roomTranscriptText(blocks: Block[]): string {
  return blocks.map(block => block.type === "text" ? block.text : block.type === "card" ? runFinalAnswer(block) : undefined)
    .filter(Boolean).join("\n").trim();
}

// Keep the most recent text within the room budget; room snapshots travel to
// local and remote engines over different transports but quote the same lines.
export function fitRoomContext(lines: ContextLine[]): ContextLine[] {
  let remaining = 24_000;
  let start = lines.length;
  while (start > 0 && lines.length - start < 200) {
    const size = Buffer.byteLength(JSON.stringify(lines[start - 1])) + 1;
    if (size > remaining) break;
    remaining -= size;
    start--;
  }
  return lines.slice(start);
}

export function legacyRoomJoinKey(room: string, botId: string): string {
  return `group-room-joined:${room}:${botId}`;
}

/** Called in the Hub read transaction. The per-room journal order is the
 * boundary, including when a reply started before the prompt and finished
 * after it. Only completed public text can cross to another member. */
export async function unreadRoomContext(db: HubDatabase, room: string, userId: string, sourceId: string,
  member: Reader, joinedAfterSeq: number): Promise<ContextLine[]> {
  const coverage = await db.get<{ through_seq: number | null; head: number; floor: number }>(
    `SELECT (SELECT through_seq FROM conversation_activity WHERE conversation_id=?) through_seq,
      (SELECT COALESCE(MAX(seq),0) FROM events WHERE conversation_id=?) head,
      COALESCE((SELECT seq FROM event_history_floor WHERE conversation_id=?),0) floor`, [room, room, room]);
  const through = coverage?.through_seq ?? 0;
  if (!coverage || through < coverage.floor || through > coverage.head) return [];
  // A just-upgraded or restored room may still be building its index. Fold
  // only its uncovered tail before comparing the source and reply sequences.
  const indexed = through === coverage.head;
  const activity = indexed ? "message_activity" : "room_activity";
  const prefix = indexed ? "" : `WITH tail AS (
    SELECT seq, ${activityEventColumns("payload_json", "kind")} FROM events WHERE conversation_id=? AND seq>?
    ), room_activity AS (
      SELECT ? AS conversation_id, message_id, MIN(first_seq) first_seq, MAX(last_seq) last_seq FROM (
        SELECT message_id, first_seq, last_seq FROM message_activity WHERE conversation_id=? AND last_seq<=?
        UNION ALL SELECT message_id, seq, seq FROM tail WHERE message_id IS NOT NULL
      ) GROUP BY message_id
    )`;
  const rows = await db.all<{
    seq: number; created_at: number; blocks_json: string; name: string; seen: number; own: number; author_type: string;
  }>(`${prefix} SELECT a.last_seq AS seq, m.created_at, m.blocks_json, m.author_type,
      COALESCE(q.bot_name_snapshot, b.name, u.name, m.author_id) AS name,
      CASE WHEN ?='local' THEN EXISTS(SELECT 1 FROM deliveries d WHERE d.bot_id=? AND d.message_id=m.id AND d.status='accepted'
          AND (d.outcome_json IS NULL OR (json_valid(d.outcome_json) AND json_extract(d.outcome_json,'$.outcome')='completed')))
        ELSE EXISTS(SELECT 1 FROM group_remote_questions sent WHERE sent.conversation_id=m.conversation_id
          AND sent.source_message_id=m.id AND sent.member_key=? AND sent.session_id=? AND sent.status='delivered') END AS seen,
      (m.author_type='bot' AND (CASE WHEN q.id IS NULL THEN ?='local' AND m.author_id=? ELSE q.member_key=? END)) AS own
    FROM ${activity} a
    JOIN messages m ON m.id=a.message_id AND m.conversation_id=a.conversation_id
    LEFT JOIN users u ON m.author_type='user' AND u.id=m.author_id
    LEFT JOIN bots b ON m.author_type='bot' AND b.id=m.author_id
    LEFT JOIN group_remote_questions q ON m.author_type='bot' AND q.conversation_id=m.conversation_id AND q.answer_message_id=m.id
    WHERE a.conversation_id=? AND a.first_seq>?
      AND a.last_seq < (SELECT first_seq FROM ${activity} WHERE conversation_id=a.conversation_id AND message_id=?)
      AND m.status='complete' AND (m.author_type IN ('user','bot') OR
        (m.author_type='system' AND EXISTS(SELECT 1 FROM group_room_posts handoff WHERE handoff.message_id=m.id))) AND (m.bot_source_json IS NULL OR q.id IS NOT NULL)
      AND EXISTS(SELECT 1 FROM group_room_posts src WHERE src.message_id=?)
      AND m.discussion_json IS NULL AND m.teamwork_context_json IS NULL AND m.forwarded_json IS NULL
      AND NOT EXISTS(SELECT 1 FROM group_discussion_turns t WHERE t.input_message_id=m.id OR t.input_message_id=m.reply_to)
      AND NOT EXISTS(SELECT 1 FROM message_deletions h WHERE h.message_id=m.id AND h.user_id=?)
    ORDER BY a.last_seq DESC LIMIT 40`,
    [...(indexed ? [] : [room, through, room, room, through]), member.kind, member.botId, member.memberKey, member.sessionId, member.kind, member.botId, member.memberKey,
      room, joinedAfterSeq, sourceId, sourceId, userId]);
  const lines: ContextLine[] = [];
  for (const row of rows) {
    if (row.seen) break;
    if (row.own || row.author_type === "system") continue;
    const blocks = JSON.parse(row.blocks_json) as Block[];
    const text = roomTranscriptText(blocks).slice(-4000);
    if (text) lines.push({ seq: row.seq, authorName: row.name.slice(0, 256), createdAt: row.created_at, text });
  }
  return lines.reverse();
}
