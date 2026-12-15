import { hasPendingTeamworkConfirmation } from "../../../src/client-protocol/teamwork-confirmation.js";
import {
  type Block,
  type CardElement,
  type ClientFrame,
  type Json,
  type Message,
} from "../../../src/client-protocol/index.js";
import {
  pendingCardActionKind,
  type PendingCardActionKind,
} from "../../../src/client-protocol/message-clear.js";
import {
  TEAMWORK_STOPPED,
  type TeamworkEdge,
  type TeamworkNode,
  type TeamworkPendingApproval,
  type TeamworkRun,
} from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import type { HubConnection } from "../connection.js";
import { t } from "../i18n.js";
import { isUnavailableCardAction } from "../outbox-failure.js";
import { nativeQuestionData, type Question, type QuestionData } from "../question-draft.js";
import type { OutboxEntry } from "../storage.js";

export interface TeamworkWaitingNode {
  key: string;
  node: TeamworkNode;
  pendingApproval: TeamworkPendingApproval;
  host?: AdhdHost;
  hostOnline: boolean;
  readOnly: boolean;
  conversationId?: string;
}

export interface TeamworkApprovalAction {
  actionId: string;
  label: string;
  choice?: true;
  style?: CardElement["style"];
  decision?: string;
  confirm?: CardElement["confirm"];
  disabled?: boolean;
}

export type TeamworkPendingMessageInspection =
  | { status: "missing" }
  | { status: "resolved"; message: Message }
  | {
      status: "pending";
      kind: PendingCardActionKind;
      message: Message;
      cardMessage: Message;
      questionData?: QuestionData;
      questionActionId?: string;
      approvalActions: TeamworkApprovalAction[];
    };

/** What a waiting node needs: a card answer, an approval, or a reply to a plain-text question. */
export type TeamworkWaitingKind = PendingCardActionKind | "text_reply";

export type TeamworkPendingCardState =
  | { status: "loading" }
  | {
      status: "ready";
      kind: TeamworkWaitingKind;
      message: Message;
      cardMessage: Message;
      questionData?: QuestionData;
      questionActionId?: string;
      approvalActions: TeamworkApprovalAction[];
      fromCache: boolean;
    }
  | {
      status: "offline";
      reason: "offline" | "read_only";
      kind?: TeamworkWaitingKind;
      message?: Message;
      cardMessage?: Message;
      questionData?: QuestionData;
      questionActionId?: string;
      approvalActions?: TeamworkApprovalAction[];
    }
  | {
      status: "resolved";
      message?: Message;
    }
  | {
      status: "unavailable";
      reason: "no_conversation" | "not_found" | "load_failed";
    };

export type TeamworkSubmissionStatus = "idle" | "submitting" | "submitted" | "failed";

export interface TeamworkSubmissionRecord {
  status: TeamworkSubmissionStatus;
  clientActionId?: string;
  error?: string;
  expired?: boolean;
}

export type TeamworkPendingCardCandidate =
  | TeamworkPendingCardState
  | { status: "cache_miss"; liveOnline: boolean; liveReadOnly: boolean };

/**
 * Merge a newly evaluated card candidate into the prior state for a waiting node.
 * Preserves HTTP-loaded cards across cache-only refreshes, keeps `resolved` monotonic
 * unless a newer pending message version arrives, and avoids version regressions.
 */
