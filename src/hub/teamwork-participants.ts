import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { CHUNK_BYTES, idSchema, textSchema } from "../client-protocol/index.js";
import { type BotPassport, signedBotPassportSchema } from "../client-protocol/bot-messages.js";
import { groupDiscussionPeerFileResponseSchema, groupDiscussionPeerFilesSchema } from "../client-protocol/group-discussion-peer.js";
import { networkCanonical } from "../client-protocol/private-network.js";
import { TEAMWORK_HANDOFF_ATTACHMENT_LIMIT, TEAMWORK_HANDOFF_PATH, teamworkTransferBatches } from "../client-protocol/teamwork-handoff.js";
import {
  teamworkCoordinator, teamworkParticipantId, teamworkParticipantLookup, teamworkParticipantRequest,
  type TeamworkParticipantRequest,
} from "../client-protocol/teamwork-participant.js";
import {
  composeTeamworkNodePrompt, teamworkDependencies, teamworkDependenciesReady, teamworkPendingApprovalSchema,
  teamworkRunSchema, teamworkTextReplyInputSchema, type TeamworkNode, type TeamworkWorkflow, type TeamworkRun,
} from "../client-protocol/teamwork.js";
import { hashSecret } from "./auth.js";
import type { BotMessages } from "./bot-messages.js";
import { discussionFileDescriptors, readDiscussionFile, receiveDiscussionFiles } from "./group-discussion-files.js";
import { HubError, type HubStore, type TransactionGuard } from "./store.js";
import { executionWorkflowId, type HubTeamworkWorkflows } from "./teamwork.js";
import type { HubTeamworkRunner, ParticipantExecution, ParticipantStep } from "./teamwork-runner.js";
import { requireTeamworkWorkOpen, sealTeamworkPlan } from "./teamwork-stop.js";

// A signed peer can request only a named step or a named edge in a plan
// independently submitted by an owner on this Host. No peer sends prompt
// text, arbitrary file paths, device tokens or answers on the owner's behalf.
// Limit abandoned preparations. Active coordinators renew their peers even
// during long owner approvals or when a different branch is still working.
const PLAN_IDLE_MS = 7 * 86_400_000;
const round = z.number().int().min(1).max(12);
const stepSchema = z.object({
  nodeId: idSchema, round,
  upstream: z.array(z.object({ edgeId: idSchema, round, execution: round }).strict()).max(96),
}).strict();
const checkpointSchema = z.object({
  deliveries: z.array(z.tuple([idSchema, z.object({ round, execution: round }).strict()])),
  merges: z.array(z.tuple([idSchema, z.array(idSchema)])),
  frontier: z.array(z.tuple([idSchema, z.object({ triggers: z.array(idSchema), upstream: stepSchema.shape.upstream.optional() }).strict()])),
}).strict();
const edgeRef = z.object({ edgeId: idSchema, execution: round, conversationId: idSchema, targetRound: round }).strict();
const peerRequest = z.object({
  runId: teamworkParticipantId, digest: z.string().length(64),
  op: z.discriminatedUnion("action", [
    z.object({ action: z.literal("step"), step: stepSchema }).strict(),
    edgeRef.extend({ action: z.literal("output") }),
    edgeRef.extend({ action: z.literal("file"), fileId: idSchema, index: z.number().int().min(0).max(Math.floor(Number.MAX_SAFE_INTEGER / CHUNK_BYTES)) }),
    z.object({ action: z.literal("seal") }).strict(),
    z.object({ action: z.literal("renew") }).strict(),
  ]),
}).strict();
type Op = z.infer<typeof peerRequest>["op"];
const receiptSchema = z.object({
  status: z.enum(["running", "waiting", "completed", "failed"]),
  conversationId: idSchema.optional(), conversationTitle: z.string().max(256).optional(),
  lastInputClientMsgId: idSchema.optional(), lastInputMessageId: idSchema.optional(),
  pendingApproval: teamworkPendingApprovalSchema.optional(),
  output: z.string().max(48_000).optional(), messageId: idSchema.optional(),
  files: groupDiscussionPeerFilesSchema.optional(), error: z.string().max(256).optional(),
}).strict();
type Receipt = z.infer<typeof receiptSchema>;
type Plan = TeamworkParticipantRequest & { userId: string; coordinator: string; digest: string };
type PlanRow = { owner_id: string; device_id: string; coordinator: string; plan_json: string; digest: string; sealed: number };
const control = teamworkParticipantLookup.extend({ runId: teamworkParticipantId, input: z.unknown() });
const messageKey = (runId: string, nodeId: string, execution: number) =>
  `twmsg_${hashSecret(JSON.stringify([runId, nodeId, execution]))}`;
