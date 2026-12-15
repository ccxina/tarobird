import { z } from "zod";
import { hashSecret } from "./auth.js";
import type { HubDatabase } from "./database.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";
import { emptyTeamworkCancellation, teamworkWorkerStopSchema, teamworkTaskStopReceiptSchema, type TeamworkCancellation, type TeamworkWorkBinding, type TeamworkTaskStopReceipt } from "../client-protocol/teamwork-stop.js";
import { parseStoredDeliveryTurnOutcome } from "../client-protocol/bot-messages.js";

/** Called inside the transaction that retires or stops a prepared plan. */
export async function sealTeamworkPlan(db: HubDatabase, work: TeamworkWorkBinding) {
  await db.run("UPDATE teamwork_plans SET sealed=1,plan_json='{}',checkpoint=NULL,touched=? WHERE run_id=? AND coordinator=?",
    [Date.now(), work.scopeId, work.sourceKey]);
  await db.run(`DELETE FROM teamwork_steps WHERE run_id=? AND EXISTS (
    SELECT 1 FROM teamwork_plans WHERE run_id=? AND coordinator=? AND sealed=1)`,
    [work.scopeId, work.scopeId, work.sourceKey]);
}

export function teamworkInputBinding(db: HubDatabase, botId: string, messageId: string) {
  return db.get<TeamworkWorkBinding>(
    "SELECT source_key AS sourceKey,scope_id AS scopeId FROM teamwork_inputs WHERE bot_id=? AND message_id=?", [botId, messageId]);
}

export async function requireTeamworkWorkOpen(db: HubDatabase, work: TeamworkWorkBinding): Promise<void> {
  if (await db.get("SELECT 1 FROM teamwork_stops WHERE source_key=? AND scope_id=?", [work.sourceKey, work.scopeId])) {
    throw new HubError("teamwork_stopped", 409);
  }
}

/** Caller holds the admission transaction. A peer send is recorded before it can leave this Hub. */
export async function registerTeamworkParticipant(db: HubDatabase, work: TeamworkWorkBinding, targetKey: string, targetScope: string) {
  await requireTeamworkWorkOpen(db, work);
  await db.run("INSERT OR IGNORE INTO teamwork_participants VALUES(?,?,?,?)", [work.sourceKey, work.scopeId, targetKey, targetScope]);
}

export function forwardedTeamworkScope(work: TeamworkWorkBinding): string {
  // Each forwarding boundary gets a new scope. Even if Bot messages return to
  // an earlier Host, Stop follows a finite tree and never waits on itself.
  return `tws_${hashSecret(JSON.stringify([work.sourceKey, work.scopeId]))}`;
}

interface Input {
  message_id: string;
  bot_id: string;
  conversation_id: string;
  status: string;
  dispatched: number;
  background_stop_json: string | null;
}

export class HubTeamworkStop {
  private readonly inFlight = new Map<string, Promise<TeamworkCancellation>>();

  constructor(private readonly store: HubStore, private readonly hooks: {
    stopWorker: (input: { botId: string; conversationId: string; messageId: string }) => Promise<unknown>;
    stopPeer: (key: string, scopeId: string) => Promise<TeamworkCancellation>;
    dispatch: (botId: string) => void;
  }) {}

  stop(work: TeamworkWorkBinding, validate?: TransactionGuard): Promise<TeamworkCancellation> {
    // Validate every request before coalescing it. A duplicate across sockets
    // cannot borrow authority from the already running stop.
    return this.store.db.transaction(async () => {
      await validate?.();
      await this.store.db.run("INSERT OR IGNORE INTO teamwork_stops(source_key,scope_id) VALUES(?,?)", [work.sourceKey, work.scopeId]);
      if (work.scopeId.startsWith("twp_")) await sealTeamworkPlan(this.store.db, work);
    }).then(() => {
      const key = JSON.stringify([work.sourceKey, work.scopeId]);
      const existing = this.inFlight.get(key);
      if (existing) return existing;
      const pending = this.cancel(work).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
      return pending;
    });
  }

  async retryPending(): Promise<void> {
    const due = await this.store.db.serial(() => this.store.db.all<TeamworkWorkBinding>(
      "SELECT source_key AS sourceKey,scope_id AS scopeId FROM teamwork_stops WHERE retry_at>=0 AND retry_at<=? ORDER BY retry_at LIMIT 8", [Date.now()]));
    await Promise.allSettled(due.map(work => this.stop(work)));
  }

