import type { BotDashboard, DashboardUsageBucket } from "../../src/client-protocol/dashboard.js";

export type UsageOverviewRangeKind = "this_month" | "last_month" | "date_range" | "all_time";

export type UsageOverviewRange =
  | { kind: "this_month" }
  | { kind: "last_month" }
  | { kind: "date_range"; startDate: string; endDate: string }
  | { kind: "all_time" };

export type UsageBotStatus = "loading" | "ready" | "no_records" | "unavailable";

export type UsageUnavailableReason =
  | "host_offline"
  | "bot_offline"
  | "ledger_unreadable"
  | "forbidden"
  | "request_failed";

export type UsageBotCostStatus =
  | "recorded"
  | "token_only"
  | "unmetered_only"
  | "no_usage"
  | "unavailable"
  | "loading";

export type UsageHostDescriptor = {
  id: string;
  name: string;
  online: boolean;
  /** Non-owner or failed host connection reason when the whole host cannot be read. */
  unavailableReason?: UsageUnavailableReason;
};

export type UsageBotSnapshot = {
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  botId: string;
  botName: string;
  engine: string;
  model: string;
  status: UsageBotStatus;
  unavailableReason?: UsageUnavailableReason;
  usage: BotDashboard["usage"];
  warnings: readonly string[];
};

export type UsageBotRowMetrics = {
  key: string;
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  botId: string;
  botName: string;
  engine: string;
  model: string;
  selected: boolean;
  status: UsageBotStatus;
  unavailableReason?: UsageUnavailableReason;
  usageSource?: "current" | "last-good";
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  requestCount: number;
  unmeteredRequestCount: number;
  costUsd: number;
  costStatus: UsageBotCostStatus;
  hasActivity: boolean;
  hasPartialCost: boolean;
  lastUpdatedAt: string;
};

export type UsageUnavailableHostNotice = {
  hostId: string;
  hostName: string;
  reason: UsageUnavailableReason;
  botCount: number;
};

export type UsageOverviewSummary = {
  rangeLabel: string;
  invalidDateRange: boolean;
  totalBotCount: number;
  selectedCount: number;
  availableSelectedCount: number;
  unavailableSelectedCount: number;
  loadingSelectedCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  requestCount: number;
  unmeteredRequestCount: number;
  totalCostUsd: number;
  recordedCostBotCount: number;
  hasRecordedCost: boolean;
  hasTokenOnlyBots: boolean;
  hasUnmeteredTurns: boolean;
  hasUnavailableSelectedBots: boolean;
  hasUnavailableEmptyHost: boolean;
  unavailableEmptyHostCount: number;
  hasFallbackBackup: boolean;
  isPartialCost: boolean;
  rows: UsageBotRowMetrics[];
  unavailableSelectedBots: UsageBotRowMetrics[];
  unavailableHosts: UsageUnavailableHostNotice[];
  selectedUnavailableHosts: UsageUnavailableHostNotice[];
};

export type UsageTotalDisplayState =
  | "invalid_date_range"
  | "loading"
  | "unavailable"
  | "empty_selection"
  | "unmetered_only"
  | "normal";

export type UsageProjectGroup = {
  id: string;
  name: string;
  botKeys: string[];
  updatedAt: number;
};

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export const USAGE_PROJECT_GROUPS_STORAGE_KEY = "tarobird:usage-overview-groups:v1";

/** Stable composite identifier; distinct Hosts may share identical Bot IDs. */
export function usageBotKey(hostId: string, botId: string): string {
  return JSON.stringify([hostId, botId]);
}

