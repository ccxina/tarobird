import { GROUP_WORK_ITEM_PAGE_SIZE, GROUP_WORK_ITEM_PHASES, groupWorkItemsQuerySchema, groupWorkItemsSchema, type GroupWorkItem, type GroupWorkItemPhase, type GroupWorkItems } from "../client-protocol/group-work-items.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";

const scopedTickets = `
  SELECT t.id,t.conversation_id,t.dispatcher_bot_id,t.title,t.status,t.paused,t.updated_at,t.attempts_json,
         c.title AS conversation_title, b.name AS dispatcher_name,
         CASE t.status
           WHEN 'queued' THEN 'planned'
           WHEN 'done' THEN 'closed'
           WHEN 'cancelled' THEN 'closed'
           ELSE 'running'
         END AS phase
  FROM dispatch_tickets t
  JOIN conversations c ON c.id=t.conversation_id
  JOIN bots b ON b.id=t.dispatcher_bot_id AND b.role='dispatcher' AND b.deleted_at IS NULL
  WHERE c.type='group' AND c.hidden=0 AND (c.id=? OR c.parent_id=?)
    AND EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id=c.id AND cm.member_type='user' AND cm.member_id=?)
    AND NOT EXISTS (SELECT 1 FROM dispatch_ticket_removals r WHERE r.ticket_id=t.id)
    AND t.status IN ('queued','working','needs_answer','needs_review','blocked','done','cancelled')
`;

type ItemRow = {
  id: string;
  conversation_id: string;
  conversation_title: string;
  dispatcher_bot_id: string;
  dispatcher_name: string;
  title: string;
  status: GroupWorkItem["status"];
  paused: number;
  waiting_for: GroupWorkItem["waitingFor"] | null;
};

export async function readGroupWorkItems(store: HubStore, userId: string, groupId: string, query: unknown, validate?: TransactionGuard): Promise<GroupWorkItems> {
  const input = groupWorkItemsQuerySchema.parse(query);
  return store.db.serial(async () => {
    await validate?.();
    await store.requireOwner(userId);
    await store.requireMember(userId, groupId);
    const group = await store.conversationInTransaction(groupId);
    if (group.type !== "group" || group.parentId || group.hidden) throw new HubError("group_required", 400);
    const args = [groupId, groupId, userId];
    const members = await store.db.all<{ id: string; name: string }>(
      `SELECT DISTINCT dispatcher_bot_id AS id,dispatcher_name AS name FROM (${scopedTickets}) ORDER BY name,id`, args);
    const filter = input.memberId ? "WHERE dispatcher_bot_id=?" : "";
    const filteredArgs = input.memberId ? [...args, input.memberId] : args;
    const totals = await store.db.all<{ phase: GroupWorkItemPhase; total: number }>(
      `SELECT phase,COUNT(*) AS total FROM (${scopedTickets}) ${filter} GROUP BY phase`, filteredArgs);
    const sections = [];
    for (const phase of GROUP_WORK_ITEM_PHASES) {
      const total = totals.find(section => section.phase === phase)?.total ?? 0;
      const page = Math.min(input[phase], Math.max(0, Math.ceil(total / GROUP_WORK_ITEM_PAGE_SIZE) - 1));
      const rows = total ? await store.db.all<ItemRow>(
        `SELECT id,conversation_id,conversation_title,dispatcher_bot_id,dispatcher_name,title,status,paused,
                CASE WHEN status='working'
                  AND json_extract(attempts_json,'$[#-1].endedAt') IS NULL
                  AND json_extract(attempts_json,'$[#-1].stopRequested') IS NULL
                  THEN json_extract(attempts_json,'$[#-1].waitingFor.kind') END AS waiting_for
         FROM (${scopedTickets}) WHERE phase=? ${input.memberId ? "AND dispatcher_bot_id=?" : ""}
         ORDER BY updated_at DESC,id DESC LIMIT ? OFFSET ?`,
        [...args, phase, ...(input.memberId ? [input.memberId] : []), GROUP_WORK_ITEM_PAGE_SIZE, page * GROUP_WORK_ITEM_PAGE_SIZE],
      ) : [];
      sections.push({ phase, page, total, items: rows.map(row => ({
        id: row.id,
        conversationId: row.conversation_id,
        conversationTitle: row.conversation_title,
        dispatcherBotId: row.dispatcher_bot_id,
        dispatcherName: row.dispatcher_name,
        title: row.title,
        status: row.status,
        paused: !!row.paused,
        ...(row.waiting_for ? { waitingFor: row.waiting_for } : {}),
      })) });
    }
    return groupWorkItemsSchema.parse({ groupId, memberId: input.memberId, members, sections });
  });
}