const externalRun = (run: TeamworkRun, workflowId: string) => ({ ...run, workflowId });
const edgeDigest = (plan: Plan, ref: z.infer<typeof edgeRef>) =>
  hashSecret(networkCanonical(["teamwork.edge.v1", plan.digest, edgeRef.parse(ref)]));
const work = (plan: Plan) => ({ sourceKey: plan.coordinator, scopeId: plan.runId });
const unreachable = (error: unknown) => error instanceof HubError && error.code === "teamwork_peer_unreachable";

export class HubTeamworkParticipants {
  private readonly pending = new Map<string, AbortController>();
  // A resume can only shorten an existing coordinator wait. Never construct a
  // command, open a new run or dispatch a second input from an owner click.
  private readonly waits = new Map<string, AbortController>();
  private readonly closing = new AbortController();
  private sealTimer?: NodeJS.Timeout;
  private flushingSeals = false;
  private moreSeals = false;
  constructor(
    private readonly store: HubStore,
    private readonly workflows: HubTeamworkWorkflows,
    private readonly runner: HubTeamworkRunner,
    private readonly bots: BotMessages,
    private readonly hooks: {
      request: (key: string, request: unknown, signal: AbortSignal) => Promise<unknown>;
      track: (task: Promise<void>) => void;
      dispatch: (botId: string) => void;
      pollMs?: number;
    },
  ) {}
  private get key() { return this.bots.auth.publicKey; }
  private get db() { return this.store.db; }
  close() {
    this.closing.abort();
    clearTimeout(this.sealTimer);
    for (const controller of this.pending.values()) controller.abort();
  }

  async detail(userId: string, raw: unknown, guard: TransactionGuard) {
    const { originKey, workflowId } = teamworkParticipantLookup.parse(raw);
    try {
      const detail = await this.workflows.detail(userId, executionWorkflowId(this.key, originKey, workflowId), guard);
      const { latestRun } = detail.workflow;
      return { detail: {
        workflow: { ...detail.workflow, id: workflowId, latestRun: latestRun && externalRun(latestRun, workflowId) },
        runs: detail.runs.map(run => externalRun(run, workflowId)),
      } };
    } catch (error) {
      if (error instanceof HubError && error.code === "teamwork_not_found") return {};
      throw error;
    }
  }