export function mergeTeamworkPendingCardState(
  prior: TeamworkPendingCardState | undefined,
  candidate: TeamworkPendingCardCandidate,
): TeamworkPendingCardState | undefined {
  if (candidate.status === "cache_miss") {
    if (!prior) return undefined;
    if (prior.status === "loading" || prior.status === "resolved") return prior;
    if (prior.status === "ready") {
      if (!candidate.liveOnline) {
        return {
          status: "offline",
          reason: "offline",
          kind: prior.kind,
          message: prior.message,
          cardMessage: prior.cardMessage,
          questionData: prior.questionData,
          questionActionId: prior.questionActionId,
          approvalActions: prior.approvalActions,
        };
      }
      if (candidate.liveReadOnly) {
        return {
          status: "offline",
          reason: "read_only",
          kind: prior.kind,
          message: prior.message,
          cardMessage: prior.cardMessage,
          questionData: prior.questionData,
          questionActionId: prior.questionActionId,
          approvalActions: prior.approvalActions,
        };
      }
      return prior;
    }
    if (prior.status === "offline") {
      if (!candidate.liveOnline) {
        return prior.reason === "offline" ? prior : { ...prior, reason: "offline" };
      }
      if (candidate.liveReadOnly) {
        return prior.reason === "read_only" ? prior : { ...prior, reason: "read_only" };
      }
      return prior;
    }
    // prior.status === "unavailable"
    if (!candidate.liveOnline) {
      return { status: "offline", reason: "offline" };
    }
    return prior;
  }

  if (prior?.status === "resolved") {
    if (candidate.status === "resolved") {
      if (
        candidate.message &&
        (!prior.message || candidate.message.version > prior.message.version)
      ) {
        return candidate;
      }
      return prior;
    }
    if (
      (candidate.status === "ready" || (candidate.status === "offline" && candidate.message)) &&
      prior.message !== undefined &&
      candidate.message !== undefined &&
      candidate.message.version > prior.message.version
    ) {
      return candidate;
    }
    return prior;
  }

  // Keep an existing loaded card visible if a transient background refresh fails while online.
  if (
    candidate.status === "unavailable" &&
    candidate.reason === "load_failed" &&
    prior &&
    prior.status === "ready"
  ) {
    return prior;
  }

  // Never let a slower HTTP/cache read overwrite a newer message version with an older one.
  if (
    prior &&
    (prior.status === "ready" || (prior.status === "offline" && prior.message)) &&
    (candidate.status === "ready" || (candidate.status === "offline" && candidate.message)) &&
    candidate.message!.version < prior.message!.version
  ) {
    if (candidate.status === "offline") {
      if (prior.status === "offline" && prior.reason === candidate.reason) return prior;
      return {
        status: "offline",
        reason: candidate.reason,
        kind: prior.kind,
        message: prior.message,
        cardMessage: prior.cardMessage,
        questionData: prior.questionData,
        questionActionId: prior.questionActionId,
        approvalActions: prior.approvalActions,
      };
    }
    return prior;
  }

  if (prior) {
    if (prior.status === "loading" && candidate.status === "loading") return prior;
    if (
      prior.status === "unavailable" &&
      candidate.status === "unavailable" &&
      prior.reason === candidate.reason
    ) {
      return prior;
    }
    if (
      prior.status === "offline" &&
      candidate.status === "offline" &&
      prior.reason === candidate.reason &&
      prior.message === candidate.message
    ) {
      return prior;
    }
    if (
      prior.status === "ready" &&
      candidate.status === "ready" &&
      prior.message === candidate.message &&
      prior.fromCache === candidate.fromCache
    ) {
      return prior;
    }
  }

  return candidate;
}

export function findTeamworkHost(
  hosts: readonly AdhdHost[],
  node: Pick<TeamworkNode, "hostPublicKey" | "hostId">,
): AdhdHost | undefined {
  return (
    hosts.find(host => host.host.publicKey === node.hostPublicKey) ??
    hosts.find(host => host.host.id === node.hostId)
  );
}

export function isConnectionSubmittable(connection: HubConnection | undefined): boolean {
  return (
    !!connection &&
    connection.state.status === "online" &&
    !connection.isReadOnly &&
    !connection.isClosed
  );
}

export function isTeamworkHostOnline(host: AdhdHost | undefined): boolean {
  return (
    !!host?.connection &&
    !host.blocked &&
    host.connection.state.status === "online" &&
    !host.connection.isClosed
  );
}

export function isTeamworkHostSubmittable(host: AdhdHost | undefined): boolean {
  return isTeamworkHostOnline(host) && !host!.connection!.isReadOnly;
}

export function waitingNodeKey(
  node: Pick<TeamworkNode, "id" | "hostPublicKey" | "conversationId">,
  pendingApproval: Pick<TeamworkPendingApproval, "messageId">,
): string {
  return `${node.id}:${node.hostPublicKey}:${node.conversationId ?? ""}:${pendingApproval.messageId}`;
}

export function submissionGuardKey(
  hostPublicKey: string,
  conversationId: string,
  messageId: string,
  version: number,
): string {
  return `${hostPublicKey}:${conversationId}:${messageId}:v${version}`;
}

