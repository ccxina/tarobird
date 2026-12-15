import { requireTeamworkWorkOpen } from "./teamwork-stop.js";
import type { TeamworkParticipantRequest } from "../client-protocol/teamwork-participant.js";
import { emptyTeamworkCancellation, type TeamworkCancellation } from "../client-protocol/teamwork-stop.js";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { CHUNK_BYTES, blocksText, idSchema, uploadSchema, type Block, type Conversation, type Message } from "../client-protocol/index.js";
import { TEAMWORK_HANDOFF_ATTACHMENT_LIMIT, teamworkTransferBatches } from "../client-protocol/teamwork-handoff.js";
import { BOT_MESSAGE_ATTACHMENT_LIMIT } from "../client-protocol/bot-message-delivery.js";
import { parseStoredDeliveryTurnOutcome, type BotMessageTarget } from "../client-protocol/bot-messages.js";
import { messageAttachmentIds } from "../client-protocol/forwarding.js";
import { hasPendingTeamworkCard, teamworkConfirmedFiles } from "../client-protocol/teamwork-confirmation.js";
import { readTeamworkConfirmation } from "./teamwork-confirmation.js";
import { anyRun, isRunActive } from "../client-protocol/run.js";
import {
  allocateTeamworkConversation,
  teamworkConversationRequest,
  composeTeamworkNodePrompt,
  isReviewLoopApproved,
  finishTeamworkManualRun,
  recordTeamworkFeedback,
  recordTeamworkOneWayReview,
  teamworkDependencies,
  teamworkDependenciesReady,
  teamworkPendingApprovalSchema,
  type TeamworkPendingApproval,
  teamworkStopRunSchema,
  teamworkTextReplyInputSchema,
  type TeamworkTextReplyInput,
  type TeamworkEdge,
  type TeamworkNode,
  type TeamworkRun,
  type TeamworkWorkflow,
} from "../client-protocol/teamwork.js";
import type { TeamworkTurn } from "../client-protocol/teamwork-turn.js";
import { isTeamworkAuditText, teamworkTextQuestionExcerpt } from "../client-protocol/teamwork-question.js";
import { TeamworkReplyInactivity, teamworkReplyContent, type TeamworkInputStatus } from "../client-protocol/teamwork-progress.js";
import { teamworkFinalReply, teamworkReplyFailed, teamworkReplyText } from "../client-protocol/teamwork-reply.js";
import { botMessageInputClientId, messageHostId, teamworkProgressSchema, type BotMessages } from "./bot-messages.js";
import type { HubAttachments } from "./attachments.js";
import { HubError, newId, type HubStore, type TransactionGuard } from "./store.js";
import type { HubTeamworkWorkflows } from "./teamwork.js";

const HUB_POLL_MS = 1000;
const TURN_OUTCOME_GRACE_MS = 3000;
const REMOTE_POLL_MAX_MS = 30_000;
const remoteConversationList = z.object({ conversations: z.array(z.object({ id: idSchema })) });

function temporaryPeerReadFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === "bot_message_reply_interrupted" || "code" in error && [
    "bot_message_transport_timeout", "bot_message_transfer_busy", "bot_message_peer_unavailable_or_upgrade_required",
    "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "EAI_AGAIN",
  ].includes(String(error.code));
}

function hasActiveRunCard(blocks: readonly Block[], onlyScoped = false): boolean {
  return blocks.some(block => {
    if (block.type !== "card") return false;
    const summary = anyRun(block);
    return !!summary && isRunActive(summary.phase) && (!onlyScoped || !!block.extra?.scopedRun);
  });
}

export interface HubTeamworkRunnerHooks {
  localPublicKey: string;
  botMessages?: Pick<BotMessages, "local">;
  attachments?: Pick<HubAttachments, "download"> & Partial<Pick<HubAttachments, "create" | "putChunk" | "complete">>;
  copyAttachment?: HubAttachments["copyToConversation"];
  pollMs?: number;
  trackRun?: (work: Promise<void>) => void;
  cancelWork?: (scopeId: string) => Promise<TeamworkCancellation>;
  onConversationsCreated: (userId: string, conversations: Conversation[]) => void;
  onBotDispatchNeeded: (botId: string) => void;
  readInputStatus?: (botId: string, conversationId: string, messageId: string) => Promise<TeamworkInputStatus>;
}

type InputReceipt = { lastInputClientMsgId?: string; lastInputMessageId?: string };
type InputUpdated = (receipt: InputReceipt) => Promise<void>;
type PendingApprovalUpdate = (approval: TeamworkPendingApproval | undefined) => Promise<void>;
interface RemoteReplyFile {
  host: string;
  bot: string;
  conversation: string;
  messageId: string;
  sourceBot: string;
  file: { id: string; name: string; mime: string; size: number; sha256: string };
}

export interface ParticipantStep {
  nodeId: string;
  round: number;
  upstream: { edgeId: string; round: number; execution: number }[];
}

// The graph frontier and visible run are committed together. Commands already
// handed off keep the same input references, even across parallel any-joins.
interface ParticipantCheckpoint {
  deliveries: [string, { round: number; execution: number }][];
  merges: [string, string[]][];
  frontier: [string, { triggers: string[]; upstream?: ParticipantStep["upstream"] }][];
}

export interface ParticipantExecution {
  checkpoint?: ParticipantCheckpoint;
  plan: TeamworkParticipantRequest;
  finish(): Promise<void>;
  renew(signal: AbortSignal): void;
  perform(step: ParticipantStep, update: (state: InputReceipt & {
    conversationId?: string; conversationTitle?: string; pendingApproval?: TeamworkPendingApproval; waiting?: boolean;
  }) => Promise<void>, signal: AbortSignal): Promise<NodeTurnOutcome>;
}

export interface NodeTurnOutcome {
  output: string;
  messageId?: string;
  localAttachmentIds: string[];
  remoteFiles?: RemoteReplyFile[];
}

/** Hub-side background runner for Team work workflows, powering headless CLI `tarobot teamwork run`
 * and durable local + Hub-to-Hub cross-host execution (with attachment forwarding) that survives closing the Desktop App. */
export class HubTeamworkRunner {
  private readonly activeControllers = new Map<string, AbortController>();
  /** Local nodes paused on a plain-text question, keyed by run and node. */
  private readonly textReplies = new Map<string, { userId: string; workflowId: string; answer: (input: TeamworkTextReplyInput) => Promise<void> }>();
  private closing = false;

