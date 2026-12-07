import { TEAMWORK_STOP_CAPABILITY, type TeamworkWorkBinding } from "../../../src/client-protocol/teamwork-stop.js";
import { MESSAGE_ATTACHMENT_LIMIT, blocksText, type Block, type CardElement, type Message } from "../../../src/client-protocol/index.js";
import { backgroundTaskNotice, backgroundTaskStatus } from "../../../src/client-protocol/background-task.js";
import { engineTaskSnapshotSchema } from "../../../src/client-protocol/engine-tasks.js";
import { hasPendingCardAction } from "../../../src/client-protocol/message-clear.js";
import { messagePageSchema } from "../../../src/client-protocol/message-deletion.js";
import { anyRun, isRunActive, nativeRun, runFinalAnswer, runPageSchema, scopedJournal, type RunEntry } from "../../../src/client-protocol/run.js";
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
  teamworkWorkflowConfigSchema,
  type TeamworkEdge,
  type TeamworkNode,
  type TeamworkPendingApproval,
  type TeamworkRun,
  type TeamworkWorkflowConfig,
  settleStoppedTeamworkRun,
} from "../../../src/client-protocol/teamwork.js";
import { transientUploadError } from "../http-error.js";
import { TeamworkReplyInactivity, teamworkReplyContent } from "../../../src/client-protocol/teamwork-progress.js";
import { resolveAutonomousAskUserQuestion } from "../../../src/client-protocol/teamwork-question.js";
import { teamworkFinalReply, teamworkReplyFailed, teamworkReplyText } from "../../../src/client-protocol/teamwork-reply.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { anySignal, timeoutSignal } from "../abort-signals.js";
import type { HubConnection } from "../connection.js";
import { networkCanonical } from "../../../src/client-protocol/private-network.js";
import type { SignedBotPassport } from "../../../src/client-protocol/bot-messages.js";
import { TEAMWORK_HANDOFF_ATTACHMENT_LIMIT, type TeamworkHandoffIntent } from "../../../src/client-protocol/teamwork-handoff.js";
import { TEAMWORK_BACKGROUND_CAPABILITY } from "../../../src/client-protocol/teamwork-turn.js";
import { t } from "../i18n.js";
import { uploadFile } from "../files.js";
import { imageExportFilename } from "../image-export.js";
import { nativeQuestionData, type QuestionData } from "../question-draft.js";
import { queueRequest } from "../prompt-queue-request.js";
import { runProse } from "../run-presentation.js";
import { checkTeamworkCrossHostPermissions } from "./permissions.js";
import { teamworkDisplayNodes } from "./conversation-titles.js";

export function hasActiveRunCard(blocks: readonly Block[]): boolean {
  return blocks.some(block => {
    if (block.type !== "card") return false;
    const summary = anyRun(block);
    return !!summary && isRunActive(summary.phase);
  });
}

function hasUnconfirmedBackground(blocks: readonly Block[]): boolean {
  return blocks.some(block => block.type === "card" && nativeRun(block)?.phase === "done"
    && block.elements.some(element => element.id === "run_background_note"));
}

function isBoundTerminalBackgroundReport(reply: Message): boolean {
  return reply.status === "complete" && reply.blocks.some(block => {
    if (block.type !== "card" || backgroundTaskNotice(block)?.origin !== "bound") return false;
    const status = backgroundTaskStatus(block);
    return status === "done" || status === "error" || status === "stopped";
  });
}

type TeamworkConnection = NonNullable<AdhdHost["connection"]>;

// v1.7.0 renders the final foreground body as top-level markdown, before the
// folded process panel. It predates the run_final_answer element name.
export function legacyForegroundReply(replies: readonly Message[]) {
  for (const reply of [...replies].reverse()) {
    const card = reply.blocks.find(block => block.type === "card" && nativeRun(block)?.phase === "done");
    if (card?.type !== "card") continue;
    const text = runProse(card).filter(element => element.id !== "run_goal_banner")
      .map(element => element.text).join("\n\n").trim();
    if (text && !/^_?(?:（未返回内容）|\(no content returned\)|（内容は返されませんでした）)_?$/.test(text)) {
      return { reply, text };
    }
  }
}

async function readLegacyReplyJournal(connection: TeamworkConnection, messageId: string, params: URLSearchParams, signal: AbortSignal) {
  const request = queueRequest([signal], 6_000);
  const entries: RunEntry[] = [];
  try {
    for (;;) {
      const page = runPageSchema.parse(await request.wait(connection.http(
        `/api/messages/${encodeURIComponent(messageId)}/run?${params}`, { signal: request.signal },
      )));
      if (page.expired) return;
      entries.push(...page.entries);
      if (page.next === null) return entries;
      if (!page.entries.length || page.next <= Number(params.get("after") ?? 0)) return;
      params.set("after", String(page.next));
    }
  } catch {
    signal.throwIfAborted();
  } finally {
    request.dispose();
  }
}

function isLegacyBackgroundLaunch(entry: RunEntry): boolean {
  if (entry.kind !== "tool" || entry.status === "error" || !entry.input || !entry.name
    || !["Bash", "Agent", "Task"].includes(entry.name)) return false;
  try {
    return JSON.parse(entry.input)?.run_in_background === true;
  } catch {
    return entry.input.includes("run_in_background");
  }
}

/** The legacy terminal card flushes its foreground journal before publication.
 * A command exit removes the note from the card, but both receipts remain in
 * that input's journal. A conversation-wide task list cannot prove delivery. */
async function legacyBackgroundTaskCount(connection: TeamworkConnection, replies: readonly Message[], signal: AbortSignal) {
  const ids = new Set<string>();
  let launches = 0;
  let hasForegroundJournal = false;
  for (const reply of replies) {
    const card = reply.blocks.find(block => block.type === "card" && (nativeRun(block) || runFinalAnswer(block)));
    if (!card || card.type !== "card") continue;
    const run = nativeRun(card);
    if (!run || run.detailsUnavailable || run.truncated) return undefined;
    const entries = await readLegacyReplyJournal(connection, reply.id, new URLSearchParams({ q: "background" }), signal);
    if (!entries) return undefined;
    hasForegroundJournal = true;
    for (const entry of entries) {
      if (entry.name === "background_task_started" || entry.name === "background_task_finished") {
        if (!entry.callId) return undefined;
        ids.add(entry.callId);
      } else if (isLegacyBackgroundLaunch(entry)) {
        launches++;
      }
    }
  }
  const claudeReply = replies.some(reply =>
    connection.state.bots?.some(bot => bot.id === reply.authorId && bot.engine === "claude"));
  if ((!hasForegroundJournal && claudeReply) || launches > ids.size
    || (!ids.size && replies.some(reply => hasUnconfirmedBackground(reply.blocks)))) return undefined;
  return ids.size;
}

/** A legacy report does not expose its native task ID. Only one foreground
 * task and one bound review can be attributed without guessing. The final
 * card's prose needs corroboration from the model's own scoped answer, since
 * a successful command can otherwise render a summary with no review text. */
async function legacyReviewedReply(connection: TeamworkConnection, replies: readonly Message[], signal: AbortSignal) {
  const reports = replies.flatMap(reply => reply.status === "complete" ? reply.blocks.flatMap(block => {
    if (block.type !== "card" || nativeRun(block)) return [];
    const notice = backgroundTaskNotice(block);
    const run = anyRun(block);
    return notice?.origin === "bound" && backgroundTaskStatus(block) === "done" && !notice.delivery
      && notice.contentKind !== "command_output" && run?.phase === "done"
      ? [{ reply, block, run }] : [];
  }) : []);
  if (reports.length !== 1) return;
  const { reply, block, run } = reports[0]!;
  if (scopedJournal(block, run)?.pending) return "pending" as const;
  if (run.detailsUnavailable || run.truncated) return;
  const output = runProse(block).map(element => element.text).join("\n\n").trim();
  if (!output) return;
  const entries = await readLegacyReplyJournal(connection, reply.id, new URLSearchParams({ scopes: "1" }), signal);
  const answer = entries?.reverse().find(entry => entry.scope?.kind === "background" && !entry.scope.parentId
    && entry.kind === "text" && !entry.name && entry.text?.trim());
  if (!answer?.text?.includes(output)) return;
  return { reply, text: output };
}

function isQuestionFormMessage(message: Message): boolean {
  const hasForm = (elements: CardElement[]): boolean =>
    elements.some(el => (el.type === "form" && !!nativeQuestionData(el)) || (!!el.children?.length && hasForm(el.children)));
  return message.blocks.some(b => b.type === "card" && hasForm(b.elements));
}

export interface TeamworkArtifactRef {
  id: string;
  name: string;
  mime: string;
  hostPublicKey: string;
  conversationId: string;
}

