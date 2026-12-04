import { Bot, Check, ChevronDown, LayoutGrid, MessagesSquare, MoreHorizontal, PanelsTopLeft } from "lucide-react";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { DesktopMenu, DesktopMenuPortalContext } from "./DesktopMenu.js";
import { t } from "./i18n.js";
import type { SidebarLayout } from "./storage.js";
import type { InboxFilter } from "./conversation-unread.js";
import "./sidebar-layout.css";

/** 全览 for the Host shell's sidebar; ADHD offers it too and leaves the board through its guarded exit. */
export const SidebarOverviewContext = createContext<{ active: boolean; open: () => void; close: () => void } | undefined>(undefined);

export function SidebarLayoutSwitch({ value, change, adhd }: { value: SidebarLayout; change: (value: SidebarLayout) => void; adhd?: { active?: boolean; disabled?: boolean; reason?: string; open: () => void } }) {
  const overview = useContext(SidebarOverviewContext);
  // The layout is set first: its owner may replace the whole preferences object, and leaving 全览 then updates that.
  const choose = (layout: SidebarLayout) => { change(layout); overview?.close(); };
  return <div className={`sidebar-layout-switch${overview ? " has-overview" : ""}`} role="group" aria-label={t("列表排列方式")}>
    <button type="button" disabled={!!adhd?.active && adhd.disabled} title={adhd?.active ? adhd.reason : undefined} aria-pressed={!adhd?.active && !overview?.active && value !== "conversations"} onClick={() => choose("bots")}><Bot size={14} aria-hidden="true"/>{t("按 Bot")}</button>
    <button type="button" disabled={!!adhd?.active && adhd.disabled} title={adhd?.active ? adhd.reason : undefined} aria-pressed={!adhd?.active && !overview?.active && value === "conversations"} onClick={() => choose("conversations")}><MessagesSquare size={14} aria-hidden="true"/>{t("按对话")}</button>
    {adhd && <button type="button" aria-label={t("打开 ADHD 模式")} aria-pressed={!!adhd.active} disabled={!adhd.active && adhd.disabled} title={adhd.reason} onClick={adhd.open}><PanelsTopLeft size={14} aria-hidden="true"/>ADHD</button>}
    {overview && <button type="button" aria-pressed={overview.active} disabled={!!adhd?.active && adhd.disabled} title={adhd?.active && adhd.disabled ? adhd.reason : t("对话全览")} onClick={overview.open}><LayoutGrid size={14} aria-hidden="true"/>{t("全览")}</button>}
  </div>;
}

/** 本主机 for the multi-Host sidebar, provided by the Host shell. */
export const CurrentHostFilterContext = createContext<{ on: boolean; hostName: string; show: () => void } | undefined>(undefined);

/** Empty-list message shared across combined, per-host, and standalone sidebars. */
export function emptyInboxFilterMessage(filter: InboxFilter, hasHiddenMatches = false): string {
  if (hasHiddenMatches && filter !== "working") return t("未连接的 Bot 已隐藏，勾选「显示未连接 Bot」即可查看。");
  return filter === "pending"
    ? t("暂无待处理请求")
    : filter === "working"
      ? t("没有工作中的对话")
      : t("没有未读会话");
}

/** 全部 / 未读 / 待处理 / 工作中. 待处理 lists conversations where a Bot waits for the owner's answer or approval;
 * 工作中 matches Conversation Overview's working classification (active turns, including those waiting for an answer or approval).
 * With several Hosts, 本主机 is an additional choice: every chat of the current Host. */
type FilterItem = { key: string; pressed: boolean; label: string; title?: string; count?: number; countClass?: string; countText?: string; select: () => void };

function FilterLabel({ item }: { item: FilterItem }) {
  return <>
    <span>{item.label}</span>
    {!!item.count && <>
      <span className={item.countClass} aria-hidden="true">{item.count}</span>
      <span className="screen-reader-only">{item.countText}</span>
    </>}
  </>;
}

/** Widest leading run of filters that fits beside the 「···」 chip (which shows the
 * selected filter's own label when that filter is folded away). */
