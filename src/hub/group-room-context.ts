import type { Block } from "../client-protocol/index.js";
import type { GroupLocalSessionDispatch, GroupMemberSession } from "../client-protocol/group-members.js";
import { RUN_FINAL_ANSWER_ELEMENT, runFinalAnswer } from "../client-protocol/run.js";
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

// A review can read human-written room notes, never a transcript of other
// turns. Frozen empty recipients identify record-only posts, even if today
// the group's default responder or mode has changed. Their text never
// changes after posting, so boundaries use the posting sequence: a link
// preview that lands later must not push a note out of the brief.
export const PROJECT_REVIEW_BRIEF_POST = `m.author_type='user' AND m.status='complete'
  AND m.group_recipient_keys_json='[]' AND m.bot_source_json IS NULL AND m.discussion_json IS NULL
  AND m.teamwork_context_json IS NULL AND m.forwarded_json IS NULL AND m.history_json IS NULL
  AND EXISTS (SELECT 1 FROM group_room_posts p WHERE p.message_id=m.id)`;

type ReviewBriefBoundary = { reader: string; kickoff: number; review: number };

export async function projectReviewBriefBoundary(db: HubDatabase, room: string, rootId: string, reviewId: string) {
  return db.get<ReviewBriefBoundary>(`
    SELECT m.author_id AS reader, root.first_seq AS kickoff, review.first_seq AS review
    FROM messages m JOIN message_activity root ON root.conversation_id=m.conversation_id AND root.message_id=m.id
    JOIN message_activity review ON review.conversation_id=root.conversation_id AND review.message_id=?
    WHERE m.id=? AND m.conversation_id=? AND m.author_type='user' AND m.status='complete'
      AND EXISTS (SELECT 1 FROM group_room_posts p WHERE p.message_id=m.id)
      AND EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id=m.conversation_id
        AND cm.member_type='user' AND cm.member_id=m.author_id)
      AND NOT EXISTS (SELECT 1 FROM message_deletions d WHERE d.message_id=m.id AND d.user_id=m.author_id)
      AND root.first_seq<review.first_seq`, [reviewId, rootId, room]);
}

export async function projectReviewRoomBrief(db: HubDatabase, room: string, rootId: string,
  boundary: ReviewBriefBoundary, joinedAfterSeq: number, inheritedJoinAt: number): Promise<ContextLine[]> {
  const rows = await db.all<{ seq: number; created_at: number; name: string; blocks_json: string }>(`
    SELECT a.first_seq AS seq,m.created_at,u.name,m.blocks_json
    FROM message_activity a JOIN messages m ON m.conversation_id=a.conversation_id AND m.id=a.message_id
    JOIN users u ON u.id=m.author_id
    WHERE a.conversation_id=? AND a.first_seq>? AND a.first_at>? AND a.first_seq<?
      AND ((m.reply_to IS NULL AND a.first_seq<?) OR m.reply_to=?)
      AND ${PROJECT_REVIEW_BRIEF_POST}
      AND NOT EXISTS (SELECT 1 FROM message_deletions d WHERE d.message_id=m.id AND d.user_id=?)
    ORDER BY a.first_seq DESC LIMIT 40`,
  [room, joinedAfterSeq, inheritedJoinAt, boundary.review, boundary.kickoff, rootId, boundary.reader]);
  return rows.reverse().flatMap(row => {
    const text = roomTranscriptText(JSON.parse(row.blocks_json) as Block[]).slice(-4000);
    return text ? [{ seq: row.seq, createdAt: row.created_at, authorName: row.name.slice(0, 256), text }] : [];
  });
}

// Shared by the current-room and join-time transcript readers. Scheduler
// inputs and any withheld first round stay private. Successful replies use
// the frozen report, never the Bot's tool cards, snippets or file blocks.
export const DISCUSSION_TRANSCRIPT_JOINS = `
  LEFT JOIN group_discussion_turns speaking ON speaking.input_message_id=m.reply_to
  LEFT JOIN group_discussions discussion ON discussion.id=speaking.discussion_id AND discussion.conversation_id=m.conversation_id`;
