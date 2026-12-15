import {
  TEAMWORK_CONTINUE_CAPABILITY,
  TEAMWORK_PARTICIPANT_CAPABILITY,
  teamworkCoordinator,
  teamworkParticipantId,
  type TeamworkParticipantRequest,
} from "../../../src/client-protocol/teamwork-participant.js";
import { TEAMWORK_STOP_CAPABILITY } from "../../../src/client-protocol/teamwork-stop.js";
import {
  teamworkDetailSchema,
  teamworkRunSchema,
  type TeamworkDetail,
  type TeamworkRun,
  type TeamworkTextReplyInput,
  type TeamworkWorkflow,
} from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { HubHttpError } from "../http-error.js";
import { onlineTeamworkConnection, teamworkOriginKey, teamworkStorageTarget, type TeamworkStorageTarget } from "./storage.js";

const ROUTE = "/api/teamworks/participant";

export type ParticipantRoute = {
  originKey: string;
  workflowId: string;
  coordinatorKey: string;
  coordinatorScope: string;
};

export type ParticipantLaunch = {
  route: ParticipantRoute;
  peers: ReadonlyMap<string, string>;
};

export function ownsParticipantRoute(route: ParticipantRoute, hosts: readonly AdhdHost[]): boolean {
  return participantOwner(route.coordinatorKey, hosts)?.key === route.coordinatorScope;
}

export function isParticipantRun(run: Pick<TeamworkRun, "id" | "cancellationAttempt">): boolean {
  return teamworkParticipantId.safeParse(run.id).success && !run.cancellationAttempt?.startsWith("twretry_");
}

function participantOwner(hostKey: string, hosts: readonly AdhdHost[]): TeamworkStorageTarget | undefined {
  const host = hosts.find(entry => entry.host.publicKey === hostKey);
  const connection = host?.connection;
  if (!host || host.blocked || host.host.state !== "ready" || !connection || connection.identity.hubPublicKey !== hostKey
    || !connection.state.hostCapabilities?.includes(TEAMWORK_PARTICIPANT_CAPABILITY)) return;
  const target = teamworkStorageTarget(connection, false);
  if (target.key) return target;
}

export function participantRoute(
  workflow: TeamworkWorkflow, origin: TeamworkStorageTarget, hosts: readonly AdhdHost[],
): ParticipantRoute | undefined {
  if (workflow.triggerMode !== "manual") return;
  const originKey = teamworkOriginKey(origin);
  const coordinatorKey = teamworkCoordinator(workflow);
  const coordinatorScope = coordinatorKey && participantOwner(coordinatorKey, hosts)?.key;
  if (!originKey || !coordinatorKey || !coordinatorScope || (originKey === coordinatorKey && origin.key !== coordinatorScope)) return;
  return { originKey, coordinatorKey, coordinatorScope, workflowId: workflow.id };
}

export function planParticipantLaunch(
  workflow: TeamworkWorkflow, origin: TeamworkStorageTarget, hosts: readonly AdhdHost[],
): ParticipantLaunch | undefined {
  if (workflow.questionPolicy === "upstream_resolve") return;
  const route = participantRoute(workflow, origin, hosts);
  if (!route) return;
  const peers = new Map<string, string>();
  for (const hostKey of new Set(workflow.nodes.map(node => node.hostPublicKey))) {
    if (hostKey === route.coordinatorKey) continue;
    const owner = participantOwner(hostKey, hosts);
    if (!owner?.key || (hostKey === route.originKey && origin.key !== owner.key)) return;
    peers.set(hostKey, owner.key);
  }
  return { route, peers };
}

function liveParticipantOwner(hostKey: string, hosts: readonly AdhdHost[], scope?: string) {
  const owner = participantOwner(hostKey, hosts);
  if (!owner || (scope && owner.key !== scope)) throw new HubHttpError(403, "teamwork_owner_required");
  const connection = onlineTeamworkConnection(owner);
  if (!connection) throw new HubHttpError(0, "teamwork_participant_offline");
  return connection;
}

type GetHosts = () => readonly AdhdHost[];

function validateOrigin(route: ParticipantRoute, origin: TeamworkStorageTarget) {
  if (teamworkOriginKey(origin) !== route.originKey) throw new HubHttpError(403, "teamwork_owner_required");
}

async function participantRequest(
  route: ParticipantRoute, origin: TeamworkStorageTarget, getHosts: GetHosts,
  hostKey: string, scope: string | undefined, endpoint: string, body?: unknown,
): Promise<unknown> {
  validateOrigin(route, origin);
  const connection = liveParticipantOwner(hostKey, getHosts(), scope);
  const owner = teamworkStorageTarget(connection, false).key;
  const raw = await connection.http(endpoint, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(body === undefined ? 8_000 : 20_000),
  });
  validateOrigin(route, origin);
  if (participantOwner(hostKey, getHosts())?.key !== owner) throw new HubHttpError(403, "teamwork_owner_required");
  return raw;
}

