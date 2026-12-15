import { TEAMWORK_STOP_CAPABILITY } from "../../../src/client-protocol/teamwork-stop.js";
import {
  teamworkDetailSchema,
  teamworkRunSchema,
  teamworkWorkflowSchema,
  type TeamworkDetail,
  type TeamworkNode,
  type TeamworkRun,
  type TeamworkWorkflow,
  type TeamworkWorkflowConfig,
  TEAMWORK_TEXT_REPLY_CAPABILITY,
  type TeamworkTextReplyInput,
} from "../../../src/client-protocol/teamwork.js";
import type { ConnectedHost } from "../host-connections.js";
import type { HubConnection } from "../connection.js";
import { HubHttpError } from "../http-error.js";
import { forgetSidebarReminders } from "./sidebar-reminders.js";
import { acknowledgeTeamworkRunWrite, enqueueTeamworkRunWrite, readTeamworkRunWrites,
  type PendingTeamworkRunWrite } from "./run-outbox.js";

const LOCAL_STORAGE_KEY = "tarobird:teamwork:workflows:v1";
const LOCAL_RUNS_KEY = "tarobird:teamwork:runs:v1";
// Legacy keys belong to local-only mode. They have no provenance and cannot
// be attributed to any connected owner.
const LOCAL_SCOPE = "local";
export type TeamworkStorageTarget = Readonly<{ key?: string; connection?: HubConnection; remote?: boolean }>;

export class TeamworkLocalStorageError extends Error {
  constructor(cause: unknown) {
    super("teamwork_local_storage_failed", { cause });
  }
}

type TeamworkHost = ConnectedHost & { blocked?: boolean };

export function primaryTeamworkHost<T extends TeamworkHost>(hosts: readonly T[], activeHostId: string): T | undefined {
  const ready = hosts.filter(h => h.connection && !h.blocked && h.host.state === "ready" && !h.connection.isReadOnly);
  if (hosts.some(h => h.host.id === activeHostId)) return ready.find(h => h.host.id === activeHostId);
  return ready.find(h => h.connection?.state.status === "online" && h.connection.state.user?.role === "owner") ?? ready[0];
}

export function teamworkStorageTarget(connection?: HubConnection, localOnly = !connection): TeamworkStorageTarget {
  if (!connection) return localOnly ? { key: LOCAL_SCOPE } : {};
  const key = connectionScope(connection);
  return { key, connection, remote: connection.teamworkAvailable !== false };
}

function connectionScope(connection: HubConnection): string | undefined {
  const host = connection.identity.hubPublicKey;
  const user = connection.state.user;
  if (!connection.isReadOnly && host && user?.role === "owner" && user.id) return JSON.stringify([host, user.id]);
}

function onlineConnection(target: TeamworkStorageTarget): HubConnection | undefined {
  const connection = target.connection;
  if (target.key && connection?.state.status === "online" && connectionScope(connection) === target.key) return connection;
}

export { onlineConnection as onlineTeamworkConnection };

export function teamworkOriginKey(target: TeamworkStorageTarget): string | undefined {
  return target.key && target.remote && scopeIsCurrent(target) ? target.connection?.identity.hubPublicKey : undefined;
}

function writableHub(target: TeamworkStorageTarget): HubConnection | undefined {
  if (!target.remote) return;
  const connection = onlineConnection(target);
  if (!connection) throw new HubHttpError(0, "teamwork_host_offline");
  return connection;
}

function scopeIsCurrent(target: TeamworkStorageTarget): boolean {
  return !target.connection || connectionScope(target.connection) === target.key;
}

function requireScope(target: TeamworkStorageTarget): string {
  if (!target.key || !scopeIsCurrent(target)) {
    throw new HubHttpError(403, "teamwork_owner_required");
  }
  return target.key;
}

function scopedKey(base: string, scope: string): string {
  return scope === LOCAL_SCOPE ? base : `${base}:${scope}`;
}

