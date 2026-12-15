import type { TeamworkDetail, TeamworkRun, TeamworkTextReplyInput, TeamworkWorkflow } from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { HubHttpError } from "../http-error.js";
import { orderTeamworkRuns } from "./past-goals.js";
import {
  isParticipantRun, ownsParticipantRoute, participantRoute, planParticipantLaunch, prepareParticipantRun, readParticipantDetail,
  replyParticipantRun, resumeParticipantRun, startParticipantRun, stopParticipantRun, type ParticipantRoute,
} from "./participant.js";
import {
  mergeTeamworkBindings, mirrorTeamworkRun, readAuthoritativeTeamworkDetail,
  onlineTeamworkConnection, readCachedTeamworkDetail, readTeamworkDetail, stopRemoteTeamworkRun, teamworkOriginKey, teamworkStorageTarget,
  updateTeamworkWorkflow, workflowConfig, type TeamworkStorageTarget,
} from "./storage.js";

function scopeKey(target: TeamworkStorageTarget, workflowId: string) {
  return JSON.stringify([target.key, workflowId]);
}

function active(run: TeamworkRun) {
  return run.status === "running" || run.status === "watching";
}

function sameRun(left: TeamworkRun, right: TeamworkRun) {
  return left.id === right.id && left.workflowId === right.workflowId && left.startedAt === right.startedAt;
}

function sameAttempt(left: TeamworkRun, right: TeamworkRun) {
  return sameRun(left, right) && left.cancellationAttempt === right.cancellationAttempt;
}

function visibleRun(origin: TeamworkRun | undefined, coordinator: TeamworkRun): TeamworkRun {
  if (!origin) return coordinator;
  if (!sameAttempt(origin, coordinator)) return origin;
  if (origin.status === "stopped" && coordinator.status !== "stopped") return origin;
  if ((origin.status === "completed" || origin.status === "failed") && active(coordinator)) return origin;
  if (coordinator.status === "stopped" && origin.status === "stopped" && coordinator.cancellation) return coordinator;
  return (origin.snapshotSequence ?? 0) > (coordinator.snapshotSequence ?? 0) ? origin : coordinator;
}

function sameSnapshot(left: TeamworkRun, right: TeamworkRun): boolean {
  return sameAttempt(left, right) && left.snapshotSequence === right.snapshotSequence && left.status === right.status
    && JSON.stringify(left.cancellation) === JSON.stringify(right.cancellation);
}

type ObservedRun = { route: ParticipantRoute; run: TeamworkRun };
type TrackedWorkflow = { target: TeamworkStorageTarget; workflow: TeamworkWorkflow; route: ParticipantRoute };
type PendingStart = TrackedWorkflow & { id: string; goal: string };

/** Reads the executing Host under the originating workflow's owner scope. */
export class TeamworkParticipants {
  private readonly runs = new Map<string, Map<string, ObservedRun>>();
  private readonly pending = new Map<string, PendingStart>();
  private readonly starting = new Set<string>();
  private readonly tracked = new Map<string, TrackedWorkflow>();
  private readonly reads = new Map<string, Promise<TeamworkDetail | undefined>>();

  constructor(
    private readonly getHosts: () => readonly AdhdHost[],
    private readonly publish: (target: TeamworkStorageTarget, run: TeamworkRun) => void,
  ) {}

  private record(target: TeamworkStorageTarget, route: ParticipantRoute, run: TeamworkRun): TeamworkRun {
    const key = scopeKey(target, route.workflowId);
    const runs = this.runs.get(key) ?? new Map<string, ObservedRun>();
    const previous = runs.get(run.id)?.run;
    const next = previous && sameSnapshot(previous, run) ? previous : visibleRun(previous, run);
    runs.set(next.id, { route, run: next });
    if (runs.size > 20) {
      const oldest = [...runs.values()].sort((a, b) => a.run.startedAt - b.run.startedAt)[0];
      if (oldest) runs.delete(oldest.run.id);
    }
    this.runs.set(key, runs);
    const latest = [...runs.values()].sort((a, b) => b.run.startedAt - a.run.startedAt)[0];
    if (next !== previous && latest?.run === next) this.publish(target, next);
    if (this.pending.get(key)?.id === next.id) this.pending.delete(key);
    return next;
  }