function visibleFilterCount(widths: number[], available: number, gap: number, dots: number, caret: number, selected: number) {
  const run = (count: number) => widths.slice(0, count).reduce((sum, width) => sum + width, 0) + gap * Math.max(0, count - 1);
  if (run(widths.length) <= available + 0.5) return widths.length;
  for (let count = widths.length - 1; count > 1; count--) {
    const more = selected >= count ? widths[selected]! + caret : dots;
    if (run(count) + gap + more <= available + 0.5) return count;
  }
  return 1;
}

/** 全部 / 未读 / 待处理 / 工作中. 待处理 lists conversations where a Bot waits for the owner's answer or approval;
 * 工作中 matches Conversation Overview's working classification (active turns, including those waiting for an answer or approval).
 * With several Hosts, 本主机 is an additional choice: every chat of the current Host.
 * The row stays on one line (owner, 2026-12-04, option 2): filters that do not fit fold into a trailing 「···」 menu,
 * and when the selected filter is folded away that chip shows its name instead. */
export function SidebarUnreadFilter({ filter, unreadCount, pendingCount, workingCount = 0, change }: { filter?: InboxFilter; unreadCount: number; pendingCount: number; workingCount?: number; change: (filter: InboxFilter | undefined) => void }) {
  const currentHost = useContext(CurrentHostFilterContext);
  const overviewActive = useContext(SidebarOverviewContext)?.active;
  const group = useRef<HTMLDivElement>(null), measure = useRef<HTMLDivElement>(null), moreTrigger = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState(Number.POSITIVE_INFINITY);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuId = useId();
  const items: FilterItem[] = [
    { key: "all", pressed: !filter && !currentHost?.on, label: t("全部"), select: () => change(undefined) },
    { key: "unread", pressed: filter === "unread", label: t("未读"), count: unreadCount, countClass: "sidebar-unread-total", countText: t("{0} 条未读", unreadCount), select: () => change("unread") },
    { key: "pending", pressed: filter === "pending", label: t("待处理"), title: t("等你回答或审批的对话"), count: pendingCount, countClass: "sidebar-pending-total", countText: t("{0} 项待处理", pendingCount), select: () => change("pending") },
    { key: "working", pressed: filter === "working", label: t("工作中"), title: t("正在运行或等待回答、审批的对话"), count: workingCount, countClass: "sidebar-working-total", countText: t("{0} 个对话工作中", workingCount), select: () => change("working") },
    ...currentHost ? [{ key: "host", pressed: currentHost.on, label: t("本主机"), title: t("只看当前主机 {0} 的对话", currentHost.hostName), select: currentHost.show }] : [],
  ];
  const selected = items.findIndex(item => item.pressed);
  const signature = items.map(item => `${item.label}:${item.count ?? ""}:${item.pressed ? 1 : 0}`).join("|");
  const fitRef = useRef<() => void>(() => undefined);
  fitRef.current = () => {
    const row = group.current, ruler = measure.current;
    if (!row || !ruler) return;
    const style = getComputedStyle(row);
    const available = row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    if (available <= 0) return;
    const widths = [...ruler.querySelectorAll<HTMLElement>("[data-filter-width]")].map(node => node.getBoundingClientRect().width);
    const dots = ruler.querySelector<HTMLElement>("[data-filter-dots]")?.getBoundingClientRect().width ?? 0;
    const caret = ruler.querySelector<HTMLElement>("[data-filter-caret]")?.getBoundingClientRect().width ?? 0;
    setShown(visibleFilterCount(widths, available, parseFloat(style.columnGap) || 0, dots, caret, selected));
  };
  useLayoutEffect(() => { fitRef.current(); }, [signature, overviewActive]);
  const foldedCount = Math.max(0, items.length - Math.min(shown, items.length));
  useEffect(() => { if (!foldedCount) setMenuOpen(false); }, [foldedCount]);
  useEffect(() => {
    const row = group.current;
    if (!row) return;
    const observer = new ResizeObserver(() => fitRef.current());
    observer.observe(row);
    return () => observer.disconnect();
  }, [overviewActive]);
  // 全览 groups conversations by state itself; these filters do not apply to it.
  if (overviewActive) return null;
  const visible = items.slice(0, Math.min(shown, items.length)), folded = items.slice(visible.length);
  const foldedSelected = folded.find(item => item.pressed);
  const chip = (item: FilterItem) => <button key={item.key} type="button" className="sidebar-filter-chip" aria-pressed={item.pressed} title={item.title} onClick={item.select}><FilterLabel item={item}/></button>;
  return <>
    <div ref={group} className={`sidebar-unread-filter${currentHost ? " has-host-scope" : ""}`} role="group" aria-label={t("筛选会话")}>
      {visible.map(chip)}
      {!!folded.length && <button ref={moreTrigger} type="button" className="sidebar-filter-chip sidebar-filter-more" aria-pressed={!!foldedSelected} aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined} aria-label={foldedSelected ? `${foldedSelected.label}${t("，")}${t("更多筛选")}` : t("更多筛选")} title={t("更多筛选")} onClick={() => setMenuOpen(open => !open)}>
        {foldedSelected ? <><FilterLabel item={foldedSelected}/><ChevronDown size={11} aria-hidden="true"/></> : <MoreHorizontal size={14} aria-hidden="true"/>}
      </button>}
      <DesktopMenuPortalContext.Provider value>
        <DesktopMenu id={menuId} label={t("更多筛选")} open={menuOpen && !!folded.length} close={() => setMenuOpen(false)} trigger={moreTrigger} placement="down-end" className="sidebar-filter-menu">
          {folded.map(item => <button key={item.key} type="button" aria-pressed={item.pressed} title={item.title} onClick={() => { item.select(); setMenuOpen(false); }}><FilterLabel item={item}/>{item.pressed && <Check size={14} aria-hidden="true" className="sidebar-filter-menu-check"/>}</button>)}
        </DesktopMenu>
      </DesktopMenuPortalContext.Provider>
    </div>
    {/* Natural widths, measured off-screen so folding never depends on the current (folded) layout. */}
    <div ref={measure} className={`sidebar-filter-measure${currentHost ? " has-host-scope" : ""}`} aria-hidden="true">
      {items.map(item => <span key={item.key} className="sidebar-filter-chip" data-filter-width=""><FilterLabel item={item}/></span>)}
      <span className="sidebar-filter-chip sidebar-filter-more" data-filter-dots=""><MoreHorizontal size={14}/></span>
      <span data-filter-caret="" style={{ display: "inline-flex", paddingLeft: 4 }}><ChevronDown size={11}/></span>
    </div>
  </>;
}

