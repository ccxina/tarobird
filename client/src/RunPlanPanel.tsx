import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, Check, CheckCircle2, ChevronDown, ListTodo, LoaderCircle, Minus, X } from "lucide-react";
import type { RunPlanItem } from "../../src/client-protocol/run-plan.js";
import { t, useLocale } from "./i18n.js";

type VisualPlanStatus = "completed" | "skipped" | "in_progress" | "failed" | "pending";

type PresentedPlanItem = {
  content: string;
  visualStatus: VisualPlanStatus;
};

const ITEM_COMPLETE_PULSE_MS = 680;
const ITEM_COMPLETE_STAGGER_MS = 60;
const COUNT_PULSE_MS = 480;
const ALL_DONE_PULSE_MS = 560;

function presentPlanItem(item: RunPlanItem): PresentedPlanItem {
  if (item.status === "pending" && /^\[failed\]\s*/i.test(item.content)) {
    const stripped = item.content.replace(/^\[failed\]\s*/i, "").trim();
    return { content: stripped || item.content, visualStatus: "failed" };
  }
  if (item.status === "completed" && /^\[skipped\]\s*/i.test(item.content)) {
    const stripped = item.content.replace(/^\[skipped\]\s*/i, "").trim();
    return { content: stripped || item.content, visualStatus: "skipped" };
  }
  return { content: item.content, visualStatus: item.status };
}

function summarizeRunPlan({
  items,
  total: totalProp,
  completed: completedProp,
  truncated: truncatedProp,
  live,
}: {
  items: readonly RunPlanItem[];
  total?: number;
  completed?: number;
  truncated?: boolean;
  live: boolean;
}) {
  const total = totalProp !== undefined && totalProp >= items.length ? totalProp : items.length;
  const completed = completedProp !== undefined && completedProp >= 0 && completedProp <= total
    ? completedProp
    : items.filter((item) => item.status === "completed").length;
  const knownCounts = totalProp !== undefined && completedProp !== undefined;
  const truncated = Boolean(truncatedProp || total > items.length);
  const presented = items.map(presentPlanItem);
  const inProgressItems = presented.filter((item) => item.visualStatus === "in_progress");
  const failedItems = presented.filter((item) => item.visualStatus === "failed");
  const allDone = completed === total && failedItems.length === 0 && (!truncated || (knownCounts && total > items.length));
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  const countLabel = truncated && !knownCounts ? `${completed}/${total}+` : `${completed}/${total}`;

  let liveSubtitle: string;
  if (live && inProgressItems.length > 1) {
    liveSubtitle = `${t("进行中 {0} 项", inProgressItems.length)} · ${inProgressItems[0]!.content}`;
  } else if (live && inProgressItems.length === 1) {
    liveSubtitle = inProgressItems[0]!.content;
  } else if (failedItems.length > 0) {
    liveSubtitle = failedItems.length > 1
      ? `${t("{0} 项失败", failedItems.length)} · ${failedItems[0]!.content}`
      : `${t("失败")} · ${failedItems[0]!.content}`;
  } else if (allDone) {
    liveSubtitle = t("全部完成");
  } else {
    liveSubtitle = t("已完成 {0}/{1}", completed, total);
  }

  return {
    total,
    completed,
    truncated,
    knownCounts,
    inProgressItems,
    failedItems,
    allDone,
    percent,
    countLabel,
    liveSubtitle,
  };
}

