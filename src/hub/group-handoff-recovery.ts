import { parseStoredDeliveryTurnOutcome } from "../client-protocol/bot-messages.js";
import type { Block } from "../client-protocol/index.js";
import type { HubDatabase } from "./database.js";
import type { HubGroupHandoffs } from "./group-handoffs.js";
import { roomTranscriptText } from "./group-room-context.js";

/** Enqueue in the same transaction that records a real delivery receipt or
 * remote answer. Only ordinary shared-room inputs are eligible. */
export async function retainGroupSettlement(db: HubDatabase, messageId: string, speakerKey: string): Promise<void> {
  await db.run(`INSERT OR IGNORE INTO group_handoff_pending(input_id,speaker_key)
    SELECT message_id,? FROM group_room_posts WHERE message_id=?`, [speakerKey, messageId]);
}

/** Bridges a crash after settlement but before hand-off reservation. Normal
 * delivery removes the row with the reservation transaction's turn marker. */
export async function recoverGroupSettlements(db: HubDatabase, handoffs: HubGroupHandoffs): Promise<void> {
  const pending = await db.serial(() => db.all<{
    input_id: string; speaker_key: string; conversation_id: string; bot_id: string | null;
    status: string | null; outcome_json: string | null; answer: string | null;
  }>(`SELECT p.input_id,p.speaker_key,m.conversation_id,d.bot_id,d.status,d.outcome_json,a.blocks_json AS answer
     FROM group_handoff_pending p JOIN messages m ON m.id=p.input_id
     LEFT JOIN deliveries d ON d.message_id=p.input_id AND p.speaker_key='local:'||d.bot_id
     LEFT JOIN group_remote_questions q ON q.conversation_id=m.conversation_id AND q.source_message_id=m.id
       AND q.member_key=p.speaker_key AND q.stopped_unanswered=0
     LEFT JOIN messages a ON a.id=q.answer_message_id AND a.status='complete'
     ORDER BY p.rowid LIMIT 64`));
  for (const row of pending) {
    if (row.bot_id && row.status === "accepted") {
      await handoffs.localTurnSettled(row.bot_id, row.input_id, parseStoredDeliveryTurnOutcome(row.outcome_json));
    } else if (row.bot_id && row.status === "failed") {
      await handoffs.localTurnFailed(row.bot_id, row.input_id, "failed");
    } else if (row.answer) {
      await handoffs.remoteAnswered({ conversationId: row.conversation_id, memberKey: row.speaker_key,
        sourceMessageId: row.input_id, text: roomTranscriptText(JSON.parse(row.answer) as Block[]) });
    }
    // An archived room or removed member may no longer create a turn marker.
    await db.serial(() => db.run("DELETE FROM group_handoff_pending WHERE input_id=? AND speaker_key=?", [row.input_id, row.speaker_key]));
  }
}
