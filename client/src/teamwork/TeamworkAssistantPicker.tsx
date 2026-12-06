import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { t } from "../i18n.js";

export interface TeamworkAssistantOption {
  key: string;
  hostName: string;
  /** Host identity: hosts are told apart by key, never by name. */
  hostPublicKey: string;
  botId: string;
  botName: string;
  /** Set when the option is an existing conversation rather than the Bot itself. */
  conversationId?: string;
  conversationTitle?: string;
}

export type RenderAssistantAvatar = (option: TeamworkAssistantOption, size: number) => ReactNode;

/** Row geometry is fixed so lazy avatars and keyboard scrolling can work from offsets. */
const ROW_HEIGHT = 44;
const HOST_HEIGHT = 28;
const AVATAR_SIZE = 24;
const AVATAR_OVERSCAN = 4 * ROW_HEIGHT;
/** Rows added to the list at a time; more follow on scroll, arrow keys or 显示更多. */
export const ASSISTANT_PICKER_PAGE_ROWS = 120;
const PAGE_STEP = 8;

export const isConversationOption = (option: TeamworkAssistantOption) =>
  option.conversationId !== undefined || option.conversationTitle !== undefined;

const primaryLabel = (option: TeamworkAssistantOption) =>
  isConversationOption(option) ? option.conversationTitle?.trim() || t("未命名会话") : option.botName;

const kindLabel = (option: TeamworkAssistantOption) =>
  isConversationOption(option) ? t("会话 · {0}", option.botName) : t("Bot · 专属会话");

const fold = (value: string) => value.normalize("NFKC").toLocaleLowerCase();

/** Every space-separated word must appear in the conversation title, Bot name, host name or key tail. */
export function matchAssistantOptions(options: readonly TeamworkAssistantOption[], query: string): TeamworkAssistantOption[] {
  const words = fold(query).split(/\s+/u).filter(Boolean);
  if (!words.length) return [...options];
  return options.filter(option => {
    const text = fold([
      isConversationOption(option) ? option.conversationTitle ?? "" : "",
      option.botName,
      option.hostName,
      option.hostPublicKey.slice(-8),
    ].join("\n"));
    return words.every(word => text.includes(word));
  });
}

interface OrderedRow {
  option: TeamworkAssistantOption;
  /** A conversation listed under its own Bot. */
  nested: boolean;
}

interface PickerRow extends OrderedRow {
  index: number;
  top: number;
}

interface PickerSection {
  hostPublicKey: string;
  label: string;
  total: number;
  rows: PickerRow[];
}

const withKeyTail = (option: TeamworkAssistantOption) =>
  `${option.hostName} · ${t("公钥尾号 {0}", option.hostPublicKey.slice(-8))}`;

/** One host's name, plus its key tail when another host shares that name. */
export function assistantHostLabel(option: TeamworkAssistantOption, options: readonly TeamworkAssistantOption[]): string {
  return options.some(other => other.hostName === option.hostName && other.hostPublicKey !== option.hostPublicKey)
    ? withKeyTail(option)
    : option.hostName;
}

function hostLabels(options: readonly TeamworkAssistantOption[]) {
  const keysByName = new Map<string, Set<string>>();
  for (const option of options) {
    const keys = keysByName.get(option.hostName) ?? new Set<string>();
    keys.add(option.hostPublicKey);
    keysByName.set(option.hostName, keys);
  }
  return (option: TeamworkAssistantOption) =>
    (keysByName.get(option.hostName)?.size ?? 0) > 1 ? withKeyTail(option) : option.hostName;
}

/** Hosts by identity, then each Bot followed by its own conversations. */
export function orderAssistantOptions(matches: readonly TeamworkAssistantOption[]) {
  const hosts = new Map<string, Map<string, { bot?: TeamworkAssistantOption; chats: TeamworkAssistantOption[] }>>();
  for (const option of matches) {
    const bots = hosts.get(option.hostPublicKey) ?? new Map();
    hosts.set(option.hostPublicKey, bots);
    const entry = bots.get(option.botId) ?? { chats: [] };
    bots.set(option.botId, entry);
    if (isConversationOption(option)) entry.chats.push(option);
    else entry.bot ??= option;
  }
  const rows: OrderedRow[] = [];
  const totals = new Map<string, number>();
  for (const [hostPublicKey, bots] of hosts) {
    const before = rows.length;
    for (const { bot, chats } of bots.values()) {
      if (bot) rows.push({ option: bot, nested: false });
      for (const option of chats) rows.push({ option, nested: Boolean(bot) });
    }
    totals.set(hostPublicKey, rows.length - before);
  }
  return { rows, totals };
}

