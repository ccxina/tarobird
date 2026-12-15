import {
  EngineCancellationUnconfirmedError,
  EngineStopTooLateError,
  EngineTurnCancelledError,
} from "../codex/adapter.js";
import { EngineRecoveryTimeoutError } from "../runtime/engine-recovery.js";

export type CoreTurnTermination =
  | { kind: "interrupted" }
  | { kind: "idle_timeout"; minutes: number }
  | { kind: "runtime_limit"; minutes: number }
  | { kind: "error" };

/**
 * Classify why an engine turn ended in error so the run card can show the
 * right terminal marker: user/stop interruption, an idle-timeout auto-stop
 * (the adapter kills a turn that goes silent for N minutes), a configured
 * elapsed runtime-limit stop, or a real error.
 */
export function classifyCoreTurnTermination(error: unknown, signal: AbortSignal | undefined): CoreTurnTermination {
  if (error instanceof EngineCancellationUnconfirmedError || error instanceof EngineStopTooLateError || error instanceof EngineRecoveryTimeoutError) return { kind: "error" };
  if (error instanceof EngineTurnCancelledError) return { kind: "interrupted" };
  const text = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  const idleMatch = text.match(/inactive after (\d+(?:\.\d+)?)\s*minute/);
  if (idleMatch) {
    return { kind: "idle_timeout", minutes: Math.max(0, Math.round(Number.parseFloat(idleMatch[1] ?? "0")) || 0) };
  }
  const runtimeLimitMatch = !/waiting for (?:office|document)_(?:render|convert|recalculate);/i.test(text)
    ? text.match(/\b(?:turn|swarm) timed out after\s+(\d+(?:\.\d+)?)\s*minute/)
    : null;
  if (runtimeLimitMatch) {
    return { kind: "runtime_limit", minutes: Math.max(0, Math.round(Number.parseFloat(runtimeLimitMatch[1] ?? "0")) || 0) };
  }
  // "stopped by user" / "task was stopped" are our adapters' explicit user-stop
  // messages. A bare "aborted" also appears in engine-INTERNAL AbortErrors (e.g.
  // reconnect exhaustion), so it only counts as a user interruption when the
  // caller's abort signal actually fired — which `signal?.aborted` covers.
  if (signal?.aborted || /\b(stopped by user|task was stopped)\b/.test(text)) {
    return { kind: "interrupted" };
  }
  return { kind: "error" };
}
