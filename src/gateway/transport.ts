import { TEAMWORK_STOP_CAPABILITY } from "../client-protocol/teamwork-stop.js";
import { TEAMWORK_INPUT_STATUS_CAPABILITY } from "../client-protocol/teamwork-progress.js";
import { GROUP_HANDOFFS_CAPABILITY, GROUP_PROJECT_TASKS_CAPABILITY, GROUP_ROOM_MEMBER_IDENTITY_CAPABILITY } from "../client-protocol/group-handoff.js";
import { DEEPSEEK_SETTINGS_CAPABILITY, MODEL_REFRESH_CAPABILITY, CODEX_PICKER_CATALOG_CAPABILITY } from "../client-protocol/model.js";
import { CANVAS_AGENT_HOST_CAPABILITY } from "../client-protocol/infinite-canvas.js";
import { PLUGIN_AGENT_HOST_CAPABILITY, pluginAgentTurnSummarySchema, type PluginAgentTurnSummary } from "../client-protocol/plugin-agent.js";
import { CONVERSATION_HISTORY_CAPABILITY } from "../client-protocol/conversation-history.js";
import { BOT_MESSAGE_STEER_CAPABILITY, supportsBotMessageSteerEngine } from "../client-protocol/bot-message-delivery.js";
import { ENGINE_QUOTA_CAPABILITY } from "../client-protocol/engine-quota.js";
import { ENGINE_QUOTA_ACCOUNT_MATCH_CAPABILITY, QUOTA_ACCOUNT_KEY_HEX } from "../runtime/engine-quota-scope.js";
import { CONTEXT_USAGE_CAPABILITY } from "../client-protocol/context-usage.js";
import { SPEED_SETTINGS_CAPABILITY } from "../client-protocol/speed.js";
import { workbenchContextSchema, workbenchContextOmittedSchema, type WorkbenchContext, type WorkbenchContextOmitted } from "../client-protocol/workbench.js";
import { WORKBENCH_DESIGN_OPEN_CAPABILITY } from "../client-protocol/workbench-design.js";
import { STEERING_WORKBENCH_CAPABILITY } from "../client-protocol/steering.js";
import { NATIVE_INPUT_CAPABILITY, NATIVE_REVIEW_INPUT_CAPABILITY } from "../client-protocol/native-input.js";
import { PI_SESSION_CAPABILITY } from "../client-protocol/pi-session.js";
import { STEERING_OUTCOME_CAPABILITY } from "../client-protocol/steering-outcome.js";
import { WIDGET_POLICY_CAPABILITY } from "../client-protocol/widget-settings.js";
import { VOICE_POLICY_CAPABILITY } from "../client-protocol/voice-settings.js";
import { QUEUE_STEER_CAPABILITY, PROMPT_QUEUE_CAPABILITY, PROMPT_QUEUE_PULL_CAPABILITY, PROMPT_QUEUE_ENGINES } from "../client-protocol/prompt-queue.js";
import { RUN_SCOPES_CAPABILITY } from "../client-protocol/run.js";
import { GROUP_DISCUSSION_LATE_REPLY_CAPABILITY } from "../client-protocol/group-discussion.js";
import { randomBytes } from "node:crypto";
import { FRAGMENT_CAPABILITY } from "../client-protocol/fragments.js";
import { nodeFrameReader, writeFrame } from "../client-protocol/fragments-node.js";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { WebSocket } from "ws";
import { z } from "zod";
import { ENGINE_TASK_DETAILS_CAPABILITY } from "../client-protocol/engine-tasks.js";
import { AUDIO_RECORDING_CAPABILITY, MAX_FRAME_BYTES, conversationSchema, idSchema, jsonSchema, messageSchema, type Conversation, type Json } from "../client-protocol/index.js";
import { JsonStore } from "../state/json-store.js";
import { isLoopback } from "../hub/network.js";
import { DEFERRED_DELIVERY_CAPABILITY, EXTERNAL_ROUTE_ALERT_UNCONFIGURED, botRuntimeStatusSchema } from "../client-protocol/instance.js";
import { AGENT_BUS_WORKER_CAPABILITY, AGENT_BUS_LEGACY_WORKER_CAPABILITY, agentBusDispatchSchema, type AgentBusDispatch } from "../client-protocol/agent-bus.js";
import { GROUP_DISCUSSION_REMOTE_WORKER_CAPABILITY, GROUP_DISCUSSION_WORKER_CAPABILITY, groupDiscussionDispatchSchema, type GroupDiscussionDispatch } from "../client-protocol/group-discussion.js";
import { groupLocalSessionDispatchSchema, type GroupLocalSessionDispatch } from "../client-protocol/group-members.js";
import { teamworkTurnSchema } from "../client-protocol/teamwork-turn.js";
import { groupScheduleTurnSchema } from "../client-protocol/group-schedules.js";