function extractMessageArtifacts(messages: readonly Message[], hostPublicKey: string): TeamworkArtifactRef[] {
  const seen = new Set<string>();
  const out: TeamworkArtifactRef[] = [];
  const add = (id: string, conversationId: string, name: string | undefined, mime: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, name: name?.trim() || `${id}.${mime.startsWith("image/") ? "png" : "bin"}`, mime, hostPublicKey, conversationId });
  };
  const visitImages = (elements: CardElement[], conversationId: string) => {
    for (const element of elements) {
      if (element.type === "image" && element.attachmentId) add(element.attachmentId, conversationId, element.name, "image/png");
      if (element.children) visitImages(element.children, conversationId);
    }
  };
  for (const { blocks, conversationId } of messages) {
    for (const block of blocks) {
      if (block.type === "file") add(block.attachmentId, conversationId, block.name, block.mime);
      else if (block.type === "image") add(block.attachmentId, conversationId, block.title, "image/png");
      else if (block.type === "audio") add(block.attachmentId, conversationId, block.name, "application/octet-stream");
      else if (block.type === "card") visitImages(block.elements, conversationId);
    }
  }
  return out;
}

/** Recover an exact completed turn's files, including on devices without its local history. */
async function readRetryArtifacts(
  connection: HubConnection,
  conversationId: string,
  botId: string,
  hostPublicKey: string,
  replyId: string,
  signal: AbortSignal,
): Promise<TeamworkArtifactRef[]> {
  const belongsToBot = (message: Message) => message.conversationId === conversationId &&
    message.authorType === "bot" && message.authorId === botId && message.status === "complete" && !isQuestionFormMessage(message);
  const cached = await connection.cache.messages(conversationId).catch(() => []);
  const cachedReply = cached.find(message => message.id === replyId && belongsToBot(message));
  if (cachedReply && (!cachedReply.replyTo || cached.some(message => message.id === cachedReply.replyTo))) {
    const replies = cachedReply.replyTo
      ? cached.filter(message => message.replyTo === cachedReply.replyTo && belongsToBot(message))
      : [cachedReply];
    return extractMessageArtifacts(replies, hostPublicKey);
  }

  const requestSignal = anySignal([signal, timeoutSignal(20_000)]);
  const filesByInput = new Map<string, TeamworkArtifactRef[][]>();
  const inputs = new Set<string>();
  const cursors = new Set<string>();
  let anchor: { replyTo?: string; files: TeamworkArtifactRef[] } | undefined;
  let before: string | undefined;
  try {
    do {
      requestSignal.throwIfAborted();
      const query = before ? `?${new URLSearchParams({ before })}` : "";
      const page = await connection.http<{ messages: Message[]; nextBefore?: string }>(
        `/api/conversations/${conversationId}/messages${query}`, { signal: requestSignal },
      );
      if (!Array.isArray(page.messages)) break;
      for (const message of page.messages) {
        if (message.conversationId !== conversationId) continue;
        if (message.authorType === "user") inputs.add(message.id);
        if (!belongsToBot(message)) continue;
        const files = extractMessageArtifacts([message], hostPublicKey);
        if (message.id === replyId) anchor = { replyTo: message.replyTo, files };
        if (message.replyTo && files.length) {
          const batches = filesByInput.get(message.replyTo) ?? [];
          batches.push(files);
          filesByInput.set(message.replyTo, batches);
        }
      }
      if (anchor && !anchor.replyTo) return anchor.files;
      if (anchor?.replyTo && (inputs.has(anchor.replyTo) || !page.nextBefore)) {
        // Host history is newest-first. Restore the reply order seen on a live turn.
        return filesByInput.get(anchor.replyTo)?.reverse().flat() ?? [];
      }
      before = page.nextBefore;
      if (before && cursors.has(before)) break;
      if (before) cursors.add(before);
    } while (before);
  } catch {
    signal.throwIfAborted();
  }
  throw new Error("teamwork_retry_source_reply_unavailable");
}

const UPSTREAM_QA_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 1200;
const NODE_RECONNECT_GRACE_MS = 12_000;
// Bound a stalled local cache read without discarding an in-flight snapshot on a timer tick.
const CACHE_READ_TIMEOUT_MS = 15_000;

interface PendingQuestionCard {
  messageId: string;
  actionId: string;
  data: QuestionData;
}

function findPendingQuestionCard(messages: readonly Message[]): PendingQuestionCard | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.status === "deleted" || msg.authorType !== "bot") continue;
    const visit = (elements: CardElement[]): PendingQuestionCard | undefined => {
      for (const el of elements) {
        if (el.type === "form" && !el.disabled) {
          const data = nativeQuestionData(el);
          const submit = el.children?.find(child => child.name === "askq_submit" && !child.disabled && child.actionId);
          if (data && submit?.actionId) {
            return { messageId: msg.id, actionId: submit.actionId, data };
          }
        }
        if (el.children?.length) {
          const nested = visit(el.children);
          if (nested) return nested;
        }
      }
      return undefined;
    };
    for (const block of msg.blocks) {
      if (block.type === "card") {
        const found = visit(block.elements);
        if (found) return found;
      }
    }
  }
  return undefined;
}

/** Detect a pending non-question approval card (e.g. shell/file permission) so the canvas can highlight it cleanly. */
function findPendingApprovalCard(messages: readonly Message[]): TeamworkPendingApproval | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.status === "deleted" || msg.authorType !== "bot") continue;
    if (!hasPendingCardAction(msg.blocks)) continue;
    // Skip AskUserQuestion forms (handled by findPendingQuestionCard)
    if (findPendingQuestionCard([msg])) continue;
    const card = msg.blocks.find((b): b is Extract<Message["blocks"][number], { type: "card" }> => b.type === "card");
    const title = card?.title?.trim().slice(0, 180);
    const detail = blocksText(msg.blocks).replace(title ?? "", "").trim().slice(0, 320);
    return {
      messageId: msg.id,
      ...(title ? { title } : {}),
      ...(detail ? { detail } : {}),
    };
  }
  return undefined;
}

function messageVisibleText(message: Message): string {
  return blocksText(message.blocks).trim();
}

export function repliesToInput(messages: readonly Message[], clientMsgId: string, botId: string): Message[] {
  const input = messages.find(message => message.authorType === "user" && message.clientMsgId === clientMsgId);
  if (!input) return [];
  return messages.filter(message =>
    message.authorType === "bot" && message.authorId === botId &&
    message.replyTo === input.id && message.status !== "deleted",
  );
}

/** The old Host can have saved the review and its files while the App is
 * still applying the foreground message's sync events. Read the producing
 * conversation up to this exact input before deciding an old result is absent. */
async function readLegacyTurnReplies(connection: TeamworkConnection, conversationId: string, inputId: string,
  clientMsgId: string, botId: string, signal: AbortSignal): Promise<Message[] | undefined> {
  const request = queueRequest([signal], 6_000);
  const route = `/api/conversations/${encodeURIComponent(conversationId)}/messages`;
  const messages: Message[] = [];
  const cursors = new Set<string>();
  let before: string | undefined;
  try {
    do {
      const path = before ? `${route}?${new URLSearchParams({ before })}` : route;
      const page = messagePageSchema.parse(await request.wait(connection.http(path, { signal: request.signal })));
      messages.push(...page.messages.filter(message => message.conversationId === conversationId
        && (message.id === inputId || message.replyTo === inputId)));
      if (messages.some(message => message.id === inputId && message.authorType === "user"
        && message.clientMsgId === clientMsgId && message.status !== "deleted")) {
        return repliesToInput(messages.reverse(), clientMsgId, botId);
      }
      before = page.nextBefore;
      if (!before || cursors.has(before)) return;
      cursors.add(before);
    } while (before);
  } catch {
    signal.throwIfAborted();
  } finally {
    request.dispose();
  }
}

function makeClientId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

export interface TeamworkOrchestratorCallbacks {
  getHosts: () => AdhdHost[];
  onNodeConversationBound: (nodeId: string, conversationId: string, title: string) => void;
  onRunUpdate: (run: TeamworkRun) => void;
  bindWork?: (run: TeamworkRun, targetKey: string, signal: AbortSignal) => Promise<TeamworkWorkBinding | undefined>;
}

/** Cross-host multi-session orchestrator supporting on-demand DAG/review-loop runs,
 * persistent Watch mode, live upstream Bot Q&A, approval card surfacing, and autonomous question resolution. */
export class TeamworkOrchestrator {
  private abortController?: AbortController;
  private watchCleanup?: () => void;
  private activeRun?: TeamworkRun;
  private retrying = false;

  get retryInProgress(): boolean {
    return this.retrying;
  }

  get running(): boolean {
    return this.activeRun?.status === "running" || this.activeRun?.status === "watching";
  }

  get currentRun(): TeamworkRun | undefined {
    return this.activeRun;
  }

  stop(): void {
    this.abortController?.abort();
    this.abortController = undefined;
    this.watchCleanup?.();
    this.watchCleanup = undefined;
    if (this.activeRun && (this.activeRun.status === "running" || this.activeRun.status === "watching")) {
      Object.assign(this.activeRun, settleStoppedTeamworkRun(this.activeRun, Date.now()));
    }
  }

  private findHost(hosts: readonly AdhdHost[], node: TeamworkNode): AdhdHost | undefined {
    return hosts.find(h => h.host.publicKey === node.hostPublicKey)
      ?? hosts.find(h => h.host.id === node.hostId);
  }