export const DISCUSSION_TRANSCRIPT_ALLOWED = `(speaking.id IS NULL OR (
  m.author_type='bot' AND speaking.state='settled' AND speaking.result IN ('answered','partial')
  AND discussion.stage='discussion' AND discussion.status IN ('completed','ended','failed') AND speaking.report_text IS NOT NULL
  AND ((m.bot_source_json IS NULL AND speaking.bot_id=m.author_id) OR json_extract(m.bot_source_json,'$.requestId')=speaking.id)
  AND EXISTS(SELECT 1 FROM json_each(m.blocks_json) b WHERE
    json_extract(b.value,'$.type')='text' OR EXISTS(SELECT 1 FROM json_each(b.value,'$.elements') element
      WHERE json_extract(element.value,'$.name')='${RUN_FINAL_ANSWER_ELEMENT}'))))`;

/** Called in the Hub read transaction. The per-room journal order is the
 * boundary, including when a reply started before the prompt and finished
 * after it. Only completed public text can cross to another member. */
export async function unreadRoomContext(db: HubDatabase, room: string, userId: string, sourceId: string,
  member: Reader, joinedAfterSeq: number, discussionBoundary = false): Promise<ContextLine[]> {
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
    seq: number; created_at: number; blocks_json: string; name: string; seen: number; own: number; author_type: string; speaker_turn: string | null; speaker_text: string | null;
  }>(`${prefix} SELECT a.last_seq AS seq, m.created_at, m.blocks_json, m.author_type,
      COALESCE(q.bot_name_snapshot, CASE WHEN speaking.id IS NOT NULL THEN json_extract(m.bot_source_json,'$.botName') END, b.name, u.name, m.author_id) AS name,
      speaking.id AS speaker_turn, speaking.report_text AS speaker_text,
      CASE WHEN ?='local' THEN EXISTS(SELECT 1 FROM deliveries d WHERE d.bot_id=? AND d.message_id=m.id AND d.status='accepted'
          AND (d.outcome_json IS NULL OR (json_valid(d.outcome_json) AND json_extract(d.outcome_json,'$.outcome')='completed')))
        ELSE EXISTS(SELECT 1 FROM group_remote_questions sent WHERE sent.conversation_id=m.conversation_id
          AND sent.source_message_id=m.id AND sent.member_key=? AND sent.session_id=? AND sent.status='delivered') END AS seen,
      (m.author_type='bot' AND (CASE WHEN speaking.id IS NOT NULL THEN speaking.bot_id=?
        WHEN q.id IS NULL THEN ?='local' AND m.author_id=? ELSE q.member_key=? END)) AS own
    FROM ${activity} a
    JOIN messages m ON m.id=a.message_id AND m.conversation_id=a.conversation_id
    LEFT JOIN users u ON m.author_type='user' AND u.id=m.author_id
    LEFT JOIN bots b ON m.author_type='bot' AND b.id=m.author_id
    LEFT JOIN group_remote_questions q ON m.author_type='bot' AND q.conversation_id=m.conversation_id AND q.answer_message_id=m.id
    ${DISCUSSION_TRANSCRIPT_JOINS}
    WHERE a.conversation_id=? AND a.first_seq>?
      AND a.last_seq < (SELECT first_seq FROM ${activity} WHERE conversation_id=a.conversation_id AND message_id=?)
      AND m.status='complete' AND (m.author_type IN ('user','bot') OR
        (m.author_type='system' AND EXISTS(SELECT 1 FROM group_room_posts handoff WHERE handoff.message_id=m.id))) AND (m.bot_source_json IS NULL OR q.id IS NOT NULL OR speaking.id IS NOT NULL)
      AND (? OR EXISTS(SELECT 1 FROM group_context_posts src WHERE src.message_id=?))
      AND m.discussion_json IS NULL AND m.teamwork_context_json IS NULL AND m.forwarded_json IS NULL
      AND NOT EXISTS(SELECT 1 FROM group_discussion_turns t WHERE t.input_message_id=m.id)
      AND ${DISCUSSION_TRANSCRIPT_ALLOWED}
      AND NOT EXISTS(SELECT 1 FROM message_deletions h WHERE h.message_id=m.id AND h.user_id=?)
    ORDER BY a.last_seq DESC LIMIT 40`,
    [...(indexed ? [] : [room, through, room, room, through]), member.kind, member.botId, member.memberKey, member.sessionId, member.kind === "local" ? member.botId : member.memberKey, member.kind, member.botId, member.memberKey,
      room, joinedAfterSeq, sourceId, Number(discussionBoundary), sourceId, userId]);
  const lines: ContextLine[] = [];
  const spoken = new Set<string>();
  for (const row of rows) {
    if (row.seen) break;
    if (row.own || row.author_type === "system") continue;
    if (row.speaker_turn && spoken.has(row.speaker_turn)) continue;
    if (row.speaker_turn) spoken.add(row.speaker_turn);
    const text = (row.speaker_text ?? roomTranscriptText(JSON.parse(row.blocks_json) as Block[])).slice(-4000);
    if (text) lines.push({ seq: row.seq, authorName: row.name.slice(0, 256), createdAt: row.created_at, text });
  }
  return lines.reverse();
}

