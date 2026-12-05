import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronRight, Plus, Workflow } from "lucide-react";
import type { TeamworkWorkflow } from "../../../src/client-protocol/teamwork.js";
import { t, useLocale } from "../i18n.js";
import { listTeamworkWorkflows, subscribeTeamworksChanged, type TeamworkStorageTarget } from "./storage.js";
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

/** Sidebar entry list replacing the former Agent Bus list with Team work workflows. */
function TeamworkListContent({
  target,
  visible,
  open,
  create,
}: {
  target: TeamworkStorageTarget;
  visible: boolean;
  open: (workflowId?: string) => void;
  create?: () => void;
}) {
  useLocale();
  const collapsed = useSyncExternalStore(subscribeCollapse, collapseSnapshot);
  const contentId = useId();
  const [items, setItems] = useState<TeamworkWorkflow[]>([]);
  const [, setRuntimeTick] = useState(0);
  useEffect(() => teamworkRuntime.subscribe(() => setRuntimeTick(n => n + 1)), []);
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    const load = () => {
      void listTeamworkWorkflows(target).then(list => {
        if (alive) setItems(list);
      });
    };
    load();
    const off = subscribeTeamworksChanged(load);
    const timer = setInterval(load, 8000);
    return () => {
      alive = false;
      off();
      clearInterval(timer);
    };
  }, [target, visible]);

  const running = items.filter(w => teamworkRuntime.isRunning(target, w.id) || w.latestRun?.status === "running" || w.latestRun?.status === "watching").length;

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
              key={item.id}
              className="agent-bus-saved"
              aria-label={t("打开 Team work：{0}", item.name)}
              onClick={() => open(item.id)}
            >
              <span className="agent-bus-saved-icon">
                <Workflow size={17} />
              </span>
              <span className="agent-bus-saved-copy">
                <strong>{item.name}</strong>
                <small>
                  {t("{0} 个节点", item.nodes.length)} · {item.triggerMode === "watch" ? t("常驻监听") : t("按次运行")}
                </small>
              </span>
              <span
                className={`agent-bus-state-dot ${teamworkRuntime.isRunning(target, item.id) || item.latestRun?.status === "running" || item.latestRun?.status === "watching" ? "is-running" : ""}`}
              />
            </button>
          ))}
        </div>
      </div>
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