export function HostGroupingSwitch({ checked, change, menu = false }: { checked: boolean; change: (checked: boolean) => void; menu?: boolean }) {
  if (menu) return <button type="button" role="checkbox" aria-checked={checked} data-menu-keep onClick={() => change(!checked)}><span className="sidebar-list-toggle-mark" aria-hidden="true">{checked && <Check size={12}/>}</span><span>{t("按主机分组")}</span></button>;
  return <label className="sidebar-host-grouping"><input type="checkbox" checked={checked} onChange={event => change(event.target.checked)}/><span>{t("按主机分组")}</span></label>;
}

export function DisconnectedBotsSwitch({ checked, change, menu = false }: { checked: boolean; change: (checked: boolean) => void; menu?: boolean }) {
  if (menu) return <button type="button" role="checkbox" aria-checked={checked} data-menu-keep title={t("主机短暂断线时保留原列表，连续断线 5 分钟后才隐藏。勾选可一直显示未连接的 Bot。")} onClick={() => change(!checked)}><span className="sidebar-list-toggle-mark" aria-hidden="true">{checked && <Check size={12}/>}</span><span>{t("显示未连接 Bot")}</span></button>;
  return <label className="sidebar-host-grouping" title={t("主机短暂断线时保留原列表，连续断线 5 分钟后才隐藏。勾选可一直显示未连接的 Bot。")}><input type="checkbox" checked={checked} onChange={event => change(event.target.checked)}/><span>{t("显示未连接 Bot")}</span></label>;
}