/** Re-evaluate membership at the original post before scheduling or delivering
 * derived work. A newly bound/rejoined session must not inherit a request
 * made before it joined, including its attachments or quoted instructions. */
export async function roomHandoffParticipants(db: HubDatabase, room: string, scope: string, rootId: string): Promise<Set<string>> {
  const source = await db.get<{seq: number; at: number}>(`SELECT
      COALESCE(a.first_seq, (SELECT e.seq FROM events e WHERE e.conversation_id=m.conversation_id
        AND e.kind='message.created' AND json_extract(e.payload_json,'$.id')=m.id LIMIT 1)) seq, m.created_at at
    FROM messages m LEFT JOIN message_activity a ON a.conversation_id=m.conversation_id AND a.message_id=m.id
    WHERE m.id=? AND m.conversation_id=? AND m.author_type='user' AND m.status='complete'
      AND EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id=m.conversation_id AND member_id=m.author_id AND member_type='user')
      AND NOT EXISTS(SELECT 1 FROM message_deletions WHERE message_id=m.id AND user_id=m.author_id)`, [rootId, room]);
  if (!source?.seq) return new Set();
  const rows = await db.all<{ key: string }>(`SELECT member_key AS key FROM group_session_members WHERE conversation_id=? AND active=1
      AND (CASE WHEN ?=? THEN joined_after_seq<? ELSE joined_at<? END)
    UNION ALL SELECT 'local:'||b.id FROM conversation_members cm JOIN bots b ON b.id=cm.member_id
      WHERE cm.conversation_id=? AND cm.member_type='bot' AND b.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM group_session_members s WHERE s.conversation_id=? AND s.member_key='local:'||b.id AND s.active=1)
      AND COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key=?||b.id),0)<?`,
    [scope, room, scope, source.seq, source.at, room, scope, legacyRoomJoinKey(room, ""), source.seq]);
  return new Set(rows.map(row => row.key));
}