function usePlanHeaderFeedback(runId: string | undefined, completed: number, allDone: boolean, live: boolean) {
  const prevRef = useRef<{ runId: string | undefined; completed: number; allDone: boolean; live: boolean } | undefined>(undefined);
  const countEpochRef = useRef(0);
  const doneEpochRef = useRef(0);
  const countTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const doneTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [countPulse, setCountPulse] = useState(0);
  const [donePulse, setDonePulse] = useState(0);

  useEffect(() => () => {
    if (countTimerRef.current) clearTimeout(countTimerRef.current);
    if (doneTimerRef.current) clearTimeout(doneTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { runId, completed, allDone, live };
    if (!prev || prev.runId !== runId) {
      if (countTimerRef.current) { clearTimeout(countTimerRef.current); countTimerRef.current = undefined; }
      if (doneTimerRef.current) { clearTimeout(doneTimerRef.current); doneTimerRef.current = undefined; }
      setCountPulse(0);
      setDonePulse(0);
      return;
    }
    if (!(live || prev.live)) return;
    if (completed > prev.completed) {
      const epoch = ++countEpochRef.current;
      setCountPulse(epoch);
      if (countTimerRef.current) clearTimeout(countTimerRef.current);
      countTimerRef.current = setTimeout(() => {
        countTimerRef.current = undefined;
        setCountPulse((current) => (current === epoch ? 0 : current));
      }, COUNT_PULSE_MS);
    }
    if (allDone && !prev.allDone) {
      const epoch = ++doneEpochRef.current;
      setDonePulse(epoch);
      if (doneTimerRef.current) clearTimeout(doneTimerRef.current);
      doneTimerRef.current = setTimeout(() => {
        doneTimerRef.current = undefined;
        setDonePulse((current) => (current === epoch ? 0 : current));
      }, ALL_DONE_PULSE_MS);
    }
  }, [runId, completed, allDone, live]);

  return { countPulse, donePulse };
}

export function RunPlanList({
  runId,
  items,
  mode = "snapshot",
}: {
  runId?: string;
  items: readonly RunPlanItem[];
  mode?: "live" | "settled" | "snapshot";
}) {
  useLocale();
  const presented = items.map(presentPlanItem);
  const planSignature = presented.map((entry) => `${entry.visualStatus}\u0001${entry.content}`).join("\u0000");
  const prevRef = useRef<{ runId: string | undefined; byKey: Map<string, VisualPlanStatus>; byIndex: VisualPlanStatus[] } | undefined>(undefined);
  const epochRef = useRef(0);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [recentCompleted, setRecentCompleted] = useState<Map<string, { epoch: number; staggerIndex: number }>>(() => new Map());

  useEffect(() => () => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
  }, []);

  useLayoutEffect(() => {
    const byKey = new Map<string, VisualPlanStatus>();
    const byIndex: VisualPlanStatus[] = [];
    for (let index = 0; index < presented.length; index++) {
      const entry = presented[index]!;
      byKey.set(`${index}:${entry.content}`, entry.visualStatus);
      byIndex.push(entry.visualStatus);
    }

    const prev = prevRef.current;
    prevRef.current = { runId, byKey, byIndex };

    const clearAll = () => {
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      setRecentCompleted((current) => (current.size ? new Map() : current));
    };

    if (mode !== "live" || !prev || prev.runId !== runId) {
      clearAll();
      return;
    }

    const newlyCompleted: string[] = [];
    for (let index = 0; index < presented.length; index++) {
      const entry = presented[index]!;
      if (entry.visualStatus !== "completed") continue;
      const itemKey = `${index}:${entry.content}`;
      const previousStatus = prev.byKey.get(itemKey)
        ?? (presented.length === prev.byIndex.length ? prev.byIndex[index] : undefined);
      if (previousStatus !== undefined && previousStatus !== "completed") {
        newlyCompleted.push(itemKey);
      }
    }

    setRecentCompleted((current) => {
      let changed = false;
      const next = new Map(current);
      for (const key of next.keys()) {
        if (byKey.get(key) !== "completed") {
          next.delete(key);
          const timer = timersRef.current.get(key);
          if (timer) { clearTimeout(timer); timersRef.current.delete(key); }
          changed = true;
        }
      }
      for (let i = 0; i < newlyCompleted.length; i++) {
        const key = newlyCompleted[i]!;
        const epoch = ++epochRef.current;
        const staggerIndex = i;
        next.set(key, { epoch, staggerIndex });
        const existingTimer = timersRef.current.get(key);
        if (existingTimer) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          timersRef.current.delete(key);
          setRecentCompleted((latest) => {
            if (latest.get(key)?.epoch !== epoch) return latest;
            const trimmed = new Map(latest);
            trimmed.delete(key);
            return trimmed;
          });
        }, ITEM_COMPLETE_PULSE_MS + staggerIndex * ITEM_COMPLETE_STAGGER_MS);
        timersRef.current.set(key, timer);
        changed = true;
      }
      return changed ? next : current;
    });
  }, [runId, mode, planSignature]);

  if (!presented.length) return null;
  return <ol className="run-plan-list">
    {presented.map((entry, index) => {
      const { content, visualStatus } = entry;
      const inProgress = visualStatus === "in_progress";
      const live = inProgress && mode === "live";
      const stateClass = visualStatus === "completed" ? "is-completed"
        : visualStatus === "skipped" ? "is-skipped"
          : visualStatus === "failed" ? "is-failed"
            : live ? "is-in-progress"
              : inProgress ? "is-awaiting-confirmation" : "is-pending";
      const itemKey = `${index}:${content}`;
      const completedPulse = visualStatus === "completed" ? recentCompleted.get(itemKey) : undefined;
      const pulseClass = completedPulse
        ? ` is-just-completed is-just-completed-${completedPulse.epoch % 2 === 0 ? "a" : "b"}`
        : "";
      const itemStyle = completedPulse && completedPulse.staggerIndex > 0
        ? ({ "--plan-complete-delay": `${completedPulse.staggerIndex * ITEM_COMPLETE_STAGGER_MS}ms` } as CSSProperties)
        : undefined;
      return <li key={index} className={`run-plan-item ${stateClass}${pulseClass}`} style={itemStyle}>
        <span className="run-plan-marker" aria-hidden="true">
          {visualStatus === "completed"
            ? <Check size={11} strokeWidth={2.75} className="run-plan-check-icon"/>
            : visualStatus === "skipped"
              ? <Minus size={11} strokeWidth={2.5}/>
              : visualStatus === "failed"
                ? <X size={11} strokeWidth={2.75}/>
                : live ? <LoaderCircle size={12} className="spin"/> : <span className="run-plan-ring"/>}
        </span>
        <span className="run-plan-text">{content}</span>
        {inProgress
          ? <span className="run-plan-badge">{live ? t("进行中") : mode === "settled" ? t("完成未确认") : t("记录为进行中")}</span>
          : visualStatus === "failed"
            ? <span className="run-plan-badge">{t("失败")}</span>
            : visualStatus === "skipped"
              ? <span className="run-plan-badge">{t("已跳过")}</span>
              : <span className="run-plan-sr-only">{visualStatus === "completed" ? t("已完成") : t("待执行")}</span>}
      </li>;
    })}
  </ol>;
}