/** Lays out only the loaded rows, with fixed offsets for scrolling and lazy avatars. */
function layoutRows(ordered: ReturnType<typeof orderAssistantOptions>, limit: number, hostLabel: (option: TeamworkAssistantOption) => string) {
  const sections: PickerSection[] = [];
  const flat: PickerRow[] = [];
  let top = 0;
  let section: PickerSection | undefined;
  for (const item of ordered.rows.slice(0, limit)) {
    if (section?.hostPublicKey !== item.option.hostPublicKey) {
      section = {
        hostPublicKey: item.option.hostPublicKey,
        label: hostLabel(item.option),
        total: ordered.totals.get(item.option.hostPublicKey) ?? 0,
        rows: [],
      };
      sections.push(section);
      top += HOST_HEIGHT;
    }
    const row: PickerRow = { ...item, index: flat.length, top };
    section.rows.push(row);
    flat.push(row);
    top += ROW_HEIGHT;
  }
  return { sections, flat };
}

const NO_ROWS: ReturnType<typeof orderAssistantOptions> = { rows: [], totals: new Map() };

const initial = (label: string) => Array.from(label.trim())[0]?.toLocaleUpperCase() ?? "?";

const coarsePointer = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

const nextFrame = (callback: () => void): (() => void) => {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(callback, 16);
  return () => clearTimeout(id);
};

