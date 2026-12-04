import { GROUP_WORK_ITEM_PAGE_SIZE, GROUP_WORK_ITEM_PHASES, groupWorkItemsQuerySchema, groupWorkItemsSchema, type GroupWorkItemPhase, type GroupWorkItems } from "../client-protocol/group-work-items.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

// Both sources share room membership. Dispatch ticket access is owner-only;
// ordinary room inputs also apply the caller's personal message deletions.
const ROOM_WORK = `
  WITH access(group_id,user_id,read_tickets) AS (VALUES(?,?,?)),
  rooms AS (
    SELECT c.id,c.title
    FROM conversations c CROSS JOIN access a
    WHERE (c.id=a.group_id OR c.parent_id=a.group_id) AND c.type='group' AND c.hidden=0
      AND EXISTS (SELECT 1 FROM conversation_members cm
        WHERE cm.conversation_id=c.id AND cm.member_type='user' AND cm.member_id=a.user_id)
  ),
  visible_messages AS (
    SELECT m.id,m.conversation_id,m.created_at,m.author_type,m.bot_source_json,m.discussion_json,
           m.teamwork_context_json,m.forwarded_json,m.group_recipient_keys_json,m.blocks_json,r.title AS conversation_title
    FROM rooms r JOIN messages m ON m.conversation_id=r.id CROSS JOIN access a
    WHERE m.status!='deleted' AND m.author_type IN ('user','system') AND NOT EXISTS
      (SELECT 1 FROM message_deletions hide WHERE hide.message_id=m.id AND hide.user_id=a.user_id)
  ),
  inputs AS (
    SELECT m.id,m.conversation_id,m.conversation_title,m.created_at,m.group_recipient_keys_json AS recipients,
           SUBSTR(COALESCE((SELECT TRIM(json_extract(block.value,'$.text'))
             FROM json_each(m.blocks_json) block
             WHERE json_extract(block.value,'$.type')='text' AND TRIM(json_extract(block.value,'$.text'))!=''
             ORDER BY block.key LIMIT 1),''),1,200) AS title,
           NULL AS handoff_from,NULL AS handoff_name,NULL AS handoff_status,NULL AS handoff_kind
    FROM visible_messages m
    WHERE m.author_type='user' AND m.bot_source_json IS NULL AND m.discussion_json IS NULL
      AND m.teamwork_context_json IS NULL AND m.forwarded_json IS NULL AND m.group_recipient_keys_json IS NOT NULL
      AND (EXISTS (SELECT 1 FROM group_room_posts p WHERE p.message_id=m.id)
        OR json_array_length(m.group_recipient_keys_json)>0)
    UNION ALL
    SELECT line.id,line.conversation_id,line.conversation_title,h.created_at,
           json_array(h.to_key),SUBSTR(COALESCE(json_extract(line.blocks_json,'$[0].text'),''),1,200),
           h.from_name,h.to_name,h.status,h.kind
    FROM group_handoffs h
    LEFT JOIN group_project_task_steps step ON step.handoff_id=h.id
    JOIN visible_messages line ON line.id=h.line_message_id AND line.conversation_id=h.conversation_id
    JOIN visible_messages root ON root.id=h.root_message_id AND root.conversation_id=h.conversation_id
    JOIN group_room_posts p ON p.message_id=line.id CROSS JOIN access a
    WHERE h.group_id=a.group_id AND h.kind IN ('asked','question','answer')
      AND (step.task_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM group_project_task_steps later JOIN group_handoffs next ON next.id=later.handoff_id
        WHERE later.task_id=step.task_id AND next.rowid>h.rowid))
      AND (step.task_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM group_project_tasks t JOIN message_deletions hide ON hide.message_id=t.input_id
        WHERE t.id=step.task_id AND hide.user_id=a.user_id))
      AND NOT EXISTS(SELECT 1 FROM messages origin
        JOIN message_deletions hidden ON hidden.message_id=origin.id AND hidden.user_id=a.user_id
        WHERE origin.conversation_id=h.conversation_id AND (origin.id=h.source_input_id OR
          (origin.reply_to=h.source_input_id AND origin.author_type='bot' AND
           (h.from_key='local:'||origin.author_id OR EXISTS(SELECT 1 FROM group_remote_questions q
             WHERE q.conversation_id=origin.conversation_id AND q.answer_message_id=origin.id AND q.member_key=h.from_key)))))
  ),
  local_room_work AS (
    SELECT i.*, 'local:'||d.bot_id AS member_key,COALESCE(i.handoff_name,b.name,d.bot_id) AS member_name,
           NULL AS host_name, CASE
      WHEN i.handoff_status='stopped' OR d.status='cancelled' OR json_extract(d.outcome_json,'$.outcome')='cancelled' THEN 'stopped'
      WHEN i.handoff_status='failed' OR d.status='failed'
        OR json_extract(d.outcome_json,'$.outcome') IN ('failed','runtime_limit','inactivity_timeout') THEN 'failed'
      WHEN i.handoff_status='progress' OR h.outcome='progress' THEN 'progress'
      WHEN i.handoff_status='answered' OR json_extract(d.outcome_json,'$.outcome')='completed' THEN 'answered'
      WHEN json_extract(d.outcome_json,'$.outcome')='incomplete' THEN 'incomplete'
      WHEN d.status='accepted' THEN CASE WHEN reply.status='complete' THEN 'answered'
        WHEN reply.status='error' THEN 'failed' ELSE 'unknown' END
      WHEN d.status='pending' AND reply.status='streaming' THEN 'running'
      WHEN d.status='pending' AND d.queue_paused=1 THEN 'paused'
      WHEN d.status='pending' AND d.dispatched=1 THEN 'delivered'
      WHEN d.status='pending' THEN 'queued'
      ELSE 'unknown' END AS status,
      i.created_at AS updated_at
    FROM inputs i JOIN deliveries d ON d.message_id=i.id
    LEFT JOIN bots b ON b.id=d.bot_id
    LEFT JOIN group_handoff_turns h ON h.input_message_id=i.id AND h.speaker_key='local:'||d.bot_id
    LEFT JOIN messages reply ON reply.id=(SELECT m.id FROM messages m
      WHERE m.conversation_id=i.conversation_id AND m.reply_to=i.id AND m.author_type='bot'
        AND m.author_id=d.bot_id AND m.bot_source_json IS NULL AND m.status!='deleted'
      ORDER BY m.created_at DESC,m.id DESC LIMIT 1)
    WHERE EXISTS (SELECT 1 FROM json_each(i.recipients) j WHERE j.value='local:'||d.bot_id)
  ),
  remote_room_work AS (
    SELECT i.*,q.member_key,COALESCE(i.handoff_name,q.bot_name_snapshot) AS member_name,
           q.host_name, CASE
      WHEN i.handoff_status='progress' OR h.outcome='progress' THEN 'progress'
      WHEN i.handoff_status='stopped' OR q.stopped_unanswered=1 THEN 'stopped_waiting'
      WHEN i.handoff_status='failed' THEN 'failed'
      WHEN q.answer_message_id IS NOT NULL OR q.answered_at IS NOT NULL OR i.handoff_status='answered' THEN 'answered'
      WHEN q.status='failed' THEN 'delivery_failed'
      WHEN q.status='sending' THEN 'sending'
      WHEN q.status='delivered' THEN 'delivered'
      ELSE 'unknown' END AS status,
      q.updated_at,
      ROW_NUMBER() OVER(PARTITION BY i.id,q.member_key ORDER BY q.updated_at DESC,q.id DESC) AS numbered
    FROM inputs i JOIN group_remote_questions q ON q.source_message_id=i.id AND q.conversation_id=i.conversation_id
    LEFT JOIN group_handoff_turns h ON h.input_message_id=i.id AND h.speaker_key=q.member_key
    CROSS JOIN access a
    WHERE q.group_id=a.group_id AND EXISTS (SELECT 1 FROM json_each(i.recipients) j WHERE j.value=q.member_key)
  ),
  room_work AS (
    SELECT id,conversation_id,conversation_title,member_key,member_name,host_name,title,status,handoff_from,handoff_kind,updated_at FROM local_room_work
    UNION ALL
    SELECT id,conversation_id,conversation_title,member_key,member_name,host_name,title,status,handoff_from,handoff_kind,updated_at FROM remote_room_work WHERE numbered=1
  ),
  work AS (
    SELECT 'room' AS kind,id,conversation_id,conversation_title,member_key,member_name,host_name,title,status,handoff_from,handoff_kind,
           NULL AS bot_id,0 AS paused,NULL AS waiting_for,updated_at,
           CASE WHEN status IN ('answered','failed','delivery_failed','stopped','stopped_waiting','incomplete') THEN 'closed'
                WHEN status IN ('running','progress') THEN 'running' ELSE 'planned' END AS phase
    FROM room_work
    UNION ALL
    SELECT 'ticket',t.id,t.conversation_id,r.title,'local:'||t.dispatcher_bot_id,b.name,NULL,t.title,t.status,NULL,NULL,
           t.dispatcher_bot_id,t.paused,CASE WHEN t.status='working'
                 AND json_extract(t.attempts_json,'$[#-1].endedAt') IS NULL
                 AND json_extract(t.attempts_json,'$[#-1].stopRequested') IS NULL
                 THEN json_extract(t.attempts_json,'$[#-1].waitingFor.kind') END,t.updated_at,
           CASE WHEN t.status='queued' THEN 'planned'
                WHEN t.status IN ('done','cancelled') THEN 'closed' ELSE 'running' END
    FROM rooms r JOIN dispatch_tickets t ON t.conversation_id=r.id CROSS JOIN access a
    JOIN bots b ON b.id=t.dispatcher_bot_id AND b.role='dispatcher' AND b.deleted_at IS NULL
    WHERE a.read_tickets=1 AND NOT EXISTS (SELECT 1 FROM dispatch_ticket_removals gone WHERE gone.ticket_id=t.id)
      AND t.status IN ('queued','working','needs_answer','needs_review','blocked','done','cancelled')
  )
`;

