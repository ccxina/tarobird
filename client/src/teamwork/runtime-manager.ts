import { emptyTeamworkCancellation, TEAMWORK_STOP_CAPABILITY } from "../../../src/client-protocol/teamwork-stop.js";
import { settleStoppedTeamworkRun, TEAMWORK_TEXT_REPLY_CAPABILITY, type TeamworkRun, type TeamworkWorkflow, type TeamworkWorkflowConfig } from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { HubHttpError } from "../http-error.js";
import { TeamworkOrchestrator, type TeamworkTextReplyAnswer } from "./orchestrator.js";
import { isParticipantRun } from "./participant.js";
import { TeamworkParticipants } from "./participant-runtime.js";
import {
  answerRemoteTeamworkTextQuestion,
  claimTeamworkRetry,
  claimTeamworkRun,
  isRemoteTeamwork,
  readRemoteTeamworkRun,
  readTeamworkDetail,
  saveTeamworkRun,
  stopRemoteTeamworkRun,
  teamworkStorageTarget,
  TeamworkLocalStorageError,
  updateTeamworkWorkflow,
  workflowConfig,
  type TeamworkStorageTarget,
} from "./storage.js";

function runKey(target: TeamworkStorageTarget, workflowId: string): string {
  return JSON.stringify([target.key, workflowId]);
}

type BindHandler = (before: TeamworkWorkflow, after: TeamworkWorkflow) => void;

type RunSession = {
  orchestrator: TeamworkOrchestrator;
  target: TeamworkStorageTarget;
  polling?: ReturnType<typeof setInterval>;
  retryClaimId?: string;
};

/** App-global persistent Teamwork runtime manager.
 * Keeps active runs and persistent Watch streams alive even when the user closes
 * the Team work canvas or clicks "Open conversation" to inspect a Bot in real time. */
class TeamworkRuntimeManager {
  private readonly sessions = new Map<string, RunSession>();
  private readonly runs = new Map<string, TeamworkRun>();
  private readonly runStorageFailures = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private hostsProvider: () => AdhdHost[] = () => [];
  private conversationBindHandlers = new Map<string, BindHandler>();
  private readonly pendingBindings = new Map<string, Promise<void>>();
  private readonly participants = new TeamworkParticipants(() => this.hostsProvider(), (target, run) => {
    const key = runKey(target, run.workflowId);
    const current = this.runs.get(key);
    if (this.sessions.has(key) || (current && (current.startedAt > run.startedAt
      || (current.id === run.id && current.cancellationAttempt !== run.cancellationAttempt)
      || (current.id === run.id && (current.snapshotSequence ?? 0) > (run.snapshotSequence ?? 0))))) return;
    void this.storeRun(target, run, false);
  });

  setHostsProvider(getHosts: () => AdhdHost[]): void {
    this.hostsProvider = getHosts;
  }