export async function prepareParticipantRun(
  plan: ParticipantLaunch, origin: TeamworkStorageTarget, getHosts: GetHosts, body: TeamworkParticipantRequest,
): Promise<void> {
  const { route, peers } = plan;
  // Check all live owner connections before preparing any participant.
  for (const [hostKey, scope] of [[route.coordinatorKey, route.coordinatorScope] as const, ...peers]) {
    liveParticipantOwner(hostKey, getHosts(), scope);
  }
  const results = await Promise.allSettled([...peers].map(async ([hostKey, scope]) => {
    const result = await participantRequest(route, origin, getHosts, hostKey, scope, `${ROUTE}/prepare`, body);
    if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) throw new Error("teamwork_participant_prepare_failed");
  }));
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}

export async function startParticipantRun(
  route: ParticipantRoute, origin: TeamworkStorageTarget, getHosts: GetHosts, body: TeamworkParticipantRequest,
): Promise<TeamworkRun> {
  const run = teamworkRunSchema.parse(await participantRequest(
    route, origin, getHosts, route.coordinatorKey, route.coordinatorScope, `${ROUTE}/start`, body,
  ));
  if (run.id !== body.runId || run.workflowId !== route.workflowId || !isParticipantRun(run)) throw new Error("teamwork_participant_run_mismatch");
  return run;
}

export async function readParticipantDetail(
  route: ParticipantRoute, origin: TeamworkStorageTarget, getHosts: GetHosts,
): Promise<TeamworkDetail | undefined> {
  const query = new URLSearchParams({ originKey: route.originKey, workflowId: route.workflowId });
  const raw = await participantRequest(route, origin, getHosts, route.coordinatorKey, route.coordinatorScope, `${ROUTE}?${query}`);
  if (!raw || typeof raw !== "object" || !("detail" in raw) || !raw.detail) return;
  const detail = teamworkDetailSchema.parse(raw.detail);
  if (detail.workflow.id !== route.workflowId) throw new Error("teamwork_participant_run_mismatch");
  return { workflow: detail.workflow, runs: detail.runs.filter(run => run.workflowId === route.workflowId && isParticipantRun(run)) };
}

export async function stopParticipantRun(
  route: ParticipantRoute, origin: TeamworkStorageTarget, getHosts: GetHosts, run: TeamworkRun,
): Promise<TeamworkRun> {
  const connection = liveParticipantOwner(route.coordinatorKey, getHosts(), route.coordinatorScope);
  const input = connection.state.hostCapabilities?.includes(TEAMWORK_STOP_CAPABILITY)
    ? { attempt: run.cancellationAttempt, cancellationReceipt: true } : {};
  const stopped = teamworkRunSchema.parse(await participantRequest(
    route, origin, getHosts, route.coordinatorKey, route.coordinatorScope, `${ROUTE}/stop`,
    { originKey: route.originKey, workflowId: route.workflowId, runId: run.id, input },
  ));
  if (stopped.id !== run.id || stopped.workflowId !== run.workflowId || stopped.cancellationAttempt !== run.cancellationAttempt
    || stopped.status === "running" || stopped.status === "watching") throw new HubHttpError(409, "teamwork_stop_stale");
  return stopped;
}

export function canWakeCoordinator(route: ParticipantRoute | undefined, hosts: readonly AdhdHost[]): boolean {
  if (!route) return false;
  const owner = participantOwner(route.coordinatorKey, hosts);
  return !!owner && owner.key === route.coordinatorScope &&
    !!onlineTeamworkConnection(owner)?.state.hostCapabilities?.includes(TEAMWORK_CONTINUE_CAPABILITY);
}

export async function resumeParticipantRun(
  route: ParticipantRoute, origin: TeamworkStorageTarget, getHosts: GetHosts,
  runId: string, nodeId: string, round: number,
): Promise<void> {
  if (!canWakeCoordinator(route, getHosts())) throw new HubHttpError(0, "teamwork_participant_offline");
  const result = await participantRequest(route, origin, getHosts, route.coordinatorKey, route.coordinatorScope, `${ROUTE}/resume`,
    { originKey: route.originKey, workflowId: route.workflowId, runId, input: { nodeId, round } });
  if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) throw new HubHttpError(409, "teamwork_retry_conflict");
}

export async function replyParticipantRun(
  route: ParticipantRoute, origin: TeamworkStorageTarget, getHosts: GetHosts,
  runId: string, hostKey: string, input: TeamworkTextReplyInput,
): Promise<void> {
  const scope = hostKey === route.coordinatorKey ? route.coordinatorScope : hostKey === route.originKey ? origin.key : undefined;
  const result = await participantRequest(route, origin, getHosts, hostKey, scope, `${ROUTE}/reply`,
    { originKey: route.originKey, workflowId: route.workflowId, runId, input });
  if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) throw new Error("teamwork_text_reply_not_waiting");
}
