import type { TeamworkNode, TeamworkPendingApproval, TeamworkRun } from "../../../src/client-protocol/teamwork.js";
import { isActiveTeamworkRun, pendingTeamworkApproval } from "./run-attention.js";

const statusOrder = ["pending", "failed", "disconnected", "running", "completed", "idle"] as const;
export type TeamworkSidebarStatusKind = typeof statusOrder[number];
export type TeamworkSidebarStatus =
  | { kind: "pending"; node: TeamworkNode; approval: TeamworkPendingApproval; pendingCount: number }
  | { kind: Exclude<TeamworkSidebarStatusKind, "pending">; node?: TeamworkNode };

/** Presentation only. Acknowledging an occurrence must never alter the run or its lock. */
export function teamworkSidebarStatus(
  nodes: readonly TeamworkNode[],
  run: TeamworkRun | undefined,
  unread: (id: string, at?: number) => boolean = () => true,
): TeamworkSidebarStatus {
  if (!run || run.status === "idle" || run.status === "stopped") return { kind: "idle" };
  const occurrence = (...parts: unknown[]) => JSON.stringify([run.id, run.cancellationAttempt, ...parts]);
  if (run.status === "completed") {
    return unread(occurrence("completed"), run.finishedAt) ? { kind: "completed" } : { kind: "idle" };
  }
  const failed = nodes.filter(node => run.nodeStates[node.id]?.status === "failed");
  const disconnected = nodes.find(node => run.nodeStates[node.id]?.status === "disconnected");
  if (!isActiveTeamworkRun(run)) {
    const node = failed[0] ?? disconnected;
    return unread(occurrence("failed", run.finishedAt), run.finishedAt ?? (node && run.nodeStates[node.id]?.finishedAt))
      ? { kind: "failed", node } : { kind: "idle" };
  }

  // Check every pending branch independently, even while another takes precedence.
  const waiting = nodes.flatMap(node => {
    const state = run.nodeStates[node.id];
    const approval = state?.status === "disconnected" ? undefined : pendingTeamworkApproval(state);
    return approval ? [{ node, approval }] : [];
  });
  const pending = waiting.filter(({ node, approval }) => unread(occurrence("pending", node.id, approval.messageId)));
  const failures = failed.filter(node => {
    const state = run.nodeStates[node.id]!;
    return unread(occurrence("branch", node.id, state.startedAt, state.finishedAt), state.finishedAt);
  });
  if (pending[0]) return { kind: "pending", ...pending[0], pendingCount: pending.length };
  if (failures[0]) return { kind: "failed", node: failures[0] };
  if (disconnected || Object.values(run.edgeStates).some(edge => edge.status === "disconnected")) {
    return { kind: "disconnected", node: disconnected };
  }
  const running = nodes.find(node => run.nodeStates[node.id]?.status === "running");
  if (!running && (waiting.length || failed.length)) return { kind: "idle" };
  return { kind: "running", node: running };
}

export function summarizeTeamworkSidebar(statuses: readonly TeamworkSidebarStatus[]) {
  const counts: Record<TeamworkSidebarStatusKind, number> = {
    pending: 0,
    failed: 0,
    disconnected: 0,
    running: 0,
    completed: 0,
    idle: 0,
  };
  for (const state of statuses) {
    counts[state.kind] += state.kind === "pending" ? state.pendingCount : 1;
  }
  return { kind: statusOrder.find(kind => counts[kind] > 0) ?? "idle", counts };
}
