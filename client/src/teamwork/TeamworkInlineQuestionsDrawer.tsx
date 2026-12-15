import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  LoaderCircle,
  Lock,
  RotateCcw,
  Send,
  ShieldCheck,
  WifiOff,
} from "lucide-react";
import { blocksText, type ClientFrame, type Json, type Message } from "../../../src/client-protocol/index.js";
import type {
  TeamworkEdge,
  TeamworkNode,
  TeamworkRun,
} from "../../../src/client-protocol/teamwork.js";
import { Avatar, AvatarProvider } from "../Avatar.js";
import type { HubConnection } from "../connection.js";
import { MessageContent } from "../Content.js";
import { MarkdownText } from "../MarkdownText.js";
import { t, useLocale, type SupportedLocale } from "../i18n.js";
import {
  questionDraftKey,
  questionDraftSchema,
  type QuestionData,
  type QuestionDraft,
} from "../question-draft.js";
import {
  buildInlineCardMessage,
  buildInlineInteractionFrame,
  buildInlineQuestionSubmitValues,
  classifyTeamworkFocusTermination,
  downstreamNodeLabels,
  extractCardPromptTexts,
  inspectTeamworkPendingMessage,
  isOwnerConfirmationQuestion,
  isTeamworkHostOnline,
  loadTeamworkPendingMessage,
  mergeTeamworkPendingCardState,
  selectSupplementaryNoteQuestionIndex,
  submissionGuardKey,
  TeamworkInlineSubmissionGuard,
  unresolvedWaitingNodes,
  validateInlineQuestionValues,
  waitingNodeKind,
  type TeamworkApprovalAction,
  type TeamworkFocusTerminationKind,
  type TeamworkPendingCardCandidate,
  type TeamworkPendingCardState,
  type TeamworkWaitingKind,
  type TeamworkWaitingNode,
} from "./inline-questions.js";

function waitingCueLabel(kind: TeamworkWaitingKind | undefined): string {
  return kind === "question" ? t("等你回答") : kind === "text_reply" ? t("等你回复") : t("待你确认");
}

function formatDownstreamNames(labels: readonly string[], locale: SupportedLocale): string {
  const shown = labels.slice(0, 3);
  const rest = labels.length - shown.length;
  if (locale === "en") {
    const joined = shown.map(name => `"${name}"`).join(", ");
    return rest > 0 ? `${joined} ${t("等 {0} 个节点", labels.length)}` : joined;
  }
  const joined = shown.map(name => `「${name}」`).join("");
  return rest > 0 ? `${joined}${t("等 {0} 个节点", labels.length)}` : joined;
}

