import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ChevronUp, CircleAlert, CircleCheck, LoaderCircle, RotateCcw, SendHorizontal, WandSparkles } from "lucide-react";
import { t, useLocale } from "../i18n.js";
import { TeamworkAssistantPicker, type RenderAssistantAvatar, type TeamworkAssistantOption } from "./TeamworkAssistantPicker.js";
import "./teamwork-assistant.css";

export type { RenderAssistantAvatar, TeamworkAssistantOption };

export interface TeamworkAssistantMessage {
  id: string;
  role: "user" | "assistant" | "error";
  text: string;
  at: number;
  applied?: boolean;
  editorKey?: string;
  editorName?: string;
}

export interface TeamworkAssistantPanelProps {
  options: readonly TeamworkAssistantOption[];
  selectedKey: string;
  onSelect: (key: string) => void;
  /** Draws the original avatar of a Bot or conversation, bound to its own host. */
  renderAvatar: RenderAssistantAvatar;
  /** Resolves true when the request was accepted; the draft is cleared only then. */
  onSubmit: (request: string) => Promise<boolean>;
  /** Conversation timeline of requests, Bot replies, applied edits, and errors. */
  messages?: readonly TeamworkAssistantMessage[];
  /** Clears the current edit chat history and starts a fresh thread. */
  onResetThread?: () => void;
  /** The workflow cannot be edited right now (running, saving…). */
  disabled: boolean;
  /** The chosen Bot is working on a request. */
  busy: boolean;
  /** Progress while busy, the result once it is done. */
  status: string;
  error: string;
  /** Start as the one-line launcher, e.g. when the canvas already has nodes. */
  defaultCollapsed?: boolean;
}

const TEXTAREA_MAX_HEIGHT = 220;
const TEXTAREA_HISTORY_MAX_HEIGHT = 160;
const TEXTAREA_MIN_HEIGHT = 44;
const PANEL_DEFAULT_WIDTH = 420;
const PANEL_MIN_WIDTH = 340;
const PANEL_MAX_WIDTH = 560;