  constructor(
    private readonly store: HubStore,
    private readonly workflows: HubTeamworkWorkflows,
    private readonly hooks: HubTeamworkRunnerHooks,
  ) {}

  /** Abort all in-flight Hub teamwork runs cleanly during Hub shutdown so polling stops before DB closes. */
  close(): void {
    this.closing = true;
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  async start(userId: string, workflowId: string, raw: unknown, validate?: TransactionGuard, participant?: ParticipantExecution): Promise<TeamworkRun> {
    const { run, workflow } = await this.workflows.admitRun(userId, workflowId, raw, async () => {
      await validate?.();
      if (this.closing) throw new HubError("hub_stopping", 503);
    }, participant?.plan);
    if (workflow) this.launch(userId, workflow, run, participant);
    return run;
  }

  launch(userId: string, workflow: TeamworkWorkflow, run: TeamworkRun, participant?: ParticipantExecution) {
    if (this.closing || this.activeControllers.has(run.id)) return;
    const controller = new AbortController();
    this.activeControllers.set(run.id, controller);
    const renew = participant && setInterval(() => {
      if (!controller.signal.aborted) participant.renew(controller.signal);
    }, 3_600_000).unref();
    const work = this.executeRun(userId, workflow, structuredClone(run), controller, participant).finally(() => {
      if (renew) clearInterval(renew);
      if (this.activeControllers.get(run.id) === controller) {
        this.activeControllers.delete(run.id);
      }
    });
    this.hooks.trackRun?.(work);
  }

  async stop(userId: string, workflowId: string, runId: string, raw: unknown, validate?: TransactionGuard): Promise<TeamworkRun> {
    const input = teamworkStopRunSchema.parse(raw ?? {});
    const run = await this.workflows.stopRun(userId, workflowId, runId, validate, input.attempt);
    if (run.status !== "stopped") return run;
    this.activeControllers.get(runId)?.abort();
    const cancellation = await this.cancelStoppedWork(run);
    return input.cancellationReceipt ? { ...run, cancellation } : run;
  }

  /** Answer a node paused on a plain-text question: reply as the owner, or accept the reply as the output. */
  async answerTextQuestion(userId: string, workflowId: string, runId: string, raw: unknown): Promise<void> {
    const input = teamworkTextReplyInputSchema.parse(raw ?? {});
    const waiter = this.textReplies.get(`${runId}:${input.nodeId}`);
    if (!waiter || waiter.userId !== userId || waiter.workflowId !== workflowId) {
      throw new HubError("teamwork_text_reply_not_waiting", 409);
    }
    await waiter.answer(input);
  }

  async cancelParticipant(runId: string) {
    await this.hooks.cancelWork?.(runId);
  }

  async cancelStoppedWork(run: TeamworkRun): Promise<TeamworkCancellation> {
    const result = await this.hooks.cancelWork?.(run.cancellationAttempt ?? run.id) ?? emptyTeamworkCancellation();
    if (!Object.values(result).some(Boolean) && Object.values(run.nodeStates).some(node => node.lastInputClientMsgId || node.lastInputMessageId)) {
      result.unattributed++;
    }
    return result;
  }

  async ensureLocalConversation(userId: string, workflow: TeamworkWorkflow, node: TeamworkNode, signal: AbortSignal, bind = true): Promise<string> {
    if (node.conversationId) {
      const id = node.conversationId;
      const existing = await this.store.db.serial(async () => {
        signal.throwIfAborted();
        const row = await this.store.db.get<{ archived: number; owner_id: string }>(
          "SELECT archived,owner_id FROM conversations WHERE id=?", [id]);
        if (!row || row.archived) {
          if (node.kind === "conversation") throw new HubError(row ? "conversation_archived" : "conversation_not_found", row ? 409 : 404);
          return false;
        }
        if (row.owner_id !== userId) throw new HubError("conversation_forbidden", 403);
        await this.store.requireMember(userId, id);
        await this.store.requireBot(node.botId, id);
        return true;
      });
      if (existing) return id;
    }
    const created = await allocateTeamworkConversation(async previous => {
      const { requestId, title } = await teamworkConversationRequest(workflow, node, previous);
      return this.store.createConversation(userId, [node.botId], title, requestId, { type: "direct" },
        async () => signal.throwIfAborted());
    }, node.conversationId);
    const binding = { conversationId: created.id, conversationTitle: created.title };
    if (bind) await this.workflows.bindNodeConversation(userId, workflow.id, node, binding);
    Object.assign(node, binding);
    this.hooks.onConversationsCreated(userId, [created]);
    return created.id;
  }

  private async importRemoteReplyFile(
    userId: string,
    conversationId: string,
    reply: RemoteReplyFile,
    signal: AbortSignal,
  ): Promise<string> {
    const { attachments, botMessages } = this.hooks;
    if (!attachments?.create || !attachments.putChunk || !attachments.complete || !botMessages) {
      throw new Error("teamwork_reply_download_unavailable");
    }
    const { id: attachmentId, name, mime, size, sha256 } = reply.file;
    // Import allocates a new upload, which requires positive size. An existing
    // zero-byte attachment can still be reused by the local copy path.
    if (size === 0) throw new Error("teamwork_attachment_empty_upload_unsupported");
    const input = uploadSchema.parse({ conversationId, name, mime, size, sha256 });
    const guard = async () => signal.throwIfAborted();
    const { id, chunkBytes } = await attachments.create(userId, input, guard);
    for (let offset = 0, index = 0; offset < size; index++) {
      const chunk = Buffer.alloc(Math.min(chunkBytes, size - offset));
      for (let written = 0; written < chunk.length;) {
        const result = await botMessages.local({
          operation: "download",
          requestId: newId("twxdl"),
          host: reply.host,
          bot: reply.bot,
          conversation: reply.conversation,
          data: { messageId: reply.messageId, attachmentId, offset, teamworkReply: true },
        }, reply.sourceBot, guard, true) as { bytes?: string; offset?: number };
        const bytes = typeof result.bytes === "string" ? Buffer.from(result.bytes, "base64") : Buffer.alloc(0);
        if (result.offset !== offset || bytes.length === 0 || bytes.length > chunk.length - written) {
          throw new Error("teamwork_reply_download_invalid");
        }
        bytes.copy(chunk, written);
        offset += bytes.length;
        written += bytes.length;
      }
      await attachments.putChunk(userId, id, index, chunk, guard);
    }
    await attachments.complete(userId, id, guard);
    return id;
  }

  private async runLocalNodeTurn(
    userId: string,
    workflow: TeamworkWorkflow,
    node: TeamworkNode,
    prompt: () => string,
    runId: string,
    teamworkTurn: TeamworkTurn | undefined,
    attachmentIds: string[],
    remoteFiles: RemoteReplyFile[],
    onInputUpdated: InputUpdated,
    onApproval: PendingApprovalUpdate,
    signal: AbortSignal,
  ): Promise<NodeTurnOutcome> {
    signal.throwIfAborted();
    if (attachmentIds.length + remoteFiles.length > TEAMWORK_HANDOFF_ATTACHMENT_LIMIT) {
      throw new Error("teamwork_attachment_limit_exceeded");
    }
    const conversationId = await this.ensureLocalConversation(userId, workflow, node, signal);
    const attachments: string[] = [];
    for (const batch of teamworkTransferBatches([...attachmentIds, ...remoteFiles])) {
      for (const file of batch) {
        signal.throwIfAborted();
        if (typeof file === "string") {
          attachments.push(this.hooks.copyAttachment ? await this.hooks.copyAttachment(file, conversationId, userId) : file);
        } else {
          attachments.push(await this.importRemoteReplyFile(userId, conversationId, file, signal));
        }
      }
    }
    const clientMsgId = newId("twmsg");
    await onInputUpdated({ lastInputClientMsgId: clientMsgId });
    const sent = await this.store.sendMessage(userId, {
      conversationId,
      clientMsgId,
      teamworkTurn,
      teamworkWork: { sourceKey: this.hooks.localPublicKey, scopeId: runId },
      text: prompt(),
      attachments: [...new Set(attachments)],
      mentions: [node.botId],
    }, async () => signal.throwIfAborted());
    await onInputUpdated({ lastInputMessageId: sent.message.id });
    this.hooks.onBotDispatchNeeded(node.botId);

    return this.awaitLocalReply({ userId, workflow, node, conversationId, runId, teamworkTurn,
      sourceKey: this.hooks.localPublicKey, messageId: sent.message.id, onInputUpdated, onApproval, signal });
  }

  /** The same completion, confirmation and approval rules apply to a prepared participant turn.
   * A transport retry reattaches to the exact admitted input, without sending a second prompt. */
  async awaitLocalReply({ userId, workflow, node, conversationId, runId, teamworkTurn, sourceKey,
    messageId, onInputUpdated, onApproval, signal, validate }: {
    userId: string; workflow: TeamworkWorkflow; node: TeamworkNode; conversationId: string;
    runId: string; teamworkTurn?: TeamworkTurn; sourceKey: string; messageId: string;
    onInputUpdated: InputUpdated; onApproval: PendingApprovalUpdate; signal: AbortSignal;
    validate?: TransactionGuard;
  }): Promise<NodeTurnOutcome> {
    let inactivity = new TeamworkReplyInactivity();
    const pollMs = Math.max(10, this.hooks.pollMs ?? HUB_POLL_MS);
    const interactiveCardMessageIds = new Set<string>();
    const observedConfirmations = new Set<string>();
    let firstProvisionalFailureAt: number | undefined;
    let checkedExecution = false;
    // The input this turn waits on. An owner reply to a text question replaces it.
    let inputMessageId = messageId;
    let textPause: { output: string; messageId: string; localAttachmentIds: string[]; accepted?: boolean } | undefined;
    let textReplyBusy = false;
    const waiterKey = `${runId}:${node.id}`;
    const adoptInput = async (messageId: string, clientMsgId: string | undefined) => {
      inputMessageId = messageId;
      textPause = undefined;
      // Confirmation cards seen under the previous input do not gate the new one.
      observedConfirmations.clear();
      inactivity = new TeamworkReplyInactivity();
      checkedExecution = false;
      firstProvisionalFailureAt = undefined;
      if (this.textReplies.get(waiterKey)?.answer === answerText) this.textReplies.delete(waiterKey);
      await onApproval(undefined);
      await onInputUpdated({ ...(clientMsgId ? { lastInputClientMsgId: clientMsgId } : {}), lastInputMessageId: messageId });
    };
    const answerText = async (answer: TeamworkTextReplyInput) => {
      const pause = textPause;
      if (signal.aborted || !pause || pause.accepted || answer.messageId !== pause.messageId) {
        throw new HubError("teamwork_text_reply_not_waiting", 409);
      }
      if (textReplyBusy) throw new HubError("teamwork_text_reply_busy", 409);
      if (answer.text === undefined) {
        pause.accepted = true;
        return;
      }
      textReplyBusy = true;
      try {
        const replyClientMsgId = newId("twreply");
        const reply = await this.store.sendMessage(userId, {
          conversationId,
          clientMsgId: replyClientMsgId,
          teamworkTurn,
          teamworkWork: { sourceKey, scopeId: runId },
          text: answer.text,
          attachments: [],
          mentions: [node.botId],
        }, async () => { signal.throwIfAborted(); await validate?.(); });
        if (textPause === pause) await adoptInput(reply.message.id, replyClientMsgId);
        this.hooks.onBotDispatchNeeded(node.botId);
      } finally {
        textReplyBusy = false;
      }
    };
    try {
      while (!signal.aborted) {
        if (validate) await this.store.db.serial(validate);
        await sleep(Math.min(pollMs, inactivity.remainingMs), undefined, { signal });
        if (textPause) {
          inactivity.renew();
          if (textPause.accepted) {
            const { accepted: _accepted, ...outcome } = textPause;
            return outcome;
          }
          if (textReplyBusy) continue;
          // The owner may also reply in the node's own conversation.
          const paused = textPause;
          let claimed = false;
          try {
            const typed = await this.store.db.transaction(async () => {
              signal.throwIfAborted();
              if (textPause !== paused || paused.accepted) return;
              await validate?.();
              const candidate = await this.store.db.get<{ id: string; client_msg_id: string | null; dispatched: number }>(
                `SELECT m.id,m.client_msg_id,d.dispatched FROM messages m JOIN deliveries d ON d.message_id=m.id
                 WHERE m.conversation_id=? AND d.bot_id=? AND m.author_type='user' AND m.author_id=? AND m.status='complete'
                   AND m.created_at>(SELECT created_at FROM messages WHERE id=?) AND (m.reply_to IS NULL OR m.reply_to=?)
                   AND m.bot_source_json IS NULL AND m.forwarded_json IS NULL AND m.discussion_json IS NULL
                   AND m.history_json IS NULL AND m.teamwork_context_json IS NULL AND m.teamwork_handoff IS NULL
                   AND NOT EXISTS (SELECT 1 FROM teamwork_inputs t WHERE t.message_id=m.id)
                   AND coalesce(m.client_msg_id,'') NOT GLOB 'twmsg_*' AND coalesce(m.client_msg_id,'') NOT GLOB 'twreply_*'
                   AND coalesce(m.client_msg_id,'') NOT GLOB 'twupq_*' AND coalesce(m.client_msg_id,'') NOT GLOB 'gdnote_*'
                 ORDER BY m.created_at,m.rowid LIMIT 1`,
                [conversationId, node.botId, userId, paused.messageId, paused.messageId],
              );
              if (!candidate || textPause !== paused || paused.accepted || textReplyBusy) return;
              textReplyBusy = true;
              claimed = true;
              // Claim only the reply selected by this wait, atomically with
              // the stop fence. A different branch cannot adopt it again.
              signal.throwIfAborted();
              await requireTeamworkWorkOpen(this.store.db, { sourceKey, scopeId: runId });
              await this.store.db.run(
                "INSERT INTO teamwork_inputs(message_id,bot_id,source_key,scope_id,admitted) VALUES(?,?,?,?,?)",
                [candidate.id, node.botId, sourceKey, runId, candidate.dispatched ? 1 : 0],
              );
              return candidate;
            });
            signal.throwIfAborted();
            if (typed) await adoptInput(typed.id, typed.client_msg_id ?? undefined);
          } finally {
            if (claimed) textReplyBusy = false;
          }
          continue;
        }
        const { delivery, replies, confirmation } = await this.store.db.serial(async () => ({
          delivery: await this.store.db.get<{ status: string; outcome_json: string | null }>(
            "SELECT status,outcome_json FROM deliveries WHERE message_id=? AND bot_id=?",
            [inputMessageId, node.botId],
          ),
          ...await readTeamworkConfirmation(this.store, conversationId, node.botId, inputMessageId, observedConfirmations),
        }));
        signal.throwIfAborted();
        for (const reply of replies) {
          inactivity.observe(reply.id, reply.version, () => teamworkReplyContent(reply.blocks));
          if (hasPendingTeamworkCard(reply.blocks)) interactiveCardMessageIds.add(reply.id);
        }
        if (delivery?.status === "failed" || delivery?.status === "cancelled") {
          throw new Error(`delivery_${delivery.status}`);
        }
        const deliveryOutcome = parseStoredDeliveryTurnOutcome(delivery?.outcome_json);
        const activeScoped = replies.some(({ blocks }) => hasActiveRunCard(blocks, true));
        // An explicitly unfinished workflow reply has no handoff even if the
        // original chat still has an active review that can report later.
        if (deliveryOutcome && deliveryOutcome.outcome !== "completed"
          && (!activeScoped || teamworkTurn && deliveryOutcome.outcome === "incomplete")) {
          throw new Error(`bot_turn_${deliveryOutcome.outcome}`);
        }
        if (confirmation.state === "failed" || deliveryOutcome?.outcome === "completed" && replies.some(row => row.status === "error")) {
          throw new Error("bot_turn_failed");
        }
        const approval = confirmation.state === "pending" ? confirmation.approval :
          !deliveryOutcome || activeScoped
            ? replies.find(row => row.status !== "error" && hasPendingTeamworkCard(row.blocks))
            : undefined;
        await onApproval(approval && ("messageId" in approval ? approval : { messageId: approval.id }));
        if (approval) {
          inactivity.renew();
          continue;
        }
        const anyActive = deliveryOutcome ? activeScoped : replies.some(
          ({ status, blocks }) =>
            status === "pending" ||
            status === "streaming" ||
            hasActiveRunCard(blocks) ||
            hasPendingTeamworkCard(blocks),
        );
        const outputRows = confirmation.state === "ready" ? confirmation.replies : confirmation.state === "ordinary" ? replies : [];
        const completed = outputRows.filter(reply => {
          if (reply.status !== "complete") return false;
          if (interactiveCardMessageIds.has(reply.id) || hasPendingTeamworkCard(reply.blocks) || isTeamworkAuditText(blocksText(reply.blocks))) return false;
          return !!teamworkReplyText(reply) || messageAttachmentIds(reply.blocks).size > 0 ||
            teamworkConfirmedFiles(reply.blocks).length > 0;
        });
        if (!anyActive && replies.some(reply => reply.status === "error" || (!deliveryOutcome && teamworkReplyFailed(reply)))) {
          if (teamworkTurn && delivery?.status === "pending") {
            // The run card can finish before Gateway stores the more specific
            // workflow outcome. Give that receipt a bounded opportunity to arrive.
            const now = Date.now();
            firstProvisionalFailureAt ??= now;
            const graceRemaining = TURN_OUTCOME_GRACE_MS - (now - firstProvisionalFailureAt);
            if (graceRemaining > 0) {
              if (!inactivity.remainingMs) await sleep(Math.min(pollMs, graceRemaining), undefined, { signal });
              continue;
            }
          }
          throw new Error("bot_turn_failed");
        }
        if (!anyActive && delivery?.status === "accepted" && (completed.length || confirmation.state === "ready")) {
          if (!completed.length) throw new Error("bot_turn_incomplete");
          const allAttachmentIds = new Set<string>();
          const texts: string[] = [];
          for (const reply of completed) {
            const text = teamworkReplyText(reply);
            if (text) texts.push(text);
            for (const attId of messageAttachmentIds(reply.blocks)) allAttachmentIds.add(attId);
          }
          const outcome = {
            output: confirmation.state === "ready" ? teamworkFinalReply(completed)?.text ?? "" : texts.join("\n\n"),
            messageId: completed[completed.length - 1]!.id,
            localAttachmentIds: [...allAttachmentIds],
          };
          const excerpt = teamworkTextQuestionExcerpt(outcome.output, workflow.questionPolicy);
          if (!excerpt) return outcome;
          // The Bot asked the owner in plain text. Wait for the owner instead of handing the question downstream.
          textPause = outcome;
          this.textReplies.set(waiterKey, { userId, workflowId: workflow.id, answer: answerText });
          await onApproval({ messageId: outcome.messageId, kind: "text_reply", detail: excerpt });
          continue;
        }
        if (inactivity.remainingMs) {
          checkedExecution = false;
        } else if (checkedExecution || !this.hooks.readInputStatus) {
          break;
        } else {
          const state = await this.hooks.readInputStatus(node.botId, conversationId, inputMessageId);
          signal.throwIfAborted();
          // Reread after a negative probe: a terminal reply may have arrived while it ran.
          checkedExecution = !inactivity.keepWaiting(state);
        }
      }
    } finally {
      if (this.textReplies.get(waiterKey)?.answer === answerText) this.textReplies.delete(waiterKey);
    }
    throw new Error(signal.aborted ? "teamwork_stopped" : "node_reply_timeout");
  }

  /** Upload local attachments to a remote Host via signed BotMessages protocol. */
  private async transferLocalAttachmentsToRemote(
    userId: string,
    sourceBot: string,
    targetHostId: string,
    targetBotId: string,
    targetConversationId: string,
    localAttachmentIds: readonly string[],
    signal: AbortSignal,
  ): Promise<string[]> {
    if (localAttachmentIds.length === 0) return [];
    const { attachments, botMessages } = this.hooks;
    if (!attachments || !botMessages) throw new Error("teamwork_attachment_upload_unavailable");
    const uploadedIds: string[] = [];
    const guard = async () => signal.throwIfAborted();

    for (const attId of localAttachmentIds) {
      signal.throwIfAborted();
      const { row, bytes } = await attachments.download({ userId }, attId)
        .then(async file => ({ row: file.row, bytes: await readFile(file.path, { signal }) }))
        .catch(cause => {
          signal.throwIfAborted();
          throw new Error("teamwork_attachment_download_failed", { cause });
        });
      if (!bytes.length) throw new Error("teamwork_attachment_empty_upload_unsupported");
      const sha256 = createHash("sha256").update(bytes).digest("hex");

      try {
        const init = (await botMessages.local(
          {
            operation: "upload",
            requestId: newId("twup"),
            host: targetHostId,
            bot: targetBotId,
            conversation: targetConversationId,
            data: { name: row.name, mime: row.mime, size: bytes.length, sha256 },
          },
          sourceBot,
          guard,
          true,
        )) as { id?: string };
        const uploadId = idSchema.parse(init?.id);

        let index = 0;
        for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
          const slice = bytes.subarray(offset, Math.min(bytes.length, offset + CHUNK_BYTES));
          const receipt = await botMessages.local(
            {
              operation: "chunk",
              requestId: newId("twch"),
              host: targetHostId,
              bot: targetBotId,
              conversation: targetConversationId,
              data: { uploadId, index, bytes: slice.toString("base64") },
            },
            sourceBot,
            guard,
            true,
          ) as { ok?: boolean } | undefined;
          if (receipt?.ok !== true) throw new Error("teamwork_attachment_chunk_unconfirmed");
          index++;
        }

        const completed = await botMessages.local(
          {
            operation: "complete",
            requestId: newId("twcp"),
            host: targetHostId,
            bot: targetBotId,
            conversation: targetConversationId,
            data: { uploadId },
          },
          sourceBot,
          guard,
          true,
        ) as { id?: string } | undefined;
        if (completed?.id !== uploadId) throw new Error("teamwork_attachment_upload_unconfirmed");
        uploadedIds.push(uploadId);
      } catch (cause) {
        signal.throwIfAborted();
        throw new Error("teamwork_attachment_upload_failed", { cause });
      }
    }
    return uploadedIds;
  }

