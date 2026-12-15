import type {
  TeamworkNodeRunState,
  TeamworkPendingApproval,
  TeamworkRun,
} from "../../../src/client-protocol/teamwork.js";

export function isActiveTeamworkRun(run: TeamworkRun | undefined): run is TeamworkRun & { status: "running" | "watching" } {
  return run?.status === "running" || run?.status === "watching";
}

export function pendingTeamworkApproval(state: TeamworkNodeRunState | undefined): TeamworkPendingApproval | undefined {
  if (!state || state.status === "completed" || state.status === "failed") return;
  if (state.pendingApproval?.messageId) return state.pendingApproval;
}

/** Compare sequence numbers only within the same run. Prefer the persisted
 * snapshot across distinct runs with the same start time or equivalent revisions. */
export function latestTeamworkRun(saved: TeamworkRun | undefined, live: TeamworkRun | undefined): TeamworkRun | undefined {
  if (!saved || !live) return saved ?? live;
  if (saved.id !== live.id) return live.startedAt > saved.startedAt ? live : saved;
  // A stopped attempt cannot keep running even if the local runner publishes
  // another heartbeat before it sees the stop. A retry carries a different attempt.
  if (saved.cancellationAttempt === live.cancellationAttempt) {
    if (saved.status === "stopped" && isActiveTeamworkRun(live)) return saved;
    if (live.status === "stopped" && isActiveTeamworkRun(saved)) return live;
  }
  const sequenceDifference = (live.snapshotSequence ?? 0) - (saved.snapshotSequence ?? 0);
  if (sequenceDifference) return sequenceDifference > 0 ? live : saved;
  // Older Hosts could emit a terminal state without incrementing a sequence.
  if (isActiveTeamworkRun(saved) && live.finishedAt !== undefined && !isActiveTeamworkRun(live)) return live;
  if (isActiveTeamworkRun(live) && saved.finishedAt !== undefined && !isActiveTeamworkRun(saved)) return saved;
  return (live.finishedAt ?? 0) > (saved.finishedAt ?? 0) ? live : saved;
}
