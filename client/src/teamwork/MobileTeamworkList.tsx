import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ChevronRight, Workflow } from "lucide-react";
import type { TeamworkWorkflow } from "../../../src/client-protocol/teamwork.js";
import { useBackAction } from "../back-navigation.js";
import { t, useLocale } from "../i18n.js";
import type { TeamworkListSource } from "./TeamworkList.js";
import { phoneTeamworkSummary } from "./phone-summary.js";
import { rememberReminders, sidebarReminders, subscribeReminderChanges } from "./sidebar-reminders.js";
import { summarizeTeamworkSidebar, teamworkSidebarStatus } from "./sidebar-status.js";
import { onlineTeamworkConnection, readAuthoritativeTeamworkWorkflows, subscribeTeamworksChanged } from "./storage.js";
import "./mobile-teamwork-list.css";

export type MobileTeamworkListProps = {
  sources: readonly TeamworkListSource[];
  open: (source: TeamworkListSource, workflowId: string) => void;
};

type Snapshot = {
  connection: TeamworkListSource["target"]["connection"];
  epoch: number;
  items?: TeamworkWorkflow[];
};

const labels = {
  pending: "待处理",
  running: "执行中",
  failed: "失败",
  disconnected: "等待重连",
  completed: "已完成",
  idle: "待机",
} as const;
const priority = { pending: 0, running: 1, failed: 2, disconnected: 2, completed: 3, idle: 3 };

const noSources: readonly TeamworkListSource[] = [];
const pageVisible = () => !document.hidden;
function subscribeVisibility(refresh: () => void) {
  document.addEventListener("visibilitychange", refresh);
  return () => document.removeEventListener("visibilitychange", refresh);
}

/** A single reader for the visible phone navigation and its list. Never poll
 * behind an open chat or acknowledge a list that was hidden in the background. */
export function useMobileTeamworks(sources = noSources, visible: boolean, viewing: boolean) {
  const foreground = useSyncExternalStore(subscribeVisibility, pageVisible);
  const active = visible && foreground && sources.length > 0;
  const [snapshots, setSnapshots] = useState<Record<string, Snapshot>>({});
  const [retry, setRetry] = useState(0);
  // A change during a read invalidates that snapshot. Remember it across tab
  // transitions that share the same in-flight request, and coalesce bursts.
  const invalidated = useRef(new WeakSet<NonNullable<Snapshot["connection"]>>());
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const pending = new Set<string>();
    const read = (target: TeamworkListSource["target"], changed = false) => {
      const connection = target.remote && onlineTeamworkConnection(target);
      if (!connection || connection.isClosed || connection.isAuthRejected) return;
      if (pending.has(target.key)) {
        if (changed) invalidated.current.add(connection);
        return;
      }
      const epoch = connection.sessionEpoch;
      pending.add(target.key);
      void readAuthoritativeTeamworkWorkflows(target, "summary").catch(() => undefined).then(items => {
        pending.delete(target.key);
        if (disposed || connection.isClosed || connection.isAuthRejected ||
          connection.sessionEpoch !== epoch || onlineTeamworkConnection(target) !== connection) return;
        if (invalidated.current.delete(connection)) {
          read(target);
          return;
        }
        setSnapshots(previous => ({ ...previous, [target.key]: { connection, epoch, items } }));
      });
    };
    const load = () => sources.forEach(({ target }) => read(target));
    load();
    const off = subscribeTeamworksChanged(() => sources.forEach(({ target }) => read(target, true)));
    const timer = window.setInterval(load, 8000);
    return () => {
      disposed = true;
      off();
      window.clearInterval(timer);
    };
  }, [active, retry, sources, viewing]);

  const list = useMemo(() => mobileRows(sources, snapshots), [sources, snapshots]);
  const [tick, refresh] = useState(0);
  const reminders = useMemo(() => {
    if (!active) return [];
    const now = Date.now();
    return list.rows.map(({ source, workflow }) =>
      sidebarReminders(source.target.key, workflow, workflow.latestRun, now, 12_000));
  }, [active, list, tick, viewing]);
  useEffect(() => {
    if (!active) return;
    const update = () => refresh(n => n + 1);
    const off = subscribeReminderChanges(update);
    let nextExpiry = Infinity;
    for (const item of reminders) {
      rememberReminders(item, viewing && pageVisible());
      nextExpiry = Math.min(nextExpiry, item.nextExpiry);
    }
    const timer = Number.isFinite(nextExpiry) ? window.setTimeout(update, Math.max(0, nextExpiry - Date.now())) : undefined;
    return () => { off(); window.clearTimeout(timer); };
  }, [active, viewing, reminders]);
  const { counts } = summarizeTeamworkSidebar(reminders.map(item => item.status));
  return { ...list, counts, retry: () => setRetry(n => n + 1) };
}