  /** Execute a cross-host node directly Hub-to-Hub using signed BotMessages (honoring exact Bot/Host grants). */
  private async runCrossHostNodeTurn(
    userId: string,
    workflow: TeamworkWorkflow,
    node: TeamworkNode,
    sourceBot: string,
    runId: string,
    prompt: () => string,
    localAttachmentIds: string[],
    onInputUpdated: InputUpdated,
    onApproval: PendingApprovalUpdate,
    signal: AbortSignal,
  ): Promise<NodeTurnOutcome> {
    signal.throwIfAborted();
    const botMessages = this.hooks.botMessages;
    if (!botMessages) {
      throw new Error("cross_host_bot_messages_unavailable");
    }
    if (localAttachmentIds.length > BOT_MESSAGE_ATTACHMENT_LIMIT) {
      throw new Error("teamwork_attachment_limit_exceeded");
    }
    const targetHostId = messageHostId(node.hostPublicKey);
    const guard = async () => signal.throwIfAborted();

    const target = { host: targetHostId, bot: node.botId };
    const resolve = async (requestId: string, lookup: { conversationId: string } | { title: string }) => {
      const exact = "conversationId" in lookup ? lookup.conversationId : undefined;
      const resolved = await botMessages.local({
        ...target, operation: "resolve", requestId,
        ...(exact ? { conversation: exact } : {}),
        data: { includeArchiveState: true, ...("title" in lookup ? { newConversation: lookup.title } : {}) },
      }, sourceBot, guard, true) as BotMessageTarget;
      if (!resolved?.conversationId || exact && exact !== resolved.conversationId) {
        throw new Error("cross_host_conversation_resolve_failed");
      }
      // Older peers ignore the opt-in field. Their signed list contains only active chats.
      const archived = resolved.archived ?? !remoteConversationList.parse(await botMessages.local({
        ...target, operation: "list", requestId, data: {},
      }, sourceBot, guard, true)).conversations.some(chat => chat.id === resolved.conversationId);
      return { id: resolved.conversationId, title: resolved.conversationName, archived };
    };

    // A manually linked conversation must still be used by exact ID.
    let targetConversationId = node.conversationId;
    const bound = targetConversationId && node.kind === "bot"
      ? await resolve(newId("twxres"), { conversationId: targetConversationId }) : undefined;
    if (!targetConversationId || bound?.archived) {
      const created = await allocateTeamworkConversation(async previous => {
        const { requestId, title } = await teamworkConversationRequest(workflow, node, previous);
        const resolved = await resolve(requestId, { title });
        return { ...resolved, title: resolved.title || title };
      }, targetConversationId);
      targetConversationId = created.id;
      const binding = { conversationId: created.id, conversationTitle: created.title };
      await this.workflows.bindNodeConversation(userId, workflow.id, node, binding);
      Object.assign(node, binding);
    }

    const remoteAttachments = await this.transferLocalAttachmentsToRemote(
      userId,
      sourceBot,
      targetHostId,
      node.botId,
      targetConversationId,
      localAttachmentIds,
      signal,
    );

    const requestId = newId("twxsend");
    await onInputUpdated({ lastInputClientMsgId: botMessageInputClientId(this.hooks.localPublicKey, sourceBot, requestId) });
    const sendRes = (await botMessages.local(
      {
        operation: "send",
        requestId,
        host: targetHostId,
        bot: node.botId,
        conversation: targetConversationId,
        data: {
          text: prompt(),
          ...(remoteAttachments.length > 0 ? { attachments: remoteAttachments } : {}),
        },
      },
      sourceBot,
      guard,
      true,
      { sourceKey: this.hooks.localPublicKey, scopeId: runId },
    )) as { messageId?: string; conversationId?: string };

    if (!sendRes?.messageId) {
      throw new Error("cross_host_send_missing_message_id");
    }
    await onInputUpdated({ lastInputMessageId: sendRes.messageId });
    const remoteConvId = sendRes.conversationId ?? targetConversationId;
    const inactivity = new TeamworkReplyInactivity();
    let pollMs = Math.max(10, this.hooks.pollMs ?? HUB_POLL_MS);
    let legacyText = "";
    const legacyFiles = new Set<string>();
    let sawConfirmation = false;

    while (!signal.aborted) {
      const remainingAtRequest = inactivity.remainingMs;
      let waited: {
        status?: string;
        messageId?: string;
        botId?: string;
        conversationId?: string;
        text?: string;
        teamworkText?: string;
        teamworkFailed?: boolean;
        teamworkConfirmation?: boolean;
        teamworkProgress?: unknown;
        teamworkInputStatus?: unknown;
        pendingApproval?: unknown;
        files?: RemoteReplyFile["file"][];
      };
      try {
        waited = (await botMessages.local(
          {
            operation: "wait",
            requestId: newId("twxwait"),
            host: targetHostId,
            bot: node.botId,
            conversation: remoteConvId,
            data: {
              messageId: sendRes.messageId,
              teamworkReply: true,
              teamworkProgress: true,
              ...(!remainingAtRequest ? { teamworkExecution: true } : {}),
              waitMs: this.hooks.pollMs === undefined ? Math.min(6_000, remainingAtRequest) : 0,
            },
          },
          sourceBot,
          guard,
          true,
        )) as typeof waited;
      } catch (error) {
        // The remote input already has a receipt. Retry only the read, never the dispatch.
        signal.throwIfAborted();
        if (!temporaryPeerReadFailure(error)) throw error;
        await sleep(pollMs, undefined, { signal });
        if (this.hooks.pollMs === undefined) pollMs = Math.min(pollMs * 2, REMOTE_POLL_MAX_MS);
        continue;
      }
      signal.throwIfAborted();
      const progress = teamworkProgressSchema.safeParse(waited?.teamworkProgress);
      if (progress.success && waited.messageId === sendRes.messageId) {
        for (const reply of progress.data) {
          inactivity.observe(reply.id, reply.version, () => reply.digest);
        }
      } else if (waited?.teamworkProgress === undefined) {
        // Older Hosts may report usable answer text and attachments. Their
        // unstructured fallback text may contain changing run-card chrome.
        const text = typeof waited?.teamworkText === "string" ? waited.teamworkText.trim() : "";
        if (text && text !== legacyText) {
          legacyText = text;
          inactivity.renew();
        }
        for (const file of Array.isArray(waited?.files) ? waited.files : []) {
          if (idSchema.safeParse(file?.id).success && !legacyFiles.has(file.id)) {
            legacyFiles.add(file.id);
            inactivity.renew();
          }
        }
      }
      sawConfirmation ||= waited?.teamworkConfirmation === true;
      const approval = teamworkPendingApprovalSchema.safeParse(waited?.pendingApproval);
      await onApproval(approval.data);
      if (approval.success) inactivity.renew();

      if (waited?.teamworkFailed && !approval.success) throw new Error("cross_host_turn_failed");
      if (!approval.success && (waited?.status === "complete" || waited?.status === "completed")) {
        if (sawConfirmation && waited.teamworkConfirmation !== true) throw new Error("cross_host_turn_incomplete");
        if (!Array.isArray(waited.files) || waited.files.some(file => !idSchema.safeParse(file?.id).success)) {
          throw new Error("teamwork_reply_attachments_unavailable");
        }
        return {
          output: (waited.teamworkText ?? waited.text ?? "").trim(),
          messageId: sendRes.messageId,
          localAttachmentIds: [],
          remoteFiles: waited.files.map(file => ({
            host: targetHostId, bot: node.botId, conversation: remoteConvId, messageId: sendRes.messageId!,
            sourceBot, file,
          })),
        };
      }
      if (waited?.status === "failed" || waited?.status === "error" || waited?.status === "cancelled" || waited?.status === "uncertain") {
        throw new Error(`cross_host_turn_${waited.status}`);
      }
      if (!remainingAtRequest && waited?.status === "pending"
        && waited.messageId === sendRes.messageId && waited.conversationId === remoteConvId && waited.botId === node.botId) {
        inactivity.keepWaiting(waited.teamworkInputStatus);
      }
      if (!inactivity.remainingMs) {
        // A pending snapshot requested before the deadline can reach us
        // after it. Take one immediate snapshot at the deadline before failing.
        if (!remainingAtRequest) break;
        continue;
      }
      await sleep(Math.min(pollMs, inactivity.remainingMs), undefined, { signal });
      if (this.hooks.pollMs === undefined) pollMs = Math.min(pollMs * 2, REMOTE_POLL_MAX_MS);
    }
    throw new Error(signal.aborted ? "teamwork_stopped" : "cross_host_reply_timeout");
  }

