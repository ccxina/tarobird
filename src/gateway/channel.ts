import { WORKBENCH_DESIGN_OPEN_CAPABILITY, WORKBENCH_SLIDES_CAPABILITY, isSlidesRequest, designOperationCapability, workbenchDesignError } from "../client-protocol/workbench-design.js";
import { WORKBENCH_CAPABILITY, WORKBENCH_MARKDOWN_CAPABILITY, workbenchReceiptSchema, workbenchPublishedSource, workbenchContextSchema, workbenchContextOmittedSchema, type WorkbenchSource, type WorkbenchRequest, type WorkbenchContext, type WorkbenchContextOmitted } from "../client-protocol/workbench.js";
import { STEERING_WORKBENCH_CAPABILITY } from "../client-protocol/steering.js";
import { widgetsEnabled } from "../runtime/widget-policy.js";
import { CANVAS_AGENT_HOST_CAPABILITY } from "../client-protocol/infinite-canvas.js";
import { PLUGIN_AGENT_HOST_CAPABILITY, pluginAgentTurnSummarySchema, type PluginAgentTurnSummary } from "../client-protocol/plugin-agent.js";
import { backgroundTaskSchema } from "../client-protocol/background-task.js";
import { BACKGROUND_TASK_GROUP_CAPABILITY, backgroundTaskGroupSourceSchema } from "../client-protocol/background-task-group.js";
import { scopedTaskLabelSchema } from "../client-protocol/engine-tasks.js";
import { summarizeRecordedChanges } from "../core/recorded-diff.js";
import { RUN_CHANGES_CAPABILITY } from "../client-protocol/run-changes.js";
import { queueNoticeSchema } from "../client-protocol/queue-notice.js";
import { transcriptionStateSchema } from "../client-protocol/voice-presentation.js";
import { runSteerMarksSchema } from "../client-protocol/run-steer-marks.js";
import { publicThinkingPreview } from "../client-protocol/run-thinking.js";
import { publicPlanPreview, runPlanActivity } from "../client-protocol/run-plan.js";
import { attachmentMime } from "../client-protocol/attachment-mime.js";
import { RUN_CAPABILITY, RUN_SCOPES_CAPABILITY, isRunActive, anyRun, nativeRun, runOutcomeHintSchema, runSummarySchema, scopedJournal, type RunEntry, type ScopedJournal } from "../client-protocol/run.js";
import { deliveryTurnOutcomeSchema, type DeliveryTurnOutcome } from "../client-protocol/bot-messages.js";
import { routeAlertSchema } from "../hub/route-monitor.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { widgetBlock, type WidgetInput } from "../client-protocol/widget.js";
import { validateWidget } from "../runtime/widget.js";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import path from "node:path";
import type { CardActionEvent, CommentEvent, NormalizedMessage, RejectEvent } from "../core/channel-events.js";
import { z } from "zod";
import { CHUNK_BYTES, blocksText, conversationSchema, idSchema, messageSchema, type Block, type CardElement, type Conversation, type Json, type Message } from "../client-protocol/index.js";
import { newId } from "../hub/store.js";
import { withChannelProfile } from "./platform-profile.js";
import { recordFinalArtifact } from "../core/channel-profile.js";
import { messageAttachmentIds } from "../client-protocol/forwarding.js";
import type { CardUpdateOptions, CoreFetchedMessage, CoreRuntimeChannelLike, CoreSendOptions, CoreStreamControllerLike } from "../core/types.js";
import { translateCard } from "./card-translator.js";
import { GatewayTransport, type GatewayCallMeta, type GatewayDeliveryMessage } from "./transport.js";
import { DEFERRED_DELIVERY_CAPABILITY } from "../client-protocol/instance.js";
import { GatewayReceipts, ReceiptDeferredError } from "./receipts.js";
import { GatewayRunWriter } from "./run-writer.js";
import type { GroupDiscussionDispatch } from "../client-protocol/group-discussion.js";
import { GROUP_DISCUSSION_PEER_ADMISSION_CAPABILITY } from "../client-protocol/group-discussion-peer.js";
import type { GroupLocalSessionDispatch } from "../client-protocol/group-members.js";
import type { AgentBusDispatch } from "../client-protocol/agent-bus.js";
import { groupDiscussionPrompt } from "./group-discussion.js";
import type { CronExecutor } from "../runtime/cron-scheduler.js";
import { raceAbort } from "../runtime/abort-race.js";
import { APP_USER_STOP_REASON } from "../runtime/turn-cancellation.js";
import { buildCoreGroupTaskKey, type CoreGroupTaskTurn } from "../core/message-normalizer.js";