  async owner(userId: string, deviceId: string, action: string, raw: unknown, guard: TransactionGuard) {
    if (action === "reply" || action === "stop" || action === "resume") {
      const { originKey, workflowId, runId, input } = control.parse(raw);
      const id = executionWorkflowId(this.key, originKey, workflowId);
      if (action === "stop") return externalRun(await this.runner.stop(userId, id, runId, input, guard), workflowId);
      const plan = await this.db.serial(async () => {
        await guard();
        return this.load(runId);
      });
      if (plan.userId !== userId || originKey !== plan.originKey || workflowId !== plan.workflowId)
        throw new HubError("teamwork_run_mismatch", 409);
      if (action === "resume") {
        const step = z.object({ nodeId: idSchema, round }).strict().parse(input);
        const wake = this.waits.get(JSON.stringify([plan.runId, step.nodeId, step.round]));
        if (plan.coordinator !== this.key || !wake || wake.signal.aborted) throw new HubError("teamwork_retry_conflict", 409);
        wake.abort();
        return { ok: true };
      }
      await this.runner.answerTextQuestion(userId, workflowId, runId, teamworkTextReplyInputSchema.parse(input));
      return { ok: true };
    }
    const input = teamworkParticipantRequest.parse(raw);
    const coordinator = teamworkCoordinator(input.config);
    const local = input.config.nodes.filter(node => node.hostPublicKey === this.key);
    if (!coordinator || !local.length || (action === "start") !== (this.key === coordinator)
      || input.config.triggerMode !== "manual" || input.config.questionPolicy === "upstream_resolve"
      || input.workflowId.startsWith("twx_")) throw new HubError("teamwork_invalid_participant", 409);
    const digest = hashSecret(networkCanonical(input));
    const plan: Plan = { ...input, userId, coordinator, digest };
    await this.db.transaction(async () => {
      await guard();
      await this.store.requireOwner(userId);
      const old = await this.db.get<PlanRow>("SELECT * FROM teamwork_plans WHERE run_id=?", [input.runId]);
      if (old) {
        if (old.digest !== digest || old.owner_id !== userId || old.device_id !== deviceId)
          throw new HubError("teamwork_request_conflict", 409);
        // An acknowledgement may have been lost after a fast completion.
        // Repeated prepare never reopens a sealed plan. Start can only read its existing run.
        if (old.sealed && action === "start" && !await this.db.get(
          "SELECT 1 FROM teamwork_runs WHERE id=? AND owner_id=?", [input.runId, userId])) {
          throw new HubError("teamwork_consent_expired", 409);
        }
        return;
      }
      await this.bots.network.requireMessagePeerInTransaction(coordinator);
      for (const node of local) {
        const bot = await this.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL AND role!='worker'", [node.botId]);
        if (!bot) throw new HubError("bot_not_found", 404);
        if (node.kind === "conversation") await this.target(userId, node, node.conversationId);
      }
      const now = Date.now();
      await this.db.run(`DELETE FROM teamwork_plans WHERE touched<? AND NOT EXISTS
        (SELECT 1 FROM teamwork_runs WHERE id=run_id AND headless=1 AND status='running')`, [now - PLAN_IDLE_MS]);
      await this.db.run(`INSERT INTO teamwork_plans(run_id,owner_id,device_id,coordinator,plan_json,digest,touched)
         VALUES(?,?,?,?,?,?,?)`, [input.runId, userId, deviceId, coordinator, JSON.stringify(input), digest, now]);
    });
    if (action === "prepare") return { ok: true };
    const id = executionWorkflowId(this.key, input.originKey, input.workflowId);
    try {
      const run = await this.runner.start(userId, id, { goal: input.goal, revision: input.revision }, guard, this.execution(plan));
      return externalRun(run, input.workflowId);
    } catch (error) {
      // Never seal an accepted run if the error only affected its acknowledgement.
      const admitted = await this.db.serial(() => this.db.get("SELECT 1 FROM teamwork_runs WHERE id=?", [plan.runId]));
      if (!admitted) this.hooks.track(this.finish(plan));
      throw error;
    }
  }

  private execution(plan: Plan): ParticipantExecution {
    return {
      plan,
      perform: (step, update, signal) => this.perform(plan, step, update, signal),
      finish: async () => this.scheduleSeals(),
      renew: signal => {
        const peers = new Set(plan.config.nodes.map(node => node.hostPublicKey));
        peers.delete(this.key);
        for (const key of peers) {
          void this.call(plan, key, { action: "renew" }, signal).catch(() => undefined);
        }
      },
    };
  }

  async resume() {
    this.scheduleSeals();
    const rows = await this.db.serial(() => this.db.all<PlanRow & { run_id: string; workflow_id: string; run_json: string; checkpoint: string | null }>(
      `SELECT p.*, r.run_json, r.workflow_id FROM teamwork_plans p JOIN teamwork_runs r ON r.id=p.run_id AND r.owner_id=p.owner_id
       WHERE p.coordinator=? AND r.status='running' AND r.headless=1 AND r.retry_claim_id IS NULL AND p.sealed=0`, [this.key]));
    for (const row of rows) {
      try {
        const run = teamworkRunSchema.parse(JSON.parse(row.run_json));
        const input = teamworkParticipantRequest.parse(JSON.parse(row.plan_json));
        if (run.workflowId !== row.workflow_id || run.id !== row.run_id || run.id !== input.runId || run.status !== "running"
          || run.workflowId !== executionWorkflowId(this.key, input.originKey, input.workflowId)
          || hashSecret(networkCanonical(input)) !== row.digest || teamworkCoordinator(input.config) !== this.key) {
          throw new Error("teamwork_run_mismatch");
        }
        const plan = { ...input, userId: row.owner_id, coordinator: row.coordinator, digest: row.digest };
        const execution = this.execution(plan);
        if (row.checkpoint !== null) {
          execution.checkpoint = checkpointSchema.parse(JSON.parse(row.checkpoint));
          for (const [nodeId, state] of execution.checkpoint.frontier) {
            if (!run.nodeStates[nodeId] || state.triggers.some(id => !run.edgeStates[id])) throw new Error("teamwork_step_invalid");
          }
        } else if (run.snapshotSequence) throw new Error("teamwork_step_missing");
        // Use the admitted graph, never a later edit to the saved workflow.
        this.runner.launch(plan.userId, { ...structuredClone(input.config), revision: input.revision, id: run.workflowId,
          createdAt: run.startedAt, updatedAt: run.startedAt }, run, execution);
      } catch {
        // Polling another Host must not block startup, even on this failure path.
        if (await this.workflows.interruptParticipant(row.run_id)) {
          this.hooks.track(this.runner.cancelParticipant(row.run_id));
        }
      }
    }
  }