  private async executeRun(
    userId: string,
    workflow: TeamworkWorkflow,
    run: TeamworkRun,
    controller: AbortController,
    participant?: ParticipantExecution,
  ): Promise<void> {
    // Read only the explicitly bound local chats. An exact remote title comes
    // from the saved canvas or the existing cross-host binding receipt.
    const localTitles = new Map(await Promise.all(workflow.nodes.map(async node => {
      const id = node.conversationId;
      const chat = id && node.hostPublicKey === this.hooks.localPublicKey
        ? await this.store.conversationForUser(userId, id).catch(() => undefined)
        : undefined;
      return [node.id, chat?.title && !chat.hidden ? { id: chat.id, title: chat.title } : undefined] as const;
    })));
    const { entries, forwardIncoming, feedbackIds, oneWayReviewIds } = teamworkDependencies(workflow.nodes, workflow.edges);
    const nodeById = new Map(workflow.nodes.map(n => [n.id, n]));
    const incoming = new Map<string, TeamworkEdge[]>();
    const outgoing = new Map<string, TeamworkEdge[]>();
    for (const node of workflow.nodes) {
      incoming.set(node.id, []);
      outgoing.set(node.id, []);
    }
    for (const edge of workflow.edges) {
      incoming.get(edge.toNodeId)?.push(edge);
      outgoing.get(edge.fromNodeId)?.push(edge);
    }

    const edgeDeliveries = new Map<string, { output: string; round: number; execution: number; attachmentIds: string[]; remoteFiles?: RemoteReplyFile[]; fromLocalBotId?: string }>();
    const edgeRounds = new Map<string, number>();
    const pendingMergeEdges = new Map<string, Set<string>>();
    const activeNodes = new Set<string>();
    const executedCounts = new Map<string, number>();
    const MAX_NODE_EXECUTIONS = 12;
    const snapshot = participant?.checkpoint;
    const frontier = new Map<string, { triggers: string[]; upstream?: ParticipantStep["upstream"] }>(
      snapshot?.frontier ?? entries.map(node => [node.id, { triggers: [] }]));
    if (snapshot) {
      for (const [id, delivery] of snapshot.deliveries) {
        edgeDeliveries.set(id, { ...delivery, output: "", attachmentIds: [] });
        edgeRounds.set(id, delivery.round);
      }
      for (const [id, edges] of snapshot.merges) pendingMergeEdges.set(id, new Set(edges));
      for (const [id, state] of Object.entries(run.nodeStates)) executedCounts.set(id, state.roundsCompleted);
    }

    const persist = async () => {
      run.snapshotSequence = (run.snapshotSequence ?? 0) + 1;
      const checkpoint = participant ? JSON.stringify({
        deliveries: [...edgeDeliveries].map(([id, { round, execution }]) => [id, { round, execution }]),
        merges: [...pendingMergeEdges].map(([id, edges]) => [id, [...edges]]),
        frontier: [...frontier],
      } satisfies ParticipantCheckpoint) : undefined;
      const copy = structuredClone(run);
      // Never retire receipts or advance a prepared branch past a failed
      // checkpoint. A newer independent snapshot may already include it.
      while (!controller.signal.aborted) {
        try {
          const saved = await this.workflows.saveRun(userId, workflow.id, { run: copy },
            async () => controller.signal.throwIfAborted(), checkpoint);
          if (saved.status === "stopped") controller.abort();
          break;
        } catch (error) {
          if (!participant || controller.signal.aborted) break;
          const code = error instanceof Error && "code" in error ? String(error.code) : "";
          if (!/^SQLITE_(BUSY|LOCKED|IOERR)(_|$)/.test(code)) {
            controller.abort();
            if (await this.workflows.interruptParticipant(run.id)) await this.cancelParticipant(run.id);
            break;
          }
          await sleep(2_000, undefined, { signal: controller.signal }).catch(() => undefined);
        }
      }
    };

    const runNode = async (nodeId: string, triggerEdgeIds: string[]): Promise<void> => {
      if (controller.signal.aborted) return;
      const node = nodeById.get(nodeId);
      if (!node || activeNodes.has(nodeId)) return;
      if ((executedCounts.get(nodeId) ?? 0) >= MAX_NODE_EXECUTIONS) return;
      activeNodes.add(nodeId);
      const prior = frontier.get(nodeId);
      const command = prior?.upstream ?? (incoming.get(nodeId) ?? []).flatMap(edge => {
        const delivery = edgeDeliveries.get(edge.id);
        return delivery ? [{ edgeId: edge.id, round: delivery.round, execution: delivery.execution }] : [];
      });
      if (participant) frontier.set(nodeId, { triggers: triggerEdgeIds, upstream: command });
      // A revision can continue through more than one forward connection.
      const revising = triggerEdgeIds.some(id => feedbackIds.has(id) || (edgeDeliveries.get(id)?.round ?? 0) > 1);
      const startedAt = prior?.upstream ? run.nodeStates[nodeId]?.startedAt ?? Date.now() : Date.now();
      if (!prior?.upstream) run.nodeStates[nodeId] = { ...run.nodeStates[nodeId]!, status: "running", startedAt, error: undefined, lastInputClientMsgId: undefined, lastInputMessageId: undefined };
      for (const eid of triggerEdgeIds) {
        run.edgeStates[eid] = { ...run.edgeStates[eid]!, status: "running" };
      }
      await persist();
      if (controller.signal.aborted) return;

      const upstreamDeliveries = (incoming.get(nodeId) ?? [])
        .filter(e => edgeDeliveries.has(e.id))
        .map(e => ({
          fromNode: nodeById.get(e.fromNodeId)!,
          edge: e,
          delivery: edgeDeliveries.get(e.id)!,
        }))
        .filter(item => !!item.fromNode);

      const upstreamInputs = upstreamDeliveries.map(u => ({
        fromNode: u.fromNode,
        edge: u.edge,
        output: u.delivery.output,
        round: u.delivery.round,
        feedback: feedbackIds.has(u.edge.id),
      }));
      const upstreamAttachmentIds = [...new Set(upstreamDeliveries.flatMap(u => u.delivery.attachmentIds))];
      const upstreamRemoteFiles = [...new Map(upstreamDeliveries.flatMap(u => u.delivery.remoteFiles ?? []).map(reply => [
        JSON.stringify([reply.host, reply.bot, reply.conversation, reply.messageId, reply.sourceBot, reply.file.id]), reply,
      ])).values()];
      const sourceBot = upstreamDeliveries[0]?.delivery.fromLocalBotId;
      const onInputUpdated = async (receipt: InputReceipt) => {
        run.nodeStates[nodeId] = { ...run.nodeStates[nodeId]!, ...receipt };
        await persist();
      };
      const onApproval = async (approval: TeamworkPendingApproval | undefined) => {
        const previous = run.nodeStates[nodeId]!;
        if (previous.pendingApproval?.messageId === approval?.messageId) return;
        run.nodeStates[nodeId] = { ...previous, status: approval ? "blocked" : "running", pendingApproval: approval };
        await persist();
      };

      // Headless Hub runner has no interactive UI, so treat upstream_resolve as auto_resolve
      // to guarantee Core auto-resolves AskUserQuestion without stalling.
      const effectivePolicy = workflow.questionPolicy === "upstream_resolve" ? "auto_resolve" : workflow.questionPolicy;
      const teamworkTurn: TeamworkTurn | undefined = effectivePolicy === "auto_resolve"
        ? { runId: run.id, nodeId: node.id, goal: run.goal.slice(0, 1000), policy: effectivePolicy } : undefined;
      const prompt = () => composeTeamworkNodePrompt({
        workflowName: workflow.name,
        nodes: workflow.nodes.map(item => {
          const chat = localTitles.get(item.id);
          return chat && chat.id === item.conversationId
            ? { ...item, conversationTitle: chat.title } : item;
        }),
        edges: workflow.edges,
        runId: run.id,
        goal: run.goal,
        node,
        questionPolicy: effectivePolicy,
        upstreamInputs,
      });

      try {
        const isRemote = !!node.hostPublicKey && node.hostPublicKey !== this.hooks.localPublicKey;
        if (isRemote && !participant) {
          // A signed reply file can be fetched only by its original sender.
          // Sending it onward would need authority from the remote source Bot,
          // which this runner cannot sign for or borrow from a local Bot.
          if (upstreamRemoteFiles.length) throw new Error("teamwork_remote_attachment_forwarding_unsupported");
          if (!sourceBot || upstreamDeliveries.some(u => u.delivery.fromLocalBotId !== sourceBot)) {
            throw new Error("cross_host_source_bot_required");
          }
        }
        const res = participant ? await participant.perform({
          nodeId,
          round: (executedCounts.get(nodeId) ?? 0) + 1,
          upstream: command,
        }, async ({ conversationId, conversationTitle, pendingApproval, waiting, ...input }) => {
          controller.signal.throwIfAborted();
          if (conversationId && conversationId !== node.conversationId) {
            const binding = { conversationId, conversationTitle: conversationTitle ?? "" };
            await this.workflows.bindNodeConversation(userId, workflow.id, node, binding);
            Object.assign(node, binding);
          }
          const previous = run.nodeStates[nodeId]!;
          const next = { ...previous, ...input, pendingApproval,
            status: waiting ? "disconnected" as const : pendingApproval ? "blocked" as const : "running" as const };
          if (JSON.stringify(next) === JSON.stringify(previous)) return;
          run.nodeStates[nodeId] = next;
          for (const id of triggerEdgeIds) run.edgeStates[id]!.status = waiting ? "disconnected" : "running";
          await persist();
        }, controller.signal) : isRemote
          ? await this.runCrossHostNodeTurn(userId, workflow, node, sourceBot!, run.id, prompt, upstreamAttachmentIds, onInputUpdated, onApproval, controller.signal)
          : await this.runLocalNodeTurn(userId, workflow, node, prompt, run.id, teamworkTurn, upstreamAttachmentIds, upstreamRemoteFiles, onInputUpdated, onApproval, controller.signal);
        controller.signal.throwIfAborted();

        const finishedAt = Date.now();
        const nextRound = (executedCounts.get(nodeId) ?? 0) + 1;
        executedCounts.set(nodeId, nextRound);
        run.nodeStates[nodeId] = {
          ...(participant ? run.nodeStates[nodeId] : {}),
          status: "completed",
          pendingApproval: undefined,
          startedAt,
          finishedAt,
          lastMessageId: res.messageId,
          outputExcerpt: res.output.slice(0, 320),
          fullOutput: res.output.slice(0, 40_000),
          roundsCompleted: nextRound,
        };
        for (const eid of triggerEdgeIds) {
          const prev = run.edgeStates[eid]!;
          run.edgeStates[eid] = {
            ...prev,
            status: "completed",
            transfers: prev.transfers + 1,
            lastTransferredAt: finishedAt,
            durationMs: finishedAt - startedAt,
            preview: res.output.slice(0, 140),
          };
        }
        const approved = isReviewLoopApproved(res.output);
        recordTeamworkOneWayReview(run, triggerEdgeIds, oneWayReviewIds, approved);
        if (!participant) await persist();
        controller.signal.throwIfAborted();

        const downstream = new Map<string, string[]>();
        for (const edge of outgoing.get(nodeId) ?? []) {
          const used = edgeRounds.get(edge.id) ?? 0;
          const feedback = feedbackIds.has(edge.id);
          if (feedback) {
            if (!recordTeamworkFeedback(run, edge, used, approved, finishedAt)) continue;
          } else if (used > 0 && !revising) {
            continue;
          }
          edgeRounds.set(edge.id, used + 1);
          edgeDeliveries.set(edge.id, {
            output: res.output,
            round: used + 1,
            execution: nextRound,
            attachmentIds: res.localAttachmentIds,
            remoteFiles: res.remoteFiles,
            ...(isRemote ? {} : { fromLocalBotId: node.botId }),
          });
          run.edgeStates[edge.id] = {
            ...run.edgeStates[edge.id]!,
            status: "running",
            error: feedback ? run.edgeStates[edge.id]?.error : undefined,
            preview: res.output.slice(0, 140),
          };

          const targetPending = pendingMergeEdges.get(edge.toNodeId) ?? new Set<string>();
          targetPending.add(edge.id);
          pendingMergeEdges.set(edge.toNodeId, targetPending);

          const ready = teamworkDependenciesReady(edge, forwardIncoming.get(edge.toNodeId) ?? [], input => edgeDeliveries.has(input.id));
          if (ready) {
            const drained = [...targetPending];
            targetPending.clear();
            const list = downstream.get(edge.toNodeId) ?? [];
            for (const id of drained) {
              if (!list.includes(id)) list.push(id);
            }
            downstream.set(edge.toNodeId, list);
          }
        }
        activeNodes.delete(nodeId);
        if (participant) {
          frontier.delete(nodeId);
          for (const [id, triggers] of downstream) {
            if (frontier.has(id) || (executedCounts.get(id) ?? 0) >= MAX_NODE_EXECUTIONS) downstream.delete(id);
            else frontier.set(id, { triggers });
          }
          await persist();
        }
        await Promise.all([...downstream.entries()].map(([tid, eids]) => runNode(tid, eids)));
      } catch (err) {
        activeNodes.delete(nodeId);
        frontier.delete(nodeId);
        if (!controller.signal.aborted) {
          const code = err instanceof Error ? err.message.slice(0, 500) : "teamwork_node_failed";
          run.nodeStates[nodeId] = { ...run.nodeStates[nodeId]!, status: "failed", finishedAt: Date.now(), pendingApproval: undefined, error: code };
          for (const eid of triggerEdgeIds) {
            run.edgeStates[eid] = { ...run.edgeStates[eid]!, status: "failed", error: code };
          }
          await persist();
        }
      }
    };

    await Promise.all([...frontier].map(([id, { triggers }]) => runNode(id, triggers)));
    if (!controller.signal.aborted) {
      finishTeamworkManualRun(run, Date.now());
      await persist();
      if (!controller.signal.aborted) await participant?.finish();
    }
  }
}