/** Parse a composite `[hostId, botId]` key created by `usageBotKey`. */
export function parseUsageBotKey(key: string): [hostId: string, botId: string] | undefined {
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      parsed[0].length > 0 &&
      parsed[1].length > 0
    ) {
      return [parsed[0], parsed[1]];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function addCostUsd(a: number, b: number): number {
  return Number((a + b).toFixed(12));
}

export function formatUsageUsd(amount: number): string {
  return `$${amount.toFixed(4)}`;
}

export function currentUtcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function currentUtcMonthKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function previousUtcMonthKey(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth(); // 0-based
  const prevYear = month === 0 ? year - 1 : year;
  const prevMonth = month === 0 ? 12 : month;
  return `${String(prevYear).padStart(4, "0")}-${String(prevMonth).padStart(2, "0")}`;
}

export function defaultCustomDateRange(now: Date = new Date()): { startDate: string; endDate: string } {
  const today = currentUtcDateKey(now);
  return {
    startDate: `${today.slice(0, 7)}-01`,
    endDate: today,
  };
}

export function isValidUtcDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isDateRangeValid(startDate: string, endDate: string): boolean {
  return isValidUtcDateKey(startDate) && isValidUtcDateKey(endDate) && startDate <= endDate;
}

export function hasUsageLedgerWarning(warnings: readonly string[]): boolean {
  return warnings.some(
    (warning) => warning.startsWith("usage.json:") || warning.startsWith("usage.last-good.json:"),
  );
}

export function formatRangePeriodLabel(range: UsageOverviewRange, now: Date = new Date()): string {
  switch (range.kind) {
    case "this_month":
      return currentUtcMonthKey(now);
    case "last_month":
      return previousUtcMonthKey(now);
    case "date_range":
      return range.startDate && range.endDate ? `${range.startDate} ~ ${range.endDate}` : "";
    case "all_time":
      return "";
  }
}

/**
 * Extract the bucket matching `BotDashboard` UTC bucket rules for a given range:
 * - `this_month` / `last_month`: exact lookup in `usage.monthly[YYYY-MM]`
 * - `date_range`: sum of all `usage.daily[YYYY-MM-DD]` within `[startDate, endDate]`
 * - `all_time`: exact `usage.total`
 */
export function extractUsageBucketForRange(
  usage: BotDashboard["usage"],
  range: UsageOverviewRange,
  now: Date = new Date(),
): DashboardUsageBucket | undefined {
  if (!usage) return undefined;
  switch (range.kind) {
    case "all_time":
      return usage.total;
    case "this_month":
      return usage.monthly[currentUtcMonthKey(now)];
    case "last_month":
      return usage.monthly[previousUtcMonthKey(now)];
    case "date_range": {
      if (!isDateRangeValid(range.startDate, range.endDate)) return undefined;
      let matched = false;
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalCachedTokens = 0;
      let totalCostUsd = 0;
      let requestCount = 0;
      let unmeteredRequestCount = 0;
      let lastUpdatedAt = "";
      for (const [dayKey, bucket] of Object.entries(usage.daily)) {
        if (!isValidUtcDateKey(dayKey)) continue;
        if (dayKey < range.startDate || dayKey > range.endDate) continue;
        matched = true;
        totalInputTokens += bucket.totalInputTokens;
        totalOutputTokens += bucket.totalOutputTokens;
        totalCachedTokens += bucket.totalCachedTokens;
        totalCostUsd = addCostUsd(totalCostUsd, bucket.totalCostUsd);
        requestCount += bucket.requestCount;
        unmeteredRequestCount += bucket.unmeteredRequestCount;
        if (bucket.lastUpdatedAt && bucket.lastUpdatedAt > lastUpdatedAt) {
          lastUpdatedAt = bucket.lastUpdatedAt;
        }
      }
      if (!matched) return undefined;
      return {
        totalInputTokens,
        totalOutputTokens,
        totalCachedTokens,
        totalCostUsd,
        requestCount,
        unmeteredRequestCount,
        lastUpdatedAt,
      };
    }
  }
}

export function computeBotUsageRow(
  snapshot: UsageBotSnapshot,
  selected: boolean,
  range: UsageOverviewRange,
  now: Date = new Date(),
): UsageBotRowMetrics {
  const key = usageBotKey(snapshot.hostId, snapshot.botId);
  const base = {
    key,
    hostId: snapshot.hostId,
    hostName: snapshot.hostName,
    hostOnline: snapshot.hostOnline,
    botId: snapshot.botId,
    botName: snapshot.botName,
    engine: snapshot.engine,
    model: snapshot.model,
    selected,
    status: snapshot.status,
    unavailableReason: snapshot.unavailableReason,
    usageSource: snapshot.usage?.source,
  };

  if (snapshot.status === "loading") {
    return {
      ...base,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      requestCount: 0,
      unmeteredRequestCount: 0,
      costUsd: 0,
      costStatus: "loading",
      hasActivity: false,
      hasPartialCost: false,
      lastUpdatedAt: "",
    };
  }

  if (snapshot.status === "unavailable") {
    return {
      ...base,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      requestCount: 0,
      unmeteredRequestCount: 0,
      costUsd: 0,
      costStatus: "unavailable",
      hasActivity: false,
      hasPartialCost: false,
      lastUpdatedAt: "",
    };
  }

  const bucket = snapshot.status === "ready" ? extractUsageBucketForRange(snapshot.usage, range, now) : undefined;
  if (!bucket) {
    return {
      ...base,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      requestCount: 0,
      unmeteredRequestCount: 0,
      costUsd: 0,
      costStatus: "no_usage",
      hasActivity: false,
      hasPartialCost: false,
      lastUpdatedAt: snapshot.usage?.total.lastUpdatedAt ?? "",
    };
  }

  const totalTokens = bucket.totalInputTokens + bucket.totalOutputTokens + bucket.totalCachedTokens;
  const hasMeteredActivity = bucket.requestCount > 0 || totalTokens > 0;
  const hasActivity = hasMeteredActivity || bucket.unmeteredRequestCount > 0 || bucket.totalCostUsd > 0;

  let costStatus: UsageBotCostStatus;
  if (bucket.totalCostUsd > 0) {
    costStatus = "recorded";
  } else if (hasMeteredActivity) {
    costStatus = "token_only";
  } else if (bucket.unmeteredRequestCount > 0) {
    costStatus = "unmetered_only";
  } else {
    costStatus = "no_usage";
  }

  const hasPartialCost =
    costStatus === "token_only" ||
    costStatus === "unmetered_only" ||
    (costStatus === "recorded" && bucket.unmeteredRequestCount > 0);

  return {
    ...base,
    inputTokens: bucket.totalInputTokens,
    outputTokens: bucket.totalOutputTokens,
    cachedTokens: bucket.totalCachedTokens,
    totalTokens,
    requestCount: bucket.requestCount,
    unmeteredRequestCount: bucket.unmeteredRequestCount,
    costUsd: bucket.totalCostUsd,
    costStatus,
    hasActivity,
    hasPartialCost,
    lastUpdatedAt: bucket.lastUpdatedAt || snapshot.usage?.total.lastUpdatedAt || "",
  };
}

export function aggregateUsageOverview(
  snapshots: readonly UsageBotSnapshot[],
  hosts: readonly UsageHostDescriptor[],
  selectedBotKeys: ReadonlySet<string>,
  selectionMode: "all" | "custom",
  range: UsageOverviewRange,
  now: Date = new Date(),
): UsageOverviewSummary {
  const invalidDateRange = range.kind === "date_range" && !isDateRangeValid(range.startDate, range.endDate);
  const rows = snapshots.map((snapshot) => {
    const key = usageBotKey(snapshot.hostId, snapshot.botId);
    const selected = selectionMode === "all" ? true : selectedBotKeys.has(key);
    return computeBotUsageRow(snapshot, selected, range, now);
  });

  let selectedCount = 0;
  let availableSelectedCount = 0;
  let unavailableSelectedCount = 0;
  let loadingSelectedCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let totalTokens = 0;
  let requestCount = 0;
  let unmeteredRequestCount = 0;
  let totalCostUsd = 0;
  let recordedCostBotCount = 0;
  let hasTokenOnlyBots = false;
  let hasFallbackBackup = false;
  const unavailableSelectedBots: UsageBotRowMetrics[] = [];

  for (const row of rows) {
    if (!row.selected) continue;
    selectedCount += 1;
    if (row.status === "loading") {
      loadingSelectedCount += 1;
      continue;
    }
    if (row.status === "unavailable") {
      unavailableSelectedCount += 1;
      unavailableSelectedBots.push(row);
      continue;
    }
    availableSelectedCount += 1;
    if (row.usageSource === "last-good") hasFallbackBackup = true;
    if (invalidDateRange) continue;
    inputTokens += row.inputTokens;
    outputTokens += row.outputTokens;
    cachedTokens += row.cachedTokens;
    totalTokens += row.totalTokens;
    requestCount += row.requestCount;
    unmeteredRequestCount += row.unmeteredRequestCount;
    totalCostUsd = addCostUsd(totalCostUsd, row.costUsd);
    if (row.costStatus === "recorded") recordedCostBotCount += 1;
    if (row.costStatus === "token_only") hasTokenOnlyBots = true;
  }

  const unavailableHosts: UsageUnavailableHostNotice[] = [];
  for (const host of hosts) {
    const hostRows = rows.filter((row) => row.hostId === host.id);
    if (!host.online || host.unavailableReason) {
      unavailableHosts.push({
        hostId: host.id,
        hostName: host.name,
        reason: host.unavailableReason ?? "host_offline",
        botCount: hostRows.length,
      });
    }
  }

  const unavailableSelectedHostIds = new Set(unavailableSelectedBots.map((row) => row.hostId));
  const referencedHostIds = new Set<string>();
  if (selectionMode === "custom") {
    for (const key of selectedBotKeys) {
      const parsed = parseUsageBotKey(key);
      if (parsed) referencedHostIds.add(parsed[0]);
    }
  }
  const selectedUnavailableHosts = unavailableHosts.filter(
    (host) =>
      selectionMode === "all" ||
      unavailableSelectedHostIds.has(host.hostId) ||
      (host.botCount === 0 && referencedHostIds.has(host.hostId)),
  );
  const unavailableEmptyHostCount = selectedUnavailableHosts.filter((host) => host.botCount === 0).length;
  const hasUnavailableEmptyHost = unavailableEmptyHostCount > 0;

  const hasRecordedCost = totalCostUsd > 0;
  const hasUnmeteredTurns = unmeteredRequestCount > 0;
  const hasUnavailableSelectedBots = unavailableSelectedCount > 0;
  const isPartialCost =
    hasTokenOnlyBots || hasUnmeteredTurns || hasUnavailableSelectedBots || hasUnavailableEmptyHost;

  return {
    rangeLabel: formatRangePeriodLabel(range, now),
    invalidDateRange,
    totalBotCount: rows.length,
    selectedCount,
    availableSelectedCount,
    unavailableSelectedCount,
    loadingSelectedCount,
    inputTokens,
    outputTokens,
    cachedTokens,
    totalTokens,
    requestCount,
    unmeteredRequestCount,
    totalCostUsd,
    recordedCostBotCount,
    hasRecordedCost,
    hasTokenOnlyBots,
    hasUnmeteredTurns,
    hasUnavailableSelectedBots,
    hasUnavailableEmptyHost,
    unavailableEmptyHostCount,
    hasFallbackBackup,
    isPartialCost,
    rows,
    unavailableSelectedBots,
    unavailableHosts,
    selectedUnavailableHosts,
  };
}

export function resolveUsageTotalDisplayState(summary: UsageOverviewSummary): UsageTotalDisplayState {
  if (summary.invalidDateRange) return "invalid_date_range";
  if (summary.availableSelectedCount === 0 && summary.loadingSelectedCount > 0) return "loading";
  if (
    summary.availableSelectedCount === 0 &&
    (summary.unavailableSelectedCount > 0 || summary.hasUnavailableEmptyHost)
  ) {
    return "unavailable";
  }
  if (summary.selectedCount === 0) return "empty_selection";
  if (
    summary.availableSelectedCount > 0 &&
    summary.requestCount === 0 &&
    summary.totalTokens === 0 &&
    summary.unmeteredRequestCount > 0
  ) {
    return "unmetered_only";
  }
  return "normal";
}

function defaultStorage(): StorageLike | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeProjectGroupName(name: string): string {
  return name.trim().slice(0, 60);
}

export function loadUsageProjectGroups(storage: StorageLike | undefined = defaultStorage()): UsageProjectGroup[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(USAGE_PROJECT_GROUPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const groups: UsageProjectGroup[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const id = typeof record.id === "string" ? record.id.trim() : "";
      const name = typeof record.name === "string" ? normalizeProjectGroupName(record.name) : "";
      const rawKeys = Array.isArray(record.botKeys) ? record.botKeys : [];
      const botKeys = [...new Set(rawKeys.filter((value): value is string => typeof value === "string" && value.length > 0))];
      const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
      if (!id || !name || !botKeys.length || seen.has(id)) continue;
      seen.add(id);
      groups.push({ id, name, botKeys, updatedAt });
    }
    return groups;
  } catch {
    return [];
  }
}

export function saveUsageProjectGroups(
  groups: readonly UsageProjectGroup[],
  storage: StorageLike | undefined = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(USAGE_PROJECT_GROUPS_STORAGE_KEY, JSON.stringify(groups));
  } catch {
    /* Private browsing or full quota: keep working in-memory. */
  }
}