const requestSchema = z.object({ v: z.literal(1), type: z.literal("instance.request"), id: idSchema, method: z.string(), params: jsonSchema });
const journalSchema = z.object({ requests: z.array(requestSchema) });
const HANDSHAKE_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 15_000;
const HEARTBEAT_MS = 30_000;
const MAX_JOURNAL_BATCH = 64;
type Request = z.infer<typeof requestSchema>;
type JournalUpdate = {
  apply: (requests: Request[]) => Request[];
  resolve: () => void;
  reject: (error: unknown) => void;
};
const gatewayDeliveryMessageSchema = messageSchema.extend({ teamworkTurn: teamworkTurnSchema.optional(), teamworkBackground: z.literal(true).optional(), teamworkHandoff: z.literal(true).optional(), teamworkScoped: z.literal(true).optional(), groupSchedule: groupScheduleTurnSchema.optional() });
export type GatewayDeliveryMessage = z.infer<typeof gatewayDeliveryMessageSchema>;
const inboundSchema = z.discriminatedUnion("type", [
  z.object({ v: z.literal(1), type: z.literal("instance.ready"), capabilities: z.array(z.string()).optional(), quotaProofKey: z.string().regex(QUOTA_ACCOUNT_KEY_HEX).optional() }),
  z.object({ v: z.literal(1), type: z.literal("instance.queue"), conversationId: idSchema }),
  z.object({ v: z.literal(1), type: z.literal("instance.result"), id: idSchema, result: jsonSchema.optional(), error: z.string().optional() }),
  z.object({ v: z.literal(1), type: z.literal("instance.message"), workbench: workbenchContextSchema.optional(), workbenchContextOmitted: workbenchContextOmittedSchema.optional(), message: gatewayDeliveryMessageSchema, conversation: conversationSchema, ticketNotice: z.boolean().optional(), agentBus: agentBusDispatchSchema.optional(), groupDiscussion: groupDiscussionDispatchSchema.optional(), groupSession: groupLocalSessionDispatchSchema.optional(), canvasConnected: z.literal(true).optional(), connectedPlugins: z.array(pluginAgentTurnSummarySchema).max(8).optional() }),
  z.object({ v: z.literal(1), type: z.literal("instance.call"), id: idSchema, method: z.string(), params: jsonSchema, timeoutMs: z.number().int().positive().optional() }),
  z.object({ v: z.literal(1), type: z.literal("pong") }),
]);
export interface GatewayCallMeta {
  signal?: AbortSignal;
  deadlineAt?: number;
  onCommitStart?: () => () => void;
}
function throwIfCallAborted(signal?: AbortSignal, deadlineAt?: number): void {
  if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : new Error("gateway_call_timeout"));
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw new Error("gateway_call_timeout");
}
function raceCallAbort<T>(promise: Promise<T> | undefined, signal?: AbortSignal, deadlineAt?: number): Promise<T | undefined> {
  if (!promise) return Promise.resolve(undefined);
  throwIfCallAborted(signal, deadlineAt);
  if (!signal && deadlineAt === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : new Error("gateway_call_timeout"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (deadlineAt !== undefined) {
      const remaining = Math.max(0, deadlineAt - Date.now());
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("gateway_call_timeout"));
      }, remaining);
      timer.unref();
    }
    promise.then(
      (value) => { if (settled) return; settled = true; cleanup(); resolve(value); },
      (error) => { if (settled) return; settled = true; cleanup(); reject(error); },
    );
  });
}
export interface GatewayTransportOptions { url: string; botId: string; secret: string; stateDir: string; engine?: string; model?: string; effort?: string; engineQuotaAccountMatch?: boolean; externalRouteAlertUnconfigured?: boolean; onWarning?: (code: string) => void }
export class GatewayTransport {
  private ws?: WebSocket; private stopped = false; private ready = false; private attempt = 0;
  private fragments = false;
  capabilities: readonly string[] = [];
  private readonly pendingGroupTaskHandoffs = new Set<{ conversationId: string; messageId: string; stopped: boolean }>();
  quotaProofKey?: Uint8Array;
  private readonly replayed = new WeakMap<WebSocket, Set<string>>();
  private readonly retiringUnsupported = new Set<string>();
  private replay: Promise<void> = Promise.resolve();
  private boot?: Promise<void>;
  private bootStarted = false;
  private reconnect?: ReturnType<typeof setTimeout>; private heartbeat?: ReturnType<typeof setInterval>;
  private readyTimeout?: ReturnType<typeof setTimeout>;
  private journal: Request[] = [];
  private readonly journalUpdates: JournalUpdate[] = [];
  private diskWriting = false;
  private diskTail: Promise<void> = Promise.resolve();
  private readonly state: JsonStore<z.infer<typeof journalSchema>>;
  private status: z.infer<typeof botRuntimeStatusSchema>;
  private statusTail: Promise<void> = Promise.resolve();
  private pending = new Map<string, { resolve: (result: Json) => void; reject: (error: Error) => void }>();
  private readonly transient = new Set<string>();
  private readonly pendingDispatchHandoffs = new Set<Promise<void>>();
  private readonly pendingSettingsCommits = new Set<Promise<void>>();
  private readonly pullResultHandoffs = new Map<string, () => void>();
  private receiving = 0;
  private deliveryRecoveryAttempt = 0;
  private readyAt = 0;
  private bootPending = false;
  private partialFrame = false;
  /** A transient socket disconnect keeps requests pending for replay; an
   * explicit worker stop must not start new durable recovery work. */
  throwIfStopped(): void { if (this.stopped) throw new Error("gateway_stopped"); }
  /** Includes admission/approval and publication persistence before runtime
   * activeRuns is populated, so an idle drain cannot cut off accepted work. */
  isBusy(): boolean { return this.receiving > 0 || this.pending.size > 0 || this.journal.length > 0 || this.bootPending || this.partialFrame; }
  onMessage?: (message: GatewayDeliveryMessage, conversation: Conversation, agentBus?: AgentBusDispatch, groupDiscussion?: GroupDiscussionDispatch, workbench?: WorkbenchContext, workbenchContextOmitted?: WorkbenchContextOmitted, ticketNotice?: boolean, groupSession?: GroupLocalSessionDispatch, canvasConnected?: boolean, groupTaskStopped?: boolean, connectedPlugins?: PluginAgentTurnSummary[]) => Promise<void>;
  onQueue?: (conversationId: string) => void;
  onCall?: (method: string, params: Json, meta?: GatewayCallMeta) => Promise<Json>;
  /** Once per process attachment, after old publications and before new input. */
  onBoot?: () => Promise<void>;
  constructor(readonly options: GatewayTransportOptions) {
    const url = new URL(options.url);
    if (url.protocol !== "ws:" || !isLoopback(url.hostname.replace(/^\[|\]$/g, "")) || url.pathname !== "/instance" || url.username || url.password) throw new Error("Gateway requires a loopback ws:// address ending in /instance");
    this.state = new JsonStore(path.join(options.stateDir, "gateway-outbox.json"), (value) => journalSchema.parse(value));
    this.status = { engine: options.engine ?? "", model: options.model ?? "", effort: options.effort ?? "" };
  }
  get httpUrl(): string { return this.options.url.replace(/^ws:/, "http:").replace(/\/instance$/, ""); }
  get authHeader(): string { return `Instance ${this.options.botId}:${this.options.secret}`; }
  async connect(): Promise<void> { this.bootPending ||= !this.bootStarted; this.journal = (await this.state.read({ requests: [] })).requests; this.stopped = false; this.open(); }
  private open(): void {
    if (this.stopped) return;
    const reader = nodeFrameReader();
    const ws = new WebSocket(this.options.url, { maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false, handshakeTimeout: HANDSHAKE_TIMEOUT_MS }); this.ws = ws;
    let awaitingPong = false;
    ws.on("pong", () => { awaitingPong = false; });
    ws.on("open", () => {
      if (this.ws !== ws || this.stopped) { ws.terminate(); return; }
      this.readyTimeout = setTimeout(() => {
        if (this.ws === ws && !this.ready && !this.stopped) { this.options.onWarning?.("gateway_ready_timeout"); ws.terminate(); }
      }, READY_TIMEOUT_MS); this.readyTimeout.unref();
      // Protocol pongs do not wait for metadata reads, database writes or a
      // model turn. A silent socket must recover without timing out the task.
      this.heartbeat = setInterval(() => {
        if (this.ws !== ws || this.stopped || !this.ready) return;
        if (awaitingPong) { this.options.onWarning?.("gateway_heartbeat_timeout"); ws.terminate(); return; }
        awaitingPong = true;
        ws.ping(undefined, undefined, error => { if (error) ws.terminate(); });
        void this.refreshStatus().catch(() => undefined);
      }, HEARTBEAT_MS); this.heartbeat.unref();
      this.statusTail = this.statusTail.then(async () => {
        await this.readStatus();
        // Standalone/manual workers without a Host binding still use their own
        // environment; do not claim that the Host's voice settings apply.
        if (this.ws === ws && !this.stopped) this.send({ v: 1, type: "instance.hello", capabilities: [DEFERRED_DELIVERY_CAPABILITY, TEAMWORK_STOP_CAPABILITY, TEAMWORK_INPUT_STATUS_CAPABILITY, MODEL_REFRESH_CAPABILITY, ...(this.options.engine === "deepseek" ? [DEEPSEEK_SETTINGS_CAPABILITY, QUEUE_STEER_CAPABILITY] : []), CANVAS_AGENT_HOST_CAPABILITY, PLUGIN_AGENT_HOST_CAPABILITY, ...(this.options.engine === "codex" ? [CODEX_PICKER_CATALOG_CAPABILITY] : []), AUDIO_RECORDING_CAPABILITY, ...(this.options.externalRouteAlertUnconfigured ? [EXTERNAL_ROUTE_ALERT_UNCONFIGURED] : []), ENGINE_QUOTA_CAPABILITY, ...(this.options.engineQuotaAccountMatch ? [ENGINE_QUOTA_ACCOUNT_MATCH_CAPABILITY] : []), CONTEXT_USAGE_CAPABILITY, CONVERSATION_HISTORY_CAPABILITY, SPEED_SETTINGS_CAPABILITY, ...(this.status.engine === "pi" ? [PI_SESSION_CAPABILITY] : []), ...(this.status.engine === "claude" ? [NATIVE_INPUT_CAPABILITY, NATIVE_REVIEW_INPUT_CAPABILITY] : []), ...(process.env.TAROBOT_HOST_DIR ? [VOICE_POLICY_CAPABILITY, WIDGET_POLICY_CAPABILITY] : []), FRAGMENT_CAPABILITY, WORKBENCH_DESIGN_OPEN_CAPABILITY, STEERING_WORKBENCH_CAPABILITY, "conversations.tasks.v1", ENGINE_TASK_DETAILS_CAPABILITY, "bot-messages.v1", ...(supportsBotMessageSteerEngine(this.status.engine) ? [BOT_MESSAGE_STEER_CAPABILITY] : []), AGENT_BUS_WORKER_CAPABILITY, AGENT_BUS_LEGACY_WORKER_CAPABILITY, GROUP_DISCUSSION_WORKER_CAPABILITY, GROUP_DISCUSSION_REMOTE_WORKER_CAPABILITY, GROUP_HANDOFFS_CAPABILITY, GROUP_PROJECT_TASKS_CAPABILITY, GROUP_ROOM_MEMBER_IDENTITY_CAPABILITY, ...((PROMPT_QUEUE_ENGINES as readonly string[]).includes(this.status.engine) ? [PROMPT_QUEUE_CAPABILITY, ...(this.onQueue ? [PROMPT_QUEUE_PULL_CAPABILITY] : [])] : [])], botId: this.options.botId, secret: this.options.secret, ...this.status });
      }).catch(() => undefined);
    });
    ws.on("message", (data) => {
      if (this.ws !== ws || this.stopped) return;
      try { const value = reader.read(data.toString()); this.partialFrame = reader.hasPendingTransfer(); if (value !== undefined) {
        this.receiving++;
        void this.receive(value, ws).catch(() => { this.options.onWarning?.("gateway_receive_failed"); ws.terminate(); }).finally(() => { this.receiving--; });
      } }
      catch { this.options.onWarning?.("gateway_receive_failed"); ws.terminate(); }
    });
    ws.on("error", () => this.options.onWarning?.("gateway_connection_failed"));
    ws.on("close", () => {
      reader.clear();
      if (this.ws !== ws) return;
      this.partialFrame = false;
      for (const id of this.transient) { this.pending.get(id)?.reject(new Error("gateway_disconnected")); this.pending.delete(id); }
      this.transient.clear();
      for (const release of this.pullResultHandoffs.values()) release();
      this.pullResultHandoffs.clear();
      // A hello followed immediately by Hub-side dispatch failure is not a
      // recovered connection. Retain backoff across these rapid attachments.
      if (this.ready && !this.deliveryRecoveryAttempt && Date.now() - this.readyAt >= 30_000) this.attempt = 0;
      this.ready = false; this.quotaProofKey = undefined; if (this.heartbeat) clearInterval(this.heartbeat);
      if (this.readyTimeout) clearTimeout(this.readyTimeout);
      if (!this.stopped) { this.reconnect = setTimeout(() => this.open(), Math.min(15_000, 250 * 2 ** Math.min(this.attempt++, 6))); this.reconnect.unref(); }
    });
  }
  private send(value: unknown): void {
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) void writeFrame(ws, value, this.fragments).catch(() => ws.terminate());
  }
  private async readStatus(): Promise<{ stale: boolean }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const file = path.join(this.options.stateDir, "config.json");
      const reading = (async () => {
        while (this.pendingSettingsCommits.size > 0) await Promise.all([...this.pendingSettingsCommits]);
        if ((await stat(file)).size > 256 * 1024) return;
        const config = z.object({ engine: z.string().max(64).optional(), model: z.string().max(512).optional(), effort: z.string().max(32).optional(), workspacePath: z.string().max(4096).optional() }).refine(value => value.engine === "pi" || value.engine === "omp" || value.engine === "opencode" || value.engine === "deepseek" || !value.model || value.model.length <= 128).parse(JSON.parse(await readFile(file, { encoding: "utf8", signal: controller.signal })));
        const rawWorkspace = config.workspacePath?.trim();
        const workspacePath = rawWorkspace ? path.resolve(rawWorkspace) : path.resolve(path.join(this.options.stateDir, "workspace"));
        return botRuntimeStatusSchema.parse({ engine: config.engine ?? this.options.engine ?? "", model: config.model ?? "", effort: config.effort ?? "", workspacePath });
      })();
      const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => { timedOut = true; controller.abort(); this.options.onWarning?.("gateway_metadata_read_timeout"); resolve(undefined); }, 2000); timer.unref(); });
      const status = await Promise.race([reading, timeout]);
      // A late read must not overwrite metadata from a newer refresh.
      if (status && this.pendingSettingsCommits.size === 0) this.status = status;
      return { stale: timedOut || this.pendingSettingsCommits.size > 0 };
    } catch { /* Keep the last valid metadata; never publish config contents/errors. */ return { stale: timedOut || this.pendingSettingsCommits.size > 0 }; }
    finally { if (timer) clearTimeout(timer); controller.abort(); }
  }
  /** No journal entries: publish current metadata after commands and heartbeats,
   * including edits made outside the App. Serialized reads cannot race back. */
  refreshStatus(): Promise<void> {
    const update = this.statusTail.then(async () => {
      if (this.stopped || !this.ready) return;
      const { stale } = await this.readStatus();
      // Never publish stale cached metadata while an irrevocable config rename is still committing (#343).
      if (!this.stopped && this.ready && !stale) this.send({ v: 1, type: "ping", status: this.status });
    });
    this.statusTail = update.catch(() => undefined); return this.statusTail;
  }
  private beginDispatchHandoff(): () => void {
    let done!: () => void;
    const handoff = new Promise<void>((resolve) => { done = resolve; });
    this.pendingDispatchHandoffs.add(handoff);
    return () => {
      if (this.pendingDispatchHandoffs.delete(handoff)) done();
    };
  }
  stopPendingGroupTaskHandoffs(conversationId: string, messageId?: string): boolean {
    let stopped = false;
    for (const handoff of this.pendingGroupTaskHandoffs) {
      if (handoff.conversationId !== conversationId || (messageId && handoff.messageId !== messageId) || handoff.stopped) continue;
      handoff.stopped = true;
      stopped = true;
    }
    return stopped;
  }
  private async waitForPendingDispatchHandoffs(signal?: AbortSignal, deadlineAt?: number): Promise<void> {
    for (;;) {
      throwIfCallAborted(signal, deadlineAt);
      const pending = [...this.pendingDispatchHandoffs];
      if (pending.length === 0) return;
      await raceCallAbort(Promise.all(pending), signal, deadlineAt);
    }
  }
  private async receive(value: unknown, ws = this.ws): Promise<void> {
    if (this.stopped || this.ws !== ws || ws?.readyState !== WebSocket.OPEN) return;
    const frame = inboundSchema.parse(value);
    if (frame.type === "instance.ready") {
      if (this.ready) return;
      if (this.readyTimeout) clearTimeout(this.readyTimeout);
      this.capabilities = frame.capabilities ?? [];
      this.quotaProofKey = frame.quotaProofKey ? Buffer.from(frame.quotaProofKey, "hex") : undefined;
      this.ready = true; this.readyAt = Date.now(); this.fragments = frame.capabilities?.includes(FRAGMENT_CAPABILITY) ?? false;
      if (ws) this.replayed.set(ws, new Set());
      this.replay = (async () => { if (ws) for (const request of [...this.journal]) {
        // A superseding socket can continue with other committed requests
        // while the old replay's unsupported entry is being retired.
        if (this.retiringUnsupported.has(request.id)) continue;
        // A Hub rollback may leave capability-gated requests in the durable
        // outbox. Old strict method schemas would close the whole connection;
        // retire only this unsupported evidence, preserving replies/root logs.
        const lateReplyUnsupported = request.method === "groupDiscussion.lateReply" && !this.capabilities.includes(GROUP_DISCUSSION_LATE_REPLY_CAPABILITY);
        if (request.method === "input.progress" && !this.capabilities.includes(NATIVE_INPUT_CAPABILITY) || request.method === "run.scope.write" && !this.capabilities.includes(RUN_SCOPES_CAPABILITY) || request.method === "steer.outcome" && !this.capabilities.includes(STEERING_OUTCOME_CAPABILITY) || lateReplyUnsupported) {
          this.retiringUnsupported.add(request.id);
          try { await this.persist(entries => entries.filter(value => value.id !== request.id)); }
          finally { this.retiringUnsupported.delete(request.id); }
          const reason = lateReplyUnsupported ? "group_discussion_late_reply_unsupported"
            : request.method === "input.progress" ? "native_input_unsupported" : request.method === "steer.outcome" ? "steering_outcome_unsupported" : "run_scopes_unsupported";
          this.pending.get(request.id)?.reject(new Error(reason)); this.pending.delete(request.id);
          continue;
        }
        if (!this.fragments && Buffer.byteLength(JSON.stringify(request)) > MAX_FRAME_BYTES) { this.pending.get(request.id)?.reject(new Error("hub_update_required")); this.pending.delete(request.id); this.options.onWarning?.("hub_update_required"); continue; }
        this.replayed.get(ws)!.add(request.id);
        await writeFrame(ws, request, this.fragments);
      } })();
      if (!this.bootStarted) {
        this.bootPending = true;
        const boot = this.replay.then(() => {
          // A new socket may attach while an old replay is waiting for disk IO.
          // Only the current socket may start recovery; once started, preserve
          // that same barrier across every later reconnect.
          if (this.stopped || this.ws !== ws || ws?.readyState !== WebSocket.OPEN) return;
          this.bootStarted = true; return this.onBoot?.();
        }).catch(() => {
          this.options.onWarning?.("gateway_boot_recovery_failed");
        }).finally(() => { if (this.boot === boot) this.bootPending = false; });
        this.boot = boot;
      }
      await this.replay;
      return;
    }
    if (frame.type === "instance.result") {
      const pending = this.pending.get(frame.id);
      if (this.transient.delete(frame.id)) {
        this.pending.delete(frame.id);
        if (!frame.error && frame.id.startsWith("pull_") && frame.result !== null && frame.result !== undefined) {
          this.pullResultHandoffs.set(frame.id, this.beginDispatchHandoff());
        }
        if (frame.error) pending?.reject(new Error(frame.error)); else pending?.resolve(frame.result ?? null);
        return;
      }
      try { await this.persist(entries => entries.filter(request => request.id !== frame.id)); }
      catch (error) { this.reconnectAfterDeliveryFailure(); throw error; }
      this.pending.delete(frame.id);
      if (frame.error) pending?.reject(new Error(frame.error)); else pending?.resolve(frame.result ?? null); return;
    }
    if (frame.type === "instance.message" || frame.type === "instance.queue") {
      const releaseHandoff = frame.type === "instance.message" ? this.beginDispatchHandoff() : undefined;
      const groupTaskHandoff = frame.type === "instance.message" && frame.groupSession?.taskId
        ? { conversationId: frame.conversation.id, messageId: frame.message.id, stopped: false } : undefined;
      if (groupTaskHandoff) this.pendingGroupTaskHandoffs.add(groupTaskHandoff);
      try {
        await this.replay; await this.boot;
        // The replacement connection redelivers pending input. Do not let an
        // old callback cross the boot barrier after shutdown or reconnect.
        if (this.stopped || this.ws !== ws || ws?.readyState !== WebSocket.OPEN) return;
        if (frame.type === "instance.queue") { this.onQueue?.(frame.conversationId); return; }
        await this.onMessage?.(frame.message, frame.conversation, frame.agentBus, frame.groupDiscussion, frame.workbench, frame.workbenchContextOmitted, frame.ticketNotice, frame.groupSession, frame.canvasConnected, groupTaskHandoff?.stopped, frame.connectedPlugins); return;
      } finally {
        if (groupTaskHandoff) this.pendingGroupTaskHandoffs.delete(groupTaskHandoff);
        releaseHandoff?.();
      }
    }
    if (frame.type === "instance.call") {
      const isSettingsMutation = frame.method === "model.set" || frame.method === "model.codexCatalog.set" || frame.method === "effort.set" || frame.method === "speed.set";
      let callAbort: AbortController | undefined;
      let deadlineAt: number | undefined;
      let callTimer: ReturnType<typeof setTimeout> | undefined;
      let onWsClose: (() => void) | undefined;
      if (isSettingsMutation) {
        const hubTimeoutMs = frame.timeoutMs ?? 18_000;
        const marginMs = Math.min(2_000, Math.max(100, Math.floor(hubTimeoutMs * 0.2)));
        const waitBudgetMs = Math.max(50, hubTimeoutMs - marginMs);
        deadlineAt = Date.now() + waitBudgetMs;
        callAbort = new AbortController();
        callTimer = setTimeout(() => { callAbort?.abort(new Error("gateway_call_timeout")); }, waitBudgetMs);
        callTimer.unref();
        onWsClose = () => { callAbort?.abort(new Error("gateway_disconnected")); };
        ws?.once("close", onWsClose);
      }
      let commitStarted = false;
      const onCommitStart = isSettingsMutation
        ? () => {
            commitStarted = true;
            let done!: () => void;
            const commit = new Promise<void>((resolve) => { done = resolve; });
            this.pendingSettingsCommits.add(commit);
            return () => { if (this.pendingSettingsCommits.delete(commit)) done(); };
          }
        : undefined;
      const meta: GatewayCallMeta | undefined = callAbort ? { signal: callAbort.signal, deadlineAt, onCommitStart } : undefined;
      try {
        if (isSettingsMutation) {
          await raceCallAbort(this.replay, callAbort?.signal, deadlineAt);
          await raceCallAbort(this.boot, callAbort?.signal, deadlineAt);
          await this.waitForPendingDispatchHandoffs(callAbort?.signal, deadlineAt);
          if (this.stopped || this.ws !== ws || ws?.readyState !== WebSocket.OPEN) return;
          throwIfCallAborted(callAbort?.signal, deadlineAt);
        }
        const result = await this.onCall?.(frame.method, frame.params, meta);
        if (!this.stopped && this.ws === ws) this.send({ v: 1, type: "instance.result", id: frame.id, result: result ?? null });
      } catch (err) {
        if (!this.stopped && this.ws === ws && ws?.readyState === WebSocket.OPEN) {
          // Only report confirmed pre-commit timeout when the irrevocable rename never began (#343).
          const isPreCommitTimeout = !commitStarted && err instanceof Error && err.message === "gateway_call_timeout";
          this.send({ v: 1, type: "instance.result", id: frame.id, error: isPreCommitTimeout ? "gateway_call_timeout" : "gateway_call_failed" });
        }
      } finally {
        if (callTimer) clearTimeout(callTimer);
        if (onWsClose) ws?.off("close", onWsClose);
        await this.refreshStatus();
      }
    }
  }
  private persist(apply: JournalUpdate["apply"]): Promise<void> {
    const accepted = new Promise<void>((resolve, reject) => this.journalUpdates.push({ apply, resolve, reject }));
    if (!this.diskWriting) {
      this.diskWriting = true;
      this.diskTail = this.diskTail.then(() => this.writeJournalBatches());
    }
    return accepted;
  }

  private async writeJournalBatches(): Promise<void> {
    try {
      while (this.journalUpdates.length) {
        const batch = this.journalUpdates.splice(0, MAX_JOURNAL_BATCH);
        const applied: JournalUpdate[] = [];
        let requests = [...this.journal];
        for (const update of batch) {
          try { requests = update.apply(requests); applied.push(update); }
          catch (error) { update.reject(error); }
        }
        if (!applied.length) continue;
        try {
          // Replay sees the last successful snapshot only. Complete callers in
          // call order and only after the shared atomic write finishes.
          await this.state.write({ requests });
          this.journal = requests;
          for (const update of applied) update.resolve();
        } catch (error) {
          for (const update of applied) update.reject(error);
        }
      }
    } finally { this.diskWriting = false; }
  }
  /** Workbench calls address ephemeral App windows: never persist or replay. */
  async requestLive(method: string, params: unknown, signal?: AbortSignal): Promise<Json> {
    this.throwIfStopped(); signal?.throwIfAborted();
    // A Hub without the canvas agent methods closes the Bot socket on them.
    if (method.startsWith("canvas.agent.") && !this.capabilities.includes(CANVAS_AGENT_HOST_CAPABILITY)) throw new Error("canvas_agent_unsupported");
    if (method.startsWith("plugin.agent.") && !this.capabilities.includes(PLUGIN_AGENT_HOST_CAPABILITY)) throw new Error("plugin_agent_unsupported");
    if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) throw new Error("gateway_disconnected");
    const id = `live_${randomBytes(16).toString("hex")}`;
    const result = new Promise<Json>((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.transient.add(id); });
    const reject = (reason: string) => { this.pending.get(id)?.reject(new Error(reason)); this.pending.delete(id); this.transient.delete(id); };
    const abort = () => reject("workbench_outcome_unknown");
    const timer = setTimeout(() => reject("workbench_outcome_unknown"), 35_000); timer.unref();
    signal?.addEventListener("abort", abort, { once: true });
    try { this.send({ v: 1, type: "instance.request", id, method, params }); return await result; }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); this.pending.delete(id); this.transient.delete(id); }
  }
  async request(method: string, params: unknown): Promise<Json> {
    return this.enqueue(method, params).response;
  }
  /** A pull is a live execution-slot reservation, never a durable command to
   * replay after that slot is gone. A lost claim is recovered as fenced input
   * on reattachment through GatewayReceipts, just like a lost push delivery. */
  async takeQueued(
    conversationId: string,
    onAccepted?: (payload: { message: GatewayDeliveryMessage; conversation: Conversation; workbench?: WorkbenchContext; workbenchContextOmitted?: WorkbenchContextOmitted; ticketNotice?: boolean; groupSession?: GroupLocalSessionDispatch; canvasConnected?: boolean; connectedPlugins?: PluginAgentTurnSummary[] }) => void,
  ): Promise<{ message: GatewayDeliveryMessage; conversation: Conversation; workbench?: WorkbenchContext; workbenchContextOmitted?: WorkbenchContextOmitted; ticketNotice?: boolean; groupSession?: GroupLocalSessionDispatch; canvasConnected?: boolean; connectedPlugins?: PluginAgentTurnSummary[] } | null> {
    this.throwIfStopped();
    if (!this.capabilities.includes(PROMPT_QUEUE_PULL_CAPABILITY)) throw new Error("queue_unsupported");
    const ws = this.ws;
    if (!this.ready || ws?.readyState !== WebSocket.OPEN) throw new Error("gateway_disconnected");
    const id = `pull_${randomBytes(16).toString("hex")}`;
    const result = new Promise<Json>((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.transient.add(id); });
    const timer = setTimeout(() => { this.pending.get(id)?.reject(new Error("gateway_queue_timeout")); this.pending.delete(id); this.transient.delete(id); ws.terminate(); }, 10_000); timer.unref();
    this.send({ v: 1, type: "instance.request", id, method: "queue.take", params: { conversationId } });
    try {
      const parsed = z.object({ message: gatewayDeliveryMessageSchema, conversation: conversationSchema, workbench: workbenchContextSchema.optional(), workbenchContextOmitted: workbenchContextOmittedSchema.optional(), ticketNotice: z.boolean().optional(), groupSession: groupLocalSessionDispatchSchema.optional(), canvasConnected: z.literal(true).optional(), connectedPlugins: z.array(pluginAgentTurnSummarySchema).max(8).optional() }).nullable().parse(await result);
      if (parsed) onAccepted?.(parsed);
      return parsed;
    } finally {
      clearTimeout(timer);
      const releaseHandoff = this.pullResultHandoffs.get(id);
      if (releaseHandoff) {
        this.pullResultHandoffs.delete(id);
        releaseHandoff();
      }
    }
  }
  /** Separates durable outbox acceptance from the Hub's response. Requests are
   * journaled, sent and replayed in call order, so once `persisted` resolves a
   * later request (such as an input's ack) cannot overtake this one, even while
   * earlier responses are slow or the Hub is disconnected. */
  enqueue(method: string, params: unknown): { persisted: Promise<void>; response: Promise<Json> } {
    this.throwIfStopped();
    if (method.startsWith("history.") && !["history.anchor", "history.result"].includes(method)) throw new Error("history_requires_live_request");
    if (method.startsWith("history.") && !this.capabilities.includes(CONVERSATION_HISTORY_CAPABILITY)) throw new Error("history_unsupported");
    if (method.startsWith("workbench.")) throw new Error("workbench_requires_live_request");
    if (method.startsWith("canvas.agent.")) throw new Error("canvas_agent_requires_live_request");
    if (method.startsWith("plugin.agent.")) throw new Error("plugin_agent_requires_live_request");
    if (method === "queue.take") throw new Error("queue_pull_requires_live_slot");
    if (method === "run.scope.write" && !this.capabilities.includes(RUN_SCOPES_CAPABILITY)) throw new Error("run_scopes_unsupported");
    if (method === "input.progress" && !this.capabilities.includes(NATIVE_INPUT_CAPABILITY)) throw new Error("native_input_unsupported");
    if (method === "steer.outcome" && !this.capabilities.includes(STEERING_OUTCOME_CAPABILITY)) throw new Error("steering_outcome_unsupported");
    const request = requestSchema.parse({ v: 1, type: "instance.request", id: `rpc_${randomBytes(16).toString("hex")}`, method, params: JSON.parse(JSON.stringify(params)) });
    const checkSize = () => {
      if (this.ready && !this.fragments && Buffer.byteLength(JSON.stringify(request)) > MAX_FRAME_BYTES) {
        this.options.onWarning?.("hub_update_required");
        throw new Error("hub_update_required");
      }
    };
    // Reject known-undeliverable new requests before they enter the durable
    // outbox. Retrying them must not accumulate work the old Hub cannot read.
    // Previously journaled/offline requests remain intact for a Hub upgrade.
    checkSize();
    const response = new Promise<Json>((resolve, reject) => this.pending.set(request.id, { resolve, reject }));
    // Register a handler immediately; a disconnect during fsync cannot produce
    // an unhandled rejection before the caller begins awaiting the response.
    void response.catch(() => undefined);
    const persisted = this.persist(entries => { checkSize(); entries.push(request); return entries; });
    const sent = persisted.then(async () => {
      // Replay can be replaced while an old disk write is pending. Wait for
      // the current generation before sending, preserving its order/dedup set.
      for (;;) { const replay = this.replay; await replay.catch(() => undefined); if (replay === this.replay) break; }
      checkSize();
      if (this.ready && (!this.ws || !this.replayed.get(this.ws)?.delete(request.id))) this.send(request);
    });
    void persisted.catch(() => undefined);
    void sent.catch(() => { this.pending.delete(request.id); });
    return { persisted, response: sent.then(() => response) };
  }
  /** Retry a fenced delivery after an uncertain local persistence failure.
   * Receipts/outbox replay decide the outcome; never synthesize an ack. */
  reconnectAfterDeliveryFailure(): void {
    if (!this.stopped) {
      // A successful hello alone does not mean a broken disk recovered. Keep
      // exponential backoff until an actual delivery receipt is settled.
      this.attempt = Math.max(this.attempt, Math.min(6, this.deliveryRecoveryAttempt++));
      this.options.onWarning?.("gateway_delivery_recovery"); this.ws?.terminate();
    }
  }
  deliverySettled(): void { this.deliveryRecoveryAttempt = 0; this.attempt = 0; }
  async disconnect(): Promise<void> {
    this.stopped = true; this.ready = false; this.quotaProofKey = undefined; if (this.reconnect) clearTimeout(this.reconnect); if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.readyTimeout) clearTimeout(this.readyTimeout);
    this.ws?.terminate(); for (const p of this.pending.values()) p.reject(new Error("gateway_stopped")); this.pending.clear(); this.transient.clear(); await this.boot; await this.diskTail; await this.statusTail;
  }
}
export async function readGatewaySecret(file: string): Promise<string> {
  const metadata = await stat(file);
  if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) throw new Error("Gateway key must be owner-only (0600)");
  const secret = (await readFile(file, "utf8")).trim();
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) throw new Error("invalid_gateway_key");
  return secret;
}