const context = new AsyncLocalStorage<{ conversationId: string; messageId?: string; workbench?: WorkbenchContext; workbenchContextOmitted?: WorkbenchContextOmitted; queueSlot?: boolean; canvasConnected?: boolean; connectedPlugins?: PluginAgentTurnSummary[]; ticket?: Conversation["ticket"]; botSource?: Message["botSource"]; teamworkHandoff?: boolean; ticketNotice?: boolean; groupDiscussion?: GroupDiscussionDispatch; groupSession?: GroupLocalSessionDispatch; groupTaskBinding?: Conversation; admit?: () => void; turnConfigReady?: () => void; turnOutcome?: DeliveryTurnOutcome }>();
const MAX_ACTIVE_GROUP_TASK_TURNS = 2;
const inputSchema = z.object({ widget: z.unknown().optional(), text: z.string().optional(), markdown: z.string().optional(), card: z.unknown().optional(), post: z.unknown().optional(), image: z.unknown().optional(), file: z.unknown().optional(), audio: z.unknown().optional(), video: z.unknown().optional() });
/** Upload failed before any publish request. Safe to repair with a new call ID. */
export class GatewayArtifactUploadError extends Error {
  constructor(readonly code: "upload_failed" | "too-large", readonly status?: number, readonly index?: number) { super(code); }
}
export interface GatewayArtifact {
  bytes: Buffer; name: string; mime: string; kind: "file" | "image" | "audio" | "video"; caption?: string;
}
export class GatewayChannel implements CoreRuntimeChannelLike {
  readonly profile = "gateway" as const;
  private readonly events = new EventEmitter();
  private readonly messageCache = new Map<string, { message: Message; bytes: number }>();
  private cachedMessageBytes = 0;
  private readonly conversations = new Map<string, Conversation>();
  private readonly processing = new Set<string>();
  private readonly processingConversations = new Map<string, string>();
  async conversationWorkspace(conversationId: string): Promise<string | undefined> {
    const activeTurn = context.getStore();
    const boundSession = activeTurn && activeTurn.conversationId === conversationId && !activeTurn.groupDiscussion
      ? activeTurn.groupSession
      : undefined;
    if (boundSession?.workspacePath) return boundSession.workspacePath;
    const targetId = boundSession?.sessionId ?? conversationId;
    const cached = this.conversations.get(targetId);
    const known = cached?.ticket?.workspace ?? cached?.workspacePath;
    if (known) return known;
    try {
      const fetched = conversationSchema.parse(await this.transport.request("conversation", { conversationId: targetId }));
      this.conversations.set(fetched.id, fetched);
      return fetched.ticket?.workspace ?? fetched.workspacePath;
    } catch { return undefined; }
  }
  isConversationProcessing(conversationId: string): boolean { return [...this.processingConversations.values()].includes(conversationId); }
  isInputProcessing(conversationId: string, messageId: string): boolean { return this.processingConversations.get(messageId) === conversationId; }
  isInputQueued(conversationId: string, messageId: string): boolean {
    return this.isInputProcessing(conversationId, messageId) && this.pendingTurnStartups.has(messageId);
  }
  recordTurnOutcome(outcome: DeliveryTurnOutcome): void {
    const activeTurn = context.getStore();
    if (!activeTurn) return;
    const parsed = deliveryTurnOutcomeSchema.safeParse(outcome);
    if (parsed.success) activeTurn.turnOutcome = parsed.data;
  }
  hasRecordedTurnOutcome(): boolean { return context.getStore()?.turnOutcome !== undefined; }
  private readonly processingAgentBus = new Map<string, string>();
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly groupTaskTurns = new Map<string, { conversationId: string; controller: AbortController }>();
  private activeGroupTasks = 0;
  private readonly groupTaskWaiters = new Set<() => void>();
  private readonly pendingTurnStartups = new Map<string, Promise<void>>();
  private readonly receipts: GatewayReceipts;
  private runWriter: GatewayRunWriter;
  private scopedRunWriter: GatewayRunWriter;
  private readonly updates = new Map<string, Promise<void>>();
  private segmentCardSeq = 0;
  private readonly tasks = new Set<Promise<void>>();
  private disconnecting = false;
  private receiveMessage!: (message: GatewayDeliveryMessage, conversation: Conversation, agentBus?: AgentBusDispatch, groupDiscussion?: GroupDiscussionDispatch, queueSlot?: boolean, workbench?: WorkbenchContext, workbenchContextOmitted?: WorkbenchContextOmitted, ticketNotice?: boolean, groupSession?: GroupLocalSessionDispatch, canvasConnected?: boolean, groupTaskStopped?: boolean, connectedPlugins?: PluginAgentTurnSummary[]) => Promise<void>;
  prepareConversation?: CoreRuntimeChannelLike["prepareConversation"];
  canSteerConversation?: (chatId: string) => Promise<boolean>;
  /** A replayed Agent Bus input can carry a stop issued while it was running. */
  onAgentBusStopRequested?: (runId: string) => void;
  onCall?: (method: string, params: Json, meta?: GatewayCallMeta) => Promise<Json>;
  runCron?: CronExecutor;
  beforeDisconnect?: () => void | Promise<void>;
  /** Drain service-owned work after pending transport requests are cancelled. */
  afterDisconnect?: () => void | Promise<void>;
  /** Stops pulling new queued prompts while waiting for an idle restart or drain. */
  pauseQueueAdmission?: () => void;
  /** Resumes pulling queued prompts if a drain is cancelled with no restart pending. */
  resumeQueueAdmission?: () => void;
  /** True when the worker is retiring/draining and must defer unstarted inputs for replay. */
  shouldDeferNewInput?: () => boolean;
  /** A successful durable receipt can outlive its final run-card publication. */
  private readonly teamworkTurns = new Map<string, { conversationId: string; controller: AbortController; engineEntered: boolean }>();
  private readonly teamworkSessions = new Map<string, { conversationId: string; conversationKey: string }>();
  onRecoveredDelivery?: () => Promise<void>;
  isBusy(): boolean { return this.processing.size > 0 || this.tasks.size > 0 || this.updates.size > 0 || this.runWriter.isBusy() || this.scopedRunWriter.isBusy() || this.transport.isBusy(); }
  constructor(readonly transport: GatewayTransport) {
    this.receipts = new GatewayReceipts(transport.options.stateDir);
    this.runWriter = new GatewayRunWriter(input => transport.request("run.write", input));
    this.scopedRunWriter = new GatewayRunWriter(input => transport.request("run.scope.write", input));
    this.receiveMessage = async (deliveryMessage, conversation, agentBus, groupDiscussion, queueSlot = false, workbench, workbenchContextOmitted, ticketNotice, groupSession, canvasConnected, groupTaskStopped, connectedPlugins) => {
      const { teamworkTurn, teamworkBackground, teamworkHandoff, teamworkScoped, groupSchedule, ...message } = deliveryMessage;
      if (this.processing.has(message.id)) { if (agentBus?.stopRequested) this.onAgentBusStopRequested?.(agentBus.runId); return; }
      if (this.shouldDeferNewInput?.()) {
        await this.reportDeferredDelivery(message.id, conversation.id);
        return;
      }
      // Only an explicit Host delivery can create one of these scopes. A
      // request ID, system-looking text, or clientMsgId cannot select it.
      const groupTask: CoreGroupTaskTurn | undefined = groupSession?.taskId ? {
        id: groupSession.taskId, memberConversationId: groupSession.sessionId, controller: new AbortController(),
      } : undefined;
      if (groupTask) {
        if (groupTaskStopped) groupTask.controller.abort(APP_USER_STOP_REASON);
        this.groupTaskTurns.set(message.id, { conversationId: conversation.id, controller: groupTask.controller });
      }
      const teamworkController = teamworkScoped && !groupTask ? new AbortController() : undefined;
      if (teamworkController) this.teamworkTurns.set(message.id, { conversationId: conversation.id, controller: teamworkController, engineEntered: false });
      this.processing.add(message.id); this.processingConversations.set(message.id, conversation.id); if (agentBus) this.processingAgentBus.set(message.id, agentBus.runId); this.rememberMessage(message); this.conversations.set(conversation.id, conversation);
      const admissionKey = groupTask ? buildCoreGroupTaskKey(conversation.id, groupTask.memberConversationId, groupTask.id) : conversation.id;
      const previous = this.admissions.get(admissionKey);
      let release!: () => void;
      const admitted = new Promise<void>((resolve) => { release = resolve; });
      this.admissions.set(admissionKey, admitted);
      const admit = () => { release(); if (this.admissions.get(admissionKey) === admitted) this.admissions.delete(admissionKey); };
      let releaseConfigReady!: () => void;
      const turnStartup = new Promise<void>((resolve) => { releaseConfigReady = resolve; });
      if (!groupTask) this.pendingTurnStartups.set(message.id, turnStartup);
      const turnConfigReady = () => {
        if (this.pendingTurnStartups.get(message.id) === turnStartup) this.pendingTurnStartups.delete(message.id);
        releaseConfigReady();
      };
      // Only a Hub-dispatched turn record selects discussion execution, and only
      // for the conversation the Hub froze it for.
      const discussion = groupDiscussion?.conversationId === conversation.id &&
        (conversation.type === "group" && !groupDiscussion.peer || conversation.type === "direct" && groupDiscussion.peer &&
          !conversation.parentId && !conversation.ticket && !conversation.archived && !conversation.hidden && message.conversationId === conversation.id &&
          message.botSource?.requestId === groupDiscussion.turnId && message.clientMsgId?.startsWith("gdpeer_"))
        ? groupDiscussion : undefined;
      // Prefer the explicit Hub-stamped ticketNotice signal; when talking to an
      // older Hub, require the Hub-owned `tn_` clientMsgId prefix so caller-controlled
      // Bot-message request IDs (`bm_*`) can never spoof a Host ticket notice.
      const resolvedTicketNotice = typeof ticketNotice === "boolean"
        ? ticketNotice
        : message.authorType === "user" && !!message.botSource && /^tn_/.test(message.clientMsgId ?? "") && /^tk_/.test(message.botSource.requestId);
      // A Hub-stamped firing of this Bot's own group schedule: the creator's
      // ordinary room post, never a task, discussion, delegated or ticket turn.
      const scheduled = groupSchedule && conversation.type === "group" && !conversation.ticket && message.conversationId === conversation.id
        && message.authorType === "user" && !message.botSource && !agentBus && !groupDiscussion && !groupTask && !teamworkTurn ? groupSchedule : undefined;
      const turnContext = { conversationId: conversation.id, messageId: message.id, workbench: workbenchContextOmitted ? undefined : workbench, workbenchContextOmitted, queueSlot: queueSlot && !groupTask, canvasConnected, ...(connectedPlugins?.length ? { connectedPlugins } : {}), ticket: conversation.ticket, botSource: message.botSource, teamworkHandoff: teamworkHandoff === true, ticketNotice: resolvedTicketNotice, ...(discussion ? { groupDiscussion: discussion } : {}), ...(groupSession ? { groupSession } : {}), groupTaskBinding: undefined as Conversation | undefined, admit: groupTask ? undefined : admit, turnConfigReady, turnOutcome: undefined as DeliveryTurnOutcome | undefined };
      const task = withChannelProfile("gateway", () => context.run(turnContext, async () => {
        let deferred = false;
        let releaseGroupTaskSlot: (() => void) | undefined;
        try {
          if (groupTask) {
            const signal = groupTask.controller.signal;
            if (previous) await raceAbort(() => previous, signal, () => undefined);
            releaseGroupTaskSlot = await this.reserveGroupTaskSlot(signal);
            if (releaseGroupTaskSlot) this.pendingTurnStartups.set(message.id, turnStartup);
          } else await previous;
          // If restart/drain paused admission while waiting behind an earlier
          // turn's admission slot, leave this input un-acked for the replacement worker.
          const assertAdmitted = async () => {
            if (this.shouldDeferNewInput?.()) throw new ReceiptDeferredError();
          };
          await assertAdmitted();
          let executed = false;
          const receipt = await this.receipts.run(`message:${message.id}`, async () => {
          executed = true;
          const cancelled = { turnOutcome: { outcome: "cancelled" } };
          if (groupTask?.controller.signal.aborted) return cancelled;
          if (groupDiscussion && !discussion) throw new Error("group_discussion_invalid_delivery_scope");
          if (groupSession?.peerTask && !groupTask) throw new Error("group_task_invalid_delivery_scope");
          if (groupTask) {
            const target = groupTask.memberConversationId;
            const validSource = groupSession?.peerTask
              ? conversation.type === "direct" && !conversation.parentId && !conversation.ticket && target === conversation.id
                && message.authorType === "user" && message.botSource?.hops === 1 && message.clientMsgId === `gmail_${message.botSource.requestId}`
              : conversation.type === "group" && message.authorType === "system" && message.authorId === "system"
                && message.botSource?.hops === 1 && message.clientMsgId === message.botSource.requestId && /^gho_[a-f0-9]{32}$/.test(message.clientMsgId);
            if (!validSource || message.conversationId !== conversation.id || message.status !== "complete" || conversation.ticket || resolvedTicketNotice || groupDiscussion || agentBus || teamworkTurn) {
              throw new Error("group_task_invalid_delivery_scope");
            }
            const bound = await raceAbort<Conversation | undefined>(async () => conversationSchema.parse(
              await transport.request("conversation", { conversationId: target }),
            ), groupTask.controller.signal, () => undefined);
            if (!bound) return cancelled;
            const expectedType = target === conversation.id ? conversation.type : "direct";
            if (bound.id !== target || bound.archived || !bound.botIds.includes(transport.options.botId) || bound.type !== expectedType
              || (bound.type === "direct" && (bound.hidden || bound.ticket || bound.parentId))) {
              throw new Error("group_task_member_binding_unavailable");
            }
            turnContext.groupTaskBinding = bound;
          }
          // A session-bound local group turn runs inside the member's single-chat session:
          // use that session's saved workspace folder rather than the group conversation's folder.
          const boundGroupSession = !groupTask && !discussion && groupSession?.sessionId !== conversation.id ? groupSession : undefined;
          const sessionWorkspace = boundGroupSession
            ? (boundGroupSession.workspacePath ?? await this.conversationWorkspace(boundGroupSession.sessionId))
            : undefined;
          const taskBinding = turnContext.groupTaskBinding;
          const incoming = this.incoming(message, conversation, taskBinding ? { workspacePath: groupSession?.workspacePath ?? taskBinding.workspacePath } : boundGroupSession ? { workspacePath: sessionWorkspace } : undefined, taskBinding);
          if (teamworkTurn) incoming.teamworkTurn = teamworkTurn;
          if (teamworkBackground) incoming.teamworkBackground = true;
          if (teamworkController) incoming.teamworkController = teamworkController;
          // A discussion input is addressed to this Bot by the Hub. Its engine
          // text is the user's topic; the topic message is the reference parent
          // for attachments only, not a quoted reply context.
          const { replyToMessageId: _quoted, ...unquoted } = incoming;
          const normalized: NormalizedMessage = groupTask ? { ...incoming, groupTask, mentionedBot: true }
            : discussion ? { ...unquoted, content: groupDiscussionPrompt(discussion), mentionedBot: true, groupDiscussion: discussion }
            : { ...incoming, ...(agentBus ? { agentBus } : {}), ...(scheduled ? { groupSchedule: scheduled } : {}) };
          if (message.replyTo) {
            const parent = await this.message(message.replyTo);
            if (parent.conversationId === conversation.id) {
              // The topic itself is not quoted, but an explicit user quote on
              // that topic still uses Core's normal quoted-context handling.
              if (discussion && parent.replyTo) normalized.replyToMessageId = parent.replyTo;
              const previous = this.incoming(parent, conversation).resources;
              for (const resource of previous) if (!normalized.resources.some((r) => r.fileKey === resource.fileKey)) normalized.resources.push(resource);
            }
          }
          // Final synchronous admission boundary immediately before invoking listeners:
          // if restart/drain paused during receipt read/write or read-only reply/workspace
          // lookups, abort without side effects and restore the prior receipt state.
          if (this.shouldDeferNewInput?.()) throw new ReceiptDeferredError();
          if (groupTask?.controller.signal.aborted) return cancelled;
          if (discussion?.peer && transport.capabilities.includes(GROUP_DISCUSSION_PEER_ADMISSION_CAPABILITY)) {
            // A socket handoff or the worker's receipt queue can outlive the
            // lease. Confirm the exact claimed input against the current Hub
            // immediately before handing it to Core.
            let admitted;
            try {
              admitted = await transport.requestLive("groupDiscussion.peer.admit", {
                conversationId: conversation.id, messageId: message.id,
              }, AbortSignal.timeout(4_000));
            } catch {
              transport.reconnectAfterDeliveryFailure();
              throw new ReceiptDeferredError();
            }
            if (this.shouldDeferNewInput?.()) throw new ReceiptDeferredError();
            if (admitted !== true) return cancelled;
          }
          if (teamworkController) {
            let admitted: unknown;
            try {
              admitted = await transport.requestLive("teamwork.admitInput", {
                conversationId: conversation.id, messageId: message.id,
              }, AbortSignal.timeout(4_000));
            } catch {
              transport.reconnectAfterDeliveryFailure();
              throw new ReceiptDeferredError();
            }
            if (this.shouldDeferNewInput?.()) throw new ReceiptDeferredError();
            if (teamworkController.signal.aborted || admitted === "cancelled") return cancelled;
            if (admitted !== "open") return { turnOutcome: { outcome: "failed", cancellationUnconfirmed: true } };
          }
          for (const listener of this.events.listeners("message")) await (listener as (value: NormalizedMessage) => Promise<void>)(normalized);
          return turnContext.turnOutcome ? { turnOutcome: turnContext.turnOutcome } : null;
          }, 0, assertAdmitted);
          if (!receipt.ok) {
            await transport.request("delivery.fail", { messageId: message.id, reason: receipt.error === "operation_interrupted" ? "interrupted" : "failed" });
          }
          const receiptOutcome = receipt.ok && receipt.result && typeof receipt.result === "object" && !Array.isArray(receipt.result)
            ? deliveryTurnOutcomeSchema.safeParse((receipt.result as { turnOutcome?: unknown }).turnOutcome).data
            : undefined;
          await transport.request("ack", { messageId: message.id, ...(receiptOutcome ? { turnOutcome: receiptOutcome } : {}) });
          transport.deliverySettled();
          // The boot sweep deliberately skips pending inputs. A cached success
          // retires that fence without executing the turn, so sweep once more
          // after its ack. The service retains the original boot cutoff; live
          // turns and autonomous work from this worker remain untouched.
          if (!executed && receipt.ok) await this.onRecoveredDelivery?.();
        } catch (error) {
          if (error instanceof ReceiptDeferredError) { deferred = true; return; }
          // A receipt/outbox write may have failed after execution. Reattach so
          // the durable receipt can settle the fence without repeating work.
          transport.reconnectAfterDeliveryFailure();
          this.events.emit("error", error instanceof Error ? error : new Error("gateway_message_failed"));
        }
        finally {
          releaseGroupTaskSlot?.();
          // A cancelled revision can finish while its predecessor is still
          // unwinding. Later revisions must continue to wait for that turn.
          if (groupTask && previous) void previous.then(admit); else admit();
          this.groupTaskTurns.delete(message.id);
          this.teamworkTurns.delete(message.id);
          turnConfigReady(); this.processing.delete(message.id); this.processingConversations.delete(message.id); this.processingAgentBus.delete(message.id);
          // The receipt was rolled back and this attempt no longer owns the
          // input. A resend can now take admission on this same Gateway.
          if (deferred) await this.reportDeferredDelivery(message.id, conversation.id);
          await transport.refreshStatus();
        }
      }));
      this.tasks.add(task);
      void task.finally(() => this.tasks.delete(task)).catch(() => undefined);
      return task;
    };
    transport.onMessage = async (message, conversation, agentBus, groupDiscussion, workbench, workbenchContextOmitted, ticketNotice, groupSession, canvasConnected, groupTaskStopped, connectedPlugins) => { void this.receiveMessage(message, conversation, agentBus, groupDiscussion, false, workbench, workbenchContextOmitted, ticketNotice, groupSession, canvasConnected, groupTaskStopped, connectedPlugins).catch(() => transport.reconnectAfterDeliveryFailure()); };
    transport.onCall = async (method, params, meta) => withChannelProfile("gateway", async () => {
      const p = z.record(z.string(), z.json()).parse(params);
      if (method === "interaction") {
        const data = z.object({ receiptId: z.string(), conversationId: z.string(), messageId: z.string(), userId: z.string(), actionId: z.string(), tag: z.string().default("button"), name: z.string().optional(), value: z.unknown(), values: z.record(z.string(), z.unknown()) }).parse(p);
        return this.receipts.run(`interaction:${data.receiptId}`, async () => {
        const selected = data.values[data.name ?? data.actionId];
        const action = { tag: data.tag, name: data.name, value: data.value, ...(typeof selected === "string" ? { option: selected } : {}), ...(Array.isArray(selected) ? { options: selected } : {}), form_value: data.values };
        const event: CardActionEvent = { receiptId: data.receiptId, chatId: data.conversationId, messageId: data.messageId, operator: { openId: `gwuser_${data.userId}` }, action, raw: { event: { action }, action } };
        await context.run({ conversationId: data.conversationId, messageId: data.messageId }, async () => { for (const listener of this.events.listeners("cardAction")) await (listener as (event: CardActionEvent) => Promise<void>)(event); });
        return null;
        });
      }
      if (method === "route.alert") { const alert = routeAlertSchema.parse(params); return this.receipts.run(`route-alert:${alert.id}`, async () => { if (!this.onCall) throw new Error("route_alert_handler_unavailable"); return this.onCall(method, params, meta); }, 45 * 60_000); }
      if (method === "restart") { const { receiptId } = z.object({ receiptId: z.string().min(1).max(128) }).parse(params); return this.receipts.run(`restart:${receiptId}`, async () => await this.onCall?.(method, params, meta) ?? null); }
      return this.onCall?.(method, params, meta) ?? null;
    });
  }
  on(name: "message", handler: (message: NormalizedMessage) => void | Promise<void>): () => void;
  on(name: "reject", handler: (event: RejectEvent) => void): () => void;
  on(name: "cardAction", handler: (event: CardActionEvent) => void | Promise<void>): () => void;
  on(name: "comment", handler: (event: CommentEvent) => void | Promise<void>): () => void;
  on(name: "error", handler: (error: Error) => void): () => void;
  on(name: string, handler: (...args: never[]) => unknown): () => void {
    const listener = (...args: unknown[]) => (handler as (...values: unknown[]) => unknown)(...args);
    this.events.on(name, listener); return () => this.events.off(name, listener);
  }
  connect(): Promise<void> { this.disconnecting = false; return this.transport.connect(); }
  supportsScopedRunPresentation(): boolean { return !!this.transport.capabilities?.includes(RUN_CAPABILITY) && this.transport.capabilities.includes(RUN_SCOPES_CAPABILITY); }
  inConversation<T>(conversationId: string, operation: () => T): T { return withChannelProfile("gateway", () => context.run({ conversationId }, operation)); }
  currentConversationId(): string | undefined { return context.getStore()?.conversationId; }
  currentMessageId(): string | undefined { return context.getStore()?.messageId; }
  currentTicket(): Conversation["ticket"] { return context.getStore()?.ticket; }
  workbenchContextOmitted(): WorkbenchContextOmitted | undefined { return context.getStore()?.workbenchContextOmitted; }
  async workbenchContext(): Promise<WorkbenchContext | undefined> {
    const turn = context.getStore();
    if (!turn?.messageId || !this.transport.capabilities.includes(WORKBENCH_CAPABILITY) || turn.botSource || turn.groupDiscussion) return undefined;
    if (this.transport.capabilities.includes(STEERING_WORKBENCH_CAPABILITY)) {
      try {
        const live = await this.transport.requestLive("workbench.context", { conversationId: turn.conversationId, contextMessageId: turn.messageId }, AbortSignal.timeout(5_000));
        return live == null ? undefined : workbenchContextSchema.parse(live);
      } catch (error) {
        if (error instanceof Error && error.message === "workbench_input_pending") throw error;
        throw new Error("workbench_context_unavailable");
      }
    }
    return turn.workbench;
  }
  async workbench(request: WorkbenchRequest, signal?: AbortSignal) {
    const turn = context.getStore();
    if (!turn?.messageId || turn.botSource || turn.groupDiscussion) throw new Error("workbench_user_turn_required");
    if (turn.workbenchContextOmitted) throw new Error("workbench_context_unavailable");
    if (!this.transport.capabilities.includes(WORKBENCH_CAPABILITY)) throw new Error("workbench_host_update_required");
    const designError = workbenchDesignError(request); if (designError) throw new Error(designError);
    const feature = designOperationCapability(request.operation); if(feature && !this.transport.capabilities.includes(feature)) throw new Error("workbench_design_suite_host_update_required");
    if (isSlidesRequest(request) && !this.transport.capabilities.includes(WORKBENCH_SLIDES_CAPABILITY)) throw new Error("workbench_slides_host_update_required");
    if (request.operation.startsWith("design.") && !this.transport.capabilities.includes(WORKBENCH_SLIDES_CAPABILITY)) throw new Error("workbench_slides_host_update_required");
    // The Host resolves the opener of the latest input that reached this turn.
    if (request.operation === "design.open" && !this.transport.capabilities.includes(WORKBENCH_DESIGN_OPEN_CAPABILITY)) throw new Error("workbench_design_open_host_update_required");
    if (request.operation.startsWith("markdown.") && !this.transport.capabilities.includes(WORKBENCH_MARKDOWN_CAPABILITY)) throw new Error("workbench_markdown_host_update_required");
    try { return workbenchReceiptSchema.parse(await this.transport.requestLive("workbench.command", { conversationId: turn.conversationId, contextMessageId: turn.messageId, request: { ...request, contextMessageId: turn.messageId } }, signal)); }
    catch (error) {
      if (signal?.aborted) await this.transport.requestLive("workbench.cancel", {conversationId: turn.conversationId, contextMessageId: turn.messageId, requestId: request.requestId}, AbortSignal.timeout(2000)).catch(() => undefined);
      throw error;
    }
  }
  /** The Host announces the canvas agent methods in instance.ready; an older Hub closes the socket on them. */
  supportsCanvasAgent(): boolean { return this.transport.capabilities.includes(CANVAS_AGENT_HOST_CAPABILITY); }
  hasCanvasForTurn(): boolean {
    const turn = context.getStore();
    return this.supportsCanvasAgent() && !!turn?.canvasConnected && !!turn.messageId && !turn.botSource && !turn.groupDiscussion
      && !turn.workbenchContextOmitted && !this.processingAgentBus.has(turn.messageId);
  }
  async canvasAgentTools(signal?: AbortSignal): Promise<unknown> {
    const turn = context.getStore();
    if (!turn?.conversationId || !turn.messageId || turn.botSource || turn.groupDiscussion || turn.workbenchContextOmitted || this.processingAgentBus.has(turn.messageId)) throw new Error("canvas_agent_user_turn_required");
    return this.transport.requestLive("canvas.agent.tools", { conversationId: turn.conversationId, contextMessageId: turn.messageId }, signal);
  }
  async canvasAgentCall(name: string, args: Record<string, unknown>, projectId?: string, signal?: AbortSignal): Promise<unknown> {
    const turn = context.getStore();
    if (!turn?.conversationId || !turn.messageId || turn.botSource || turn.groupDiscussion || turn.workbenchContextOmitted || this.processingAgentBus.has(turn.messageId)) throw new Error("canvas_agent_user_turn_required");
    return this.transport.requestLive("canvas.agent.call", {
      contextMessageId: turn.messageId,
      conversationId: turn.conversationId,
      name,
      arguments: args,
      ...(projectId ? { projectId } : {}),
    }, signal);
  }
  supportsPluginAgent(): boolean { return this.transport.capabilities.includes(PLUGIN_AGENT_HOST_CAPABILITY); }
  connectedPluginsForTurn(): PluginAgentTurnSummary[] {
    const turn = context.getStore();
    if (!this.supportsPluginAgent() || !turn?.connectedPlugins?.length || !turn.messageId || turn.botSource || turn.groupDiscussion
      || turn.workbenchContextOmitted || this.processingAgentBus.has(turn.messageId)) return [];
    return turn.connectedPlugins;
  }
  async pluginAgentSessions(signal?: AbortSignal): Promise<unknown> {
    const turn = context.getStore();
    if (!turn?.conversationId || !turn.messageId || turn.botSource || turn.groupDiscussion || turn.workbenchContextOmitted || this.processingAgentBus.has(turn.messageId)) throw new Error("plugin_agent_user_turn_required");
    return this.transport.requestLive("plugin.agent.sessions", { conversationId: turn.conversationId, contextMessageId: turn.messageId }, signal);
  }
  async pluginAgentTools(filter?: { pluginId?: string; tabId?: string }, signal?: AbortSignal): Promise<unknown> {
    const turn = context.getStore();
    if (!turn?.conversationId || !turn.messageId || turn.botSource || turn.groupDiscussion || turn.workbenchContextOmitted || this.processingAgentBus.has(turn.messageId)) throw new Error("plugin_agent_user_turn_required");
    return this.transport.requestLive("plugin.agent.tools", {
      conversationId: turn.conversationId,
      contextMessageId: turn.messageId,
      ...(filter?.pluginId ? { pluginId: filter.pluginId } : {}),
      ...(filter?.tabId ? { tabId: filter.tabId } : {}),
    }, signal);
  }
  async pluginAgentCall(input: { tool: string; arguments: Record<string, unknown>; pluginId?: string; tabId?: string }, signal?: AbortSignal): Promise<unknown> {
    const turn = context.getStore();
    if (!turn?.conversationId || !turn.messageId || turn.botSource || turn.groupDiscussion || turn.workbenchContextOmitted || this.processingAgentBus.has(turn.messageId)) throw new Error("plugin_agent_user_turn_required");
    return this.transport.requestLive("plugin.agent.call", {
      conversationId: turn.conversationId,
      contextMessageId: turn.messageId,
      tool: input.tool,
      arguments: input.arguments,
      ...(input.pluginId ? { pluginId: input.pluginId } : {}),
      ...(input.tabId ? { tabId: input.tabId } : {}),
    }, signal);
  }
  async workbenchImage(image: { bytes: Buffer; mime: string; name: string }, signal?: AbortSignal): Promise<string> {
    const turn = context.getStore(); if (!turn?.messageId || turn.botSource || turn.groupDiscussion) throw new Error("workbench_user_turn_required");
    if (turn.workbenchContextOmitted) throw new Error("workbench_context_unavailable");
    const created = z.object({id: z.string()}).parse(await this.http("workbench/uploads", "POST", JSON.stringify({ conversationId: turn.conversationId, contextMessageId: turn.messageId, name: image.name, mime: image.mime, size: image.bytes.length, sha256: createHash("sha256").update(image.bytes).digest("hex") }), signal));
    const status = z.object({complete: z.boolean(), chunks: z.array(z.number())}).parse(await this.http(`uploads/${created.id}`, "GET", undefined, signal));
    if (!status.complete) {
      for (let offset=0; offset<image.bytes.length; offset+=CHUNK_BYTES) if (!status.chunks.includes(offset/CHUNK_BYTES)) await this.http(`uploads/${created.id}/${offset/CHUNK_BYTES}`, "PUT", image.bytes.subarray(offset,offset+CHUNK_BYTES), signal);
      await this.http(`uploads/${created.id}/complete`, "POST", undefined, signal);
    }
    return created.id;
  }
  async workbenchScreenshot(requestId: string, attachmentId: string, signal?: AbortSignal): Promise<Buffer> {
    const turn = context.getStore(); if (!turn?.messageId) throw new Error("workbench_user_turn_required");
    const response = await fetch(`${this.transport.httpUrl}/api/instance/workbench/screenshot`, { method: "POST", signal,
      headers: { authorization: this.transport.authHeader, "Content-Type": "application/json" }, body: JSON.stringify({ requestId, attachmentId, contextMessageId: turn.messageId, conversationId: turn.conversationId }) });
    if (!response.ok || Number(response.headers.get("content-length")) > 4 * 1024 * 1024) throw new Error("workbench_screenshot_download_failed");
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const chunk of response.body!) { size += chunk.length; if (size > 4 * 1024 * 1024) throw new Error("workbench_screenshot_too_large"); chunks.push(chunk); }
    return Buffer.concat(chunks);
  }
  isProcessingAgentBus(runId: string, messageId: string): boolean { return this.processingAgentBus.get(messageId) === runId; }
  currentBotSource(): Message["botSource"] { return context.getStore()?.botSource; }
  currentTeamworkHandoff(): boolean { return context.getStore()?.teamworkHandoff === true; }
  currentTicketNotice(): boolean { return context.getStore()?.ticketNotice === true; }
  currentGroupDiscussion(): GroupDiscussionDispatch | undefined { return context.getStore()?.groupDiscussion; }
  currentGroupSession(): GroupLocalSessionDispatch | undefined { return context.getStore()?.groupSession; }
  currentGroupTaskBinding(): Conversation | undefined { return context.getStore()?.groupTaskBinding; }
  teamworkTurn(conversationId: string, messageId: string) {
    const turn = this.teamworkTurns.get(messageId);
    return turn?.conversationId === conversationId ? turn : undefined;
  }

  teamworkEngineSession(conversationId: string, messageId: string): string | undefined {
    const session = this.teamworkSessions.get(messageId);
    return session?.conversationId === conversationId ? session.conversationKey : undefined;
  }

  recordTeamworkEngineEntry(conversationKey: string): void {
    const id = this.currentMessageId();
    const turn = id && this.teamworkTurns.get(id);
    if (!id || !turn) return;
    turn.controller.signal.throwIfAborted();
    turn.engineEntered = true;
    this.teamworkSessions.set(id, { conversationId: turn.conversationId, conversationKey });
    if (this.teamworkSessions.size > 1024) this.teamworkSessions.delete(this.teamworkSessions.keys().next().value!);
  }

  stopGroupTaskTurns(conversationId: string, messageId?: string): boolean {
    let stopped = this.transport.stopPendingGroupTaskHandoffs(conversationId, messageId);
    for (const [id, turn] of this.groupTaskTurns) {
      if (turn.conversationId !== conversationId || (messageId && messageId !== id) || turn.controller.signal.aborted) continue;
      turn.controller.abort(APP_USER_STOP_REASON);
      stopped = true;
    }
    return stopped;
  }
  private async reserveGroupTaskSlot(signal: AbortSignal): Promise<(() => void) | undefined> {
    if (signal.aborted) return;
    if (this.activeGroupTasks < MAX_ACTIVE_GROUP_TASK_TURNS) {
      this.activeGroupTasks++;
    } else {
      const admitted = await new Promise<boolean>(resolve => {
        const settle = (reserved: boolean) => {
          this.groupTaskWaiters.delete(admit);
          signal.removeEventListener("abort", cancel);
          resolve(reserved);
        };
        const admit = () => settle(true);
        const cancel = () => settle(false);
        this.groupTaskWaiters.add(admit);
        signal.addEventListener("abort", cancel, { once: true });
      });
      if (!admitted) return;
    }
    return () => {
      // Transfer the reservation directly to the next waiting turn so a new
      // arrival cannot jump the queue while that turn's promise resumes.
      const next = this.groupTaskWaiters.values().next().value;
      if (next) next(); else this.activeGroupTasks--;
    };
  }
  releaseMessageAdmission(): void { context.getStore()?.admit?.(); }
  markTurnConfigReady(): void { context.getStore()?.turnConfigReady?.(); }
  async waitForPendingTurnStartups(meta?: GatewayCallMeta): Promise<void> {
    const signal = meta?.signal;
    const deadlineAt = meta?.deadlineAt;
    for (;;) {
      if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : new Error("gateway_call_timeout"));
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw new Error("gateway_call_timeout");
      const pending = [...this.pendingTurnStartups.values()];
      if (pending.length === 0) return;
      if (!signal && deadlineAt === undefined) {
        await Promise.all(pending);
        continue;
      }
      await new Promise<void>((resolve, reject) => {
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
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error("gateway_call_timeout"));
          }, Math.max(0, deadlineAt - Date.now()));
          timer.unref();
        }
        Promise.all(pending).then(
          () => { if (settled) return; settled = true; cleanup(); resolve(); },
          (error) => { if (settled) return; settled = true; cleanup(); reject(error); },
        );
      });
    }
  }
  /** Read-only: an input for this conversation was received but its Core turn
   * has not been admitted to the Core queue yet. */
  hasPendingAdmission(conversationId: string): boolean { return this.admissions.has(conversationId); }
  ownsMessageQueueSlot(chatId: string, messageId: string): boolean {
    const current = context.getStore();
    return current?.queueSlot === true && current.conversationId === chatId && current.messageId === messageId;
  }
  /** A Hub steering record sent to a background-review target becomes a new
   * foreground turn that replies to it, with the admission fields set by the
   * steering handler. The record has no delivery row: it is never acknowledged
   * or failed as a delivery, and its own receipt runs the turn at most once. */
  dispatchNativeTurn(message: Message, conversation: Conversation, admission: Required<Pick<NormalizedMessage, "reviewAdmission" | "nativeInput">>): Promise<void> {
    if (this.processing.has(message.id)) return Promise.resolve();
    this.processing.add(message.id); this.rememberMessage(message); this.conversations.set(conversation.id, conversation);
    const previous = this.admissions.get(conversation.id);
    let release!: () => void;
    const admitted = new Promise<void>((resolve) => { release = resolve; });
    this.admissions.set(conversation.id, admitted);
    const admit = () => { release(); if (this.admissions.get(conversation.id) === admitted) this.admissions.delete(conversation.id); };
    // Optional: this turn's own frozen opener, under a live-only Hub lease that
    // ends with the turn. Any failure only leaves Workbench unauthorized.
    const designOpen = this.transport.capabilities.includes(WORKBENCH_DESIGN_OPEN_CAPABILITY), lease = { conversationId: conversation.id, messageId: message.id };
    const begin = async () => {
      if (!designOpen) return undefined;
      try { return z.object({ workbench: workbenchContextSchema.optional(), workbenchContextOmitted: workbenchContextOmittedSchema.optional(), canvasConnected: z.literal(true).optional(), connectedPlugins: z.array(pluginAgentTurnSummarySchema).max(8).optional() }).parse(await this.transport.requestLive("workbench.turn.begin", lease, AbortSignal.timeout(5_000))); }
      catch { return undefined; }
    };
    // Also after an uncertain begin; before the turn releases its slot.
    const end = async () => { if (designOpen) await this.transport.requestLive("workbench.turn.end", lease, AbortSignal.timeout(2_000)).catch(() => undefined); };
    const task = begin().then(turn => withChannelProfile("gateway", () => context.run({ conversationId: conversation.id, messageId: message.id, admit, canvasConnected: turn?.canvasConnected, ...(turn?.connectedPlugins?.length ? { connectedPlugins: turn.connectedPlugins } : {}), ...(turn?.workbenchContextOmitted ? { workbenchContextOmitted: turn.workbenchContextOmitted } : turn?.workbench ? { workbench: turn.workbench } : {}) }, async () => {
      try {
        await previous;
        await this.receipts.run(`native-turn:${message.id}`, async () => {
          const normalized: NormalizedMessage = { ...this.incoming(message, conversation), ...admission };
          for (const listener of this.events.listeners("message")) await (listener as (value: NormalizedMessage) => Promise<void>)(normalized);
          return null;
        });
      } catch (error) { this.events.emit("error", error instanceof Error ? error : new Error("gateway_native_turn_failed")); }
      finally { await end(); admit(); this.processing.delete(message.id); await this.transport.refreshStatus(); }
    })));
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => undefined);
    return task;
  }
  private async reportDeferredDelivery(messageId: string, conversationId: string): Promise<void> {
    if (this.disconnecting || !this.transport.capabilities.includes(DEFERRED_DELIVERY_CAPABILITY)) return;
    const admissionPaused = this.shouldDeferNewInput?.() === true;
    try {
      // Scope proof to the live worker. A persisted request could arrive after
      // a replacement has already admitted the same message.
      await this.transport.requestLive("delivery.defer", { messageId, conversationId, admissionPaused }, AbortSignal.timeout(3_000));
      // Parent IPC can resume the Hub before this notice reaches it. Wake the
      // recorded claims without reporting this input a second time.
      if (admissionPaused && !this.disconnecting && !this.shouldDeferNewInput?.()) {
        await this.transport.requestLive("delivery.defer", { wake: true }, AbortSignal.timeout(3_000));
      }
    } catch {
      if (!this.disconnecting) this.transport.reconnectAfterDeliveryFailure();
    }
  }
  async takeQueued(conversationId: string): Promise<boolean> {
    let task: Promise<void> | undefined;
    const next = await this.transport.takeQueued(conversationId, (payload) => {
      if (payload.conversation.id !== conversationId || payload.message.conversationId !== conversationId) return;
      task = this.receiveMessage(payload.message, payload.conversation, undefined, undefined, true, payload.workbench, payload.workbenchContextOmitted, payload.ticketNotice, payload.groupSession, payload.canvasConnected, undefined, payload.connectedPlugins);
    });
    if (!next) return false;
    // An in-flight queue.take response that lands after restart/drain paused
    // admission must not start on this retiring CLI. receiveMessage reports
    // this exact unstarted claim for replay after admission resumes.
    if (this.shouldDeferNewInput?.()) return false;
    if (next.conversation.id !== conversationId || next.message.conversationId !== conversationId) throw new Error("gateway_queue_scope_mismatch");
    await task;
    return true;
  }
  async disconnect(): Promise<void> {
    this.disconnecting = true;
    for (const turn of this.groupTaskTurns.values()) turn.controller.abort();
    await this.beforeDisconnect?.();
    // Both writers register their pending durable batches before transport stop.
    const journalStop = this.runWriter.stop(), scopedStop = this.scopedRunWriter.stop();
    await this.transport.disconnect(); await Promise.allSettled([journalStop, scopedStop, ...this.tasks]);
    await this.afterDisconnect?.();
    this.messageCache.clear(); this.cachedMessageBytes = 0; this.conversations.clear();
    this.runWriter = new GatewayRunWriter(input => this.transport.request("run.write", input));
    this.scopedRunWriter = new GatewayRunWriter(input => this.transport.request("run.scope.write", input));
  }
  async uploadImage(bytes: Buffer): Promise<string> {
    const conversationId = context.getStore()?.conversationId; if (!conversationId) throw new Error("image_upload_requires_conversation");
    return this.upload(conversationId, bytes, "image.png", "image/png");
  }
  async downloadMessageResource(messageId: string, fileKey: string): Promise<NodeJS.ReadableStream> {
    const message = await this.message(messageId);
    const parent = message.replyTo ? await this.message(message.replyTo) : undefined;
    const ids = this.attachmentIds(message.blocks);
    if (parent?.conversationId === message.conversationId) ids.push(...this.attachmentIds(parent.blocks));
    if (!ids.includes(fileKey)) throw new Error("resource_not_in_message");
    return Readable.from(await this.downloadResource(fileKey));
  }
  private attachmentIds(blocks: Block[]): string[] { const ids: string[] = []; for (const b of blocks) { if ("attachmentId" in b) ids.push(b.attachmentId); if (b.type === "card") { const walk = (elements: typeof b.elements) => { for (const e of elements) { if (e.attachmentId) ids.push(e.attachmentId); walk(e.children ?? []); } }; walk(b.elements); } } return ids; }
  private incoming(message: Message, conversation: Conversation, sessionOverride?: { workspacePath: string | undefined }, settingsConversation = conversation): NormalizedMessage {
    const resources: NormalizedMessage["resources"] = [];
    for (const b of message.blocks) {
      if ("attachmentId" in b) resources.push({
        type: b.type === "image" ? "image" : b.type === "audio" ? "audio" : "file",
        fileKey: b.attachmentId,
        fileName: "name" in b ? b.name : b.type === "image" ? b.title : undefined,
        ...(b.type === "file" ? { mime: b.mime } : {}),
        ...(b.type === "audio" && b.recording !== undefined ? { recording: b.recording } : {}),
      });
      if (b.type === "card") {
        const walk = (elements: typeof b.elements) => { for (const e of elements) { if (e.attachmentId && !resources.some((r) => r.fileKey === e.attachmentId)) resources.push({ type: "image", fileKey: e.attachmentId, fileName: e.text }); walk(e.children ?? []); } };
        walk(b.elements);
      }
    }
    const content = blocksText(message.blocks);
    // Forwarded slash-prefixed content is reference material, not a fresh command.
    // Cross-Host forwards carry client-supplied origin labels the target Hub cannot verify.
    const prefix = message.forwardedFrom
      ? message.forwardedFrom.crossHost
        ? `[Forwarded by user (unverified origin: ${message.forwardedFrom.authorName}${message.forwardedFrom.sourceHostName ? ` · ${message.forwardedFrom.sourceHostName}` : ""} · ${message.forwardedFrom.conversationTitle})]\n`
        : `[Forwarded message from ${message.forwardedFrom.authorName} · ${message.forwardedFrom.conversationTitle}]\n`
      : "";
    // Routing consent comes from this human's text, not a forwarded caption,
    // Bot delegation, card label, filename or any other presentation envelope.
    const asrRoutingText = message.authorType === "user" && !message.forwardedFrom && !message.botSource
      ? message.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n") : "";
    // Hub-owned ticket marker, per-conversation model/effort overrides (#343), and conversation-pinned folder:
    // the Bot's own config.json stays unchanged.
    const model = settingsConversation.ticket?.model?.trim()
      || (this.transport.options.engine === "pi" ? undefined : (conversation.modelOverrides?.[this.transport.options.botId] ?? settingsConversation.modelOverrides?.[this.transport.options.botId])?.trim())
      || undefined;
    const effort = settingsConversation.ticket?.effort
      || (this.transport.options.engine === "pi" ? undefined : (conversation.effortOverrides?.[this.transport.options.botId] ?? settingsConversation.effortOverrides?.[this.transport.options.botId]))
      || undefined;
    const antigravityConversation = this.transport.options.engine === "antigravity" && !settingsConversation.ticket?.model && !settingsConversation.ticket?.effort;
    const workspace = settingsConversation.ticket?.workspace
      ?? (sessionOverride ? sessionOverride.workspacePath : settingsConversation.workspacePath);
    return { ...(message.botSource ? { botSource: message.botSource } : {}), ...(model || effort || antigravityConversation ? { engineOverride: { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(antigravityConversation ? { antigravityConversation: true } : {}) } } : {}), ...(workspace ? { workspaceOverride: workspace } : {}), messageId: message.id, chatId: message.conversationId, chatType: conversation.type === "direct" ? "p2p" : "group", senderId: `gwuser_${message.authorId}`, content: prefix + content, asrRoutingText, rawContentType: "text", resources, mentions: [], mentionedBot: conversation.type === "direct" || !!message.mentions?.includes(this.transport.options.botId), mentionAll: false, ...(message.replyTo ? { replyToMessageId: message.replyTo } : {}), createTime: message.createdAt };
  }
  private forgetMessage(id: string): void {
    const old = this.messageCache.get(id);
    if (old) { this.cachedMessageBytes -= old.bytes; this.messageCache.delete(id); }
  }
  private rememberMessage(message: Message): void {
    this.forgetMessage(message.id);
    const bytes = Buffer.byteLength(JSON.stringify(message));
    // Keep recent stream updates fast, but never retain an unbounded transcript
    // in a long-running worker. Oversized messages remain available from Hub.
    if (bytes > 1024 * 1024) return;
    this.messageCache.set(message.id, { message, bytes }); this.cachedMessageBytes += bytes;
    while (this.messageCache.size > 128 || this.cachedMessageBytes > 8 * 1024 * 1024) this.forgetMessage(this.messageCache.keys().next().value!);
  }
  private async message(id: string): Promise<Message> {
    const cached = this.messageCache.get(id);
    if (cached) { this.messageCache.delete(id); this.messageCache.set(id, cached); return cached.message; }
    return messageSchema.parse(await this.transport.request("fetch", { messageId: id }));
  }
  private async settleScopedJournal(target: { messageId: string; conversationId: string; runId: string }, revision: number, ok: boolean): Promise<void> {
    const work = (this.updates.get(target.messageId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const old = await this.message(target.messageId);
      if (old.conversationId !== target.conversationId || old.status === "deleted") return;
      let changed = false;
      const blocks = old.blocks.map(block => {
        if (block.type !== "card") return block;
        const run = anyRun(block);
        if (!run || run.id !== target.runId || run.revision !== revision || isRunActive(run.phase)) return block;
        const sync = scopedJournal(block, run);
        if (!sync?.pending && (ok || run.detailsUnavailable)) return block;
        changed = true;
        return { ...block, extra: { ...block.extra, ...(sync ? { scopedJournal: { ...sync, pending: false } } : {}), ...(!ok ? { [block.extra?.scopedRun !== undefined ? "scopedRun" : "nativeRun"]: { ...run, detailsUnavailable: true } } : {}) } };
      });
      if (!changed) return;
      // Keep the current body and status, never replay the captured terminal
      // card over a newer publication or manufacture another reply.
      const message = messageSchema.parse(await this.transport.request("publish", {
        id: old.id, conversationId: old.conversationId, blocks, version: old.version + 1, status: old.status,
        ...(runPlanActivity(old) ? { runPlanRefresh: true } : {}),
      }));
      this.rememberMessage(message);
    });
    this.updates.set(target.messageId, work);
    try { await work; } finally { if (this.updates.get(target.messageId) === work) this.updates.delete(target.messageId); }
  }
  private async runCard(card: unknown, messageId: string, conversationId: string): Promise<{ block: Block; afterPublish?: () => void }> {
    const raw = z.record(z.string(), z.unknown()).parse(card);
    // Always consume producer-only grouping: translation would otherwise keep it
    // as an unknown property and bypass the Hub capability gate.
    const { appRun, appRunSegment, appSteerMarks, appBackgroundTask, appScopedTask, appScopedGroup, appQueue, appTranscription, ...fallback } = raw;
    // Where the owner's steers were taken in this live reply (see markSteer).
    const steerMarks = runSteerMarksSchema.safeParse(appSteerMarks);
    const runSegmentAnchor = z.object({
      afterMessageId: idSchema.optional(),
      afterActionId: idSchema.optional(),
      afterClientMsg: z.object({ userId: idSchema, requestId: idSchema }).strict().optional(),
    }).strict();
    const runSegment = runSegmentAnchor.extend({
      index: z.number().int().nonnegative(),
      priorAnchors: z.array(runSegmentAnchor).max(64).optional(),
      fileMessageIds: z.array(idSchema).optional(),
    }).strict().safeParse(appRunSegment);
    let translated = translateCard(fallback, () => this.transport.options.onWarning?.("card_property_preserved"));
    const queue = queueNoticeSchema.safeParse(appQueue);
    if (queue.success) translated = { ...translated, extra: { ...translated.extra, appQueue: queue.data } };
    else if (appQueue !== undefined) translated = { ...translated, extra: { ...translated.extra, appQueue: null } }; // Do not reinterpret an unknown version as a historical queue notice.
    const transcription = transcriptionStateSchema.safeParse(appTranscription);
    if (transcription.success) translated = { ...translated, extra: { ...translated.extra, appTranscription: transcription.data } };
    else if (appTranscription !== undefined) translated = { ...translated, extra: { ...translated.extra, appTranscription: null } };
    const background = backgroundTaskSchema.safeParse(appBackgroundTask);
    if (background.success) translated = { ...translated, extra: { ...translated.extra, backgroundTask: background.data } };
    const taskLabel = scopedTaskLabelSchema.safeParse(appScopedTask);
    if (taskLabel.success) translated = { ...translated, extra: { ...translated.extra, scopedTask: taskLabel.data } };
    if (!this.transport.capabilities?.includes(RUN_CAPABILITY) || !appRun) return { block: translated };
    const bundle = appRun as {
      summary: unknown;
      entries: RunEntry[];
      background?: boolean;
      goalTurnEnded?: boolean;
      runOutcome?: { reason?: unknown; limitMinutes?: unknown };
    };
    const scopesSupported = this.transport.capabilities.includes(RUN_SCOPES_CAPABILITY);
    // Old clients must keep the static background report: nativeRun exposes
    // conversation-level stop controls that could cancel a newer foreground turn.
    if (bundle.background && !scopesSupported) return { block: translated };
    const parsed = runSummarySchema.safeParse(bundle.summary);
    // Native process metadata is optional. Keep the original readable card if
    // it is malformed or from an unsupported summary version.
    if (!parsed.success) return { block: translated };
    const summary = parsed.data;
    const target = { messageId, conversationId, runId: summary.id };
    let afterPublish: (() => void) | undefined;
    let sync: ScopedJournal | undefined;
    try {
      const entries = this.runWriter.capture(target, bundle.entries.filter(entry => !entry.scope));
      const active = isRunActive(summary.phase);
      const available = active ? !this.runWriter.unavailable(target) : await this.runWriter.flush(target, entries);
      if (!available) summary.detailsUnavailable = true;
      if (active) afterPublish = this.runWriter.holdForPublication(target, entries);
    } catch {
      // Malformed optional evidence must not swallow a readable response.
      summary.detailsUnavailable = true;
    }
    if (scopesSupported) {
      try {
        const scoped = this.scopedRunWriter.capture(target, bundle.entries.filter(entry => !!entry.scope));
        if (this.scopedRunWriter.unavailable(target)) summary.detailsUnavailable = true;
        // Scope evidence never delays the final answer or blocks the primary
        // writer. Its own durable queue drains after the body is published.
        const rootPublished = afterPublish;
        if (!isRunActive(summary.phase) && (scoped.length || this.scopedRunWriter.hasPending(target))) sync = { runId: summary.id, revision: summary.revision, pending: true };
        const scopedPublished = this.scopedRunWriter.holdForPublication(target, scoped);
        afterPublish = () => {
          rootPublished?.(); scopedPublished();
          if (!isRunActive(summary.phase)) {
            // An acknowledgement updates only sync metadata, even after the UI's
            // bounded catch-up window. Slow success is never reported as failure.
            const completion = this.scopedRunWriter.flush(target, []).then(ok => this.settleScopedJournal(target, summary.revision, ok)).catch(() => undefined);
            this.tasks.add(completion);
            void completion.finally(() => this.tasks.delete(completion));
          }
        };
      } catch { summary.detailsUnavailable = true; }
    }
    const changes = !bundle.background && !isRunActive(summary.phase) && !summary.detailsUnavailable && this.transport.capabilities.includes(RUN_CHANGES_CAPABILITY)
      ? { v: 1, runId: summary.id, revision: summary.revision, ...summarizeRecordedChanges(bundle.entries) } : undefined;
    if (changes) changes.partial ||= summary.truncated || ["stopped", "error", "interrupted", "partial"].includes(summary.phase);
    const thinking = !bundle.background ? publicThinkingPreview(bundle.entries, summary) : undefined;
    const plan = !bundle.background ? publicPlanPreview(bundle.entries, summary) : undefined;
    const goalTurnEnded = !bundle.background && bundle.goalTurnEnded === true && summary.phase === "done"
      ? { runId: summary.id, revision: summary.revision } : undefined;
    const parsedOutcome = !bundle.background && bundle.runOutcome
      ? runOutcomeHintSchema.safeParse({
          runId: summary.id,
          revision: summary.revision,
          reason: bundle.runOutcome.reason,
          ...(bundle.runOutcome.limitMinutes !== undefined ? { limitMinutes: bundle.runOutcome.limitMinutes } : {}),
        })
      : undefined;
    const runOutcome = parsedOutcome?.success
      && (parsedOutcome.data.reason === "cancelled" ? summary.phase === "stopped" : summary.phase === "interrupted")
      ? parsedOutcome.data
      : undefined;
    // A presentation hint for bound background reports only, bound to this
    // scoped summary. Each member keeps its own message, journal and status.
    const group = scopesSupported && bundle.background && background.success && background.data.origin === "bound" && this.transport.capabilities.includes(BACKGROUND_TASK_GROUP_CAPABILITY)
      ? backgroundTaskGroupSourceSchema.safeParse(appScopedGroup) : undefined;
    return { block: { ...translated, extra: { ...translated.extra, ...(goalTurnEnded ? { goalTurnEnded } : {}), ...(runOutcome ? { runOutcome } : {}), ...(thinking ? { nativeRunThinking: thinking } : {}), ...(plan ? { nativeRunPlan: plan } : {}), ...(changes ? { runChanges: changes } : {}), ...(sync ? { scopedJournal: sync } : {}), ...(group?.success ? { backgroundTaskGroup: { ...group.data, runId: summary.id } } : {}), ...(!bundle.background && runSegment.success ? { nativeRunSegment: runSegment.data } : {}), ...(!bundle.background && steerMarks.success && steerMarks.data.length ? { runSteerMarks: steerMarks.data } : {}), [bundle.background ? "scopedRun" : "nativeRun"]: JSON.parse(JSON.stringify(summary)) } }, afterPublish };
  }

  async send(to: string, raw: unknown, opts: CoreSendOptions = {}): Promise<{ messageId: string }> {
    const input = inputSchema.parse(raw); const blocks: Block[] = [];
    const segmentIndex = (() => {
      if (!input.card || typeof input.card !== "object" || Array.isArray(input.card)) return undefined;
      const seg = (input.card as { appRunSegment?: { index?: unknown } }).appRunSegment;
      return typeof seg?.index === "number" && Number.isInteger(seg.index) && seg.index > 0 ? seg.index : undefined;
    })();
    // Continuation cards use monotonically ordered `msg_z<index>_<hex>` IDs
    // (lexicographically greater than standard `msg_<hex>` IDs and ordered by
    // segment index) so Hub `(created_at, id)` and App `compareMessages` agree
    // even when adjacent messages share the exact same millisecond.
    const id = segmentIndex !== undefined
      ? newId(`msg_z${String(segmentIndex).padStart(6, "0")}_${String(++this.segmentCardSeq).padStart(6, "0")}`)
      : newId("msg");
    let widgetFallback: Block | undefined;
    if (input.widget !== undefined) {
      const widget = validateWidget(input.widget);
      widgetFallback = { type: "text", text: `${widget.title}\n\n${widget.summary}` };
      blocks.push(widgetsEnabled() ? widgetBlock(widget) : widgetFallback);
    }
    if (input.text !== undefined || input.markdown !== undefined) blocks.push({ type: "text", text: input.markdown ?? input.text ?? "" });
    const prepared = input.card ? await this.runCard(input.card, id, to) : undefined;
    try {
      if (prepared) blocks.push(prepared.block);
      if (input.post) { const post = z.record(z.string(), z.unknown()).parse(input.post); blocks.push({ type: "text", text: JSON.stringify(post) }); }
      for (const kind of ["image", "file", "audio", "video"] as const) {
        if (!input[kind]) continue;
        const file = z.object({ source: z.instanceof(Buffer), fileName: z.string().optional() }).parse(input[kind]);
        const name = file.fileName ?? (kind === "image" ? "image.png" : kind === "audio" ? "recording.ogg" : "attachment.bin");
        const audioMime: Record<string, string> = { ".ogg": "audio/ogg", ".opus": "audio/ogg", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".mp4": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".flac": "audio/flac", ".webm": "audio/webm" };
        const mime = kind === "image" ? "image/png" : kind === "audio" ? audioMime[path.extname(name).toLowerCase()] ?? "application/octet-stream" : attachmentMime(name);
        const attachmentId = await this.upload(to, file.source, name, mime);
        blocks.push(kind === "image" ? { type: "image", attachmentId } : kind === "audio" ? { type: "audio", attachmentId, name } : { type: "file", attachmentId, name, size: file.source.length, mime });
      }
      const publish = () => this.transport.request("publish", { id, conversationId: to, blocks, replyTo: opts.replyTo, version: 1, status: this.cardStatus(input.card) });
      let published;
      try { published = await publish(); }
      catch (error) {
        if (!widgetFallback || blocks[0] === widgetFallback || !(error instanceof Error) || !["widgets_disabled", "widget_settings_unavailable"].includes(error.message)) throw error;
        // A compatibility directive cannot receive a native error result. Keep
        // its useful conclusion if the host disabled the visual in flight.
        blocks[0] = widgetFallback; published = await publish();
      }
      const message = messageSchema.parse(published);
      if (messageAttachmentIds(message.blocks).size) recordFinalArtifact(message);
      this.rememberMessage(message); return { messageId: id };
    } finally { prepared?.afterPublish?.(); }
  }
  async sendWidget(input: { conversationId: string; messageId: string; replyTo?: string; widget: WidgetInput; signal: AbortSignal }): Promise<{ messageId: string; source?: WorkbenchSource }> {
    input.signal.throwIfAborted();
    if (!widgetsEnabled()) throw new Error("widgets_disabled");
    const message = messageSchema.parse(await this.transport.request("publish", { id: input.messageId, conversationId: input.conversationId,
      replyTo: input.replyTo, blocks: [widgetBlock(validateWidget(input.widget))], version: 1, status: "complete" }));
    this.rememberMessage(message); return { messageId: message.id, source: workbenchPublishedSource(message) };
  }
  /** Native App delivery publishes the caption and attachment in one message.
   * The caller owns path validation and the durable tool-call receipt. */
  async sendArtifact(input: { conversationId: string; messageId: string; replyTo?: string; bytes: Buffer; name: string; mime: string; kind: "file" | "image" | "audio" | "video"; caption?: string; abortSignal: AbortSignal; onActivity?: () => void }): Promise<{ messageId: string }> {
    let attachmentId: string;
    try {
      input.abortSignal.throwIfAborted();
      attachmentId = await this.upload(input.conversationId, input.bytes, input.name, input.mime, input.abortSignal, input.onActivity);
      input.abortSignal.throwIfAborted();
    } catch (error) { throw error instanceof GatewayArtifactUploadError ? error : new GatewayArtifactUploadError("upload_failed"); }
    const blocks: Block[] = input.caption ? [{ type: "text", text: input.caption }] : [];
    blocks.push(input.kind === "image" ? { type: "image", attachmentId, title: input.name }
      : input.kind === "audio" ? { type: "audio", attachmentId, name: input.name }
      : { type: "file", attachmentId, name: input.name, size: input.bytes.length, mime: input.mime });
    const message = messageSchema.parse(await this.transport.request("publish", { id: input.messageId, conversationId: input.conversationId, replyTo: input.replyTo, blocks, version: 1, status: "complete" }));
    recordFinalArtifact(message);
    this.rememberMessage(message);
    return { messageId: message.id };
  }
  /** Publish only after every upload has completed. No partial visible gallery. */
  async sendArtifactBatch(input: { conversationId: string; messageId: string; replyTo?: string; artifacts: GatewayArtifact[]; caption?: string; abortSignal: AbortSignal; onActivity?: () => void }): Promise<{ messageId: string }> {
    const uploaded: Array<GatewayArtifact & { attachmentId: string }> = [];
    let index = 0;
    try {
      for (const artifact of input.artifacts) {
        input.abortSignal.throwIfAborted();
        const attachmentId = await this.upload(input.conversationId, artifact.bytes, artifact.name, artifact.mime, input.abortSignal, input.onActivity);
        uploaded.push({ ...artifact, attachmentId });
        index++;
      }
      input.abortSignal.throwIfAborted();
    } catch (error) {
      throw new GatewayArtifactUploadError(error instanceof GatewayArtifactUploadError ? error.code : "upload_failed", error instanceof GatewayArtifactUploadError ? error.status : undefined, index < input.artifacts.length ? index : undefined);
    }
    const blocks: Block[] = input.caption ? [{ type: "text", text: input.caption }] : [];
    for (const artifact of uploaded) {
      if (artifact.kind === "image") {
        const image = { type: "image" as const, attachmentId: artifact.attachmentId, name: artifact.name, text: artifact.caption || artifact.name };
        const previous = blocks.at(-1);
        if (previous?.type === "card") previous.elements.push(image);
        else blocks.push({ type: "card", elements: [image] });
        continue;
      }
      if (artifact.caption) blocks.push({ type: "text", text: artifact.caption });
      blocks.push(artifact.kind === "audio" ? { type: "audio", attachmentId: artifact.attachmentId, name: artifact.name }
        : { type: "file", attachmentId: artifact.attachmentId, name: artifact.name, size: artifact.bytes.length, mime: artifact.mime });
    }
    const message = messageSchema.parse(await this.transport.request("publish", { id: input.messageId, conversationId: input.conversationId, replyTo: input.replyTo, blocks, version: 1, status: "complete" }));
    recordFinalArtifact(message);
    this.rememberMessage(message);
    return { messageId: message.id };
  }
  async updateCard(messageId: string, card: object, options?: CardUpdateOptions): Promise<void> {
    const work = (this.updates.get(messageId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const old = await this.message(messageId);
      const prepared = await this.runCard(card, messageId, old.conversationId);
      try {
        const message = messageSchema.parse(await this.transport.request("publish", {
          id: messageId, conversationId: old.conversationId, blocks: [prepared.block], version: old.version + 1, status: this.cardStatus(card),
          ...(options?.runPlanRefresh && old.status === "complete" && prepared.block.type === "card" && nativeRun(prepared.block)
            ? { runPlanRefresh: true } : {}),
        }));
        this.rememberMessage(message);
      } finally { prepared.afterPublish?.(); }
    });
    this.updates.set(messageId, work);
    try { await work; } finally { if (this.updates.get(messageId) === work) this.updates.delete(messageId); }
  }
  async closeInactiveQuestion(input: { chatId: string; messageId: string; requestId: string; card: object }): Promise<boolean> {
    const message = await this.message(input.messageId);
    if (message.conversationId !== input.chatId || message.authorType !== "bot" || message.authorId !== this.transport.options.botId) return false;
    const matches = (elements: CardElement[]): boolean => elements.some(element => {
      const value = element.value && typeof element.value === "object" && !Array.isArray(element.value) ? element.value : {};
      return element.type === "button" && value.cctb_lark === "ask_user_question" && value.requestId === input.requestId || matches(element.children ?? []);
    });
    if (!message.blocks.some(block => block.type === "card" && matches(block.elements))) return false;
    await this.updateCard(message.id, input.card);
    return true;
  }
  private cardStatus(card: unknown): "streaming" | "complete" {
    // App delivery/stop confirmation remain active even though the legacy
    // transport has already disabled its own streaming presentation.
    const native = z.object({ appRun: z.object({ summary: runSummarySchema, background: z.boolean().optional() }) }).safeParse(card);
    // Read-only process reports must never activate the conversation composer,
    // including on older clients that only inspect the message envelope.
    if (native.success && native.data.appRun.background) return "complete";
    if (native.success) return isRunActive(native.data.appRun.summary.phase) ? "streaming" : "complete";
    const transcription = z.object({ appTranscription: transcriptionStateSchema }).safeParse(card);
    if (transcription.success) return transcription.data.appTranscription.active ? "streaming" : "complete";
    const parsed = z.object({ config: z.object({ streaming_mode: z.boolean().optional() }).optional() }).safeParse(card);
    return parsed.success && parsed.data.config?.streaming_mode ? "streaming" : "complete";
  }
  async stream(to: string, input: { card: { initial: object; producer: (controller: CoreStreamControllerLike) => Promise<void> } }, opts?: CoreSendOptions): Promise<{ messageId: string }> {
    const result = await this.send(to, { card: input.card.initial }, opts);
    const controller: CoreStreamControllerLike = { messageId: result.messageId, current: input.card.initial, update: async (next) => { controller.current = typeof next === "function" ? next(controller.current) : next; await this.updateCard(result.messageId, controller.current); } };
    await input.card.producer(controller); return result;
  }
  async recallMessage(id: string): Promise<void> {
    const message = await this.message(id);
    let published = messageSchema.parse(await this.transport.request("publish", {
      id, conversationId: message.conversationId, blocks: [], status: "deleted", version: message.version + 1,
    }));
    if (published.status !== "deleted") {
      // Hub version advanced (e.g. atomic auto-seal before recall or restart
      // recovery) while Gateway held a stale cached version; retry once against
      // the returned current Hub version and verify the tombstone took effect.
      published = messageSchema.parse(await this.transport.request("publish", {
        id, conversationId: published.conversationId, blocks: [], status: "deleted", version: published.version + 1,
      }));
      if (published.status !== "deleted") {
        this.rememberMessage(published);
        throw new Error("recall_not_applied");
      }
    }
    this.forgetMessage(id);
  }
  async addReaction(id: string, emojiType: string): Promise<string> { const message = await this.message(id); const reactionId = newId("reaction"); await this.transport.request("reaction", { conversationId: message.conversationId, payload: { messageId: id, emojiType, reactionId, removed: false } }); return reactionId; }
  async removeReaction(id: string, reactionId: string): Promise<void> { const message = await this.message(id); await this.transport.request("reaction", { conversationId: message.conversationId, payload: { messageId: id, reactionId, removed: true } }); }
  async removeReactionByEmoji(id: string, emojiType: string): Promise<boolean> { await this.removeReaction(id, emojiType); return true; }
  async fetchMessage(id: string): Promise<CoreFetchedMessage | null> { const m = await this.message(id); return { messageId: m.id, messageType: "text", content: JSON.stringify({ text: blocksText(m.blocks) }), senderId: m.authorId, createTime: String(m.createdAt) }; }
  async getChatMode(id: string): Promise<"p2p" | "group"> { const c = this.conversations.get(id) ?? conversationSchema.parse(await this.transport.request("conversation", { conversationId: id })); return c.type === "direct" ? "p2p" : "group"; }
  async getChatTopicForm(): Promise<boolean> { return false; }
  async downloadResource(id: string): Promise<Buffer> { const response = await fetch(`${this.transport.httpUrl}/api/instance/attachments/${encodeURIComponent(id)}`, { headers: { authorization: this.transport.authHeader } }); if (!response.ok) throw new Error("resource_download_failed"); return Buffer.from(await response.arrayBuffer()); }
  private async http(endpoint: string, method: string, body?: string | Buffer, signal?: AbortSignal): Promise<unknown> {
    const response = await fetch(`${this.transport.httpUrl}/api/instance/${endpoint}`, { method, signal, headers: { authorization: this.transport.authHeader }, ...(body !== undefined ? { body: typeof body === "string" ? body : new Uint8Array(body) } : {}) });
    if (!response.ok) throw new GatewayArtifactUploadError(response.status === 413 ? "too-large" : "upload_failed", response.status); return response.json();
  }
  /** Stage a temporary side output through normal authenticated uploads. No
   * message is published; unreferenced blobs use the existing orphan policy. */
  async uploadSideArtifact(conversationId: string, artifact: GatewayArtifact, signal: AbortSignal, onActivity?: () => void): Promise<string> {
    signal.throwIfAborted();
    return this.upload(conversationId, artifact.bytes, artifact.name, artifact.mime, signal, onActivity);
  }
  private async upload(conversationId: string, bytes: Buffer, name: string, mime: string, signal?: AbortSignal, onActivity?: () => void): Promise<string> {
    const activity = () => { try { onActivity?.(); } catch { /* Liveness must not fail a completed upload step. */ } };
    const created = z.object({ id: z.string() }).parse(await this.http("uploads", "POST", JSON.stringify({ conversationId, name, mime, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }), signal));
    activity();
    const status = z.object({ complete: z.boolean(), chunks: z.array(z.number()) }).parse(await this.http(`uploads/${created.id}`, "GET", undefined, signal));
    activity();
    if (!status.complete) {
      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) if (!status.chunks.includes(offset / CHUNK_BYTES)) {
        await this.http(`uploads/${created.id}/${offset / CHUNK_BYTES}`, "PUT", bytes.subarray(offset, offset + CHUNK_BYTES), signal); activity();
      }
      await this.http(`uploads/${created.id}/complete`, "POST", undefined, signal);
      activity();
    }
    return created.id;
  }
}
