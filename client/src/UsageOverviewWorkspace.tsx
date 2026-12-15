import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ArrowLeft,
  BarChart3,
  Calendar,
  Check,
  Info,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { botDashboardSchema, type BotDashboard } from "../../src/client-protocol/dashboard.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import { useBackAction } from "./back-navigation.js";
import type { Bot, HubConnection } from "./connection.js";
import { subscribeMediaQuery } from "./global-event-hub.js";
import { HubHttpError } from "./http-error.js";
import { localeIntlTag, t, useLocale } from "./i18n.js";
import {
  aggregateUsageOverview,
  createUsageProjectGroup,
  defaultCustomDateRange,
  deleteUsageProjectGroup,
  findMatchingUsageProjectGroup,
  formatUsageUsd,
  hasUsageLedgerWarning,
  loadUsageProjectGroups,
  renameUsageProjectGroup,
  resolveUsageTotalDisplayState,
  saveUsageProjectGroups,
  usageBotKey,
  type UsageBotRowMetrics,
  type UsageBotSnapshot,
  type UsageHostDescriptor,
  type UsageOverviewRange,
  type UsageOverviewRangeKind,
  type UsageProjectGroup,
  type UsageUnavailableReason,
} from "./usage-overview.js";
import "./usage-overview.css";

export type UsageOverviewHostSource = {
  id: string;
  name: string;
  connection?: HubConnection;
  bots: readonly Bot[];
};

export type UsageOverviewWorkspaceProps = {
  hosts: readonly UsageOverviewHostSource[];
  close: () => void;
  /** Optional desktop sidebar expand button when the main sidebar is collapsed. */
  sidebarToggle?: ReactNode;
  /** Optional clock override for deterministic tests. */
  now?: Date;
};

type FetchedBotRecord = {
  status: "loading" | "ready" | "no_records" | "unavailable";
  unavailableReason?: UsageUnavailableReason;
  usage: BotDashboard["usage"];
  configEngine?: string | null;
  configModel?: string | null;
  warnings: string[];
  fetchedAt?: number;
};

type ResolvedHost = {
  id: string;
  name: string;
  connection?: HubConnection;
  online: boolean;
  owner: boolean;
  bots: Bot[];
  signature: string;
};

const FETCH_CONCURRENCY = 6;
const FETCH_TIMEOUT_MS = 20_000;

const ENGINE_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini",
  kimi: "Kimi",
  deepseek: "DeepSeek",
  pi: "Pi",
  omp: "OMP",
};

