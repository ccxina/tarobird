import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react";
import { Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, ExternalLink, Pencil, Plus, Trash2, Workflow } from "lucide-react";
import type { TeamworkTriggerMode, TeamworkWorkflow } from "../../../src/client-protocol/teamwork.js";
import { CreationDialog } from "../CreationDialog.js";
import { DesktopMenu } from "../DesktopMenu.js";
import { HubHttpError } from "../http-error.js";
import { t, useLocale } from "../i18n.js";
import {
  deleteTeamworkDraft,
  listTeamworkWorkflows,
  subscribeTeamworksChanged,
  updateTeamworkDraft,
  workflowConfig,
  type TeamworkStorageTarget,
} from "./storage.js";
import { teamworkRuntime } from "./runtime-manager.js";
import { TeamworkErrorBoundary } from "./TeamworkErrorBoundary.js";
import "../conversation-folders.css";
import "../agent-bus.css";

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

function TeamworkListContent({
  sources,
  data,
  showHosts,
  visible,
  open,
  create,
}: {
  sources: readonly TeamworkListSource[];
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
  const isRunning = (w: ListedWorkflow) => teamworkRuntime.isRunning(w.source.target, w.id) || w.latestRun?.status === "running" || w.latestRun?.status === "watching";
  const running = items.filter(isRunning).length;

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
  const menuWorkflow = menu?.rowKey ? items.find(item => item.rowKey === menu.rowKey) : undefined;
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
            {running > 0 && (
              <span
                className="agent-bus-state-dot is-running"
                role="img"
                aria-label={t("{0} 个工作流正在运行", running)}
                title={t("{0} 个工作流正在运行", running)}
              />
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
          {items.map(item => (
            <button
              key={item.rowKey}
              className="agent-bus-saved"
              aria-label={t("打开 Team work：{0}", showHosts ? `${item.name} · ${item.source.hostName}` : item.name)}
              aria-description={isRunning(item) ? t("执行中") : undefined}
              onClick={() => open(item.source, item.id)}
              onContextMenu={event => {
                event.preventDefault();
                event.stopPropagation();
                openMenu(event, item.rowKey);
              }}
              onKeyDown={event => menuKeys(event, item.rowKey)}
            >
              <span className="agent-bus-saved-icon">
                <Workflow size={17} />
              </span>
              <span className="agent-bus-saved-copy">
                <strong>{item.name}</strong>
                <small>
                  {showHosts && `${item.source.hostName} · `}{t("{0} 个节点", item.nodes.length)} · {item.triggerMode === "watch" ? t("常驻监听") : t("按次运行")}
                </small>
              </span>
              <span
                className={`agent-bus-state-dot ${isRunning(item) ? "is-running" : ""}`}
                title={isRunning(item) ? t("执行中") : undefined}
              />
            </button>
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
          {menuWorkflow ? (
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
                  disabled={busy || isRunning(menuWorkflow)}
                  onClick={() => setTriggerMode(menuWorkflow, mode)}
                >
                  {menuWorkflow.triggerMode === mode ? <Check size={18} /> : <span style={{ width: 18, flex: "none" }} aria-hidden="true" />}
                  <span>{mode === "watch" ? t("常驻监听") : t("按次运行")}</span>
                </button>
              ))}
              <button type="button" className="danger" disabled={busy || isRunning(menuWorkflow)} onClick={() => { setMenu(undefined); setError(""); setDeleting(menuWorkflow); }}>
                <Trash2 size={18} />
                <span>{t("删除")}</span>
              </button>
              {isRunning(menuWorkflow) && <p className="folder-action-note">{t("运行中的工作流不能修改运行模式或删除。")}</p>}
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
              disabled={busy || isRunning(deleting) || missing === deleting.rowKey}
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
