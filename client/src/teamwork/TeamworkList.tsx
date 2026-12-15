import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react";
import { Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleAlert, CircleHelp, ExternalLink, Link2Off, Pencil, Plus, Trash2, Workflow } from "lucide-react";
import type { TeamworkTriggerMode, TeamworkWorkflow } from "../../../src/client-protocol/teamwork.js";
import { CreationDialog } from "../CreationDialog.js";
import { DesktopMenu } from "../DesktopMenu.js";
import { HubHttpError } from "../http-error.js";
import { t, useLocale } from "../i18n.js";
import { inspectTeamworkPendingMessage, loadTeamworkPendingMessage } from "./inline-questions.js";
import { isActiveTeamworkRun, latestTeamworkRun } from "./run-attention.js";
import { sidebarReminders, rememberReminders, subscribeReminderChanges } from "./sidebar-reminders.js";
import { summarizeTeamworkSidebar, type TeamworkSidebarStatus, type TeamworkSidebarStatusKind } from "./sidebar-status.js";
import {
  deleteTeamworkDraft,
  listTeamworkWorkflows,
  subscribeTeamworksChanged,
  teamworkStorageTarget,
  updateTeamworkDraft,
  workflowConfig,
  type TeamworkStorageTarget,
} from "./storage.js";
import { teamworkRuntime } from "./runtime-manager.js";
import { TeamworkErrorBoundary } from "./TeamworkErrorBoundary.js";
import "../conversation-folders.css";
import "../agent-bus.css";
import "./teamwork-sidebar.css";

const collapseKey = "tarobot:teamwork-list-collapsed";
const collapseListeners = new Set<() => void>();
let listCollapsed = (() => {
  try {
    return localStorage.getItem(collapseKey) === "true";
  } catch {
    return false;
  }
})();
const subscribeCollapse = (listener: () => void) => {
  collapseListeners.add(listener);
  return () => {
    collapseListeners.delete(listener);
  };
};
const collapseSnapshot = () => listCollapsed;
function toggleCollapsed() {
  listCollapsed = !listCollapsed;
  try {
    localStorage.setItem(collapseKey, String(listCollapsed));
  } catch {
    /* Folding still works in this window. */
  }
  collapseListeners.forEach(listener => listener());
}

export type TeamworkListSource = {
  hostId: string;
  hostName: string;
  target: TeamworkStorageTarget & { key: string };
};

type ListedWorkflow = TeamworkWorkflow & { rowKey: string; source: TeamworkListSource };
type WorkflowList = { connection: TeamworkStorageTarget["connection"]; workflows: TeamworkWorkflow[] };

/** Own the snapshots above the per-host sidebars so switching chats, host
 * filters or grouping does not discard the most recent authorized list. */
export function useTeamworkSidebarLists(sources: readonly TeamworkListSource[], visible: boolean) {
  const [lists, setLists] = useState<Record<string, WorkflowList>>({});
  const update = useCallback((target: TeamworkListSource["target"], workflows: TeamworkWorkflow[]) => {
    setLists(previous => ({ ...previous, [target.key]: { connection: target.connection, workflows } }));
  }, []);
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let revision = 0;
    const applied = new Map<string, number>();
    const load = () => {
      const request = ++revision;
      for (const { target } of sources) {
        void listTeamworkWorkflows(target).then(workflows => {
          // A slow host or older refresh must not overwrite a newer result.
          if (!alive || (applied.get(target.key) ?? 0) > request) return;
          applied.set(target.key, request);
          update(target, workflows);
        });
      }
    };
    load();
    const off = subscribeTeamworksChanged(load);
    const timer = setInterval(load, 8000);
    return () => {
      alive = false;
      off();
      clearInterval(timer);
    };
  }, [sources, update, visible]);
  return { lists, update };
}

function StatusIndicator({ kind, label }: { kind: TeamworkSidebarStatusKind; label: string }) {
  const Icon = kind === "pending" ? CircleHelp
    : kind === "failed" ? CircleAlert
      : kind === "disconnected" ? Link2Off
        : kind === "completed" ? Check : undefined;
  return (
    <span className="teamwork-sidebar-indicator" data-state={kind} role="img" aria-label={label} title={label}>
      {Icon
        ? <Icon size={13} aria-hidden="true" />
        : <span className={kind === "running" ? "agent-bus-state-dot is-running" : "teamwork-sidebar-idle-dot"} aria-hidden="true" />}
    </span>
  );
}