  async start(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, goal: string): Promise<TeamworkRun | undefined> {
    const key = scopeKey(target, workflow.id);
    if (this.starting.has(key)) throw new HubHttpError(409, "teamwork_active_run");
    const pending = this.pending.get(key);
    const plan = planParticipantLaunch(workflow, target, this.getHosts());
    if (pending && (!plan || pending.workflow.revision !== workflow.revision || pending.goal !== goal
      || pending.route.coordinatorScope !== plan.route.coordinatorScope)) {
      throw new Error("teamwork_participant_start_unconfirmed");
    }
    if (!plan) return;
    this.starting.add(key);
    try {
      const route = plan.route;
      const id = pending?.id ?? `twp_${crypto.randomUUID().replaceAll("-", "")}`;
      if (!pending) {
        const detail = await readAuthoritativeTeamworkDetail(workflow.id, target).catch(error => {
          if (error instanceof HubHttpError && [401, 403, 404].includes(error.status)) throw error;
          return undefined;
        }) ?? readCachedTeamworkDetail(workflow.id, target);
        if (!detail) throw new HubHttpError(0, "teamwork_host_offline");
        if (detail.workflow.revision !== workflow.revision) throw new HubHttpError(409, "teamwork_conflict");
        if (detail?.runs.some(active) || (detail?.workflow.latestRun && active(detail.workflow.latestRun))) {
          throw new HubHttpError(409, "teamwork_active_run");
        }
      }
      const body = { originKey: route.originKey, workflowId: workflow.id, revision: workflow.revision, config: workflowConfig(workflow), goal, runId: id };
      await prepareParticipantRun(plan, target, this.getHosts, body);
      const tracked = { target, workflow, route };
      this.pending.set(key, { ...tracked, id, goal });
      this.tracked.set(key, tracked);
      try {
        const run = await startParticipantRun(route, target, this.getHosts, body);
        return this.record(target, route, run);
      } catch (error) {
        if (error instanceof HubHttpError && error.status >= 400 && error.status < 500) {
          this.pending.delete(key);
          throw error;
        }
        throw new Error("teamwork_participant_start_unconfirmed", { cause: error });
      }
    } finally {
      this.starting.delete(key);
    }
  }

  /** A mobile viewer can read the live coordinator without starting a sync job,
   * updating bindings, mirroring runs or sending cancellation requests. */
  async observe(target: TeamworkStorageTarget, workflow: TeamworkWorkflow): Promise<TeamworkDetail | undefined> {
    const origin = await readAuthoritativeTeamworkDetail(workflow.id, target);
    if (!origin) return;
    const route = participantRoute(origin.workflow, target, this.getHosts());
    if (!route || route.originKey === route.coordinatorKey) return origin;
    const detail = await readParticipantDetail(route, target, this.getHosts).catch(() => undefined);
    if (teamworkOriginKey(target) !== route.originKey) return;
    if (!detail || !ownsParticipantRoute(route, this.getHosts())) return origin;
    const byId = new Map(origin.runs.map(run => [run.id, run]));
    const latest = origin.workflow.latestRun;
    if (latest && !byId.has(latest.id)) byId.set(latest.id, latest);
    for (const run of detail.runs) byId.set(run.id, visibleRun(byId.get(run.id), run));
    const runs = orderTeamworkRuns([...byId.values()], undefined, workflow.id).slice(0, 20);
    return { workflow: { ...origin.workflow, latestRun: runs[0] }, runs };
  }

  read(target: TeamworkStorageTarget, workflow: TeamworkWorkflow): Promise<TeamworkDetail | undefined> {
    const key = scopeKey(target, workflow.id);
    const route = this.tracked.get(key)?.route ?? participantRoute(workflow, target, this.getHosts());
    if (!route) return readTeamworkDetail(workflow.id, target);
    const pending = this.reads.get(key);
    if (pending) return pending;
    const reading = this.refresh(target, workflow, route).finally(() => {
      if (this.reads.get(key) === reading) this.reads.delete(key);
    });
    this.reads.set(key, reading);
    return reading;
  }