  private async target(userId: string, node: TeamworkNode, conversationId?: string) {
    if (!conversationId || !await this.db.get(`SELECT 1 FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id
      WHERE c.id=? AND c.owner_id=? AND c.archived=0 AND m.member_type='bot' AND m.member_id=?`,
    [conversationId, userId, node.botId])) throw new HubError("teamwork_target_changed", 409);
  }

  // All validation callbacks run in the same queue as message admission.
  private async validate(plan: Plan) {
    await this.store.requireOwner(plan.userId);
    if (!await this.db.get(`SELECT 1 FROM teamwork_plans p JOIN devices d ON d.id=p.device_id AND d.user_id=p.owner_id
      WHERE p.run_id=? AND p.digest=? AND p.sealed=0 AND d.revoked=0 AND (p.coordinator=? OR p.touched>=?)`,
      [plan.runId, plan.digest, this.key, Date.now() - PLAN_IDLE_MS])) {
      throw new HubError("teamwork_consent_expired", 403);
    }
    await this.bots.network.requireMessagePeerInTransaction(plan.coordinator);
    await requireTeamworkWorkOpen(this.db, work(plan));
  }

  private async load(runId: string): Promise<Plan> {
    const row = await this.db.get<PlanRow>("SELECT * FROM teamwork_plans WHERE run_id=?", [runId]);
    if (!row || row.sealed) throw new HubError("teamwork_plan_missing", 409);
    const plan = { ...teamworkParticipantRequest.parse(JSON.parse(row.plan_json)), userId: row.owner_id,
      coordinator: row.coordinator, digest: row.digest };
    await this.validate(plan);
    return plan;
  }

  // A seal is idempotent and cannot launch work. Keep at most one bounded
  // batch in flight. A slow or sleeping peer must not delay Host startup.
  private scheduleSeals(delay = 0) {
    if (this.closing.signal.aborted) return;
    if (this.flushingSeals) { this.moreSeals = true; return; }
    clearTimeout(this.sealTimer);
    this.sealTimer = setTimeout(() => {
      this.flushingSeals = true;
      this.moreSeals = false;
      let next: number | undefined = 30_000;
      this.hooks.track(this.flushSeals().then(ms => { next = ms; }).finally(() => {
        this.flushingSeals = false;
        if (this.moreSeals) this.scheduleSeals();
        else if (next !== undefined) this.scheduleSeals(next);
      }));
    }, delay).unref();
  }