export function createUsageProjectGroup(
  groups: readonly UsageProjectGroup[],
  name: string,
  botKeys: readonly string[],
  now = Date.now(),
  id = `upg_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
): { groups: UsageProjectGroup[]; created?: UsageProjectGroup } {
  const cleanName = normalizeProjectGroupName(name);
  const uniqueKeys = [...new Set(botKeys.filter((key) => key.length > 0))];
  if (!cleanName || !uniqueKeys.length) return { groups: [...groups] };
  const created: UsageProjectGroup = {
    id,
    name: cleanName,
    botKeys: uniqueKeys,
    updatedAt: now,
  };
  return { groups: [...groups, created], created };
}

export function renameUsageProjectGroup(
  groups: readonly UsageProjectGroup[],
  id: string,
  name: string,
  now = Date.now(),
): UsageProjectGroup[] {
  const cleanName = normalizeProjectGroupName(name);
  if (!cleanName) return [...groups];
  return groups.map((group) => (group.id === id ? { ...group, name: cleanName, updatedAt: now } : group));
}

export function deleteUsageProjectGroup(groups: readonly UsageProjectGroup[], id: string): UsageProjectGroup[] {
  return groups.filter((group) => group.id !== id);
}

export function findMatchingUsageProjectGroup(
  groups: readonly UsageProjectGroup[],
  selectedBotKeys: ReadonlySet<string>,
  selectionMode: "all" | "custom",
  allBotKeys: readonly string[],
): UsageProjectGroup | undefined {
  const effective = selectionMode === "all" ? new Set(allBotKeys) : selectedBotKeys;
  if (effective.size === 0) return undefined;
  return groups.find(
    (group) => group.botKeys.length === effective.size && group.botKeys.every((key) => effective.has(key)),
  );
}