function formatMessageTime(at: number, locale: string): string {
  try {
    return new Date(at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

/**
 * Lets a Bot build or adjust the workflow on the canvas through a resizable
 * chat-style panel. It only edits the workflow: it never starts a run and never
 * writes the overall goal, which stays in the run bar at the bottom of the canvas.
 */
export function TeamworkAssistantPanel({
  options,
  selectedKey,
  onSelect,
  renderAvatar,
  onSubmit,
  messages = [],
  onResetThread,
  disabled,
  busy,
  status,
  error,
  defaultCollapsed = false,
}: TeamworkAssistantPanelProps) {
  const locale = useLocale();
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [seenMessageIds, setSeenMessageIds] = useState<ReadonlySet<string>>(
    () => new Set(messages.map(item => item.id)),
  );
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [picking, setPicking] = useState(false);
  const [panelWidth, setPanelWidth] = useState(PANEL_DEFAULT_WIDTH);
  const [maxPanelWidth, setMaxPanelWidth] = useState(PANEL_MAX_WIDTH);
  const [resizing, setResizing] = useState(false);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  const cardRef = useRef<HTMLFormElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const stopResizeRef = useRef<(() => void) | undefined>(undefined);
  const focusAfterToggle = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopResizeRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (collapsed) stopResizeRef.current?.();
  }, [collapsed]);

  const selected = options.find(option => option.key === selectedKey);
  const request = draft.trim();
  const working = sending || busy;
  const canSend = !disabled && !working && Boolean(selected) && request.length > 0;
  const hasHistory = messages.length > 0;

  const getMaxPanelWidth = useCallback(() => {
    const stageWidth = rootRef.current?.parentElement?.getBoundingClientRect().width ?? 0;
    return stageWidth > 0 ? Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, Math.floor(stageWidth - 32))) : PANEL_MAX_WIDTH;
  }, []);

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const hasTimeline = Boolean(timelineRef.current);
    const viewportHeight = typeof window !== "undefined" ? (window.visualViewport?.height ?? window.innerHeight) : 0;
    const viewportCap = viewportHeight > 0
      ? Math.round(viewportHeight * (hasTimeline ? 0.24 : 0.28))
      : TEXTAREA_MAX_HEIGHT;
    let maxHeight = Math.min(hasTimeline ? TEXTAREA_HISTORY_MAX_HEIGHT : TEXTAREA_MAX_HEIGHT, viewportCap);
    const panel = rootRef.current;
    const card = cardRef.current;
    if (panel && card) {
      const panelMax = parseFloat(getComputedStyle(panel).maxHeight);
      const availHeight = Number.isFinite(panelMax) && panelMax > 0
        ? panelMax
        : panel.clientHeight;
      if (availHeight > 0) {
        const cardStyle = getComputedStyle(card);
        const padAndBorder =
          (parseFloat(cardStyle.paddingTop) || 0) +
          (parseFloat(cardStyle.paddingBottom) || 0) +
          (parseFloat(cardStyle.borderTopWidth) || 0) +
          (parseFloat(cardStyle.borderBottomWidth) || 0);
        const gap = parseFloat(cardStyle.rowGap || cardStyle.gap) || 0;
        let flowChildren = 0;
        let chrome = padAndBorder;
        for (const child of Array.from(card.children)) {
          const node = child as HTMLElement;
          if (getComputedStyle(node).position === "absolute") continue;
          flowChildren += 1;
          if (node === timelineRef.current) continue;
          chrome += node.offsetHeight;
        }
        chrome += Math.max(0, flowChildren - 1) * gap - el.offsetHeight;
        const minMessages = hasTimeline ? (availHeight < 450 ? 48 : 72) : 0;
        const room = Math.floor(availHeight - chrome - minMessages);
        maxHeight = Math.min(maxHeight, room);
      }
    }
    maxHeight = Math.max(TEXTAREA_MIN_HEIGHT, maxHeight);
    const nextMaxHeight = `${maxHeight}px`;
    if (el.style.maxHeight !== nextMaxHeight) el.style.maxHeight = nextMaxHeight;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, []);

  // Scrolling or pinching over the panel scrolls the panel, never the canvas: the
  // stage zooms on Ctrl/⌘ + wheel through a native listener, so stop it natively.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      if (event.ctrlKey || event.metaKey) event.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useLayoutEffect(() => {
    if (collapsed) return;
    const nextMax = getMaxPanelWidth();
    setMaxPanelWidth(prev => (prev === nextMax ? prev : nextMax));
    syncTextareaHeight();
  }, [draft, collapsed, panelWidth, hasHistory, working, status, error, getMaxPanelWidth, syncTextareaHeight]);

  useEffect(() => {
    if (collapsed) return;
    const root = rootRef.current;
    if (!root) return;
    const stage = root.parentElement;
    let rafId: number | undefined;
    const syncLayout = () => {
      if (!mountedRef.current || !root.isConnected) return;
      const nextMax = getMaxPanelWidth();
      setMaxPanelWidth(prev => (prev === nextMax ? prev : nextMax));
      syncTextareaHeight();
    };
    const scheduleSyncLayout = () => {
      if (rafId !== undefined) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = undefined;
          syncLayout();
        });
      } else {
        syncLayout();
      }
    };
    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleSyncLayout);
      resizeObserver.observe(root);
      if (stage) resizeObserver.observe(stage);
    }
    let mutationObserver: MutationObserver | undefined;
    if (stage && typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(scheduleSyncLayout);
      mutationObserver.observe(stage, { attributes: true, attributeFilter: ["style"] });
    }
    window.addEventListener("resize", scheduleSyncLayout);
    window.visualViewport?.addEventListener("resize", scheduleSyncLayout);
    return () => {
      if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = undefined;
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleSyncLayout);
      window.visualViewport?.removeEventListener("resize", scheduleSyncLayout);
    };
  }, [collapsed, getMaxPanelWidth, syncTextareaHeight]);

  useEffect(() => {
    if (collapsed) {
      if (messages.length === 0) {
        setSeenMessageIds(prev => (prev.size === 0 ? prev : new Set()));
      }
      return;
    }
    setSeenMessageIds(prev => {
      if (prev.size === messages.length && messages.every(item => prev.has(item.id))) {
        return prev;
      }
      return new Set(messages.map(item => item.id));
    });
  }, [collapsed, messages]);

  useEffect(() => {
    if (collapsed) return;
    const el = timelineRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, working, collapsed]);

  useEffect(() => {
    if (!focusAfterToggle.current) return;
    focusAfterToggle.current = false;
    if (collapsed) launcherRef.current?.focus();
    else textareaRef.current?.focus();
  }, [collapsed]);

  const toggle = (next: boolean) => {
    focusAfterToggle.current = true;
    setSeenMessageIds(prev => {
      if (prev.size === messages.length && messages.every(item => prev.has(item.id))) {
        return prev;
      }
      return new Set(messages.map(item => item.id));
    });
    setCollapsed(next);
  };

  const submit = async () => {
    if (!canSend || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    let accepted = false;
    try {
      accepted = await onSubmit(request);
    } catch {
      accepted = false;
    } finally {
      sendingRef.current = false;
    }
    if (!mountedRef.current) return;
    setSending(false);
    if (accepted) setDraft("");
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    if (!event.metaKey && !event.ctrlKey) return;
    event.preventDefault();
    void submit();
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.stopPropagation();
    stopResizeRef.current?.();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const maxWidth = getMaxPanelWidth();
    const startWidth = Math.min(maxWidth, rootRef.current?.getBoundingClientRect().width ?? panelWidth);
    try {
      handle.setPointerCapture?.(pointerId);
    } catch {
      return;
    }
    setResizing(true);
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const next = Math.round(Math.max(PANEL_MIN_WIDTH, Math.min(maxWidth, startWidth + (moveEvent.clientX - startX))));
      setPanelWidth(next);
    };
    const cleanup = () => {
      if (stopResizeRef.current === cleanup) stopResizeRef.current = undefined;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      window.removeEventListener("blur", cleanup);
      handle.removeEventListener("lostpointercapture", onLostCapture);
      try {
        if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture?.(pointerId);
      } catch {
        // Pointer capture may already have been released on cancel or unmount.
      }
      if (mountedRef.current) setResizing(false);
    };
    const onEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      cleanup();
    };
    const onLostCapture = (lostEvent: PointerEvent) => {
      if (lostEvent.pointerId !== pointerId) return;
      cleanup();
    };
    stopResizeRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    window.addEventListener("blur", cleanup);
    handle.addEventListener("lostpointercapture", onLostCapture);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    const maxWidth = getMaxPanelWidth();
    const delta = event.key === "ArrowRight" ? 24 : -24;
    setPanelWidth(prev => {
      const current = Math.min(maxWidth, prev);
      return Math.max(PANEL_MIN_WIDTH, Math.min(maxWidth, current + delta));
    });
  };

  // The panel floats over the canvas: a press inside it must not pan the canvas
  // or clear the selected node.
  const keepPointerInside = (event: ReactPointerEvent<HTMLElement>) => event.stopPropagation();

  let tone: "idle" | "busy" | "error" | "done" = "idle";
  let message = t("Ctrl/⌘ + Enter 发送");
  if (busy) {
    tone = "busy";
    message = status || t("Bot 正在修改工作流…");
  } else if (error) {
    tone = "error";
    message = error;
  } else if (sending) {
    tone = "busy";
    message = t("正在发送…");
  } else if (status) {
    tone = "done";
    message = status;
  }

  const title = t("编辑助手");
  const lede = t("像普通对话一样沟通，帮你搭建或调整工作流");
  const unreadAssistantMessages = collapsed
    ? messages.filter(item => item.role === "assistant" && !seenMessageIds.has(item.id))
    : [];
  const unreadQuestionCount = unreadAssistantMessages.filter(item => !item.applied).length;
  const unreadAppliedCount = unreadAssistantMessages.length - unreadQuestionCount;
  const hasUnreadQuestion = !working && tone !== "error" && unreadQuestionCount > 0;
  const hasUnreadApplied = !working && tone !== "error" && unreadQuestionCount === 0 && unreadAppliedCount > 0;
  const hasLauncherCue = hasUnreadQuestion || hasUnreadApplied;

  let launcherAriaLabel = t("展开编辑助手");
  if (working) {
    launcherAriaLabel = t("展开编辑助手，处理中");
  } else if (tone === "error") {
    launcherAriaLabel = t("展开编辑助手，发生错误：{0}", error);
  } else if (unreadQuestionCount > 1) {
    launcherAriaLabel = t("展开编辑助手，Bot 有 {0} 条新提问待回复", unreadQuestionCount);
  } else if (unreadQuestionCount === 1) {
    launcherAriaLabel = t("展开编辑助手，Bot 有新提问待回复");
  } else if (unreadAppliedCount > 0) {
    launcherAriaLabel = t("展开编辑助手，画布修改已应用");
  }

  let launcherLiveAnnouncement = "";
  if (hasUnreadQuestion) {
    launcherLiveAnnouncement = unreadQuestionCount > 1
      ? t("Bot 有 {0} 条新提问待回复", unreadQuestionCount)
      : t("Bot 有新提问待回复");
  } else if (hasUnreadApplied) {
    launcherLiveAnnouncement = t("画布修改已保存。");
  }

  const errorShownInTimeline = hasHistory && Boolean(error) && messages.at(-1)?.role === "error" && messages.at(-1)?.text === error;
  const footerTone = errorShownInTimeline ? "idle" : tone;
  const footerMessage = errorShownInTimeline ? t("Ctrl/⌘ + Enter 发送") : message;
  const effectivePanelWidth = Math.max(PANEL_MIN_WIDTH, Math.min(maxPanelWidth, panelWidth));
  const panelStyle = !collapsed ? ({ "--assistant-width": `${effectivePanelWidth}px` } as CSSProperties) : undefined;

  return (
    <section
      ref={rootRef}
      tabIndex={-1}
      style={panelStyle}
      className={`teamwork-assistant ${collapsed ? "is-collapsed" : "is-open"} ${collapsed && hasLauncherCue ? "has-launcher-cue" : ""} ${picking && !collapsed ? "is-picking" : ""} ${resizing ? "is-resizing" : ""} ${hasHistory ? "has-history" : ""}`}
      aria-label={t("工作流编辑助手")}
      data-tone={tone}
      onPointerDown={keepPointerInside}
    >
      {collapsed ? (
        <>
          <button
            ref={launcherRef}
            type="button"
            className={`teamwork-assistant-launcher ${hasUnreadQuestion ? "has-unread-question" : ""} ${hasUnreadApplied ? "has-unread-applied" : ""}`}
            aria-expanded={false}
            aria-label={launcherAriaLabel}
            title={launcherAriaLabel}
            data-launcher-cue={hasUnreadQuestion ? "question" : hasUnreadApplied ? "applied" : undefined}
            onClick={() => toggle(false)}
          >
            <span className="teamwork-assistant-mark" aria-hidden="true">
              <WandSparkles size={14} />
            </span>
            <span className="teamwork-assistant-launcher-copy">
              <strong>{title}</strong>
              <span>{lede}</span>
            </span>
            {working && (
              <span className="teamwork-assistant-launcher-state is-busy" aria-hidden="true">
                <LoaderCircle size={13} className="spin" />
              </span>
            )}
            {!working && tone === "error" && (
              <span className="teamwork-assistant-launcher-state is-error" aria-hidden="true">
                <CircleAlert size={13} />
              </span>
            )}
            {hasUnreadQuestion && (
              <span className="teamwork-assistant-launcher-cue is-question">
                <span className="teamwork-assistant-launcher-dot" aria-hidden="true" />
                <span>{unreadQuestionCount > 1 ? t("待回复 · {0}", unreadQuestionCount) : t("待回复")}</span>
              </span>
            )}
            {hasUnreadApplied && (
              <span className="teamwork-assistant-launcher-cue is-applied">
                <CircleCheck size={12} aria-hidden="true" />
                <span>{t("已更新")}</span>
              </span>
            )}
          </button>
          <span className="teamwork-assistant-sr" role="status" aria-live="polite">
            {launcherLiveAnnouncement}
          </span>
        </>
      ) : (
        <form ref={cardRef} className="teamwork-assistant-card" onSubmit={handleSubmit} aria-busy={working}>
          {working && <div className="teamwork-assistant-progress" aria-hidden="true" />}
          <header className="teamwork-assistant-header">
            <span className="teamwork-assistant-mark" aria-hidden="true">
              <WandSparkles size={15} />
            </span>
            <div className="teamwork-assistant-heading">
              <h3>{title}</h3>
              <p>{lede}</p>
            </div>
            <div className="teamwork-assistant-header-actions">
              {hasHistory && onResetThread && (
                <button
                  type="button"
                  className="teamwork-assistant-text-btn"
                  disabled={working}
                  onClick={onResetThread}
                  title={t("清空重开")}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>{t("清空重开")}</span>
                </button>
              )}
              <button
                type="button"
                className="teamwork-assistant-icon-btn"
                aria-expanded={true}
                aria-label={t("收起编辑助手")}
                title={t("收起编辑助手")}
                onClick={() => toggle(true)}
              >
                <ChevronUp size={14} />
              </button>
            </div>
          </header>

          <div className="teamwork-assistant-field teamwork-assistant-recipient">
            <span className="teamwork-assistant-label-row">
              <span className="teamwork-assistant-label" aria-hidden="true">{t("交给")}</span>
              {hasHistory && <span className="teamwork-assistant-context-note">{t("连续对话保留上下文")}</span>}
            </span>
            <TeamworkAssistantPicker
              options={options}
              selectedKey={selectedKey}
              onSelect={onSelect}
              renderAvatar={renderAvatar}
              disabled={working}
              onOpenChange={setPicking}
            />
          </div>

          {(hasHistory || working) && (
            <div
              ref={timelineRef}
              className="teamwork-assistant-messages"
              role="log"
              aria-live="polite"
              aria-label={t("编辑助手")}
            >
              {messages.map(item => {
                const time = formatMessageTime(item.at, locale);
                if (item.role === "user") {
                  return (
                    <article key={item.id} className="teamwork-assistant-msg is-user">
                      <div className="teamwork-assistant-msg-meta">
                        <span>{t("我")}</span>
                        {time && <time>{time}</time>}
                      </div>
                      <div className="teamwork-assistant-msg-bubble">{item.text}</div>
                    </article>
                  );
                }
                if (item.role === "error") {
                  return (
                    <article key={item.id} className="teamwork-assistant-msg is-error" role="alert">
                      <div className="teamwork-assistant-error-card">
                        <CircleAlert size={14} aria-hidden="true" />
                        <span>{item.text}</span>
                      </div>
                    </article>
                  );
                }
                const editorOption = options.find(opt => opt.key === item.editorKey) ?? selected;
                return (
                  <article key={item.id} className={`teamwork-assistant-msg is-bot ${item.applied ? "is-applied" : ""}`}>
                    <div className="teamwork-assistant-msg-meta">
                      {editorOption && (
                        <span className="teamwork-assistant-msg-avatar" aria-hidden="true">
                          {renderAvatar(editorOption, 18)}
                        </span>
                      )}
                      <strong>{item.editorName || selected?.botName || title}</strong>
                      {time && <time>{time}</time>}
                    </div>
                    {item.applied ? (
                      <div className="teamwork-assistant-applied-badge">
                        <CircleCheck size={14} aria-hidden="true" />
                        <span>{item.text}</span>
                      </div>
                    ) : (
                      <div className="teamwork-assistant-msg-bubble">{item.text}</div>
                    )}
                  </article>
                );
              })}
              {working && (
                <div className="teamwork-assistant-msg is-bot is-working">
                  <div className="teamwork-assistant-msg-bubble">
                    <LoaderCircle size={13} className="spin" aria-hidden="true" />
                    <span>{status || t("Bot 正在修改工作流…")}</span>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="teamwork-assistant-composer">
            <label className="teamwork-assistant-field">
              <span className="teamwork-assistant-label-row">
                <span className="teamwork-assistant-label">{t("修改要求")}</span>
              </span>
              <textarea
                ref={textareaRef}
                className="teamwork-assistant-input"
                rows={hasHistory ? 3 : 4}
                value={draft}
                readOnly={sending}
                placeholder={
                  hasHistory
                    ? t("继续补充修改要求，或直接回复 Bot 的追问（支持粘贴多段文本与链接）…")
                    : t("例如：搭一个先调研、再撰写、最后审校的流程；或在审校之后加一个发布节点")
                }
                onChange={event => setDraft(event.target.value)}
                onKeyDown={handleTextareaKeyDown}
              />
            </label>

            <p className="teamwork-assistant-scope">
              {t("只修改画布里的节点和连线；不会开始执行，也不改动底部的总任务目标。")}
            </p>

            <footer className="teamwork-assistant-footer">
              <div className={`teamwork-assistant-status is-${footerTone}`} role="status" aria-live="polite">
                {footerTone === "busy" && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
                {footerTone === "done" && <CircleCheck size={12} aria-hidden="true" />}
                {footerTone === "error" && <CircleAlert size={12} aria-hidden="true" />}
                <span>{footerMessage}</span>
              </div>
              <button type="submit" className="teamwork-assistant-send" disabled={!canSend}>
                {sending ? <LoaderCircle size={13} className="spin" /> : <SendHorizontal size={13} />}
                {t("交给 Bot 修改")}
              </button>
            </footer>
          </div>

          <div
            className="teamwork-assistant-resize"
            role="separator"
            aria-orientation="vertical"
            aria-label={t("调整编辑助手面板宽度")}
            aria-valuemin={PANEL_MIN_WIDTH}
            aria-valuemax={maxPanelWidth}
            aria-valuenow={effectivePanelWidth}
            tabIndex={0}
            onPointerDown={startResize}
            onKeyDown={handleResizeKeyDown}
          />
        </form>
      )}
    </section>
  );
}