function usePendingCardKind(
  status: TeamworkSidebarStatus,
  enabled: boolean,
  sources: readonly TeamworkListSource[],
) {
  const node = status.kind === "pending" ? status.node : undefined;
  const needsLookup = enabled && status.kind === "pending" && status.approval.kind !== "text_reply";
  const target = needsLookup
    ? sources.find(source => source.target.connection?.identity.hubPublicKey === node?.hostPublicKey)?.target
    : undefined;
  const connection = target?.connection;
  const scope = target?.key;
  const online = connection?.state.status === "online";
  const conversationId = node?.conversationId;
  const botId = node?.botId;
  const messageId = status.kind === "pending" ? status.approval.messageId : undefined;
  const [card, setCard] = useState<{
    connection: NonNullable<typeof connection>;
    scope: string;
    conversationId: string;
    messageId: string;
    kind: "question" | "approval";
  }>();
  useEffect(() => {
    if (!connection || !scope || !conversationId || !messageId || !botId) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && !connection.isClosed && teamworkStorageTarget(connection).key === scope;
    const read = async (allowHttpFallback: boolean) => {
      if (!current()) return;
      const loaded = await loadTeamworkPendingMessage(connection, conversationId, messageId, {
        signal: controller.signal,
        allowHttpFallback,
      }).catch(() => undefined);
      if (!current() || loaded?.message?.authorId !== botId || loaded.message.conversationId !== conversationId) return;
      const inspected = inspectTeamworkPendingMessage(loaded.message);
      if (inspected.status === "pending") {
        setCard({ connection, scope, conversationId, messageId, kind: inspected.kind });
      }
    };
    void read(online);
    const off = connection.subscribeConversationHistory(conversationId, () => { void read(false); });
    return () => {
      controller.abort();
      off();
    };
  }, [botId, connection, conversationId, messageId, online, scope]);

  if (status.kind !== "pending") return;
  if (status.approval.kind === "text_reply") return "text_reply";
  if (card && card.connection === connection && card.scope === scope &&
    card.conversationId === conversationId && card.messageId === messageId) return card.kind;
}

