import { readdir } from "node:fs/promises";

import type { EngineStreamEvent, ScopedEngineEvent } from "./adapter.js";
import type { RunScope } from "../client-protocol/run.js";
import { redactSecrets } from "../runtime/secret-redaction.js";
import {
  antigravitySubagentTaskId,
  antigravityWorkflowAgentTaskId,
  deriveChildSummary,
  inferCompletionStatus,
  isBackgroundTaskStartNotice,
  isSafeSegment,
  lateWorkflowStartedAt,
  parseWorkflowLog,
  readBoundedText,
  readParentMessages,
  readSessionTranscript,
  readSubagentMetaFiles,
  resolveSessionDir,
  resolveSubagentStatus,
  resolveSystemPath,
  stripInternalLogUriLines,
  stripStepTimestamps,
  validateWorkflowChild,
  type ParsedWorkflowAgent,
  type SubagentMeta,
  type TranscriptStep,
} from "./antigravity-tasks.js";

type Emit = (event: EngineStreamEvent) => void | Promise<void>;

const MAX_TRACKED_SCOPES = 32;
const MAX_RETIRED_IDS = 512;
const WORKFLOW_MTIME_SKEW_MS = 2_000;
const WORKFLOW_LOG_HEADER_RE = /^-\s*\[(?:phase|agent(?::[^\]]+)?)\]/im;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const MAX_WORKFLOW_LOG_BYTES = 256 * 1024;
const MAX_STEP_OUTPUT_BYTES = 64 * 1024;
const MAX_MONITOR_IDLE_MS = 30 * 60_000;
const MAX_EMITTED_KEYS_PER_SCOPE = 512;

type TrackedChild = {
  conversationId: string;
  scope: RunScope;
  taskId: string;
  emit: Emit;
  source: "subagent" | "workflow_agent";
  workflowTaskKey?: string;
  workflowStartedAt?: number;
  emittedKeys: Set<string>;
  /** Highest step index whose keys were evicted from `emittedKeys`; those steps count as already emitted. */
  evictedThroughStep: number;
  /** Last transcript size seen; any growth counts as activity even when it emits nothing. */
  transcriptSize?: number;
  emittedAssistantText: boolean;
  closed: boolean;
  lastChangeAt: number;
  lastKnownStatus?: "running" | "done" | "error" | "stopped" | "unknown";
  resultPreview?: string;
};

type TrackedWorkflow = {
  taskKey: string;
  stepIndex?: number;
  parentCallId?: string;
  emit: Emit;
  closed: boolean;
  startedAt: number;
  lastChangeAt: number;
  status: "running" | "done" | "error" | "stopped" | "unknown";
};

type PendingDiscovery = {
  kind: "subagent" | "workflow";
  emit: Emit;
  parentCallId?: string;
  role?: string;
  typeName?: string;
  createdAt: number;
};

