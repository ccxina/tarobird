import type { Message } from "../client-protocol/index.js";
import { isTeamworkConfirmationCard, resolveTeamworkConfirmation } from "../client-protocol/teamwork-confirmation.js";
import type { HubStore } from "./store.js";

export async function readTeamworkConfirmation(store: HubStore, conversationId: string, botId: string, inputId: string, observed?: Set<string>) {
  type Row = { id: string; version: number; status: Message["status"]; blocks_json: string };
  const parse = ({ blocks_json, ...row }: Row) => ({ ...row, blocks: JSON.parse(blocks_json) as Message["blocks"] });
  const replies = (await store.db.all<Row>(
    "SELECT id,version,blocks_json,status FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status!='deleted' ORDER BY created_at,id",
    [conversationId, botId, inputId],
  )).map(parse);
  const gates = replies.filter(reply => reply.blocks.some(block => block.type === "card" && isTeamworkConfirmationCard(block)));
  if (!gates.length) return { replies, confirmation: resolveTeamworkConfirmation(replies, () => [], observed) };

  const rows = await store.db.all<Row & { reply_to: string }>(`
    WITH RECURSIVE bound(id,reply_to,version,status,blocks_json,created_at) AS (
      SELECT m.id,m.reply_to,m.version,m.status,m.blocks_json,m.created_at FROM messages m
      WHERE m.conversation_id=? AND m.author_type='bot' AND m.author_id=? AND m.status!='deleted'
        AND m.reply_to IN (SELECT value FROM json_each(?))
      UNION
      SELECT m.id,m.reply_to,m.version,m.status,m.blocks_json,m.created_at
      FROM bound b JOIN messages m ON m.reply_to=b.id
      WHERE m.conversation_id=? AND m.author_type='bot' AND m.author_id=? AND m.status!='deleted'
        AND EXISTS (SELECT 1 FROM json_each(b.blocks_json) c WHERE json_extract(c.value,'$.extra.teamworkConfirmation')=1)
    )
    SELECT id,reply_to,version,status,blocks_json FROM bound ORDER BY created_at,id
  `, [conversationId, botId, JSON.stringify(gates.map(gate => gate.id)), conversationId, botId]);
  const byInput = new Map<string, typeof replies>();
  for (const { reply_to, ...row } of rows) {
    const messages = byInput.get(reply_to) ?? [];
    messages.push(parse(row));
    byInput.set(reply_to, messages);
  }
  return { replies, confirmation: resolveTeamworkConfirmation(replies, id => byInput.get(id) ?? [], observed) };
}