type ItemRow = {
  kind: "room" | "ticket"; id: string; conversation_id: string; conversation_title: string;
  member_key: string; member_name: string; host_name: string | null; title: string; status: string;
  handoff_from: string | null; handoff_kind: string | null; bot_id: string | null; paused: number; waiting_for: string | null;
};

export async function readGroupWorkItems(store: HubStore, userId: string, groupId: string, query: unknown, validate?: TransactionGuard): Promise<GroupWorkItems> {
  const input = groupWorkItemsQuerySchema.parse(query);
  return store.db.serial(async () => {
    await validate?.();
    await store.requireMember(userId, groupId);
    const group = await store.conversationInTransaction(groupId);
    if (group.type !== "group" || group.parentId || group.hidden) throw new HubError("group_required", 400);
    const owner = await store.db.get("SELECT 1 FROM users WHERE id=? AND role='owner'", [userId]);
    const args = [groupId, userId, Number(!!owner)];
    const members = await store.db.all<{ id: string; name: string; host_name: string | null }>(
      `${ROOM_WORK} SELECT member_key AS id,MAX(member_name) AS name,MAX(host_name) AS host_name FROM work GROUP BY member_key ORDER BY name,id`, args);
    const rows = await store.db.all<{
      phase: GroupWorkItemPhase; total: number; page: number; kind: null;
    } | (ItemRow & { phase: GroupWorkItemPhase; total: number; page: number })>(
      `${ROOM_WORK},
      requested(phase,requested_page) AS (VALUES ('running',?),('planned',?),('closed',?)),
      ranked AS (
        SELECT work.*,ROW_NUMBER() OVER(PARTITION BY phase ORDER BY updated_at DESC,id DESC,member_key) AS ordinal
        FROM work ${input.memberId ? "WHERE member_key=?" : ""}
      ),
      counted AS (SELECT phase,COUNT(*) AS total FROM ranked GROUP BY phase),
      pages AS (
        SELECT requested.phase,COALESCE(counted.total,0) AS total,
               MIN(requested_page,MAX(0,(COALESCE(counted.total,0)-1)/${GROUP_WORK_ITEM_PAGE_SIZE})) AS page
        FROM requested LEFT JOIN counted USING (phase)
      )
      SELECT ranked.kind,ranked.id,ranked.conversation_id,ranked.conversation_title,ranked.member_key,
             ranked.member_name,ranked.host_name,ranked.title,ranked.status,ranked.handoff_from,ranked.bot_id,
             ranked.paused,ranked.waiting_for,ranked.handoff_kind,pages.phase,pages.total,pages.page
      FROM pages LEFT JOIN ranked ON ranked.phase=pages.phase
        AND ranked.ordinal>pages.page*${GROUP_WORK_ITEM_PAGE_SIZE}
        AND ranked.ordinal<=(pages.page+1)*${GROUP_WORK_ITEM_PAGE_SIZE}
      ORDER BY pages.phase,ranked.ordinal`,
      [...args, input.running, input.planned, input.closed, ...(input.memberId ? [input.memberId] : [])],
    );
    const sections = GROUP_WORK_ITEM_PHASES.map(phase => {
      const lane = rows.filter(row => row.phase === phase);
      return { phase, page: lane[0]?.page ?? 0, total: lane[0]?.total ?? 0, items: lane.flatMap(row => row.kind === null ? [] : [{
        kind: row.kind, conversationId: row.conversation_id, conversationTitle: row.conversation_title,
        memberKey: row.member_key, memberName: row.member_name, ...(row.host_name ? { hostName: row.host_name } : {}),
        title: row.title.slice(0, 200), status: row.status,
        ...(row.kind === "ticket" ? {
          id: row.id, dispatcherBotId: row.bot_id, paused: !!row.paused, ...(row.waiting_for ? { waitingFor: row.waiting_for } : {}),
        } : { sourceMessageId: row.id, ...(row.handoff_from ? { handoffFrom: row.handoff_from, handoffKind: row.handoff_kind } : {}) }),
      }]) };
    });
    return groupWorkItemsSchema.parse({
      groupId, memberId: input.memberId,
      members: members.map(member => ({ id: member.id, name: member.name, ...(member.host_name ? { hostName: member.host_name } : {}) })), sections,
    });
  });
}
