import type { TeamworkParticipantRequest } from "../client-protocol/teamwork-participant.js";
import { networkCanonical } from "../client-protocol/private-network.js";
import { registerTeamworkParticipant, sealTeamworkPlan } from "./teamwork-stop.js";
import { createHash } from "node:crypto";
import {
  settleStoppedTeamworkRun,
  teamworkClaimRetrySchema,
  teamworkContinuation,
  teamworkCreateSchema,
  teamworkDeleteSchema,
  teamworkDetailSchema,
  teamworkRunSchema,
  teamworkSaveRunSchema,
  teamworkStartRunSchema,
  teamworkUpdateSchema,
  teamworkDraftConfigSchema,
  teamworkUnboundedCycles,
  type TeamworkDetail,
  type TeamworkNode,
  type TeamworkRun,
  type TeamworkWorkflow,
} from "../client-protocol/teamwork.js";
import { HubError, newId, type HubStore, type TransactionGuard } from "./store.js";

const WORKFLOW_LIMIT = 100;
const RUN_RETENTION = 50;
const DETAIL_RUNS = 20;

type WorkflowRow = {
  id: string;
  owner_id: string;
  revision: string;
  config_json: string;
  created_at: number;
  updated_at: number;
};

type RunRow = {
  id: string;
  workflow_id: string;
  owner_id: string;
  status: string;
  run_json: string;
  started_at: number;
  finished_at: number | null;
  headless: number | null;
  retry_claim_id: string | null;
};