/** Extract all nodes waiting on owner input/confirmation in an active Teamwork run. */
export function extractWaitingTeamworkNodes(
  nodes: readonly TeamworkNode[],
  run: TeamworkRun | undefined,
  hosts: readonly AdhdHost[],
): TeamworkWaitingNode[] {
  if (!run || (run.status !== "running" && run.status !== "watching")) return [];
  const waiting: TeamworkWaitingNode[] = [];
  for (const node of nodes) {
    const state = run.nodeStates[node.id];
    const pendingApproval = state?.pendingApproval;
    if (!pendingApproval?.messageId) continue;
    if (state.status === "completed" || state.status === "failed") continue;
    const host = findTeamworkHost(hosts, node);
    const hostOnline = isTeamworkHostOnline(host);
    const readOnly = !!host?.connection?.isReadOnly;
    waiting.push({
      key: waitingNodeKey(node, pendingApproval),
      node,
      pendingApproval,
      host,
      hostOnline,
      readOnly,
      conversationId: node.conversationId,
    });
  }
  return waiting;
}

export function disableCardElement(element: CardElement): CardElement {
  return {
    ...element,
    disabled: true,
    ...(element.children ? { children: element.children.map(disableCardElement) } : {}),
  };
}

export function extractPendingCardBlocks(message: Message): Extract<Block, { type: "card" }>[] {
  if (
    message.authorType !== "bot" ||
    message.forwardedFrom ||
    message.status === "deleted" ||
    message.status === "error" ||
    message.historyContext
  ) {
    return [];
  }
  return message.blocks.filter(
    (block): block is Extract<Block, { type: "card" }> =>
      block.type === "card" && (pendingCardActionKind([block]) !== undefined || hasPendingTeamworkConfirmation(block)),
  );
}

export function buildInlineCardMessage(
  message: Message,
  options: { disabled?: boolean } = {},
): Message {
  const cards = extractPendingCardBlocks(message);
  const blocks = options.disabled
    ? cards.map(card => ({ ...card, elements: card.elements.map(disableCardElement) }))
    : cards;
  return { ...message, blocks };
}

function extractQuestionFormFromBlocks(
  blocks: readonly Extract<Block, { type: "card" }>[],
): { data: QuestionData; actionId: string } | undefined {
  const visit = (elements: readonly CardElement[]): { data: QuestionData; actionId: string } | undefined => {
    for (const element of elements) {
      if (element.disabled) continue;
      if (element.type === "form") {
        const data = nativeQuestionData(element);
        const submit = element.children?.find(
          child => child.type === "button" && child.name === "askq_submit" && !child.disabled && child.actionId,
        );
        if (data && submit?.actionId) return { data, actionId: submit.actionId };
      }
      if (element.children?.length) {
        const nested = visit(element.children);
        if (nested) return nested;
      }
    }
    return undefined;
  };
  for (const block of blocks) {
    const found = visit(block.elements);
    if (found) return found;
  }
  return undefined;
}