  private async refresh(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, route: ParticipantRoute): Promise<TeamworkDetail | undefined> {
    const key = scopeKey(target, workflow.id);
    if (route.originKey === route.coordinatorKey) {
      const origin = await readTeamworkDetail(workflow.id, target);
      if (teamworkOriginKey(target) !== route.originKey) return;
      const known = origin?.runs.filter(isParticipantRun) ?? [];
      for (const run of known) this.record(target, route, run);
      if (!this.pending.has(key)) this.tracked.delete(key);
      return origin;
    }
    const cached = readCachedTeamworkDetail(workflow.id, target);
    if (!cached && !onlineTeamworkConnection(target)) return;
    const [originResult, detail] = await Promise.all([
      readAuthoritativeTeamworkDetail(workflow.id, target).then(origin => ({ origin }), (error: unknown) => ({ origin: undefined, error })),
      readParticipantDetail(route, target, this.getHosts).catch(() => undefined),
    ]);
    const { origin: authoritative } = originResult;
    const error = "error" in originResult ? originResult.error : undefined;
    if (teamworkOriginKey(target) !== route.originKey || (error instanceof HubHttpError && [401, 403, 404].includes(error.status))) {
      this.tracked.delete(key);
      return;
    }
    const origin = authoritative ?? cached;
    if (!origin) return;
    if (!ownsParticipantRoute(route, this.getHosts())) return origin;
    const observed = this.runs.get(key);
    const originById = new Map(origin.runs.map(run => [run.id, run]));
    const latestOrigin = origin.workflow.latestRun;
    if (latestOrigin && !originById.has(latestOrigin.id)) originById.set(latestOrigin.id, latestOrigin);
    const remote = new Map((detail?.runs ?? []).map(run => [run.id, run]));
    for (const [id, value] of observed ?? []) {
      if (value.route.coordinatorScope === route.coordinatorScope) remote.set(id, visibleRun(value.run, remote.get(id) ?? value.run));
    }
    let needsSync = false;
    for (const [id, snapshot] of remote) {
      const before = originById.get(id);
      if (before && !sameAttempt(before, snapshot)) continue;
      let run = snapshot;
      try {
        const unchanged = before && (before.status === "stopped" || (before.status === run.status
          && (before.snapshotSequence ?? 0) >= (run.snapshotSequence ?? 0)));
        const receipt = authoritative && (unchanged ? before : await mirrorTeamworkRun(run, target));
        if (receipt && !sameAttempt(receipt, run)) {
          originById.set(id, receipt);
          continue;
        }
        if (receipt?.status === "stopped" && active(run)) {
          originById.set(id, receipt);
          try {
            run = await stopParticipantRun(route, target, this.getHosts, run);
          } catch {
            needsSync = true;
            continue;
          }
        }
        if (!receipt) needsSync = true;
      } catch (error) {
        if (!(error instanceof HubHttpError && (error.status === 404 || error.status === 403))) needsSync = true;
      }
      if (teamworkOriginKey(target) !== route.originKey || !ownsParticipantRoute(route, this.getHosts())) return origin;
      originById.set(id, visibleRun(before, this.record(target, route, run)));
      if (active(run)) needsSync = true;
    }
    if ((detail || this.tracked.has(key)) && (needsSync || this.pending.has(key))) {
      this.tracked.set(key, { target, workflow, route });
    } else {
      this.tracked.delete(key);
    }
    const runs = orderTeamworkRuns([...originById.values()], undefined, workflow.id).slice(0, 20);
    const bound = authoritative && detail && remote.has(runs[0]?.id ?? "")
      ? await this.mirrorBindings(target, authoritative.workflow, detail.workflow) : undefined;
    // Hidden copies have their own revisions. Keep editor state tied to the original.
    return { workflow: { ...(bound ?? origin.workflow), latestRun: runs[0] }, runs };
  }