function formatEngineBadge(engine: string): string {
  const clean = engine.trim();
  if (!clean) return "";
  const known = ENGINE_DISPLAY_NAMES[clean.toLowerCase()];
  if (known) return known;
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function unavailableReasonLabel(reason: UsageUnavailableReason | undefined): string {
  switch (reason) {
    case "host_offline":
      return t("主机离线");
    case "bot_offline":
      return t("Bot 离线");
    case "ledger_unreadable":
      return t("账本不可读");
    case "forbidden":
      return t("需要管理员权限");
    case "request_failed":
    default:
      return t("读取失败");
  }
}

function resolveHosts(hosts: readonly UsageOverviewHostSource[]): ResolvedHost[] {
  return hosts.map((host) => {
    const conn = host.connection;
    const online = conn?.state.status === "online";
    const userRole = conn?.state.user?.role;
    const owner = !userRole || userRole === "owner";
    const rawBots = conn && (conn.state.bots.length > 0 || online) ? conn.state.bots : host.bots;
    const bots = rawBots.filter((bot) => !bot.deletedAt);
    const botSig = bots.map((bot) => `${bot.id}:${bot.online}`).join(",");
    return {
      id: host.id,
      name: host.name,
      connection: conn,
      online,
      owner,
      bots,
      signature: `${host.id}|${online ? 1 : 0}|${owner ? 1 : 0}|${botSig}`,
    };
  });
}

function classifyFetchError(error: unknown, connection: HubConnection): UsageUnavailableReason {
  if (error instanceof HubHttpError) {
    if (error.code === "bot_offline" || error.status === 503) return "bot_offline";
    if (error.status === 403 || error.code === "bot_forbidden") return "forbidden";
    return "request_failed";
  }
  return connection.state.status !== "online" ? "host_offline" : "request_failed";
}

function engineModelText(engine: string, model: string): string {
  const displayEngine = formatEngineBadge(engine);
  if (displayEngine && model) return `${displayEngine} · ${model}`;
  return displayEngine || model || "—";
}

function useIsMobileViewport(): boolean {
  return useSyncExternalStore(
    useCallback((notify: () => void) => {
      if (typeof matchMedia !== "function") return () => {};
      return subscribeMediaQuery("(max-width:760px)", notify);
    }, []),
    () => (typeof matchMedia === "function" ? matchMedia("(max-width:760px)").matches : false),
    () => false,
  );
}

function HostCheckbox({
  checked,
  indeterminate,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  label: string;
  onChange: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={inputRef}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onChange={onChange}
    />
  );
}

export function UsageOverviewWorkspace({ hosts, close, sidebarToggle, now }: UsageOverviewWorkspaceProps) {
  const locale = useLocale();
  const isMobile = useIsMobileViewport();
  const rootRef = useRef<HTMLDivElement>(null);
  const initialNow = useMemo(() => now ?? new Date(), [now]);
  const [clockNow, setClockNow] = useState<Date>(() => initialNow);
  useEffect(() => {
    if (now) setClockNow(now);
  }, [now]);

  // Subscribe to each host connection, but only trigger re-renders when host
  // online state, user role, or Bot list actually changes (not on message bursts).
  const [hostRevision, setHostRevision] = useState(0);
  const lastSignatureRef = useRef("");
  const resolvedHosts = useMemo(() => {
    void hostRevision;
    return resolveHosts(hosts);
  }, [hosts, hostRevision]);

  const combinedSignature = resolvedHosts.map((host) => host.signature).join("||");
  lastSignatureRef.current = combinedSignature;

  useEffect(() => {
    const connections = hosts.flatMap((host) => (host.connection ? [host.connection] : []));
    const check = () => {
      const nextSig = resolveHosts(hosts).map((host) => host.signature).join("||");
      if (nextSig !== lastSignatureRef.current) {
        lastSignatureRef.current = nextSig;
        setHostRevision((value) => value + 1);
      }
    };
    const unsubs = connections.map((connection) => connection.subscribe(check));
    check();
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [hosts]);

  // Dashboard usage cache keyed by usageBotKey(hostId, botId).
  const [records, setRecords] = useState<Record<string, FetchedBotRecord>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number>();
  const fetchGenerationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const hostsRef = useRef(resolvedHosts);
  hostsRef.current = resolvedHosts;

  const fetchAll = useCallback(async () => {
    const generation = ++fetchGenerationRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (!now) setClockNow(new Date());
    const currentHosts = hostsRef.current;
    const tasks: Array<{ key: string; host: ResolvedHost; bot: Bot }> = [];
    const immediate: Record<string, FetchedBotRecord> = {};

    for (const host of currentHosts) {
      for (const bot of host.bots) {
        const key = usageBotKey(host.id, bot.id);
        if (!host.connection || !host.online) {
          immediate[key] = {
            status: "unavailable",
            unavailableReason: "host_offline",
            usage: null,
            warnings: [],
          };
        } else if (!host.owner) {
          immediate[key] = {
            status: "unavailable",
            unavailableReason: "forbidden",
            usage: null,
            warnings: [],
          };
        } else {
          tasks.push({ key, host, bot });
        }
      }
    }

    setRecords((prev) => {
      const next: Record<string, FetchedBotRecord> = { ...immediate };
      for (const { key } of tasks) {
        const existing = prev[key];
        next[key] =
          existing && (existing.status === "ready" || existing.status === "no_records")
            ? existing
            : { status: "loading", usage: null, warnings: [] };
      }
      return next;
    });

    if (tasks.length === 0) {
      setRefreshing(false);
      setLastRefreshedAt(Date.now());
      return;
    }

    setRefreshing(true);
    let cursor = 0;

    const runWorker = async () => {
      while (cursor < tasks.length) {
        if (controller.signal.aborted || fetchGenerationRef.current !== generation) return;
        const item = tasks[cursor++]!;
        const connection = item.host.connection!;
        let record: FetchedBotRecord;
        try {
          const raw = await connection.http<unknown>(
            `/api/bots/${encodeURIComponent(item.bot.id)}/dashboard`,
            { signal: anySignal([controller.signal, timeoutSignal(FETCH_TIMEOUT_MS)]) },
          );
          const parsed = botDashboardSchema.parse(raw);
          if (parsed.usage) {
            record = {
              status: "ready",
              usage: parsed.usage,
              configEngine: parsed.config?.engine,
              configModel: parsed.config?.model,
              warnings: parsed.warnings,
              fetchedAt: Date.now(),
            };
          } else if (hasUsageLedgerWarning(parsed.warnings)) {
            record = {
              status: "unavailable",
              unavailableReason: "ledger_unreadable",
              usage: null,
              configEngine: parsed.config?.engine,
              configModel: parsed.config?.model,
              warnings: parsed.warnings,
            };
          } else {
            record = {
              status: "no_records",
              usage: null,
              configEngine: parsed.config?.engine,
              configModel: parsed.config?.model,
              warnings: parsed.warnings,
              fetchedAt: Date.now(),
            };
          }
        } catch (error) {
          if (controller.signal.aborted || fetchGenerationRef.current !== generation) return;
          record = {
            status: "unavailable",
            unavailableReason: classifyFetchError(error, connection),
            usage: null,
            warnings: [],
          };
        }
        if (controller.signal.aborted || fetchGenerationRef.current !== generation) return;
        setRecords((prev) => ({ ...prev, [item.key]: record }));
      }
    };

    const workers = Array.from({ length: Math.min(FETCH_CONCURRENCY, tasks.length) }, () => runWorker());
    await Promise.all(workers);
    if (!controller.signal.aborted && fetchGenerationRef.current === generation) {
      setRefreshing(false);
      setLastRefreshedAt(Date.now());
    }
  }, [now]);

  // Fetch on mount and whenever any host reconnects or bot list changes.
  useEffect(() => {
    void fetchAll();
    return () => {
      abortRef.current?.abort();
    };
  }, [combinedSignature, fetchAll]);

  // Month buckets are UTC. A long month exceeds the signed 32-bit timer limit,
  // and a sleeping device can wake after the scheduled boundary.
  useEffect(() => {
    if (now) return;
    let timer: ReturnType<typeof setTimeout>;
    const month = clockNow.toISOString().slice(0, 7);
    const nextMonth = Date.UTC(clockNow.getUTCFullYear(), clockNow.getUTCMonth() + 1, 1);
    const checkMonth = () => {
      clearTimeout(timer);
      const current = new Date();
      if (current.toISOString().slice(0, 7) !== month) {
        void fetchAll();
        return;
      }
      timer = setTimeout(checkMonth, Math.min(2_147_483_647, nextMonth - current.getTime()));
    };
    checkMonth();
    document.addEventListener("visibilitychange", checkMonth);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkMonth);
    };
  }, [clockNow, fetchAll, now]);

  // Time range state.
  const defaultDates = useMemo(() => defaultCustomDateRange(initialNow), [initialNow]);
  const [rangeKind, setRangeKind] = useState<UsageOverviewRangeKind>("this_month");
  const [customStart, setCustomStart] = useState(defaultDates.startDate);
  const [customEnd, setCustomEnd] = useState(defaultDates.endDate);

  const range: UsageOverviewRange = useMemo(() => {
    if (rangeKind === "date_range") {
      return { kind: "date_range", startDate: customStart, endDate: customEnd };
    }
    return { kind: rangeKind };
  }, [rangeKind, customStart, customEnd]);

  // Selection state ("all" tracks every discovered Bot; "custom" tracks an explicit set).
  const [selectionMode, setSelectionMode] = useState<"all" | "custom">("all");
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());

  // Saved named project groups (localStorage).
  const [groups, setGroups] = useState<UsageProjectGroup[]>(() => loadUsageProjectGroups());
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renameGroupName, setRenameGroupName] = useState("");

  const persistGroups = useCallback((next: UsageProjectGroup[]) => {
    setGroups(next);
    saveUsageProjectGroups(next);
  }, []);

  // Build snapshots & host descriptors for pure aggregation.
  const { snapshots, hostDescriptors, allBotKeys } = useMemo(() => {
    const nextSnapshots: UsageBotSnapshot[] = [];
    const nextHosts: UsageHostDescriptor[] = [];
    const keys: string[] = [];

    for (const host of resolvedHosts) {
      nextHosts.push({
        id: host.id,
        name: host.name,
        online: host.online,
        ...(!host.online
          ? { unavailableReason: "host_offline" as const }
          : !host.owner
            ? { unavailableReason: "forbidden" as const }
            : {}),
      });
      for (const bot of host.bots) {
        const key = usageBotKey(host.id, bot.id);
        keys.push(key);
        const fetched = records[key];
        const status = !host.online
          ? "unavailable"
          : !host.owner
            ? "unavailable"
            : fetched?.status ?? "loading";
        const unavailableReason = !host.online
          ? "host_offline"
          : !host.owner
            ? "forbidden"
            : fetched?.unavailableReason;
        nextSnapshots.push({
          hostId: host.id,
          hostName: host.name,
          hostOnline: host.online,
          botId: bot.id,
          botName: bot.name,
          engine: bot.engine || fetched?.configEngine || "",
          model: bot.model || fetched?.configModel || "",
          status,
          unavailableReason,
          usage: host.online && host.owner ? (fetched?.usage ?? null) : null,
          warnings: fetched?.warnings ?? [],
        });
      }
    }
    return { snapshots: nextSnapshots, hostDescriptors: nextHosts, allBotKeys: keys };
  }, [resolvedHosts, records]);

  const summary = useMemo(
    () => aggregateUsageOverview(snapshots, hostDescriptors, selectedKeys, selectionMode, range, clockNow),
    [snapshots, hostDescriptors, selectedKeys, selectionMode, range, clockNow],
  );

  const allBotKeySet = useMemo(() => new Set(allBotKeys), [allBotKeys]);

  const effectiveSelectedKeys = useMemo(
    () => (selectionMode === "all" ? new Set(allBotKeys) : selectedKeys),
    [selectionMode, allBotKeys, selectedKeys],
  );

  const knownSelectedKeys = useCallback(
    () => new Set([...effectiveSelectedKeys].filter((key) => allBotKeySet.has(key))),
    [effectiveSelectedKeys, allBotKeySet],
  );

  const activeGroup = useMemo(
    () =>
      selectionMode === "all"
        ? undefined
        : findMatchingUsageProjectGroup(groups, selectedKeys, selectionMode, allBotKeys),
    [groups, selectedKeys, selectionMode, allBotKeys],
  );

  const rowsByHost = useMemo(() => {
    const map = new Map<string, UsageBotRowMetrics[]>();
    for (const row of summary.rows) {
      const list = map.get(row.hostId);
      if (list) list.push(row);
      else map.set(row.hostId, [row]);
    }
    return map;
  }, [summary.rows]);

  const selectAllBots = () => {
    setSelectionMode("all");
    setSelectedKeys(new Set(allBotKeys));
  };

  const clearSelection = () => {
    setSelectionMode("custom");
    setSelectedKeys(new Set());
  };

  const toggleBot = (key: string) => {
    const next = knownSelectedKeys();
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelectionMode("custom");
    setSelectedKeys(next);
  };

  const toggleHostBots = (hostId: string) => {
    const hostRows = rowsByHost.get(hostId) ?? [];
    if (!hostRows.length) return;
    const hostKeys = hostRows.map((row) => row.key);
    const allChecked = hostKeys.every((key) => effectiveSelectedKeys.has(key));
    const next = knownSelectedKeys();
    for (const key of hostKeys) {
      if (allChecked) next.delete(key);
      else next.add(key);
    }
    setSelectionMode("custom");
    setSelectedKeys(next);
  };

  const applyProjectGroup = (group: UsageProjectGroup) => {
    setSelectionMode("custom");
    setSelectedKeys(new Set(group.botKeys));
  };

  const submitCreateGroup = () => {
    const keys = [...knownSelectedKeys()];
    const { groups: next, created } = createUsageProjectGroup(groups, newGroupName, keys);
    if (!created) return;
    persistGroups(next);
    setNewGroupName("");
    setCreatingGroup(false);
    setSelectionMode("custom");
    setSelectedKeys(new Set(created.botKeys));
  };

  const submitRenameGroup = (id: string) => {
    const next = renameUsageProjectGroup(groups, id, renameGroupName);
    persistGroups(next);
    setRenamingGroupId(null);
    setRenameGroupName("");
  };

  const removeGroup = (id: string) => {
    persistGroups(deleteUsageProjectGroup(groups, id));
    if (renamingGroupId === id) {
      setRenamingGroupId(null);
      setRenameGroupName("");
    }
  };

  // Focus & Escape / Android back navigation.
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  const handleBack = useCallback(() => {
    if (creatingGroup) {
      setCreatingGroup(false);
      setNewGroupName("");
      return;
    }
    if (renamingGroupId) {
      setRenamingGroupId(null);
      setRenameGroupName("");
      return;
    }
    close();
  }, [creatingGroup, renamingGroupId, close]);

  useBackAction(rootRef, handleBack);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      handleBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleBack]);

  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(localeIntlTag(locale), {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    [locale],
  );

  // Offline / unavailable metrics aligned to the current selection.
  const unavailableHostIds = useMemo(
    () => new Set(summary.unavailableHosts.map((item) => item.hostId)),
    [summary.unavailableHosts],
  );
  const selectedUnavailableOnOnlineHosts = useMemo(
    () => summary.unavailableSelectedBots.filter((row) => !unavailableHostIds.has(row.hostId)),
    [summary.unavailableSelectedBots, unavailableHostIds],
  );
  const missingCount = summary.selectedUnavailableHosts.length + selectedUnavailableOnOnlineHosts.length;

  const restrictedHosts = summary.selectedUnavailableHosts.filter(host => host.reason === "forbidden").length;
  const offlineHosts = summary.selectedUnavailableHosts.filter(host => host.reason === "host_offline").length;
  const hasNonOfflineGap = restrictedHosts > 0 || selectedUnavailableOnOnlineHosts.some(
    row => row.unavailableReason !== "host_offline" && row.unavailableReason !== "bot_offline",
  );
  const gapNote = restrictedHosts > 0
    ? t("{0} 台主机需要管理员权限", restrictedHosts)
    : hasNonOfflineGap ? t("暂未获取的 Bot 不计为 0") : t("离线主机不计为 0");

  const scopeTitle =
    selectionMode === "all"
      ? t("全部 Bot")
      : activeGroup
        ? activeGroup.name
        : t("已选");

  const periodBadgeText =
    rangeKind === "all_time"
      ? t("全部")
      : rangeKind === "date_range" && summary.invalidDateRange
        ? "—"
        : summary.rangeLabel || t("全部");

  const displayState = resolveUsageTotalDisplayState(summary);
  const isReadyTotal = displayState === "normal" || displayState === "unmetered_only";
  const unmeteredCount = summary.invalidDateRange ? 0 : summary.unmeteredRequestCount;
  const hasAlertState =
    displayState !== "invalid_date_range" &&
    displayState !== "loading" &&
    (missingCount > 0 || unmeteredCount > 0);

  const totalTokensDisplay = (() => {
    switch (displayState) {
      case "invalid_date_range":
      case "empty_selection":
        return "—";
      case "loading":
        return t("读取中…");
      case "unavailable":
        return t("暂未获取");
      case "unmetered_only":
        return t("未上报");
      case "normal":
        return summary.totalTokens.toLocaleString();
    }
  })();

  const totalCostKpiText = (() => {
    switch (displayState) {
      case "invalid_date_range":
      case "empty_selection":
        return "—";
      case "loading":
        return t("读取中…");
      case "unavailable":
        return t("暂未获取");
      case "unmetered_only":
      case "normal":
        return summary.hasRecordedCost ? formatUsageUsd(summary.totalCostUsd) : "—";
    }
  })();

  const alertKpiText = (() => {
    if (displayState === "invalid_date_range") return "—";
    if (displayState === "loading") return t("读取中…");
    if (hasNonOfflineGap) return t("{0} 暂未获取 · {1} 次未计量", missingCount, unmeteredCount.toLocaleString());
    return t("{0} 离线 · {1} 次未计量", missingCount, unmeteredCount.toLocaleString());
  })();

  const renderTotalTokenBreakdownCell = (value: number) => {
    if (displayState === "unavailable") {
      return <span className="usage-cell-muted">{t("暂未获取")}</span>;
    }
    if (displayState !== "normal") {
      return <span className="usage-cell-muted">—</span>;
    }
    return value.toLocaleString();
  };

  const renderTotalTokensCell = () => {
    if (displayState === "unavailable") {
      return <span className="usage-pill is-unavailable">{t("暂未获取")}</span>;
    }
    if (displayState !== "normal") {
      return <span className="usage-cell-muted">{totalTokensDisplay}</span>;
    }
    return <span className="usage-total-tokens">{totalTokensDisplay}</span>;
  };

  const renderTotalCostCell = () => {
    switch (displayState) {
      case "invalid_date_range":
      case "empty_selection":
        return <span className="usage-cell-muted">—</span>;
      case "loading":
        return <span className="usage-cell-muted">{t("读取中…")}</span>;
      case "unavailable":
        return <span className="usage-pill is-unavailable">{t("暂未获取")}</span>;
      case "unmetered_only":
      case "normal":
        if (summary.hasRecordedCost) {
          return (
            <span className="usage-cost-inline">
              <span>{formatUsageUsd(summary.totalCostUsd)}</span>
              <span className="usage-pill is-recorded">{t("已记录")}</span>
            </span>
          );
        }
        return <span className="usage-cell-muted">—</span>;
    }
  };

  const renderTotalUnmeteredCell = () => {
    switch (displayState) {
      case "invalid_date_range":
      case "empty_selection":
        return <span className="usage-cell-muted">—</span>;
      case "loading":
        return <span className="usage-cell-muted">{t("读取中…")}</span>;
      case "unavailable":
        return <span className="usage-cell-muted">{t("暂未获取")}</span>;
      case "unmetered_only":
      case "normal":
        return summary.unmeteredRequestCount > 0 ? (
          <span className="usage-unmetered-val">
            {t("{0} 次", summary.unmeteredRequestCount.toLocaleString())}
          </span>
        ) : (
          <span className="usage-cell-muted">0</span>
        );
    }
  };

  const totalRowLabel = (() => {
    if (hasNonOfflineGap && summary.unavailableSelectedCount > 0) {
      const bots = t("合计（已选 {0} 个 Bot，{1} 个暂未获取）", summary.selectedCount, summary.unavailableSelectedCount);
      return summary.unavailableEmptyHostCount > 0
        ? [bots, t("{0} 台主机暂未获取", summary.unavailableEmptyHostCount)].join(" · ") : bots;
    }
    if (summary.unavailableSelectedCount > 0 && summary.unavailableEmptyHostCount > 0) {
      return t(
        "合计（已选 {0} 个 Bot，{1} 个在线 + {2} 个离线 · {3} 台主机暂未获取）",
        summary.selectedCount,
        summary.availableSelectedCount,
        summary.unavailableSelectedCount,
        summary.unavailableEmptyHostCount,
      );
    }
    if (summary.unavailableSelectedCount > 0) {
      return t(
        "合计（已选 {0} 个 Bot，{1} 个在线 + {2} 个离线暂未获取）",
        summary.selectedCount,
        summary.availableSelectedCount,
        summary.unavailableSelectedCount,
      );
    }
    if (summary.unavailableEmptyHostCount > 0) {
      return t(
        "合计（已选 {0} 个 Bot，另有 {1} 台主机暂未获取）",
        summary.selectedCount,
        summary.unavailableEmptyHostCount,
      );
    }
    return t("合计（已选 {0} 个 Bot）", summary.selectedCount);
  })();

  const emptyOfflineHosts = resolvedHosts.filter(
    (host) => (!host.online || !host.owner) && (rowsByHost.get(host.id)?.length ?? 0) === 0,
  );

  const renderRowCostCell = (row: UsageBotRowMetrics) => {
    if (summary.invalidDateRange) return <span className="usage-cell-muted">—</span>;
    switch (row.costStatus) {
      case "loading":
        return <span className="usage-cell-muted">{t("读取中…")}</span>;
      case "recorded":
        return (
          <span className="usage-cost-inline">
            <span>{formatUsageUsd(row.costUsd)}</span>
            <span className="usage-pill is-recorded">{t("已记录")}</span>
          </span>
        );
      case "token_only":
      case "unmetered_only":
        return <span className="usage-cell-muted">{t("— 未上报")}</span>;
      case "no_usage":
      default:
        return <span className="usage-cell-muted">—</span>;
    }
  };

  const renderCreateGroupForm = () => (
    <form
      className="usage-group-form"
      onSubmit={(event) => {
        event.preventDefault();
        submitCreateGroup();
      }}
    >
      <input
        type="text"
        autoFocus
        value={newGroupName}
        maxLength={60}
        aria-label={t("新项目组名称")}
        placeholder={t("输入项目组名称，例如：发版小组")}
        onChange={(event) => setNewGroupName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
            event.preventDefault();
          }
        }}
      />
      <div className="usage-group-form-actions">
        <button
          type="button"
          className="usage-overview-btn quiet"
          onClick={() => {
            setCreatingGroup(false);
            setNewGroupName("");
          }}
        >
          {t("取消")}
        </button>
        <button
          type="submit"
          className="usage-overview-btn primary"
          disabled={!newGroupName.trim() || summary.selectedCount === 0}
        >
          {t("保存项目组")}
        </button>
      </div>
    </form>
  );

  const renderDateRangeInputs = () =>
    rangeKind === "date_range" ? (
      <div className="usage-date-inputs">
        <label>
          <span>{t("开始日期")}</span>
          <input
            type="date"
            aria-label={t("开始日期")}
            value={customStart}
            onChange={(event) => setCustomStart(event.target.value)}
          />
        </label>
        <label>
          <span>{t("结束日期")}</span>
          <input
            type="date"
            aria-label={t("结束日期")}
            value={customEnd}
            onChange={(event) => setCustomEnd(event.target.value)}
          />
        </label>
        {summary.invalidDateRange && (
          <p className="usage-date-error" role="alert">
            {t("开始日期不能晚于结束日期，请重新选择。")}
          </p>
        )}
      </div>
    ) : null;

  if (isMobile) {
    const mobileGroupSelectValue =
      selectionMode === "all" ? "__all__" : activeGroup ? activeGroup.id : "__custom__";
    const mobileSummaryHeading = hasNonOfflineGap
      ? t("已选合计（{0} 个 Bot 已获取）", summary.availableSelectedCount)
      : summary.unavailableSelectedCount > 0 || summary.unavailableEmptyHostCount > 0
        ? t(
            "已选合计（{0} 在线 + {1} 离线）",
            summary.availableSelectedCount,
            summary.unavailableSelectedCount + summary.unavailableEmptyHostCount,
          )
        : t("已选合计（{0} 在线）", summary.availableSelectedCount);
    const mobileSubParts: string[] = [t("仅含已上报金额（不估算）")];
    if (unmeteredCount > 0) {
      mobileSubParts.push(t("{0} 次未计量", unmeteredCount.toLocaleString()));
    }
    if (offlineHosts) mobileSubParts.push(t("{0} 台主机离线暂未获取", offlineHosts));
    if (restrictedHosts) mobileSubParts.push(gapNote);
    if (selectedUnavailableOnOnlineHosts.length > 0) {
      mobileSubParts.push(t("{0} 个 Bot 暂未获取", selectedUnavailableOnOnlineHosts.length));
    }

    return (
      <div
        ref={rootRef}
        tabIndex={-1}
        className="usage-overview-shell is-mobile"
        data-testid="usage-overview-workspace"
      >
        <header className="usage-overview-topbar usage-mobile-topbar">
          <div className="usage-mobile-topbar-left">
            <button
              type="button"
              className="usage-mobile-back"
              aria-label={t("返回")}
              onClick={close}
            >
              <ArrowLeft size={18} aria-hidden="true" />
            </button>
            <h1 className="usage-mobile-title">
              {t("用量汇总")} · {scopeTitle}
            </h1>
          </div>
          <div className="usage-mobile-topbar-right">
            <button
              type="button"
              className="usage-mobile-save-btn"
              disabled={summary.selectedCount === 0}
              onClick={() => {
                setRenamingGroupId(null);
                setCreatingGroup((open) => !open);
                setNewGroupName("");
              }}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t("存为项目")}</span>
            </button>
            <button
              type="button"
              className="usage-overview-icon-action"
              aria-label={t("刷新")}
              disabled={refreshing}
              onClick={() => {
                void fetchAll();
              }}
            >
              <RefreshCw size={14} className={refreshing ? "spin" : undefined} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="usage-mobile-body">
          {creatingGroup && renderCreateGroupForm()}

          <div className="usage-mobile-controls">
            <div className="usage-range-segmented is-mobile" role="group" aria-label={t("时间范围")}>
              {(
                [
                  ["this_month", t("本月")],
                  ["last_month", t("上月")],
                  ["date_range", t("日期")],
                  ["all_time", t("全部")],
                ] as const
              ).map(([kind, label]) => (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={rangeKind === kind}
                  onClick={() => setRangeKind(kind)}
                >
                  {label}
                </button>
              ))}
            </div>
            <select
              className="usage-mobile-group-select"
              aria-label={t("项目分组")}
              value={mobileGroupSelectValue}
              onChange={(event) => {
                const value = event.target.value;
                if (value === "__all__") {
                  selectAllBots();
                  return;
                }
                const target = groups.find((group) => group.id === value);
                if (target) applyProjectGroup(target);
              }}
            >
              <option value="__all__">{t("全部 Bot")}</option>
              {groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
              {mobileGroupSelectValue === "__custom__" && (
                <option value="__custom__" disabled>
                  {t("已选")}
                </option>
              )}
            </select>
          </div>

          {renderDateRangeInputs()}

          {summary.hasFallbackBackup && (
            <div className="usage-banner is-info" role="status">
              <Info size={15} aria-hidden="true" />
              <div className="usage-banner-body">
                <span>{t("部分已勾选 Bot 的当前账本不可读，正在使用最近有效备份，数据可能较旧。")}</span>
              </div>
            </div>
          )}

          <section
            className="usage-mobile-summary-card"
            aria-label={t("汇总指标")}
            data-testid="usage-overview-total-row"
          >
            <div className="usage-mobile-summary-head">
              <span>{mobileSummaryHeading}</span>
              {isReadyTotal && summary.hasRecordedCost ? (
                <span className="usage-pill is-recorded">{t("已记录")}</span>
              ) : displayState === "unavailable" ? (
                <span className="usage-pill is-unavailable">{t("暂未获取")}</span>
              ) : null}
            </div>
            <div className="usage-mobile-summary-metrics">
              <strong className="usage-mobile-summary-tokens">
                {displayState === "normal" ? `${summary.totalTokens.toLocaleString()} tok` : totalTokensDisplay}
              </strong>
              <strong
                className={`usage-mobile-summary-cost${isReadyTotal && summary.hasRecordedCost ? " is-recorded" : ""}`}
              >
                {totalCostKpiText}
              </strong>
            </div>
            <p className="usage-mobile-summary-sub">{mobileSubParts.join(" · ")}</p>
          </section>

          <section className="usage-mobile-bot-list" aria-label={t("各 Bot 用量明细")}>
            {summary.rows.length === 0 && emptyOfflineHosts.length === 0 ? (
              <p className="usage-table-empty">{t("当前没有可展示的 Bot。")}</p>
            ) : (
              <>
                {summary.rows.map((row) => {
                  const isUnavailable = row.status === "unavailable";
                  const isLoading = row.status === "loading";
                  const showTokens =
                    !summary.invalidDateRange &&
                    !isUnavailable &&
                    !isLoading &&
                    (row.requestCount > 0 || row.totalTokens > 0);
                  return (
                    <label
                      key={row.key}
                      data-usage-row={row.key}
                      className={`usage-mobile-bot-card${!row.selected ? " is-unchecked" : ""}${isUnavailable ? " is-unavailable" : ""}`}
                    >
                      <div className="usage-mobile-bot-top">
                        <input
                          type="checkbox"
                          checked={row.selected}
                          aria-label={t("计入汇总：{0} · {1}", row.hostName, row.botName)}
                          onChange={() => toggleBot(row.key)}
                        />
                        <span
                          className={`usage-row-dot ${isUnavailable ? "is-offline" : row.selected ? "is-online" : "is-muted"}`}
                          aria-hidden="true"
                        />
                        <span className="usage-mobile-bot-title">
                          {row.hostName} · {row.botName}
                        </span>
                        {isUnavailable ? (
                          <span className="usage-pill is-unavailable">{t("暂未获取")}</span>
                        ) : isLoading ? (
                          <span className="usage-cell-muted">{t("读取中…")}</span>
                        ) : (
                          <strong className="usage-mobile-bot-tokens">
                            {showTokens ? row.totalTokens.toLocaleString() : "—"}
                          </strong>
                        )}
                      </div>
                      <div className="usage-mobile-bot-bottom">
                        {isUnavailable ? (
                          <span className="usage-mobile-bot-unavail-note">
                            {t("{0}，不计为 0", unavailableReasonLabel(row.unavailableReason))}
                          </span>
                        ) : (
                          <>
                            <span className="usage-mobile-bot-io">
                              {showTokens
                                ? t("入 {0} / 出 {1}", row.inputTokens.toLocaleString(), row.outputTokens.toLocaleString())
                                : engineModelText(row.engine, row.model)}
                            </span>
                            <span className="usage-mobile-bot-cost">
                              {row.costStatus === "recorded" ? (
                                <>
                                  <span>{formatUsageUsd(row.costUsd)}</span>
                                  <span className="usage-mobile-recorded-tag">{t("已记录")}</span>
                                </>
                              ) : row.costStatus === "token_only" || row.costStatus === "unmetered_only" ? (
                                row.unmeteredRequestCount > 0 ? (
                                  t("— 未上报 · {0} 次未计量", row.unmeteredRequestCount.toLocaleString())
                                ) : (
                                  t("— 未上报")
                                )
                              ) : (
                                "—"
                              )}
                            </span>
                          </>
                        )}
                      </div>
                    </label>
                  );
                })}
                {emptyOfflineHosts.map((host) => (
                  <div
                    key={`offline-host:${host.id}`}
                    className="usage-mobile-bot-card is-unavailable is-host-placeholder"
                  >
                    <div className="usage-mobile-bot-top">
                      <span className="usage-row-dot is-offline" aria-hidden="true" />
                      <span className="usage-mobile-bot-title">{host.name}</span>
                      <span className="usage-pill is-unavailable">{t("暂未获取")}</span>
                    </div>
                    <div className="usage-mobile-bot-bottom">
                      <span className="usage-mobile-bot-unavail-note">
                        {t("{0}，不计为 0", host.online ? t("需要管理员权限") : t("主机离线"))}
                      </span>
                    </div>
                  </div>
                ))}
              </>
            )}
          </section>

          <p className="usage-mobile-footnote">
            {t("实时读取各主机现有用量账本，不改动记账与预算机制")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="usage-overview-shell"
      data-testid="usage-overview-workspace"
    >
      <header className="usage-overview-topbar">
        <div className="usage-overview-topbar-left">
          {sidebarToggle}
          <div className="usage-overview-title-block">
            <div className="usage-overview-title-row">
              <BarChart3 size={17} className="usage-overview-title-icon" aria-hidden="true" />
              <h1>{t("跨 Bot 用量汇总")}</h1>
            </div>
            <p className="usage-overview-subtitle">
              {t("汇总所有已连接主机的现有 Bot 账本 · 勾选左侧一组 Bot 即为项目合计")}
            </p>
          </div>
        </div>
        <div className="usage-overview-topbar-right">
          <div className="usage-range-segmented" role="group" aria-label={t("时间范围")}>
            {(
              [
                ["this_month", t("本月")],
                ["last_month", t("上月")],
                ["date_range", t("自定义日期")],
                ["all_time", t("全部")],
              ] as const
            ).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                aria-pressed={rangeKind === kind}
                onClick={() => setRangeKind(kind)}
              >
                {kind === "date_range" && <Calendar size={12} aria-hidden="true" />}
                <span>{label}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            className="usage-overview-icon-action"
            aria-label={t("刷新")}
            title={
              lastRefreshedAt !== undefined
                ? t("更新于 {0}", timeFormatter.format(new Date(lastRefreshedAt)))
                : t("刷新")
            }
            disabled={refreshing}
            onClick={() => {
              void fetchAll();
            }}
          >
            <RefreshCw size={14} className={refreshing ? "spin" : undefined} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="usage-overview-icon-action quiet"
            aria-label={t("返回")}
            title={t("返回")}
            onClick={close}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="usage-overview-body">
        <aside className="usage-overview-rail" aria-label={t("项目分组与 Bot 选择")}>
          <section className="usage-rail-section" aria-label={t("项目分组（已选 Bot）")}>
            <div className="usage-rail-section-head">
              <h2>{t("项目分组（已选 Bot）")}</h2>
              <button
                type="button"
                className="usage-rail-create-btn"
                disabled={summary.selectedCount === 0}
                onClick={() => {
                  setRenamingGroupId(null);
                  setCreatingGroup((open) => !open);
                  setNewGroupName("");
                }}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t("新建")}</span>
              </button>
            </div>

            {creatingGroup && renderCreateGroupForm()}

            <div className="usage-preset-list">
              <div className="usage-preset-row">
                <button
                  type="button"
                  className="usage-preset-btn"
                  aria-pressed={selectionMode === "all"}
                  onClick={selectAllBots}
                >
                  <span className="usage-preset-name">{t("全部 Bot")}</span>
                  <span className="usage-preset-count">{summary.totalBotCount}</span>
                </button>
              </div>
              {groups.map((group) => {
                const isRenaming = renamingGroupId === group.id;
                const isActive = activeGroup?.id === group.id && selectionMode === "custom";
                if (isRenaming) {
                  return (
                    <form
                      key={group.id}
                      className="usage-group-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        submitRenameGroup(group.id);
                      }}
                    >
                      <input
                        type="text"
                        autoFocus
                        value={renameGroupName}
                        maxLength={60}
                        aria-label={t("项目组名称")}
                        placeholder={t("输入项目组名称")}
                        onChange={(event) => setRenameGroupName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
                            event.preventDefault();
                          }
                        }}
                      />
                      <div className="usage-group-form-actions">
                        <button
                          type="button"
                          className="usage-overview-btn quiet"
                          onClick={() => {
                            setRenamingGroupId(null);
                            setRenameGroupName("");
                          }}
                        >
                          <X size={13} aria-hidden="true" />
                          <span>{t("取消")}</span>
                        </button>
                        <button
                          type="submit"
                          className="usage-overview-btn primary"
                          disabled={!renameGroupName.trim()}
                        >
                          <Check size={13} aria-hidden="true" />
                          <span>{t("保存")}</span>
                        </button>
                      </div>
                    </form>
                  );
                }
                return (
                  <div key={group.id} className="usage-preset-row">
                    <button
                      type="button"
                      className="usage-preset-btn"
                      aria-pressed={isActive}
                      onClick={() => applyProjectGroup(group)}
                    >
                      <span className="usage-preset-name">{group.name}</span>
                      <span className="usage-preset-count">{group.botKeys.length}</span>
                    </button>
                    <span className="usage-preset-actions">
                      <button
                        type="button"
                        className="usage-icon-btn"
                        aria-label={t("重命名项目组：{0}", group.name)}
                        title={t("重命名")}
                        onClick={() => {
                          setCreatingGroup(false);
                          setRenamingGroupId(group.id);
                          setRenameGroupName(group.name);
                        }}
                      >
                        <Pencil size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="usage-icon-btn danger"
                        aria-label={t("删除项目组：{0}", group.name)}
                        title={t("删除")}
                        onClick={() => removeGroup(group.id)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
          </section>

          <hr className="usage-rail-divider" />

          <section className="usage-rail-section" aria-label={t("勾选纳入合计的 Bot")}>
            <div className="usage-rail-section-head">
              <h2>{t("勾选纳入合计的 Bot")}</h2>
              <span className="usage-rail-quick-actions">
                <button
                  type="button"
                  className="usage-rail-link"
                  disabled={summary.totalBotCount === 0}
                  onClick={selectAllBots}
                >
                  {t("全选")}
                </button>
                <button
                  type="button"
                  className="usage-rail-link"
                  disabled={summary.selectedCount === 0 && !summary.hasUnavailableEmptyHost}
                  onClick={clearSelection}
                >
                  {t("清空")}
                </button>
              </span>
            </div>

            <div className="usage-rail-hosts">
              {resolvedHosts.map((host) => {
                const hostRows = rowsByHost.get(host.id) ?? [];
                const selectedInHost = hostRows.filter((row) => row.selected).length;
                const allInHostChecked = hostRows.length > 0 && selectedInHost === hostRows.length;
                const someInHostChecked = selectedInHost > 0 && selectedInHost < hostRows.length;
                return (
                  <div key={host.id} className="usage-rail-host" data-usage-host={host.id}>
                    <label className={`usage-rail-host-head${!host.online ? " is-offline" : ""}`}>
                      <HostCheckbox
                        checked={allInHostChecked}
                        indeterminate={someInHostChecked}
                        disabled={hostRows.length === 0}
                        label={t("全选 {0} 的 Bot", host.name)}
                        onChange={() => toggleHostBots(host.id)}
                      />
                      <span
                        className={`usage-row-dot ${host.online ? "is-online" : "is-offline"}`}
                        aria-hidden="true"
                      />
                      <span className="usage-rail-host-name" title={host.name}>
                        {host.name}
                      </span>
                      {!host.online && (
                        <span className="usage-rail-host-offline">· {t("离线")}</span>
                      )}
                    </label>
                    {hostRows.length > 0 ? (
                      <div className="usage-rail-bot-list">
                        {hostRows.map((row) => {
                          const isUnavailable = row.status === "unavailable";
                          return (
                            <label
                              key={row.key}
                              className={`usage-rail-bot${isUnavailable ? " is-unavailable" : ""}${!row.selected ? " is-unchecked" : ""}`}
                            >
                              <input
                                type="checkbox"
                                checked={row.selected}
                                aria-label={t("计入汇总：{0} · {1}", row.hostName, row.botName)}
                                onChange={() => toggleBot(row.key)}
                              />
                              <span className="usage-rail-bot-text" title={engineModelText(row.engine, row.model)}>
                                <span className="usage-rail-bot-name">{row.botName}</span>
                                {isUnavailable && (
                                  <span className="usage-rail-bot-unavail">
                                    {t("（{0}）", t("暂未获取"))}
                                  </span>
                                )}
                                {row.usageSource === "last-good" && (
                                  <span className="usage-pill is-neutral">{t("备份")}</span>
                                )}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="usage-rail-host-empty">
                        {host.online ? t("此主机暂无 Bot") : t("主机离线，暂未获取 Bot 列表")}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </aside>

        <main className="usage-overview-main" aria-label={t("用量汇总明细")}>
          <div className="usage-overview-main-scroll">
            <div className="usage-overview-main-inner">
              {renderDateRangeInputs()}

              {summary.hasFallbackBackup && (
                <div className="usage-banner is-info" role="status">
                  <Info size={15} aria-hidden="true" />
                  <div className="usage-banner-body">
                    <span>{t("部分已勾选 Bot 的当前账本不可读，正在使用最近有效备份，数据可能较旧。")}</span>
                  </div>
                </div>
              )}

              <section className="usage-kpi-grid" aria-label={t("汇总指标")}>
                <article className="usage-kpi-card is-tokens" data-kpi="tokens">
                  <div className="usage-kpi-head">
                    <span className="usage-kpi-label">{t("{0} · 合计 Tokens", scopeTitle)}</span>
                    <span className="usage-kpi-period">{periodBadgeText}</span>
                  </div>
                  <strong
                    className={`usage-kpi-value${displayState !== "normal" ? " is-muted" : ""}`}
                  >
                    {totalTokensDisplay}
                  </strong>
                  <div className="usage-kpi-sub">
                    {displayState === "invalid_date_range" ? (
                      <span>{t("请选择有效的起止日期（UTC）")}</span>
                    ) : displayState === "loading" ? (
                      <span>{t("读取中…")}</span>
                    ) : displayState === "unavailable" ? (
                      <span>{t("暂未获取的 Bot 不计为 0")}</span>
                    ) : displayState === "empty_selection" ? (
                      <span>{t("请在左侧勾选要汇总的 Bot")}</span>
                    ) : displayState === "unmetered_only" ? (
                      <span>{t("所选 Bot 仅有未上报 token 的轮次")}</span>
                    ) : (
                      <span>
                        {t(
                          "输入 {0} · 输出 {1} · 缓存 {2}",
                          summary.inputTokens.toLocaleString(),
                          summary.outputTokens.toLocaleString(),
                          summary.cachedTokens.toLocaleString(),
                        )}
                      </span>
                    )}
                  </div>
                </article>

                <article className="usage-kpi-card is-cost" data-kpi="cost">
                  <div className="usage-kpi-head">
                    <span className="usage-kpi-label">{t("已记录金额（不估算）")}</span>
                    {isReadyTotal && summary.hasRecordedCost && (
                      <span className="usage-pill is-recorded">{t("已记录")}</span>
                    )}
                  </div>
                  <strong
                    className={`usage-kpi-value${isReadyTotal && summary.hasRecordedCost ? " is-cost-value" : " is-muted"}`}
                  >
                    {totalCostKpiText}
                  </strong>
                  <div className="usage-kpi-sub">
                    {displayState === "invalid_date_range" ? (
                      <span>{t("请选择有效的起止日期（UTC）")}</span>
                    ) : displayState === "loading" ? (
                      <span>{t("读取中…")}</span>
                    ) : displayState === "unavailable" ? (
                      <span>{t("暂未获取的 Bot 不计为 0")}</span>
                    ) : isReadyTotal && summary.recordedCostBotCount > 0 ? (
                      <span>{t("仅含 {0} 个已上报费用 Bot", summary.recordedCostBotCount)}</span>
                    ) : (
                      <span>{t("暂无已上报费用")}</span>
                    )}
                  </div>
                </article>

                <article
                  className={`usage-kpi-card is-alerts${hasAlertState ? " is-alert" : ""}`}
                  data-kpi="alerts"
                  data-alert-active={hasAlertState ? "true" : "false"}
                >
                  <div className="usage-kpi-head">
                    <span className="usage-kpi-label">{t("缺失/离线提示")}</span>
                  </div>
                  <strong
                    className={`usage-kpi-value${hasAlertState ? " is-alert-value" : " is-neutral-value"}${displayState === "invalid_date_range" || displayState === "loading" ? " is-muted" : ""}`}
                  >
                    {alertKpiText}
                  </strong>
                  <div className="usage-kpi-sub">
                    {displayState === "invalid_date_range" ? (
                      <span>{t("请选择有效的起止日期（UTC）")}</span>
                    ) : (
                      <span>{gapNote}</span>
                    )}
                  </div>
                </article>
              </section>

              <section className="usage-table-section" aria-label={t("各 Bot 用量明细")}>
                <div className="usage-table-wrap">
                  {summary.rows.length === 0 && emptyOfflineHosts.length === 0 ? (
                    <p className="usage-table-empty">{t("当前没有可展示的 Bot。")}</p>
                  ) : (
                    <table className="usage-table" aria-label={t("各 Bot 用量明细")}>
                      <thead>
                        <tr>
                          <th>{t("主机 · Bot · 引擎")}</th>
                          <th className="is-num">{t("输入")}</th>
                          <th className="is-num">{t("输出")}</th>
                          <th className="is-num">{t("缓存")}</th>
                          <th className="is-num">{t("总计 Tokens")}</th>
                          <th className="is-num">{t("已记录金额")}</th>
                          <th className="is-num">{t("未计量")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.rows.map((row) => {
                          const isUnavailable = row.status === "unavailable";
                          const isLoading = row.status === "loading";
                          const showTokens =
                            !summary.invalidDateRange &&
                            !isUnavailable &&
                            !isLoading &&
                            (row.requestCount > 0 || row.totalTokens > 0);
                          const engineLabel = formatEngineBadge(row.engine);

                          if (isUnavailable) {
                            return (
                              <tr
                                key={row.key}
                                data-usage-row={row.key}
                                className={`is-unavailable${row.selected ? "" : " is-unchecked"}`}
                              >
                                <td className="is-bot">
                                  <div className="usage-bot-inline" title={engineModelText(row.engine, row.model)}>
                                    <span className="usage-row-dot is-offline" aria-hidden="true" />
                                    <span className="usage-bot-host">{row.hostName}</span>
                                    <span className="usage-bot-sep" aria-hidden="true">·</span>
                                    <strong className="usage-bot-name">{row.botName}</strong>
                                    {engineLabel && <span className="usage-engine-tag">{engineLabel}</span>}
                                  </div>
                                </td>
                                <td colSpan={6} className="usage-cell-unavailable-span">
                                  <span className="usage-unavailable-chip">
                                    {t("暂未获取（{0}，未计为 0）", unavailableReasonLabel(row.unavailableReason))}
                                  </span>
                                </td>
                              </tr>
                            );
                          }

                          return (
                            <tr
                              key={row.key}
                              data-usage-row={row.key}
                              className={row.selected ? undefined : "is-unchecked"}
                            >
                              <td className="is-bot">
                                <div className="usage-bot-inline" title={engineModelText(row.engine, row.model)}>
                                  <span
                                    className={`usage-row-dot ${row.selected ? "is-online" : "is-muted"}`}
                                    aria-hidden="true"
                                  />
                                  <span className="usage-bot-host">{row.hostName}</span>
                                  <span className="usage-bot-sep" aria-hidden="true">·</span>
                                  <strong className="usage-bot-name">{row.botName}</strong>
                                  {engineLabel && <span className="usage-engine-tag">{engineLabel}</span>}
                                  {row.usageSource === "last-good" && (
                                    <span className="usage-pill is-neutral">{t("备份")}</span>
                                  )}
                                </div>
                              </td>
                              <td className="is-num">
                                {showTokens ? (
                                  row.inputTokens.toLocaleString()
                                ) : (
                                  <span className="usage-cell-muted">—</span>
                                )}
                              </td>
                              <td className="is-num">
                                {showTokens ? (
                                  row.outputTokens.toLocaleString()
                                ) : (
                                  <span className="usage-cell-muted">—</span>
                                )}
                              </td>
                              <td className="is-num">
                                {showTokens ? (
                                  row.cachedTokens.toLocaleString()
                                ) : (
                                  <span className="usage-cell-muted">—</span>
                                )}
                              </td>
                              <td className="is-num usage-cell-total">
                                {isLoading ? (
                                  <span className="usage-cell-muted">{t("读取中…")}</span>
                                ) : showTokens ? (
                                  row.totalTokens.toLocaleString()
                                ) : (
                                  <span className="usage-cell-muted">—</span>
                                )}
                              </td>
                              <td className="is-num">{renderRowCostCell(row)}</td>
                              <td className="is-num">
                                {isLoading || summary.invalidDateRange ? (
                                  <span className="usage-cell-muted">—</span>
                                ) : row.unmeteredRequestCount > 0 ? (
                                  <span className="usage-unmetered-val">
                                    {t("{0} 次", row.unmeteredRequestCount.toLocaleString())}
                                  </span>
                                ) : (
                                  <span className="usage-cell-muted">0</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                        {emptyOfflineHosts.map((host) => (
                          <tr key={`offline-host:${host.id}`} className="is-unavailable is-host-placeholder">
                            <td className="is-bot">
                              <div className="usage-bot-inline">
                                <span className="usage-row-dot is-offline" aria-hidden="true" />
                                <strong className="usage-bot-name">{host.name}</strong>
                              </div>
                            </td>
                            <td colSpan={6} className="usage-cell-unavailable-span">
                              <span className="usage-unavailable-chip">
                                {t("暂未获取（{0}，未计为 0）", host.online ? t("需要管理员权限") : t("主机离线"))}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr data-testid="usage-overview-total-row">
                          <td className="is-bot">
                            <strong className="usage-total-summary-label">{totalRowLabel}</strong>
                          </td>
                          <td className="is-num">{renderTotalTokenBreakdownCell(summary.inputTokens)}</td>
                          <td className="is-num">{renderTotalTokenBreakdownCell(summary.outputTokens)}</td>
                          <td className="is-num">{renderTotalTokenBreakdownCell(summary.cachedTokens)}</td>
                          <td className="is-num usage-cell-total">{renderTotalTokensCell()}</td>
                          <td className="is-num">{renderTotalCostCell()}</td>
                          <td className="is-num">{renderTotalUnmeteredCell()}</td>
                        </tr>
                      </tfoot>
                    </table>
                  )}
                </div>
              </section>
            </div>
          </div>

          <footer className="usage-overview-footer">
            <span>{t("实时读取各主机现有用量账本，不改动记账与预算机制")}</span>
            <span>{t("已选：{0}（{1} 个 Bot）", scopeTitle, summary.selectedCount)}</span>
          </footer>
        </main>
      </div>
    </div>
  );
}