  private async ensureNodeConversation(
    node: TeamworkNode,
    workflow: { id: string; name: string },
    callbacks: TeamworkOrchestratorCallbacks,
    signal: AbortSignal,
  ): Promise<{ host: AdhdHost; conversationId: string }> {
    const hosts = callbacks.getHosts();
    const host = this.findHost(hosts, node);
    if (!host?.connection || host.blocked || host.connection.isReadOnly || host.connection.state.status !== "online") {
      throw new Error("node_host_disconnected");
    }
    if (node.conversationId) {
      if (node.kind === "conversation" || !host.directory) {
        return { host, conversationId: node.conversationId };
      }
      const existing = host.directory.conversations.find(c => c.id === node.conversationId)
        ?? await host.connection.cache.conversation(node.conversationId);
      if (existing && !existing.archived) {
        return { host, conversationId: node.conversationId };
      }
    }
    const connection = host.connection;
    const created = await allocateTeamworkConversation(async previous => {
      const { requestId, title } = await teamworkConversationRequest(workflow, node, previous);
      signal.throwIfAborted();
      return connection.createConversation({
        v: 1,
        type: "conversation.create",
        clientActionId: requestId,
        botIds: [node.botId],
        title,
        conversationType: "direct",
      }, { observeArchiveReceipt: true });
    }, node.conversationId);
    // Bind immediately on the active run's node copy so Watch mode, review_loop Round 2+,
    // and live upstream Q&A reuse the exact same dedicated conversation.
    node.conversationId = created.id;
    node.conversationTitle = created.title;
    callbacks.onNodeConversationBound(node.id, created.id, created.title);
    return { host, conversationId: created.id };
  }

  /** Ask the live upstream Bot to answer a downstream node's AskUserQuestion in real time. */
  private async consultUpstreamBotForQuestion(input: {
    upstreamNode: TeamworkNode;
    downstreamNode: TeamworkNode;
    workflow: TeamworkWorkflowConfig;
    run: TeamworkRun;
    goal: string;
    questions: QuestionData["questions"];
    signal: AbortSignal;
    callbacks: TeamworkOrchestratorCallbacks;
  }): Promise<string | undefined> {
    const host = this.findHost(input.callbacks.getHosts(), input.upstreamNode);
    const conn = host?.connection;
    if (input.signal.aborted || !host || !conn || host.blocked || conn.state.status !== "online" || !input.upstreamNode.conversationId) {
      return undefined;
    }
    const checks = await checkTeamworkCrossHostPermissions(
      [input.downstreamNode, input.upstreamNode],
      [{ id: "upstream_question", fromNodeId: input.downstreamNode.id, toNodeId: input.upstreamNode.id }],
      input.callbacks.getHosts(),
    );
    if (input.signal.aborted || checks.some(check => check.status !== "allowed")) return undefined;
    const convId = input.upstreamNode.conversationId;
    const clientMsgId = makeClientId("twupq");

    const formattedQuestions = input.questions
      .map((q, idx) => {
        const opts = q.options.length
          ? `\n可选方案：\n${q.options.map((o, oi) => `  ${oi + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`).join("\n")}`
          : "\n（开放回答，无预设选项）";
        return `${idx + 1}. [${q.header}] ${q.question}${opts}`;
      })
      .join("\n\n");

    const askText = [
      `[TAROBIRD_TEAMWORK_AUTONOMOUS] policy=auto_resolve`,
      `[Team work 上游代答请求 · ${input.workflow.name}]`,
      `下游节点 **${input.downstreamNode.botName} (${input.downstreamNode.hostName})** 在执行总目标「${input.goal.slice(0, 300)}」时提出了澄清问题。`,
      `请你作为上游直接替用户做决策（不要反问用户），明确给出所选方案名称或简明回答：`,
      "",
      formattedQuestions,
    ].join("\n");

    try {
      await this.sendNodeInput(input.upstreamNode, [input.downstreamNode], input.callbacks.getHosts(),
        { clientMsgId, conversationId: convId, text: askText, attachments: [] }, input.signal, false,
        await input.callbacks.bindWork?.(input.run, input.upstreamNode.hostPublicKey, input.signal));
    } catch {
      return undefined;
    }
    if (input.signal.aborted) return undefined;

    const deadline = Date.now() + UPSTREAM_QA_TIMEOUT_MS;
    return await new Promise<string | undefined>(resolve => {
      let done = false;
      const finish = (answer?: string) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        unsubscribe();
        input.signal.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const onAbort = () => finish(undefined);
      input.signal.addEventListener("abort", onAbort, { once: true });

      const check = async () => {
        if (done) return;
        if (Date.now() > deadline) {
          finish(undefined);
          return;
        }
        const messages = await conn.cache.messages(convId).catch(() => [] as Message[]);
        if (done) return;
        const replies = repliesToInput(messages, clientMsgId, input.upstreamNode.botId);
        const active = replies.some(m => m.status === "pending" || m.status === "streaming" || hasActiveRunCard(m.blocks) || hasPendingCardAction(m.blocks));
        const answer = teamworkFinalReply(replies.filter(reply => !isQuestionFormMessage(reply)));
        if (!active && replies.some(teamworkReplyFailed)) finish(undefined);
        else if (!active && answer) finish(answer.text);
      };

      const unsubscribe = conn.subscribe(() => { void check(); });
      const timer = setInterval(() => { void check(); }, 1000);
      void check();
    });
  }

  /** Attachments can be reused directly only inside their original conversation. */
  private async prepareTargetAttachments(
    artifacts: readonly TeamworkArtifactRef[],
    targetHost: AdhdHost,
    targetConversationId: string,
    limit: number,
    signal: AbortSignal,
    callbacks: TeamworkOrchestratorCallbacks,
  ): Promise<string[]> {
    if (artifacts.length === 0) return [];
    const connection = targetHost.connection;
    if (!connection) throw new Error("teamwork_target_offline");
    const files = new Map(artifacts.map(art => [JSON.stringify([art.hostPublicKey, art.id]), art]));
    if (files.size > limit) throw new Error(t("此交接最多可发送 {0} 个附件（当前有 {1} 个）。", limit, files.size));

    const resolved: string[] = [];
    for (const art of files.values()) {
      signal.throwIfAborted();
      if (art.hostPublicKey === targetHost.host.publicKey && art.conversationId === targetConversationId) {
        resolved.push(art.id);
        continue;
      }
      const label = art.name.slice(0, 200);
      const sourceHost = callbacks.getHosts().find(h => h.host.publicKey === art.hostPublicKey);
      if (!sourceHost?.connection || sourceHost.blocked || sourceHost.connection.state.status !== "online") {
        throw new Error(t("来源主机离线，无法复制附件：{0}", label));
      }
      const downloaded = await sourceHost.connection.file(art.id, { signal }).catch(cause => {
        signal.throwIfAborted();
        throw new Error(t("附件下载失败") + ": " + label, { cause });
      });
      try {
        const blob = downloaded.blob;
        // Same-conversation references above need no upload. New uploads use
        // the shared file API, which cannot create a zero-byte attachment.
        if (blob.size === 0) throw new Error(t("上传接口不支持复制空文件：{0}", label));
        const mime = blob.type || art.mime || "application/octet-stream";
        const name = art.mime.startsWith("image/") ? imageExportFilename(art.name, mime) : art.name;
        const file = new File([blob], name, { type: mime });
        const uploadedId = await uploadFile(connection, targetConversationId, file, () => {}, { signal }).catch(cause => {
          signal.throwIfAborted();
          throw new Error(t("附件上传失败：{0}", label), { cause });
        });
        resolved.push(uploadedId);
      } finally {
        try {
          await downloaded.dispose();
        } catch {
          console.warn("teamwork_attachment_cleanup_failed");
        }
      }
    }
    return resolved;
  }

  private async sendNodeInput(target: TeamworkNode, sources: readonly TeamworkNode[], hosts: AdhdHost[],
    intent: Pick<TeamworkHandoffIntent, "conversationId" | "clientMsgId" | "text" | "attachments">, signal: AbortSignal,
    workflowTurn = false, work?: TeamworkWorkBinding): Promise<boolean> {
    const targetHost = this.findHost(hosts, target);
    const conn = targetHost?.connection;
    if (!conn || targetHost.blocked || conn.state.status !== "online") throw new Error("teamwork_target_offline");
    const remote = sources.filter((n, i) => n.hostPublicKey !== target.hostPublicKey
      && sources.findIndex(other => other.hostPublicKey === n.hostPublicKey && other.botId === n.botId) === i);
    const waitForBackground = workflowTurn && conn.state.hostCapabilities?.includes(TEAMWORK_BACKGROUND_CAPABILITY) === true;
    const teamworkWork = conn.state.hostCapabilities?.includes(TEAMWORK_STOP_CAPABILITY) ? work : undefined;
    signal.throwIfAborted();
    if (!remote.length) {
      if (waitForBackground || teamworkWork) {
        await conn.http("/api/teamworks/dispatch", { method: "POST", signal,
          body: JSON.stringify({ ...intent, targetBot: target.botId, teamworkWork }) });
      } else {
        await conn.send({ v: 1, type: "message.send", ...intent, mentions: [target.botId] });
      }
      return waitForBackground;
    }
    const handoff: TeamworkHandoffIntent = { ...intent, targetKey: target.hostPublicKey, targetBot: target.botId,
      ...(waitForBackground ? { waitForBackground: true } : {}),
      ...(teamworkWork ? { teamworkWork } : {}),
      sources: remote.map(n => ({ hostPublicKey: n.hostPublicKey, botId: n.botId })) };
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(networkCanonical(handoff)));
    const digest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
    const proofs = await Promise.all(remote.map(async node => {
      const source = this.findHost(hosts, node);
      if (!source?.connection || source.blocked || source.connection.state.status !== "online") throw new Error("teamwork_source_offline");
      return source.connection.http<SignedBotPassport>("/api/teamworks/attest", { method: "POST", signal,
        body: JSON.stringify({ sourceBot: node.botId, targetKey: target.hostPublicKey, targetBot: target.botId,
          conversationId: intent.conversationId, clientMsgId: intent.clientMsgId, digest }) });
    }));
    signal.throwIfAborted();
    await conn.http("/api/teamworks/handoff", { method: "POST", signal, body: JSON.stringify({ intent: handoff, proofs }) });
    return waitForBackground;
  }