function cleanMultiline(value: string, max: number): string {
  const cleaned = redactSecrets(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, " ")
    .trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

const SENSITIVE_ARG_KEY_RE = /(?:secret|token|api[_-]?key|apikey|password|passwd|authorization|cookie|credential)/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function redactToolInput(value: unknown, depth = 0, toolName?: string): unknown {
  if (depth > 4) return "[nested]";
  if (typeof value === "string") return cleanMultiline(value, 2000);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactToolInput(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count++ >= 20) break;
      if (depth === 0 && toolName === "send_message" && k === "Recipient" && typeof v === "string" && UUID_RE.test(v.trim())) {
        continue;
      }
      out[k] = SENSITIVE_ARG_KEY_RE.test(k) ? "[redacted]" : redactToolInput(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

export function formatAntigravitySubagentLabel(typeName?: string, role?: string): string {
  const cleanType = typeName?.trim();
  const cleanRole = role?.trim();
  if (cleanType && cleanRole && cleanType.toLowerCase() !== cleanRole.toLowerCase()) {
    return `${cleanType}: ${cleanRole}`.slice(0, 500);
  }
  return (cleanRole || cleanType || "Subagent").slice(0, 500);
}

export function formatAntigravityWorkflowAgentLabel(role: string, phase?: string, typeName?: string): string {
  const base = formatAntigravitySubagentLabel(typeName, role);
  const cleanPhase = phase?.trim();
  if (cleanPhase && cleanPhase !== "Workflow") {
    return `${base} · ${cleanPhase}`.slice(0, 500);
  }
  return base;
}

export function extractSubagentConversationIdFromOutput(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = output.match(/"conversationId"\s*:\s*"([A-Za-z0-9._-]{4,128})"/);
  const candidate = match?.[1]?.trim();
  return candidate && isSafeSegment(candidate) ? candidate : undefined;
}

export function extractBackgroundTaskKeyFromOutput(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = output.match(/task id:\s*[^\s/]+\/(task-\d+)/i)
    ?? output.match(/\/\.system_generated\/tasks\/(task-\d+)\.log/i);
  return match?.[1];
}

/**
 * Tails Antigravity's on-disk child transcripts (`invoke_subagent`) and workflow logs
 * (`run_workflow`) for children spawned by this live worker, emitting standard
 * `type: "scoped"` engine events so TaroBird renders them in the exact same inline
 * `BackgroundTaskGroup` + `BackgroundTaskDock` + `RunDetails` UI as Claude Code.
 */
export class AntigravityScopedMonitor {
  private readonly children = new Map<string, TrackedChild>();
  private readonly workflows = new Map<string, TrackedWorkflow>();
  private readonly retiredChildren = new Set<string>();
  private readonly retiredWorkflows = new Map<string, TrackedWorkflow["status"]>();
  private readonly pending: PendingDiscovery[] = [];
  private readonly baselineSubagentIds = new Set<string>();
  private readonly baselineTaskKeys = new Set<string>();
  private baselineReady = false;
  private baselinePromise: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private activePoll: Promise<void> | null = null;
  private closed = false;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly pollIntervalMs: number;

  constructor(private readonly options: {
    brainDir: string;
    getSessionId: () => string | null;
    isWorkerLive: () => boolean;
    pollIntervalMs?: number;
  }) {
    this.pollIntervalMs = options.pollIntervalMs ?? 600;
  }

  /** Capture pre-existing subagents/workflows once so resumed sessions never retroactively emit old tasks. */
  prepareBaseline(): Promise<void> {
    if (this.closed || this.baselineReady) return Promise.resolve();
    if (this.baselinePromise) return this.baselinePromise;
    const sessionId = this.options.getSessionId();
    if (!sessionId) return Promise.resolve();
    const sessionDir = resolveSessionDir(this.options.brainDir, sessionId);
    if (!sessionDir) return Promise.resolve();
    this.baselinePromise = (async () => {
      try {
        const subDir = resolveSystemPath(sessionDir, "subagents");
        if (subDir) {
          const files = await readdir(subDir).catch(() => [] as string[]);
          for (const name of files) {
            if (name.endsWith(".json")) this.baselineSubagentIds.add(name.slice(0, -5));
          }
        }
        const tasksDir = resolveSystemPath(sessionDir, "tasks");
        if (tasksDir) {
          const files = await readdir(tasksDir).catch(() => [] as string[]);
          for (const name of files) {
            const m = name.match(/^(task-\d+)\.log$/);
            if (m?.[1]) this.baselineTaskKeys.add(m[1]);
          }
        }
      } finally {
        this.baselineReady = true;
      }
    })();
    return this.baselinePromise;
  }

  trackSubagentLaunch(input: {
    conversationId?: string;
    role?: string;
    typeName?: string;
    parentCallId?: string;
    emit: Emit;
  }): void {
    if (this.closed) return;
    if (input.typeName?.trim().toLowerCase() === "swarm") return;
    const sessionId = this.options.getSessionId();
    if (!sessionId) return;

    if (input.conversationId && isSafeSegment(input.conversationId) && input.conversationId.toLowerCase() !== sessionId.toLowerCase()) {
      this.removePending("subagent", input.parentCallId);
      this.openChildScope({
        sessionId,
        conversationId: input.conversationId,
        label: formatAntigravitySubagentLabel(input.typeName, input.role),
        taskId: antigravitySubagentTaskId(sessionId, input.conversationId),
        parentCallId: input.parentCallId,
        emit: input.emit,
        source: "subagent",
      });
      this.schedulePoll(150);
      return;
    }

    void this.prepareBaseline();
    if (input.parentCallId && this.pending.some((p) => p.kind === "subagent" && p.parentCallId === input.parentCallId)) {
      this.schedulePoll(200);
      return;
    }
    this.pending.push({
      kind: "subagent",
      emit: input.emit,
      parentCallId: input.parentCallId,
      role: input.role,
      typeName: input.typeName,
      createdAt: Date.now(),
    });
    while (this.pending.length > MAX_TRACKED_SCOPES) this.pending.shift();
    this.schedulePoll(200);
  }

  trackWorkflowLaunch(input: {
    taskKey?: string;
    parentCallId?: string;
    emit: Emit;
  }): void {
    if (this.closed) return;
    const sessionId = this.options.getSessionId();
    if (!sessionId) return;

    if (input.taskKey && /^task-\d+$/.test(input.taskKey)) {
      let startedAt: number | undefined;
      if (input.parentCallId) {
        for (const p of this.pending) {
          if (p.kind === "workflow" && p.parentCallId === input.parentCallId && (startedAt === undefined || p.createdAt < startedAt)) {
            startedAt = p.createdAt;
          }
        }
      }
      // Without the pending launch record (pruned after 30 s, or the call was first seen
      // already completed) "now" is when run_workflow returned, which can be after the
      // first children were created, so use the same wide margin as a log-derived start.
      startedAt ??= lateWorkflowStartedAt(Date.now());
      this.cancelPendingWorkflow(input.parentCallId);
      if (!this.workflows.has(input.taskKey) && !this.retiredWorkflows.has(input.taskKey)) {
        const stepNum = Number(input.taskKey.slice("task-".length));
        this.workflows.set(input.taskKey, {
          taskKey: input.taskKey,
          stepIndex: Number.isFinite(stepNum) ? stepNum : undefined,
          parentCallId: input.parentCallId,
          emit: input.emit,
          closed: false,
          startedAt,
          lastChangeAt: Date.now(),
          status: "running",
        });
      }
      this.schedulePoll(200);
      return;
    }

    void this.prepareBaseline();
    if (input.parentCallId && this.pending.some((p) => p.kind === "workflow" && p.parentCallId === input.parentCallId)) {
      this.schedulePoll(250);
      return;
    }
    this.pending.push({
      kind: "workflow",
      emit: input.emit,
      parentCallId: input.parentCallId,
      createdAt: Date.now(),
    });
    while (this.pending.length > MAX_TRACKED_SCOPES) this.pending.shift();
    this.schedulePoll(250);
  }

  /** Remove any pending workflow discovery for a run_workflow call that failed or finished synchronously. */
  cancelPendingWorkflow(parentCallId: string | undefined): void {
    this.removePending("workflow", parentCallId);
  }

  private removePending(kind: "subagent" | "workflow", parentCallId: string | undefined): void {
    if (!parentCallId) return;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i]!.kind === kind && this.pending[i]!.parentCallId === parentCallId) {
        this.pending.splice(i, 1);
      }
    }
  }

  private retireChild(conversationId: string): void {
    this.children.delete(conversationId);
    this.retiredChildren.delete(conversationId);
    this.retiredChildren.add(conversationId);
    while (this.retiredChildren.size > MAX_RETIRED_IDS) {
      const oldest = this.retiredChildren.values().next().value;
      if (oldest === undefined) break;
      this.retiredChildren.delete(oldest);
    }
  }

  private retireWorkflow(taskKey: string, finalStatus: TrackedWorkflow["status"]): void {
    this.workflows.delete(taskKey);
    this.retiredWorkflows.delete(taskKey);
    this.retiredWorkflows.set(taskKey, finalStatus);
    while (this.retiredWorkflows.size > MAX_RETIRED_IDS) {
      const oldest = this.retiredWorkflows.keys().next().value;
      if (oldest === undefined) break;
      this.retiredWorkflows.delete(oldest);
    }
  }

  hasActiveScopes(): boolean {
    if (this.closed) return false;
    const now = Date.now();
    for (const child of this.children.values()) {
      if (!child.closed && now - child.lastChangeAt < MAX_MONITOR_IDLE_MS) return true;
    }
    for (const wf of this.workflows.values()) {
      if (!wf.closed && now - wf.lastChangeAt < MAX_MONITOR_IDLE_MS) return true;
    }
    return false;
  }

  private async runSerializedPoll(): Promise<void> {
    if (this.closed) return;
    if (this.baselinePromise) await this.baselinePromise;
    if (this.closed) return;
    await this.pollOnce();
  }

  /** Wait briefly for any pending poll flush; used by tests and clean shutdown. */
  async pollNow(): Promise<void> {
    if (this.closed) return;
    while (this.activePoll) {
      await this.activePoll.catch(() => undefined);
      if (this.closed) return;
    }
    const run = this.runSerializedPoll();
    this.activePoll = run;
    try {
      await run;
    } finally {
      if (this.activePoll === run) this.activePoll = null;
    }
  }

  async close(finalStatus: "stopped" | "unknown" = "stopped"): Promise<void> {
    if (this.closed) {
      await Promise.allSettled([...this.inFlight]);
      return;
    }
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.length = 0;

    for (const wf of this.workflows.values()) wf.closed = true;
    this.workflows.clear();
    for (const child of [...this.children.values()]) {
      if (child.closed) continue;
      child.closed = true;
      this.emitScoped(child, { type: "scope_status", status: finalStatus });
    }
    this.children.clear();
    await Promise.allSettled([...this.inFlight]);
  }

  private openChildScope(input: {
    sessionId: string;
    conversationId: string;
    label: string;
    taskId: string;
    parentCallId?: string;
    emit: Emit;
    source: "subagent" | "workflow_agent";
    workflowTaskKey?: string;
    workflowStartedAt?: number;
  }): TrackedChild | undefined {
    const existing = this.children.get(input.conversationId);
    if (existing) return existing;
    if (this.retiredChildren.has(input.conversationId)) return undefined;
    if (this.children.size >= MAX_TRACKED_SCOPES) return undefined;

    const scope: RunScope = {
      id: input.taskId,
      kind: "subagent",
      label: input.label.slice(0, 512),
      ...(input.parentCallId ? { parentCallId: input.parentCallId.slice(0, 512) } : {}),
    };
    const child: TrackedChild = {
      conversationId: input.conversationId,
      scope,
      taskId: input.taskId,
      emit: input.emit,
      source: input.source,
      workflowTaskKey: input.workflowTaskKey,
      workflowStartedAt: input.workflowStartedAt,
      emittedKeys: new Set(),
      evictedThroughStep: -1,
      emittedAssistantText: false,
      closed: false,
      lastChangeAt: Date.now(),
      lastKnownStatus: "running",
    };
    this.children.set(input.conversationId, child);
    this.emitScoped(child, { type: "scope_status", status: "running" });
    return child;
  }

  private emitScoped(child: TrackedChild, event: ScopedEngineEvent): void {
    const wrapper: Extract<EngineStreamEvent, { type: "scoped" }> = {
      type: "scoped",
      scope: child.scope,
      origin: "bound",
      detached: true,
      taskId: child.taskId,
      event,
    };
    try {
      const delivery = Promise.resolve(child.emit(wrapper)).then(() => undefined, () => undefined);
      this.inFlight.add(delivery);
      void delivery.finally(() => this.inFlight.delete(delivery));
    } catch {
      // Presentation delivery failure never breaks worker execution.
    }
  }

  private schedulePoll(delayMs = this.pollIntervalMs): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runPollTick();
    }, delayMs);
    this.timer.unref?.();
  }

  private async runPollTick(): Promise<void> {
    if (this.closed || this.activePoll) return;
    const run = this.runSerializedPoll().catch(() => undefined);
    this.activePoll = run;
    try {
      await run;
    } finally {
      if (this.activePoll === run) this.activePoll = null;
      if (!this.closed && this.hasMoreWork()) {
        this.schedulePoll(this.pollIntervalMs);
      }
    }
  }

  private hasMoreWork(): boolean {
    const now = Date.now();
    // Prune stale pending discoveries after 30s if no matching files ever appeared.
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (now - this.pending[i]!.createdAt > 30_000) this.pending.splice(i, 1);
    }
    if (this.pending.length > 0) return true;
    for (const wf of this.workflows.values()) if (!wf.closed) return true;
    for (const child of this.children.values()) if (!child.closed) return true;
    return false;
  }

  private async pollOnce(): Promise<void> {
    const sessionId = this.options.getSessionId();
    if (!sessionId) return;
    const sessionDir = resolveSessionDir(this.options.brainDir, sessionId);
    if (!sessionDir) return;

    const now = Date.now();
    const workerLive = this.options.isWorkerLive();
    const [messages, subagentMetas] = await Promise.all([
      readParentMessages(sessionDir),
      readSubagentMetaFiles(sessionDir),
    ]);
    if (this.closed) return;

    const latestMessageBySender = new Map<string, number>();
    const latestMessageContentBySender = new Map<string, string>();
    const completionMessageByTaskKey = new Map<string, { content: string; timestamp: number }>();
    const taskPrefix = `${sessionId}/`;
    for (const msg of messages) {
      const prev = latestMessageBySender.get(msg.sender);
      if (prev === undefined || msg.timestamp >= prev) {
        latestMessageBySender.set(msg.sender, msg.timestamp);
        if (msg.content.trim()) latestMessageContentBySender.set(msg.sender, msg.content.trim());
      }
      if (msg.sender.startsWith(taskPrefix)) {
        const key = msg.sender.slice(taskPrefix.length);
        if (/^task-\d+$/.test(key)) {
          completionMessageByTaskKey.set(key, { content: msg.content, timestamp: msg.timestamp });
        }
      }
    }

    const metaByChildId = new Map<string, SubagentMeta>();
    for (const meta of subagentMetas) metaByChildId.set(meta.conversationId, meta);

    // 1. Resolve any pending subagent/workflow launches discovered via newly created files.
    if (this.pending.some((p) => p.kind === "subagent")) {
      for (const meta of subagentMetas) {
        if (this.children.has(meta.conversationId) || this.retiredChildren.has(meta.conversationId) || this.baselineSubagentIds.has(meta.conversationId)) continue;
        if (meta.typeName?.toLowerCase() === "swarm") continue;
        let idx = this.pending.findIndex(
          (p) => p.kind === "subagent" && (!p.role || !meta.role || p.role.toLowerCase() === meta.role.toLowerCase()),
        );
        if (idx < 0) idx = this.pending.findIndex((p) => p.kind === "subagent");
        if (idx < 0) continue;
        const matched = this.pending.splice(idx, 1)[0]!;
        this.openChildScope({
          sessionId,
          conversationId: meta.conversationId,
          label: formatAntigravitySubagentLabel(meta.typeName ?? matched.typeName, meta.role ?? matched.role),
          taskId: antigravitySubagentTaskId(sessionId, meta.conversationId),
          parentCallId: matched.parentCallId,
          emit: matched.emit,
          source: "subagent",
        });
      }
    }

    if (this.pending.some((p) => p.kind === "workflow")) {
      const tasksDir = resolveSystemPath(sessionDir, "tasks");
      if (tasksDir) {
        const files = await readdir(tasksDir).catch(() => [] as string[]);
        for (const name of files) {
          const match = name.match(/^(task-\d+)\.log$/);
          const taskKey = match?.[1];
          if (!taskKey || this.workflows.has(taskKey) || this.retiredWorkflows.has(taskKey) || this.baselineTaskKeys.has(taskKey)) continue;
          const logPath = resolveSystemPath(sessionDir, "tasks", name);
          if (!logPath) continue;
          const preview = await readBoundedText(logPath, 4096, false);
          if (!preview || !WORKFLOW_LOG_HEADER_RE.test(preview.text)) continue;
          const idx = this.pending.findIndex(
            (p) => p.kind === "workflow" && preview.mtimeMs >= p.createdAt - WORKFLOW_MTIME_SKEW_MS,
          );
          if (idx < 0) continue;
          const pendingWf = this.pending.splice(idx, 1)[0]!;
          const stepNum = Number(taskKey.slice("task-".length));
          this.workflows.set(taskKey, {
            taskKey,
            stepIndex: Number.isFinite(stepNum) ? stepNum : undefined,
            parentCallId: pendingWf.parentCallId,
            emit: pendingWf.emit,
            closed: false,
            startedAt: pendingWf.createdAt,
            lastChangeAt: now,
            status: "running",
          });
        }
      }
    }

    // 2. Poll tracked workflows to discover parallel child agents and workflow completion.
    const latestWorkflowAgentByChildId = new Map<string, { agent: ParsedWorkflowAgent; wfStatus: TrackedWorkflow["status"] }>();
    for (const wf of [...this.workflows.values()]) {
      if (wf.closed) {
        this.retireWorkflow(wf.taskKey, wf.status);
        continue;
      }
      const logPath = resolveSystemPath(sessionDir, "tasks", `${wf.taskKey}.log`);
      const outPath = wf.stepIndex !== undefined ? resolveSystemPath(sessionDir, "steps", String(wf.stepIndex), "output.txt") : null;
      const [logRead, outRead] = await Promise.all([
        logPath ? readBoundedText(logPath, MAX_WORKFLOW_LOG_BYTES, false) : Promise.resolve(null),
        outPath ? readBoundedText(outPath, MAX_STEP_OUTPUT_BYTES, false) : Promise.resolve(null),
      ]);
      const parsedLog = logRead ? parseWorkflowLog(logRead.text, logRead.truncated, logRead.mtimeMs) : undefined;
      const completionMsg = completionMessageByTaskKey.get(wf.taskKey);

      let wfStatus: TrackedWorkflow["status"] = "running";
      if (completionMsg) wfStatus = inferCompletionStatus("workflow", completionMsg.content);
      else if (outRead?.text.trim() && !isBackgroundTaskStartNotice(outRead.text)) wfStatus = inferCompletionStatus("workflow", outRead.text);
      else if (parsedLog?.output) wfStatus = "done";
      else if (!workerLive) wfStatus = "stopped";
      wf.status = wfStatus;

      if (parsedLog) {
        wf.lastChangeAt = Math.max(wf.lastChangeAt, parsedLog.mtimeMs);
        for (const agent of parsedLog.agents) {
          if (!agent.conversationId) continue;
          const validation = await validateWorkflowChild(
            this.options.brainDir,
            sessionId,
            agent.conversationId,
            wf.startedAt,
          );
          if (this.closed) return;
          if (validation.status !== "allow") continue;
          latestWorkflowAgentByChildId.set(agent.conversationId, { agent, wfStatus });
          const existing = this.children.get(agent.conversationId);
          if (!existing) {
            this.openChildScope({
              sessionId,
              conversationId: agent.conversationId,
              label: formatAntigravityWorkflowAgentLabel(agent.role, agent.phase, agent.typeName),
              taskId: antigravityWorkflowAgentTaskId(sessionId, wf.taskKey, agent.key),
              parentCallId: wf.parentCallId,
              emit: wf.emit,
              source: "workflow_agent",
              workflowTaskKey: wf.taskKey,
              workflowStartedAt: wf.startedAt,
            });
          }
          const child = this.children.get(agent.conversationId);
          if (child) {
            child.lastKnownStatus = agent.status;
            if (agent.resultPreview) child.resultPreview = agent.resultPreview;
          }
        }
      }

      if (wfStatus !== "running") {
        wf.closed = true;
        this.retireWorkflow(wf.taskKey, wfStatus);
      }
    }

    // 3. Stream new transcript steps and check terminal states for every open tracked child.
    for (const child of [...this.children.values()]) {
      if (child.closed) {
        this.retireChild(child.conversationId);
        continue;
      }
      let canReadTranscript = true;
      if (child.source === "workflow_agent") {
        const validation = await validateWorkflowChild(
          this.options.brainDir,
          sessionId,
          child.conversationId,
          child.workflowStartedAt,
        );
        if (this.closed || child.closed) continue;
        if (validation.status !== "allow") {
          child.closed = true;
          this.emitScoped(child, { type: "scope_status", status: "stopped" });
          this.retireChild(child.conversationId);
          continue;
        }
        canReadTranscript = validation.readable;
      }
      const tx = canReadTranscript
        ? await readSessionTranscript(this.options.brainDir, child.conversationId, MAX_TRANSCRIPT_TAIL_BYTES)
        : null;
      if (this.closed || child.closed) continue;
      const steps = tx?.steps ?? [];
      if (tx && tx.size > (child.transcriptSize ?? -1)) {
        child.transcriptSize = tx.size;
        child.lastChangeAt = now;
      }
      if (steps.length > 0) {
        const emittedAny = this.emitNewTranscriptSteps(child, steps);
        if (emittedAny) child.lastChangeAt = now;
      }

      let status: "running" | "done" | "error" | "stopped" | "unknown" = "running";
      let subagentFinalOutput: string | undefined;
      if (child.source === "subagent") {
        const meta: SubagentMeta = metaByChildId.get(child.conversationId) ?? {
          conversationId: child.conversationId,
          state: "SUBAGENT_STATE_ALIVE",
          mtimeMs: child.lastChangeAt,
        };
        const summary = deriveChildSummary(steps);
        status = resolveSubagentStatus(meta, summary, latestMessageBySender.get(child.conversationId), workerLive);
        subagentFinalOutput = latestMessageContentBySender.get(child.conversationId) ?? summary.output;
      } else {
        const wfInfo = latestWorkflowAgentByChildId.get(child.conversationId);
        const parentWf = child.workflowTaskKey ? this.workflows.get(child.workflowTaskKey) : undefined;
        const retiredWfStatus = child.workflowTaskKey ? this.retiredWorkflows.get(child.workflowTaskKey) : undefined;
        status = wfInfo?.agent.status ?? child.lastKnownStatus ?? "running";
        const parentStatus = wfInfo?.wfStatus ?? parentWf?.status ?? retiredWfStatus ?? "running";
        if (status === "running" && parentStatus !== "running") {
          status = parentStatus === "error" ? "error" : parentStatus === "done" ? "done" : "stopped";
        } else if (status === "running" && !workerLive) {
          status = "stopped";
        }
      }

      if (status !== "running") {
        // Emit final result preview as assistant_text when child finished via finish() or send_message with no text output.
        const finalPreview = child.resultPreview ?? (!child.emittedAssistantText ? subagentFinalOutput : undefined);
        if (status === "done" && finalPreview && !child.emittedKeys.has("final_preview")) {
          child.emittedKeys.add("final_preview");
          const previewText = cleanMultiline(finalPreview, 2000);
          if (previewText) {
            child.emittedAssistantText = true;
            this.emitScoped(child, { type: "assistant_text", text: previewText });
          }
        }
        child.closed = true;
        this.emitScoped(child, { type: "scope_status", status: status === "unknown" ? "unknown" : status });
        this.retireChild(child.conversationId);
      } else if (now - child.lastChangeAt > MAX_MONITOR_IDLE_MS) {
        child.closed = true;
        this.emitScoped(child, { type: "scope_status", status: "unknown" });
        this.retireChild(child.conversationId);
      }
    }

    // Agents can keep streaming without rewriting the parent task log. Check
    // for idle workflows only after this poll has processed those transcripts.
    for (const wf of this.workflows.values()) {
      if (wf.closed || now - wf.lastChangeAt <= MAX_MONITOR_IDLE_MS) continue;
      if ([...this.children.values()].some(child => !child.closed && child.workflowTaskKey === wf.taskKey
        && now - child.lastChangeAt <= MAX_MONITOR_IDLE_MS)) continue;
      wf.closed = true;
      this.retireWorkflow(wf.taskKey, wf.status);
    }
  }

  private emitNewTranscriptSteps(child: TrackedChild, steps: TranscriptStep[]): boolean {
    let emitted = false;
    const stepByIndex = new Map<number, TranscriptStep>();
    for (const step of steps) stepByIndex.set(step.stepIndex, step);

    const mark = (key: string): boolean => {
      if (child.emittedKeys.has(key)) return false;
      child.emittedKeys.add(key);
      // Long runs evict the oldest keys instead of refusing new events; evicted steps stay suppressed via the watermark.
      while (child.emittedKeys.size > MAX_EMITTED_KEYS_PER_SCOPE) {
        const oldest = child.emittedKeys.values().next().value;
        if (oldest === undefined) break;
        child.emittedKeys.delete(oldest);
        const evictedStep = Number(/^s(\d+):/.exec(oldest)?.[1]);
        if (Number.isFinite(evictedStep)) child.evictedThroughStep = Math.max(child.evictedThroughStep, evictedStep);
      }
      return true;
    };

    for (const step of steps) {
      if (step.type !== "PLANNER_RESPONSE") continue;
      if (step.stepIndex <= child.evictedThroughStep) continue;

      if (step.thinking && mark(`s${step.stepIndex}:think`)) {
        const text = cleanMultiline(step.thinking, 8000);
        if (text) {
          this.emitScoped(child, { type: "thinking", text });
          emitted = true;
        }
      }

      for (let i = 0; i < step.toolCalls.length; i++) {
        const tc = step.toolCalls[i]!;
        const toolUseId = `${child.scope.id}:s${step.stepIndex}:t${i}`;
        if (mark(`s${step.stepIndex}:t${i}`)) {
          this.emitScoped(child, {
            type: "tool_use",
            toolName: tc.name.slice(0, 128),
            ...(tc.args ? { toolInput: redactToolInput(tc.args, 0, tc.name) } : {}),
            toolUseId,
          });
          emitted = true;
        }

        const paired = stepByIndex.get(step.stepIndex + 1 + i);
        if (paired && paired.type === "GENERIC" && paired.status !== "RUNNING" && paired.status !== "PENDING") {
          if (mark(`s${step.stepIndex}:r${i}`)) {
            const stripped = stripInternalLogUriLines(stripStepTimestamps(paired.content ?? ""));
            let output = stripped ? cleanMultiline(stripped, 6000) : undefined;
            if (tc.name === "send_message" && output && /^Message sent to\s+"?[0-9a-f-]{8,}"?\.?$/i.test(output)) {
              output = "Message sent.";
            } else if (tc.name === "finish" && tc.args && "result" in tc.args && (!output || /^Task is complete\./i.test(output))) {
              const rawResult = typeof tc.args.result === "string" ? tc.args.result : JSON.stringify(tc.args.result, null, 2);
              const cleaned = cleanMultiline(rawResult, 6000);
              if (cleaned) output = cleaned;
            }
            this.emitScoped(child, {
              type: "tool_result",
              toolName: tc.name.slice(0, 128),
              toolUseId,
              ...(output ? { output } : {}),
              isError: paired.status === "ERROR" || paired.status === "FAILED",
            });
            emitted = true;
          }
        }
      }

      if (step.content?.trim() && mark(`s${step.stepIndex}:msg`)) {
        const text = cleanMultiline(step.content, 8000);
        if (text) {
          child.emittedAssistantText = true;
          this.emitScoped(child, { type: "assistant_text", text });
          emitted = true;
        }
      }
    }

    return emitted;
  }
}