  private async flushSeals(): Promise<number | undefined> {
    const now = Date.now();
    const rows = await this.db.serial(() => this.db.all<{
      run_id: string; digest: string; target_key: string; attempts: number;
    }>(`SELECT s.run_id,p.digest,s.target_key,s.attempts FROM teamwork_pending_seals s
        JOIN teamwork_plans p ON p.run_id=s.run_id
        WHERE p.coordinator=? AND p.sealed=1 AND p.touched>=? AND s.retry_at<=?
        ORDER BY s.retry_at LIMIT 8`, [this.key, now - PLAN_IDLE_MS, now]));
    await Promise.all(rows.map(async row => {
      const { run_id: runId, digest, target_key: target } = row;
      const signal = this.closing.signal;
      if (signal.aborted) return;
      try {
        const response = await this.hooks.request(target, { runId, digest, op: { action: "seal" } }, signal);
        z.object({ ok: z.literal(true) }).parse(response);
      } catch {
        if (signal.aborted) return;
        const delay = Math.min(300_000, 2_000 * 2 ** Math.min(row.attempts, 8));
        await this.db.serial(() => this.db.run(
          "UPDATE teamwork_pending_seals SET attempts=attempts+1,retry_at=? WHERE run_id=? AND target_key=?",
          [Date.now() + delay, runId, target]));
        return;
      }
      await this.db.serial(() => this.db.run("DELETE FROM teamwork_pending_seals WHERE run_id=? AND target_key=?", [runId, target]));
    }));
    const next = await this.db.serial(() => this.db.get<{ retry_at: number }>(
      `SELECT s.retry_at FROM teamwork_pending_seals s JOIN teamwork_plans p ON p.run_id=s.run_id
       WHERE p.coordinator=? AND p.sealed=1 AND p.touched>=? ORDER BY s.retry_at LIMIT 1`,
      [this.key, Date.now() - PLAN_IDLE_MS]));
    return next && Math.max(0, next.retry_at - Date.now());
  }

  private async finish(plan: Plan) {
    const done = new Set(plan.config.nodes.map(n => n.hostPublicKey));
    await Promise.allSettled([...done].map(key => this.call(plan, key, { action: "seal" }, this.closing.signal)));
  }

  private call(plan: Plan, key: string, op: Op, signal: AbortSignal) {
    signal.throwIfAborted();
    const request = { runId: plan.runId, digest: plan.digest, op };
    return key === this.key ? this.receive(this.key, request) : this.hooks.request(key, request, signal);
  }

  async receive(source: string, raw: unknown): Promise<unknown> {
    const { runId, digest, op } = peerRequest.parse(raw);
    if (op.action === "seal") {
      // Retiring authority is safe after device revocation. A peer still has
      // to prove the coordinator identity and exact plan digest.
      await this.db.transaction(async () => {
        if (!await this.db.get("SELECT 1 FROM teamwork_plans WHERE run_id=? AND digest=? AND coordinator=?",
          [runId, digest, source])) throw new HubError("teamwork_plan_mismatch", 403);
        await sealTeamworkPlan(this.db, { scopeId: runId, sourceKey: source });
      });
      return { ok: true };
    }
    const plan = await this.db.serial(() => this.load(runId));
    if (plan.digest !== digest) throw new HubError("teamwork_plan_mismatch", 403);
    if (op.action === "step" || op.action === "renew") {
      if (source !== plan.coordinator) throw new HubError("teamwork_invalid_coordinator", 403);
      if (op.action === "renew") {
        await this.db.serial(() => this.db.run("UPDATE teamwork_plans SET touched=? WHERE run_id=? AND sealed=0", [Date.now(), runId]));
        return { ok: true };
      }
      return this.step(plan, op.step);
    }
    const edge = plan.config.edges.find(e => e.id === op.edgeId);
    const from = plan.config.nodes.find(n => n.id === edge?.fromNodeId);
    const to = plan.config.nodes.find(n => n.id === edge?.toNodeId);
    if (!edge || !from || !to || from.hostPublicKey !== this.key || to.hostPublicKey !== source
      || to.kind === "conversation" && to.conversationId !== op.conversationId)
      throw new HubError("teamwork_edge_mismatch", 403);
    const receipt = await this.db.serial(() => this.readReceipt(runId, from.id, op.execution));
    if (receipt?.status !== "completed") throw new HubError("teamwork_output_missing", 409);
    if (op.action === "file") {
      const file = receipt.files?.find(file => file.id === op.fileId);
      if (!file) throw new HubError("teamwork_file_missing", 404);
      return readDiscussionFile(this.bots.attachments, plan.userId, file, op);
    }
    const { action: _, ...ref } = op;
    const proof = source === this.key ? undefined : await this.bots.attestTeamwork(plan.userId, {
      sourceBot: from.botId, targetKey: source, targetBot: to.botId, conversationId: op.conversationId,
      clientMsgId: messageKey(plan.runId, to.id, op.targetRound), digest: edgeDigest(plan, ref),
    }, () => this.validate(plan));
    return { output: receipt.output ?? "", files: receipt.files ?? [], proof };
  }