  registerBindHandler(
    target: TeamworkStorageTarget,
    workflowId: string,
    handler: BindHandler,
  ): () => void {
    const key = runKey(target, workflowId);
    this.conversationBindHandlers.set(key, handler);
    return () => {
      if (this.conversationBindHandlers.get(key) === handler) {
        this.conversationBindHandlers.delete(key);
      }
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.listeners.forEach(fn => fn());
  }

  getRun(target: TeamworkStorageTarget, workflowId: string): TeamworkRun | undefined {
    return target.key ? this.runs.get(runKey(target, workflowId)) : undefined;
  }

  hasRunStorageFailure(target: TeamworkStorageTarget, workflowId: string): boolean {
    return this.runStorageFailures.has(runKey(target, workflowId));
  }

  /** Answer a node paused on a plain-text question, in this App or on the Host that runs it. */
  async answerTextQuestion(target: TeamworkStorageTarget, workflowId: string, runId: string, nodeId: string, answer: TeamworkTextReplyAnswer,
    participant?: { workflow: TeamworkWorkflow; run: TeamworkRun; nodeHostKey: string },
  ): Promise<void> {
    const session = this.sessions.get(runKey(target, workflowId));
    if (session) {
      await session.orchestrator.answerTextQuestion(nodeId, answer);
      return;
    }
    if (participant && participant.workflow.id === workflowId && participant.run.id === runId && isParticipantRun(participant.run)) {
      await this.participants.reply(target, participant.workflow, participant.run, participant.nodeHostKey, { nodeId, ...answer });
      return;
    }
    if (!isRemoteTeamwork(target)) throw new Error("teamwork_text_reply_not_waiting");
    await answerRemoteTeamworkTextQuestion(workflowId, runId, { nodeId, ...answer }, target);
  }

  isRunning(target: TeamworkStorageTarget, workflowId: string): boolean {
    const run = this.getRun(target, workflowId);
    const session = this.sessions.get(runKey(target, workflowId));
    return !!session && (run?.status === "running" || run?.status === "watching" || session.orchestrator.retryInProgress);
  }

  readSavedDetail(target: TeamworkStorageTarget, workflow: TeamworkWorkflow) {
    return this.participants.read(target, workflow);
  }

  observeSavedDetail(target: TeamworkStorageTarget, workflow: TeamworkWorkflow) {
    return this.participants.observe(target, workflow);
  }

  watchParticipantRuns(): () => void {
    return this.participants.watch();
  }

  async startSaved(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, goal: string, onAdmitted?: () => void): Promise<TeamworkRun> {
    if (this.sessions.has(runKey(target, workflow.id))) throw new HubHttpError(409, "teamwork_active_run");
    const run = await this.participants.start(target, workflow, goal);
    if (run) {
      onAdmitted?.();
      return run;
    }
    return this.start(target, workflow.id, workflowConfig(workflow), goal, onAdmitted);
  }

  private async persistBoundConversation(
    target: TeamworkStorageTarget,
    workflowId: string,
    original: TeamworkWorkflow["nodes"][number],
    conversationId: string,
    title: string,
    isCurrent: () => boolean,
  ): Promise<void> {
    // Re-read once if an editor saved after we read the workflow revision.
    for (let attempt = 0; attempt < 2 && isCurrent(); attempt++) {
      try {
        const detail = await readTeamworkDetail(workflowId, target);
        if (!detail || !isCurrent()) return;
        const wf = detail.workflow;
        const node = wf.nodes.find(n => n.id === original.id);
        // A concurrent editor may have rebound or reassigned the node.
        if (!node || node.conversationId === conversationId || node.kind !== original.kind ||
          node.hostPublicKey !== original.hostPublicKey || node.botId !== original.botId ||
          node.conversationId !== original.conversationId || node.conversationTitle !== original.conversationTitle) return;
        const updated = await updateTeamworkWorkflow(wf.id, wf.revision, {
          ...workflowConfig(wf),
          nodes: wf.nodes.map(n => (n === node ? { ...n, conversationId, conversationTitle: title } : n)),
        }, target);
        if (isCurrent()) this.conversationBindHandlers.get(runKey(target, workflowId))?.(wf, updated);
        return;
      } catch (error) {
        if (!(error instanceof HubHttpError) || error.status !== 409) return;
      }
    }
  }

  private publishRun(target: TeamworkStorageTarget, run: TeamworkRun, sendToHub = true, retryClaimId?: string) {
    const key = runKey(target, run.workflowId);
    const prior = this.runs.get(key);
    const previousSequence = prior?.id === run.id ? prior.snapshotSequence : undefined;
    const snapshot = {
      ...structuredClone(run),
      snapshotSequence: Math.max(previousSequence ?? 0, run.snapshotSequence ?? 0) + 1,
    };
    return { snapshot, saved: this.storeRun(target, snapshot, sendToHub, retryClaimId) };
  }

  private storeRun(target: TeamworkStorageTarget, run: TeamworkRun, sendToHub: boolean, retryClaimId?: string): Promise<void> {
    const key = runKey(target, run.workflowId);
    this.runs.set(key, run);
    const saved = saveTeamworkRun(run.workflowId, run, target, sendToHub, retryClaimId).then(() => {
      if (this.runs.get(key) === run && this.runStorageFailures.delete(key)) this.emit();
    }, (error: unknown) => {
      if (this.runs.get(key) !== run || !(error instanceof TeamworkLocalStorageError) || this.runStorageFailures.has(key)) return;
      this.runStorageFailures.add(key);
      this.emit();
    });
    this.emit();
    return saved;
  }

  private beginSession(target: TeamworkStorageTarget, workflowId: string, workflow: TeamworkWorkflowConfig) {
    if (!target.key || (target.connection && teamworkStorageTarget(target.connection).key !== target.key)) {
      throw new Error("teamwork_owner_required");
    }
    const key = runKey(target, workflowId);
    if (this.sessions.has(key)) throw new Error("teamwork_active_run");
    const session: RunSession = { orchestrator: new TeamworkOrchestrator(), target };
    this.sessions.set(key, session);
    const isCurrent = () => this.sessions.get(key) === session;
    let initialSnapshot: TeamworkRun | undefined;
    return {
      session,
      isCurrent,
      acknowledgeStart: (snapshot: TeamworkRun) => { initialSnapshot = snapshot; },
      callbacks: {
        bindWork: async (run: TeamworkRun, targetKey: string, signal: AbortSignal) => {
          const connection = target.connection;
          const sourceKey = connection?.identity.hubPublicKey;
          if (!isRemoteTeamwork(target) || !sourceKey || !connection?.state.hostCapabilities?.includes(TEAMWORK_STOP_CAPABILITY)) return;
          if (targetKey !== sourceKey) {
            await connection.http("/api/teamworks/participants", {
              method: "POST", signal, body: JSON.stringify({ workflowId, runId: run.id, attempt: run.cancellationAttempt, targetKey }),
            });
          }
          return { sourceKey, scopeId: run.cancellationAttempt ?? run.id };
        },
        getHosts: () => this.hostsProvider(),
        // App-local runs store the field themselves. A Host keeps a remote run only if it accepts it.
        canPauseForTextReply: () => !isRemoteTeamwork(target)
          || target.connection?.state.hostCapabilities?.includes(TEAMWORK_TEXT_REPLY_CAPABILITY) === true,
        onNodeConversationBound: (nodeId: string, conversationId: string, title: string) => {
          if (!isCurrent()) return;
          const original = workflow.nodes.find(node => node.id === nodeId);
          if (!original) return;
          const prior = this.pendingBindings.get(key) ?? Promise.resolve();
          const next = prior.then(() => this.persistBoundConversation(target, workflowId, original, conversationId, title, isCurrent));
          this.pendingBindings.set(key, next);
          void next.finally(() => {
            if (this.pendingBindings.get(key) === next) this.pendingBindings.delete(key);
          });
        },
        onRunUpdate: (run: TeamworkRun) => {
          if (this.sessions.get(key) !== session) return;
          if (initialSnapshot) {
            const confirmed = initialSnapshot;
            initialSnapshot = undefined;
            this.storeRun(target, confirmed, false);
            return;
          }
          this.publishRun(target, run, true, session.retryClaimId);
        },
      },
    };
  }

  private endSession(key: string): void {
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    if (!session) return;
    if (session.polling !== undefined) clearInterval(session.polling);
    session.orchestrator.stop();
  }

  private monitorHub(session: RunSession, run: TeamworkRun): void {
    const key = runKey(session.target, run.workflowId);
    let pending = false;
    session.polling = setInterval(() => {
      if (teamworkStorageTarget(session.target.connection).key !== session.target.key) {
        const current = this.runs.get(key);
        this.endSession(key);
        if (current?.id === run.id) {
          this.publishRun(session.target, settleStoppedTeamworkRun(current, Date.now()), false);
        }
        return;
      }
      if (pending) return;
      pending = true;
      void readRemoteTeamworkRun(run.workflowId, run.id, session.target)
        .then(remote => {
          if (!remote || this.sessions.get(key) !== session || remote.status !== "stopped") return;
          this.endSession(key);
          this.storeRun(session.target, remote, false);
        })
        .catch(() => { /* Retry polling after the connection recovers. */ })
        .finally(() => { pending = false; });
    }, 2_500);
  }

  async start(
    target: TeamworkStorageTarget, workflowId: string, workflow: TeamworkWorkflowConfig, goal: string,
    onAdmitted?: () => void,
  ): Promise<TeamworkRun> {
    const key = runKey(target, workflowId);
    const { session, callbacks, isCurrent, acknowledgeStart } = this.beginSession(target, workflowId, workflow);
    try {
      const run = await session.orchestrator.start({
        workflowId,
        workflow: structuredClone(workflow),
        goal,
        admit: async initial => {
          const snapshot = { ...initial, snapshotSequence: 1 };
          await claimTeamworkRun(workflowId, snapshot, target);
          if (!isCurrent()) {
            if (isRemoteTeamwork(target)) await stopRemoteTeamworkRun(workflowId, snapshot.id, target);
            return;
          }
          acknowledgeStart(snapshot);
          onAdmitted?.();
          if (isRemoteTeamwork(target)) this.monitorHub(session, snapshot);
        },
        callbacks,
      });
      const current = this.getRun(target, workflowId);
      if (isCurrent() && run.status !== "watching") {
        // Fast nodes can finish before all of their newly allocated chats are bound.
        await this.pendingBindings.get(key);
        if (isCurrent()) this.endSession(key);
      }
      return current?.id === run.id ? current : run;
    } catch (error) {
      if (isCurrent()) this.endSession(key);
      throw error;
    }
  }

  async stop(target: TeamworkStorageTarget, workflowId: string, run: TeamworkRun, workflow?: TeamworkWorkflow): Promise<TeamworkRun> {
    const key = runKey(target, workflowId);
    const session = this.sessions.get(key);
    const current = this.runs.get(key);
    if (current?.id === run.id && current.cancellationAttempt !== run.cancellationAttempt) {
      throw new HubHttpError(409, "teamwork_stop_stale");
    }
    if (workflow?.id === workflowId && isParticipantRun(run)) return this.participants.stop(target, workflow, run);
    const ownsRun = session && current?.id === run.id;
    const origin = ownsRun ? session.target : target;
    const remote = isRemoteTeamwork(origin);
    if (ownsRun) {
      this.endSession(key);
      if (current.status === "running" || current.status === "watching") {
        // Publish the App's last observed completions before asking the Hub
        // to stop. The normal terminal outbox covers an offline Host.
        const stopped = settleStoppedTeamworkRun(current, Date.now());
        stopped.cancellation = { ...emptyTeamworkCancellation(), ...(remote ? { pending: 1 } : { unattributed: 1 }) };
        const { snapshot, saved } = this.publishRun(origin, stopped, remote, session.retryClaimId);
        if (!remote) return snapshot;
        await saved;
      } else {
        this.emit();
      }
    }
    if (remote) {
      const stopped = await stopRemoteTeamworkRun(workflowId, run.id, origin, run.cancellationAttempt);
      const latest = this.runs.get(key);
      // A delayed receipt describes only this run, including after a newer
      // run has already settled and released its session.
      if (!this.sessions.has(key) && (!latest || latest.id === run.id && latest.cancellationAttempt === stopped.cancellationAttempt || latest.startedAt < stopped.startedAt)) {
        this.storeRun(origin, stopped, false);
      } else {
        await saveTeamworkRun(workflowId, stopped, origin, false);
      }
      return stopped;
    }
    const stopped = this.getRun(origin, workflowId);
    if (stopped?.id === run.id && stopped.status === "stopped") return stopped;
    if (run.status !== "running" && run.status !== "watching") return run;
    const settled = settleStoppedTeamworkRun(run, Date.now());
    if (stopped && stopped.id !== run.id && stopped.startedAt >= run.startedAt) {
      await saveTeamworkRun(workflowId, settled, origin, false);
      return settled;
    }
    return this.publishRun(origin, settled, false).snapshot;
  }

  resumeParticipant(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun, nodeId: string) {
    return this.participants.resume(target, workflow, run, nodeId);
  }

  async retryNode(target: TeamworkStorageTarget, workflow: TeamworkWorkflow, run: TeamworkRun, nodeId: string): Promise<void> {
    if (run.workflowId !== workflow.id || run.status !== "failed") return;
    if (isParticipantRun(run)) await this.participants.flushFailedRun(target, workflow, run);
    const workflowId = workflow.id;
    const current = this.getRun(target, workflowId);
    if (current?.id === run.id && ((current.snapshotSequence ?? 0) > (run.snapshotSequence ?? 0)
      || current.status !== "failed" && current.snapshotSequence === run.snapshotSequence)) {
      throw new HubHttpError(409, "teamwork_retry_conflict");
    }
    const config = workflowConfig(workflow);
    const { session, callbacks, isCurrent } = this.beginSession(target, workflowId, config);
    const baseline = current?.id === run.id && current.snapshotSequence === run.snapshotSequence ? current : run;
    try {
      await session.orchestrator.retryNode({
        // Allocation mutates the run copy. Keep the original binding for the revision check.
        workflow: structuredClone(config),
        run: structuredClone(baseline),
        nodeId,
        admit: async (prior, retryNodeId) => {
          if (!isRemoteTeamwork(target)) return;
          const claimId = `twretry_${crypto.randomUUID().replaceAll("-", "")}`;
          const claimed = await claimTeamworkRetry(workflow, prior, retryNodeId, claimId, target);
          if (!isCurrent()) {
            await stopRemoteTeamworkRun(workflowId, claimed.id, target, claimed.cancellationAttempt);
            return;
          }
          session.retryClaimId = claimId;
          this.monitorHub(session, claimed);
          this.storeRun(target, structuredClone(claimed), false);
          return claimed;
        },
        callbacks,
      });
    } finally {
      if (isCurrent()) {
        const key = runKey(target, workflowId);
        await this.pendingBindings.get(key);
        if (isCurrent()) {
          this.endSession(key);
          this.emit();
        }
      }
    }
  }
}

export const teamworkRuntime = new TeamworkRuntimeManager();