  private async mirrorBindings(target: TeamworkStorageTarget, original: TeamworkWorkflow, copy: TeamworkWorkflow) {
    const config = mergeTeamworkBindings(original, workflowConfig(original), copy);
    if (!config) return;
    // Filling a missing binding is safe. Preserve every explicitly saved conversation.
    const nodes = config.nodes.map((node, index) => original.nodes[index]?.conversationId ? original.nodes[index]! : node);
    if (!nodes.some((node, index) => node.conversationId && !original.nodes[index]?.conversationId)) return;
    return updateTeamworkWorkflow(original.id, original.revision, { ...config, nodes }, target).catch(() => undefined);
  }

  watch(): () => void {
    const refresh = () => {
      const hosts = this.getHosts();
      for (const [key, tracked] of this.tracked) {
        const target = hosts.filter(host => !host.blocked && host.host.state === "ready" && host.connection)
          .map(host => teamworkStorageTarget(host.connection, false)).find(target => target.key === tracked.target.key);
        if (target) void this.read(target, tracked.workflow).catch(() => undefined);
        else this.tracked.delete(key);
      }
    };
    const timer = setInterval(refresh, 2_500);
    return () => clearInterval(timer);
  }

  private routeFor(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun): ParticipantRoute {
    const observed = this.runs.get(scopeKey(target, workflow.id))?.get(run.id);
    const route = observed && sameAttempt(observed.run, run) ? observed.route : participantRoute(workflow, target, this.getHosts());
    if (!route || teamworkOriginKey(target) !== route.originKey) throw new HubHttpError(0, "teamwork_participant_offline");
    return route;
  }

  async stop(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun): Promise<TeamworkRun> {
    const route = this.routeFor(target, workflow, run);
    const stopped = route.originKey === route.coordinatorKey
      ? await stopRemoteTeamworkRun(workflow.id, run.id, target, run.cancellationAttempt)
      : await stopParticipantRun(route, target, this.getHosts, run);
    if (!sameAttempt(stopped, run)) throw new HubHttpError(409, "teamwork_stop_stale");
    this.record(target, route, stopped);
    if (route.originKey !== route.coordinatorKey) {
      this.tracked.set(scopeKey(target, workflow.id), { target, workflow, route });
      void this.read(target, workflow).catch(() => undefined);
    }
    return stopped;
  }

  async resume(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun, nodeId: string) {
    const route = this.routeFor(target, workflow, run);
    const node = run.nodeStates[nodeId];
    if (run.workflowId !== workflow.id || run.status !== "running" || !isParticipantRun(run) || node?.status !== "disconnected") {
      throw new HubHttpError(409, "teamwork_retry_conflict");
    }
    try {
      await resumeParticipantRun(route, target, this.getHosts, run.id, nodeId, node.roundsCompleted + 1);
    } finally {
      void this.read(target, workflow).catch(() => undefined);
    }
  }

  async reply(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun, nodeHostKey: string, input: TeamworkTextReplyInput) {
    const route = this.routeFor(target, workflow, run);
    await replyParticipantRun(route, target, this.getHosts, run.id, nodeHostKey, input);
  }

  async flushFailedRun(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun) {
    const origin = await readAuthoritativeTeamworkDetail(workflow.id, target);
    if (!origin) throw new HubHttpError(0, "teamwork_host_offline");
    const existing = origin.runs.find(item => item.id === run.id);
    if (existing && sameSnapshot(existing, run) && existing.status === "failed") return;
    const route = this.routeFor(target, workflow, run);
    if (route.originKey === route.coordinatorKey || !ownsParticipantRoute(route, this.getHosts())) throw new HubHttpError(409, "teamwork_retry_conflict");
    const receipt = await mirrorTeamworkRun(run, target);
    if (!receipt) throw new HubHttpError(0, "teamwork_host_offline");
    if (!sameAttempt(receipt, run) || receipt.status !== "failed" || receipt.snapshotSequence !== run.snapshotSequence) {
      throw new HubHttpError(409, "teamwork_retry_conflict");
    }
  }
}