  async admitWorker(botId: string, messageId: string, conversationId: string, validate: TransactionGuard) {
    return this.store.db.transaction(async () => {
      await validate();
      const input = await this.store.db.get<{ admitted: number; stopped: number; status: string }>(`
        SELECT i.admitted,d.status,EXISTS(SELECT 1 FROM teamwork_stops s WHERE s.source_key=i.source_key AND s.scope_id=i.scope_id) AS stopped
        FROM teamwork_inputs i JOIN deliveries d USING(message_id,bot_id) JOIN messages m ON m.id=i.message_id
        WHERE i.bot_id=? AND i.message_id=? AND m.conversation_id=? AND d.dispatched=1`,
      [botId, messageId, conversationId]);
      if (!input) throw new HubError("teamwork_input_unavailable", 404);
      if (input.stopped || input.status !== "pending") return input.admitted ? "unconfirmed" : "cancelled";
      await this.store.db.run("UPDATE teamwork_inputs SET admitted=1 WHERE message_id=? AND bot_id=?", [messageId, botId]);
      return "open";
    });
  }

  private async cancel(work: TeamworkWorkBinding): Promise<TeamworkCancellation> {
    const { inputs, peers, events } = await this.store.db.transaction(async () => {
      const params = [work.sourceKey, work.scopeId];
      const inputs = await this.store.db.all<Input>(`
        SELECT i.message_id,i.bot_id,m.conversation_id,d.status,d.dispatched,i.background_stop_json
        FROM teamwork_inputs i JOIN deliveries d USING(message_id,bot_id) JOIN messages m ON m.id=i.message_id
        WHERE i.source_key=? AND i.scope_id=?`, params);
      const events = [];
      for (const input of inputs) {
        if (input.status !== "pending" || input.dispatched) continue;
        await this.store.db.run("UPDATE deliveries SET status='cancelled' WHERE message_id=? AND bot_id=?", [input.message_id, input.bot_id]);
        input.status = "cancelled";
        events.push(await this.store.queueEventInTransaction(input.conversation_id, input.bot_id));
      }
      const peers = await this.store.db.all<{ target_key: string; target_scope: string }>(
        "SELECT target_key,target_scope FROM teamwork_participants WHERE source_key=? AND scope_id=?", params);
      return { inputs, peers, events };
    });
    this.store.emitQueueEvents(events);
    for (const botId of new Set(inputs.filter(i => !i.dispatched && i.status === "cancelled").map(i => i.bot_id))) this.hooks.dispatch(botId);

    const report = emptyTeamworkCancellation();
    await Promise.all([
      ...inputs.map(async input => {
        if (!input.dispatched) {
          report[input.status === "cancelled" ? "cancelled" : "settled"]++;
          return;
        }
        const receipt = teamworkWorkerStopSchema.safeParse(await this.hooks.stopWorker({
          botId: input.bot_id, conversationId: input.conversation_id, messageId: input.message_id,
        }).catch(() => undefined));
        const delivery = await this.store.db.serial(() => this.store.db.get<{ status: string; outcome_json: string | null }>(
          "SELECT status,outcome_json FROM deliveries WHERE message_id=? AND bot_id=?", [input.message_id, input.bot_id]));
        const terminal = delivery && parseStoredDeliveryTurnOutcome(delivery.outcome_json);
        const foreground = terminal?.cancellationUnconfirmed ? "pending" : terminal?.outcome === "cancelled" ? "cancelled"
          : delivery?.status === "pending" ? receipt.data?.foreground === "settled" ? "pending" : receipt.data?.foreground ?? "pending"
          : delivery?.status === "failed" && !terminal ? "pending" : "settled";
        report[foreground]++;
        const previous = z.array(teamworkTaskStopReceiptSchema).parse(JSON.parse(input.background_stop_json ?? "[]"));
        const tasks = new Map(previous.map(task => [task.taskId, task]));
        for (const task of receipt.data?.background ?? []) {
          const known = tasks.get(task.taskId);
          if (known?.outcome !== "cancelled" && known?.outcome !== "settled") tasks.set(task.taskId, task);
        }
        const confirmed: TeamworkTaskStopReceipt[] = [...tasks.values()];
        if (receipt.data?.background.length) await this.store.db.serial(() => this.store.db.run(
          "UPDATE teamwork_inputs SET background_stop_json=? WHERE message_id=? AND bot_id=?",
          [JSON.stringify(confirmed), input.message_id, input.bot_id]));
        for (const task of confirmed) report[task.outcome]++;
        if (receipt.data?.backgroundUnknown) report[receipt.data.backgroundUnknown]++;
        else if (!receipt.success && !confirmed.length) report.pending++;
      }),
      ...peers.map(async peer => {
        const remote = await this.hooks.stopPeer(peer.target_key, peer.target_scope).catch(() => undefined);
        if (!remote) report.pending++;
        else for (const status of Object.keys(report) as Array<keyof TeamworkCancellation>) report[status] += remote[status];
      }),
    ]);
    await this.store.db.transaction(() => this.store.db.run(`
      UPDATE teamwork_stops SET attempts=attempts+1,
        retry_at=CASE WHEN ?=0 THEN -1 ELSE ?+MIN(300000,5000*(1 << MIN(attempts,6))) END
      WHERE source_key=? AND scope_id=?`,
    [report.pending, Date.now(), work.sourceKey, work.scopeId]));
    return report;
  }
}