function buttonCallback(element: CardElement): Record<string, Json> | undefined {
  const value = element.value;
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/** Core choice cards give each option one panel with a numbered Markdown heading
 * and its own callback button. The heading is display text, the callback owns the action. */
function legacyChoicePanel(element: CardElement) {
  if (element.type !== "collapsible") return;
  const title = /^\*\*(?:[A-Z]|[0-9]+)\. ([\s\S]+)\*\*$/.exec(element.text?.trim() ?? "")?.[1]?.trim();
  if (!title) return;
  const buttons = element.children?.filter(child => child.type === "button");
  const button = buttons?.length === 1 ? buttons[0] : undefined;
  if (button?.actionId && !button.url && buttonCallback(button)?.cctb_lark === "choice") return { title, button };
}

function extractApprovalActionsFromBlocks(
  blocks: readonly Extract<Block, { type: "card" }>[],
): TeamworkApprovalAction[] {
  const actions: TeamworkApprovalAction[] = [];
  const seen = new Set<string>();
  const visit = (elements: readonly CardElement[], option?: ReturnType<typeof legacyChoicePanel>) => {
    for (const element of elements) {
      if (element.disabled) continue;
      if (element.type === "button" && element.actionId && !element.url) {
        const value = buttonCallback(element);
        const isAskqSubmit =
          element.name === "askq_submit" ||
          (value?.cctb_lark === "ask_user_question" && value.action === "form_submit");
        if (!isAskqSubmit && !seen.has(element.actionId)) {
          seen.add(element.actionId);
          const choiceLabel = option?.button === element ? option.title : undefined;
          actions.push({
            actionId: element.actionId,
            label: choiceLabel || element.text?.trim() || t("确认"),
            ...(choiceLabel ? { choice: true } : {}),
            style: element.style,
            decision: typeof value?.decision === "string" ? value.decision : undefined,
            confirm: element.confirm,
            disabled: element.disabled,
          });
        }
      }
      if (element.children?.length) visit(element.children, legacyChoicePanel(element));
    }
  };
  for (const block of blocks) visit(block.elements);
  return actions;
}

/** Inspect a conversation message to classify whether its interactive card is still pending or resolved. */
export function inspectTeamworkPendingMessage(
  message: Message | undefined,
): TeamworkPendingMessageInspection {
  if (!message) return { status: "missing" };
  const cards = extractPendingCardBlocks(message);
  if (cards.length === 0) {
    return { status: "resolved", message };
  }
  const kind = pendingCardActionKind(cards) ?? "approval";
  const questionForm = extractQuestionFormFromBlocks(cards);
  const approvalActions = extractApprovalActionsFromBlocks(cards);
  return {
    status: "pending",
    kind,
    message,
    cardMessage: { ...message, blocks: cards },
    ...(questionForm ? { questionData: questionForm.data, questionActionId: questionForm.actionId } : {}),
    approvalActions,
  };
}

/** Read a pending card message from local cache first, falling back to Hub HTTP history when absent. */
export async function loadTeamworkPendingMessage(
  connection: Pick<HubConnection, "cache" | "http" | "state">,
  conversationId: string,
  messageId: string,
  options: { signal?: AbortSignal; allowHttpFallback?: boolean; maxPages?: number } = {},
): Promise<{ message?: Message; fromCache: boolean }> {
  const cached = await connection.cache.messages(conversationId).catch(() => [] as Message[]);
  const foundCached = cached.find(item => item.id === messageId);
  if (foundCached) return { message: foundCached, fromCache: true };

  const allowHttpFallback = options.allowHttpFallback ?? true;
  if (!allowHttpFallback || connection.state.status !== "online" || typeof connection.http !== "function") {
    return { message: undefined, fromCache: false };
  }

  const maxPages = Math.max(1, options.maxPages ?? 3);
  const seenCursors = new Set<string>();
  let before: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    if (options.signal?.aborted) return { message: undefined, fromCache: false };
    const query = before ? `?${new URLSearchParams({ before })}` : "";
    const page = await connection.http<{ messages?: Message[]; nextBefore?: string }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages${query}`,
      options.signal ? { signal: options.signal } : undefined,
    );
    if (!Array.isArray(page?.messages)) break;
    const found = page.messages.find(item => item.id === messageId);
    if (found) return { message: found, fromCache: false };
    before = typeof page.nextBefore === "string" && page.nextBefore ? page.nextBefore : undefined;
    if (!before || seenCursors.has(before)) break;
    seenCursors.add(before);
  }
  return { message: undefined, fromCache: false };
}

/** Per-card submission guard preventing duplicate or offline submissions across Team work inline cards. */
export class TeamworkInlineSubmissionGuard {
  private readonly records = new Map<string, TeamworkSubmissionRecord>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.listeners.forEach(listener => listener());
  }

  private setRecord(key: string, next: TeamworkSubmissionRecord): void {
    const prev = this.records.get(key);
    if (
      prev &&
      prev.status === next.status &&
      prev.clientActionId === next.clientActionId &&
      prev.error === next.error &&
      prev.expired === next.expired
    ) {
      return;
    }
    this.records.set(key, next);
    this.emit();
  }

  status(key: string): TeamworkSubmissionStatus {
    return this.records.get(key)?.status ?? "idle";
  }

  record(key: string): TeamworkSubmissionRecord {
    return this.records.get(key) ?? { status: "idle" };
  }

  isLocked(key: string): boolean {
    const state = this.status(key);
    return state === "submitting" || state === "submitted" || state === "failed";
  }

  clear(key: string): void {
    if (this.records.delete(key)) this.emit();
  }

  reset(): void {
    if (this.records.size > 0) {
      this.records.clear();
      this.emit();
    }
  }

  /**
   * Reconcile a card's lock state against the durable outbox:
   * - Restores `"submitted"` on mount when an unfailed `interaction.submit` is already queued.
   * - Transitions to `"failed"` (surfacing the error & retry/discard) when an outbox item records `entry.error`.
   * - Unlocks cleanly (`clear(key)`) once a previously failed outbox item is discarded while the card is still pending.
   */
  reconcileOutbox(
    key: string,
    input: {
      conversationId: string;
      messageId: string;
      entries: readonly Pick<OutboxEntry, "id" | "frame" | "error">[];
    },
  ): void {
    const current = this.records.get(key);
    if (current?.status === "submitting") return;

    const isMatchingFrame = (entry: Pick<OutboxEntry, "id" | "frame" | "error">) =>
      entry.frame.type === "interaction.submit" &&
      entry.frame.conversationId === input.conversationId &&
      entry.frame.messageId === input.messageId;

    const matched =
      (current?.clientActionId
        ? input.entries.find(entry => entry.id === current.clientActionId && isMatchingFrame(entry))
        : undefined) ?? input.entries.find(isMatchingFrame);

    if (matched) {
      if (matched.error) {
        this.setRecord(key, {
          status: "failed",
          clientActionId: matched.id,
          error: matched.error,
          expired: isUnavailableCardAction(matched),
        });
      } else {
        this.setRecord(key, {
          status: "submitted",
          clientActionId: matched.id,
        });
      }
      return;
    }

    if (current?.status === "failed") {
      this.clear(key);
    }
  }

  async submit(input: {
    key: string;
    connection: Pick<HubConnection, "send" | "state" | "isReadOnly" | "isClosed" | "cache">;
    frame: Extract<ClientFrame, { type: "interaction.submit" }>;
    onAlreadyResolved?: () => void;
  }): Promise<void> {
    const { key, connection, frame, onAlreadyResolved } = input;
    if (this.isLocked(key)) {
      throw new Error(t("答案已提交，请勿重复操作。"));
    }
    if (connection.isReadOnly) {
      throw new Error(t("当前主机为只读模式，无法提交回答。"));
    }
    if (connection.state.status !== "online" || connection.isClosed) {
      throw new Error(t("主机当前离线，恢复连接后再提交。"));
    }
    this.setRecord(key, { status: "submitting", clientActionId: frame.clientActionId });
    try {
      // Re-check local cache immediately before sending to avoid double-submitting a card already answered elsewhere.
      const cached = await connection.cache.messages(frame.conversationId).catch(() => [] as Message[]);
      const latest = cached.find(item => item.id === frame.messageId);
      if (latest && inspectTeamworkPendingMessage(latest).status === "resolved") {
        onAlreadyResolved?.();
        throw new Error(t("该提问已处理，无需重复提交。"));
      }
      await connection.send(frame);
      this.setRecord(key, { status: "submitted", clientActionId: frame.clientActionId });
      if (typeof connection.cache.outbox === "function") {
        const entries = await connection.cache.outbox().catch(() => undefined);
        if (entries) {
          this.reconcileOutbox(key, {
            conversationId: frame.conversationId,
            messageId: frame.messageId,
            entries,
          });
        }
      }
    } catch (error) {
      this.clear(key);
      throw error;
    }
  }
}

export function buildInlineInteractionFrame(input: {
  conversationId: string;
  messageId: string;
  actionId: string;
  values?: Record<string, Json>;
  clientActionId?: string;
}): Extract<ClientFrame, { type: "interaction.submit" }> {
  return {
    v: 1,
    type: "interaction.submit",
    conversationId: input.conversationId,
    messageId: input.messageId,
    actionId: input.actionId,
    values: input.values ?? {},
    clientActionId: input.clientActionId ?? `action_${crypto.randomUUID()}`,
  };
}

export function unresolvedWaitingNodes(
  waitingNodes: readonly TeamworkWaitingNode[],
  cardStates: Readonly<Record<string, TeamworkPendingCardState>>,
): TeamworkWaitingNode[] {
  return waitingNodes.filter(item => cardStates[item.key]?.status !== "resolved");
}

export function countUnresolvedWaitingNodes(
  waitingNodes: readonly TeamworkWaitingNode[],
  cardStates: Readonly<Record<string, TeamworkPendingCardState>>,
): number {
  return unresolvedWaitingNodes(waitingNodes, cardStates).length;
}

export function pickNextWaitingNodeId(
  waitingNodes: readonly TeamworkWaitingNode[],
  cardStates: Readonly<Record<string, TeamworkPendingCardState>>,
  currentNodeId: string | undefined,
): string | undefined {
  const active = unresolvedWaitingNodes(waitingNodes, cardStates);
  if (active.length === 0) return undefined;
  if (currentNodeId && active.some(item => item.node.id === currentNodeId)) {
    return currentNodeId;
  }
  if (currentNodeId) {
    const previousIndex = waitingNodes.findIndex(item => item.node.id === currentNodeId);
    if (previousIndex >= 0) {
      for (let i = previousIndex + 1; i < waitingNodes.length; i++) {
        const candidate = waitingNodes[i]!;
        if (cardStates[candidate.key]?.status !== "resolved") return candidate.node.id;
      }
    }
  }
  return active[0]!.node.id;
}

export function waitingNodeKind(
  item: TeamworkWaitingNode,
  cardState: TeamworkPendingCardState | undefined,
): TeamworkWaitingKind | undefined {
  if (item.pendingApproval.kind === "text_reply") return "text_reply";
  if (!cardState) return undefined;
  if (cardState.status === "ready") return cardState.kind;
  if (cardState.status === "offline") return cardState.kind;
  return undefined;
}

export type TeamworkFocusTerminationKind = "stopped" | "failed";

/** Detect whether an active run or a specific waiting node has terminated (stopped/failed)
 * rather than resolving normally, so the open focus card preserves drafts and warns the user. */
export function classifyTeamworkFocusTermination(
  run: Pick<TeamworkRun, "status" | "nodeStates"> | undefined,
  nodeId: string | undefined,
): TeamworkFocusTerminationKind | undefined {
  if (!run) return undefined;
  const runStatus = run.status as string;
  if (runStatus === "stopped" || runStatus === "cancelled") return "stopped";
  if (runStatus === "failed" || runStatus === "error") return "failed";
  if (nodeId) {
    const nodeState = run.nodeStates[nodeId];
    if (nodeState) {
      const nodeStatus = nodeState.status as string;
      if (
        nodeStatus === "stopped" ||
        nodeStatus === "cancelled" ||
        nodeState.error === TEAMWORK_STOPPED
      ) {
        return "stopped";
      }
      if (nodeStatus === "failed" || nodeStatus === "error") {
        return "failed";
      }
    }
  }
  return undefined;
}

/** Collect downstream node labels reachable via outgoing edges from a waiting node (BFS order). */
export function downstreamNodeLabels(
  nodeId: string,
  nodes: readonly Pick<TeamworkNode, "id" | "conversationTitle" | "botName">[],
  edges: readonly Pick<TeamworkEdge, "fromNodeId" | "toNodeId">[],
): string[] {
  const nodeById = new Map(nodes.map(node => [node.id, node]));
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    if (!nodeById.has(edge.fromNodeId) || !nodeById.has(edge.toNodeId)) continue;
    const list = outgoing.get(edge.fromNodeId) ?? [];
    list.push(edge.toNodeId);
    outgoing.set(edge.fromNodeId, list);
  }
  const visited = new Set<string>([nodeId]);
  const queue = [...(outgoing.get(nodeId) ?? [])];
  const labels: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const node = nodeById.get(current);
    if (node) {
      const label = (node.conversationTitle || node.botName || "").trim();
      if (label) labels.push(label);
    }
    for (const next of outgoing.get(current) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return labels;
}

const OWNER_CONFIRMATION_MARKER_RE = /[\[［【]\s*本人确认\s*[\]］】]/;
const IRREVERSIBLE_RE =
  /不可逆|无法撤销|无法恢复|不可撤回|永久生效|外部副作用|\b(?:irreversible|cannot\s+be\s+undone|can't\s+be\s+undone|destructive\s+action)\b|取り消せません|元に戻せません/i;
const TOOL_CONSENT_OPTION_RE =
  /^(?:允许本次|允许此次|本会话允许|始终允许|永久允许|仅本次允许|本次允许|allow\s+once|allow\s+this\s+time|allow\s+(?:for\s+)?(?:this\s+)?session|always\s+allow|今回のみ許可|このセッションで許可|常に許可)(?:$|[\s,，。.:：!！/（(])/i;
const TOOL_CONSENT_CONTEXT_RE =
  /(?:^|\n)\s*(?:MCP\s*服务|MCP\s*server|工具声明的风险级别)\s*[:：]|持续授权|codex_approval_kind|\b(?:mcp[_ ]tool[_ ]call|tool[_ ]call\s+consent|permission\s+(?:request|approval|consent))\b/i;
const PERMISSION_ALLOW_RE =
  /^(?:allow|approve|grant|authorize|permit|允许|批准|授权|放行|許可(?:する)?|承認(?:する)?)$/i;
const PERMISSION_DENY_RE =
  /^(?:deny|reject|decline|refuse|disallow|cancel|拒绝|驳回|不允许|取消|拒否(?:する)?|キャンセル)$/i;
const EXPLICIT_SIDE_EFFECT_OPTION_RE = new RegExp(
  [
    "^(?:确认|确定|立即|马上|现在)(?:直接|立即|马上|现在)?(?:发布|发表|发帖|发送|发出|发|推送|上传|上线|部署|公开|删除|删|清空|销毁|支付|付款|转账|购买|下单|合并|提交)",
    "^(?:yes|confirm|ok|okay|go\\s+ahead)\\b[\\s,:;-]*(?:and\\s+)?(?:publish|post|send|e-?mail|delete|remove|wipe|destroy|pay|purchase|buy|transfer|charge|push|force[- ]?push|merge|deploy|release|ship|submit|go\\s+live|make\\s+(?:it|this|the\\s+\\S+)\\s+public)\\b",
    "^(?:publish|post|send|delete|pay|push|deploy|merge|release|ship)\\s+(?:it\\s+)?(?:now|permanently)\\b",
    "^(?:pay|charge|transfer)\\s+(?:[$€£¥]\\s*)?\\d",
    "^(?:はい[、,\\s]*|今すぐ)(?:公開|投稿|送信|削除|支払|購入|デプロイ|リリース)",
  ].join("|"),
  "i",
);

function stripOptionRecommendationTag(label: string): string {
  return label
    .trim()
    .replace(/\s*[(（](?:recommended|推荐|推奨|default|默认)[)）]\s*$/i, "")
    .trim();
}

/** Detect whether a question requires explicit owner confirmation (never auto-answered). */
export function isOwnerConfirmationQuestion(
  q: Pick<Question, "header" | "question" | "options">,
  cardTitle?: string,
): boolean {
  const headerAndQuestion = [cardTitle, q.header, q.question]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");
  if (OWNER_CONFIRMATION_MARKER_RE.test(headerAndQuestion)) return true;
  const optionLabels = q.options.map(option => option.label);
  const optionDescriptions = q.options.map(option => option.description ?? "").filter(Boolean);
  if (IRREVERSIBLE_RE.test([headerAndQuestion, ...optionLabels, ...optionDescriptions].join("\n"))) {
    return true;
  }
  if (TOOL_CONSENT_CONTEXT_RE.test(headerAndQuestion)) return true;
  const cleaned = optionLabels.map(stripOptionRecommendationTag).filter(Boolean);
  if (cleaned.some(label => TOOL_CONSENT_OPTION_RE.test(label))) return true;
  if (cleaned.length >= 2) {
    const hasAllow = cleaned.some(label => PERMISSION_ALLOW_RE.test(label));
    const hasDeny = cleaned.some(label => PERMISSION_DENY_RE.test(label));
    const allPerm = cleaned.every(label => PERMISSION_ALLOW_RE.test(label) || PERMISSION_DENY_RE.test(label));
    if (hasAllow && hasDeny && allPerm) return true;
  }
  return cleaned.some(label => EXPLICIT_SIDE_EFFECT_OPTION_RE.test(label));
}

/** Pick which option-bearing question's `_other` field receives the Scheme C shared supplementary note. */
export function selectSupplementaryNoteQuestionIndex(
  questions: readonly Question[],
  cardTitle?: string,
): number | undefined {
  const candidates = questions
    .map((question, index) => ({ question, index }))
    .filter(({ question }) => question.options.length > 0 && question.allowFreeText);
  if (candidates.length === 0) return undefined;
  const multi = candidates.find(({ question }) => question.multiSelect);
  if (multi) return multi.index;
  const nonConfirm = candidates.find(
    ({ question }) => !isOwnerConfirmationQuestion(question, cardTitle),
  );
  return (nonConfirm ?? candidates[0]!).index;
}

export function inlineQuestionAnswerCount(
  question: Question,
  index: number,
  values: Readonly<Record<string, Json>>,
): number {
  const selected = values[`q${index}`];
  const other = values[`q${index}_other`];
  const picked = question.multiSelect
    ? Array.isArray(selected)
      ? selected.length
      : 0
    : typeof selected === "string" && selected !== ""
      ? 1
      : 0;
  const custom = question.allowFreeText && typeof other === "string" && other.trim() ? 1 : 0;
  return question.multiSelect ? picked + custom : picked || custom;
}

export function validateInlineQuestionValues(
  questions: readonly Question[],
  values: Readonly<Record<string, Json>>,
): { index: number; message: string } | undefined {
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const count = inlineQuestionAnswerCount(q, i, values);
    if (q.required && count === 0) {
      return { index: i, message: t("请先回答第 {0} 题", i + 1) };
    }
    if (
      q.multiSelect &&
      ((q.minSelections !== undefined && count > 0 && count < q.minSelections) ||
        (q.maxSelections !== undefined && count > q.maxSelections))
    ) {
      return { index: i, message: t("第 {0} 题所选数量不符合要求", i + 1) };
    }
  }
  return undefined;
}

export function buildInlineQuestionSubmitValues(
  questions: readonly Question[],
  values: Readonly<Record<string, Json>>,
): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const key = `q${i}`;
    const otherKey = `${key}_other`;
    const selected = values[key];
    const other = values[otherKey];
    if (q.options.length > 0) {
      if (q.multiSelect) {
        out[key] = Array.isArray(selected)
          ? selected.filter((entry): entry is string => typeof entry === "string")
          : [];
      } else {
        out[key] = typeof selected === "string" ? selected : "";
      }
    }
    if (q.allowFreeText) {
      out[otherKey] = typeof other === "string" ? other : "";
    }
    // Core keeps one answer for a single-select question: the picked option, or the free
    // text when nothing is picked. A note typed next to a pick would be dropped, so send
    // the picked label and the note together as the free-text answer.
    const note = typeof other === "string" ? other.trim() : "";
    const pickedLabel =
      !q.multiSelect && q.allowFreeText && note && typeof selected === "string" && /^\d+$/.test(selected)
        ? q.options[Number(selected)]?.label
        : undefined;
    if (pickedLabel) {
      out[key] = "";
      out[otherKey] = `${pickedLabel}, ${note}`;
    }
  }
  return out;
}

// Older Hosts send these as ordinary Markdown in each option panel. Keep
// authored descriptions and omit only Core's stock instruction in that shape.
const legacyChoiceInstructions = new Set([
  "_点击下方按钮选择此项。_",
  "_Click the button below to choose this option._",
  "_下のボタンをクリックしてこの項目を選択してください。_",
]);

/** Extract markdown/text summary blocks from a pending approval/confirmation card message. */
export function extractCardPromptTexts(message: Message | undefined): {
  title?: string;
  paragraphs: string[];
} {
  if (!message) return { paragraphs: [] };
  const cards = extractPendingCardBlocks(message);
  let title: string | undefined;
  const paragraphs: string[] = [];
  const visit = (elements: readonly CardElement[], choicePanel = false) => {
    for (const el of elements) {
      const text = el.type === "markdown" ? el.text?.trim() : undefined;
      if (text && !(choicePanel && el.layout?.textSize === "notation" && legacyChoiceInstructions.has(text))) {
        paragraphs.push(text);
      }
      if (el.children?.length) visit(el.children, !!legacyChoicePanel(el));
    }
  };
  for (const card of cards) {
    if (!title && card.title?.trim()) title = card.title.trim();
    visit(card.elements);
  }
  return { ...(title ? { title } : {}), paragraphs };
}

export function hasNonEmptyDraftValues(
  values: Readonly<Record<string, Json>> | undefined,
): boolean {
  if (!values) return false;
  return Object.values(values).some(v =>
    typeof v === "string" ? v.trim().length > 0 : Array.isArray(v) ? v.length > 0 : false,
  );
}