export function RunPlanPanel({
  runId,
  items,
  active,
  live = active,
  total: totalProp,
  completed: completedProp,
  truncated: truncatedProp,
}: {
  runId?: string;
  items: readonly RunPlanItem[];
  active: boolean;
  live?: boolean;
  total?: number;
  completed?: number;
  truncated?: boolean;
}) {
  useLocale();
  const [userExpanded, setUserExpanded] = useState<boolean | undefined>(undefined);
  // Expanded automatically while working; collapses gently once the turn settles unless the user chose otherwise.
  const expanded = userExpanded ?? active;
  useEffect(() => {
    setUserExpanded(undefined);
  }, [runId]);

  const {
    total,
    completed,
    inProgressItems,
    failedItems,
    allDone,
    percent,
    countLabel,
    liveSubtitle,
  } = summarizeRunPlan({ items, total: totalProp, completed: completedProp, truncated: truncatedProp, live });
  const { countPulse, donePulse } = usePlanHeaderFeedback(runId, completed, allDone && items.length > 0, live);

  if (!items.length) return null;

  const subtitle = !active && !allDone
    ? t("最后进度")
    : !expanded ? liveSubtitle : undefined;
  const countPulseClass = countPulse ? ` is-pulsing is-pulsing-${countPulse % 2 === 0 ? "a" : "b"}` : "";
  const donePulseClass = donePulse ? ` is-just-all-done is-just-all-done-${donePulse % 2 === 0 ? "a" : "b"}` : "";

  return <section
    className={`run-plan-card${allDone ? " is-complete" : ""}${failedItems.length > 0 ? " is-failed" : ""}${expanded ? " is-expanded" : " is-collapsed"}`}
    aria-label={t("任务清单")}
  >
    <button
      type="button"
      className="run-plan-header"
      aria-expanded={expanded}
      onClick={() => setUserExpanded(!expanded)}
    >
      <span className={`run-plan-icon${!allDone && !(live && inProgressItems.length > 0) && failedItems.length > 0 ? " is-failed" : ""}${donePulseClass}`} aria-hidden="true">
        {allDone
          ? <CheckCircle2 size={14}/>
          : live && inProgressItems.length > 0
            ? <LoaderCircle size={14} className="spin"/>
            : failedItems.length > 0
              ? <AlertCircle size={14}/>
              : <ListTodo size={14}/>}
      </span>
      <span className="run-plan-heading">
        <span className="run-plan-title">{t("任务清单")}</span>
        {subtitle && <span className="run-plan-subtitle">{subtitle}</span>}
      </span>
      <span className={`run-plan-count${countPulseClass}`} aria-label={t("已完成 {0} 项，共 {1} 项", completed, total)}>
        {countLabel}
      </span>
      <ChevronDown size={14} className="run-plan-chevron" aria-hidden="true"/>
    </button>
    {(!allDone || expanded) && <div className="run-plan-track" aria-hidden="true">
      <div className="run-plan-fill" style={{ width: `${percent}%` }}/>
    </div>}
    {expanded && <div className="run-plan-body"><RunPlanList runId={runId} items={items} mode={live ? "live" : active ? "snapshot" : "settled"}/></div>}
  </section>;
}