function renderInlineEmphasis(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

function createSafeCacheFacade(cache: HubConnection["cache"]): HubConnection["cache"] {
  if (
    typeof cache.questionDraft === "function" &&
    typeof cache.saveQuestionDraft === "function" &&
    typeof cache.outbox === "function"
  ) {
    return cache;
  }
  return new Proxy(cache, {
    get(target, prop) {
      if (prop === "questionDraft" && typeof target.questionDraft !== "function") {
        return async () => undefined;
      }
      if (prop === "saveQuestionDraft" && typeof target.saveQuestionDraft !== "function") {
        return async () => undefined;
      }
      if (prop === "outbox" && typeof target.outbox !== "function") {
        return async () => [];
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

interface GuardedSendContext {
  hostPublicKey: string;
  messageVersion: number;
  onSubmitted: () => void;
  onAlreadyResolved: () => void;
  onError: (message: string) => void;
}

function useGuardedInlineConnection(
  realConnection: HubConnection | undefined,
  guard: TeamworkInlineSubmissionGuard,
  context: GuardedSendContext,
): HubConnection | undefined {
  const contextRef = useRef(context);
  contextRef.current = context;

  return useMemo(() => {
    if (!realConnection) return undefined;
    const safeCache = createSafeCacheFacade(realConnection.cache);
    const guardedSend = async (frame: ClientFrame, ...rest: unknown[]) => {
      if (frame.type !== "interaction.submit") {
        return await (realConnection.send as (...args: unknown[]) => Promise<void>)(frame, ...rest);
      }
      const ctx = contextRef.current;
      const key = submissionGuardKey(
        ctx.hostPublicKey,
        frame.conversationId,
        frame.messageId,
        ctx.messageVersion,
      );
      try {
        await guard.submit({
          key,
          connection: realConnection,
          frame,
          onAlreadyResolved: ctx.onAlreadyResolved,
        });
        ctx.onSubmitted();
      } catch (error) {
        const message = error instanceof Error ? error.message : t("提交失败");
        ctx.onError(message);
        throw error;
      }
    };

    return new Proxy(realConnection, {
      get(target, prop) {
        if (prop === "send") return guardedSend;
        if (prop === "cache") return safeCache;
        if (prop === "outboxRevision") return Reflect.get(target, prop, target) ?? 0;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }, [realConnection, guard]);
}

const connectionIds = new WeakMap<HubConnection, number>();
let nextConnectionId = 1;
function connectionToken(connection: HubConnection | undefined): number {
  if (!connection) return 0;
  let id = connectionIds.get(connection);
  if (!id) {
    id = nextConnectionId++;
    connectionIds.set(connection, id);
  }
  return id;
}

export function useTeamworkWaitingCards(
  waitingNodes: readonly TeamworkWaitingNode[],
  panelOpen: boolean,
) {
  const [cardStates, setCardStates] = useState<Record<string, TeamworkPendingCardState>>({});
  const [reloadNonce, setReloadNonce] = useState(0);
  const [softRefreshNonce, setSoftRefreshNonce] = useState(0);
  const [submissionTick, setSubmissionTick] = useState(0);
  const guardRef = useRef<TeamworkInlineSubmissionGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = new TeamworkInlineSubmissionGuard();
  }
  const submissionGuard = guardRef.current;

  useEffect(() => {
    return submissionGuard.subscribe(() => {
      setSubmissionTick(tick => tick + 1);
    });
  }, [submissionGuard]);

  const waitingNodesRef = useRef(waitingNodes);
  waitingNodesRef.current = waitingNodes;

  const waitingSignature = waitingNodes
    .map(
      item =>
        `${item.key}:${connectionToken(item.host?.connection)}:${item.hostOnline ? 1 : 0}:${item.readOnly ? 1 : 0}`,
    )
    .join("|");

  const retryLoad = useCallback((itemKey: string) => {
    setCardStates(prev => ({ ...prev, [itemKey]: { status: "loading" } }));
    setReloadNonce(n => n + 1);
  }, []);

  const refreshQuietly = useCallback(() => {
    setSoftRefreshNonce(n => n + 1);
  }, []);

  const markResolved = useCallback((itemKey: string) => {
    setCardStates(prev => {
      const existing = prev[itemKey];
      if (existing?.status === "resolved") return prev;
      return {
        ...prev,
        [itemKey]: {
          status: "resolved",
          message: existing && "message" in existing ? existing.message : undefined,
        },
      };
    });
  }, []);

  const resetSubmissions = useCallback(() => {
    submissionGuard.reset();
    setCardStates({});
  }, [submissionGuard]);

  useEffect(() => {
    const items = waitingNodesRef.current;
    const validKeys = new Set(items.map(item => item.key));
    setCardStates(prev => {
      let changed = false;
      const next: Record<string, TeamworkPendingCardState> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (validKeys.has(key)) next[key] = value;
        else changed = true;
      }
      for (const item of items) {
        if (!(item.key in next)) {
          next[item.key] = { status: "loading" };
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    if (items.length === 0) return;

    const controller = new AbortController();
    const httpFetched = new Set<string>();
    const inFlightHttp = new Set<string>();
    const latestHttpSeq = new Map<string, number>();
    let nextHttpSeq = 0;
    const lastLiveState = new Map<string, { online: boolean; readOnly: boolean }>();

    const commitCandidates = (
      updates: readonly (readonly [string, TeamworkPendingCardCandidate])[],
    ) => {
      if (controller.signal.aborted || updates.length === 0) return;
      setCardStates(prev => {
        let changed = false;
        let next = prev;
        for (const [key, candidate] of updates) {
          const prior = prev[key];
          const merged = mergeTeamworkPendingCardState(prior, candidate);
          if (merged !== undefined && merged !== prior) {
            if (!changed) {
              next = { ...prev };
              changed = true;
            }
            next[key] = merged;
          }
        }
        return changed ? next : prev;
      });
    };

    const evaluateItem = async (
      item: TeamworkWaitingNode,
      allowHttpFallback: boolean,
    ): Promise<{ candidate: TeamworkPendingCardCandidate; fetchedViaHttp: boolean }> => {
      if (!item.conversationId) {
        return {
          candidate: { status: "unavailable", reason: "no_conversation" },
          fetchedViaHttp: false,
        };
      }
      const connection = item.host?.connection;
      if (!connection || item.host?.blocked) {
        return {
          candidate: { status: "offline", reason: "offline" },
          fetchedViaHttp: false,
        };
      }
      const liveOnline = isTeamworkHostOnline(item.host);
      const liveReadOnly = !!connection.isReadOnly;
      try {
        const loaded = await loadTeamworkPendingMessage(
          connection,
          item.conversationId,
          item.pendingApproval.messageId,
          { signal: controller.signal, allowHttpFallback },
        );
        if (controller.signal.aborted) {
          return { candidate: { status: "loading" }, fetchedViaHttp: false };
        }
        if (item.pendingApproval.kind === "text_reply" && loaded.message) {
          // A text question has no card. The node stays waiting until its runner resumes it.
          const base = { kind: "text_reply" as const, message: loaded.message, cardMessage: loaded.message, approvalActions: [] };
          return {
            candidate: !liveOnline
              ? { status: "offline", reason: "offline", ...base }
              : liveReadOnly
                ? { status: "offline", reason: "read_only", ...base }
                : { status: "ready", ...base, fromCache: loaded.fromCache },
            fetchedViaHttp: allowHttpFallback && !loaded.fromCache,
          };
        }
        const inspected = inspectTeamworkPendingMessage(loaded.message);
        if (inspected.status === "pending") {
          if (!liveOnline) {
            return {
              candidate: {
                status: "offline",
                reason: "offline",
                kind: inspected.kind,
                message: inspected.message,
                cardMessage: inspected.cardMessage,
                questionData: inspected.questionData,
                questionActionId: inspected.questionActionId,
                approvalActions: inspected.approvalActions,
              },
              fetchedViaHttp: allowHttpFallback && !loaded.fromCache,
            };
          }
          if (liveReadOnly) {
            return {
              candidate: {
                status: "offline",
                reason: "read_only",
                kind: inspected.kind,
                message: inspected.message,
                cardMessage: inspected.cardMessage,
                questionData: inspected.questionData,
                questionActionId: inspected.questionActionId,
                approvalActions: inspected.approvalActions,
              },
              fetchedViaHttp: allowHttpFallback && !loaded.fromCache,
            };
          }
          return {
            candidate: {
              status: "ready",
              kind: inspected.kind,
              message: inspected.message,
              cardMessage: inspected.cardMessage,
              questionData: inspected.questionData,
              questionActionId: inspected.questionActionId,
              approvalActions: inspected.approvalActions,
              fromCache: loaded.fromCache,
            },
            fetchedViaHttp: allowHttpFallback && !loaded.fromCache,
          };
        }
        if (inspected.status === "resolved") {
          return {
            candidate: { status: "resolved", message: inspected.message },
            fetchedViaHttp: allowHttpFallback && !loaded.fromCache,
          };
        }
        if (!allowHttpFallback) {
          return {
            candidate: { status: "cache_miss", liveOnline, liveReadOnly },
            fetchedViaHttp: false,
          };
        }
        if (!liveOnline) {
          return {
            candidate: { status: "offline", reason: "offline" },
            fetchedViaHttp: false,
          };
        }
        return {
          candidate: { status: "unavailable", reason: "not_found" },
          fetchedViaHttp: true,
        };
      } catch {
        if (controller.signal.aborted) {
          return { candidate: { status: "loading" }, fetchedViaHttp: false };
        }
        if (!liveOnline) {
          return {
            candidate: { status: "offline", reason: "offline" },
            fetchedViaHttp: false,
          };
        }
        return {
          candidate: { status: "unavailable", reason: "load_failed" },
          fetchedViaHttp: false,
        };
      }
    };

    const refreshItemHttp = (item: TeamworkWaitingNode): Promise<void> => {
      if (controller.signal.aborted || inFlightHttp.has(item.key)) return Promise.resolve();
      const onlineNow = isTeamworkHostOnline(item.host);
      const readOnlyNow = !!item.host?.connection?.isReadOnly;
      lastLiveState.set(item.key, { online: onlineNow, readOnly: readOnlyNow });
      inFlightHttp.add(item.key);
      const seq = ++nextHttpSeq;
      latestHttpSeq.set(item.key, seq);
      return evaluateItem(item, true)
        .then(({ candidate, fetchedViaHttp }) => {
          if (controller.signal.aborted || latestHttpSeq.get(item.key) !== seq) return;
          if (fetchedViaHttp) httpFetched.add(item.key);
          commitCandidates([[item.key, candidate]]);
        })
        .finally(() => {
          if (latestHttpSeq.get(item.key) === seq) {
            inFlightHttp.delete(item.key);
          }
        });
    };

    const refreshAllHttp = () => {
      for (const item of waitingNodesRef.current) {
        void refreshItemHttp(item);
      }
    };

    const CACHE_COALESCE_MS = 60;
    let cacheRefreshSeq = 0;
    let cacheRunning = false;
    let cacheQueued = false;
    let cacheCooldownTimer: number | undefined;
    let cacheInCooldown = false;

    const runCacheRefresh = async () => {
      if (controller.signal.aborted) return;
      cacheRunning = true;
      cacheQueued = false;
      const mySeq = ++cacheRefreshSeq;
      const currentItems = waitingNodesRef.current;
      const itemsNeedingHttp: TeamworkWaitingNode[] = [];
      try {
        const updates = await Promise.all(
          currentItems.map(async item => {
            const onlineNow = isTeamworkHostOnline(item.host);
            const readOnlyNow = !!item.host?.connection?.isReadOnly;
            const prevLive = lastLiveState.get(item.key);
            const cameOnline = prevLive?.online === false && onlineNow;
            const becameWritable = prevLive?.readOnly === true && !readOnlyNow && onlineNow;
            lastLiveState.set(item.key, { online: onlineNow, readOnly: readOnlyNow });

            const { candidate } = await evaluateItem(item, false);
            if (
              onlineNow &&
              !inFlightHttp.has(item.key) &&
              (cameOnline ||
                becameWritable ||
                (candidate.status === "cache_miss" && !httpFetched.has(item.key)))
            ) {
              itemsNeedingHttp.push(item);
            }
            return [item.key, candidate] as const;
          }),
        );
        if (controller.signal.aborted || mySeq !== cacheRefreshSeq) return;
        commitCandidates(updates);
        for (const item of itemsNeedingHttp) {
          void refreshItemHttp(item);
        }
      } finally {
        cacheRunning = false;
        if (!controller.signal.aborted) {
          cacheInCooldown = true;
          cacheCooldownTimer = window.setTimeout(() => {
            cacheCooldownTimer = undefined;
            cacheInCooldown = false;
            if (cacheQueued && !controller.signal.aborted) {
              void runCacheRefresh();
            }
          }, CACHE_COALESCE_MS);
        }
      }
    };

    const scheduleCacheRefresh = () => {
      if (controller.signal.aborted) return;
      if (cacheRunning || cacheInCooldown) {
        cacheQueued = true;
        return;
      }
      void runCacheRefresh();
    };

    refreshAllHttp();

    const connectionConvIds = new Map<HubConnection, string[]>();
    for (const item of items) {
      const conn = item.host?.connection;
      if (!conn) continue;
      let convIds = connectionConvIds.get(conn);
      if (!convIds) {
        convIds = [];
        connectionConvIds.set(conn, convIds);
      }
      if (item.conversationId && !convIds.includes(item.conversationId)) {
        convIds.push(item.conversationId);
      }
    }

    const readConnectionSnapshot = (
      conn: HubConnection,
      convIds: readonly string[],
    ): string | undefined => {
      const hasConvRev = typeof conn.conversationRevision === "function";
      const hasCacheRev = typeof conn.state?.cacheRevision === "number";
      if (!hasConvRev && !hasCacheRev) return undefined;
      const status = conn.state?.status ?? "";
      const ro = conn.isReadOnly ? "1" : "0";
      const closed = conn.isClosed ? "1" : "0";
      const rev = hasConvRev
        ? convIds.map(id => conn.conversationRevision(id)).join(",")
        : String(conn.state.cacheRevision);
      return `${status}:${ro}:${closed}:${rev}`;
    };

    const unsubscribes = [...connectionConvIds.entries()].map(([conn, convIds]) => {
      let lastSnapshot = readConnectionSnapshot(conn, convIds);
      return conn.subscribe(() => {
        if (controller.signal.aborted) return;
        const nextSnapshot = readConnectionSnapshot(conn, convIds);
        if (nextSnapshot !== undefined && nextSnapshot === lastSnapshot) return;
        lastSnapshot = nextSnapshot;
        scheduleCacheRefresh();
      });
    });

    const timer = panelOpen
      ? window.setInterval(() => {
          if (!controller.signal.aborted) refreshAllHttp();
        }, 2_500)
      : undefined;

    return () => {
      controller.abort();
      unsubscribes.forEach(unsub => unsub());
      if (timer !== undefined) window.clearInterval(timer);
      if (cacheCooldownTimer !== undefined) window.clearTimeout(cacheCooldownTimer);
    };
  }, [waitingSignature, reloadNonce, softRefreshNonce, panelOpen]);

  return {
    cardStates,
    submissionGuard,
    submissionTick,
    retryLoad,
    refreshQuietly,
    markResolved,
    resetSubmissions,
  };
}

function defaultQuestionValues(data: QuestionData): QuestionDraft["values"] {
  return Object.fromEntries(
    data.questions.flatMap((q, i) =>
      q.allowFreeText && q.input?.prefill !== undefined
        ? [[`q${i}_other`, q.input.prefill]]
        : [],
    ),
  );
}

/** The owner's answer to a node paused on a plain-text question: reply as the owner, or continue as is. */
export type TeamworkTextReplyHandler = (item: TeamworkWaitingNode, text?: string) => Promise<void>;

function TextReplyContent({
  item,
  cardState,
  termination,
  onReply,
  draft,
  onDraftChange,
  onMarkResolved,
}: {
  item: TeamworkWaitingNode;
  cardState: TeamworkPendingCardState | undefined;
  termination: TeamworkFocusTerminationKind | undefined;
  onReply?: TeamworkTextReplyHandler;
  draft?: QuestionDraft["values"];
  onDraftChange?: (itemKey: string, values: QuestionDraft["values"]) => void;
  onMarkResolved: (itemKey: string) => void;
}) {
  useLocale();
  const sending = useRef(false);
  const inputId = useId();
  const [text, setText] = useState(() => typeof draft?.text === "string" ? draft.text : "");
  const [busy, setBusy] = useState<"reply" | "continue" | undefined>(undefined);
  const [error, setError] = useState("");
  const message = cardState && "message" in cardState ? cardState.message : undefined;
  const question = (message ? blocksText(message.blocks) : item.pendingApproval.detail ?? "").trim();
  const botName = item.node.botName;
  const offline = !isTeamworkHostOnline(item.host) || (cardState?.status === "offline" && cardState.reason === "offline");
  const readOnly = !offline && (item.readOnly || !!item.host?.connection?.isReadOnly
    || (cardState?.status === "offline" && cardState.reason === "read_only"));
  const locked = !!termination || offline || readOnly || !!busy || !onReply;

  const answer = async (reply: string | undefined) => {
    if (locked || sending.current) return;
    sending.current = true;
    setBusy(reply === undefined ? "continue" : "reply");
    setError("");
    try {
      await onReply!(item, reply);
      onMarkResolved(item.key);
    } catch (cause) {
      setError(cause instanceof Error && cause.message === "teamwork_text_reply_not_waiting"
        ? t("这里暂时无法回复。请打开原对话直接回复，工作流会接着执行。")
        : t("发送失败：{0}", cause instanceof Error ? cause.message : t("提交失败")));
    } finally {
      sending.current = false;
      setBusy(undefined);
    }
  };

  if (!termination && cardState?.status === "resolved") {
    return (
      <div className="teamwork-focus-body">
        <div className="teamwork-waiting-notice is-resolved" role="status">
          <CheckCircle2 size={16} aria-hidden="true" />
          <div>
            <strong>{t("已处理")}</strong>
            <p>{t("这一步收到了你的处理，工作流将继续执行。")}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="teamwork-focus-body">
        {(offline || readOnly) && (
          <div className="teamwork-waiting-notice is-offline" role="status">
            <WifiOff size={15} aria-hidden="true" />
            <div>
              <strong>{readOnly ? t("只读模式") : t("主机离线")}</strong>
              <p>
                {readOnly
                  ? t("当前主机为只读模式，无法提交回答。")
                  : t("主机「{0}」当前离线，恢复连接后即可提交回答。", item.node.hostName)}
              </p>
            </div>
          </div>
        )}
        <div className="teamwork-focus-text-reply">
          <div className="teamwork-focus-text-question">
            <span className="teamwork-focus-text-question-label">{t("{0} 的最后回复", botName)}</span>
            {question
              ? <div className="teamwork-focus-text-question-body"><MarkdownText text={question} reply /></div>
              : <LoaderCircle size={15} className="spin" aria-hidden="true" />}
          </div>
          <textarea
            id={inputId}
            className="teamwork-focus-note-input"
            rows={2}
            value={text}
            readOnly={!!termination}
            disabled={locked && !termination}
            aria-label={t("回复 {0}", botName)}
            placeholder={t("回复 {0}…", botName)}
            onChange={event => {
              setError("");
              setText(event.target.value);
              onDraftChange?.(item.key, { text: event.target.value });
            }}
            onKeyDown={event => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && text.trim()) {
                event.preventDefault();
                void answer(text.trim());
              }
            }}
          />
          {error && <p className="teamwork-focus-error" role="alert">{error}</p>}
        </div>
      </div>
      <footer className="teamwork-focus-footer">
        <div className="teamwork-focus-trust">
          <ShieldCheck size={14} aria-hidden="true" />
          <span className="teamwork-focus-trust-desktop">{t("以你的本人身份发到原对话")}</span>
          <span className="teamwork-focus-trust-mobile">{t("以你本人身份回复")}</span>
        </div>
        <div className="teamwork-focus-text-actions">
          <button
            type="button"
            className="teamwork-btn teamwork-focus-continue-btn"
            disabled={locked}
            title={t("把这条回复当作这一步的结果，交给下游")}
            onClick={() => void answer(undefined)}
          >
            {busy === "continue" && <LoaderCircle size={13} className="spin" aria-hidden="true" />}
            <span>{t("不用回，直接继续")}</span>
          </button>
          <button
            type="button"
            className="teamwork-focus-submit-btn"
            disabled={locked || !text.trim()}
            onClick={() => void answer(text.trim())}
          >
            {busy === "reply"
              ? <LoaderCircle size={14} className="spin" aria-hidden="true" />
              : <Send size={13} aria-hidden="true" />}
            <span>{t("回复并继续")}</span>
          </button>
        </div>
      </footer>
    </>
  );
}

function FocusCardContent({
  item,
  cardState,
  submissionGuard,
  submissionTick,
  termination,
  transitionNotice,
  nextActiveItem,
  externalDraft,
  onDraftChange,
  onSelectNode,
  onOpenConversation,
  onRetryLoad,
  onMarkResolved,
  onAfterSubmit,
}: {
  item: TeamworkWaitingNode;
  cardState: TeamworkPendingCardState | undefined;
  submissionGuard: TeamworkInlineSubmissionGuard;
  submissionTick: number;
  termination: TeamworkFocusTerminationKind | undefined;
  transitionNotice: string;
  nextActiveItem: TeamworkWaitingNode | undefined;
  externalDraft: QuestionDraft["values"] | undefined;
  onDraftChange?: (itemKey: string, values: QuestionDraft["values"]) => void;
  onSelectNode: (nodeId: string) => void;
  onOpenConversation?: (hostId: string, conversationId: string) => void;
  onRetryLoad: (itemKey: string) => void;
  onMarkResolved: (itemKey: string) => void;
  onAfterSubmit: () => void;
}) {
  useLocale();
  const fieldPrefix = useId();
  const [submitError, setSubmitError] = useState("");
  const [outboxBusy, setOutboxBusy] = useState(false);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<TeamworkApprovalAction | undefined>(
    undefined,
  );
  const message: Message | undefined =
    cardState && "message" in cardState ? cardState.message : undefined;
  const messageVersion = message?.version ?? 1;

  const questionData: QuestionData | undefined =
    cardState && (cardState.status === "ready" || cardState.status === "offline")
      ? cardState.questionData
      : undefined;
  const questionActionId: string | undefined =
    cardState && (cardState.status === "ready" || cardState.status === "offline")
      ? cardState.questionActionId
      : undefined;
  const approvalActions: TeamworkApprovalAction[] =
    cardState && (cardState.status === "ready" || cardState.status === "offline")
      ? (cardState.approvalActions ?? [])
      : [];

  const [localValues, setLocalValues] = useState<QuestionDraft["values"]>(() => {
    const base = questionData ? defaultQuestionValues(questionData) : {};
    return { ...base, ...(externalDraft ?? {}) };
  });

  // Keep localValues synced when questionData arrives after loading or externalDraft updates.
  const draftStorageKey =
    questionData && message ? questionDraftKey(message.id, questionData) : undefined;
  const editedDraftKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!questionData) return;
    const base = defaultQuestionValues(questionData);
    setLocalValues(prev => {
      let changed = false;
      const merged: QuestionDraft["values"] = { ...prev };
      for (const [k, v] of Object.entries({ ...base, ...(externalDraft ?? {}) })) {
        if (!(k in merged)) {
          merged[k] = v;
          changed = true;
        }
      }
      return changed ? merged : prev;
    });
  }, [questionData, externalDraft]);

  useEffect(() => {
    const conn = item.host?.connection;
    if (!conn || !draftStorageKey || !message || !questionData) return;
    // A prefilled field is not an edit. An explicit clear is, even if the
    // resulting value is empty. Never let a slow cache read undo it.
    if (externalDraft || editedDraftKeyRef.current === draftStorageKey) return;
    if (typeof conn.cache?.questionDraft !== "function") return;
    let active = true;
    void conn.cache
      .questionDraft(message.id, draftStorageKey, conn.identity)
      .then(saved => {
        if (!active || !saved || editedDraftKeyRef.current === draftStorageKey) return;
        const next = { ...defaultQuestionValues(questionData), ...saved.values };
        setLocalValues(next);
        onDraftChange?.(item.key, next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [item.host?.connection, item.key, draftStorageKey, message, questionData, externalDraft, onDraftChange]);

  const guardKey = item.conversationId
    ? submissionGuardKey(
        item.node.hostPublicKey,
        item.conversationId,
        item.pendingApproval.messageId,
        messageVersion,
      )
    : "";

  // Re-read submission status whenever submissionTick advances.
  void submissionTick;
  const submissionRecord = guardKey
    ? submissionGuard.record(guardKey)
    : { status: "idle" as const };
  const submissionStatus = submissionRecord.status;

  useEffect(() => {
    setSubmitError("");
    setPendingConfirmAction(undefined);
  }, [item.key, messageVersion]);

  useEffect(() => {
    const connection = item.host?.connection;
    if (!connection || !item.conversationId || !guardKey) return;
    if (cardState?.status === "resolved") return;
    let active = true;
    let lastOutboxRev = connection.outboxRevision;
    const syncOutbox = () => {
      if (typeof connection.cache?.outbox !== "function") return;
      void connection.cache
        .outbox()
        .then(entries => {
          if (!active) return;
          submissionGuard.reconcileOutbox(guardKey, {
            conversationId: item.conversationId!,
            messageId: item.pendingApproval.messageId,
            entries,
          });
        })
        .catch(() => undefined);
    };
    syncOutbox();
    const unsubConn =
      typeof connection.subscribe === "function"
        ? connection.subscribe(() => {
            const nextRev = connection.outboxRevision;
            if (nextRev !== undefined && nextRev === lastOutboxRev) return;
            lastOutboxRev = nextRev;
            syncOutbox();
          })
        : undefined;
    const unsubSettlement =
      typeof connection.subscribeOutboxSettlement === "function"
        ? connection.subscribeOutboxSettlement(receipt => {
            if (!active) return;
            if (
              receipt.entry.frame.type === "interaction.submit" &&
              receipt.entry.frame.conversationId === item.conversationId &&
              receipt.entry.frame.messageId === item.pendingApproval.messageId &&
              !receipt.messageAccepted &&
              !!receipt.entry.error
            ) {
              submissionGuard.clear(guardKey);
            }
          })
        : undefined;
    return () => {
      active = false;
      unsubConn?.();
      unsubSettlement?.();
    };
  }, [
    item.host?.connection,
    item.conversationId,
    item.pendingApproval.messageId,
    guardKey,
    cardState?.status,
    submissionGuard,
  ]);

  const guardedConnection = useGuardedInlineConnection(item.host?.connection, submissionGuard, {
    hostPublicKey: item.node.hostPublicKey,
    messageVersion,
    onSubmitted: () => {
      setSubmitError("");
      onAfterSubmit();
    },
    onAlreadyResolved: () => {
      setSubmitError("");
      onMarkResolved(item.key);
    },
    onError: msg => setSubmitError(msg),
  });

  const liveOnline = isTeamworkHostOnline(item.host);
  const liveReadOnly = !!item.host?.connection?.isReadOnly;
  const isOfflineHost =
    !liveOnline || (cardState?.status === "offline" && cardState.reason === "offline");
  const isReadOnlyHost =
    !isOfflineHost &&
    (liveReadOnly ||
      item.readOnly ||
      (cardState?.status === "offline" && cardState.reason === "read_only"));
  const isSubmitting = submissionStatus === "submitting";
  const isSubmitted = submissionStatus === "submitted";
  const isFailed = submissionStatus === "failed";
  const isTerminated = !!termination;
  const controlsLocked =
    isTerminated || isOfflineHost || isReadOnlyHost || isSubmitting || isSubmitted || isFailed;

  const updateFieldValue = useCallback(
    (fieldName: string, nextValue: string | string[]) => {
      if (controlsLocked) return;
      setSubmitError("");
      editedDraftKeyRef.current = draftStorageKey;
      // Publish and persist drafts from the input event. A React state updater
      // can run during render and must not update the parent or write storage.
      const parsed = questionDraftSchema.shape.values.safeParse({
        ...localValues,
        [fieldName]: nextValue,
      });
      if (!parsed.success) return;
      const next = parsed.data;
      setLocalValues(next);
      onDraftChange?.(item.key, next);
      const conn = item.host?.connection;
      if (conn && draftStorageKey && message && typeof conn.cache?.saveQuestionDraft === "function") {
        void conn.cache
          .saveQuestionDraft(message.id, draftStorageKey, { values: next, step: 0 }, conn.identity)
          .catch(() => undefined);
      }
    },
    [controlsLocked, draftStorageKey, item.host?.connection, item.key, localValues, message, onDraftChange],
  );

  const submitInteraction = useCallback(
    async (actionId: string, values: Record<string, Json>) => {
      if (isTerminated) return;
      const connection = item.host?.connection;
      if (!connection || !item.conversationId || !guardKey) return;
      setSubmitError("");
      const frame = buildInlineInteractionFrame({
        conversationId: item.conversationId,
        messageId: item.pendingApproval.messageId,
        actionId,
        values,
      });
      try {
        await submissionGuard.submit({
          key: guardKey,
          connection,
          frame,
          onAlreadyResolved: () => {
            setSubmitError("");
            onMarkResolved(item.key);
          },
        });
        setSubmitError("");
        onAfterSubmit();
      } catch (error) {
        const msg = error instanceof Error ? error.message : t("提交失败");
        setSubmitError(msg);
      }
    },
    [
      guardKey,
      isTerminated,
      item.conversationId,
      item.host?.connection,
      item.key,
      item.pendingApproval.messageId,
      onAfterSubmit,
      onMarkResolved,
      submissionGuard,
    ],
  );

  const handleSubmitQuestions = useCallback(async () => {
    if (!questionData || !questionActionId || controlsLocked) return;
    const problem = validateInlineQuestionValues(questionData.questions, localValues);
    if (problem) {
      setSubmitError(problem.message);
      return;
    }
    const payload = buildInlineQuestionSubmitValues(questionData.questions, localValues);
    await submitInteraction(questionActionId, payload);
  }, [controlsLocked, localValues, questionActionId, questionData, submitInteraction]);

  const handleApprovalClick = useCallback(
    (action: TeamworkApprovalAction) => {
      if (controlsLocked || action.disabled) return;
      if (action.confirm && pendingConfirmAction?.actionId !== action.actionId) {
        setPendingConfirmAction(action);
        return;
      }
      setPendingConfirmAction(undefined);
      void submitInteraction(action.actionId, {});
    },
    [controlsLocked, pendingConfirmAction?.actionId, submitInteraction],
  );

  const terminationBanner = isTerminated ? (
    <div
      className={`teamwork-waiting-notice ${
        termination === "stopped" ? "is-terminated-stopped" : "is-terminated-failed"
      }`}
      role="alert"
    >
      <AlertCircle size={15} aria-hidden="true" />
      <div>
        <strong>{termination === "stopped" ? t("运行已停止") : t("运行失败")}</strong>
        <p>
          {termination === "stopped"
            ? t("本次运行已停止，答案未提交，你填写的内容已保留")
            : t("本次运行失败，答案未提交，你填写的内容已保留")}
        </p>
      </div>
    </div>
  ) : null;

  if (!isTerminated && (!cardState || cardState.status === "loading")) {
    return (
      <div className="teamwork-focus-body">
        {transitionNotice && (
          <div className="teamwork-waiting-notice is-resolved" role="status">
            <CheckCircle2 size={15} aria-hidden="true" />
            <span>{transitionNotice}</span>
          </div>
        )}
        <div className="teamwork-waiting-state" role="status">
          <LoaderCircle size={16} className="spin" aria-hidden="true" />
          <span>{t("正在加载提问卡片…")}</span>
        </div>
      </div>
    );
  }

  if (!isTerminated && cardState?.status === "resolved") {
    return (
      <div className="teamwork-focus-body">
        <div className="teamwork-waiting-notice is-resolved" role="status">
          <CheckCircle2 size={16} aria-hidden="true" />
          <div>
            <strong>{t("已处理")}</strong>
            <p>{t("该节点的提问已处理，工作流将继续执行。")}</p>
          </div>
        </div>
        {nextActiveItem && (
          <button
            type="button"
            className="teamwork-btn is-primary teamwork-waiting-next-btn"
            onClick={() => onSelectNode(nextActiveItem.node.id)}
          >
            <span>
              {t(
                "处理下一个节点：{0}",
                nextActiveItem.node.conversationTitle || nextActiveItem.node.botName,
              )}
            </span>
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  if (!isTerminated && cardState?.status === "unavailable") {
    return (
      <div className="teamwork-focus-body">
        <div className="teamwork-waiting-fallback">
          {(item.pendingApproval.title || item.pendingApproval.detail) && (
            <div className="teamwork-waiting-preview">
              {item.pendingApproval.title && <strong>{item.pendingApproval.title}</strong>}
              {item.pendingApproval.detail && <p>{item.pendingApproval.detail}</p>}
            </div>
          )}
          <p className="teamwork-waiting-fallback-note" role="status">
            {onOpenConversation ? t("暂时无法在此加载完整提问卡片，可重试或打开原对话处理。") : t("暂时无法读取提问，请重试。")}
          </p>
          <div className="teamwork-waiting-fallback-actions">
            <button
              type="button"
              className="teamwork-btn"
              onClick={() => onRetryLoad(item.key)}
            >
              <RotateCcw size={13} aria-hidden="true" />
              {t("重试")}
            </button>
            {item.conversationId && onOpenConversation && (
              <button
                type="button"
                className="teamwork-btn"
                onClick={() => onOpenConversation(item.node.hostId, item.conversationId!)}
              >
                <ExternalLink size={13} aria-hidden="true" />
                {t("打开原对话")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const promptInfo = extractCardPromptTexts(message);
  const cardTitle = promptInfo.title || item.pendingApproval.title;
  const noteTargetIndex = questionData
    ? selectSupplementaryNoteQuestionIndex(questionData.questions, cardTitle)
    : undefined;
  const noteTargetQuestion =
    noteTargetIndex !== undefined && questionData
      ? questionData.questions[noteTargetIndex]
      : undefined;
  const noteFieldName = noteTargetIndex !== undefined ? `q${noteTargetIndex}_other` : undefined;
  const noteValue =
    noteFieldName && typeof localValues[noteFieldName] === "string"
      ? String(localValues[noteFieldName])
      : "";

  const isQuestionForm = !!questionData && !!questionActionId;
  const isApprovalCard = !isQuestionForm && approvalActions.length > 0;
  const hasChoiceActions = isApprovalCard && approvalActions.some(action => action.choice);
  const fallbackMessage =
    !isQuestionForm && !isApprovalCard && message && guardedConnection
      ? buildInlineCardMessage(message, { disabled: controlsLocked })
      : undefined;

  return (
    <>
      <div className="teamwork-focus-body">
        {terminationBanner}

        {!isTerminated && transitionNotice && (
          <div className="teamwork-waiting-notice is-resolved" role="status">
            <CheckCircle2 size={15} aria-hidden="true" />
            <span>{transitionNotice}</span>
          </div>
        )}

        {!isTerminated && (isOfflineHost || isReadOnlyHost) && (
          <div className="teamwork-waiting-notice is-offline" role="status">
            {isReadOnlyHost ? (
              <Lock size={15} aria-hidden="true" />
            ) : (
              <WifiOff size={15} aria-hidden="true" />
            )}
            <div>
              <strong>{isReadOnlyHost ? t("只读模式") : t("主机离线")}</strong>
              <p>
                {isReadOnlyHost
                  ? t("当前主机为只读模式，无法提交回答。")
                  : t("主机「{0}」当前离线，恢复连接后即可提交回答。", item.node.hostName)}
              </p>
            </div>
          </div>
        )}

        {!isTerminated && (isSubmitting || isSubmitted) && !isOfflineHost && !isReadOnlyHost && (
          <div className="teamwork-waiting-notice is-submitted" role="status">
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
            <span>{t("已提交，正在等待节点继续执行…")}</span>
          </div>
        )}

        {!isTerminated && isFailed && (
          <div className="teamwork-waiting-notice is-failed" role="alert">
            <AlertCircle size={15} aria-hidden="true" />
            <div className="teamwork-waiting-notice-body">
              <span>
                {submissionRecord.expired
                  ? t("此卡片操作已失效，请查看最新卡片。")
                  : t("发送失败：{0}", submissionRecord.error || t("提交失败"))}
              </span>
              {submissionRecord.clientActionId &&
                (typeof item.host?.connection?.retryFailed === "function" ||
                  typeof item.host?.connection?.discardFailed === "function") && (
                  <div className="teamwork-waiting-notice-actions">
                    {!submissionRecord.expired &&
                      typeof item.host?.connection?.retryFailed === "function" && (
                        <button
                          type="button"
                          className="teamwork-btn"
                          disabled={outboxBusy || isOfflineHost || isReadOnlyHost}
                          onClick={() => {
                            const conn = item.host?.connection;
                            const actionId = submissionRecord.clientActionId;
                            if (!conn || !actionId) return;
                            setOutboxBusy(true);
                            setSubmitError("");
                            void conn
                              .retryFailed(actionId)
                              .catch(error => {
                                setSubmitError(
                                  error instanceof Error ? error.message : t("提交失败"),
                                );
                              })
                              .finally(() => setOutboxBusy(false));
                          }}
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                          {t("重试")}
                        </button>
                      )}
                    {typeof item.host?.connection?.discardFailed === "function" && (
                      <button
                        type="button"
                        className="teamwork-btn"
                        disabled={outboxBusy}
                        onClick={() => {
                          const conn = item.host?.connection;
                          const actionId = submissionRecord.clientActionId;
                          if (!conn || !actionId) return;
                          const wasExpired = !!submissionRecord.expired;
                          setOutboxBusy(true);
                          setSubmitError("");
                          void conn
                            .discardFailed(actionId)
                            .then(() => {
                              submissionGuard.clear(guardKey);
                              if (wasExpired) onAfterSubmit();
                            })
                            .catch(error => {
                              setSubmitError(
                                error instanceof Error ? error.message : t("提交失败"),
                              );
                            })
                            .finally(() => setOutboxBusy(false));
                        }}
                      >
                        {t("移除待发送项")}
                      </button>
                    )}
                  </div>
                )}
            </div>
          </div>
        )}

        {submitError && (
          <p className="teamwork-focus-error" role="alert">
            {submitError}
          </p>
        )}

        {isQuestionForm && questionData && (
          <div className="teamwork-focus-form">
            {questionData.notice && (
              <p className="teamwork-focus-error" role="alert">
                {questionData.notice}
              </p>
            )}
            <div
              className={`teamwork-focus-questions${
                questionData.questions.length >= 2 ? " is-two-col" : ""
              }`}
            >
              {questionData.questions.map((q, qIdx) => {
                const fieldName = `q${qIdx}`;
                const otherName = `${fieldName}_other`;
                const current = localValues[fieldName];
                const freeTextValue =
                  typeof localValues[otherName] === "string" ? String(localValues[otherName]) : "";
                const isConfirm = isOwnerConfirmationQuestion(q, cardTitle);
                const headingId = `${fieldPrefix}-q-${qIdx}`;

                return (
                  <fieldset
                    key={qIdx}
                    className={`teamwork-focus-q${isConfirm ? " is-owner-confirm" : ""}`}
                    aria-labelledby={headingId}
                  >
                    <div className="teamwork-focus-q-head" id={headingId}>
                      <span className="teamwork-focus-q-title">
                        {`${qIdx + 1}. ${q.question}`}
                      </span>
                      {isConfirm ? (
                        <span className="teamwork-focus-q-badge is-owner-confirm">
                          {t("本人确认 · 永不代答")}
                        </span>
                      ) : q.options.length > 0 ? (
                        <span className="teamwork-focus-q-badge">
                          {q.multiSelect ? t("多选") : t("单选")}
                        </span>
                      ) : null}
                    </div>

                    {q.options.length > 0 && (
                      <div className="teamwork-focus-options">
                        {q.options.map((option, optIdx) => {
                          const optValue = String(optIdx);
                          const selected = q.multiSelect
                            ? Array.isArray(current) && current.includes(optValue)
                            : current === optValue;
                          return (
                            <div key={optIdx} className="teamwork-focus-option-wrap">
                              <label
                                className={`teamwork-focus-option${selected ? " is-selected" : ""}${
                                  controlsLocked ? " is-disabled" : ""
                                }`}
                                title={option.description}
                              >
                                <input
                                  type={q.multiSelect ? "checkbox" : "radio"}
                                  name={`${fieldPrefix}-${fieldName}`}
                                  checked={selected}
                                  disabled={controlsLocked}
                                  onChange={() => {
                                    if (q.multiSelect) {
                                      const arr = Array.isArray(current) ? current : [];
                                      updateFieldValue(
                                        fieldName,
                                        selected
                                          ? arr.filter(v => v !== optValue)
                                          : [...arr, optValue],
                                      );
                                    } else {
                                      updateFieldValue(fieldName, optValue);
                                    }
                                  }}
                                />
                                <span
                                  className={`teamwork-focus-option-indicator${
                                    q.multiSelect ? " is-checkbox" : " is-radio"
                                  }`}
                                  aria-hidden="true"
                                >
                                  {selected && q.multiSelect ? <Check size={10} strokeWidth={3} /> : null}
                                </span>
                                <span className="teamwork-focus-option-label">{option.label}</span>
                              </label>
                              {option.preview && (
                                <details className="teamwork-focus-option-preview">
                                  <summary>{t("查看选项预览")}</summary>
                                  <pre>{option.preview}</pre>
                                </details>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {q.options.length === 0 && q.allowFreeText && (
                      <textarea
                        className="teamwork-focus-note-input"
                        name={otherName}
                        rows={q.input?.kind === "multiline" ? 3 : 2}
                        maxLength={16000}
                        value={freeTextValue}
                        readOnly={isTerminated}
                        disabled={controlsLocked && !isTerminated}
                        placeholder={q.input?.placeholder ?? t("填写你的回答")}
                        onChange={event => updateFieldValue(otherName, event.target.value)}
                      />
                    )}
                  </fieldset>
                );
              })}
            </div>

            {noteFieldName && noteTargetQuestion && (
              <textarea
                className="teamwork-focus-note-input"
                name={noteFieldName}
                rows={1}
                maxLength={16000}
                aria-label={t("补充说明")}
                value={noteValue}
                readOnly={isTerminated}
                disabled={controlsLocked && !isTerminated}
                placeholder={
                  noteTargetQuestion.input?.placeholder ??
                  t("补充说明（可选，例如补充偏好、限制条件或自定义答案…）")
                }
                onChange={event => updateFieldValue(noteFieldName, event.target.value)}
              />
            )}
          </div>
        )}

        {isApprovalCard && (
          <div className="teamwork-focus-approval-box">
            <div className="teamwork-focus-q-head">
              <strong className="teamwork-focus-approval-title">
                {cardTitle || t("待你确认")}
              </strong>
              <span className="teamwork-focus-q-badge is-owner-confirm">
                {t("本人确认 · 永不代答")}
              </span>
            </div>
            {promptInfo.paragraphs.length > 0 ? (
              <div className="teamwork-focus-approval-copy">
                {promptInfo.paragraphs.map((paragraph, idx) => (
                  <p key={idx}>{renderInlineEmphasis(paragraph)}</p>
                ))}
              </div>
            ) : (
              item.pendingApproval.detail && (
                <p className="teamwork-focus-approval-copy">{item.pendingApproval.detail}</p>
              )
            )}
            {pendingConfirmAction?.confirm && (
              <div className="teamwork-waiting-notice is-offline" role="alert">
                <AlertCircle size={15} aria-hidden="true" />
                <div className="teamwork-waiting-notice-body">
                  {pendingConfirmAction.confirm.title && (
                    <strong>{pendingConfirmAction.confirm.title}</strong>
                  )}
                  {pendingConfirmAction.confirm.text && (
                    <p>{pendingConfirmAction.confirm.text}</p>
                  )}
                  <div className="teamwork-waiting-notice-actions">
                    <button
                      type="button"
                      className="teamwork-btn is-primary"
                      disabled={controlsLocked}
                      onClick={() => handleApprovalClick(pendingConfirmAction)}
                    >
                      {t("确认")}
                    </button>
                    <button
                      type="button"
                      className="teamwork-btn"
                      onClick={() => setPendingConfirmAction(undefined)}
                    >
                      {t("取消")}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {!isQuestionForm && !isApprovalCard && fallbackMessage && guardedConnection && (
          <div className={`teamwork-waiting-card-surface${controlsLocked ? " is-disabled" : ""}`}>
            <MessageContent
              key={item.key}
              message={fallbackMessage}
              connection={guardedConnection}
            />
          </div>
        )}

        {!isQuestionForm && !isApprovalCard && !fallbackMessage && (
          (item.pendingApproval.title || item.pendingApproval.detail) && (
            <div className="teamwork-waiting-preview">
              {item.pendingApproval.title && <strong>{item.pendingApproval.title}</strong>}
              {item.pendingApproval.detail && <p>{item.pendingApproval.detail}</p>}
            </div>
          )
        )}
      </div>

      {(isQuestionForm || isApprovalCard) && (
        <footer className={`teamwork-focus-footer${hasChoiceActions ? " has-choice-actions" : ""}`}>
          <div className="teamwork-focus-trust">
            <ShieldCheck size={14} aria-hidden="true" />
            <span className="teamwork-focus-trust-desktop">
              {t("以你的本人身份记入原对话，提交后继续下游节点")}
            </span>
            <span className="teamwork-focus-trust-mobile">
              {t("以你本人身份提交并继续")}
            </span>
          </div>

          {isQuestionForm ? (
            <button
              type="button"
              className="teamwork-focus-submit-btn"
              disabled={controlsLocked}
              onClick={() => {
                void handleSubmitQuestions();
              }}
            >
              {isSubmitting ? (
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
              ) : (
                <Send size={13} aria-hidden="true" />
              )}
              <span>{t("提交并继续")}</span>
            </button>
          ) : (
            <div className="teamwork-focus-approval-actions">
              {approvalActions.map(action => {
                const styleClass =
                  action.style === "danger"
                    ? "is-danger"
                    : action.style === "primary"
                      ? "is-primary"
                      : "";
                return (
                  <button
                    key={action.actionId}
                    type="button"
                    className={`teamwork-focus-action-btn ${styleClass}${action.choice ? " is-choice" : ""}`}
                    disabled={controlsLocked || !!action.disabled}
                    onClick={() => handleApprovalClick(action)}
                  >
                    {action.label}
                  </button>
                );
              })}
            </div>
          )}
        </footer>
      )}
    </>
  );
}

export interface TeamworkFrozenFocusSession {
  runId: string;
  item: TeamworkWaitingNode;
  cardState: TeamworkPendingCardState | undefined;
  termination: TeamworkFocusTerminationKind;
}

export function TeamworkInlineQuestionsDrawer({
  questionsOnly = false,
  waitingNodes,
  cardStates,
  submissionGuard,
  submissionTick,
  focusedNodeId,
  transitionNotice,
  nodes = [],
  edges = [],
  activeRun,
  frozenSession,
  drafts,
  onDraftChange,
  onSelectNode,
  onOpenConversation,
  onRetryLoad,
  onRefreshAfterSubmit,
  onMarkResolved,
  onTextReply,
  onClose,
}: {
  questionsOnly?: boolean;
  waitingNodes: readonly TeamworkWaitingNode[];
  cardStates: Readonly<Record<string, TeamworkPendingCardState>>;
  submissionGuard: TeamworkInlineSubmissionGuard;
  submissionTick: number;
  focusedNodeId: string | undefined;
  transitionNotice: string;
  nodes?: readonly TeamworkNode[];
  edges?: readonly TeamworkEdge[];
  activeRun?: TeamworkRun;
  frozenSession?: TeamworkFrozenFocusSession;
  drafts?: Readonly<Record<string, QuestionDraft["values"]>>;
  onDraftChange?: (itemKey: string, values: QuestionDraft["values"]) => void;
  onSelectNode: (nodeId: string) => void;
  onOpenConversation: (hostId: string, conversationId: string) => void;
  onRetryLoad: (itemKey: string) => void;
  onRefreshAfterSubmit: () => void;
  onMarkResolved: (itemKey: string) => void;
  onTextReply?: TeamworkTextReplyHandler;
  onClose: () => void;
}) {
  const locale = useLocale();
  const activeItems = useMemo(
    () => unresolvedWaitingNodes(waitingNodes, cardStates),
    [waitingNodes, cardStates],
  );

  const liveFocused =
    waitingNodes.find(item => item.node.id === focusedNodeId) ??
    activeItems[0] ??
    waitingNodes[0];

  const liveTermination = activeRun
    ? classifyTeamworkFocusTermination(activeRun, liveFocused?.node.id ?? focusedNodeId)
    : undefined;
  const termination = frozenSession?.termination ?? liveTermination;

  const focused = frozenSession?.item ?? liveFocused;
  const focusedState = frozenSession ? frozenSession.cardState : liveFocused ? cardStates[liveFocused.key] : undefined;
  const focusedOfflineHost =
    !!focused &&
    (!isTeamworkHostOnline(focused.host) ||
      (focusedState?.status === "offline" && focusedState.reason === "offline"));
  const focusedReadOnlyHost =
    !!focused &&
    !focusedOfflineHost &&
    (focused.readOnly ||
      !!focused.host?.connection?.isReadOnly ||
      (focusedState?.status === "offline" && focusedState.reason === "read_only"));
  const questionCount =
    focusedState && (focusedState.status === "ready" || focusedState.status === "offline")
      ? focusedState.questionData?.questions.length
      : undefined;

  const nextActiveItem =
    focused && !termination
      ? activeItems.find(item => item.node.id !== focused.node.id)
      : undefined;

  const downstreamNames = useMemo(
    () => (focused ? downstreamNodeLabels(focused.node.id, nodes, edges) : []),
    [focused, nodes, edges],
  );

  const nodeLabel = focused
    ? focused.node.conversationTitle || focused.node.botName
    : "";
  const hostName = focused?.node.hostName ?? "";

  const textReply = focused?.pendingApproval.kind === "text_reply";
  const desktopTitle =
    focused && textReply
      ? t("{0} ({1}) 在等你回复", nodeLabel, hostName)
      : focused && questionCount && questionCount > 0
      ? t("{0} ({1}) 正在等你回答 · 共 {2} 题", nodeLabel, hostName, questionCount)
      : focused
        ? t("{0} ({1}) 等待你确认", nodeLabel, hostName)
        : t("待你处理");

  const mobileTitle =
    focused && textReply
      ? t("{0} · 等你回复", nodeLabel)
      : focused && questionCount && questionCount > 0
      ? t("{0} · 等你回答（{1} 题）", nodeLabel, questionCount)
      : focused
        ? t("{0} · 待你确认", nodeLabel)
        : t("待你处理");

  const desktopSubtitle = textReply
    ? t("Bot 用文字问了你一句；你回复后这一步接着做，做完再交给下游")
    : downstreamNames.length > 0
      ? t("下游{0}已暂停，等待你提交后自动继续", formatDownstreamNames(downstreamNames, locale))
      : t("当前节点已暂停，等待你提交后自动继续");

  const mobileSubtitle = textReply
    ? t("你回复后这一步接着做")
    : downstreamNames.length > 0
      ? t("提交后自动交接给{0}", formatDownstreamNames(questionsOnly ? downstreamNames : downstreamNames.slice(0, 1), locale))
      : t("当前节点已暂停，等待你提交后自动继续");

  return (
    <section
      className={`teamwork-focus-card${termination ? ` is-${termination}` : ""}`}
      role="region"
      aria-label={t("待你处理的节点")}
      data-testid="teamwork-focus-card"
    >
      <div className="teamwork-focus-sheet-handle" aria-hidden="true" />

      {waitingNodes.length > 1 && (
        <div
          className="teamwork-focus-tabs"
          role="tablist"
          aria-label={t("等待中的节点")}
        >
          {waitingNodes.map(item => {
            const state = cardStates[item.key];
            const kind = waitingNodeKind(item, state);
            const resolved = state?.status === "resolved";
            const isOfflineHost =
              !isTeamworkHostOnline(item.host) ||
              (state?.status === "offline" && state.reason === "offline");
            const isReadOnlyHost =
              !isOfflineHost &&
              (item.readOnly ||
                !!item.host?.connection?.isReadOnly ||
                (state?.status === "offline" && state.reason === "read_only"));
            const selected = focused?.node.id === item.node.id;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`teamwork-focus-tab${selected ? " is-active" : ""}${
                  resolved ? " is-resolved" : ""
                }${isOfflineHost ? " is-offline" : ""}`}
                onClick={() => onSelectNode(item.node.id)}
              >
                <span className="teamwork-waiting-dot" aria-hidden="true" />
                <strong>{item.node.conversationTitle || item.node.botName}</strong>
                <small>
                  {item.node.hostName} ·{" "}
                  {resolved
                    ? t("已处理")
                    : isOfflineHost
                      ? t("已断开")
                      : isReadOnlyHost
                        ? t("只读模式")
                        : waitingCueLabel(kind)}
                </small>
              </button>
            );
          })}
        </div>
      )}

      {focused ? (
        <>
          <header className="teamwork-focus-header">
            <div className="teamwork-focus-identity">
              <div className="teamwork-focus-avatar" aria-hidden="true">
                {focused.host?.connection ? (
                  <AvatarProvider
                    connection={focused.host.connection}
                    conversations={focused.host.directory?.conversations ?? []}
                    directory={focused.host.directory?.bots ?? []}
                  >
                    <Avatar
                      kind="bot"
                      id={focused.node.botId}
                      name={focused.node.botName}
                      size={34}
                    />
                  </AvatarProvider>
                ) : (
                  <span className="teamwork-focus-avatar-fallback">
                    {(nodeLabel || focused.node.botName || "?").slice(0, 1)}
                  </span>
                )}
              </div>
              <div className="teamwork-focus-heading-copy">
                <h3 className="teamwork-focus-title-desktop">{desktopTitle}</h3>
                <h3 className="teamwork-focus-title-mobile">{mobileTitle}</h3>
                <p className="teamwork-focus-sub-desktop">{desktopSubtitle}</p>
                <p className="teamwork-focus-sub-mobile">{mobileSubtitle}</p>
              </div>
            </div>

            <div className="teamwork-focus-header-actions">
              {(focusedOfflineHost || focusedReadOnlyHost) && (
                <span
                  className={`teamwork-node-status ${
                    focusedOfflineHost ? "is-disconnected" : "is-blocked"
                  }`}
                >
                  {focusedOfflineHost ? t("已断开") : t("只读模式")}
                </span>
              )}
              {!questionsOnly && focused.conversationId && (
                <button
                  type="button"
                  className="teamwork-btn teamwork-focus-open-chat"
                  aria-label={t("打开原对话")}
                  onClick={() =>
                    onOpenConversation(focused.node.hostId, focused.conversationId!)
                  }
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  <span className="teamwork-focus-open-label-desktop">{t("打开原对话")}</span>
                  <span className="teamwork-focus-open-label-mobile">{t("原对话")}</span>
                </button>
              )}
              <button
                type="button"
                className="teamwork-btn teamwork-focus-collapse-btn"
                aria-label={t("先收起")}
                onClick={onClose}
              >
                <span className="teamwork-focus-collapse-label">{t("先收起")}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            </div>
          </header>

          {questionsOnly && (focusedState?.status === "ready" || focusedState?.status === "offline") &&
            focusedState.message && (focusedState.message.id !== focused.pendingApproval.messageId ||
              focusedState.message.conversationId !== focused.conversationId ||
              focusedState.message.authorId !== focused.node.botId) ? (
            <div className="teamwork-focus-body" role="status">{t("暂时无法读取提问，请重试。")}</div>
          ) : textReply ? (
            <TextReplyContent
              key={focused.key}
              item={focused}
              cardState={focusedState}
              termination={termination}
              onReply={onTextReply}
              draft={drafts?.[focused.key]}
              onDraftChange={onDraftChange}
              onMarkResolved={onMarkResolved}
            />
          ) : questionsOnly && (focusedState?.status === "ready" || focusedState?.status === "offline")
            && (!focusedState.questionActionId || !focusedState.questionData) ? (
            <div className="teamwork-focus-body" role="status">{t("此操作需要在电脑上确认。")}</div>
          ) : (
          <FocusCardContent
            key={focused.key}
            item={focused}
            cardState={focusedState}
            submissionGuard={submissionGuard}
            submissionTick={submissionTick}
            termination={termination}
            transitionNotice={transitionNotice}
            nextActiveItem={nextActiveItem}
            externalDraft={drafts?.[focused.key]}
            onDraftChange={onDraftChange}
            onSelectNode={onSelectNode}
            onOpenConversation={questionsOnly ? undefined : onOpenConversation}
            onRetryLoad={onRetryLoad}
            onMarkResolved={onMarkResolved}
            onAfterSubmit={onRefreshAfterSubmit}
          />
          )}
        </>
      ) : termination ? (
        <div className="teamwork-focus-body">
          <div
            className={`teamwork-waiting-notice ${
              termination === "stopped" ? "is-terminated-stopped" : "is-terminated-failed"
            }`}
            role="alert"
          >
            <AlertCircle size={15} aria-hidden="true" />
            <div>
              <strong>{termination === "stopped" ? t("运行已停止") : t("运行失败")}</strong>
              <p>
                {termination === "stopped"
                  ? t("本次运行已停止，答案未提交，你填写的内容已保留")
                  : t("本次运行失败，答案未提交，你填写的内容已保留")}
              </p>
            </div>
          </div>
          <div className="teamwork-waiting-fallback-actions">
            <button type="button" className="teamwork-btn" onClick={onClose}>
              {t("先收起")}
            </button>
          </div>
        </div>
      ) : (
        <div className="teamwork-focus-body">
          <div className="teamwork-waiting-empty" role="status">
            <CheckCircle2 size={22} aria-hidden="true" />
            <strong>{t("已处理")}</strong>
            <p>{t("当前没有等待你处理的节点，工作流正在继续执行。")}</p>
            <button type="button" className="teamwork-btn" onClick={onClose}>
              {t("返回画布")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

export const TeamworkInlineFocusCard = TeamworkInlineQuestionsDrawer;
