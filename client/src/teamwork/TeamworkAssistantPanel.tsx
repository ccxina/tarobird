import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ChevronUp, CircleAlert, CircleCheck, LoaderCircle, SendHorizontal, WandSparkles } from "lucide-react";
import { t, useLocale } from "../i18n.js";
import "./teamwork-assistant.css";

export interface TeamworkAssistantOption {
  key: string;
  hostName: string;
  botName: string;
  conversationTitle?: string;
}

export interface TeamworkAssistantPanelProps {
  options: readonly TeamworkAssistantOption[];
  selectedKey: string;
  onSelect: (key: string) => void;
  /** Resolves true when the request was accepted; the draft is cleared only then. */
  onSubmit: (request: string) => Promise<boolean>;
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

const TEXTAREA_MAX_HEIGHT = 168;

function optionLabel(option: TeamworkAssistantOption): string {
  return option.conversationTitle ? `${option.botName} · ${option.conversationTitle}` : option.botName;
}

/**
 * Lets a Bot build or adjust the workflow on the canvas. It only edits the
 * workflow: it never starts a run and never writes the overall goal, which
 * stays in the run bar at the bottom of the canvas.
 */
export function TeamworkAssistantPanel({
  options,
  selectedKey,
  onSelect,
  onSubmit,
  disabled,
  busy,
  status,
  error,
  defaultCollapsed = false,
}: TeamworkAssistantPanelProps) {
  useLocale();
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  const focusAfterToggle = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hostGroups = useMemo(() => {
    const groups = new Map<string, TeamworkAssistantOption[]>();
    for (const option of options) {
      const group = groups.get(option.hostName);
      if (group) group.push(option);
      else groups.set(option.hostName, [option]);
    }
    return [...groups.entries()];
  }, [options]);

  const selected = options.find(option => option.key === selectedKey);
  const request = draft.trim();
  const working = sending || busy;
  const canSend = !disabled && !working && Boolean(selected) && request.length > 0;

  // Scrolling or pinching over the card scrolls the card, never the canvas: the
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
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, TEXTAREA_MAX_HEIGHT)}px`;
  }, [draft, collapsed]);

  useEffect(() => {
    if (!focusAfterToggle.current) return;
    focusAfterToggle.current = false;
    if (collapsed) launcherRef.current?.focus();
    else textareaRef.current?.focus();
  }, [collapsed]);

  const toggle = (next: boolean) => {
    focusAfterToggle.current = true;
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

  // The card floats over the canvas: a press inside it must not pan the canvas
  // or clear the selected node.
  const keepPointerInside = (event: ReactPointerEvent<HTMLElement>) => event.stopPropagation();

  let tone: "idle" | "busy" | "error" | "done" = "idle";
  let message = t("Ctrl/⌘ + Enter 发送");
  // onSubmit stays pending until the Bot has answered and the edit is saved, so
  // the Bot's own progress (busy) and any error win over the generic send state.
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
  const lede = t("让 Bot 帮你搭建或调整这个工作流");

  return (
    <section
      ref={rootRef}
      className="teamwork-assistant"
      aria-label={t("工作流编辑助手")}
      data-tone={tone}
      onPointerDown={keepPointerInside}
    >
      {collapsed ? (
        <button
          ref={launcherRef}
          type="button"
          className="teamwork-assistant-launcher"
          aria-expanded={false}
          title={t("展开编辑助手")}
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
            <span className="teamwork-assistant-launcher-state is-busy">
              <LoaderCircle size={13} className="spin" aria-hidden="true" />
              <span className="teamwork-assistant-sr">{t("处理中")}</span>
            </span>
          )}
          {!working && tone === "error" && (
            <span className="teamwork-assistant-launcher-state is-error">
              <CircleAlert size={13} aria-hidden="true" />
              <span className="teamwork-assistant-sr">{error}</span>
            </span>
          )}
        </button>
      ) : (
        <form className="teamwork-assistant-card" onSubmit={handleSubmit} aria-busy={working}>
          {working && <div className="teamwork-assistant-progress" aria-hidden="true" />}
          <header className="teamwork-assistant-header">
            <span className="teamwork-assistant-mark" aria-hidden="true">
              <WandSparkles size={15} />
            </span>
            <div className="teamwork-assistant-heading">
              <h3>{title}</h3>
              <p>{lede}</p>
            </div>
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
          </header>

          <label className="teamwork-assistant-field">
            <span className="teamwork-assistant-label-row">
              <span className="teamwork-assistant-label">{t("交给")}</span>
              {selected && (
                <span className="teamwork-assistant-host" title={selected.hostName}>
                  {selected.hostName}
                </span>
              )}
            </span>
            <select
              className="teamwork-assistant-select"
              value={selected ? selected.key : ""}
              disabled={working || options.length === 0}
              title={selected ? `${selected.hostName} · ${optionLabel(selected)}` : undefined}
              onChange={event => onSelect(event.target.value)}
            >
              {options.length === 0 ? (
                <option value="">{t("暂无可用的 Bot")}</option>
              ) : (
                !selected && (
                  <option value="" disabled>
                    {t("选择 Bot 或会话")}
                  </option>
                )
              )}
              {hostGroups.map(([hostName, group]) => (
                <optgroup key={hostName} label={hostName}>
                  {group.map(option => (
                    <option key={option.key} value={option.key}>
                      {optionLabel(option)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>

          <label className="teamwork-assistant-field">
            <span className="teamwork-assistant-label-row">
              <span className="teamwork-assistant-label">{t("修改要求")}</span>
            </span>
            <textarea
              ref={textareaRef}
              className="teamwork-assistant-input"
              rows={3}
              value={draft}
              readOnly={sending}
              placeholder={t("例如：搭一个先调研、再撰写、最后审校的流程；或在审校之后加一个发布节点")}
              onChange={event => setDraft(event.target.value)}
              onKeyDown={handleTextareaKeyDown}
            />
          </label>

          <p className="teamwork-assistant-scope">
            {t("只修改画布里的节点和连线；不会开始执行，也不改动底部的总任务目标。")}
          </p>

          <footer className="teamwork-assistant-footer">
            <div className={`teamwork-assistant-status is-${tone}`} role="status" aria-live="polite">
              {tone === "busy" && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
              {tone === "done" && <CircleCheck size={12} aria-hidden="true" />}
              {tone === "error" && <CircleAlert size={12} aria-hidden="true" />}
              <span>{message}</span>
            </div>
            <button type="submit" className="teamwork-assistant-send" disabled={!canSend}>
              {sending ? <LoaderCircle size={13} className="spin" /> : <SendHorizontal size={13} />}
              {t("交给 Bot 修改")}
            </button>
          </footer>
        </form>
      )}
    </section>
  );
}
