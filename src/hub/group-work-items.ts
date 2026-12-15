import { GROUP_WORK_ITEM_PAGE_SIZE, GROUP_WORK_ITEM_PHASES, groupWorkItemsQuerySchema, groupWorkItemsSchema, type GroupWorkItemPhase, type GroupWorkItems } from "../client-protocol/group-work-items.js";
import { pendingGroupCardFilter } from "./group-attention.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

// All sources share room membership. Dispatch ticket access is owner-only.
const groupWorkSql = (includeAttention: boolean) => `
  WITH access(group_id,user_id,read_tickets,read_projects) AS (VALUES(?,?,?,?)),
  rooms AS (
    SELECT c.id,c.title,c.archived
    FROM conversations c CROSS JOIN access a
    WHERE (c.id=a.group_id OR c.parent_id=a.group_id) AND c.type='group' AND c.hidden=0
      AND EXISTS (SELECT 1 FROM conversation_members cm
        WHERE cm.conversation_id=c.id AND cm.member_type='user' AND cm.member_id=a.user_id)
  ),
  ${includeAttention ? `pending_attention AS (
    SELECT m.id,m.reply_to,room.id AS conversation_id,room.title AS conversation_title,
           'local:'||b.id AS member_key,b.name AS member_name,m.group_attention_kind AS status,m.created_at
    FROM rooms room CROSS JOIN access a
    JOIN messages m INDEXED BY messages_group_pending_attention ON m.conversation_id=room.id
    JOIN bots b ON b.id=m.author_id
    WHERE room.archived=0 AND ${pendingGroupCardFilter("a.user_id")}
      AND EXISTS (SELECT 1 FROM rooms root WHERE root.id=a.group_id AND root.archived=0)
  ),` : ""}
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
      AND NOT EXISTS (SELECT 1 FROM group_project_review_resumes resume WHERE resume.message_id=m.id)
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
      WHEN i.handoff_status='failed' THEN 'failed'
      WHEN i.handoff_status='answered' THEN 'answered'
      WHEN i.handoff_status='stopped' OR d.status='cancelled' OR json_extract(d.outcome_json,'$.outcome')='cancelled' THEN 'stopped'
      WHEN d.status='failed'
        OR json_extract(d.outcome_json,'$.outcome') IN ('failed','runtime_limit','inactivity_timeout') THEN 'failed'
      WHEN i.handoff_status='progress' OR h.outcome='progress' THEN 'progress'
      WHEN json_extract(d.outcome_json,'$.outcome')='completed' THEN 'answered'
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
      WHEN i.handoff_status='stopped' OR q.stopped_unanswered=1 THEN 'stopped_waiting'
      WHEN i.handoff_status='failed' THEN 'failed'
      WHEN i.handoff_status='answered' THEN 'answered'
      WHEN i.handoff_status='progress' OR h.outcome='progress' THEN 'progress'
      WHEN q.answer_message_id IS NOT NULL OR q.answered_at IS NOT NULL THEN 'answered'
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
  project_work AS (
    SELECT work.*, task.id AS task_id, stage.stage,
      task.brief, task.requester_key AS lead_key, task.worker_key,
      assigned.from_name AS lead_name, assigned.to_name AS worker_name,
      (SELECT q.host_name FROM group_remote_questions q WHERE q.source_message_id=task.input_id
        AND q.member_key=task.requester_key AND q.conversation_id=assigned.conversation_id
        ORDER BY q.updated_at DESC,q.id DESC LIMIT 1) AS lead_host_name,
      (SELECT q.host_name FROM group_remote_questions q WHERE q.id=assigned.question_id) AS worker_host_name,
      assigned.line_message_id AS assignment_message_id, assigned.root_message_id,
      CASE WHEN owner.owner_id=a.user_id AND owner.archived=0 AND room.archived=0 AND mail.stopped_unanswered=0
        AND mail.answer_message_id IS NULL AND mail.status IN ('failed','uncertain') AND latest.status IN ('queued','admitted')
        THEN mail.id END AS retry_question_id,
      (SELECT COUNT(*) FROM group_project_task_steps revision
        WHERE revision.task_id=task.id AND revision.stage='revision'
          AND NOT EXISTS (SELECT 1 FROM group_question_waits w WHERE w.continuation_id=revision.handoff_id)) AS revision,
      (SELECT reply.id FROM messages reply
        WHERE reply.conversation_id=latest.conversation_id AND reply.author_type='bot' AND reply.status='complete'
          -- A review waiting for another member cannot be resumed manually.
          AND NOT EXISTS (SELECT 1 FROM group_question_waits w WHERE w.task_step_id=latest.id AND w.outcome IS NULL)
          AND ((latest.to_key='local:'||reply.author_id AND reply.bot_source_json IS NULL
              AND reply.reply_to=COALESCE(resume.message_id,latest.line_message_id)) OR
            reply.id=(SELECT answer_message_id FROM group_remote_questions q WHERE
              (resume.message_id IS NULL AND q.id=latest.question_id) OR
              (q.source_message_id=resume.message_id AND q.member_key=latest.to_key AND q.conversation_id=latest.conversation_id)))
          AND NOT EXISTS(SELECT 1 FROM message_deletions hide WHERE hide.message_id=reply.id AND hide.user_id=a.user_id)
        ORDER BY reply.created_at DESC,reply.id DESC LIMIT 1) AS reply_message_id,
      CASE
        WHEN EXISTS (SELECT 1 FROM meta WHERE key='group-project-revisions-paused:'||task.id) THEN 'revision_limit'
        WHEN latest.status='stopped' OR work.status IN ('stopped','stopped_waiting') THEN 'stopped'
        WHEN work.status='delivery_failed' THEN 'delivery_failed'
        WHEN work.status IN ('failed','incomplete') THEN 'failed'
        WHEN latest.status='answered' AND stage.stage='review' THEN 'done'
        WHEN work.status='progress' THEN 'progress'
        WHEN mail.status='uncertain' THEN 'delivery_uncertain'
        WHEN latest.status='admitted' OR work.status='running' THEN
          CASE stage.stage WHEN 'review' THEN 'reviewing' WHEN 'revision' THEN 'revising' ELSE 'working' END
        WHEN stage.stage='review' THEN 'ready_for_review'
        WHEN stage.stage='revision' THEN 'revision_requested'
        ELSE 'queued'
      END AS task_status,
      MAX(work.updated_at, COALESCE(latest.admitted_at,0), COALESCE(latest.settled_at,0)) AS task_updated_at
    FROM room_work work
    JOIN group_handoffs latest ON latest.line_message_id=work.id AND latest.to_key=work.member_key
    JOIN group_project_task_steps stage ON stage.handoff_id=latest.id
    JOIN group_project_tasks task ON task.id=stage.task_id
    JOIN group_handoffs assigned ON assigned.id=task.id
    JOIN visible_messages original ON original.id=task.input_id AND original.conversation_id=latest.conversation_id
    JOIN visible_messages assignment ON assignment.id=assigned.line_message_id AND assignment.conversation_id=latest.conversation_id
    JOIN rooms room ON room.id=latest.conversation_id
    CROSS JOIN access a JOIN conversations owner ON owner.id=a.group_id
    LEFT JOIN group_remote_questions mail ON mail.id=latest.question_id
    LEFT JOIN group_project_review_resumes resume ON resume.handoff_id=latest.id AND EXISTS (
      SELECT 1 FROM group_handoff_turns turn WHERE turn.input_message_id=resume.message_id
        AND turn.speaker_key=latest.to_key AND turn.outcome='review_completed')
    WHERE a.read_projects=1
  ),
  work AS (
    SELECT 'room' AS kind,id,conversation_id,conversation_title,member_key,member_name,host_name,title,status,handoff_from,handoff_kind,
           NULL AS bot_id,0 AS paused,NULL AS waiting_for,updated_at,
           CASE WHEN status IN ('answered','failed','delivery_failed','stopped','stopped_waiting','incomplete') THEN 'closed'
                WHEN status IN ('running','progress') THEN 'running' ELSE 'planned' END AS phase,
           NULL AS project
    FROM room_work CROSS JOIN access a
    WHERE (a.read_projects=0 OR NOT EXISTS (SELECT 1 FROM group_handoffs h
      JOIN group_project_task_steps s ON s.handoff_id=h.id WHERE h.line_message_id=room_work.id))
      ${includeAttention ? `AND NOT EXISTS (SELECT 1 FROM pending_attention card
        WHERE card.conversation_id=room_work.conversation_id AND card.reply_to=room_work.id
          AND card.member_key=room_work.member_key)` : ""}
    UNION ALL
    SELECT 'project',task_id,conversation_id,conversation_title,member_key,member_name,host_name,SUBSTR(brief,1,200),
           task_status,NULL,NULL,NULL,0,NULL,task_updated_at,
           CASE WHEN task_status IN ('done','failed','stopped','revision_limit') THEN 'closed'
                WHEN task_status='queued' THEN 'planned' ELSE 'running' END,
           json_object(
             'stage',stage,'brief',brief,'revision',revision,'assignmentMessageId',assignment_message_id,
             'latestMessageId',id,'rootMessageId',root_message_id,'replyMessageId',reply_message_id,'retryQuestionId',retry_question_id,'deliveryStatus',status,
             'lead',json_object('key',lead_key,'name',lead_name,'hostName',lead_host_name),
             'worker',json_object('key',worker_key,'name',worker_name,'hostName',worker_host_name))
    FROM project_work
    UNION ALL
    SELECT 'ticket',t.id,t.conversation_id,r.title,'local:'||t.dispatcher_bot_id,b.name,NULL,t.title,t.status,NULL,NULL,
           t.dispatcher_bot_id,t.paused,CASE WHEN t.status='working'
                 AND json_extract(t.attempts_json,'$[#-1].endedAt') IS NULL
                 AND json_extract(t.attempts_json,'$[#-1].stopRequested') IS NULL
                 THEN json_extract(t.attempts_json,'$[#-1].waitingFor.kind') END,t.updated_at,
           CASE WHEN t.status='queued' THEN 'planned'
                WHEN t.status IN ('done','cancelled') THEN 'closed' ELSE 'running' END,NULL
    FROM rooms r JOIN dispatch_tickets t ON t.conversation_id=r.id CROSS JOIN access a
    JOIN bots b ON b.id=t.dispatcher_bot_id AND b.role='dispatcher' AND b.deleted_at IS NULL
    WHERE a.read_tickets=1 AND NOT EXISTS (SELECT 1 FROM dispatch_ticket_removals gone WHERE gone.ticket_id=t.id)
      AND t.status IN ('queued','working','needs_answer','needs_review','blocked','done','cancelled')
    ${includeAttention ? `UNION ALL
    SELECT 'attention',id,conversation_id,conversation_title,member_key,member_name,NULL,'',status,NULL,NULL,
           NULL,0,NULL,created_at,'running',NULL
    FROM pending_attention` : ""}
  )
`;