function TeamworkWorkflowRow({
  item,
  status,
  showHosts,
  classifyCard,
  attentionSources,
  onClick,
  onContextMenu,
  onKeyDown,
}: {
  item: ListedWorkflow;
  status: TeamworkSidebarStatus;
  showHosts: boolean;
  classifyCard: boolean;
  attentionSources: readonly TeamworkListSource[];
  onClick: () => void;
  onContextMenu: (event: MouseEvent<HTMLButtonElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const kind = usePendingCardKind(status, classifyCard, attentionSources);
  const label = status.kind === "pending"
    ? kind === "question" ? t("等你回答") : kind === "text_reply" ? t("等你回复") : kind === "approval" ? t("待你确认") : t("待处理")
    : status.kind === "failed" ? t("失败")
      : status.kind === "disconnected" ? t("等待重连")
        : status.kind === "running" ? t("执行中")
          : status.kind === "completed" ? t("已完成") : t("待机");
  const hostName = showHosts ? item.source.hostName : undefined;
  const nodeLabel = status.node?.conversationTitle || status.node?.botName;
  const summary = status.kind === "idle"
    ? `${t("{0} 个节点", item.nodes.length)} · ${item.triggerMode === "watch" ? t("常驻监听") : t("按次运行")}`
    : label;
  const description = nodeLabel ? `${nodeLabel} · ${summary}` : summary;

  return (
    <button
      type="button"
      className="agent-bus-saved"
      data-state={status.kind}
      aria-label={t("打开 Team work：{0}", hostName ? `${item.name} · ${hostName}` : item.name)}
      aria-description={description}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
    >
      <span className="agent-bus-saved-icon"><Workflow size={17} aria-hidden="true" /></span>
      <span className="agent-bus-saved-copy">
        <strong>{item.name}</strong>
        <small className="teamwork-sidebar-detail" title={hostName ? `${hostName} · ${description}` : description}>
          {hostName && <><span className="teamwork-sidebar-host">{hostName}</span><span aria-hidden="true">·</span></>}
          {nodeLabel && <><span className="teamwork-sidebar-node">{nodeLabel}</span><span aria-hidden="true">·</span></>}
          <span className="teamwork-sidebar-label">{summary}</span>
        </small>
      </span>
      <StatusIndicator kind={status.kind} label={label} />
    </button>
  );
}

function TeamworkListContent({
  sources,
  attentionSources = sources,
  data,
  showHosts,
  visible,
  open,
  create,
}: {
  sources: readonly TeamworkListSource[];
  attentionSources?: readonly TeamworkListSource[];
  data: ReturnType<typeof useTeamworkSidebarLists>;
  showHosts: boolean;
  visible: boolean;
  open: (source: TeamworkListSource, workflowId: string) => void;
  create?: () => void;
}) {
  useLocale();
  const collapsed = useSyncExternalStore(subscribeCollapse, collapseSnapshot);
  const contentId = useId();
  const [, setRuntimeTick] = useState(0);
  useEffect(() => visible ? teamworkRuntime.subscribe(() => setRuntimeTick(n => n + 1)) : undefined, [visible]);

  const items: ListedWorkflow[] = sources.flatMap(source => {
    const list = data.lists[source.target.key];
    return list && list.connection === source.target.connection
      ? list.workflows.map(workflow => ({ ...workflow, source, rowKey: JSON.stringify([source.target.key, workflow.id]) }))
      : [];
  });
  const sourceIsCurrent = ({ source }: ListedWorkflow) => sources.some(({ target }) =>
    target.key === source.target.key && target.connection === source.target.connection);
  const now = Date.now();
  const rows = items.map(item => {
    const target = item.source.target;
    const live = teamworkRuntime.getRun(target, item.id);
    const latest = latestTeamworkRun(item.latestRun, live);
    // The runtime also locks changes while admitting a retry of this failed run.
    const retrying = latest?.status === "failed" && (!live ||
      (live.status === "failed" && latest.id === live.id && latest.snapshotSequence === live.snapshotSequence))
      && teamworkRuntime.isRunning(target, item.id);
    const reminders = sidebarReminders(target.key, item, latest, now);
    return { item, reminders, status: reminders.status, locked: isActiveTeamworkRun(latest) || retrying };
  });
  useEffect(() => {
    if (!visible) return;
    for (const { reminders } of rows) rememberReminders(reminders);
  }, [visible, rows]);
  const nextExpiry = rows.reduce((soonest, row) => Math.min(soonest, row.reminders.nextExpiry), Infinity);
  useEffect(() => {
    if (!visible) return;
    const refresh = () => setRuntimeTick(tick => tick + 1);
    const off = subscribeReminderChanges(refresh);
    const timer = Number.isFinite(nextExpiry) ? setTimeout(refresh, Math.max(0, nextExpiry - Date.now())) : undefined;
    return () => { off(); clearTimeout(timer); };
  }, [visible, nextExpiry]);
  const aggregate = summarizeTeamworkSidebar(rows.map(row => row.status));
  const { counts } = aggregate;
  const aggregateLabel = [
    counts.pending > 0 && t("{0} 项待处理", counts.pending),
    counts.failed > 0 && t("{0} 个工作流失败", counts.failed),
    counts.disconnected > 0 && t("{0} 个工作流等待重连", counts.disconnected),
    counts.running > 0 && t("{0} 个工作流正在运行", counts.running),
    counts.completed > 0 && t("{0} 个工作流已完成", counts.completed),
  ].filter(Boolean).join(" · ") || t("待机");

  // Right-click (or the context-menu key) on the group heading or on a workflow.
  const menuId = useId();
  const trigger = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ rowKey?: string; point: { x: number; y: number } }>();
  const [renaming, setRenaming] = useState<ListedWorkflow>();
  const [deleting, setDeleting] = useState<ListedWorkflow>();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** A workflow found deleted after a conflict; its dialog can only be closed. */
  const [missing, setMissing] = useState<string>();
  const menuRow = menu?.rowKey ? rows.find(row => row.item.rowKey === menu.rowKey) : undefined;
  const menuWorkflow = menuRow?.item;
  const deletingRow = deleting ? rows.find(row => row.item.rowKey === deleting.rowKey) : undefined;
  useEffect(() => {
    if (!visible) setMenu(undefined);
  }, [visible]);
  const openMenu = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, rowKey?: string) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const point = "clientX" in event && event.clientX ? { x: event.clientX, y: event.clientY } : { x: rect.left, y: rect.bottom };
    trigger.current = event.currentTarget;
    setError("");
    setMenu({ rowKey, point });
  };
  const menuKeys = (event: KeyboardEvent<HTMLElement>, rowKey?: string) => {
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
    event.preventDefault();
    event.stopPropagation();
    openMenu(event, rowKey);
  };
  const failure = (reason: unknown) =>
    reason instanceof HubHttpError && reason.code === "teamwork_active_run"
      ? t("运行中的工作流不能修改运行模式或删除。")
      : reason instanceof HubHttpError && reason.status === 409
        ? t("工作流已在别处修改，已读取最新版本，请核对后再试。")
        : t("操作失败（{0}）", reason instanceof Error ? reason.message : String(reason));
  const change = async (workflow: ListedWorkflow, task: () => Promise<unknown>) => {
    if (!sourceIsCurrent(workflow)) return false;
    const { source, rowKey } = workflow;
    const { target } = source;
    setBusy(true);
    setError("");
    try {
      await task();
      return true;
    } catch (reason) {
      setError(failure(reason));
      if (reason instanceof HubHttpError && reason.status === 409) {
        // A version conflict leaves the dialog or menu holding an old copy, so
        // trying again would fail the same way. Read the latest copy; the name
        // being typed stays as it is.
        const list = await listTeamworkWorkflows(target).catch(() => undefined);
        if (list) {
          data.update(target, list);
          const latest = list.find(item => item.id === workflow.id);
          if (latest) {
            setRenaming(current => (current?.rowKey === rowKey ? { ...latest, source, rowKey } : current));
            setDeleting(current => (current?.rowKey === rowKey ? { ...latest, source, rowKey } : current));
          } else {
            setMissing(rowKey);
            setError(t("这个工作流已被删除。"));
          }
        }
      }
      return false;
    } finally {
      setBusy(false);
    }
  };
  const setTriggerMode = (workflow: ListedWorkflow, triggerMode: TeamworkTriggerMode) => {
    if (workflow.triggerMode === triggerMode) return;
    void change(workflow, () => updateTeamworkDraft(workflow, { ...workflowConfig(workflow), triggerMode }, workflow.source.target)).then(done => {
      if (done) setMenu(undefined);
    });
  };

  if (!items.length) return null;

  return (
    <section className="conversation-folder teamwork-list" aria-label="Team work">
      {items.length > 0 && (
        <header className="agent-bus-group-heading">
          <button
            className="folder-heading agent-bus-list-toggle"
            aria-label={collapsed ? t("展开 Team work 列表") : t("收起 Team work 列表")}
            aria-description={aggregateLabel}
            aria-expanded={!collapsed}
            aria-controls={contentId}
            onClick={toggleCollapsed}
            onContextMenu={event => {
              event.preventDefault();
              event.stopPropagation();
              openMenu(event);
            }}
            onKeyDown={event => menuKeys(event)}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            <span className="folder-label">
              <span className="folder-name">Team work</span>
              <span className="folder-count agent-bus-list-count" title={t("{0} 个工作流", items.length)}>
                {items.length}
              </span>
            </span>
            {aggregate.kind !== "idle" && (
              <span className="teamwork-sidebar-aggregate">
                <StatusIndicator kind={aggregate.kind} label={aggregateLabel} />
                {counts.pending > 0 && <span className="teamwork-sidebar-pending-count" aria-hidden="true">{counts.pending}</span>}
              </span>
            )}
          </button>
          {create && (
            <button className="icon-button" aria-label={t("新建 Team work")} onClick={create}>
              <Plus size={15} />
            </button>
          )}
        </header>
      )}
      <div id={contentId} hidden={collapsed}>
        <div className="agent-bus-host-list">
          {rows.map(({ item, status }) => (
            <TeamworkWorkflowRow
              key={item.rowKey}
              item={item}
              status={status}
              showHosts={showHosts}
              classifyCard={visible && !collapsed}
              attentionSources={attentionSources}
              onClick={() => open(item.source, item.id)}
              onContextMenu={event => {
                event.preventDefault();
                event.stopPropagation();
                openMenu(event, item.rowKey);
              }}
              onKeyDown={event => menuKeys(event, item.rowKey)}
            />
          ))}
        </div>
      </div>
      {menu && (menuWorkflow || !menu.rowKey) && (
        <DesktopMenu
          id={menuId}
          label={t("Team work 操作")}
          open
          close={() => {
            if (!busy) setMenu(undefined);
          }}
          trigger={trigger}
          placement="down-start"
          point={menu.point}
          className="folder-actions-menu sidebar-list-menu teamwork-list-menu"
        >
          {menuRow && menuWorkflow ? (
            <>
              <p className="folder-action-name">{menuWorkflow.name}</p>
              <button type="button" disabled={busy} onClick={() => { setMenu(undefined); open(menuWorkflow.source, menuWorkflow.id); }}>
                <ExternalLink size={18} />
                <span>{t("打开")}</span>
              </button>
              <button type="button" disabled={busy} onClick={() => { setMenu(undefined); setError(""); setName(menuWorkflow.name); setRenaming(menuWorkflow); }}>
                <Pencil size={18} />
                <span>{t("重命名")}</span>
              </button>
              {(["manual", "watch"] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  data-menu-keep
                  aria-pressed={menuWorkflow.triggerMode === mode}
                  disabled={busy || menuRow.locked}
                  onClick={() => setTriggerMode(menuWorkflow, mode)}
                >
                  {menuWorkflow.triggerMode === mode ? <Check size={18} /> : <span style={{ width: 18, flex: "none" }} aria-hidden="true" />}
                  <span>{mode === "watch" ? t("常驻监听") : t("按次运行")}</span>
                </button>
              ))}
              <button type="button" className="danger" disabled={busy || menuRow.locked} onClick={() => { setMenu(undefined); setError(""); setDeleting(menuWorkflow); }}>
                <Trash2 size={18} />
                <span>{t("删除")}</span>
              </button>
              {menuRow.locked && <p className="folder-action-note">{t("运行中的工作流不能修改运行模式或删除。")}</p>}
            </>
          ) : (
            <>
              <p className="folder-action-name">Team work</p>
              {create && (
                <button type="button" onClick={() => { setMenu(undefined); create(); }}>
                  <Plus size={18} />
                  <span>{t("新建 Team work")}</span>
                </button>
              )}
              <button type="button" onClick={() => { setMenu(undefined); toggleCollapsed(); }}>
                {collapsed ? <ChevronsUpDown size={18} /> : <ChevronsDownUp size={18} />}
                <span>{collapsed ? t("展开 Team work 列表") : t("收起 Team work 列表")}</span>
              </button>
            </>
          )}
          {error && <p className="error-text folder-action-note" role="alert">{error}</p>}
        </DesktopMenu>
      )}
      {renaming && sourceIsCurrent(renaming) && (
        <CreationDialog title={t("重命名 Team work")} close={() => { if (!busy) setRenaming(undefined); }} busy={busy} returnFocus={trigger} showHost={false} className="folder-dialog teamwork-list-dialog">
          <form
            className="folder-name-form"
            onSubmit={event => {
              event.preventDefault();
              const next = name.trim();
              if (!next || busy || missing === renaming.rowKey) return;
              if (next === renaming.name) { setRenaming(undefined); return; }
              void change(renaming, () => updateTeamworkDraft(renaming, { ...workflowConfig(renaming), name: next }, renaming.source.target)).then(done => {
                if (done) setRenaming(undefined);
              });
            }}
          >
            <label>
              {t("工作流名称")}
              <input
                autoFocus
                value={name}
                maxLength={80}
                required
                disabled={busy}
                onChange={event => setName(event.target.value)}
                onKeyDown={event => {
                  // Enter that confirms an IME candidate must not submit.
                  if (event.key === "Enter" && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.preventDefault();
                }}
              />
            </label>
            {error && <p className="error-text" role="alert">{error}</p>}
            <footer className="teamwork-dialog-actions">
              <button type="button" disabled={busy} onClick={() => setRenaming(undefined)}>{t("取消")}</button>
              <button type="submit" className="primary" disabled={busy || !name.trim() || missing === renaming.rowKey}>{t("保存")}</button>
            </footer>
          </form>
        </CreationDialog>
      )}
      {deleting && sourceIsCurrent(deleting) && (
        <CreationDialog title={t("删除 Team work")} close={() => { if (!busy) setDeleting(undefined); }} busy={busy} returnFocus={trigger} showHost={false} className="folder-dialog teamwork-list-dialog">
          <p className="teamwork-dialog-lead">{t("删除「{0}」？", deleting.name)}</p>
          <p className="teamwork-dialog-note">{t("运行记录会一起删除，原对话不受影响。")}</p>
          {error && <p className="error-text" role="alert">{error}</p>}
          <footer className="teamwork-dialog-actions">
            <button type="button" disabled={busy} onClick={() => setDeleting(undefined)}>{t("取消")}</button>
            <button
              type="button"
              className="danger"
              disabled={busy || deletingRow?.locked || missing === deleting.rowKey}
              onClick={() => {
                void change(deleting, () => deleteTeamworkDraft(deleting, deleting.source.target)).then(done => {
                  if (done) setDeleting(undefined);
                });
              }}
            >
              {t("删除")}
            </button>
          </footer>
        </CreationDialog>
      )}
    </section>
  );
}

/** A failure in the list hides it instead of blanking the whole sidebar. */
export function TeamworkList(props: Parameters<typeof TeamworkListContent>[0]) {
  return (
    <TeamworkErrorBoundary>
      <TeamworkListContent {...props} />
    </TeamworkErrorBoundary>
  );
}
