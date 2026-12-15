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
} from "react";
import { Bot as BotIcon, Check, Search, X } from "lucide-react";
import type { Conversation } from "../../../src/client-protocol/index.js";
import type { TeamworkNode } from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { Avatar, AvatarProvider, ConversationAvatar } from "../Avatar.js";
import { t } from "../i18n.js";
import {
  computeReplacePopoverPosition,
  isCurrentNodeAgent,
  matchAgentTargets,
  type NodeReplaceTarget,
  type PopoverPlacement,
} from "./node-replace.js";

const MOBILE_SHEET_QUERY = "(max-width: 760px)";
const PAGE_ROWS = 120;
const PAGE_STEP = 8;

type PickerTab = "bots" | "conversations";

interface HostGroup {
  hostPublicKey: string;
  hostLabel: string;
  online: boolean;
  total: number;
  rows: Array<{ option: NodeReplaceTarget; index: number }>;
}

const coarsePointer = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

const isMobileSheetViewport = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(MOBILE_SHEET_QUERY).matches;

function defaultTabForNode(node: TeamworkNode, options: readonly NodeReplaceTarget[]): PickerTab {
  const hasConversations = options.some(item => Boolean(item.conversationId));
  const hasBots = options.some(item => !item.conversationId);
  if (node.kind === "conversation") return hasConversations || !hasBots ? "conversations" : "bots";
  return hasBots || !hasConversations ? "bots" : "conversations";
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function buildHostLabeler(options: readonly NodeReplaceTarget[]): (option: NodeReplaceTarget) => string {
  const keysByName = new Map<string, Set<string>>();
  for (const option of options) {
    const keys = keysByName.get(option.hostName) ?? new Set<string>();
    keys.add(option.hostPublicKey);
    keysByName.set(option.hostName, keys);
  }
  return option =>
    (keysByName.get(option.hostName)?.size ?? 0) > 1
      ? `${option.hostName} · ${t("公钥尾号 {0}", option.hostPublicKey.slice(-8))}`
      : option.hostName;
}

export interface TeamworkNodeAgentPickerProps {
  id: string;
  node: TeamworkNode;
  anchorEl: HTMLElement | null;
  options: readonly NodeReplaceTarget[];
  hosts: readonly AdhdHost[];
  viewportKey: string;
  onSelect: (target: NodeReplaceTarget) => void;
  onClose: (restoreFocus: boolean) => void;
}

export function TeamworkNodeAgentPicker({
  id,
  node,
  anchorEl,
  options,
  hosts,
  viewportKey,
  onSelect,
  onClose,
}: TeamworkNodeAgentPickerProps) {
  const baseId = useId();
  const listId = `${baseId}-list`;
  const optionDomId = (index: number) => `${baseId}-opt-${index}`;

  const [tab, setTab] = useState<PickerTab>(() => defaultTabForNode(node, options));
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [limit, setLimit] = useState(PAGE_ROWS);
  const [mobileSheet, setMobileSheet] = useState(isMobileSheetViewport);
  const [placement, setPlacement] = useState<PopoverPlacement>();

  const popoverRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const botTabRef = useRef<HTMLButtonElement>(null);
  const chatTabRef = useRef<HTMLButtonElement>(null);
  const prevNodeIdRef = useRef(node.id);
  const pendingScrollRef = useRef<{ index: number; block: ScrollLogicalPosition } | null>(null);

  const focusKeyboardTarget = useCallback(() => {
    if (!coarsePointer() && !isMobileSheetViewport()) {
      inputRef.current?.focus({ preventScroll: true });
    } else {
      popoverRef.current?.focus({ preventScroll: true });
    }
  }, []);

  // Sync tab and query only when switching directly from one node to another while mounted.
  useLayoutEffect(() => {
    if (prevNodeIdRef.current === node.id) return;
    prevNodeIdRef.current = node.id;
    setQuery("");
    setTab(defaultTabForNode(node, options));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, node.kind]);

  const hostMetaByKey = useMemo(() => {
    const map = new Map<
      string,
      {
        host: AdhdHost;
        chats: Map<string, Conversation>;
        engines: Map<string, string>;
      }
    >();
    for (const host of hosts) {
      const chats = new Map<string, Conversation>();
      for (const chat of host.directory?.conversations ?? []) chats.set(chat.id, chat);
      const engines = new Map<string, string>();
      for (const bot of host.directory?.bots ?? host.connection?.state.bots ?? []) {
        if (bot.engine) engines.set(bot.id, bot.engine);
      }
      map.set(host.host.publicKey, { host, chats, engines });
    }
    return map;
  }, [hosts]);

  const botEngine = useCallback(
    (hostPublicKey: string, botId: string) => hostMetaByKey.get(hostPublicKey)?.engines.get(botId),
    [hostMetaByKey],
  );

  const hostLabel = useMemo(() => buildHostLabeler(options), [options]);

  const { botMatches, chatMatches } = useMemo(() => {
    const matched = matchAgentTargets(options, query, botEngine);
    const bots: NodeReplaceTarget[] = [];
    const chats: NodeReplaceTarget[] = [];
    for (const item of matched) {
      if (item.conversationId) chats.push(item);
      else bots.push(item);
    }
    return { botMatches: bots, chatMatches: chats };
  }, [options, query, botEngine]);

  const activeMatches = tab === "bots" ? botMatches : chatMatches;
  const otherMatches = tab === "bots" ? chatMatches : botMatches;
  const otherTab: PickerTab = tab === "bots" ? "conversations" : "bots";
  const otherTabLabel = otherTab === "bots" ? t("新建 Bot 对话") : t("已有会话");

  const { groups, flat } = useMemo(() => {
    const totals = new Map<string, number>();
    for (const item of activeMatches) {
      totals.set(item.hostPublicKey, (totals.get(item.hostPublicKey) ?? 0) + 1);
    }
    const visible = activeMatches.slice(0, limit);
    const groupList: HostGroup[] = [];
    const byHost = new Map<string, HostGroup>();
    const flatRows: Array<{ option: NodeReplaceTarget; index: number }> = [];
    for (const option of visible) {
      let group = byHost.get(option.hostPublicKey);
      if (!group) {
        group = {
          hostPublicKey: option.hostPublicKey,
          hostLabel: hostLabel(option),
          online: option.hostOnline,
          total: totals.get(option.hostPublicKey) ?? 0,
          rows: [],
        };
        byHost.set(option.hostPublicKey, group);
        groupList.push(group);
      }
      const row = { option, index: flatRows.length };
      group.rows.push(row);
      flatRows.push(row);
    }
    return { groups: groupList, flat: flatRows };
  }, [activeMatches, limit, hostLabel]);

  const total = activeMatches.length;
  const hasMore = flat.length < total;
  const clampedActive = flat.length ? Math.min(Math.max(activeIndex, 0), flat.length - 1) : -1;

  // Single owner of pagination limit, active highlight, and scroll position.
  useLayoutEffect(() => {
    const currentIdx = query
      ? 0
      : Math.max(0, activeMatches.findIndex(item => isCurrentNodeAgent(node, item)));
    setLimit(Math.max(PAGE_ROWS, Math.ceil((currentIdx + 1) / PAGE_ROWS) * PAGE_ROWS));
    setActiveIndex(currentIdx);
    if (query || currentIdx === 0) {
      pendingScrollRef.current = null;
      if (listRef.current) listRef.current.scrollTop = 0;
    } else {
      pendingScrollRef.current = { index: currentIdx, block: "center" };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, query, node.id]);

  // Apply pending scroll after pagination expansion and desktop placement commit.
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending) return;
    if (!mobileSheet && !placement) return;
    if (pending.index >= flat.length) return;
    const el = document.getElementById(optionDomId(pending.index));
    if (!el) return;
    pendingScrollRef.current = null;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: pending.block });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, query, node.id, activeIndex, flat.length, mobileSheet, placement]);

  // Keep desktop popover anchored & strictly clamped inside the viewport, or bottom sheet on mobile.
  const measure = useCallback(() => {
    if (typeof window === "undefined") return;
    const isSheet = isMobileSheetViewport();
    setMobileSheet(isSheet);
    if (isSheet) {
      setPlacement(undefined);
      return;
    }
    const vp = window.visualViewport;
    const view = {
      left: vp?.offsetLeft ?? 0,
      top: vp?.offsetTop ?? 0,
      width: vp?.width ?? window.innerWidth,
      height: vp?.height ?? window.innerHeight,
      windowHeight: window.innerHeight,
    };
    const anchorRect = anchorEl?.getBoundingClientRect();
    const cardRect = anchorEl?.closest(".teamwork-node")?.getBoundingClientRect() ?? anchorRect;
    const fallbackRect = {
      left: Math.round((view.width - 344) / 2),
      top: Math.round(view.top + 80),
      right: Math.round((view.width + 344) / 2),
      bottom: Math.round(view.top + 132),
    };
    setPlacement(
      computeReplacePopoverPosition(
        anchorRect ?? fallbackRect,
        cardRect ?? fallbackRect,
        view,
      ),
    );
  }, [anchorEl]);

  useLayoutEffect(() => {
    measure();
  }, [measure, viewportKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = typeof window.matchMedia === "function" ? window.matchMedia(MOBILE_SHEET_QUERY) : undefined;
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    mq?.addEventListener?.("change", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("scroll", measure);
      mq?.removeEventListener?.("change", measure);
    };
  }, [measure]);

  // Focus search box on desktop; focus dialog container on coarse/touch pointers.
  useEffect(() => {
    focusKeyboardTarget();
  }, [node.id, focusKeyboardTarget]);

  // Close on Escape (anywhere) and outside pointerdown without making any change.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (backdropRef.current?.contains(target)) return;
      if (anchorEl?.contains(target)) return;
      onClose(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [anchorEl, onClose]);

  const showMore = useCallback(() => {
    setLimit(prev => (prev < total ? prev + PAGE_ROWS : prev));
  }, [total]);

  const move = useCallback(
    (next: number) => {
      if (!total) return;
      const idx = Math.min(Math.max(next, 0), total - 1);
      if (idx >= flat.length) {
        setLimit(Math.ceil((idx + 1) / PAGE_ROWS) * PAGE_ROWS);
      }
      pendingScrollRef.current = { index: idx, block: "nearest" };
      setActiveIndex(idx);
      if (idx === clampedActive && idx < flat.length) {
        const el = document.getElementById(optionDomId(idx));
        if (el && typeof el.scrollIntoView === "function") {
          pendingScrollRef.current = null;
          el.scrollIntoView({ block: "nearest" });
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [total, flat.length, clampedActive, baseId],
  );

  const choose = useCallback(
    (option: NodeReplaceTarget) => {
      onSelect(option);
      onClose(true);
    },
    [onSelect, onClose],
  );

  const handleScroll = () => {
    const list = listRef.current;
    if (!list || !hasMore) return;
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 160) {
      showMore();
    }
  };

  const handleTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    event.stopPropagation();
    const nextTab: PickerTab =
      event.key === "Home"
        ? "bots"
        : event.key === "End"
          ? "conversations"
          : tab === "bots"
            ? "conversations"
            : "bots";
    setTab(nextTab);
    (nextTab === "bots" ? botTabRef : chatTabRef).current?.focus({ preventScroll: true });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }
    if (event.key === "Tab" && mobileSheet) {
      const root = popoverRef.current;
      if (!root) return;
      const focusables = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(el => {
        if (el.hidden || el.getAttribute("aria-hidden") === "true" || el.hasAttribute("inert")) return false;
        const style = window.getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
      });
      if (!focusables.length) {
        event.preventDefault();
        root.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (!active || active === first || active === root || !root.contains(active)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!active || active === last || !root.contains(active)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
      return;
    }
    if ((event.target as Element).closest("button")) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(clampedActive + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(clampedActive - 1);
        break;
      case "PageDown":
        event.preventDefault();
        move(clampedActive + PAGE_STEP);
        break;
      case "PageUp":
        event.preventDefault();
        move(clampedActive - PAGE_STEP);
        break;
      case "Enter": {
        event.preventDefault();
        const row = flat[clampedActive];
        if (row) choose(row.option);
        break;
      }
      default:
        break;
    }
  };

  const handleBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (mobileSheet) return;
    const next = event.relatedTarget as Node | null;
    if (!next || popoverRef.current?.contains(next) || anchorEl?.contains(next)) return;
    onClose(false);
  };

  const desktopStyle =
    !mobileSheet && placement
      ? {
          left: placement.left,
          width: placement.width,
          maxHeight: placement.maxHeight,
          ...(placement.top !== undefined ? { top: placement.top } : {}),
          ...(placement.bottom !== undefined ? { bottom: placement.bottom } : {}),
        }
      : undefined;

  return (
    <>
      {mobileSheet && (
        <div
          ref={backdropRef}
          className="teamwork-replace-backdrop"
          aria-hidden="true"
          onPointerDown={e => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onPointerUp={e => e.stopPropagation()}
          onClick={e => {
            e.preventDefault();
            e.stopPropagation();
            onClose(false);
          }}
        />
      )}
      <div
        ref={popoverRef}
        id={id}
        role="dialog"
        aria-modal={mobileSheet || undefined}
        aria-label={t("替换节点 Agent")}
        tabIndex={-1}
        className={`teamwork-replace-popover${mobileSheet ? " is-sheet" : ""}`}
        style={desktopStyle}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        onPointerDown={e => e.stopPropagation()}
        onClick={e => e.stopPropagation()}
      >
        {mobileSheet && <div className="teamwork-replace-sheet-handle" aria-hidden="true" />}

        <header className="teamwork-replace-header">
          <div className="teamwork-replace-heading">
            <strong>{t("替换节点 Agent")}</strong>
            <small>{t("保留职责与连线，仅替换此节点绑定的 Bot 或会话")}</small>
          </div>
          <button
            type="button"
            className="teamwork-replace-close"
            aria-label={t("关闭")}
            title={t("关闭")}
            onClick={() => onClose(true)}
          >
            <X size={14} />
          </button>
        </header>

        <div
          className="teamwork-replace-tabs"
          role="tablist"
          aria-label={t("替换节点 Agent")}
          onKeyDown={handleTabListKeyDown}
        >
          <button
            ref={botTabRef}
            type="button"
            role="tab"
            aria-selected={tab === "bots"}
            tabIndex={tab === "bots" ? 0 : -1}
            className={tab === "bots" ? "is-active" : ""}
            onClick={() => {
              setTab("bots");
              focusKeyboardTarget();
            }}
          >
            <span>{t("新建 Bot 对话")}</span>
            <span className="teamwork-replace-tab-count">{botMatches.length}</span>
          </button>
          <button
            ref={chatTabRef}
            type="button"
            role="tab"
            aria-selected={tab === "conversations"}
            tabIndex={tab === "conversations" ? 0 : -1}
            className={tab === "conversations" ? "is-active" : ""}
            onClick={() => {
              setTab("conversations");
              focusKeyboardTarget();
            }}
          >
            <span>{t("已有会话")}</span>
            <span className="teamwork-replace-tab-count">{chatMatches.length}</span>
          </button>
        </div>

        <div className="teamwork-replace-search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={clampedActive >= 0 ? optionDomId(clampedActive) : undefined}
            aria-label={t("搜索全网 Bot、会话或主机…")}
            placeholder={t("搜索全网 Bot、会话或主机…")}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="teamwork-node-mini-btn"
              aria-label={t("清除搜索")}
              title={t("清除搜索")}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>

        <div
          ref={listRef}
          id={listId}
          className="teamwork-replace-list"
          role="listbox"
          aria-label={tab === "bots" ? t("新建 Bot 对话") : t("已有会话")}
          onScroll={handleScroll}
          onMouseDown={event => event.preventDefault()}
        >
          {groups.map(group => {
            const meta = hostMetaByKey.get(group.hostPublicKey);
            const connection = meta?.host.connection;
            const hostConversations = meta?.host.directory?.conversations ?? [];
            const hostBots = meta?.host.directory?.bots ?? connection?.state.bots ?? [];

            const renderRows = () =>
              group.rows.map(row => {
                const { option } = row;
                const isCurrent = isCurrentNodeAgent(node, option);
                const isActive = row.index === clampedActive;
                const isChat = Boolean(option.conversationId);
                const label = isChat
                  ? option.conversationTitle?.trim() || t("未命名会话")
                  : option.botName;
                const engine = botEngine(option.hostPublicKey, option.botId);
                const chatBotSummary =
                  option.memberBotNames && option.memberBotNames.length > 1
                    ? option.memberBotNames.join(", ")
                    : option.botName;
                const subtitle = isChat
                  ? t("会话 · {0}", chatBotSummary)
                  : `${engine || "Bot"} · ${t("专用对话 · 运行时创建")}`;
                const chat = option.conversationId ? meta?.chats.get(option.conversationId) : undefined;

                return (
                  <div
                    key={option.key}
                    id={optionDomId(row.index)}
                    role="option"
                    aria-selected={isCurrent}
                    data-agent-key={option.key}
                    data-current={isCurrent ? "true" : undefined}
                    className={[
                      "teamwork-replace-row",
                      isActive ? "is-active" : "",
                      isCurrent ? "is-current" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onPointerMove={event => {
                      if (event.pointerType === "mouse" && row.index !== clampedActive) {
                        setActiveIndex(row.index);
                      }
                    }}
                    onClick={() => choose(option)}
                  >
                    <span className="teamwork-replace-avatar" aria-hidden="true">
                      {connection ? (
                        chat ? (
                          <ConversationAvatar conversation={chat} size={28} />
                        ) : (
                          <Avatar kind="bot" id={option.botId} name={option.botName} size={28} />
                        )
                      ) : (
                        <BotIcon size={18} />
                      )}
                    </span>
                    <span className="teamwork-replace-copy">
                      <strong>{label}</strong>
                      <small>{subtitle}</small>
                    </span>
                    {isCurrent && (
                      <span className="teamwork-replace-current-badge">
                        <Check size={11} aria-hidden="true" />
                        {t("当前")}
                      </span>
                    )}
                  </div>
                );
              });

            return (
              <div
                key={group.hostPublicKey}
                role="group"
                aria-label={group.online ? group.hostLabel : `${group.hostLabel} (${t("离线")})`}
                data-host-online={group.online ? "true" : "false"}
                className={`teamwork-replace-group${group.online ? "" : " is-offline"}`}
              >
                <div className="teamwork-replace-host" aria-hidden="true">
                  <span className={`teamwork-host-dot${group.online ? " is-online" : ""}`} />
                  <span className="teamwork-replace-host-name">{group.hostLabel}</span>
                  <span className="teamwork-replace-host-meta">
                    {group.online ? t("在线") : t("离线")} · {group.total}
                  </span>
                </div>
                {connection ? (
                  <AvatarProvider
                    connection={connection}
                    conversations={hostConversations}
                    directory={hostBots}
                  >
                    {renderRows()}
                  </AvatarProvider>
                ) : (
                  renderRows()
                )}
              </div>
            );
          })}
        </div>

        {!flat.length && (
          <div className="teamwork-replace-empty">
            <strong>
              {options.length === 0
                ? t("当前没有可用的主机或 Bot")
                : t("没有匹配的 Bot 或会话")}
            </strong>
            <div className="teamwork-replace-empty-actions">
              {otherMatches.length > 0 && (
                <button
                  type="button"
                  className="teamwork-btn"
                  onClick={() => {
                    setTab(otherTab);
                    focusKeyboardTarget();
                  }}
                >
                  {t("查看「{0}」中的 {1} 项结果", otherTabLabel, otherMatches.length)}
                </button>
              )}
              {query && (
                <button
                  type="button"
                  className="teamwork-btn"
                  onClick={() => {
                    setQuery("");
                    focusKeyboardTarget();
                  }}
                >
                  {t("清除搜索")}
                </button>
              )}
            </div>
          </div>
        )}

        <div className="teamwork-replace-foot">
          <span role="status">
            {hasMore ? t("已显示 {0} / {1} 项", flat.length, total) : t("共 {0} 项", total)}
          </span>
          {hasMore ? (
            <button
              type="button"
              className="teamwork-replace-more"
              onClick={() => {
                showMore();
                focusKeyboardTarget();
              }}
            >
              {t("显示更多")}
            </button>
          ) : (
            !mobileSheet && (
              <span className="teamwork-replace-keys" aria-hidden="true">
                {t("↑↓ 选择 · Enter 确认 · Esc 关闭")}
              </span>
            )
          )}
        </div>
      </div>
    </>
  );
}