  private async readReceipt(run: string, node: string, execution: number) {
    const row = await this.db.get<{ receipt: string }>(
      "SELECT receipt FROM teamwork_steps WHERE run_id=? AND node_id=? AND round=?", [run, node, execution]);
    return row && receiptSchema.parse(JSON.parse(row.receipt));
  }

  private async step(plan: Plan, step: ParticipantStep): Promise<Receipt> {
    const node = plan.config.nodes.find(n => n.id === step.nodeId);
    const { entries, forwardIncoming, feedbackIds } = teamworkDependencies(plan.config.nodes, plan.config.edges);
    const sources = step.upstream.map(item => plan.config.edges.find(edge => edge.id === item.edgeId));
    const forward = forwardIncoming.get(step.nodeId) ?? [];
    if (!node || node.hostPublicKey !== this.key || sources.some(edge => edge?.toNodeId !== node.id)
      || new Set(sources).size !== sources.length
      || (!sources.length && (step.round !== 1 || !entries.includes(node)))
      || (sources.length && !sources.some(edge => edge && teamworkDependenciesReady(edge, forward, input => sources.includes(input))))
      || step.upstream.some((item, i) => item.round > item.execution
        || (feedbackIds.has(item.edgeId) && item.round > sources[i]!.maxRounds)))
      throw new HubError("teamwork_step_invalid", 403);
    const args = [plan.runId, step.nodeId, step.round] as const;
    const command = networkCanonical(step);
    const receipt = await this.db.transaction(async () => {
      await this.validate(plan);
      const prior = await this.db.get<{command: string; receipt: string}>(
        "SELECT command,receipt FROM teamwork_steps WHERE run_id=? AND node_id=? AND round=?", [...args]);
      if (prior) {
        if (prior.command !== command) throw new HubError("teamwork_step_conflict", 409);
        return receiptSchema.parse(JSON.parse(prior.receipt));
      }
      const initial: Receipt = { status: "running" };
      if (step.round > 1) {
        const last = await this.db.get<{command: string; receipt: string}>(
          "SELECT command,receipt FROM teamwork_steps WHERE run_id=? AND node_id=? AND round=?",
          [plan.runId, step.nodeId, step.round - 1]);
        if (!last) throw new HubError("teamwork_step_missing", 409);
        const previous = receiptSchema.parse(JSON.parse(last.receipt));
        const before = stepSchema.parse(JSON.parse(last.command));
        if (previous.status !== "completed" || !step.upstream.some(input =>
          input.execution > (before.upstream.find(other => other.edgeId === input.edgeId)?.execution ?? 0))) {
          throw new HubError("teamwork_step_invalid", 409);
        }
        initial.conversationId = previous.conversationId;
        initial.conversationTitle = previous.conversationTitle;
      }
      await this.db.run("INSERT INTO teamwork_steps VALUES(?,?,?,?,?)", [...args, command, JSON.stringify(initial)]);
      return initial;
    });
    const key = JSON.stringify(args);
    if (receipt.status === "completed" || receipt.status === "failed" || this.pending.has(key)) return receipt;
    const controller = new AbortController();
    this.pending.set(key, controller);
    const save = async (patch: Partial<Receipt>) => {
      Object.assign(receipt, patch);
      await this.db.serial(() => this.db.run("UPDATE teamwork_steps SET receipt=? WHERE run_id=? AND node_id=? AND round=?",
        [JSON.stringify(receiptSchema.parse(receipt)), ...args]));
    };
    this.hooks.track(this.execute(plan, node, step, receipt, save, controller.signal).catch(async error => {
      if (controller.signal.aborted) return;
      const code = error instanceof Error && /^[a-z_]{2,100}$/.test(error.message) ? error.message : "teamwork_node_failed";
      await save({ status: "failed", error: code, pendingApproval: undefined });
    }).finally(() => this.pending.delete(key)));
    return { ...receipt };
  }