/** A progress reply's actual delivery identifies the review, even when the same lead has several. */
export function quotedProjectReview(db: HubDatabase, room: string, userId: string, quoteId: string, memberKey: string) {
  return db.get<{ id: string; status: string }>(`
    SELECT h.id,h.status FROM messages quote
    JOIN group_handoffs h ON h.line_message_id=quote.reply_to AND h.conversation_id=quote.conversation_id AND h.to_key=?
    JOIN group_project_task_steps s ON s.handoff_id=h.id AND s.stage='review'
    JOIN messages root ON root.id=h.root_message_id AND root.author_id=?
    WHERE quote.id=? AND quote.conversation_id=? AND quote.author_type='bot' AND quote.status='complete'
      AND h.progress_text IS NOT NULL AND (
        (h.to_key='local:'||quote.author_id AND quote.bot_source_json IS NULL)
        OR EXISTS (SELECT 1 FROM group_remote_questions q WHERE q.id=h.question_id AND q.answer_message_id=quote.id)
      )`, [memberKey, userId, quoteId, room]);
}

export async function pendingProjectReviewResume(db: HubDatabase, handoffId: string) {
  return db.get(`SELECT 1 FROM group_project_review_resumes resume
    WHERE resume.handoff_id=? AND (
      EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id=resume.message_id AND d.status='pending')
      OR EXISTS (SELECT 1 FROM group_remote_questions q WHERE q.source_message_id=resume.message_id
        AND q.stopped_unanswered=0 AND q.answer_message_id IS NULL AND q.status IN ('sending','delivered','uncertain'))
      OR EXISTS (SELECT 1 FROM group_handoff_pending p WHERE p.input_id=resume.message_id)
    )`, [handoffId]);
}

export async function mayDeliverRoomHandoff(db: HubDatabase, room: string, scope: string, sourceId: string, memberKey: string): Promise<boolean> {
  const line = await db.get<{ root_message_id: string; status: string; resumed: number; id: string }>(`
    SELECT h.root_message_id,h.status,h.id, (h.line_message_id!=?) AS resumed
    FROM group_handoffs h
    WHERE h.id=COALESCE((SELECT handoff_id FROM group_project_review_resumes WHERE message_id=?),
      (SELECT id FROM group_handoffs WHERE line_message_id=?)) AND h.to_key=? AND h.conversation_id=?`,
    [sourceId, sourceId, sourceId, memberKey, room]);
  if (!line) return !await db.get("SELECT 1 FROM group_project_review_resumes WHERE message_id=?", [sourceId]);
  if (line.resumed) {
    if (line.status !== "progress" || !await db.get(`
      SELECT 1 FROM group_handoffs h JOIN messages input ON input.id=?
      JOIN messages root ON root.id=h.root_message_id AND root.author_id=input.author_id AND root.conversation_id=h.conversation_id
      JOIN conversations room ON room.id=h.conversation_id AND room.id=input.conversation_id AND room.archived=0 AND room.hidden=0
      JOIN conversations parent ON parent.id=h.group_id AND parent.archived=0 AND parent.hidden=0
      JOIN conversation_members cm ON cm.conversation_id=room.id AND cm.member_type='user' AND cm.member_id=input.author_id
      WHERE h.id=? AND NOT EXISTS (SELECT 1 FROM group_discussions g WHERE g.group_id=h.group_id
        AND g.status IN ('running','pausing','paused','ending'))
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE
        (m.id IN (input.id,input.reply_to,root.id,h.line_message_id,h.source_input_id)
          OR (m.conversation_id=h.conversation_id AND m.author_type='bot' AND m.reply_to=h.source_input_id AND (
              (h.from_key='local:'||m.author_id AND m.bot_source_json IS NULL)
              OR EXISTS (SELECT 1 FROM group_remote_questions q WHERE q.member_key=h.from_key AND q.answer_message_id=m.id))))
        AND (m.status='deleted' OR EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=m.id AND d.user_id=input.author_id)))`,
      [sourceId, line.id])) return false;
  } else if (line.status !== "queued" && line.status !== "admitted") return false;
  return (await roomHandoffParticipants(db, room, scope, line.root_message_id)).has(memberKey) &&
    !await db.get(`SELECT 1 FROM group_handoff_stops s JOIN messages root ON root.id=?
      WHERE s.conversation_id=? AND s.member_key IN ('*',?) AND s.through_at>=root.created_at`, [line.root_message_id, room, memberKey]);
}