/**
 * Compact collapsible live checklist pinned above the composer during an active
 * turn so long streaming replies never scroll the live to-do progress out of sight.
 */
export function RunPlanDock({
  runId,
  items,
  live,
  total: totalProp,
  completed: completedProp,
  truncated: truncatedProp,
}: {
  runId?: string;
  items: readonly RunPlanItem[];
  live: boolean;
  total?: number;
  completed?: number;
  truncated?: boolean;
}) {
  useLocale();
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
  }, [runId]);

  const {
    total,
    completed,
    inProgressItems,
    failedItems,
    allDone,
    percent,
    countLabel,
    liveSubtitle,
  } = summarizeRunPlan({ items, total: totalProp, completed: completedProp, truncated: truncatedProp, live });
  const { countPulse, donePulse } = usePlanHeaderFeedback(runId, completed, allDone && items.length > 0, live);

  if (!items.length) return null;

  const subtitle = expanded
    ? (live && inProgressItems.length > 1
      ? t("进行中 {0} 项", inProgressItems.length)
      : failedItems.length > 0
        ? t("{0} 项失败", failedItems.length)
        : undefined)
    : liveSubtitle;
  const countPulseClass = countPulse ? ` is-pulsing is-pulsing-${countPulse % 2 === 0 ? "a" : "b"}` : "";
  const donePulseClass = donePulse ? ` is-just-all-done is-just-all-done-${donePulse % 2 === 0 ? "a" : "b"}` : "";

  return <section
    className={`run-plan-dock${allDone ? " is-complete" : ""}${failedItems.length > 0 ? " is-failed" : ""}${expanded ? " is-expanded" : " is-collapsed"}`}
    aria-label={t("当前任务清单")}
  >
    <button
      type="button"
      className="run-plan-dock-header"
      aria-expanded={expanded}
      onClick={() => setExpanded((value) => !value)}
    >
      <span className={`run-plan-icon${!allDone && !(live && inProgressItems.length > 0) && failedItems.length > 0 ? " is-failed" : ""}${donePulseClass}`} aria-hidden="true">
        {allDone
          ? <CheckCircle2 size={14}/>
          : live && inProgressItems.length > 0
            ? <LoaderCircle size={14} className="spin"/>
            : failedItems.length > 0
              ? <AlertCircle size={14}/>
              : <ListTodo size={14}/>}
      </span>
      <span className="run-plan-heading">
        <span className="run-plan-title">{t("任务清单")}</span>
        {subtitle && <span className="run-plan-subtitle">{subtitle}</span>}
      </span>
      <span className={`run-plan-count${countPulseClass}`} aria-label={t("已完成 {0} 项，共 {1} 项", completed, total)}>
        {countLabel}
      </span>
      <ChevronDown size={14} className="run-plan-chevron" aria-hidden="true"/>
    </button>
    <div className="run-plan-track" aria-hidden="true">
      <div className="run-plan-fill" style={{ width: `${percent}%` }}/>
    </div>
    {expanded && <div className="run-plan-dock-body"><RunPlanList runId={runId} items={items} mode={live ? "live" : "snapshot"}/></div>}
  </section>;
}