  // A lost response may mean the peer has already admitted or completed this exact
  // step. Repeat only the keyed lookup with the immutable command.
  private async perform(plan: Plan, step: ParticipantStep, update: Parameters<ParticipantExecution["perform"]>[1],
    signal: AbortSignal) {
    const key = plan.config.nodes.find(n => n.id === step.nodeId)!.hostPublicKey;
    let backoff = 1000;
    let successfulPolls = 0;
    const waitKey = JSON.stringify([plan.runId, step.nodeId, step.round]);
    const pause = async (progress: Parameters<typeof update>[0]) => {
      const wake = new AbortController();
      this.waits.set(waitKey, wake);
      try {
        await update({ ...progress, waiting: true });
        await sleep(this.hooks.pollMs ?? backoff, undefined, { signal: AbortSignal.any([signal, wake.signal]) })
          .catch(error => { if (!wake.signal.aborted) throw error; });
      } finally {
        if (this.waits.get(waitKey) === wake) this.waits.delete(waitKey);
      }
    };
    for (;;) {
      signal.throwIfAborted();
      await this.db.serial(() => this.validate(plan));
      try {
        const receipt = receiptSchema.parse(await this.call(plan, key, { action: "step", step }, signal));
        backoff = ++successfulPolls < 6 ? 1000 : 3000;
        const { status, output, messageId, files: _files, error, ...progress } = receipt;
        if (status === "waiting") {
          await pause(progress);
          continue;
        }
        await update({ ...progress, waiting: false });
        if (status === "completed") return { output: output ?? "", messageId, localAttachmentIds: [] };
        if (status === "failed") throw new Error(error ?? "teamwork_node_failed");
      } catch (error) {
        signal.throwIfAborted();
        if (!unreachable(error)) throw error;
        successfulPolls = 0;
        backoff = Math.min(8_000, backoff * 2);
        await pause({});
        continue;
      }
      await sleep(this.hooks.pollMs ?? backoff, undefined, { signal });
    }
  }

