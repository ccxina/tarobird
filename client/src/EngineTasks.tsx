import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  AtSign,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Code2,
  Eye,
  GitBranch,
  Layers,
  LayoutList,
  MoreHorizontal,
  RefreshCw,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  engineTaskControlResultSchema,
  engineTaskDetailResponseSchema,
  engineTaskSnapshotSchema,
  type EngineTask,
  type EngineTaskDetail,
  type EngineTaskDetailEntry,
  type EngineTaskSnapshot,
  type SwarmMember,
  type SwarmMemberState,
  type SwarmSnapshot,
} from "../../src/client-protocol/engine-tasks.js";
import { swarmMemberStatusCopy } from "../../src/client-protocol/swarm-member-status.js";
import type { HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { randomNonce } from "./identity.js";
import { queueRequest } from "./prompt-queue-request.js";
import { affectedBackgroundTasks } from "./turn-stop.js";
import { formatRunDuration } from "./run-presentation.js";
import { t, useLocale } from "./i18n.js";
import "./engine-tasks.css";

type StopReceipt = { requestId: string; state: "waiting" | "accepted" | "unknown" | "rejected"; retryable?: boolean };
const receipts = new WeakMap<HubConnection, Map<string, StopReceipt>>();
function requestStore(connection: HubConnection) { let values = receipts.get(connection); if (!values) { values = new Map(); receipts.set(connection, values); } return values; }
export function swarmMemberStateLabel(state: SwarmMemberState, active?: boolean): string {
  return t(swarmMemberStatusCopy(state, active).zh);
}

export function engineTaskStatus(task: Pick<EngineTask, "status" | "swarmState">, swarmActive?: boolean) {
  if (task.swarmState) return swarmMemberStateLabel(task.swarmState, swarmActive);
  return t(task.status === "running" ? "执行中" : task.status === "done" ? "已完成" : task.status === "stopped" ? "已停止" : task.status === "error" ? "失败" : "状态待确认");
}

function swarmStateTone(state?: SwarmMemberState, fallbackStatus?: EngineTask["status"]): string {
  if (state) return `is-${state === "working" ? "running" : state === "killed" ? "stopped" : state}`;
  return `is-${fallbackStatus ?? "unknown"}`;
}

function swarmSourceLabel(source: SwarmSnapshot["source"]): string {
  if (source === "merged") return t("来源：ACP + 本地看板");
  if (source === "files") return t("来源：本地看板");
  return t("来源：ACP");
}

function shortTaskId(taskId: string): string {
  return taskId.length > 8 ? `#${taskId.slice(-6)}` : `#${taskId}`;
}

function sortTasksForView(tasks: EngineTask[]): EngineTask[] {
  const rank = (task: EngineTask): number => {
    if (task.swarmState === "working" || task.status === "running" && task.swarmState !== "waiting" && task.swarmState !== "paused") return 0;
    if (task.swarmState === "waiting") return 1;
    if (task.swarmState === "paused") return 2;
    if (task.status === "done") return 3;
    return 4;
  };
  return [...tasks].sort((a, b) => rank(a) - rank(b) || (a.startedAt ?? a.updatedAt) - (b.startedAt ?? b.updatedAt));
}

function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

function formatTimeStamp(ts?: number): string {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** Small conversation-local task switcher. Poll only while this pane is visible;
 * a missing/failed poll never manufactures a task completion. */
export function EngineTasks({ connection, conversationId, botId, active, online, available, activity, openRequest = 0, openTab, onOpenRequestConsumed, dock, hasActiveGroups = false, compactLabel = false, onMentionWorker, onSwarmMembersChange }: {
  connection: HubConnection; conversationId: string; botId: string; active: boolean; online: boolean; available: boolean; activity: string; openRequest?: number; openTab?: "tasks" | "board"; onOpenRequestConsumed?: (id: number) => void; dock?: ReactNode; hasActiveGroups?: boolean; compactLabel?: boolean; onMentionWorker?: (name: string) => void; onSwarmMembersChange?: (members: SwarmMember[]) => void;
}) {
  useLocale();
  const [snapshot, setSnapshot] = useState<EngineTaskSnapshot>(), [opened, setOpened] = useState(false), [refresh, setRefresh] = useState(0);
  const [stale, setStale] = useState(false), [error, setError] = useState(""), [revision, setRevision] = useState(0), [bulk, setBulk] = useState(false);
  const [tab, setTab] = useState<"tasks" | "board">("tasks");
  const [workerFilter, setWorkerFilter] = useState<string>("all");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [workflowReturnId, setWorkflowReturnId] = useState<string | null>(null);
  const [detailState, setDetailState] = useState<{ taskId: string; loading: boolean; supported: boolean; detail: EngineTaskDetail | null; error: boolean } | null>(null);
  const [detailRefresh, setDetailRefresh] = useState(0);
  const [collapsedWorkflows, setCollapsedWorkflows] = useState<Record<string, boolean>>({});
  const [collapsedBatches, setCollapsedBatches] = useState<Record<string, boolean>>({});
  const [liveNow, setLiveNow] = useState(Date.now);
  const trigger = useRef<HTMLButtonElement>(null), alive = useRef(true), busy = useRef(new Set<string>()), pendingMention = useRef<string | undefined>(undefined);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const detailStateRef = useRef(detailState);
  detailStateRef.current = detailState;
  const route = `/api/conversations/${conversationId}/tasks`, stops = requestStore(connection), receiptKey = (id: string) => `${conversationId}:${botId}:${id}`;
  useEffect(() => { alive.current = true; return () => { alive.current = false; onSwarmMembersChange?.([]); }; }, [onSwarmMembersChange]);
  useEffect(() => { if (!active) { setOpened(false); setSelectedTaskId(null); setWorkflowReturnId(null); } }, [active]);
  useEffect(() => { if (!opened) { setSelectedTaskId(null); setWorkflowReturnId(null); } }, [opened]);
  // Deliver @worker mention after CreationDialog's useLayoutEffect unmount
  // cleanup finishes restoring modal focus, so composer focus is not stolen back.
  useEffect(() => {
    if (!opened && pendingMention.current) {
      const name = pendingMention.current;
      pendingMention.current = undefined;
      onMentionWorker?.(name);
    }
  }, [opened, onMentionWorker]);
  const triggerMentionWorker = (name: string) => {
    if (!onMentionWorker) return;
    pendingMention.current = name;
    setOpened(false);
  };
  // Opening is a one-shot UI request. Retaining it in App would reopen a closed
  // dialog when this keyed conversation remounts after navigation or search.
  useEffect(() => {
    if (openRequest && active) {
      setOpened(true);
      if (openTab) setTab(openTab);
      onOpenRequestConsumed?.(openRequest);
    }
  }, [openRequest, openTab, active, onOpenRequestConsumed]);
  useEffect(() => {
    if (!active || !available || !online) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>; let unsupported = false, hasRunning = false;
    const load = async () => {
      const request = queueRequest([controller.signal], 8000);
      try {
        // `swarmTasks=1&taskDetails=1`: opt into Swarm and workflow/subagent metadata; older Hosts ignore unknown params.
        const value = engineTaskSnapshotSchema.parse(await request.wait(connection.http(`${route}?botId=${encodeURIComponent(botId)}&swarmTasks=1&taskDetails=1`, { signal: request.signal })));
        if (!controller.signal.aborted) {
          // Only an explicit terminal event can retire a stop receipt. An empty
          // snapshot during reconnect must not permit a duplicate mutation.
          for (const task of value.tasks) if (["done", "error", "stopped"].includes(task.status)) stops.delete(receiptKey(task.id));
          for (const task of value.tasks) { const receipt = stops.get(receiptKey(task.id)); if (receipt?.state === "unknown") receipt.retryable = task.status === "running"; }
          if (!value.swarm?.active) stops.delete(receiptKey("swarm"));
          else {
            const swarmReceipt = stops.get(receiptKey("swarm"));
            if (swarmReceipt?.state === "unknown") swarmReceipt.retryable = true;
          }
          setSnapshot(value); setStale(false); unsupported = !value.supported;
          hasRunning = value.tasks.some(task => task.status === "running") || !!value.recovery || !!value.swarm?.active;
          onSwarmMembersChange?.(value.swarm?.active ? value.swarm.members : []);
        }
      } catch { if (!controller.signal.aborted) setStale(true); }
      finally {
        request.dispose();
        if (!controller.signal.aborted && !unsupported) timer = setTimeout(() => void load(), opened ? 1500 : activity || hasRunning ? 4000 : 30_000);
      }
    };
    void load(); return () => { controller.abort(); clearTimeout(timer); };
  }, [connection, conversationId, botId, active, online, available, activity, opened, refresh, onSwarmMembersChange]);

  // On-demand read-only task detail loader with 2s live auto-refresh while running (4s retry on transient errors).
  useEffect(() => {
    if (!opened || !active || !online || !selectedTaskId) {
      if (!selectedTaskId) setDetailState(null);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const taskId = selectedTaskId;
    let lastKnownRunning = (detailStateRef.current?.taskId === taskId ? detailStateRef.current.detail?.status === "running" : undefined)
      ?? (snapshotRef.current?.tasks.find((item) => item.id === taskId)?.status === "running");
    setDetailState(prev => prev && prev.taskId === taskId ? { ...prev, error: false } : { taskId, loading: true, supported: true, detail: null, error: false });
    const loadDetail = async () => {
      const request = queueRequest([controller.signal], 10_000);
      let stillRunning = false;
      let nextDelayMs = 2000;
      try {
        const res = engineTaskDetailResponseSchema.parse(await request.wait(
          connection.http(`${route}/${encodeURIComponent(taskId)}?botId=${encodeURIComponent(botId)}`, { signal: request.signal }),
        ));
        if (!controller.signal.aborted) {
          stillRunning = res.detail?.status === "running";
          lastKnownRunning = stillRunning;
          setDetailState({ taskId, loading: false, supported: res.supported, detail: res.detail, error: false });
        }
      } catch {
        if (!controller.signal.aborted) {
          const currentDetail = detailStateRef.current?.taskId === taskId ? detailStateRef.current.detail : null;
          const snapTask = snapshotRef.current?.tasks.find((item) => item.id === taskId);
          stillRunning = currentDetail ? currentDetail.status === "running" : snapTask ? snapTask.status === "running" : lastKnownRunning;
          nextDelayMs = 4000;
          setDetailState(prev => ({
            taskId,
            loading: false,
            supported: prev?.taskId === taskId ? prev.supported : true,
            detail: prev?.taskId === taskId ? prev.detail : null,
            error: true,
          }));
        }
      } finally {
        request.dispose();
        if (!controller.signal.aborted && stillRunning) {
          timer = setTimeout(() => void loadDetail(), nextDelayMs);
        }
      }
    };
    void loadDetail();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [connection, route, botId, opened, active, online, selectedTaskId, detailRefresh]);

  const swarm = snapshot?.swarm;
  useEffect(() => {
    if (snapshot && !swarm && tab === "board") setTab("tasks");
  }, [snapshot, swarm, tab]);

  const openTaskDetail = (taskId: string, fromWorkflowId?: string | null) => {
    setWorkflowReturnId(fromWorkflowId ?? null);
    setSelectedTaskId(taskId);
  };

  const stop = async (task: EngineTask, retry = false) => {
    if (!online || !active || stale || !task.canStop || task.status !== "running" || busy.current.has(task.id)) return;
    const key = receiptKey(task.id), previous = stops.get(key);
    if (retry && !previous?.retryable) return;
    const entry: StopReceipt = { requestId: previous && !retry && previous.state !== "rejected" ? previous.requestId : randomNonce(), state: "waiting" };
    stops.set(key, entry); busy.current.add(task.id); setRevision(value => value + 1); setError("");
    const request = queueRequest([], 15_000);
    try {
      const result = engineTaskControlResultSchema.parse(await request.wait(connection.http(route, { method: "POST", body: JSON.stringify({ botId, taskId: task.id, requestId: entry.requestId }), signal: request.signal })));
      entry.state = result.outcome;
      if (result.outcome === "rejected" && alive.current) setError(t("此任务已结束或当前无法停止，请刷新状态。"));
    } catch { entry.state = "unknown"; }
    finally {
      request.dispose(); busy.current.delete(task.id);
      if (alive.current) { setRevision(value => value + 1); setRefresh(value => value + 1); }
    }
  };
  const stopSwarm = async (retry = false) => {
    if (!online || !active || stale || !swarm?.active || busy.current.has("swarm")) return;
    const key = receiptKey("swarm"), previous = stops.get(key);
    if (retry && !previous?.retryable) return;
    const entry: StopReceipt = { requestId: previous && !retry && previous.state !== "rejected" ? previous.requestId : randomNonce(), state: "waiting" };
    stops.set(key, entry); busy.current.add("swarm"); setRevision(value => value + 1); setError("");
    const request = queueRequest([], 15_000);
    try {
      const result = engineTaskControlResultSchema.parse(await request.wait(connection.http(route, { method: "POST", body: JSON.stringify({ botId, taskId: "swarm", requestId: entry.requestId }), signal: request.signal })));
      entry.state = result.outcome;
      if (result.outcome === "rejected" && alive.current) setError(t("未能停止 Swarm（可能已结束），请刷新状态。"));
    } catch { entry.state = "unknown"; }
    finally {
      request.dispose(); busy.current.delete("swarm");
      if (alive.current) { setRevision(value => value + 1); setRefresh(value => value + 1); }
    }
  };

  const tasks = snapshot?.tasks ?? [];
  const running = tasks.filter(task => task.status === "running");
  const liveActiveAgents = useMemo(
    () => tasks.filter(task => task.status === "running" && task.taskKind === "subagent" && !task.swarmState && task.inspectable),
    [tasks],
  );
  useEffect(() => {
    if (!active || !online || liveActiveAgents.length === 0) return;
    setLiveNow(Date.now());
    const timer = setInterval(() => setLiveNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, online, liveActiveAgents.length]);
  // Separate workflow trees, grouped parallel subagent batches, regular tasks, and Swarm helper tasks.
  const workflowIds = useMemo(() => new Set(tasks.filter(task => task.taskKind === "workflow").map(task => task.id)), [tasks]);
  const topLevelRunning = running.filter(task => !(task.parentId && workflowIds.has(task.parentId)));
  const runningCount = topLevelRunning.length || running.length;
  const activeWorkflow = topLevelRunning.find(task => task.taskKind === "workflow");
  const background = running.filter(task => task.mode === "background" && !task.parentId && task.canStop);
  const workflowChildrenMap = useMemo(() => {
    const map = new Map<string, EngineTask[]>();
    for (const task of tasks) {
      if (task.parentId && workflowIds.has(task.parentId)) {
        const list = map.get(task.parentId) ?? [];
        list.push(task);
        map.set(task.parentId, list);
      }
    }
    return map;
  }, [tasks, workflowIds]);

  const primaryTasks = useMemo(() => sortTasksForView(tasks.filter(task => !task.helper && !(task.parentId && workflowIds.has(task.parentId)))), [tasks, workflowIds]);
  const helperTasks = useMemo(() => sortTasksForView(tasks.filter(task => !!task.helper)), [tasks]);

  // Group standalone parallel subagents by spawn batch (`groupKey`) when >= 2 share a batch.
  const groupedPrimaryItems = useMemo(() => {
    const batchCounts = new Map<string, number>();
    for (const task of primaryTasks) {
      if (task.groupKey && task.taskKind === "subagent" && !task.swarmState) {
        batchCounts.set(task.groupKey, (batchCounts.get(task.groupKey) ?? 0) + 1);
      }
    }
    const items: Array<{ kind: "single"; task: EngineTask } | { kind: "batch"; groupKey: string; tasks: EngineTask[] }> = [];
    const emittedBatches = new Set<string>();
    for (const task of primaryTasks) {
      if (task.groupKey && task.taskKind === "subagent" && !task.swarmState && (batchCounts.get(task.groupKey) ?? 0) >= 2) {
        if (emittedBatches.has(task.groupKey)) continue;
        emittedBatches.add(task.groupKey);
        const members = primaryTasks.filter(candidate => candidate.groupKey === task.groupKey && candidate.taskKind === "subagent" && !candidate.swarmState);
        items.push({ kind: "batch", groupKey: task.groupKey, tasks: members });
      } else {
        items.push({ kind: "single", task });
      }
    }
    return items;
  }, [primaryTasks]);

  const swarmWorkersRunning = tasks.filter(task => task.swarmState && task.status === "running").length;
  const affected = activity ? affectedBackgroundTasks(snapshot) : [];
  const canStopIndividually = affected.some(task => task.canStop);
  const stopNotice = affected.length
    ? canStopIndividually
      ? t("停止当前轮次也会结束 {0} 个后台{1}；可在任务列表单独停止。", affected.length, t(snapshot?.foregroundStopScope === "all" ? "任务" : "子代理"))
      : t("停止当前轮次也会结束 {0} 个后台{1}。", affected.length, t(snapshot?.foregroundStopScope === "all" ? "任务" : "子代理"))
    : "";
  const stopBackground = async () => {
    // Capture this explicit selection. Tasks started after the click are not
    // implicitly added to a destructive operation or its retry.
    const selected = [...background]; setBulk(true);
    await Promise.allSettled(selected.map(task => stop(task)));
    if (alive.current) setBulk(false);
  };
  const showNative = available && (snapshot?.supported !== false || opened) && (tasks.length > 0 || !!swarm || !!snapshot?.recovery || opened);
  const boardWorkers = useMemo(() => {
    if (!swarm) return [];
    const seen = new Map<string, string>();
    for (const member of swarm.members) {
      if (member.name.toLowerCase() !== "system") seen.set(member.name.toLowerCase(), member.name);
    }
    for (const post of swarm.posts) {
      if (post.author.toLowerCase() !== "system" && !seen.has(post.author.toLowerCase())) seen.set(post.author.toLowerCase(), post.author);
    }
    return [...seen.values()];
  }, [swarm]);
  const filteredPosts = useMemo(() => {
    if (!swarm) return [];
    if (workerFilter === "all") return swarm.posts;
    const key = workerFilter.toLowerCase();
    return swarm.posts.filter(post =>
      post.author.toLowerCase() === key || (post.mentions ?? []).some(mention => mention.toLowerCase() === key),
    );
  }, [swarm, workerFilter]);

  if (!showNative && !dock) return null;
  // The dock counts one saved group; native tasks cover the whole conversation.
  // Do not sum them or guess correspondence from labels, time, or task counts.
  const compact = !!dock || hasActiveGroups;
  const uncertain = !online || stale;
  const shellCount = running.filter(task => task.kind === "shell" && task.mode === "background" && !task.parentId).length;
  const swarmRunningCount = swarmWorkersRunning || runningCount;
  const baseRunningLabel = t(compactLabel ? "{0} 运行中" : "{0} 个任务执行中", runningCount);
  const triggerLabel = snapshot?.recovery
    ? t("停止尚未确认")
    : swarm?.active
      ? (compactLabel ? `Swarm (${swarmRunningCount})` : t("Swarm · {0} 运行中", swarmRunningCount))
      : runningCount
        ? (activeWorkflow?.progress && !compactLabel ? `${baseRunningLabel} · ${activeWorkflow.progress}` : baseRunningLabel)
        : swarm
          ? (swarm.statusText === "Stopped by user" ? t("Swarm 已停止") : t("Swarm 已结束"))
          : t(compactLabel ? "任务" : "子代理与后台任务");
  const managementDescription = [
    t("查看全部任务"),
    snapshot?.recovery ? t("停止尚未确认") : runningCount ? (activeWorkflow?.progress ? `${t("{0} 个任务执行中", runningCount)} · ${activeWorkflow.progress}` : t("{0} 个任务执行中", runningCount)) : "",
    uncertain && t("状态待确认"),
  ].filter(Boolean).join(" · ");
  const swarmStopReceipt = stops.get(receiptKey("swarm"));
  const swarmStopPending = busy.current.has("swarm");

  const renderWorkflowCard = (task: EngineTask) => {
    const children = workflowChildrenMap.get(task.id) ?? [];
    const isCollapsed = collapsedWorkflows[task.id] ?? false;
    const phaseGroups: Array<{ name: string; agents: EngineTask[] }> = [];
    const phaseMap = new Map<string, EngineTask[]>();
    for (const child of children) {
      const name = child.phase || t("默认阶段");
      let list = phaseMap.get(name);
      if (!list) {
        list = [];
        phaseMap.set(name, list);
        phaseGroups.push({ name, agents: list });
      }
      list.push(child);
    }
    const toneClass = swarmStateTone(undefined, task.status);
    return (
      <article className={`engine-task engine-task-workflow ${toneClass}`} key={task.id} aria-label={task.label}>
        <div className="engine-task-title">
          <Layers size={16}/>
          <strong>{task.label}</strong>
          <span className="engine-task-status">{task.status === "done" && <Check size={12}/>} {engineTaskStatus(task)}</span>
        </div>
        <div className="engine-task-chips">
          <span className="engine-task-chip">{t("工作流")}</span>
          {task.phase && <span className="engine-task-chip">{t("阶段：{0}", task.phase)}</span>}
          {children.length > 0 && <span className="engine-task-chip">{t("{0} 路代理", children.length)}</span>}
        </div>
        <div className="engine-task-meta">
          <span>{task.progress || t("后台执行")}</span>
          {(task.startedAt ?? task.updatedAt) ? <time dateTime={new Date(task.startedAt ?? task.updatedAt).toISOString()}>{new Date(task.startedAt ?? task.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time> : null}
        </div>
        <div className="engine-task-actions">
          {task.inspectable && (
            <button type="button" className="engine-task-inspect" onClick={() => openTaskDetail(task.id)}>
              <Eye size={13}/>{t("查看工作流日志与脚本")}
            </button>
          )}
          {children.length > 0 && (
            <button
              type="button"
              className="engine-task-toggle"
              aria-expanded={!isCollapsed}
              onClick={() => setCollapsedWorkflows(prev => ({ ...prev, [task.id]: !isCollapsed }))}
            >
              {isCollapsed ? <ChevronRight size={13}/> : <ChevronDown size={13}/>}
              {isCollapsed ? t("展开 {0} 路代理", children.length) : t("收起代理树")}
            </button>
          )}
        </div>
        {children.length > 0 && !isCollapsed && (
          <div className="workflow-tree" role="region" aria-label={t("工作流并行代理树")}>
            {phaseGroups.map(phase => (
              <div className="workflow-phase" key={phase.name}>
                <div className="workflow-phase-header">
                  <span className="workflow-phase-name">{phase.name}</span>
                  <span className="workflow-phase-count">
                    {phase.agents.filter(a => a.status === "running").length > 0
                      ? t("{0}/{1} 运行中", phase.agents.filter(a => a.status === "running").length, phase.agents.length)
                      : t("{0}/{1} 已完成", phase.agents.filter(a => a.status === "done").length, phase.agents.length)}
                  </span>
                </div>
                <div className="workflow-agent-list">
                  {phase.agents.map(agent => {
                    const rowTone = swarmStateTone(undefined, agent.status);
                    const content = (
                      <>
                        <div className="workflow-agent-top">
                          <span className={`workflow-agent-dot ${rowTone}`} aria-hidden="true"/>
                          <strong className="workflow-agent-role">{agent.role || agent.label}</strong>
                          {agent.typeName && <span className="engine-task-chip">{agent.typeName}</span>}
                          {agent.model && <span className="engine-task-chip is-model">{agent.model}</span>}
                          <span className={`workflow-agent-status ${rowTone}`}>{engineTaskStatus(agent)}</span>
                          {agent.inspectable && <ChevronRight size={13} className="workflow-agent-arrow"/>}
                        </div>
                        {agent.progress && <p className="workflow-agent-step">{agent.progress}</p>}
                      </>
                    );
                    return agent.inspectable ? (
                      <button
                        type="button"
                        key={agent.id}
                        className={`workflow-agent-row is-clickable ${rowTone}`}
                        onClick={() => openTaskDetail(agent.id, task.id)}
                      >
                        {content}
                      </button>
                    ) : (
                      <div key={agent.id} className={`workflow-agent-row ${rowTone}`}>
                        {content}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </article>
    );
  };

  const renderTaskCard = (task: EngineTask) => {
    if (task.taskKind === "workflow") return renderWorkflowCard(task);
    const receipt = stops.get(receiptKey(task.id)), pending = busy.current.has(task.id), parent = task.parentId && tasks.find(candidate => candidate.id === task.parentId);
    const toneClass = swarmStateTone(task.swarmState, task.status);
    return <article className={`engine-task ${toneClass}${task.helper ? " is-helper" : ""}`} key={task.id} aria-label={task.label}>
      <div className="engine-task-title">
        {task.kind === "shell" ? <Terminal size={16}/> : task.helper ? <Bot size={16}/> : <GitBranch size={16}/>}
        <strong>{task.label}</strong>
        <span className="engine-task-status">{(task.status === "done" || task.swarmState === "done") && <Check size={12}/>} {engineTaskStatus(task, swarm?.active)}</span>
      </div>
      {(task.role || task.typeName || task.model || task.inspectable) && (
        <div className="engine-task-chips">
          {task.inspectable && <span className="engine-task-chip is-model">{shortTaskId(task.id)}</span>}
          {task.role && task.role !== task.label && <span className="engine-task-chip">{task.role}</span>}
          {task.typeName && <span className="engine-task-chip">{task.typeName}</span>}
          {task.model && <span className="engine-task-chip is-model">{task.model}</span>}
        </div>
      )}
      <div className="engine-task-meta">
        <span>{task.swarmState ? t("Swarm Worker") : t(task.mode === "background" ? "后台执行" : task.status === "running" ? parent ? "父代理正在等待" : "主代理正在等待" : "前台任务")}</span>
        {(task.startedAt ?? task.updatedAt) ? <time dateTime={new Date(task.startedAt ?? task.updatedAt).toISOString()}>{new Date(task.startedAt ?? task.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time> : null}
      </div>
      {parent && <p className="engine-task-parent">{t("所属任务：{0}", parent.label)}</p>}
      {task.progress && <details className="engine-task-progress" open={Boolean(swarm || task.inspectable)}><summary>{t("最近进展")}</summary><p>{task.progress}</p></details>}
      {task.inspectable && (
        <div className="engine-task-actions">
          <button type="button" className="engine-task-inspect" onClick={() => openTaskDetail(task.id)}>
            <Eye size={13}/>{task.kind === "shell" ? t("查看命令日志") : t("查看思考与工具调用")}
          </button>
        </div>
      )}
      {swarm?.active && onMentionWorker && task.kind === "subagent" && task.status === "running" && !task.parentId && !task.helper && (
        <button type="button" className="engine-task-mention" onClick={() => triggerMentionWorker(task.label)}>
          <AtSign size={12}/>{t("向 @{0} 发消息", task.label)}
        </button>
      )}
      {task.status === "running" && receipt?.state === "accepted" && <p role="status" className="engine-tasks-notice">{t("停止请求已接收，等待任务结束。")}</p>}
      {task.status === "running" && receipt?.state === "unknown" && <p role="status" className="engine-tasks-notice">{t("停止结果待确认，可核对同一请求。")}</p>}
      {task.parentId && task.canStop && task.status === "running" && <p className="engine-task-parent">{t("要结束此工作，请停止所属子代理；只停止步骤可能被自动重试。")}</p>}
      {!task.parentId && task.canStop && task.status === "running" && <button type="button" className="engine-task-stop" disabled={!online || stale || pending || receipt?.state === "accepted"} onClick={() => void stop(task)}><CircleStop size={14}/>{pending ? t("等待停止确认") : receipt?.state === "unknown" ? t("核对停止结果") : t("停止此任务")}</button>}
      {!task.parentId && task.canStop && task.status === "running" && receipt?.state === "unknown" && receipt.retryable && <button type="button" className="engine-task-stop" disabled={!online || stale || pending} onClick={() => void stop(task, true)}>{t("重新请求停止")}</button>}
    </article>;
  };

  const renderDetailEntry = (entry: EngineTaskDetailEntry) => {
    const tone = entry.status ? `is-${entry.status}` : "";
    if (entry.kind === "thinking") {
      return (
        <details className="task-detail-entry is-thinking" key={entry.id}>
          <summary>
            <Brain size={13}/>
            <span>{t("思考过程")}</span>
            {entry.createdAt ? <time>{formatTimeStamp(entry.createdAt)}</time> : null}
          </summary>
          {entry.text && <pre className="task-detail-pre">{entry.text}</pre>}
        </details>
      );
    }
    if (entry.kind === "tool") {
      return (
        <details className={`task-detail-entry is-tool ${tone}`} key={entry.id} open={entry.status === "error" || entry.status === "running"}>
          <summary>
            <Wrench size={13}/>
            <span className="task-detail-entry-title">{entry.title || entry.toolName || t("工具调用")}</span>
            {entry.status && <span className={`task-detail-entry-status ${tone}`}>{engineTaskStatus({ status: entry.status })}</span>}
          </summary>
          {entry.output && <pre className="task-detail-pre">{entry.output}</pre>}
        </details>
      );
    }
    return (
      <div className={`task-detail-entry is-${entry.kind}`} key={entry.id}>
        <div className="task-detail-entry-head">
          <span>{entry.kind === "error" ? t("错误") : entry.kind === "message" ? t("输出") : entry.title || t("系统")}</span>
          {entry.createdAt ? <time>{formatTimeStamp(entry.createdAt)}</time> : null}
        </div>
        {entry.text && <pre className="task-detail-pre">{entry.text}</pre>}
      </div>
    );
  };

  const renderDetailView = () => {
    const activeDetailState = detailState?.taskId === selectedTaskId ? detailState : null;
    const detail = activeDetailState?.detail ?? null;
    const backTarget = workflowReturnId;
    return (
      <div className="task-detail-view">
        <div className="task-detail-nav">
          <button
            type="button"
            className="task-detail-back"
            onClick={() => {
              if (backTarget) {
                setSelectedTaskId(backTarget);
                setWorkflowReturnId(null);
              } else {
                setSelectedTaskId(null);
              }
            }}
          >
            <ArrowLeft size={14}/>
            <span>{backTarget ? t("返回工作流") : t("返回任务列表")}</span>
          </button>
          <span className="engine-task-chip">{t("只读详情")}</span>
          <button
            type="button"
            className="task-detail-refresh"
            aria-label={t("刷新任务详情")}
            disabled={!online}
            onClick={() => setDetailRefresh(v => v + 1)}
          >
            <RefreshCw size={14}/>
          </button>
        </div>

        {!online && !detail ? (
          <p role="status" className="engine-tasks-notice">{t("连接中断，无法加载任务详情，恢复连接后自动刷新。")}</p>
        ) : activeDetailState?.loading && !detail ? (
          <p className="engine-tasks-empty">{t("正在加载任务详情…")}</p>
        ) : activeDetailState?.error && !detail ? (
          <p role="alert" className="engine-tasks-notice">{t("加载任务详情失败，请稍后重试。")}</p>
        ) : activeDetailState && !activeDetailState.supported ? (
          <p className="engine-tasks-empty">{t("当前 Host 或 Bot 暂不支持查看任务详情，请升级后重试。")}</p>
        ) : !detail ? (
          <p className="engine-tasks-empty">{t("未找到该任务的详情记录，可能已清理或会话已切换。")}</p>
        ) : (
          <div className="task-detail-content">
            {!online ? (
              <p role="status" className="engine-tasks-notice">{t("连接中断，任务详情暂停实时刷新。")}</p>
            ) : activeDetailState?.error ? (
              <p role="alert" className="engine-tasks-notice">
                {detail.status === "running"
                  ? t("刷新任务详情失败，正在重试…")
                  : t("刷新任务详情失败，当前展示最近一次记录。")}
              </p>
            ) : null}
            <header className={`task-detail-header ${swarmStateTone(undefined, detail.status)}`}>
              <div className="engine-task-title">
                {detail.kind === "shell" ? <Terminal size={16}/> : detail.kind === "workflow" ? <Layers size={16}/> : <GitBranch size={16}/>}
                <strong>{detail.label}</strong>
                <span className="engine-task-status">{detail.status === "done" && <Check size={12}/>} {engineTaskStatus({ status: detail.status })}</span>
              </div>
              <div className="engine-task-chips">
                <span className="engine-task-chip is-model">{shortTaskId(detail.id)}</span>
                {detail.role && detail.role !== detail.label && <span className="engine-task-chip">{detail.role}</span>}
                {detail.typeName && <span className="engine-task-chip">{detail.typeName}</span>}
                {detail.model && <span className="engine-task-chip is-model">{detail.model}</span>}
                {detail.phase && <span className="engine-task-chip">{t("阶段：{0}", detail.phase)}</span>}
                {detail.usage && (detail.usage.inputTokens !== undefined || detail.usage.outputTokens !== undefined) && (
                  <span className="engine-task-chip is-model">
                    {t("Token：{0} 入 / {1} 出", formatTokenCount(detail.usage.inputTokens ?? 0), formatTokenCount(detail.usage.outputTokens ?? 0))}
                  </span>
                )}
              </div>
              {detail.currentStep && <p className="task-detail-current">{detail.currentStep}</p>}
            </header>

            {detail.truncated && <p className="engine-tasks-notice">{t("内容较长，仅展示最近片段。")}</p>}

            {detail.kind === "workflow" && detail.phases && detail.phases.length > 0 && (
              <section className="task-detail-section">
                <h4>{t("阶段与并行代理")}</h4>
                <div className="workflow-tree">
                  {detail.phases.map(phase => (
                    <div className="workflow-phase" key={phase.name}>
                      <div className="workflow-phase-header">
                        <span className="workflow-phase-name">{phase.name}</span>
                        <span className={`workflow-phase-count is-${phase.status}`}>{engineTaskStatus({ status: phase.status })}</span>
                      </div>
                      <div className="workflow-agent-list">
                        {phase.agents.map(agent => {
                          const rowTone = swarmStateTone(undefined, agent.status);
                          const body = (
                            <>
                              <div className="workflow-agent-top">
                                <span className={`workflow-agent-dot ${rowTone}`} aria-hidden="true"/>
                                <strong className="workflow-agent-role">{agent.role || agent.label}</strong>
                                {agent.typeName && <span className="engine-task-chip">{agent.typeName}</span>}
                                {agent.model && <span className="engine-task-chip is-model">{agent.model}</span>}
                                <span className={`workflow-agent-status ${rowTone}`}>{engineTaskStatus({ status: agent.status })}</span>
                                {agent.inspectable && <ChevronRight size={13} className="workflow-agent-arrow"/>}
                              </div>
                              {(agent.currentStep || agent.resultPreview) && (
                                <p className="workflow-agent-step">{agent.status === "done" && agent.resultPreview ? agent.resultPreview : (agent.currentStep || agent.resultPreview)}</p>
                              )}
                            </>
                          );
                          return agent.inspectable ? (
                            <button
                              type="button"
                              key={agent.taskId}
                              className={`workflow-agent-row is-clickable ${rowTone}`}
                              onClick={() => openTaskDetail(agent.taskId, detail.id)}
                            >
                              {body}
                            </button>
                          ) : (
                            <div key={agent.taskId} className={`workflow-agent-row ${rowTone}`}>{body}</div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {detail.kind === "shell" && detail.commandLine && (
              <section className="task-detail-section">
                <h4>{t("执行命令")}</h4>
                <pre className="task-detail-pre is-compact">{detail.commandLine}</pre>
              </section>
            )}

            {detail.kind === "subagent" && (
              <section className="task-detail-section">
                <h4>{t("思考、工具调用与输出")}</h4>
                {detail.entries && detail.entries.length > 0 ? (
                  <div className="task-detail-entries">
                    {detail.entries.map(renderDetailEntry)}
                  </div>
                ) : (
                  <p className="engine-tasks-empty">{detail.status === "running" ? t("子代理正在启动…") : t("暂无可展示的执行记录。")}</p>
                )}
              </section>
            )}

            {detail.logs && (
              <section className="task-detail-section">
                <h4>{t("运行日志")}</h4>
                <pre className="task-detail-pre">{detail.logs}</pre>
              </section>
            )}

            {detail.output && detail.output !== detail.logs && (
              <section className="task-detail-section">
                <h4>{t("输出结果")}</h4>
                <pre className="task-detail-pre">{detail.output}</pre>
              </section>
            )}

            {detail.script && (
              <details className="task-detail-script">
                <summary><Code2 size={13}/><span>{t("查看工作流脚本")}</span></summary>
                <pre className="task-detail-pre">{detail.script}</pre>
              </details>
            )}
          </div>
        )}
      </div>
    );
  };

  return <div className="engine-tasks" data-revision={revision}>
    {showNative && liveActiveAgents.length > 0 && !swarm?.active && (
      <div className="engine-tasks-live-strip" role="region" aria-label={t("运行中的并行子代理")}>
        {liveActiveAgents.slice(0, 4).map(agent => {
          const displayName = agent.typeName && agent.role && agent.typeName.toLowerCase() !== agent.role.toLowerCase()
            ? `${agent.typeName}: ${agent.role}`
            : agent.label;
          const elapsedMs = Math.max(0, liveNow - (agent.startedAt ?? agent.updatedAt));
          return (
            <button
              type="button"
              key={agent.id}
              className="engine-tasks-live-row"
              title={[displayName, agent.model, agent.progress].filter(Boolean).join(" · ")}
              onClick={() => {
                setTab("tasks");
                openTaskDetail(agent.id, agent.parentId ?? null);
                setOpened(true);
              }}
            >
              <span className={`engine-tasks-live-dot${uncertain ? " is-uncertain" : ""}`} aria-hidden="true"/>
              <span className="engine-tasks-live-name">{displayName}</span>
              {agent.model && <span className="engine-tasks-live-model">{agent.model}</span>}
              {agent.progress && <span className="engine-tasks-live-step">{agent.progress}</span>}
              <time className="engine-tasks-live-time">{formatRunDuration(elapsedMs)}</time>
              <ChevronRight size={12} className="engine-tasks-live-arrow" aria-hidden="true"/>
            </button>
          );
        })}
        {liveActiveAgents.length > 4 && (
          <button
            type="button"
            className="engine-tasks-live-more"
            onClick={() => { setTab("tasks"); setSelectedTaskId(null); setWorkflowReturnId(null); setOpened(true); }}
          >
            {t("还有 {0} 个运行中的子代理，点击查看全部", liveActiveAgents.length - 4)}
          </button>
        )}
      </div>
    )}
    <div className={`conversation-task-bar${dock ? " has-dock" : ""}${compact ? " is-compact" : ""}`}>
      {dock}
      {showNative && <button key="management" ref={trigger} type="button" className={`engine-tasks-trigger${compact ? " is-compact" : ""}`} aria-label={t("子代理与后台任务")} aria-description={managementDescription} title={managementDescription} aria-haspopup="dialog" onClick={() => { setTab("tasks"); setSelectedTaskId(null); setWorkflowReturnId(null); setOpened(true); }}>
        {compact ? <>
          {snapshot?.recovery ? <span>{t("停止尚未确认")}</span> : uncertain ? <span>{t("状态待确认")}</span> : swarm?.active ? <span>Swarm ({swarmRunningCount})</span> : activeWorkflow?.progress ? <span>{activeWorkflow.progress}</span> : shellCount ? <span>{t("{0} 个后台命令", shellCount)}</span> : !dock ? <span>{t("全部任务")}</span> : null}
          {snapshot?.recovery && uncertain && <small>{t("状态待确认")}</small>}
          {(runningCount > 0 || swarm?.active) && !uncertain && !snapshot?.recovery && <i className="engine-tasks-activity" aria-hidden="true"/>}<MoreHorizontal size={17}/>
        </> : <>
          <GitBranch size={14}/><span>{triggerLabel}</span>{uncertain && <small>{t("状态待确认")}</small>}<ChevronRight size={13}/>
        </>}
      </button>}
      {showNative && swarm && !compact && (
        <button type="button" className="engine-tasks-board-pill" onClick={() => { setTab("board"); setSelectedTaskId(null); setWorkflowReturnId(null); setOpened(true); }}>
          <LayoutList size={12}/><span>{t("Swarm 看板")}</span>{swarm.posts.length > 0 && <small>{swarm.posts.length}</small>}
        </button>
      )}
    </div>
    {available && opened && active && createPortal(<CreationDialog title={t("子代理与后台任务")} close={() => setOpened(false)} closeLabel={t("关闭任务列表")} returnFocus={trigger} className="engine-tasks-dialog">
      <div className="engine-tasks-body">
      {selectedTaskId ? renderDetailView() : <>
      <div className="engine-tasks-toolbar">
        <p>{swarm ? (swarm.title || t("主对话可以继续，后台任务会独立返回结果。")) : t("主对话可以继续，后台任务会独立返回结果。")}</p>
        <button type="button" aria-label={t("刷新任务列表")} disabled={!online} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15}/></button>
      </div>
      {swarm && (
        <div className="engine-tasks-tabs" role="tablist" aria-label={t("Swarm 状态")}>
          <button type="button" role="tab" aria-selected={tab === "tasks"} onClick={() => setTab("tasks")}>
            {t("Worker 与任务")} ({tasks.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === "board"} onClick={() => setTab("board")}>
            {t("Swarm 看板")} ({swarm.posts.length})
          </button>
        </div>
      )}
      {(!online || stale) && <p role="status" className="engine-tasks-notice">{t("连接中断，当前状态待确认")}</p>}
      {swarm && swarm.active && tab === "tasks" && (
        <div className="swarm-banner">
          <div className="swarm-banner-info">
            <span className="swarm-banner-badge is-active">{t("执行中")}</span>
            <span>{swarmSourceLabel(swarm.source)}</span>
          </div>
          <div className="swarm-banner-actions">
            <button type="button" className="swarm-stop-btn" disabled={!online || stale || swarmStopPending || swarmStopReceipt?.state === "accepted"} onClick={() => void stopSwarm()}>
              <CircleStop size={14}/>{swarmStopPending ? t("正在停止…") : swarmStopReceipt?.state === "unknown" ? t("核对停止结果") : t("停止 Swarm")}
            </button>
            {swarmStopReceipt?.state === "unknown" && swarmStopReceipt.retryable && (
              <button type="button" className="swarm-stop-btn" disabled={!online || stale || swarmStopPending} onClick={() => void stopSwarm(true)}>
                {t("重新请求停止")}
              </button>
            )}
          </div>
        </div>
      )}
      {swarmStopReceipt?.state === "accepted" && swarm?.active && <p role="status" className="engine-tasks-notice">{t("已发送停止 Swarm 请求，等待 worker 结束。")}</p>}
      {swarmStopReceipt?.state === "unknown" && swarm?.active && <p role="status" className="engine-tasks-notice">{t("停止 Swarm 结果待确认，可核对同一请求。")}</p>}
      {stopNotice && <p className="engine-tasks-notice">{stopNotice}</p>}
      {snapshot?.recovery && <SessionRecovery key={snapshot.recovery.token} connection={connection} conversationId={conversationId} botId={botId} token={snapshot.recovery.token} enabled={online && !stale} tasks={running}/>}
      {error && <p role="alert" className="engine-tasks-notice">{error}</p>}

      {tab === "tasks" ? (
        !snapshot ? <p className="engine-tasks-empty">{t("正在加载…")}</p>
          : !snapshot.supported ? <p className="engine-tasks-empty">{t("当前 Bot 尚不支持原生任务列表。")}</p>
            : !tasks.length ? <p className="engine-tasks-empty">{t("当前会话还没有子代理或后台任务。")}</p>
              : <div className="engine-tasks-list">
                {groupedPrimaryItems.map(item => {
                  if (item.kind === "single") return renderTaskCard(item.task);
                  const batchRunning = item.tasks.filter(task => task.status === "running").length;
                  const collapsed = collapsedBatches[item.groupKey] ?? false;
                  return (
                    <section className="engine-tasks-batch" key={item.groupKey} aria-label={t("并行子代理批次")}>
                      <button
                        type="button"
                        className="engine-tasks-batch-toggle"
                        aria-expanded={!collapsed}
                        onClick={() => setCollapsedBatches(prev => ({ ...prev, [item.groupKey]: !collapsed }))}
                      >
                        {collapsed ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
                        <span className="engine-tasks-batch-title">
                          {batchRunning > 0
                            ? t("并行子代理（{0} 运行中 / {1}）", batchRunning, item.tasks.length)
                            : t("并行子代理（共 {0} 路）", item.tasks.length)}
                        </span>
                      </button>
                      {!collapsed && <div className="engine-tasks-batch-list">{item.tasks.map(renderTaskCard)}</div>}
                    </section>
                  );
                })}
                {helperTasks.length > 0 && (
                  <section className="engine-tasks-group" aria-label={t("辅助角色（Monitor / Narrator）")}>
                    <h4 className="engine-tasks-group-title">{t("辅助角色（Monitor / Narrator）")}</h4>
                    {helperTasks.map(renderTaskCard)}
                  </section>
                )}
              </div>
      ) : !snapshot ? (
        <p className="engine-tasks-empty">{t("正在加载…")}</p>
      ) : swarm ? (
        <div className="swarm-board-view">
          <div className="swarm-board-meta">
            <span className="engine-task-chip">{t("只读看板")}</span>
            <span className="swarm-board-source">{swarmSourceLabel(swarm.source)}</span>
          </div>
          {swarm.formatUnknown && (
            <p role="status" className="engine-tasks-notice">{t("看板文件格式暂不支持完整解析，已展示可用的状态信息。")}</p>
          )}
          {boardWorkers.length > 0 && (
            <div className="swarm-board-filters" role="group" aria-label={t("按 worker 筛选")}>
              <button type="button" className="swarm-filter-pill" aria-pressed={workerFilter === "all"} onClick={() => setWorkerFilter("all")}>
                {t("全部")} ({swarm.posts.length})
              </button>
              {boardWorkers.map(name => (
                <button type="button" key={name} className="swarm-filter-pill" aria-pressed={workerFilter.toLowerCase() === name.toLowerCase()} onClick={() => setWorkerFilter(name)}>
                  @{name}
                </button>
              ))}
            </div>
          )}
          {!swarm.posts.length ? (
            <p className="engine-tasks-empty">{t("暂无看板动态。")}</p>
          ) : !filteredPosts.length ? (
            <p className="engine-tasks-empty">{t("暂无匹配的 worker 动态。")}</p>
          ) : (
            <div className="swarm-board-posts">
              {filteredPosts.map(post => {
                const member = swarm.members.find(m => m.name.toLowerCase() === post.author.toLowerCase());
                const canMentionAuthor = Boolean(
                  swarm.active
                  && onMentionWorker
                  && post.author.toLowerCase() !== "system"
                  && member
                  && !member.helper
                  && (member.state === "working" || member.state === "waiting" || member.state === "paused"),
                );
                return (
                  <article className="swarm-post-card" key={post.id} aria-label={`${post.author}`}>
                    <header className="swarm-post-header">
                      <span className="swarm-post-author">@{post.author}</span>
                      {member?.role && <span className="engine-task-chip">{member.role}</span>}
                      {member?.model && <span className="engine-task-chip is-model">{member.model}</span>}
                      <time dateTime={new Date(post.createdAt).toISOString()}>
                        {new Date(post.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                      </time>
                    </header>
                    {post.title && <div className="swarm-post-title">{post.title}</div>}
                    <p className="swarm-post-content">{post.content}</p>
                    {((post.mentions ?? []).length > 0 || canMentionAuthor) && (
                      <footer className="swarm-post-footer">
                        <div className="swarm-post-mentions">
                          {(post.mentions ?? []).map(m => <span key={m} className="engine-task-chip">@{m}</span>)}
                        </div>
                        {canMentionAuthor && member && (
                          <button type="button" className="engine-task-mention" onClick={() => triggerMentionWorker(member.name)}>
                            <AtSign size={12}/>{t("向 @{0} 发消息", member.name)}
                          </button>
                        )}
                      </footer>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
      </>}
      </div>
      {!selectedTaskId && tab === "tasks" && background.length > 1 && <footer><button type="button" className="engine-task-stop" disabled={!online || stale || bulk} onClick={() => void stopBackground()}><CircleStop size={15}/>{t("停止全部后台任务")}</button></footer>}
    </CreationDialog>, document.body)}
  </div>;
}

/** Deliberate recovery is restricted to the unconfirmed worker shown here. */
function SessionRecovery({ connection, conversationId, botId, token, enabled, tasks }: { connection: HubConnection; conversationId: string; botId: string; token: string; enabled: boolean; tasks: EngineTask[] }) {
  const [confirming, setConfirming] = useState(false), [revision, setRevision] = useState(0);
  const alive = useRef(true), busy = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const store = requestStore(connection), key = `${conversationId}:${botId}:recovery:${token}`, receipt = store.get(key);
  const recover = async (retry = false) => {
    if (!enabled || busy.current) return;
    busy.current = true;
    const previous = store.get(key), entry: StopReceipt = { requestId: previous && !retry && previous.state !== "rejected" ? previous.requestId : randomNonce(), state: "waiting" };
    store.set(key, entry); setRevision(value => value + 1);
    const request = queueRequest([], 15_000);
    try { entry.state = engineTaskControlResultSchema.parse(await request.wait(connection.http(`/api/conversations/${conversationId}/tasks/recover`, { method: "POST", signal: request.signal, body: JSON.stringify({ botId, token, requestId: entry.requestId }) }))).outcome; }
    catch { entry.state = "unknown"; }
    finally { busy.current = false; request.dispose(); if (alive.current) setRevision(value => value + 1); }
  };
  return <section className="engine-tasks-recovery" data-revision={revision} aria-label={t("恢复停止未确认的会话")}>
    <p>{t("Claude 尚未确认停止，新的消息暂不能执行。")}</p>
    {!confirming ? <button type="button" disabled={!enabled} onClick={() => setConfirming(true)}>{t("强制结束此会话进程…")}</button> : <>
      <p>{t("将强制结束此会话的 Claude 进程及其全部后台任务。聊天记录保留；之后发送消息可继续会话。")}</p>
      {tasks.length > 0 && <ul>{tasks.map(task => <li key={task.id}>{task.label}</li>)}</ul>}
      {receipt?.state === "unknown" && <p role="status">{t("强制结束结果待确认，请核对原请求。")}</p>}
      {receipt?.state === "accepted" && <p role="status">{t("强制结束请求已接收，等待状态更新。")}</p>}
      {receipt?.state === "rejected" && <p role="status">{t("会话状态已改变，此次强制结束未执行。请刷新。")}</p>}
      <button type="button" disabled={!enabled || busy.current || receipt?.state === "accepted"} onClick={() => void recover()}>{receipt?.state === "unknown" ? t("核对强制结束结果") : t("确认强制结束")}</button>
      {receipt?.state === "unknown" && <button type="button" disabled={!enabled || busy.current} onClick={() => void recover(true)}>{t("重新请求强制结束")}</button>}
      <button type="button" disabled={busy.current} onClick={() => setConfirming(false)}>{t("取消")}</button>
    </>}
  </section>;
}