  /** Execute one node turn on its owning Host, handling AskUserQuestion auto/upstream resolution, attachment handoff & approval card surfacing. */
  private async executeNodeTurn(input: {
    workflow: TeamworkWorkflowConfig;
    run: TeamworkRun;
    node: TeamworkNode;
    prompt: () => string;
    upstreamArtifacts?: TeamworkArtifactRef[];
    upstreamInputs?: ReadonlyArray<{ fromNode: TeamworkNode; edge: TeamworkEdge }>;
    upstreamNode?: TeamworkNode;
    upstreamContextText?: string;
    signal: AbortSignal;
    callbacks: TeamworkOrchestratorCallbacks;
  }): Promise<{ output: string; messageId?: string; artifacts: TeamworkArtifactRef[] }> {
    input.signal.throwIfAborted();
    if (input.upstreamInputs?.length) {
      const checks = await checkTeamworkCrossHostPermissions(
        [input.node, ...input.upstreamInputs.map(item => item.fromNode)],
        input.upstreamInputs.map(item => item.edge),
        input.callbacks.getHosts(),
      );
      input.signal.throwIfAborted();
      if (checks.some(check => check.status !== "allowed")) throw new Error("teamwork_cross_host_grant_required");
    }
    const { host, conversationId } = await this.ensureNodeConversation(
      input.node,
      { id: input.run.workflowId, name: input.workflow.name },
      input.callbacks,
      input.signal,
    );
    const conn = host.connection!;
    const clientMsgId = makeClientId("twmsg");
    const needsSignedHandoff = input.upstreamInputs?.some(item => item.fromNode.hostPublicKey !== input.node.hostPublicKey);
    const attachments = await this.prepareTargetAttachments(
      input.upstreamArtifacts ?? [],
      host,
      conversationId,
      needsSignedHandoff ? TEAMWORK_HANDOFF_ATTACHMENT_LIMIT : MESSAGE_ATTACHMENT_LIMIT,
      input.signal,
      input.callbacks,
    );

    input.signal.throwIfAborted();
    input.run.nodeStates[input.node.id] = { ...input.run.nodeStates[input.node.id]!, lastInputClientMsgId: clientMsgId, lastInputMessageId: undefined };
    input.callbacks.onRunUpdate({ ...input.run, nodeStates: { ...input.run.nodeStates } });
    const hostWaitsForBackground = await this.sendNodeInput(input.node, (input.upstreamInputs ?? []).map(item => item.fromNode), input.callbacks.getHosts(),
      { clientMsgId, conversationId, text: input.prompt(), attachments }, input.signal, true,
      await input.callbacks.bindWork?.(input.run, input.node.hostPublicKey, input.signal));
    input.signal.throwIfAborted();

    const answeredQuestionMessageIds = new Set<string>();
    const inactivity = new TeamworkReplyInactivity();
    let lastApprovalMessageId: string | undefined;
    let resolvingQuestion = false;
    const manualQuestions = new Set<string>();

    return await new Promise<{ output: string; messageId?: string; artifacts: TeamworkArtifactRef[] }>((resolve, reject) => {
      let settled = false;
      let reconnectDeadline: number | undefined;
      let cacheReadStartedAt: number | undefined;
      let checkingLegacyResult = false;
      let checkingExecution = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        unsubscribe();
        input.signal.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(new Error("teamwork_stopped")));
      input.signal.addEventListener("abort", onAbort, { once: true });

      const checkInputStatus = async () => {
        checkingExecution = true;
        const request = queueRequest([input.signal], 6_000);
        try {
          const params = new URLSearchParams({ conversationId, botId: input.node.botId, clientMsgId });
          const result = await request.wait(conn.http<{ state?: unknown }>(`/api/teamworks/input-status?${params}`, { signal: request.signal }));
          if (settled || !canInspectReply(this.findHost(input.callbacks.getHosts(), input.node))) return false;
          return inactivity.keepWaiting(result?.state);
        } catch (error) {
          // A brief transport failure leaves ownership unresolved. A missing route on an old Host does not.
          return !input.signal.aborted && transientUploadError(error) && inactivity.keepWaiting("unknown");
        } finally {
          request.dispose();
          checkingExecution = false;
        }
      };

      const inspect = async (executionChecked = false) => {
        if (settled || checkingLegacyResult || checkingExecution) return;
        const latestHost = this.findHost(input.callbacks.getHosts(), input.node);
        if (!canInspectReply(latestHost)) return;
        const checkingDeadline = !inactivity.remainingMs;
        if (cacheReadStartedAt !== undefined) {
          if (checkingDeadline && Date.now() - cacheReadStartedAt >= CACHE_READ_TIMEOUT_MS) {
            if (await checkInputStatus() || settled || !canInspectReply(this.findHost(input.callbacks.getHosts(), input.node))) return;
            if (cacheReadStartedAt !== undefined) finish(() => reject(new Error("node_reply_timeout")));
            else await inspect(true);
          }
          return;
        }

        cacheReadStartedAt = Date.now();
        const messages = await conn.cache.messages(conversationId).catch(() => [] as Message[]);
        cacheReadStartedAt = undefined;
        if (settled || checkingExecution || !canInspectReply(this.findHost(input.callbacks.getHosts(), input.node))) return;
        const newBotMessages = repliesToInput(messages, clientMsgId, input.node.botId);
        for (const reply of newBotMessages) {
          inactivity.observe(reply.id, reply.version, () => teamworkReplyContent(reply.blocks));
        }
        // A pending snapshot started before expiry can miss a reply saved while it was read.
        let expired = checkingDeadline && !inactivity.remainingMs;
        const pendingQ = findPendingQuestionCard(newBotMessages);
        const pausedQuestionApproval: TeamworkPendingApproval | undefined =
          pendingQ && (input.workflow.questionPolicy === "pause_branch" || manualQuestions.has(pendingQ.messageId))
            ? {
                messageId: pendingQ.messageId,
                title: pendingQ.data.questions[0]?.header || "待回答提问",
                detail: pendingQ.data.questions[0]?.question?.slice(0, 320),
              }
            : undefined;

        // 1. Surface non-question approval cards (or paused AskUserQuestion in pause_branch mode) on the canvas.
        const pendingApproval = findPendingApprovalCard(newBotMessages) ?? pausedQuestionApproval;
        if (expired && (pendingApproval || pendingQ || resolvingQuestion)) {
          if (executionChecked) {
            finish(() => reject(new Error("node_reply_timeout")));
            return;
          }
          // A live input can remain blocked while its owner answers. A stale
          // card alone cannot outlive the deadline.
          if (!await checkInputStatus()) {
            await inspect(true);
            return;
          }
          expired = false;
        }
        if (pendingApproval && lastApprovalMessageId !== pendingApproval.messageId) {
          lastApprovalMessageId = pendingApproval.messageId;
          input.run.nodeStates[input.node.id] = {
            ...input.run.nodeStates[input.node.id]!,
            status: "blocked",
            pendingApproval,
          };
          input.callbacks.onRunUpdate({ ...input.run, nodeStates: { ...input.run.nodeStates } });
        } else if (!pendingApproval && lastApprovalMessageId) {
          lastApprovalMessageId = undefined;
          input.run.nodeStates[input.node.id] = {
            ...input.run.nodeStates[input.node.id]!,
            status: "running",
            pendingApproval: undefined,
          };
          input.callbacks.onRunUpdate({ ...input.run, nodeStates: { ...input.run.nodeStates } });
        }

        // 2. AskUserQuestion interception (auto_resolve OR real live upstream Bot consultation!).
        if (input.workflow.questionPolicy !== "pause_branch" && pendingQ && !resolvingQuestion && !manualQuestions.has(pendingQ.messageId) && !answeredQuestionMessageIds.has(pendingQ.messageId)) {
          resolvingQuestion = true;
          try {
            let liveUpstreamAnswer: string | undefined;
            if (input.workflow.questionPolicy === "upstream_resolve" && input.upstreamNode) {
              liveUpstreamAnswer = await this.consultUpstreamBotForQuestion({
                upstreamNode: input.upstreamNode,
                downstreamNode: input.node,
                workflow: input.workflow,
                run: input.run,
                goal: input.run.goal,
                questions: pendingQ.data.questions,
                signal: input.signal,
                callbacks: input.callbacks,
              });
            }

            if (settled || input.signal.aborted) return;
            const resolved = resolveAutonomousAskUserQuestion(
              { questions: pendingQ.data.questions },
              {
                runId: input.run.id,
                nodeId: input.node.id,
                nodeLabel: `${input.node.botName} (${input.node.hostName})`,
                conversationId,
                goal: input.run.goal,
                upstreamAnswerText:
                  liveUpstreamAnswer ??
                  (input.workflow.questionPolicy === "upstream_resolve" ? input.upstreamContextText : undefined),
              },
            );
            if (resolved.records.length === 0) {
              manualQuestions.add(pendingQ.messageId);
              return;
            }
            await conn.send({
              v: 1,
              type: "interaction.submit",
              conversationId,
              messageId: pendingQ.messageId,
              actionId: pendingQ.actionId,
              values: resolved.formValues,
              clientActionId: `twans_${pendingQ.messageId}`.slice(0, 128),
            });
            if (settled || input.signal.aborted) return;
            answeredQuestionMessageIds.add(pendingQ.messageId);
            input.run.resolvedQuestions = [...input.run.resolvedQuestions, ...resolved.records];
            input.callbacks.onRunUpdate({ ...input.run, resolvedQuestions: [...input.run.resolvedQuestions] });
          } catch {
            // Let the owner answer if the receiving connection does not confirm submission.
            manualQuestions.add(pendingQ.messageId);
          } finally {
            resolvingQuestion = false;
          }
          return;
        }

        if (resolvingQuestion) return;

        // 3. Wait until at least one real bot reply completes and none remain active, pending approval, or unanswered.
        const anyActive = newBotMessages.some(
          m => m.status === "pending" || m.status === "streaming" || hasActiveRunCard(m.blocks),
        );
        const completed = newBotMessages.filter(reply => reply.status === "complete" &&
          !answeredQuestionMessageIds.has(reply.id) && !isQuestionFormMessage(reply));
        const errored = newBotMessages.find(teamworkReplyFailed);
        let final = teamworkFinalReply(completed);
        if (!hostWaitsForBackground && !final?.reply.blocks.some(block => block.type === "card" && runFinalAnswer(block))) {
          final = legacyForegroundReply(completed) ?? final;
        }
        let artifacts = extractMessageArtifacts(completed, input.node.hostPublicKey);

        if (!anyActive && errored) {
          finish(() => reject(new Error(errored.status === "error" ? messageVisibleText(errored) || "bot_turn_failed" : "bot_turn_failed")));
        } else if (!anyActive && !pendingApproval && !pendingQ &&
          (final || artifacts.length || !hostWaitsForBackground && completed.some(isBoundTerminalBackgroundReport))) {
          if (!hostWaitsForBackground) {
            checkingLegacyResult = true;
            try {
              const count = await legacyBackgroundTaskCount(conn, completed, input.signal);
              if (count !== 0 || !final && !artifacts.length) {
                const inputId = newBotMessages[0]?.replyTo;
                const fresh = count === 1 && inputId
                  ? await readLegacyTurnReplies(conn, conversationId, inputId, clientMsgId, input.node.botId, input.signal)
                  : undefined;
                const latest = fresh ?? [];
                const stillActive = latest.some(reply => reply.status === "pending" || reply.status === "streaming" || hasActiveRunCard(reply.blocks))
                  || findPendingQuestionCard(latest) || findPendingApprovalCard(latest);
                if (stillActive && !expired) return;
                const freshCompleted = latest.filter(reply => reply.status === "complete" &&
                  !answeredQuestionMessageIds.has(reply.id) && !isQuestionFormMessage(reply));
                // Catch any additional foreground reply absent from the cached snapshot.
                const result = freshCompleted.length && !stillActive && !latest.some(teamworkReplyFailed)
                  && await legacyBackgroundTaskCount(conn, freshCompleted, input.signal) === 1
                  ? await legacyReviewedReply(conn, freshCompleted, input.signal)
                  : undefined;
                if (result === "pending" && !expired) return;
                if (!result || result === "pending") {
                  finish(() => reject(new Error(t("未确认后台任务的最终结果。尚未交付给下游，请在节点对话中查看结果。"))));
                  return;
                }
                final = result;
                artifacts = extractMessageArtifacts(freshCompleted, input.node.hostPublicKey);
              }
            } catch (error) {
              finish(() => reject(error));
              return;
            } finally {
              checkingLegacyResult = false;
            }
          }
          const last = final?.reply ?? completed.at(-1);
          finish(() => resolve({ output: final?.text ?? "", messageId: last?.id, artifacts }));
        } else if (expired) {
          if (executionChecked) finish(() => reject(new Error("node_reply_timeout")));
          else if (!await checkInputStatus()) await inspect(true);
        }
      };

      const canInspectReply = (latestHost: AdhdHost | undefined) => {
        const now = Date.now();
        if (!latestHost || latestHost.connection !== conn || latestHost.blocked || conn.isReadOnly || conn.isClosed ||
          (reconnectDeadline !== undefined && now >= reconnectDeadline)) {
          finish(() => reject(new Error("node_host_disconnected")));
          return false;
        }
        if (conn.state.status !== "online") {
          // The Host owns the accepted turn. Keep watching its original input
          // across a brief transport outage and let the connection resync it.
          reconnectDeadline ??= now + NODE_RECONNECT_GRACE_MS;
          return false;
        }
        reconnectDeadline = undefined;
        return true;
      };

      const inspectWhenConnected = () => {
        if (settled) return;
        if (conn.state.status === "online") void inspect();
        else canInspectReply(this.findHost(input.callbacks.getHosts(), input.node));
      };
      const unsubscribe = conn.subscribe(inspectWhenConnected);
      const timer = setInterval(inspectWhenConnected, POLL_INTERVAL_MS);
      inspectWhenConnected();
    });
  }

  /** Run a full on-demand workflow (DAG + broadcast + merge + early-exit review_loop) OR persistent Watch mode. */
  async start(input: {
    workflowId: string;
    workflow: TeamworkWorkflowConfig;
    goal: string;
    admit?: (run: TeamworkRun) => Promise<void>;
    callbacks: TeamworkOrchestratorCallbacks;
  }): Promise<TeamworkRun> {
    const workflow = teamworkWorkflowConfigSchema.parse(input.workflow);
    workflow.nodes = teamworkDisplayNodes(workflow.nodes, input.callbacks.getHosts());
    this.stop();
    const controller = new AbortController();
    this.abortController = controller;
    const { workflowId, goal, callbacks } = input;

    const nodeStates: TeamworkRun["nodeStates"] = {};
    for (const node of workflow.nodes) {
      const host = this.findHost(callbacks.getHosts(), node);
      const online = !!host?.connection && !host.blocked && host.connection.state.status === "online";
      nodeStates[node.id] = {
        status: online ? "idle" : "disconnected",
        roundsCompleted: 0,
      };
    }

    const edgeStates: TeamworkRun["edgeStates"] = {};
    for (const edge of workflow.edges) {
      const fromOnline = nodeStates[edge.fromNodeId]?.status !== "disconnected";
      const toOnline = nodeStates[edge.toNodeId]?.status !== "disconnected";
      edgeStates[edge.id] = {
        status: fromOnline && toOnline ? "idle" : "disconnected",
        transfers: 0,
      };
    }

    const run: TeamworkRun = {
      id: makeClientId("twr"),
      workflowId,
      goal,
      triggerMode: workflow.triggerMode,
      questionPolicy: workflow.questionPolicy,
      status: workflow.triggerMode === "watch" ? "watching" : "running",
      startedAt: Date.now(),
      nodeStates,
      edgeStates,
      resolvedQuestions: [],
    };
    if (input.admit) {
      await input.admit(run);
      if (controller.signal.aborted) return settleStoppedTeamworkRun(run, Date.now());
    }
    this.activeRun = run;
    const emit = () => callbacks.onRunUpdate({
      ...run,
      nodeStates: { ...run.nodeStates },
      edgeStates: { ...run.edgeStates },
      resolvedQuestions: [...run.resolvedQuestions],
    });
    emit();

    if (workflow.triggerMode === "watch") {
      return this.startWatchLoop({ workflow, run, signal: controller.signal, callbacks, emit });
    }

    const { entries, forwardIncoming, feedbackIds, oneWayReviewIds } = teamworkDependencies(workflow.nodes, workflow.edges);
    const nodeById = new Map(workflow.nodes.map(n => [n.id, n]));
    const incomingEdges = new Map<string, TeamworkEdge[]>();
    const outgoingEdges = new Map<string, TeamworkEdge[]>();
    for (const node of workflow.nodes) {
      incomingEdges.set(node.id, []);
      outgoingEdges.set(node.id, []);
    }
    for (const edge of workflow.edges) {
      incomingEdges.get(edge.toNodeId)?.push(edge);
      outgoingEdges.get(edge.fromNodeId)?.push(edge);
    }

    const edgeDeliveries = new Map<string, { output: string; round: number; at: number; artifacts: TeamworkArtifactRef[] }>();
    const edgeRounds = new Map<string, number>();
    const pendingMergeEdges = new Map<string, Set<string>>();
    const activeNodes = new Set<string>();
    const executedCounts = new Map<string, number>();
    const MAX_NODE_EXECUTIONS = 12;

    const runNode = async (nodeId: string, triggerEdgeIds: string[]): Promise<void> => {
      if (controller.signal.aborted) return;
      const node = nodeById.get(nodeId);
      if (!node || activeNodes.has(nodeId)) return;
      if ((executedCounts.get(nodeId) ?? 0) >= MAX_NODE_EXECUTIONS) return;
      activeNodes.add(nodeId);
      // A revision can continue through more than one forward connection.
      const revising = triggerEdgeIds.some(id => feedbackIds.has(id) || (edgeDeliveries.get(id)?.round ?? 0) > 1);

      const startedAt = Date.now();
      run.nodeStates[nodeId] = {
        ...run.nodeStates[nodeId]!,
        status: "running",
        startedAt,
        error: undefined,
        pendingApproval: undefined,
      };
      for (const edgeId of triggerEdgeIds) {
        run.edgeStates[edgeId] = { ...run.edgeStates[edgeId]!, status: "running" };
      }
      emit();

      const upstreamDeliveries = (incomingEdges.get(nodeId) ?? [])
        .filter(edge => edgeDeliveries.has(edge.id))
        .map(edge => ({
          fromNode: nodeById.get(edge.fromNodeId)!,
          edge,
          delivery: edgeDeliveries.get(edge.id)!,
        }))
        .filter(item => !!item.fromNode);

      const upstreamInputs = upstreamDeliveries.map(u => ({
        fromNode: u.fromNode,
        edge: u.edge,
        output: u.delivery.output,
        round: u.delivery.round,
        feedback: feedbackIds.has(u.edge.id),
      }));
      const upstreamArtifacts = upstreamDeliveries.flatMap(u => u.delivery.artifacts);

      const primaryUpstreamNode = upstreamInputs[upstreamInputs.length - 1]?.fromNode;
      const prompt = () => composeTeamworkNodePrompt({
        workflowName: workflow.name,
        nodes: workflow.nodes,
        edges: workflow.edges,
        runId: run.id,
        goal,
        node,
        questionPolicy: workflow.questionPolicy,
        upstreamInputs,
      });
      const upstreamContextText = upstreamInputs.map(u => u.output).join("\n\n").slice(0, 3000);

      try {
        const result = await this.executeNodeTurn({
          workflow,
          run,
          node,
          prompt,
          upstreamInputs,
          upstreamArtifacts,
          upstreamNode: primaryUpstreamNode,
          upstreamContextText,
          signal: controller.signal,
          callbacks,
        });
        controller.signal.throwIfAborted();
        const finishedAt = Date.now();
        const nextRound = (executedCounts.get(nodeId) ?? 0) + 1;
        executedCounts.set(nodeId, nextRound);

        run.nodeStates[nodeId] = {
          status: "completed",
          startedAt,
          finishedAt,
          lastMessageId: result.messageId,
          outputExcerpt: result.output.slice(0, 320),
          fullOutput: result.output.slice(0, 40_000),
          roundsCompleted: nextRound,
        };
        for (const edgeId of triggerEdgeIds) {
          const prev = run.edgeStates[edgeId]!;
          run.edgeStates[edgeId] = {
            ...prev,
            status: "completed",
            transfers: prev.transfers + 1,
            lastTransferredAt: finishedAt,
            durationMs: Math.max(0, finishedAt - startedAt),
            preview: result.output.slice(0, 140),
          };
        }
        const approved = isReviewLoopApproved(result.output);
        recordTeamworkOneWayReview(run, triggerEdgeIds, oneWayReviewIds, approved);
        emit();
        controller.signal.throwIfAborted();

        // Check if this review node explicitly approved so review_loop edges can finish early!
        const out = outgoingEdges.get(nodeId) ?? [];
        const downstreamTargets = new Map<string, string[]>();
        for (const edge of out) {
          const used = edgeRounds.get(edge.id) ?? 0;
          const feedback = feedbackIds.has(edge.id);
          if (feedback) {
            if (!recordTeamworkFeedback(run, edge, used, approved, finishedAt)) continue;
          } else if (used > 0 && !revising) {
            continue;
          }
          const nextUse = used + 1;
          edgeRounds.set(edge.id, nextUse);
          edgeDeliveries.set(edge.id, { output: result.output, round: nextUse, at: finishedAt, artifacts: result.artifacts });
          run.edgeStates[edge.id] = {
            ...run.edgeStates[edge.id]!,
            status: "running",
            error: feedback ? run.edgeStates[edge.id]?.error : undefined,
            preview: result.output.slice(0, 140),
          };

          const targetPending = pendingMergeEdges.get(edge.toNodeId) ?? new Set<string>();
          targetPending.add(edge.id);
          pendingMergeEdges.set(edge.toNodeId, targetPending);

          const ready = teamworkDependenciesReady(edge, forwardIncoming.get(edge.toNodeId) ?? [], input => edgeDeliveries.has(input.id));

          if (ready) {
            const drained = [...targetPending];
            targetPending.clear();
            const list = downstreamTargets.get(edge.toNodeId) ?? [];
            for (const id of drained) {
              if (!list.includes(id)) list.push(id);
            }
            downstreamTargets.set(edge.toNodeId, list);
          }
        }
        emit();

        activeNodes.delete(nodeId);
        if (downstreamTargets.size > 0 && !controller.signal.aborted) {
          await Promise.all(
            [...downstreamTargets.entries()].map(([targetId, edgeIds]) => runNode(targetId, edgeIds)),
          );
        }
      } catch (cause) {
        activeNodes.delete(nodeId);
        const code = cause instanceof Error ? cause.message : "teamwork_node_failed";
        const isDisconnected = code === "node_host_disconnected";
        const isStopped = code === "teamwork_stopped" || controller.signal.aborted;
        if (!isStopped) {
          run.nodeStates[nodeId] = {
            ...run.nodeStates[nodeId]!,
            status: isDisconnected ? "disconnected" : "failed",
            finishedAt: Date.now(),
            error: code,
            pendingApproval: undefined,
          };
          for (const edgeId of triggerEdgeIds) {
            run.edgeStates[edgeId] = {
              ...run.edgeStates[edgeId]!,
              status: isDisconnected ? "disconnected" : "failed",
              error: code,
            };
          }
          emit();
        }
      }
    };

    await Promise.all(entries.map(node => runNode(node.id, [])));

    if (controller.signal.aborted) {
      Object.assign(run, settleStoppedTeamworkRun(run, run.finishedAt ?? Date.now()));
    } else {
      finishTeamworkManualRun(run, Date.now());
      emit();
    }
    return run;
  }

  private async startWatchLoop(input: {
    workflow: TeamworkWorkflowConfig;
    run: TeamworkRun;
    signal: AbortSignal;
    callbacks: TeamworkOrchestratorCallbacks;
    emit: () => void;
  }): Promise<TeamworkRun> {
    const { workflow, run, signal, callbacks, emit } = input;
    type Output = { output: string; messageId?: string; artifacts: TeamworkArtifactRef[] };
    type Handoff = { fromNode: TeamworkNode; edge: TeamworkEdge; output: Output; round: number; rounds: Map<string, number> };
    const { entries, feedbackIds, oneWayReviewIds } = teamworkDependencies(workflow.nodes, workflow.edges);
    const seenTurns = new Map<string, Set<string>>();
    const nodeById = new Map(workflow.nodes.map(n => [n.id, n]));
    const outgoingEdges = new Map<string, TeamworkEdge[]>();
    const pending = new Map<string, Handoff[]>();
    const inFlight = new Set<string>();
    for (const node of workflow.nodes) {
      outgoingEdges.set(node.id, []);
      pending.set(node.id, []);
    }
    for (const edge of workflow.edges) outgoingEdges.get(edge.fromNodeId)?.push(edge);

    const seed = (node: TeamworkNode, messages: readonly Message[]) => {
      const seen = new Set<string>();
      for (const message of messages) {
        if (message.authorType === "bot" && message.authorId === node.botId && message.replyTo) {
          seen.add(message.replyTo);
        }
      }
      seenTurns.set(node.id, seen);
    };

    for (const node of workflow.nodes) {
      if (signal.aborted) break;
      try {
        const { host, conversationId } = await this.ensureNodeConversation(node, { id: run.workflowId, name: workflow.name }, callbacks, signal);
        seed(node, await host.connection!.cache.messages(conversationId));
      } catch {
        if (signal.aborted) break;
        run.nodeStates[node.id] = { ...run.nodeStates[node.id]!, status: "disconnected" };
      }
    }
    if (signal.aborted) return settleStoppedTeamworkRun(run, run.finishedAt ?? Date.now());
    emit();

    const publishOutput = (node: TeamworkNode, output: Output, rounds: Map<string, number>) => {
      run.nodeStates[node.id] = {
        ...run.nodeStates[node.id]!,
        status: "completed",
        finishedAt: Date.now(),
        lastMessageId: output.messageId,
        outputExcerpt: output.output.slice(0, 320),
        fullOutput: output.output.slice(0, 40_000),
        roundsCompleted: (run.nodeStates[node.id]?.roundsCompleted ?? 0) + 1,
      };
      const approved = isReviewLoopApproved(output.output);
      for (const edge of outgoingEdges.get(node.id) ?? []) {
        const used = rounds.get(edge.id) ?? 0;
        if (feedbackIds.has(edge.id) && !recordTeamworkFeedback(run, edge, used, approved, Date.now())) continue;
        const round = used + 1;
        rounds.set(edge.id, round);
        pending.get(edge.toNodeId)?.push({ fromNode: node, edge, output, round, rounds });
      }
      emit();
    };

    const execute = async (target: TeamworkNode, handoff?: Handoff) => {
      if (signal.aborted) return;
      const startedAt = Date.now();
      const upstreamInputs = handoff
        ? [{
          fromNode: handoff.fromNode, edge: handoff.edge, output: handoff.output.output,
          round: handoff.round, feedback: feedbackIds.has(handoff.edge.id),
        }]
        : [];
      const edge = handoff?.edge;
      inFlight.add(target.id);
      run.nodeStates[target.id] = { ...run.nodeStates[target.id]!, status: "running", startedAt, error: undefined, pendingApproval: undefined };
      if (handoff) run.edgeStates[handoff.edge.id] = { ...run.edgeStates[handoff.edge.id]!, status: "running", preview: handoff.output.output.slice(0, 140), error: undefined };
      emit();
      try {
        const prompt = () => composeTeamworkNodePrompt({
          workflowName: workflow.name,
          nodes: workflow.nodes,
          edges: workflow.edges,
          runId: run.id,
          goal: run.goal,
          node: target,
          questionPolicy: workflow.questionPolicy,
          upstreamInputs,
        });
        const result = await this.executeNodeTurn({
          workflow, run, node: target, prompt, upstreamInputs, signal, callbacks,
          upstreamArtifacts: handoff?.output.artifacts,
          upstreamNode: handoff?.fromNode,
          upstreamContextText: handoff?.output.output,
        });
        if (signal.aborted) return;
        if (edge) {
          run.edgeStates[edge.id] = {
            ...run.edgeStates[edge.id]!,
            status: "completed",
            transfers: (run.edgeStates[edge.id]?.transfers ?? 0) + 1,
            lastTransferredAt: Date.now(),
            durationMs: Date.now() - startedAt,
            preview: result.output.slice(0, 140),
          };
        }
        if (edge) recordTeamworkOneWayReview(run, [edge.id], oneWayReviewIds, isReviewLoopApproved(result.output));
        publishOutput(target, result, handoff?.rounds ?? new Map());
      } catch (err) {
        if (signal.aborted) return;
        const error = err instanceof Error ? err.message : "watch_handoff_failed";
        if (edge) run.edgeStates[edge.id] = { ...run.edgeStates[edge.id]!, status: "failed", error };
        run.nodeStates[target.id] = { ...run.nodeStates[target.id]!, status: "failed", finishedAt: Date.now(), error };
        emit();
      } finally {
        inFlight.delete(target.id);
      }
    };

    if (run.goal.trim()) {
      for (const entry of entries) void execute(entry);
    }

    let polling = false;
    const poll = async () => {
      if (signal.aborted || polling) return;
      polling = true;
      try {
        const hosts = callbacks.getHosts();
        for (const node of workflow.nodes) {
          if (signal.aborted) return;
          if (inFlight.has(node.id)) continue;
          const host = this.findHost(hosts, node);
          if (!host?.connection || host.blocked || host.connection.state.status !== "online") {
            if (run.nodeStates[node.id]?.status !== "disconnected") {
              run.nodeStates[node.id] = { ...run.nodeStates[node.id]!, status: "disconnected" };
              for (const edge of outgoingEdges.get(node.id) ?? []) {
                run.edgeStates[edge.id] = { ...run.edgeStates[edge.id]!, status: "disconnected" };
              }
              emit();
            }
            continue;
          }
          if (!node.conversationId) {
            try {
              await this.ensureNodeConversation(node, { id: run.workflowId, name: workflow.name }, callbacks, signal);
            } catch {
              continue;
            }
          }
          if (!node.conversationId) continue;

          const messages = await host.connection.cache.messages(node.conversationId).catch(() => undefined);
          if (signal.aborted) return;
          if (!messages) continue;
          const seen = seenTurns.get(node.id);
          if (!seen) {
            seed(node, messages);
            continue;
          }

          const inputs = new Map(messages.filter(m => m.status !== "deleted").map(m => [m.id, m]));
          const repliesByTurn = new Map<string, Message[]>();
          for (const message of messages) {
            if (message.authorType !== "bot" || message.authorId !== node.botId || message.status === "deleted" || !message.replyTo || seen.has(message.replyTo)) continue;
            const parent = inputs.get(message.replyTo);
            // Our handoff outputs have a direct completion path. Consultations should
            // never start a workflow branch, even when their answer arrives late.
            if (!parent || parent.clientMsgId?.startsWith("twupq_") || parent.clientMsgId?.startsWith("twmsg_")) continue;
            const replies = repliesByTurn.get(parent.id) ?? [];
            replies.push(message);
            repliesByTurn.set(parent.id, replies);
          }
          for (const [turnId, replies] of repliesByTurn) {
            if (replies.some(reply => reply.status === "pending" || reply.status === "streaming" || hasActiveRunCard(reply.blocks) || hasPendingCardAction(reply.blocks))) continue;
            if (replies.some(teamworkReplyFailed)) {
              seen.add(turnId);
              continue;
            }
            const final = teamworkFinalReply(replies.filter(reply => !isQuestionFormMessage(reply)));
            if (!final) continue;
            seen.add(turnId);
            publishOutput(node, {
              output: final.text,
              messageId: final.reply.id,
              artifacts: extractMessageArtifacts(replies, node.hostPublicKey),
            }, new Map());
          }
        }
        for (const [nodeId, queue] of pending) {
          if (inFlight.has(nodeId)) continue;
          const node = nodeById.get(nodeId)!;
          const host = this.findHost(hosts, node);
          if (!host?.connection || host.blocked || host.connection.state.status !== "online") continue;
          const handoff = queue.shift();
          if (handoff) void execute(node, handoff);
        }
      } finally {
        polling = false;
      }
    };

    if (signal.aborted) return settleStoppedTeamworkRun(run, run.finishedAt ?? Date.now());
    const interval = setInterval(() => { void poll(); }, 2500);
    this.watchCleanup = () => clearInterval(interval);
    return run;
  }

  async retryNode(input: {
    workflow: TeamworkWorkflowConfig;
    run: TeamworkRun;
    nodeId: string;
    admit?: (prior: TeamworkRun, nodeId: string) => Promise<TeamworkRun | undefined>;
    callbacks: TeamworkOrchestratorCallbacks;
  }): Promise<void> {
    if (!input.workflow.nodes.some(n => n.id === input.nodeId) || this.running || this.retrying) return;
    const workflow = teamworkWorkflowConfigSchema.parse(input.workflow);
    workflow.nodes = teamworkDisplayNodes(workflow.nodes, input.callbacks.getHosts());
    this.retrying = true;
    const retryController = new AbortController();
    const parentAbort = () => retryController.abort();
    const existingController = this.abortController;
    if (existingController) {
      if (existingController.signal.aborted) retryController.abort();
      else existingController.signal.addEventListener("abort", parentAbort, { once: true });
    } else {
      this.abortController = retryController;
    }
    const { forwardIncoming, feedbackIds, oneWayReviewIds } = teamworkDependencies(workflow.nodes, workflow.edges);
    const nodeById = new Map(workflow.nodes.map(n => [n.id, n]));
    const incomingMap = new Map<string, TeamworkEdge[]>();
    const outgoingMap = new Map<string, TeamworkEdge[]>();
    for (const n of workflow.nodes) {
      incomingMap.set(n.id, []);
      outgoingMap.set(n.id, []);
    }
    for (const e of workflow.edges) {
      incomingMap.get(e.toNodeId)?.push(e);
      outgoingMap.get(e.fromNodeId)?.push(e);
    }

    const emit = () =>
      input.callbacks.onRunUpdate({
        ...input.run,
        nodeStates: { ...input.run.nodeStates },
        edgeStates: { ...input.run.edgeStates },
        resolvedQuestions: [...input.run.resolvedQuestions],
      });

    const retryArtifacts = new Map<string, TeamworkArtifactRef[]>();
    const collectArtifactsFor = async (fromNode: TeamworkNode): Promise<TeamworkArtifactRef[]> => {
      const retried = retryArtifacts.get(fromNode.id);
      if (retried) return retried;
      const msgId = input.run.nodeStates[fromNode.id]?.lastMessageId;
      if (!msgId) return [];
      const host = this.findHost(input.callbacks.getHosts(), fromNode);
      const connection = host?.connection;
      if (!connection || !fromNode.conversationId) throw new Error("teamwork_retry_source_reply_unavailable");
      return readRetryArtifacts(connection, fromNode.conversationId, fromNode.botId, fromNode.hostPublicKey, msgId, retryController.signal);
    };

    const visitedInRetry = new Set<string>();
    let started = false;
    const executeFrom = async (targetNodeId: string): Promise<void> => {
      if (retryController.signal.aborted || visitedInRetry.has(targetNodeId)) return;
      const targetNode = nodeById.get(targetNodeId);
      if (!targetNode) return;
      visitedInRetry.add(targetNodeId);
      const previous = input.run.nodeStates[targetNodeId];
      const priorTurnMayStillRun = previous && previous.status !== "completed" &&
        (previous.lastInputClientMsgId || previous.lastInputMessageId || previous.error === "node_reply_timeout" ||
          (input.run.snapshotSequence === undefined && previous.startedAt !== undefined));
      if (priorTurnMayStillRun) {
        const host = this.findHost(input.callbacks.getHosts(), targetNode);
        const conn = host?.connection;
        const messages = targetNode.conversationId && !host?.blocked && conn?.state.status === "online"
          ? await conn.cache.messages(targetNode.conversationId).catch(() => [])
          : [];
        const previousInput = previous.lastInputMessageId ?? (previous.lastInputClientMsgId
          ? messages.find(message => message.authorType === "user" && message.clientMsgId === previous.lastInputClientMsgId)?.id
          : undefined);
        const replies = previousInput
          ? messages.filter(message => message.authorType === "bot" && message.authorId === targetNode.botId &&
            message.replyTo === previousInput && message.status !== "deleted")
          : [];
        const active = replies.some(reply => reply.status === "pending" || reply.status === "streaming" ||
          hasActiveRunCard(reply.blocks) || hasPendingCardAction(reply.blocks));
        const terminal = replies.some(reply => teamworkReplyFailed(reply) || !!teamworkReplyText(reply) ||
          reply.blocks.some(block => block.type === "card" && nativeRun(block)?.phase === "done"));
        let backgroundUnconfirmed = replies.some(reply => hasUnconfirmedBackground(reply.blocks));
        if (!backgroundUnconfirmed && !active && terminal && conn && !conn.state.hostCapabilities?.includes(TEAMWORK_BACKGROUND_CAPABILITY)) {
          backgroundUnconfirmed = await legacyBackgroundTaskCount(conn, replies, retryController.signal) !== 0;
        }
        // Before retrying a legacy background turn, a terminal report alone
        // cannot exclude other active work on the selected Bot.
        if (backgroundUnconfirmed && !active && terminal && conn?.state.engineTasksAvailable
          && targetNode.conversationId && replies.some(isBoundTerminalBackgroundReport)) {
          const query = new URLSearchParams({ botId: targetNode.botId });
          const lookup = queueRequest([retryController.signal], 6_000);
          try {
            const snapshot = engineTaskSnapshotSchema.parse(await lookup.wait(conn.http(
              `/api/conversations/${encodeURIComponent(targetNode.conversationId)}/tasks?${query}`, { signal: lookup.signal },
            )));
            backgroundUnconfirmed = !snapshot.supported || Boolean(snapshot.recovery)
              || snapshot.tasks.some(task => task.status === "running" || task.status === "unknown");
          } catch {
            retryController.signal.throwIfAborted();
          } finally {
            lookup.dispose();
          }
        }
        if (active || !terminal || backgroundUnconfirmed) {
          if (targetNodeId === input.nodeId) throw new Error("teamwork_previous_turn_unconfirmed");
          return;
        }
      }

      const incoming = incomingMap.get(targetNode.id) ?? [];
      const upstreamInputs = incoming
        .map(edge => {
          const fromNode = nodeById.get(edge.fromNodeId);
          const prior = input.run.nodeStates[edge.fromNodeId];
          if (fromNode && prior?.lastMessageId && !prior.fullOutput) {
            return { fromNode, edge, output: "", round: 1 };
          }
          const output = input.run.nodeStates[edge.fromNodeId]?.fullOutput ?? "";
          return fromNode && output ? { fromNode, edge, output, round: 1, feedback: feedbackIds.has(edge.id) } : undefined;
        })
        .filter((x): x is NonNullable<typeof x> => !!x);

      const upstreamArtifacts = await Promise.all(upstreamInputs.map(u => collectArtifactsFor(u.fromNode)))
        .then(inputs => inputs.flat(), cause => {
          if (started && !retryController.signal.aborted) {
            // This join never sent a turn. Give it its own retry entry without
            // asking the successfully retried worker to produce its result again.
            input.run.nodeStates[targetNodeId] = {
              ...input.run.nodeStates[targetNodeId]!,
              status: "failed",
              finishedAt: Date.now(),
              error: cause instanceof Error ? cause.message : "teamwork_retry_failed",
            };
          }
          throw cause;
        });

      retryController.signal.throwIfAborted();
      if (targetNodeId === input.nodeId) {
        const approved = await input.admit?.(input.run, input.nodeId);
        retryController.signal.throwIfAborted();
        if (approved) input.run = approved;
        input.run.status = "running";
        input.run.finishedAt = undefined;
        started = true;
      }
      const startedAt = Date.now();
      input.run.nodeStates[targetNode.id] = {
        ...input.run.nodeStates[targetNode.id]!,
        status: "running",
        startedAt,
        error: undefined,
        pendingApproval: undefined,
      };
      for (const edge of incoming) {
        if (!feedbackIds.has(edge.id)) {
          input.run.edgeStates[edge.id] = { ...input.run.edgeStates[edge.id]!, status: "running", error: undefined };
        }
      }
      emit();

      const prompt = () => composeTeamworkNodePrompt({
        workflowName: workflow.name,
        nodes: workflow.nodes,
        edges: workflow.edges,
        runId: input.run.id,
        goal: input.run.goal,
        node: targetNode,
        questionPolicy: workflow.questionPolicy,
        upstreamInputs,
      });
      const result = await this.executeNodeTurn({
        workflow,
        run: input.run,
        node: targetNode,
        prompt,
        upstreamArtifacts,
        upstreamInputs,
        upstreamNode: upstreamInputs[upstreamInputs.length - 1]?.fromNode,
        upstreamContextText: upstreamInputs.map(u => u.output).join("\n\n").slice(0, 3000),
        signal: retryController.signal,
        callbacks: input.callbacks,
      });
      retryController.signal.throwIfAborted();
      retryArtifacts.set(targetNode.id, result.artifacts);
      const finishedAt = Date.now();
      input.run.nodeStates[targetNode.id] = {
        status: "completed",
        startedAt,
        finishedAt,
        lastMessageId: result.messageId,
        outputExcerpt: result.output.slice(0, 320),
        fullOutput: result.output.slice(0, 40_000),
        roundsCompleted: (input.run.nodeStates[targetNode.id]?.roundsCompleted ?? 0) + 1,
      };
      for (const edge of incoming) {
        if (!feedbackIds.has(edge.id)) {
          input.run.edgeStates[edge.id] = {
            ...input.run.edgeStates[edge.id]!,
            status: "completed",
            transfers: (input.run.edgeStates[edge.id]?.transfers ?? 0) + 1,
            lastTransferredAt: finishedAt,
            durationMs: Math.max(0, finishedAt - startedAt),
            preview: result.output.slice(0, 140),
          };
        }
      }
      const approved = isReviewLoopApproved(result.output);
      recordTeamworkOneWayReview(input.run, upstreamInputs.map(value => value.edge.id), oneWayReviewIds, approved);
      emit();

      // Resume downstream nodes that were waiting on this previously failed node.
      const nextTargets: string[] = [];
      for (const edge of outgoingMap.get(targetNode.id) ?? []) {
        if (feedbackIds.has(edge.id)) {
          // Retry resumes the saved forward branch. A review that still needs
          // work keeps the run unapproved until a new run can start the cycle.
          recordTeamworkFeedback(input.run, edge, input.run.edgeStates[edge.id]?.transfers ?? 0, approved, finishedAt);
          continue;
        }
        const downstreamStatus = input.run.nodeStates[edge.toNodeId]?.status;
        if (downstreamStatus === "completed" || downstreamStatus === "running") continue;
        const ready = teamworkDependenciesReady(edge, forwardIncoming.get(edge.toNodeId) ?? [],
          inputEdge => input.run.nodeStates[inputEdge.fromNodeId]?.status === "completed");
        if (ready && !nextTargets.includes(edge.toNodeId)) {
          nextTargets.push(edge.toNodeId);
        }
      }
      if (nextTargets.length > 0 && !retryController.signal.aborted) {
        const downstream = await Promise.allSettled(nextTargets.map(id => executeFrom(id)));
        const failure = downstream.find(result => result.status === "rejected");
        if (failure) throw failure.reason;
      }
    };

    try {
      await executeFrom(input.nodeId);
      if (started && !retryController.signal.aborted) {
        finishTeamworkManualRun(input.run, Date.now());
        if (Object.values(input.run.nodeStates).some(state => state.status !== "completed")) input.run.status = "failed";
        emit();
      }
    } catch (err) {
      if (retryController.signal.aborted) return;
      if (!started) throw err;
      const code = err instanceof Error ? err.message : "teamwork_retry_failed";
      for (const id of visitedInRetry) {
        if (input.run.nodeStates[id]?.status === "running") {
          input.run.nodeStates[id] = { ...input.run.nodeStates[id]!, status: "failed", finishedAt: Date.now(), error: code };
          for (const edge of incomingMap.get(id) ?? []) {
            if (input.run.edgeStates[edge.id]?.status === "running") {
              input.run.edgeStates[edge.id] = { ...input.run.edgeStates[edge.id]!, status: "failed", error: code };
            }
          }
        }
      }
      input.run.status = "failed";
      input.run.finishedAt = Date.now();
      emit();
      throw err;
    } finally {
      this.retrying = false;
      existingController?.signal.removeEventListener("abort", parentAbort);
      if (this.abortController === retryController) this.abortController = undefined;
    }
  }
}