  private async execute(plan: Plan, node: TeamworkNode, step: ParticipantStep, receipt: Receipt,
    save: (patch: Partial<Receipt>) => Promise<void>, signal: AbortSignal) {
    const { runId, userId, config, coordinator } = plan;
    const validate = async () => { signal.throwIfAborted(); await this.validate(plan); };
    const workflow: TeamworkWorkflow = { ...config, id: plan.workflowId, revision: plan.revision, createdAt: 0, updatedAt: 0 };
    const conversationId = receipt.conversationId ?? await this.runner.ensureLocalConversation(userId, workflow, node, signal, false);
    const clientMsgId = messageKey(runId, node.id, step.round);
    await save({ conversationId, conversationTitle: receipt.conversationTitle ?? node.conversationTitle });
    const teamworkTurn = config.questionPolicy === "auto_resolve"
      ? { runId, nodeId: node.id, goal: plan.goal.slice(0, 1000), policy: "auto_resolve" as const } : undefined;
    // Recover the commit/receipt gap after a Host restart. No re-upload or
    // new conversation allocation if the original input already exists.
    let messageId = receipt.lastInputMessageId ?? await this.db.serial(async () => {
      const row = await this.db.get<{id: string}>(`SELECT m.id FROM messages m JOIN teamwork_inputs t ON t.message_id=m.id
        WHERE m.client_msg_id=? AND m.author_id=? AND m.conversation_id=? AND t.bot_id=? AND t.scope_id=? AND t.source_key=?`,
      [clientMsgId, userId, conversationId, node.botId, runId, coordinator]);
      return row?.id;
    });
    let delay = 1000;
    while (!messageId) {
      await this.db.serial(validate);
      try {
        const proofs: BotPassport[] = [];
        const { feedbackIds } = teamworkDependencies(config.nodes, config.edges);
        const inputs = [];
        const attachments = new Set<string>();
        const transferred = new Set<string>();
        for (const incoming of step.upstream) {
          const edge = config.edges.find(e => e.id === incoming.edgeId)!;
          const fromNode = config.nodes.find(n => n.id === edge.fromNodeId)!;
          const ref = { edgeId: edge.id, execution: incoming.execution, conversationId, targetRound: step.round };
          const source = fromNode.hostPublicKey;
          const load = async () => {
            const reply = z.object({ output: z.string().max(48_000), files: groupDiscussionPeerFilesSchema,
              proof: signedBotPassportSchema.optional() }).parse(await this.call(plan, source, { ...ref, action: "output" }, signal));
            if (source !== this.key) {
              const { signed } = await this.bots.authorizePassport(reply.proof, "POST", TEAMWORK_HANDOFF_PATH);
              const p = signed.passport;
              if (p.sourceKey !== source || p.source.botId !== fromNode.botId || p.targetBot !== node.botId
                || p.conversation !== conversationId || p.source.requestId !== clientMsgId || p.digest !== edgeDigest(plan, ref))
                throw new HubError("teamwork_handoff_mismatch", 403);
              return { ...reply, passport: p };
            }
            return { ...reply, passport: undefined };
          };
          const result = await load();
          const files = result.files.filter(file => {
            const key = JSON.stringify([source, file.id]);
            if (transferred.has(key)) return false;
            transferred.add(key);
            return true;
          });
          if (transferred.size > TEAMWORK_HANDOFF_ATTACHMENT_LIMIT) throw new HubError("teamwork_attachment_limit_exceeded", 400);
          for (const batch of teamworkTransferBatches(files)) {
            await this.db.serial(validate);
            if (source === this.key) {
              for (const file of batch) attachments.add(await this.bots.attachments.copyToConversation(file.id, conversationId, userId));
            } else {
              const blocks = await receiveDiscussionFiles(this.bots.attachments, userId, conversationId, batch,
                validate, async (fileId, index) => {
                  const raw = await this.call(plan, source, { action: "file", ...ref, fileId, index }, signal);
                  return Buffer.from(groupDiscussionPeerFileResponseSchema.parse(raw).bytes, "base64");
                });
              for (const block of blocks) if ("attachmentId" in block) attachments.add(block.attachmentId);
            }
          }
          if (source !== this.key) proofs.push((files.length ? await load() : result).passport!);
          inputs.push({ fromNode, edge, output: result.output, round: incoming.round, feedback: feedbackIds.has(edge.id) });
        }
        const text = textSchema.parse(composeTeamworkNodePrompt({
          workflowName: config.name, runId, goal: plan.goal, node, questionPolicy: config.questionPolicy,
          nodes: config.nodes, edges: config.edges, upstreamInputs: inputs,
        }));
        // Reserving an ID before copying files made a failed transfer look
        // like a live turn. Persist it only at the actual dispatch boundary.
        if (!receipt.lastInputClientMsgId) await save({ lastInputClientMsgId: clientMsgId });
        const sent = await this.store.sendMessage(userId, {
          conversationId, clientMsgId, text, mentions: [node.botId], attachments: [...attachments],
          teamworkTurn, teamworkWork: work(plan), ...(!teamworkTurn ? { teamworkBackground: true as const } : {}),
          ...(proofs.length ? { botSource: proofs[0]!.source, previewUrl: null, teamworkHandoff: true as const } : {}),
        }, async () => {
          await validate();
          await this.target(userId, node, conversationId);
          for (const proof of proofs) await this.bots.requireParticipantGrant(proof, node.botId, conversationId);
        });
        messageId = sent.message.id;
        this.hooks.dispatch(node.botId);
      } catch (error) {
        if (!unreachable(error) && !(error instanceof HubError && error.code === "bot_message_passport_expired")) throw error;
        if (receipt.status !== "waiting") await save({ status: "waiting" });
        await sleep(this.hooks.pollMs ?? delay, undefined, { signal });
        delay = Math.min(8_000, delay * 2);
      }
    }
    await save({ status: "running", lastInputMessageId: messageId });
    const result = await this.runner.awaitLocalReply({
      userId, workflow, node, conversationId, runId, teamworkTurn, sourceKey: coordinator, messageId, validate, signal,
      onInputUpdated: patch => save(patch),
      onApproval: pendingApproval => receipt.pendingApproval?.messageId === pendingApproval?.messageId
        ? Promise.resolve() : save({ pendingApproval }),
    });
    const files = await this.db.serial(() => discussionFileDescriptors(this.store, conversationId, result.localAttachmentIds));
    await save({ status: "completed", output: result.output.slice(0, 48_000), messageId: result.messageId, files, pendingApproval: undefined });
  }
}