export interface TeamworkAssistantPickerProps {
  options: readonly TeamworkAssistantOption[];
  selectedKey: string;
  onSelect: (key: string) => void;
  renderAvatar: RenderAssistantAvatar;
  disabled: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * The 交给 picker: a button showing the chosen Bot or conversation, opening a
 * searchable list grouped by host. Choosing only calls onSelect(key).
 */
export function TeamworkAssistantPicker({ options, selectedKey, onSelect, renderAvatar, disabled, onOpenChange }: TeamworkAssistantPickerProps) {
  const baseId = useId();
  const ids = {
    value: `${baseId}-value`,
    popover: `${baseId}-popover`,
    list: `${baseId}-list`,
    option: (index: number) => `${baseId}-option-${index}`,
  };
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [layout, setLayout] = useState({ above: false, maxHeight: 380 });
  const [view, setView] = useState({ top: 0, height: 360 });
  const [limit, setLimit] = useState(ASSISTANT_PICKER_PAGE_ROWS);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seenAvatars = useRef(new Set<string>());
  /** Scroll the list to this row once it becomes the active one. */
  const reveal = useRef<{ index: number; mode: "nearest" | "center" } | null>(null);
  const cancelFrame = useRef<(() => void) | undefined>(undefined);

  // Nothing is matched, grouped or laid out while the list is closed.
  const ordered = useMemo(() => (open ? orderAssistantOptions(matchAssistantOptions(options, query)) : NO_ROWS), [open, options, query]);
  const hostLabel = useMemo(() => (open ? hostLabels(options) : undefined), [open, options]);
  const { sections, flat } = useMemo(
    () => (hostLabel ? layoutRows(ordered, limit, hostLabel) : { sections: [] as PickerSection[], flat: [] as PickerRow[] }),
    [ordered, limit, hostLabel],
  );
  const total = ordered.rows.length;
  const hasMore = flat.length < total;
  const selected = options.find(option => option.key === selectedKey);
  const selectedHost = useMemo(() => (selected ? assistantHostLabel(selected, options) : ""), [selected, options]);
  const activeIndex = flat.length ? Math.min(Math.max(active, 0), flat.length - 1) : -1;
  const unavailable = disabled || options.length === 0;

  useEffect(() => onOpenChange?.(open), [open, onOpenChange]);
  useEffect(() => () => cancelFrame.current?.(), []);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const openPicker = () => {
    if (unavailable) return;
    seenAvatars.current = new Set();
    setQuery("");
    setActive(-1);
    setOpen(true);
  };

  useEffect(() => {
    if (open && unavailable) close(false);
  }, [open, unavailable, close]);

  // Fit the list to the room left in the canvas (and above an on-screen keyboard).
  const measure = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const host = trigger.closest(".teamwork-assistant");
    const container = host instanceof HTMLElement && host.offsetParent instanceof HTMLElement ? host.offsetParent : undefined;
    const bounds = container?.getBoundingClientRect();
    const viewport = window.visualViewport;
    const viewTop = viewport ? viewport.offsetTop : 0;
    const viewBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
    const top = Math.max(bounds ? bounds.top : viewTop, viewTop) + 10;
    const bottom = Math.min(bounds ? bounds.bottom : viewBottom, viewBottom) - 10;
    const below = bottom - rect.bottom - 4;
    const above = rect.top - top - 4;
    const placeAbove = below < 240 && above > below;
    const room = Math.floor(placeAbove ? above : below);
    const maxHeight = Math.max(180, Math.min(460, room));
    setLayout(prev => (prev.above === placeAbove && prev.maxHeight === maxHeight ? prev : { above: placeAbove, maxHeight }));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    if (!coarsePointer()) inputRef.current?.focus();
    else popoverRef.current?.focus();
    const list = listRef.current;
    if (list) setView({ top: 0, height: list.clientHeight || 360 });
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    // A press outside the trigger and the list closes it without moving focus.
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, measure, close]);

  // On open, start on the current choice; after a new search, on the first match.
  useLayoutEffect(() => {
    if (!open) return;
    const start = query ? 0 : Math.max(0, ordered.rows.findIndex(row => row.option.key === selectedKey));
    if (query && listRef.current) listRef.current.scrollTop = 0;
    setLimit(Math.max(ASSISTANT_PICKER_PAGE_ROWS, Math.ceil((start + 1) / ASSISTANT_PICKER_PAGE_ROWS) * ASSISTANT_PICKER_PAGE_ROWS));
    reveal.current = { index: start, mode: query ? "nearest" : "center" };
    setActive(start);
    // ordered follows query and options; selectedKey is read once per search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const target = reveal.current;
    const row = flat[activeIndex];
    if (!open || !list || !row || !target || target.index !== activeIndex) return;
    reveal.current = null;
    const height = list.clientHeight;
    if (!height) return;
    if (target.mode === "center") {
      list.scrollTop = Math.max(0, row.top - HOST_HEIGHT - Math.floor((height - ROW_HEIGHT) / 3));
    } else if (row.top - HOST_HEIGHT < list.scrollTop) {
      list.scrollTop = Math.max(0, row.top - HOST_HEIGHT);
    } else if (row.top + ROW_HEIGHT > list.scrollTop + height) {
      list.scrollTop = row.top + ROW_HEIGHT - height;
    }
    setView({ top: Math.floor(list.scrollTop / ROW_HEIGHT) * ROW_HEIGHT, height });
  }, [open, activeIndex, flat]);

  const handleScroll = () => {
    if (cancelFrame.current) return;
    cancelFrame.current = nextFrame(() => {
      cancelFrame.current = undefined;
      const list = listRef.current;
      if (!list) return;
      const top = Math.floor(list.scrollTop / ROW_HEIGHT) * ROW_HEIGHT;
      const height = list.clientHeight || 360;
      setView(prev => (prev.top === top && prev.height === height ? prev : { top, height }));
      if (list.scrollTop + height >= list.scrollHeight - 4 * ROW_HEIGHT) showMore();
    });
  };

  const showMore = () => setLimit(prev => (prev < total ? prev + ASSISTANT_PICKER_PAGE_ROWS : prev));

  const choose = (option: TeamworkAssistantOption) => {
    onSelect(option.key);
    close(true);
  };

  const move = (next: number) => {
    if (!total) return;
    const index = Math.min(Math.max(next, 0), total - 1);
    if (index === activeIndex) return;
    if (index >= flat.length) setLimit(Math.ceil((index + 1) / ASSISTANT_PICKER_PAGE_ROWS) * ASSISTANT_PICKER_PAGE_ROWS);
    reveal.current = { index, mode: "nearest" };
    setActive(index);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    // The clear and close buttons keep their own Enter and Space.
    if (event.key !== "Escape" && (event.target as Element).closest("button")) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(activeIndex + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(activeIndex - 1);
        break;
      case "PageDown":
        event.preventDefault();
        move(activeIndex + PAGE_STEP);
        break;
      case "PageUp":
        event.preventDefault();
        move(activeIndex - PAGE_STEP);
        break;
      case "Enter": {
        // Never let Enter submit the surrounding request form.
        event.preventDefault();
        const row = flat[activeIndex];
        if (row) choose(row.option);
        break;
      }
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close(true);
        break;
      default:
        break;
    }
  };

  const handleBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!next || popoverRef.current?.contains(next) || triggerRef.current?.contains(next)) return;
    close(false);
  };

  const avatarVisible = (row: PickerRow) => {
    if (seenAvatars.current.has(row.option.key)) return true;
    const inView = row.top + ROW_HEIGHT >= view.top - AVATAR_OVERSCAN && row.top <= view.top + view.height + AVATAR_OVERSCAN;
    if (inView) seenAvatars.current.add(row.option.key);
    return inView;
  };

  const triggerTitle = selected ? primaryLabel(selected) : options.length ? t("选择 Bot 或会话") : t("暂无可用的 Bot");

  return (
    <div className={`teamwork-picker ${open ? "is-open" : ""} ${layout.above ? "is-above" : ""}`}>
      <button
        ref={triggerRef}
        type="button"
        className="teamwork-picker-trigger"
        aria-label={t("交给")}
        aria-describedby={ids.value}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? ids.popover : undefined}
        disabled={unavailable}
        onClick={() => (open ? close(true) : openPicker())}
        onKeyDown={event => {
          if (open && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close(true);
            return;
          }
          if (open || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
          event.preventDefault();
          openPicker();
        }}
      >
        <span className="teamwork-picker-avatar" aria-hidden="true">
          {selected ? renderAvatar(selected, AVATAR_SIZE) : <span className="teamwork-picker-avatar-ph" />}
        </span>
        <span className="teamwork-picker-value" id={ids.value}>
          <strong className={selected ? "" : "is-placeholder"}>{triggerTitle}</strong>
          {selected && <small>{`${kindLabel(selected)} · ${selectedHost}`}</small>}
        </span>
        <ChevronDown size={14} className="teamwork-picker-chevron" aria-hidden="true" />
      </button>

      {open && (
        <div
          ref={popoverRef}
          id={ids.popover}
          className="teamwork-picker-popover"
          role="dialog"
          aria-label={t("选择交给哪个 Bot 或会话")}
          tabIndex={-1}
          style={{ maxHeight: layout.maxHeight }}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
        >
          <div className="teamwork-picker-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={true}
              aria-controls={ids.list}
              aria-autocomplete="list"
              aria-activedescendant={activeIndex >= 0 ? ids.option(activeIndex) : undefined}
              aria-label={t("搜索会话、Bot 或主机")}
              placeholder={t("搜索会话、Bot 或主机")}
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="go"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
            {query && (
              <button type="button" className="teamwork-picker-icon-btn" aria-label={t("清除搜索")} title={t("清除搜索")}
                onClick={() => { setQuery(""); inputRef.current?.focus(); }}>
                <X size={13} />
              </button>
            )}
            <button type="button" className="teamwork-picker-close" onClick={() => close(true)}>
              {t("关闭")}
            </button>
          </div>

          <div
            ref={listRef}
            id={ids.list}
            className="teamwork-picker-list"
            role="listbox"
            aria-label={t("交给")}
            onScroll={handleScroll}
            // Keep focus in the search box while a row is pressed.
            onMouseDown={event => event.preventDefault()}
          >
            {sections.map(section => (
              <div key={section.hostPublicKey} role="group" aria-label={section.label} className="teamwork-picker-group">
                <div className="teamwork-picker-host" aria-hidden="true">
                  <span className="teamwork-picker-host-name">{section.label}</span>
                  <span className="teamwork-picker-host-count">{section.total}</span>
                </div>
                {section.rows.map(row => {
                  const { option } = row;
                  const isSelected = option.key === selectedKey;
                  const label = primaryLabel(option);
                  return (
                    <div
                      key={option.key}
                      id={ids.option(row.index)}
                      role="option"
                      aria-selected={isSelected}
                      className={[
                        "teamwork-picker-row",
                        isConversationOption(option) ? "is-chat" : "is-bot",
                        row.nested ? "is-nested" : "",
                        row.index === activeIndex ? "is-active" : "",
                        isSelected ? "is-selected" : "",
                      ].filter(Boolean).join(" ")}
                      onPointerMove={event => {
                        if (event.pointerType === "mouse" && row.index !== activeIndex) setActive(row.index);
                      }}
                      onClick={() => choose(option)}
                    >
                      <span className="teamwork-picker-avatar" aria-hidden="true">
                        {avatarVisible(row) ? renderAvatar(option, AVATAR_SIZE) : <span className="teamwork-picker-avatar-ph">{initial(label)}</span>}
                      </span>
                      <span className="teamwork-picker-copy">
                        <strong>{label}</strong>
                        <small>{kindLabel(option)}</small>
                      </span>
                      {isSelected && <Check size={14} className="teamwork-picker-check" aria-hidden="true" />}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          {!flat.length && (
            <div className="teamwork-picker-empty">
              <strong>{t("没有匹配的 Bot 或会话")}</strong>
              <span>{t("可按会话标题、Bot 名或主机名搜索，多个关键词用空格分开。")}</span>
              {query && (
                <button type="button" className="teamwork-picker-empty-btn" onClick={() => { setQuery(""); inputRef.current?.focus(); }}>
                  {t("清除搜索")}
                </button>
              )}
            </div>
          )}

          <div className="teamwork-picker-foot">
            <span role="status">{hasMore ? t("已显示 {0} / {1} 项", flat.length, total) : t("共 {0} 项", total)}</span>
            {hasMore ? (
              <button type="button" className="teamwork-picker-more" onClick={showMore}>
                {t("显示更多")}
              </button>
            ) : (
              <span className="teamwork-picker-keys" aria-hidden="true">{t("↑↓ 选择 · Enter 确认 · Esc 关闭")}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