const TEAMWORK_CHANGED_EVENT = "tarobird:teamworks-changed";

function isHubAuthorizationError(error: unknown): boolean {
  return error instanceof HubHttpError && (error.status === 401 || error.status === 403);
}

function removeLocalRuns(scope: string, workflowId: string): void {
  try {
    const raw = localStorage.getItem(scopedKey(LOCAL_RUNS_KEY, scope));
    if (!raw) return;
    const map = JSON.parse(raw) as Record<string, TeamworkRun[]>;
    if (Object.hasOwn(map, workflowId)) {
      delete map[workflowId];
      localStorage.setItem(scopedKey(LOCAL_RUNS_KEY, scope), JSON.stringify(map));
    }
  } catch {
    /* Ignore local storage cleanup errors. */
  }
}

export function notifyTeamworksChanged(): void {
  window.dispatchEvent(new Event(TEAMWORK_CHANGED_EVENT));
}

export function subscribeTeamworksChanged(listener: () => void): () => void {
  window.addEventListener(TEAMWORK_CHANGED_EVENT, listener);
  return () => window.removeEventListener(TEAMWORK_CHANGED_EVENT, listener);
}

function readLocalWorkflows(scope: string): TeamworkWorkflow[] {
  try {
    const raw = localStorage.getItem(scopedKey(LOCAL_STORAGE_KEY, scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(item => teamworkWorkflowSchema.safeParse(item))
      .filter((r): r is { success: true; data: TeamworkWorkflow } => r.success)
      .map(r => r.data);
  } catch {
    return [];
  }
}

function writeLocalWorkflows(scope: string, items: TeamworkWorkflow[], cacheOnly = false): void {
  try {
    localStorage.setItem(scopedKey(LOCAL_STORAGE_KEY, scope), JSON.stringify(items));
  } catch (error) {
    if (!cacheOnly) throw new TeamworkLocalStorageError(error);
  }
}

function localRunMap(scope: string): Record<string, unknown> {
  const raw = localStorage.getItem(scopedKey(LOCAL_RUNS_KEY, scope));
  if (!raw) return {};
  const map: unknown = JSON.parse(raw);
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new TypeError("invalid_teamwork_run_cache");
  return map as Record<string, unknown>;
}

function readLocalRunMap(scope: string): Record<string, unknown> {
  try {
    return localRunMap(scope);
  } catch {
    return {};
  }
}

function readLocalRuns(map: Record<string, unknown>, workflowId: string): TeamworkRun[] {
  const list = map[workflowId];
  if (!Array.isArray(list)) return [];
  return list
    .map(item => teamworkRunSchema.safeParse(item))
    .filter((r): r is { success: true; data: TeamworkRun } => r.success)
    .map(r => r.data);
}

function withLatestLocalRun(workflow: TeamworkWorkflow, local?: TeamworkRun): TeamworkWorkflow {
  const prior = workflow.latestRun;
  if (!local || (prior && (prior.startedAt > local.startedAt ||
    (prior.id === local.id && (prior.snapshotSequence ?? 0) > (local.snapshotSequence ?? 0))))) return workflow;
  return { ...workflow, latestRun: local, updatedAt: Math.max(workflow.updatedAt, local.finishedAt ?? local.startedAt) };
}

function writeLocalRun(scope: string, workflowId: string, run: TeamworkRun): void {
  try {
    const map = localRunMap(scope);
    const existing = map[workflowId];
    const history: Partial<TeamworkRun>[] = Array.isArray(existing) ? existing : [];
    const previous = history.find(item => item?.id === run.id);
    if (previous?.status === "stopped" && (run.status === "running" || run.status === "watching")) return;
    const updated = previous ? history.map(item => item?.id === run.id ? run : item) : [run, ...history];
    map[workflowId] = updated.sort((left, right) => (right?.startedAt ?? 0) - (left?.startedAt ?? 0)).slice(0, 20);
    // Persist once. The workflow list reads its latest run from this same record.
    localStorage.setItem(scopedKey(LOCAL_RUNS_KEY, scope), JSON.stringify(map));
  } catch (error) {
    throw new TeamworkLocalStorageError(error);
  }
}

function newLocalId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

// Opt in only on capable Hosts. Older Apps continue to receive strict 1.9.0 snapshots.
function textReplyQuery(connection: HubConnection): string {
  return connection.state.hostCapabilities?.includes(TEAMWORK_TEXT_REPLY_CAPABILITY) ? "?textReply=1" : "";
}

// The sidebar and desktop reminder observer may read the same owner-scoped
// list at once. Share only in-flight requests from the same authenticated session.
type TeamworkListResponse = { items: unknown[] };
type ListRequest = { scope: string; epoch: number; result: Promise<TeamworkListResponse> };
const workflowListRequests = new WeakMap<HubConnection, ListRequest>();
// Compact rows must never satisfy an editor, cache or notification request.
const summaryRequests = new WeakMap<HubConnection, ListRequest>();

function requestTeamworkWorkflowList(connection: HubConnection, scope: string, summary = false): Promise<TeamworkListResponse> {
  const requests = summary ? summaryRequests : workflowListRequests;
  const epoch = connection.sessionEpoch;
  const existing = requests.get(connection);
  if (existing?.scope === scope && existing.epoch === epoch) return existing.result;
  let query = textReplyQuery(connection);
  if (summary) query += query ? "&summary=1" : "?summary=1";
  const result = connection.http<TeamworkListResponse>(
    `/api/teamworks${query}`, { signal: AbortSignal.timeout(8_000) },
  ).finally(() => {
    if (requests.get(connection)?.result === result) requests.delete(connection);
  });
  requests.set(connection, { scope, epoch, result });
  return result;
}

/** Delivers an owner-authorized snapshot, without falling back to historical cache on read failure. */
export async function readAuthoritativeTeamworkWorkflows(target: TeamworkStorageTarget, projection: "full" | "summary" = "full"): Promise<TeamworkWorkflow[] | undefined> {
  const connection = target.remote && onlineConnection(target);
  if (!connection || !target.key) return;
  const response = await requestTeamworkWorkflowList(connection, target.key, projection === "summary");
  if (onlineConnection(target) !== connection) return;
  return response.items.map(item => teamworkWorkflowSchema.parse(item));
}

/** Load Team work workflows from Hub if supported, with seamless local fallback for older/offline Hubs. */
export async function listTeamworkWorkflows(target = teamworkStorageTarget()): Promise<TeamworkWorkflow[]> {
  const scope = target.key;
  if (!scope || !scopeIsCurrent(target)) return [];
  const connection = onlineConnection(target);
  if (connection && target.remote) {
    try {
      const response = await requestTeamworkWorkflowList(connection, scope);
      const items = (response.items ?? [])
        .map(item => teamworkWorkflowSchema.safeParse(item))
        .filter((r): r is { success: true; data: TeamworkWorkflow } => r.success)
        .map(r => r.data);
      if (!scopeIsCurrent(target)) return [];
      writeLocalWorkflows(scope, items, true);
      return items;
    } catch (error) {
      if (isHubAuthorizationError(error) || !scopeIsCurrent(target)) return [];
      // Fallback to local cache when connecting to an older Hub without /api/teamworks yet.
    }
  }
  const runs = readLocalRunMap(scope);
  return readLocalWorkflows(scope)
    .map(workflow => withLatestLocalRun(workflow, readLocalRuns(runs, workflow.id)[0]))
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

export async function readTeamworkDetail(workflowId: string, target = teamworkStorageTarget()): Promise<TeamworkDetail | undefined> {
  const scope = target.key;
  if (!scope || !scopeIsCurrent(target)) return undefined;
  const connection = onlineConnection(target);
  if (connection && target.remote) {
    try {
      const raw = await connection.http(`/api/teamworks/${workflowId}${textReplyQuery(connection)}`);
      if (!scopeIsCurrent(target)) return undefined;
      const detail = teamworkDetailSchema.parse(raw);
      if (!detail.runs.some(run => run.status === "running" || run.status === "watching" || run.status === "stopped")) return detail;
      // The stop receipt and snapshot are read separately. Keep the latest
      // local receipt for this exact attempt while polling the canvas state.
      const local = new Map(readLocalRuns(readLocalRunMap(scope), workflowId).map(run => [run.id, run]));
      const runs = detail.runs.map(run => {
        const cached = local.get(run.id);
        if (cached?.status !== "stopped" || cached.cancellationAttempt !== run.cancellationAttempt) return run;
        if (run.status === "running" || run.status === "watching") return cached;
        return run.status === "stopped" && !run.cancellation && cached.cancellation
          ? { ...run, cancellation: cached.cancellation } : run;
      });
      return { workflow: withLatestLocalRun(detail.workflow, runs[0]), runs };
    } catch (error) {
      if ((error instanceof HubHttpError && error.status === 404) || isHubAuthorizationError(error) || !scopeIsCurrent(target)) return undefined;
      /* Fallback below */
    }
  }
  return readCachedTeamworkDetail(workflowId, target);
}

export function readCachedTeamworkDetail(workflowId: string, target: TeamworkStorageTarget): TeamworkDetail | undefined {
  const scope = target.key;
  if (!scope || !scopeIsCurrent(target)) return;
  const local = readLocalWorkflows(scope).find(item => item.id === workflowId);
  if (!local) return undefined;
  const runs = readLocalRuns(readLocalRunMap(scope), workflowId);
  return { workflow: withLatestLocalRun(local, runs[0]), runs };
}

export async function createTeamworkWorkflow(
  config: TeamworkWorkflowConfig,
  target = teamworkStorageTarget(),
  requestId = newLocalId("twreq"),
): Promise<TeamworkWorkflow> {
  const scope = requireScope(target);
  const connection = writableHub(target);
  if (connection) {
    const created = teamworkWorkflowSchema.parse(
      await connection.http("/api/teamworks", {
        method: "POST",
        body: JSON.stringify({ requestId, config }),
      }),
    );
    requireScope(target);
    const local = readLocalWorkflows(scope).filter(item => item.id !== created.id);
    writeLocalWorkflows(scope, [created, ...local], true);
    notifyTeamworksChanged();
    return created;
  }
  const now = Date.now();
  const created: TeamworkWorkflow = {
    ...config,
    id: newLocalId("tw"),
    revision: newLocalId("rev"),
    createdAt: now,
    updatedAt: now,
  };
  writeLocalWorkflows(scope, [created, ...readLocalWorkflows(scope)]);
  notifyTeamworksChanged();
  return created;
}

export function workflowConfig(workflow: TeamworkWorkflow): TeamworkWorkflowConfig {
  // Sidebar rows also carry the UI identity and the source Host connection.
  const { name, description, triggerMode, questionPolicy, layoutPreset, nodes, edges, draftGoal } = workflow;
  return { name, description, triggerMode, questionPolicy, layoutPreset, nodes, edges, draftGoal };
}

function binding(node: TeamworkNode) {
  return { conversationId: node.conversationId, conversationTitle: node.conversationTitle };
}

export function mergeTeamworkBindings(
  base: TeamworkWorkflow,
  draft: TeamworkWorkflowConfig,
  remote: TeamworkWorkflow,
): TeamworkWorkflowConfig | undefined {
  const withoutBindings = (workflow: TeamworkWorkflow) => {
    const config = workflowConfig(workflow);
    return { ...config, nodes: config.nodes.map(({ conversationId: _id, conversationTitle: _title, ...node }) => node) };
  };
  if (base.id !== remote.id || JSON.stringify(withoutBindings(base)) !== JSON.stringify(withoutBindings(remote))) return;
  const baseNodes = new Map(base.nodes.map(node => [node.id, node]));
  const remoteNodes = new Map(remote.nodes.map(node => [node.id, node]));
  return {
    ...draft,
    nodes: draft.nodes.map(node => {
      const before = baseNodes.get(node.id);
      const after = remoteNodes.get(node.id);
      if (!before || !after || node.hostPublicKey !== before.hostPublicKey || node.botId !== before.botId
        || node.conversationId !== before.conversationId || node.conversationTitle !== before.conversationTitle) return node;
      return { ...node, ...binding(after) };
    }),
  };
}

export async function updateTeamworkDraft(
  base: TeamworkWorkflow,
  draft: TeamworkWorkflowConfig,
  target: TeamworkStorageTarget,
): Promise<TeamworkWorkflow> {
  try {
    return await updateTeamworkWorkflow(base.id, base.revision, draft, target);
  } catch (error) {
    if (!(error instanceof HubHttpError) || error.status !== 409) throw error;
    const latest = (await readTeamworkDetail(base.id, target))?.workflow;
    if (!latest || latest.revision === base.revision) throw error;
    const merged = mergeTeamworkBindings(base, draft, latest);
    if (!merged) throw error;
    return updateTeamworkWorkflow(base.id, latest.revision, merged, target);
  }
}

export async function updateTeamworkWorkflow(
  id: string,
  revision: string,
  config: TeamworkWorkflowConfig,
  target = teamworkStorageTarget(),
): Promise<TeamworkWorkflow> {
  const scope = requireScope(target);
  const connection = writableHub(target);
  if (connection) {
    const updated = teamworkWorkflowSchema.parse(
      await connection.http(`/api/teamworks/${id}${textReplyQuery(connection)}`, {
        method: "PUT",
        body: JSON.stringify({ revision, config }),
      }),
    );
    requireScope(target);
    const local = readLocalWorkflows(scope).filter(item => item.id !== updated.id);
    writeLocalWorkflows(scope, [updated, ...local], true);
    notifyTeamworksChanged();
    return updated;
  }
  const all = readLocalWorkflows(scope);
  const existing = all.find(item => item.id === id);
  if (!existing) throw new HubHttpError(404, "teamwork_not_found");
  if (existing.revision !== revision) throw new HubHttpError(409, "teamwork_revision_conflict");
  const now = Date.now();
  const updated: TeamworkWorkflow = {
    ...config,
    id,
    revision: newLocalId("rev"),
    createdAt: existing.createdAt,
    updatedAt: now,
    ...(existing.latestRun ? { latestRun: existing.latestRun } : {}),
  };
  writeLocalWorkflows(scope, [updated, ...all.filter(item => item.id !== id)]);
  notifyTeamworksChanged();
  return updated;
}

export async function deleteTeamworkDraft(base: TeamworkWorkflow, target: TeamworkStorageTarget): Promise<void> {
  try {
    await deleteTeamworkWorkflow(base.id, base.revision, target);
  } catch (error) {
    if (!(error instanceof HubHttpError) || error.status !== 409) throw error;
    const latest = (await readTeamworkDetail(base.id, target))?.workflow;
    const config = workflowConfig(base);
    if (!latest || latest.revision === base.revision || !mergeTeamworkBindings(base, config, latest)) throw error;
    await deleteTeamworkWorkflow(base.id, latest.revision, target);
  }
}

export async function deleteTeamworkWorkflow(
  id: string,
  revision: string,
  target = teamworkStorageTarget(),
): Promise<void> {
  const scope = requireScope(target);
  const connection = writableHub(target);
  if (connection) {
    await connection.http(`/api/teamworks/${id}`, {
      method: "DELETE",
      body: JSON.stringify({ revision }),
    });
  }
  const all = readLocalWorkflows(scope);
  const existing = all.find(item => item.id === id);
  if (!connection && existing && existing.revision !== revision) throw new HubHttpError(409, "teamwork_revision_conflict");
  writeLocalWorkflows(scope, all.filter(item => item.id !== id), !!connection);
  removeLocalRuns(scope, id);
  forgetSidebarReminders(scope, id);
  notifyTeamworksChanged();
}

export function isRemoteTeamwork(target: TeamworkStorageTarget): boolean {
  return target.remote === true;
}

export async function claimTeamworkRun(workflowId: string, run: TeamworkRun, target: TeamworkStorageTarget): Promise<void> {
  requireScope(target);
  await flushTeamworkRunWrites(target, workflowId);
  const connection = writableHub(target);
  if (!connection) return;
  const result = await connection.http<unknown>(`/api/teamworks/${workflowId}/runs`, {
    method: "POST",
    body: JSON.stringify({ run }),
    signal: AbortSignal.timeout(20_000),
  });
  const confirmed = teamworkRunSchema.parse(result);
  requireScope(target);
  if (confirmed.id !== run.id || confirmed.workflowId !== workflowId || confirmed.status !== run.status) {
    throw new HubHttpError(409, "teamwork_active_run");
  }
}

export async function claimTeamworkRetry(
  workflow: TeamworkWorkflow,
  run: TeamworkRun,
  nodeId: string,
  claimId: string,
  target: TeamworkStorageTarget,
): Promise<TeamworkRun> {
  requireScope(target);
  await flushTeamworkRunWrites(target, workflow.id);
  const connection = writableHub(target);
  if (!connection) throw new HubHttpError(0, "teamwork_host_offline");
  const result = await connection.http(`/api/teamworks/${workflow.id}/runs/${run.id}/retry`, {
    method: "POST",
    body: JSON.stringify({ revision: workflow.revision, nodeId, claimId, expectedSequence: run.snapshotSequence }),
    signal: AbortSignal.timeout(20_000),
  });
  const confirmed = teamworkRunSchema.parse(result);
  requireScope(target);
  if (confirmed.id !== run.id || confirmed.workflowId !== workflow.id || confirmed.status !== "running"
    || confirmed.snapshotSequence !== (run.snapshotSequence ?? 0) + 1) {
    throw new HubHttpError(409, "teamwork_retry_conflict");
  }
  return confirmed;
}

/** Answer a Host-run node paused on a plain-text question. */
export async function answerRemoteTeamworkTextQuestion(workflowId: string, runId: string, input: TeamworkTextReplyInput, target: TeamworkStorageTarget): Promise<void> {
  requireScope(target);
  const connection = writableHub(target);
  if (!connection) throw new HubHttpError(0, "teamwork_host_offline");
  if (!connection.state.hostCapabilities?.includes(TEAMWORK_TEXT_REPLY_CAPABILITY)) throw new HubHttpError(409, "teamwork_text_reply_not_waiting");
  await connection.http<unknown>(`/api/teamworks/${workflowId}/runs/${runId}/reply`, {
    method: "POST",
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(20_000),
  });
}

export async function stopRemoteTeamworkRun(workflowId: string, runId: string, target: TeamworkStorageTarget, attempt?: string): Promise<TeamworkRun> {
  requireScope(target);
  const connection = writableHub(target);
  if (!connection) throw new HubHttpError(0, "teamwork_host_offline");
  const result = await connection.http<unknown>(`/api/teamworks/${workflowId}/runs/${runId}/stop`, {
    method: "POST",
    body: JSON.stringify(connection.state.hostCapabilities?.includes(TEAMWORK_STOP_CAPABILITY) ? { attempt, cancellationReceipt: true } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const run = teamworkRunSchema.parse(result);
  requireScope(target);
  if (run.id !== runId || run.workflowId !== workflowId || run.status === "running" || run.status === "watching") {
    throw new HubHttpError(409, "teamwork_active_run");
  }
  return run;
}

export async function readRemoteTeamworkRun(
  workflowId: string,
  runId: string,
  target: TeamworkStorageTarget,
): Promise<TeamworkRun | undefined> {
  const connection = writableHub(target);
  if (!connection) return;
  const raw = await connection.http(`/api/teamworks/${workflowId}${textReplyQuery(connection)}`, { signal: AbortSignal.timeout(8_000) });
  return scopeIsCurrent(target) ? teamworkDetailSchema.parse(raw).runs.find(run => run.id === runId) : undefined;
}

export async function readAuthoritativeTeamworkDetail(workflowId: string, target: TeamworkStorageTarget): Promise<TeamworkDetail | undefined> {
  const connection = target.remote && onlineConnection(target);
  if (!connection) return;
  const raw = await connection.http(`/api/teamworks/${workflowId}${textReplyQuery(connection)}`, { signal: AbortSignal.timeout(8_000) });
  if (!scopeIsCurrent(target)) return;
  const detail = teamworkDetailSchema.parse(raw);
  if (detail.workflow.id !== workflowId) throw new HubHttpError(409, "teamwork_run_mismatch");
  return detail;
}

/** Mirrors a coordinator snapshot and returns the origin Host's authoritative receipt. */
export async function mirrorTeamworkRun(run: TeamworkRun, target: TeamworkStorageTarget): Promise<TeamworkRun | undefined> {
  const connection = target.remote && onlineConnection(target);
  if (!connection) return;
  const { cancellation: _receipt, ...snapshot } = run;
  const receipt = teamworkRunSchema.parse(await postRun(connection, run.workflowId, JSON.stringify({ run: snapshot })));
  if (scopeIsCurrent(target) && receipt.workflowId === run.workflowId && receipt.id === run.id) return receipt;
}

const pendingRunWrites = new Map<string, Promise<void>>();

function writeRunInOrder(key: string, write: (isLatest: () => boolean) => Promise<void>): Promise<void> {
  const previous = pendingRunWrites.get(key) ?? Promise.resolve();
  const next: Promise<void> = previous.catch(() => undefined).then(() => write(() => pendingRunWrites.get(key) === next));
  pendingRunWrites.set(key, next);
  return next.finally(() => {
    if (pendingRunWrites.get(key) === next) pendingRunWrites.delete(key);
  });
}

async function postRun(connection: HubConnection, workflowId: string, body: string): Promise<unknown> {
  return connection.http(`/api/teamworks/${workflowId}/runs`, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(20_000),
  });
}

async function submitTerminalRun(target: TeamworkStorageTarget, entry: PendingTeamworkRunWrite): Promise<boolean> {
  const connection = onlineConnection(target);
  if (!connection || target.key !== entry.scope) return false;
  let confirmed = false;
  try {
    const reply = teamworkRunSchema.safeParse(await postRun(connection, entry.workflowId, entry.body));
    if (reply.success && reply.data.id === entry.runId && reply.data.workflowId === entry.workflowId) {
      const sequence = reply.data.snapshotSequence ?? 0;
      // Accept an idempotent receipt, an intervening stop, or a newer
      // authoritative snapshot. An older active receipt cannot retire this write.
      confirmed = reply.data.status === "stopped" || sequence > entry.sequence
        || (sequence === entry.sequence && reply.data.status === entry.status);
    }
  } catch (error) {
    confirmed = error instanceof HubHttpError && error.status === 404 && error.code === "teamwork_not_found";
  }
  if (confirmed && scopeIsCurrent(target) && await acknowledgeTeamworkRunWrite(entry).catch(() => false)) {
    notifyTeamworksChanged();
  }
  return confirmed;
}

async function pendingTeamworkRunWrites(target: TeamworkStorageTarget, workflowId?: string) {
  if (!target.remote || !target.key || !scopeIsCurrent(target)) return [];
  const entries = await readTeamworkRunWrites(target.key, workflowId).catch(() => []);
  return scopeIsCurrent(target) ? entries : [];
}

export async function hasPendingTeamworkRunWrite(target: TeamworkStorageTarget, workflowId: string): Promise<boolean> {
  return (await pendingTeamworkRunWrites(target, workflowId)).length > 0;
}

export async function flushTeamworkRunWrites(target: TeamworkStorageTarget, workflowId?: string): Promise<void> {
  if (!onlineConnection(target)) return;
  const entries = await pendingTeamworkRunWrites(target, workflowId);
  await Promise.allSettled(entries.map(entry => pendingRunWrites.get(entry.key) ?? writeRunInOrder(entry.key, async isLatest => {
    if (isLatest()) await submitTerminalRun(target, entry);
  })));
}

/** Replays after App launch and after a scoped connection recovers, including
 * when the Team work canvas is closed. The per-run queue also gates new claims. */
export function watchTeamworkRunWrites(getHosts: () => readonly TeamworkHost[]): () => void {
  const flush = () => {
    for (const host of getHosts()) {
      if (host.blocked || host.host.state !== "ready" || !host.connection) continue;
      void flushTeamworkRunWrites(teamworkStorageTarget(host.connection));
    }
  };
  flush();
  const timer = setInterval(flush, 5_000);
  return () => clearInterval(timer);
}

export async function saveTeamworkRun(
  workflowId: string,
  run: TeamworkRun,
  target = teamworkStorageTarget(),
  sendToHub = true,
  retryClaimId?: string,
): Promise<void> {
  const scope = target.key;
  if (!scope || !scopeIsCurrent(target)) return;
  const remote = sendToHub && target.remote;
  const hubOnline = remote && !!onlineConnection(target);
  const status = run.status;
  const terminal = status === "completed" || status === "failed" || status === "stopped";
  let cacheError: TeamworkLocalStorageError | undefined;
  try {
    writeLocalRun(scope, workflowId, run);
  } catch (error) {
    if (!(error instanceof TeamworkLocalStorageError) || (!hubOnline && !(remote && terminal))) throw error;
    cacheError = error;
  }

  if (!remote) {
    notifyTeamworksChanged();
    return;
  }
  const key = JSON.stringify([scope, workflowId, run.id]);
  const { cancellation: _receipt, ...snapshot } = run;
  const body = JSON.stringify({ run: snapshot, retryClaimId });
  const entry: PendingTeamworkRunWrite | undefined = terminal
    ? { key, token: newLocalId("twwrite"), scope, workflowId, runId: run.id, sequence: run.snapshotSequence ?? 0, status, body }
    : undefined;
  let durabilityError: TeamworkLocalStorageError | undefined;
  // Stage the terminal snapshot immediately, even if an earlier progress
  // request for its run is still in flight. Restart can then replay the result.
  const staged = entry && enqueueTeamworkRunWrite(entry).then(isNewest => {
    if (isNewest && scopeIsCurrent(target)) notifyTeamworksChanged();
    return isNewest;
  }, cause => {
    durabilityError = new TeamworkLocalStorageError(cause);
    return true; // Still try the authoritative Hub while local storage is unavailable.
  });

  const writing = writeRunInOrder(key, async isLatest => {
    if ((staged && !await staged) || !isLatest()) return;
    const connection = onlineConnection(target);
    if (!connection) {
      if (cacheError || durabilityError) throw cacheError ?? durabilityError;
      return;
    }
    if (entry) {
      if (!await submitTerminalRun(target, entry) && durabilityError) throw durabilityError;
    } else {
      try {
        await postRun(connection, workflowId, body);
      } catch {
        if (cacheError) throw cacheError;
      }
    }
  });
  notifyTeamworksChanged();
  await writing;
}