type ItemRow = {
  kind: "room" | "ticket" | "project" | "attention"; id: string; conversation_id: string; conversation_title: string;
  member_key: string; member_name: string; host_name: string | null; title: string; status: string;
  handoff_from: string | null; handoff_kind: string | null; bot_id: string | null; paused: number; waiting_for: string | null; project: string | null;
};

const needsYou = "(kind='attention' OR (kind='ticket' AND (status IN ('needs_answer','needs_review') OR waiting_for IN ('approval','answer'))))";

export async function readGroupWorkItems(store: HubStore, userId: string, groupId: string, query: unknown, validate?: TransactionGuard): Promise<GroupWorkItems> {
  const input = groupWorkItemsQuerySchema.parse(query);
  return store.db.serial(async () => {
    await validate?.();
    await store.requireMember(userId, groupId);
    const group = await store.conversationInTransaction(groupId);
    if (group.type !== "group" || group.parentId || group.hidden) throw new HubError("group_required", 400);
    const owner = await store.db.get("SELECT 1 FROM users WHERE id=? AND role='owner'", [userId]);
    const attention = input.attention;
    const sql = groupWorkSql(attention === "1");
    const args = [groupId, userId, Number(!!owner), Number(input.projectTasks === "1")];
    const members = await store.db.all<{ id: string; name: string; host_name: string | null }>(
      `${sql}, responsible AS (
        SELECT member_key AS id, member_name AS name, host_name FROM work
        UNION ALL SELECT lead_key,lead_name,lead_host_name FROM project_work
        UNION ALL SELECT worker_key,worker_name,worker_host_name FROM project_work
      ) SELECT id,MAX(name) AS name,MAX(host_name) AS host_name FROM responsible GROUP BY id ORDER BY name,id`, args);
    const rows = await store.db.all<{
      phase: GroupWorkItemPhase; total: number; page: number; kind: null;
    } | (ItemRow & { phase: GroupWorkItemPhase; total: number; page: number })>(
      `${sql},
      requested(phase,requested_page) AS (VALUES ('running',?),('planned',?),('closed',?)),
      member_filter(id) AS (VALUES (?)),
      ranked AS (
        SELECT work.*,ROW_NUMBER() OVER(PARTITION BY phase ORDER BY COALESCE(${needsYou},0) DESC,updated_at DESC,work.id DESC,member_key) AS ordinal
        FROM work CROSS JOIN member_filter f
        WHERE (f.id IS NULL OR member_key=f.id OR json_extract(project,'$.lead.key')=f.id OR json_extract(project,'$.worker.key')=f.id)
          AND (?=0 OR (${needsYou} AND EXISTS (
            SELECT 1 FROM rooms r WHERE r.id=work.conversation_id AND r.archived=0
              AND NOT EXISTS (SELECT 1 FROM rooms root CROSS JOIN access a WHERE root.id=a.group_id AND root.archived=1)
          )))
      ),
      counted AS (SELECT phase,COUNT(*) AS total FROM ranked GROUP BY phase),
      pages AS (
        SELECT requested.phase,COALESCE(counted.total,0) AS total,
               MIN(requested_page,MAX(0,(COALESCE(counted.total,0)-1)/${GROUP_WORK_ITEM_PAGE_SIZE})) AS page
        FROM requested LEFT JOIN counted USING (phase)
      )
      SELECT ranked.kind,ranked.id,ranked.conversation_id,ranked.conversation_title,ranked.member_key,
             ranked.member_name,ranked.host_name,
             CASE WHEN ranked.kind='attention' THEN COALESCE((SELECT TRIM(json_extract(block.value,'$.title'))
               FROM messages m JOIN json_each(m.blocks_json) block
               WHERE m.id=ranked.id AND json_extract(block.value,'$.type')='card'
                 AND TRIM(json_extract(block.value,'$.title'))!='' ORDER BY block.key LIMIT 1),'') ELSE ranked.title END AS title,
             ranked.status,ranked.handoff_from,ranked.bot_id,
             ranked.paused,ranked.waiting_for,ranked.handoff_kind,ranked.project,pages.phase,pages.total,pages.page
      FROM pages LEFT JOIN ranked ON ranked.phase=pages.phase
        AND ranked.ordinal>pages.page*${GROUP_WORK_ITEM_PAGE_SIZE}
        AND ranked.ordinal<=(pages.page+1)*${GROUP_WORK_ITEM_PAGE_SIZE}
      ORDER BY pages.phase,ranked.ordinal`,
      [...args, input.running, input.planned, input.closed, input.memberId ?? null, Number(input.needsYou === "1")],
    );
    const sections = GROUP_WORK_ITEM_PHASES.map(phase => {
      const lane = rows.filter(row => row.phase === phase);
      return { phase, page: lane[0]?.page ?? 0, total: lane[0]?.total ?? 0, items: lane.flatMap(row => row.kind === null ? [] : [{
        kind: row.kind, conversationId: row.conversation_id, conversationTitle: row.conversation_title,
        memberKey: row.member_key, memberName: row.member_name, ...(row.host_name ? { hostName: row.host_name } : {}),
        title: row.title.slice(0, 200), status: row.status,
        ...(row.kind === "ticket" ? {
          id: row.id, dispatcherBotId: row.bot_id, paused: !!row.paused, ...(row.waiting_for ? { waitingFor: row.waiting_for } : {}),
        } : row.kind === "project" ? {
          id: row.id, ...JSON.parse(row.project!, (_key, value) => value === null ? undefined : value),
        } : { sourceMessageId: row.id, ...(row.handoff_from ? { handoffFrom: row.handoff_from, handoffKind: row.handoff_kind } : {}) }),
      }]) };
    });
    return groupWorkItemsSchema.parse({
      groupId, memberId: input.memberId, needsYou: input.needsYou, attention,
      members: members.map(member => ({ id: member.id, name: member.name, ...(member.host_name ? { hostName: member.host_name } : {}) })), sections,
    });
  });
}