// A saved edit may keep node IDs while replacing a Bot. Remember which retained
// runs predate the last routing change, without changing legacy run JSON.
const editedRoutesKey = (workflowId: string) => "teamwork:edited-routes:" + workflowId;
function routesChanged(before: TeamworkWorkflow, after: Pick<TeamworkWorkflow, "nodes" | "edges">): boolean {
  const prior = new Map(before.nodes.map(node => [node.id, node]));
  if (prior.size !== after.nodes.length || JSON.stringify(before.edges) !== JSON.stringify(after.edges)) return true;
  return after.nodes.some(node => {
    const old = prior.get(node.id);
    // A Bot node receives its initial conversation binding during execution.
    return !old || old.kind !== node.kind || old.hostPublicKey !== node.hostPublicKey || old.botId !== node.botId
      || (old.conversationId !== node.conversationId && !(old.kind === "bot" && !old.conversationId));
  });
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// A 1.9.0 reader rejects the entire detail if even a historical node has
// an unknown approval field. Project only at the HTTP boundary, never in storage.
function legacyTextPause(run: TeamworkRun): TeamworkRun {
  const states = { ...run.nodeStates };
  for (const [id, state] of Object.entries(states)) {
    if (state.pendingApproval?.kind !== "text_reply") continue;
    const { kind: _kind, ...pendingApproval } = state.pendingApproval;
    states[id] = { ...state, pendingApproval };
  }
  return { ...run, nodeStates: states };
}

export function teamworkWorkflowForReader(workflow: TeamworkWorkflow, textReply: boolean): TeamworkWorkflow {
  if (textReply || !workflow.latestRun) return workflow;
  return { ...workflow, latestRun: legacyTextPause(workflow.latestRun) };
}

/** List-only projection for the phone tab. Never persist this or return it for a detail read. */
export function teamworkWorkflowSummary(workflow: TeamworkWorkflow): TeamworkWorkflow {
  const run = workflow.latestRun;
  return {
    ...workflow, description: "", draftGoal: undefined, edges: [],
    nodes: workflow.nodes.map(node => ({ ...node, role: "", conversationTitle: "" })),
    latestRun: run && {
      ...run, goal: "", resolvedQuestions: [], error: undefined, cancellation: undefined,
      nodeStates: Object.fromEntries(Object.entries(run.nodeStates).map(([id, state]) => [
        id, {
          status: state.status, startedAt: state.startedAt, finishedAt: state.finishedAt, roundsCompleted: state.roundsCompleted,
          pendingApproval: state.pendingApproval && { messageId: state.pendingApproval.messageId, kind: state.pendingApproval.kind },
        },
      ])),
      edgeStates: Object.fromEntries(Object.entries(run.edgeStates).map(([id, edge]) => [
        id, { status: edge.status, transfers: edge.transfers },
      ])),
    },
  };
}

export function teamworkDetailForReader(detail: TeamworkDetail, textReply: boolean): TeamworkDetail {
  if (textReply) return detail;
  return { workflow: teamworkWorkflowForReader(detail.workflow, false), runs: detail.runs.map(legacyTextPause) };
}

// Hidden execution copies must not appear as user-created workflows.
export function executionWorkflowId(localKey: string, originKey: string, workflowId: string) {
  return localKey === originKey ? workflowId : `twx_${digest([originKey, workflowId])}`;
}

/** Owner-scoped durable persistence for Team work visual cross-host workflows and run audit records. */
export class HubTeamworkWorkflows {
  constructor(private readonly store: HubStore, private readonly localKey?: string) {}
  private get db() { return this.store.db; }

  list(userId: string, validate?: TransactionGuard): Promise<TeamworkWorkflow[]> {
    return this.db.serial(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      const rows = await this.db.all<WorkflowRow>(
        "SELECT * FROM teamwork_workflows WHERE owner_id=? AND id NOT GLOB 'twx_*' ORDER BY updated_at DESC, created_at DESC, id",
        [userId],
      );
      return Promise.all(rows.map(row => this.toWorkflow(row)));
    });
  }

  detail(userId: string, id: string, validate?: TransactionGuard): Promise<TeamworkDetail> {
    return this.db.serial(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      const row = await this.findRow(userId, id);
      const runs = await this.db.all<RunRow>(
        "SELECT * FROM teamwork_runs WHERE workflow_id=? AND owner_id=? ORDER BY started_at DESC, id DESC LIMIT ?",
        [id, userId, DETAIL_RUNS],
      );
      return teamworkDetailSchema.parse({
        workflow: await this.toWorkflow(row),
        runs: runs.map(item => teamworkRunSchema.parse(JSON.parse(item.run_json))),
      });
    });
  }

  create(userId: string, raw: unknown, validate?: TransactionGuard): Promise<TeamworkWorkflow> {
    const input = teamworkCreateSchema.parse(raw);
    const id = input.requestId
      ? `tw_${digest([userId, input.requestId]).slice(0, 28)}`
      : newId("tw");
    return this.db.transaction(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      const existing = await this.db.get<WorkflowRow>(
        "SELECT * FROM teamwork_workflows WHERE id=? AND owner_id=?",
        [id, userId],
      );
      if (existing) return this.toWorkflow(existing);
      const count = await this.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM teamwork_workflows WHERE owner_id=? AND id NOT GLOB 'twx_*'",
        [userId],
      );
      if ((count?.count ?? 0) >= WORKFLOW_LIMIT) throw new HubError("teamwork_limit", 409);
      const now = Date.now();
      const row: WorkflowRow = {
        id,
        owner_id: userId,
        revision: newId("rev"),
        config_json: JSON.stringify(input.config),
        created_at: now,
        updated_at: now,
      };
      await this.db.run(
        "INSERT INTO teamwork_workflows(id,owner_id,revision,config_json,created_at,updated_at) VALUES(?,?,?,?,?,?)",
        [row.id, row.owner_id, row.revision, row.config_json, row.created_at, row.updated_at],
      );
      return this.toWorkflow(row);
    });
  }

  update(userId: string, id: string, raw: unknown, validate?: TransactionGuard): Promise<TeamworkWorkflow> {
    const input = teamworkUpdateSchema.parse(raw);
    return this.db.transaction(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      const row = await this.findRow(userId, id);
      if (row.revision !== input.revision) throw new HubError("teamwork_conflict", 409);
      if (routesChanged(this.workflowFromRow(row), input.config)) {
        const runs = await this.db.all<{ id: string }>(
          "SELECT id FROM teamwork_runs WHERE owner_id=? AND workflow_id=?", [userId, id]);
        if (runs.length) await this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
          [editedRoutesKey(id), JSON.stringify(runs.map(run => run.id))]);
      }
      const next: WorkflowRow = {
        ...row,
        revision: newId("rev"),
        config_json: JSON.stringify(input.config),
        updated_at: Date.now(),
      };
      await this.db.run(
        "UPDATE teamwork_workflows SET revision=?,config_json=?,updated_at=? WHERE id=? AND owner_id=?",
        [next.revision, next.config_json, next.updated_at, id, userId],
      );
      return this.toWorkflow(next);
    });
  }

  bindNodeConversation(
    userId: string,
    workflowId: string,
    original: Pick<TeamworkNode, "id" | "hostPublicKey" | "botId" | "conversationId" | "conversationTitle">,
    binding: Pick<TeamworkNode, "conversationId" | "conversationTitle">,
  ): Promise<void> {
    return this.db.transaction(async () => {
      await this.store.requireOwner(userId);
      const row = await this.findRow(userId, workflowId);
      const config = teamworkDraftConfigSchema.parse(JSON.parse(row.config_json));
      const node = config.nodes.find(candidate => candidate.id === original.id);
      // The admitted run may still use its own conversation after an editor
      // changes the target or explicitly binds a different conversation.
      if (!node || node.hostPublicKey !== original.hostPublicKey || node.botId !== original.botId
        || node.conversationId !== original.conversationId || node.conversationTitle !== original.conversationTitle) return;
      Object.assign(node, binding);
      const updated = teamworkDraftConfigSchema.parse(config);
      await this.db.run(
        "UPDATE teamwork_workflows SET revision=?,config_json=?,updated_at=? WHERE id=? AND owner_id=?",
        [newId("rev"), JSON.stringify(updated), Date.now(), workflowId, userId],
      );
    });
  }

  remove(userId: string, id: string, raw: unknown, validate?: TransactionGuard): Promise<{ ok: true }> {
    const input = teamworkDeleteSchema.parse(raw);
    return this.db.transaction(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      const row = await this.findRow(userId, id);
      if (row.revision !== input.revision) throw new HubError("teamwork_conflict", 409);
      await this.requireNoActiveRun(userId, id);
      await this.db.run("DELETE FROM meta WHERE key=?", [editedRoutesKey(id)]);
      await this.db.run("DELETE FROM teamwork_runs WHERE workflow_id=? AND owner_id=?", [id, userId]);
      await this.db.run("DELETE FROM teamwork_workflows WHERE id=? AND owner_id=?", [id, userId]);
      return { ok: true as const };
    });
  }

  admitRun(userId: string, workflowId: string, raw: unknown, validate?: TransactionGuard, participant?: TeamworkParticipantRequest):
    Promise<{ run: TeamworkRun; workflow?: TeamworkWorkflow }> {
    const input = teamworkStartRunSchema.parse(raw ?? {});
    const runId = participant ? participant.runId : input.requestId
      ? `twr_${digest([userId, workflowId, input.requestId]).slice(0, 28)}`
      : newId("twr");
    return this.db.transaction(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      const existing = await this.findRun(userId, workflowId, runId);
      if (existing) {
        if (existing.goal !== input.goal) throw new HubError("teamwork_request_conflict", 409);
        return { run: existing };
      }
      if (participant) {
        if (!this.localKey || executionWorkflowId(this.localKey, participant.originKey, participant.workflowId) !== workflowId)
          throw new HubError("teamwork_run_mismatch", 409);
        if (await this.db.get("SELECT 1 FROM teamwork_runs WHERE id=?", [runId])) throw new HubError("teamwork_run_mismatch", 409);
        await this.requireNoActiveRun(userId, workflowId);
        if (participant.originKey !== this.localKey) {
          const now = Date.now();
          await this.db.run(
            `INSERT INTO teamwork_workflows(id,owner_id,revision,config_json,created_at,updated_at) VALUES(?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,config_json=excluded.config_json,updated_at=excluded.updated_at
             WHERE owner_id=excluded.owner_id`,
            [workflowId, userId, participant.revision, JSON.stringify(participant.config), now, now]);
        }
      }
      const row = await this.findRow(userId, workflowId);
      if (participant && networkCanonical(JSON.parse(row.config_json)) !== networkCanonical(participant.config))
        throw new HubError("teamwork_conflict", 409);
      if (input.revision && row.revision !== input.revision) throw new HubError("teamwork_conflict", 409);
      const workflow = this.workflowFromRow(row);
      if (teamworkUnboundedCycles(workflow).length) throw new HubError("teamwork_unbounded_cycle", 400);
      if (workflow.nodes.length === 0) throw new HubError("teamwork_empty_workflow", 400);
      if (workflow.triggerMode === "watch") throw new HubError("teamwork_watch_requires_app", 409);
      await this.requireNoActiveRun(userId, workflowId, runId);
      const run: TeamworkRun = {
        id: runId,
        workflowId,
        goal: input.goal,
        triggerMode: workflow.triggerMode,
        questionPolicy: workflow.questionPolicy,
        status: "running",
        startedAt: Date.now(),
        nodeStates: Object.fromEntries(workflow.nodes.map(node => [node.id, { status: "idle", roundsCompleted: 0 }])),
        edgeStates: Object.fromEntries(workflow.edges.map(edge => [edge.id, { status: "idle", transfers: 0 }])),
        resolvedQuestions: [],
      };
      await this.writeRun(userId, run, true);
      if (participant && this.localKey) {
        for (const key of new Set(workflow.nodes.map(node => node.hostPublicKey))) {
          if (key !== this.localKey) await registerTeamworkParticipant(this.db, { sourceKey: this.localKey, scopeId: runId }, key, runId);
        }
      }
      return { run, workflow };
    });
  }

  claimRetry(userId: string, workflowId: string, runId: string, raw: unknown, validate?: TransactionGuard): Promise<TeamworkRun> {
    const input = teamworkClaimRetrySchema.parse(raw);
    return this.db.transaction(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      const row = await this.findRow(userId, workflowId);
      if (row.revision !== input.revision) throw new HubError("teamwork_conflict", 409);
      const run = await this.findRun(userId, workflowId, runId);
      if (!run) throw new HubError("teamwork_run_not_found", 404);
      const node = run.nodeStates[input.nodeId];
      const workflow = this.workflowFromRow(row);
      if (teamworkUnboundedCycles(workflow).length) throw new HubError("teamwork_unbounded_cycle", 400);
      if (node?.error === "node_host_disconnected") {
        const changed = await this.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [editedRoutesKey(workflowId)]);
        if (changed && JSON.parse(changed.value).includes(run.id)) throw new HubError("teamwork_conflict", 409);
      }
      const retryable = node?.error === "node_host_disconnected"
        ? teamworkContinuation(workflow, run, input.nodeId) === "continue" : node?.status === "failed";
      if (run.status !== "failed" || run.snapshotSequence !== input.expectedSequence || !retryable ||
        !workflow.nodes.some(value => value.id === input.nodeId)) throw new HubError("teamwork_retry_conflict", 409);
      await this.requireNoActiveRun(userId, workflowId);
      const claimed: TeamworkRun = {
        ...run,
        status: "running",
        cancellationAttempt: input.claimId,
        finishedAt: undefined,
        error: undefined,
        snapshotSequence: (run.snapshotSequence ?? 0) + 1,
      };
      await this.writeRun(userId, claimed, false, input.claimId);
      return claimed;
    });
  }

  stopRun(userId: string, workflowId: string, runId: string, validate?: TransactionGuard, attempt?: string): Promise<TeamworkRun> {
    return this.db.transaction(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      await this.findRow(userId, workflowId);
      const run = await this.findRun(userId, workflowId, runId);
      if (!run) throw new HubError("teamwork_run_not_found", 404);
      if (attempt !== run.cancellationAttempt) throw new HubError("teamwork_stop_stale", 409);
      if (run.status !== "running" && run.status !== "watching") return run;
      const stopped = {
        ...settleStoppedTeamworkRun(run, Date.now()),
        snapshotSequence: (run.snapshotSequence ?? 0) + 1,
      };
      await this.writeRun(userId, stopped);
      return stopped;
    });
  }

  registerParticipant(userId: string, workflowId: string, runId: string, attempt: string | undefined, targetKey: string, validate: TransactionGuard) {
    return this.db.transaction(async () => {
      await validate();
      await this.store.requireOwner(userId);
      const run = await this.findRun(userId, workflowId, runId);
      if (!this.localKey || !run || run.cancellationAttempt !== attempt || !["running", "watching"].includes(run.status)) {
        throw new HubError("teamwork_stopped", 409);
      }
      const scopeId = attempt ?? runId;
      if (targetKey !== this.localKey) await registerTeamworkParticipant(this.db, { sourceKey: this.localKey, scopeId }, targetKey, scopeId);
    });
  }

  saveRun(userId: string, workflowId: string, raw: unknown, validate?: TransactionGuard, checkpoint?: string): Promise<TeamworkRun> {
    const { run, retryClaimId } = teamworkSaveRunSchema.parse(raw);
    if (run.workflowId !== workflowId) throw new HubError("teamwork_run_mismatch", 400);
    return this.db.transaction(async () => {
      await validate?.();
      await this.store.requireOwner(userId);
      const row = await this.findRow(userId, workflowId);
      const existing = await this.db.get<RunRow>(
        "SELECT * FROM teamwork_runs WHERE id=?",
        [run.id],
      );
      if (existing && (existing.workflow_id !== workflowId || existing.owner_id !== userId)) {
        throw new HubError("teamwork_run_mismatch", 409);
      }
      if (existing) {
        const previous = teamworkRunSchema.parse(JSON.parse(existing.run_json));
        if (existing.headless && run.id.startsWith("twp_") && !checkpoint && !existing.retry_claim_id) return previous;
        if ((existing.retry_claim_id ?? undefined) !== retryClaimId) return previous;
        // The claim record owns the attempt identity, including old clients
        // whose snapshots do not carry it.
        run.cancellationAttempt = previous.cancellationAttempt;
        // A failed run may be repaired in-place by retrying an App node.
        const regressesStatus = previous.status === "stopped"
          || (previous.status === "completed" && run.status !== "completed")
          || (previous.status === "failed" && run.status !== "failed" && run.status !== "completed")
          || ((previous.status === "running" || previous.status === "watching") && run.status === "idle");
        const olderSequence = previous.snapshotSequence !== undefined
          && (run.snapshotSequence ?? 0) <= previous.snapshotSequence;
        const olderSettlement = run.snapshotSequence === undefined && previous.finishedAt !== undefined
          && run.finishedAt !== undefined && run.finishedAt < previous.finishedAt;
        if (regressesStatus || olderSequence || olderSettlement) return previous;
      }
      if (!existing && retryClaimId) throw new HubError("teamwork_retry_conflict", 409);
      const active = run.status === "running" || run.status === "watching";
      if (active) {
        if (!existing && teamworkUnboundedCycles(this.workflowFromRow(row)).length) {
          throw new HubError("teamwork_unbounded_cycle", 400);
        }
        await this.requireNoActiveRun(userId, workflowId, run.id);
      }
      await this.writeRun(userId, run, false, active ? retryClaimId : undefined);
      if (checkpoint) {
        if (!active && this.localKey) {
          // The terminal snapshot may become visible just before shutdown. Retire
          // local authority and remember every peer acknowledgement still owed
          // in this same commit, without retaining the graph or any step output.
          await this.db.run(`INSERT OR IGNORE INTO teamwork_pending_seals(run_id,target_key)
            SELECT p.run_id,t.target_key FROM teamwork_plans p JOIN teamwork_participants t
              ON t.source_key=p.coordinator AND t.scope_id=p.run_id AND t.target_scope=p.run_id
            WHERE p.run_id=? AND p.coordinator=? AND p.sealed=0`, [run.id, this.localKey]);
          await sealTeamworkPlan(this.db, { sourceKey: this.localKey, scopeId: run.id });
        } else {
          await this.db.run("UPDATE teamwork_plans SET checkpoint=?, touched=? WHERE run_id=? AND sealed=0",
            [checkpoint, Date.now(), run.id]);
        }
      }
      return run;
    });
  }

  private async requireNoActiveRun(userId: string, workflowId: string, runId = ""): Promise<void> {
    const active = await this.db.get(
      "SELECT 1 FROM teamwork_runs WHERE owner_id=? AND workflow_id=? AND id<>? AND status IN ('running','watching') LIMIT 1",
      [userId, workflowId, runId],
    );
    if (active) throw new HubError("teamwork_active_run", 409);
  }

  interruptHeadlessRuns(): Promise<void> {
    return this.db.transaction(async () => {
      const rows = await this.db.all<RunRow>(
        "SELECT * FROM teamwork_runs WHERE status='running' AND retry_claim_id IS NULL AND (headless=1 OR headless IS NULL)",
      );
      for (const row of rows) {
        // Legacy Hub IDs used a 28- or 32-digit hex suffix; legacy App IDs used 20.
        if (row.headless === null && !/^twr_(?:[a-f0-9]{28}|[a-f0-9]{32})$/.test(row.id)) continue;
        // Prepared runs restore their graph and immutable step receipts after listeners start.
        if (this.localKey && row.headless && row.id.startsWith("twp_") && await this.db.get(
          "SELECT 1 FROM teamwork_plans WHERE run_id=? AND sealed=0 AND coordinator=? AND owner_id=?",
          [row.id, this.localKey, row.owner_id])) continue;
        await this.interruptRow(row);
      }
    });
  }

  /** Never let one unreadable plan prevent unrelated work or the Host from starting. */
  interruptParticipant(runId: string): Promise<boolean> {
    return this.db.transaction(async () => {
      const row = await this.db.get<RunRow>(
        "SELECT * FROM teamwork_runs WHERE id=? AND status='running' AND headless=1 AND retry_claim_id IS NULL", [runId]);
      if (!row || !this.localKey || !row.id.startsWith("twp_")) return false;
      await this.interruptRow(row);
      await sealTeamworkPlan(this.db, { sourceKey: this.localKey, scopeId: runId });
      return true;
    });
  }

  private async interruptRow(row: RunRow) {
    let run: TeamworkRun;
    try {
      run = teamworkRunSchema.parse(JSON.parse(row.run_json));
      if (run.id !== row.id || run.workflowId !== row.workflow_id) throw new Error("teamwork_run_mismatch");
    } catch {
      // Preserve the indexed identity. Never dispatch from a malformed snapshot.
      run = { id: row.id, workflowId: row.workflow_id, goal: "", triggerMode: "manual", questionPolicy: "pause_branch",
        status: "failed", startedAt: row.started_at, nodeStates: {}, edgeStates: {}, resolvedQuestions: [] };
    }
    run.snapshotSequence = (run.snapshotSequence ?? 0) + 1;
    const finishedAt = Date.now();
    const error = "teamwork_hub_interrupted";
    run.status = "failed";
    run.finishedAt = finishedAt;
    run.error = error;
    for (const node of Object.values(run.nodeStates)) {
      if (!["running", "queued", "disconnected", "blocked"].includes(node.status)) continue;
      node.status = "failed";
      node.finishedAt = finishedAt;
      node.error = error;
      delete node.pendingApproval;
    }
    for (const edge of Object.values(run.edgeStates)) {
      if (edge.status !== "running" && edge.status !== "disconnected") continue;
      edge.status = "failed";
      edge.error = error;
    }
    await this.writeRun(row.owner_id, run, true);
  }

  private async writeRun(userId: string, run: TeamworkRun, headless = false, retryClaimId?: string): Promise<void> {
    if (run.status === "stopped" && this.localKey) {
      await this.db.run("INSERT OR IGNORE INTO teamwork_stops(source_key,scope_id) VALUES(?,?)", [this.localKey, run.cancellationAttempt ?? run.id]);
    }
    await this.db.run(
      `INSERT INTO teamwork_runs(id,workflow_id,owner_id,status,run_json,started_at,finished_at,headless,retry_claim_id)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         status=excluded.status,run_json=excluded.run_json,finished_at=excluded.finished_at,
         headless=COALESCE(teamwork_runs.headless, excluded.headless), retry_claim_id=excluded.retry_claim_id`,
      [run.id, run.workflowId, userId, run.status, JSON.stringify(run), run.startedAt, run.finishedAt ?? null, headless ? 1 : 0, retryClaimId ?? null],
    );
    await this.db.run("UPDATE teamwork_workflows SET updated_at=? WHERE id=? AND owner_id=?", [
      Date.now(), run.workflowId, userId,
    ]);
    await this.db.run(
      `DELETE FROM teamwork_runs
       WHERE workflow_id=? AND owner_id=? AND status NOT IN ('running','watching') AND id NOT IN (
         SELECT id FROM teamwork_runs WHERE workflow_id=? AND owner_id=? AND status NOT IN ('running','watching')
         ORDER BY started_at DESC, id DESC LIMIT ?
       )`,
      [run.workflowId, userId, run.workflowId, userId, RUN_RETENTION],
    );
  }

  private async findRun(userId: string, workflowId: string, runId: string): Promise<TeamworkRun | undefined> {
    const row = await this.db.get<{ run_json: string }>(
      "SELECT run_json FROM teamwork_runs WHERE id=? AND workflow_id=? AND owner_id=?",
      [runId, workflowId, userId],
    );
    return row && teamworkRunSchema.parse(JSON.parse(row.run_json));
  }

  private async findRow(userId: string, id: string): Promise<WorkflowRow> {
    const row = await this.db.get<WorkflowRow>(
      "SELECT * FROM teamwork_workflows WHERE id=? AND owner_id=?",
      [id, userId],
    );
    if (!row) throw new HubError("teamwork_not_found", 404);
    return row;
  }

  private workflowFromRow(row: WorkflowRow): TeamworkWorkflow {
    const config = teamworkDraftConfigSchema.parse(JSON.parse(row.config_json));
    return { ...config, id: row.id, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  private async toWorkflow(row: WorkflowRow): Promise<TeamworkWorkflow> {
    const latest = await this.db.get<RunRow>(
      "SELECT * FROM teamwork_runs WHERE workflow_id=? AND owner_id=? ORDER BY started_at DESC, id DESC LIMIT 1",
      [row.id, row.owner_id],
    );
    return {
      ...this.workflowFromRow(row),
      ...(latest ? { latestRun: teamworkRunSchema.parse(JSON.parse(latest.run_json)) } : {}),
    };
  }
}
