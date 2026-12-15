import { setTimeout as sleep } from "node:timers/promises";
import type { EngineTask, EngineTaskSnapshot } from "../client-protocol/engine-tasks.js";
import { isSideEffectConfirmationCard } from "../client-protocol/teamwork-question.js";
import type { TeamworkInputStatus } from "../client-protocol/teamwork-progress.js";
import { teamworkStopInputSchema, type TeamworkWorkerStop, type TeamworkWorkOutcome, type TeamworkTaskStopReceipt } from "../client-protocol/teamwork-stop.js";
import { stopCoreRunForMessage } from "../core/card-actions.js";
import { buildCoreConversationKey, stableCoreNumericId } from "../core/message-normalizer.js";
import type { CoreServiceRuntime } from "../core/runtime.js";
import type { CoreBridgeLike } from "../core/types.js";
import { engineTaskInput } from "../runtime/task-input.js";
import { TEAMWORK_STOP_REASON } from "../runtime/turn-cancellation.js";
import type { GatewayChannel } from "./channel.js";
import { GatewayReceipts } from "./receipts.js";

function mayBeRunning(task: EngineTask): boolean {
  return task.status === "running" || task.status === "unknown";
}

/** An exact Core run or a native, attributed task can keep its Teamwork input alive. */
export async function gatewayTeamworkInputStatus(bridge: CoreBridgeLike, channel: GatewayChannel, runtime: CoreServiceRuntime, raw: unknown): Promise<TeamworkInputStatus> {
  const { conversationId, messageId } = teamworkStopInputSchema.parse(raw);
  const coreKey = buildCoreConversationKey(conversationId);
  const active = [runtime.activeRuns.get(coreKey), ...(runtime.concurrentRuns.get(coreKey) ?? [])]
    .find(run => run?.sourceMessageId === messageId);
  const controller = channel.teamworkTurn(conversationId, messageId)?.controller ?? active?.abortController;
  const cancelled = () => controller?.signal.aborted || runtime.chatQueue.isCancelled(coreKey, messageId);
  if (cancelled()) return "inactive";
  if (active && channel.isInputProcessing(conversationId, messageId)) return "running";
  if ([...runtime.pendingApprovals.values()].some(pending => pending.asyncQuestion && !pending.cancelled &&
    pending.conversationKey === coreKey && pending.replyTo === messageId && isSideEffectConfirmationCard(pending.askUserQuestionInput))) {
    return "running";
  }
  if (channel.isInputQueued(conversationId, messageId)) return "queued";
  const conversationKey = channel.teamworkEngineSession(conversationId, messageId) ?? coreKey;
  const snapshot = await bridge.listTasks?.({ conversationKey, chatId: stableCoreNumericId(conversationKey) });
  if (cancelled()) return "inactive";
  const tasks = snapshot?.supported ? snapshot.tasks.filter(task => task.mode === "background" && engineTaskInput(task) === messageId) : [];
  if (tasks.some(task => task.status === "running")) return "running";
  // A push may already be marked dispatched while a draining worker defers its admission.
  if (channel.shouldDeferNewInput?.() || tasks.some(task => task.status === "unknown")) return "unknown";
  return "inactive";
}

export function gatewayTeamworkStop(bridge: CoreBridgeLike, channel: GatewayChannel, runtime: CoreServiceRuntime, stateDir: string, engine = "") {
  const receipts = new GatewayReceipts(stateDir);
  return async (raw: unknown): Promise<TeamworkWorkerStop> => {
    const { conversationId, messageId } = teamworkStopInputSchema.parse(raw);
    const conversationKey = channel.teamworkEngineSession(conversationId, messageId) ?? buildCoreConversationKey(conversationId);
    const scope = { conversationKey, chatId: stableCoreNumericId(conversationKey) };
    const turn = channel.teamworkTurn(conversationId, messageId);
    const controller = turn?.controller;
    const read = () => bridge.listTasks?.(scope).catch(() => undefined);
    const tasks = await read();
    const owned = (task: EngineTask) => task.mode === "background" && engineTaskInput(task) === messageId;
    const unrelated = (task: EngineTask) => task.mode === "background" && mayBeRunning(task) && !owned(task);
    const unsafeForegroundStop = (snapshot: EngineTaskSnapshot | undefined) => {
      // Some native interrupts stop work beyond the foreground turn. Without
      // a usable inventory for those adapters, preserve the other work.
      if (engine !== "codex" && engine !== "claude" && engine !== "deepseek") return true;
      if (engine === "claude" && (!snapshot?.supported || snapshot.foregroundStopScope !== "subagents")) return true;
      if (engine === "deepseek") return false; // Harness cancels only the exact prompt claim and its subagents.
      if (!snapshot?.supported) return false;
      const impact = snapshot.foregroundStopScope;
      return (impact === "all" || impact === "subagents")
        && (snapshot.tasks.length === 128 || snapshot.tasks.some(task => unrelated(task) && (impact === "all" || task.kind !== "shell")));
    };
    let foreground: TeamworkWorkOutcome = "settled";
    if (controller && channel.teamworkTurn(conversationId, messageId) === turn) {
      if (!controller.signal.aborted && turn.engineEntered && unsafeForegroundStop(tasks)) {
        foreground = "unsupported";
      } else {
        controller.abort(TEAMWORK_STOP_REASON);
        stopCoreRunForMessage(runtime, buildCoreConversationKey(conversationId), messageId);
        foreground = "pending";
        // Let the worker's normal terminal delivery acknowledgement settle
        // fast interruptions. The Hub never equates abort() with engine exit.
        for (let i = 0; i < 8 && channel.teamworkTurn(conversationId, messageId) === turn; i++) {
          await sleep(25);
        }
      }
    }
    const latest = await read() ?? tasks;
    if (!latest?.supported) return { foreground, background: [], backgroundUnknown: bridge.listTasks && !latest ? "pending" : "unsupported" };
    const background: TeamworkTaskStopReceipt[] = [];
    const backgroundUnknown = latest.tasks.some(task => unrelated(task) && !engineTaskInput(task)) || latest.swarm?.active
      ? "unattributed" as const : undefined;
    for (const task of latest.tasks.filter(owned)) {
      if (!mayBeRunning(task)) {
        background.push({ taskId: task.id, outcome: task.status === "stopped" ? "cancelled" : "settled" });
        continue;
      }
      if (!task.canStop || !bridge.stopTask) {
        background.push({ taskId: task.id, outcome: "unsupported" });
        continue;
      }
      const receipt = await receipts.run(`teamwork.stop-task:${messageId}:${task.id}`, async () =>
        (await bridge.stopTask?.({ ...scope, taskId: task.id, sourceInputId: messageId,
          isCurrentSession: async () => await channel.canSteerConversation?.(conversationId) === true })) ?? { outcome: "rejected", reason: "unsupported" });
      const stopped = (await read())?.tasks.find(candidate => candidate.id === task.id && owned(candidate));
      const result = receipt.ok ? receipt.result as { outcome?: string; reason?: string } : undefined;
      background.push({ taskId: task.id, outcome: stopped?.status === "stopped" ? "cancelled"
        : stopped && !mayBeRunning(stopped) ? "settled"
        : result?.reason === "unsupported" ? "unsupported" : "pending" });
    }
    return { foreground, background, backgroundUnknown };
  };
}