function mobileRows(sources: readonly TeamworkListSource[], snapshots: Record<string, Snapshot>) {

  let loading = false;
  let hasResult = false;
  const rows = sources.flatMap(source => {
    const { target } = source;
    const connection = target.remote && onlineTeamworkConnection(target);
    if (!connection || connection.isClosed || connection.isAuthRejected) return [];
    const snapshot = snapshots[target.key];
    if (!snapshot || snapshot.connection !== connection || snapshot.epoch !== connection.sessionEpoch) {
      loading = true;
      return [];
    }
    if (!snapshot.items) return [];
    // An empty list is a successful read. Other hosts can recover on the next refresh.
    hasResult = true;
    return snapshot.items.map(workflow => ({ source, workflow, status: teamworkSidebarStatus(workflow.nodes, workflow.latestRun) }));
  }).sort((a, b) => priority[a.status.kind] - priority[b.status.kind] || b.workflow.updatedAt - a.workflow.updatedAt);

  const unavailable = sources.length > 0 && !loading && !hasResult;
  return { rows, unavailable, loading };
}

export function MobileTeamworkList({ data, open }: {
  data: ReturnType<typeof useMobileTeamworks>;
  open: MobileTeamworkListProps["open"];
}) {
  useLocale();
  const { rows, loading, unavailable, retry } = data;
  return <section className="mobile-teamwork-list" aria-label={t("工作流")} aria-busy={loading}>
    {rows.length > 0 && <ul className="mobile-teamwork-rows">
      {rows.map(({ source, workflow, status }) => <li key={JSON.stringify([source.target.key, workflow.id])}>
        <button type="button" className="mobile-teamwork-row" data-status={status.kind} onClick={() => open(source, workflow.id)}>
          <span className="mobile-teamwork-icon"><Workflow size={21} aria-hidden="true"/></span>
          <span className="mobile-teamwork-copy">
            <strong>{workflow.name}</strong>
            <small>{phoneTeamworkSummary(workflow.nodes)} · {t("保存于 {0}", source.hostName)}</small>
          </span>
          <span className="mobile-teamwork-status">{t(status.kind === "pending" && status.approval.kind === "text_reply" ? "等你回复" : labels[status.kind])}</span>
          <ChevronRight size={16} aria-hidden="true" className="mobile-teamwork-chevron"/>
        </button>
      </li>)}
    </ul>}
    {!rows.length && loading && <p className="mobile-teamwork-message" role="status">{t("正在读取工作流…")}</p>}
    {unavailable && <div className="mobile-teamwork-message" role="status">
      <p>{t("工作流暂时无法读取")}</p>
      <button type="button" className="mobile-teamwork-retry" onClick={retry}>{t("重试")}</button>
    </div>}
    {!rows.length && !loading && !unavailable && <p className="mobile-teamwork-message" role="status">{t("暂无已保存的工作流")}</p>}
  </section>;
}

export function WideMobileTeamworkList({ close, ...props }: MobileTeamworkListProps & { close: () => void }) {
  const root = useRef<HTMLElement>(null);
  useBackAction(root, close);
  const data = useMobileTeamworks(props.sources, true, true);
  return <main ref={root} className="mobile-teamwork-wide">
    <header>
      <button type="button" className="icon-button" aria-label={t("返回消息列表")} onClick={close}><ArrowLeft size={22}/></button>
      <h1>{t("工作流")}</h1>
    </header>
    <MobileTeamworkList data={data} open={props.open}/>
  </main>;
}
