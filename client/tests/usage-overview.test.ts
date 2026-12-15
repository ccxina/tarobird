import { describe, expect, it } from "vitest";
import type { BotDashboard, DashboardUsageBucket } from "../../src/client-protocol/dashboard.js";
import {
  aggregateUsageOverview,
  computeBotUsageRow,
  createUsageProjectGroup,
  currentUtcMonthKey,
  defaultCustomDateRange,
  deleteUsageProjectGroup,
  extractUsageBucketForRange,
  findMatchingUsageProjectGroup,
  formatUsageUsd,
  hasUsageLedgerWarning,
  isDateRangeValid,
  loadUsageProjectGroups,
  parseUsageBotKey,
  previousUtcMonthKey,
  renameUsageProjectGroup,
  resolveUsageTotalDisplayState,
  saveUsageProjectGroups,
  USAGE_PROJECT_GROUPS_STORAGE_KEY,
  usageBotKey,
  type StorageLike,
  type UsageBotSnapshot,
  type UsageHostDescriptor,
} from "../src/usage-overview.js";

function bucket(overrides: Partial<DashboardUsageBucket> = {}): DashboardUsageBucket {
  return {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedTokens: 0,
    totalCostUsd: 0,
    requestCount: 0,
    unmeteredRequestCount: 0,
    lastUpdatedAt: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

function ledger(
  total: DashboardUsageBucket,
  daily: Record<string, DashboardUsageBucket> = {},
  monthly: Record<string, DashboardUsageBucket> = {},
  source: "current" | "last-good" = "current",
): NonNullable<BotDashboard["usage"]> {
  return { source, total, daily, monthly };
}

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("usage-overview pure aggregation", () => {
  const now = new Date("2026-12-10T12:00:00.000Z");

  it("handles UTC month keys including January rollover to previous year December", () => {
    expect(currentUtcMonthKey(now)).toBe("2026-12");
    expect(previousUtcMonthKey(now)).toBe("2026-11");
    expect(previousUtcMonthKey(new Date("2026-01-05T00:00:00.000Z"))).toBe("2025-12");
    expect(defaultCustomDateRange(now)).toEqual({ startDate: "2026-12-01", endDate: "2026-12-10" });
    expect(isDateRangeValid("2026-12-01", "2026-12-10")).toBe(true);
    expect(isDateRangeValid("2026-12-11", "2026-12-10")).toBe(false);
    expect(isDateRangeValid("2026-02-30", "2026-03-01")).toBe(false);
  });

  it("sums Bots across two Hosts to match each Bot's exact BotDashboard figures for all four time ranges", () => {
    const alphaDec = bucket({
      totalInputTokens: 12000,
      totalOutputTokens: 3000,
      totalCachedTokens: 4000,
      totalCostUsd: 0.25,
      requestCount: 6,
      unmeteredRequestCount: 0,
    });
    const alphaNov = bucket({
      totalInputTokens: 5000,
      totalOutputTokens: 1000,
      totalCachedTokens: 500,
      totalCostUsd: 0.1,
      requestCount: 2,
      unmeteredRequestCount: 0,
    });
    const alphaDay1 = bucket({
      totalInputTokens: 4000,
      totalOutputTokens: 1000,
      totalCachedTokens: 1500,
      totalCostUsd: 0.08,
      requestCount: 2,
      lastUpdatedAt: "2026-12-02T09:00:00.000Z",
    });
    const alphaDay2 = bucket({
      totalInputTokens: 8000,
      totalOutputTokens: 2000,
      totalCachedTokens: 2500,
      totalCostUsd: 0.17,
      requestCount: 4,
      lastUpdatedAt: "2026-12-08T11:00:00.000Z",
    });
    const alphaTotal = bucket({
      totalInputTokens: 17000,
      totalOutputTokens: 4000,
      totalCachedTokens: 4500,
      totalCostUsd: 0.35,
      requestCount: 8,
    });

    const betaDec = bucket({
      totalInputTokens: 9000,
      totalOutputTokens: 2500,
      totalCachedTokens: 1000,
      totalCostUsd: 0.15,
      requestCount: 3,
      unmeteredRequestCount: 0,
    });
    const betaNov = bucket({
      totalInputTokens: 2000,
      totalOutputTokens: 800,
      totalCachedTokens: 200,
      totalCostUsd: 0.05,
      requestCount: 1,
    });
    const betaDay2 = bucket({
      totalInputTokens: 9000,
      totalOutputTokens: 2500,
      totalCachedTokens: 1000,
      totalCostUsd: 0.15,
      requestCount: 3,
      lastUpdatedAt: "2026-12-08T15:00:00.000Z",
    });
    const betaTotal = bucket({
      totalInputTokens: 11000,
      totalOutputTokens: 3300,
      totalCachedTokens: 1200,
      totalCostUsd: 0.2,
      requestCount: 4,
    });

    // Deliberately reuse the same botId ("alpha") on a second Host to verify host-scoped keys.
    const hosts: UsageHostDescriptor[] = [
      { id: "host-a", name: "macmini", online: true },
      { id: "host-b", name: "workstation", online: true },
    ];
    const snapshots: UsageBotSnapshot[] = [
      {
        hostId: "host-a",
        hostName: "macmini",
        hostOnline: true,
        botId: "alpha",
        botName: "Frontend Bot",
        engine: "claude",
        model: "sonnet",
        status: "ready",
        usage: ledger(
          alphaTotal,
          { "2026-12-02": alphaDay1, "2026-12-08": alphaDay2 },
          { "2026-12": alphaDec, "2026-11": alphaNov },
        ),
        warnings: [],
      },
      {
        hostId: "host-b",
        hostName: "workstation",
        hostOnline: true,
        botId: "alpha",
        botName: "Backend Bot",
        engine: "claude",
        model: "opus",
        status: "ready",
        usage: ledger(
          betaTotal,
          { "2026-12-08": betaDay2 },
          { "2026-12": betaDec, "2026-11": betaNov },
        ),
        warnings: [],
      },
    ];

    const thisMonth = aggregateUsageOverview(snapshots, hosts, new Set(), "all", { kind: "this_month" }, now);
    expect(thisMonth.rangeLabel).toBe("2026-12");
    expect(thisMonth.inputTokens).toBe(21000);
    expect(thisMonth.outputTokens).toBe(5500);
    expect(thisMonth.cachedTokens).toBe(5000);
    expect(thisMonth.totalTokens).toBe(31500);
    expect(thisMonth.requestCount).toBe(9);
    expect(thisMonth.totalCostUsd).toBe(0.4);
    expect(thisMonth.recordedCostBotCount).toBe(2);
    expect(formatUsageUsd(thisMonth.totalCostUsd)).toBe("$0.4000");
    expect(thisMonth.isPartialCost).toBe(false);

    const lastMonth = aggregateUsageOverview(snapshots, hosts, new Set(), "all", { kind: "last_month" }, now);
    expect(lastMonth.rangeLabel).toBe("2026-11");
    expect(lastMonth.inputTokens).toBe(7000);
    expect(lastMonth.outputTokens).toBe(1800);
    expect(lastMonth.cachedTokens).toBe(700);
    expect(lastMonth.totalTokens).toBe(9500);
    expect(lastMonth.requestCount).toBe(3);
    expect(lastMonth.totalCostUsd).toBe(0.15);

    const singleDay = aggregateUsageOverview(
      snapshots,
      hosts,
      new Set(),
      "all",
      { kind: "date_range", startDate: "2026-12-08", endDate: "2026-12-08" },
      now,
    );
    expect(singleDay.inputTokens).toBe(17000);
    expect(singleDay.outputTokens).toBe(4500);
    expect(singleDay.cachedTokens).toBe(3500);
    expect(singleDay.totalTokens).toBe(25000);
    expect(singleDay.totalCostUsd).toBe(0.32);

    const span = aggregateUsageOverview(
      snapshots,
      hosts,
      new Set(),
      "all",
      { kind: "date_range", startDate: "2026-12-01", endDate: "2026-12-05" },
      now,
    );
    expect(span.inputTokens).toBe(4000);
    expect(span.outputTokens).toBe(1000);
    expect(span.cachedTokens).toBe(1500);
    expect(span.totalTokens).toBe(6500);
    expect(span.totalCostUsd).toBe(0.08);

    const allTime = aggregateUsageOverview(snapshots, hosts, new Set(), "all", { kind: "all_time" }, now);
    expect(allTime.inputTokens).toBe(28000);
    expect(allTime.outputTokens).toBe(7300);
    expect(allTime.cachedTokens).toBe(5700);
    expect(allTime.totalTokens).toBe(41000);
    expect(allTime.requestCount).toBe(12);
    expect(allTime.totalCostUsd).toBe(0.55);

    // Selecting only host-b's "alpha" Bot sums exclusively that Bot despite matching botId.
    const subset = aggregateUsageOverview(
      snapshots,
      hosts,
      new Set([usageBotKey("host-b", "alpha")]),
      "custom",
      { kind: "this_month" },
      now,
    );
    expect(subset.selectedCount).toBe(1);
    expect(subset.inputTokens).toBe(9000);
    expect(subset.outputTokens).toBe(2500);
    expect(subset.cachedTokens).toBe(1000);
    expect(subset.totalTokens).toBe(12500);
    expect(subset.totalCostUsd).toBe(0.15);
    expect(subset.recordedCostBotCount).toBe(1);
  });

  it("flags token-only engines and unmetered turns as partial cost without ever estimating prices", () => {
    const claudeBucket = bucket({
      totalInputTokens: 3000,
      totalOutputTokens: 1000,
      totalCachedTokens: 500,
      totalCostUsd: 0.125,
      requestCount: 2,
      unmeteredRequestCount: 0,
    });
    const codexTokenOnly = bucket({
      totalInputTokens: 6000,
      totalOutputTokens: 2000,
      totalCachedTokens: 1000,
      totalCostUsd: 0,
      requestCount: 4,
      unmeteredRequestCount: 0,
    });
    const kimiUnmetered = bucket({
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCachedTokens: 0,
      totalCostUsd: 0,
      requestCount: 0,
      unmeteredRequestCount: 3,
    });

    const hosts: UsageHostDescriptor[] = [{ id: "host-a", name: "macmini", online: true }];
    const snapshots: UsageBotSnapshot[] = [
      {
        hostId: "host-a",
        hostName: "macmini",
        hostOnline: true,
        botId: "claude-bot",
        botName: "Claude Bot",
        engine: "claude",
        model: "sonnet",
        status: "ready",
        usage: ledger(claudeBucket, {}, { "2026-12": claudeBucket }),
        warnings: [],
      },
      {
        hostId: "host-a",
        hostName: "macmini",
        hostOnline: true,
        botId: "codex-bot",
        botName: "Codex Bot",
        engine: "codex",
        model: "gpt-5",
        status: "ready",
        usage: ledger(codexTokenOnly, {}, { "2026-12": codexTokenOnly }),
        warnings: [],
      },
      {
        hostId: "host-a",
        hostName: "macmini",
        hostOnline: true,
        botId: "kimi-bot",
        botName: "Kimi Bot",
        engine: "kimi",
        model: "k2",
        status: "ready",
        usage: ledger(kimiUnmetered, {}, { "2026-12": kimiUnmetered }),
        warnings: [],
      },
    ];

    const summary = aggregateUsageOverview(snapshots, hosts, new Set(), "all", { kind: "this_month" }, now);
    expect(summary.totalTokens).toBe(13500);
    expect(summary.requestCount).toBe(6);
    expect(summary.unmeteredRequestCount).toBe(3);
    // Recorded cost is ONLY Claude's reported $0.125 — Codex and Kimi are NEVER estimated!
    expect(summary.totalCostUsd).toBe(0.125);
    expect(summary.hasRecordedCost).toBe(true);
    expect(summary.hasTokenOnlyBots).toBe(true);
    expect(summary.hasUnmeteredTurns).toBe(true);
    expect(summary.isPartialCost).toBe(true);
    expect(summary.rows.find((row) => row.botId === "codex-bot")?.costStatus).toBe("token_only");
    expect(summary.rows.find((row) => row.botId === "kimi-bot")?.costStatus).toBe("unmetered_only");

    // When only Claude is checked, the cost is complete (not partial).
    const claudeOnly = aggregateUsageOverview(
      snapshots,
      hosts,
      new Set([usageBotKey("host-a", "claude-bot")]),
      "custom",
      { kind: "this_month" },
      now,
    );
    expect(claudeOnly.totalCostUsd).toBe(0.125);
    expect(claudeOnly.isPartialCost).toBe(false);
    expect(claudeOnly.hasTokenOnlyBots).toBe(false);
    expect(claudeOnly.hasUnmeteredTurns).toBe(false);
  });

  it("tracks offline Hosts and unreadable ledgers as unavailable and never counts them as zero", () => {
    const activeBucket = bucket({
      totalInputTokens: 1000,
      totalOutputTokens: 500,
      totalCachedTokens: 0,
      totalCostUsd: 0.05,
      requestCount: 1,
    });
    const hosts: UsageHostDescriptor[] = [
      { id: "host-a", name: "macmini", online: true },
      { id: "host-b", name: "workstation", online: false, unavailableReason: "host_offline" },
    ];
    const snapshots: UsageBotSnapshot[] = [
      {
        hostId: "host-a",
        hostName: "macmini",
        hostOnline: true,
        botId: "ok-bot",
        botName: "OK Bot",
        engine: "claude",
        model: "sonnet",
        status: "ready",
        usage: ledger(activeBucket, {}, { "2026-12": activeBucket }, "last-good"),
        warnings: ["usage.last-good.json: fallback"],
      },
      {
        hostId: "host-a",
        hostName: "macmini",
        hostOnline: true,
        botId: "broken-bot",
        botName: "Broken Ledger Bot",
        engine: "claude",
        model: "sonnet",
        status: "unavailable",
        unavailableReason: "ledger_unreadable",
        usage: null,
        warnings: ["usage.json: unreadable"],
      },
      {
        hostId: "host-b",
        hostName: "workstation",
        hostOnline: false,
        botId: "offline-bot",
        botName: "Offline Host Bot",
        engine: "codex",
        model: "",
        status: "unavailable",
        unavailableReason: "host_offline",
        usage: null,
        warnings: [],
      },
    ];

    expect(hasUsageLedgerWarning(["usage.json: unreadable"])).toBe(true);
    expect(hasUsageLedgerWarning(["usage.last-good.json: invalid"])).toBe(true);
    expect(hasUsageLedgerWarning(["cron-jobs.json: invalid"])).toBe(false);

    const summary = aggregateUsageOverview(snapshots, hosts, new Set(), "all", { kind: "this_month" }, now);
    expect(summary.selectedCount).toBe(3);
    expect(summary.availableSelectedCount).toBe(1);
    expect(summary.unavailableSelectedCount).toBe(2);
    expect(summary.hasUnavailableSelectedBots).toBe(true);
    expect(summary.hasFallbackBackup).toBe(true);
    expect(summary.isPartialCost).toBe(true);
    expect(summary.unavailableHosts).toEqual([
      { hostId: "host-b", hostName: "workstation", reason: "host_offline", botCount: 1 },
    ]);
    expect(summary.unavailableSelectedBots.map((row) => row.botId)).toEqual(["broken-bot", "offline-bot"]);
    expect(summary.rows.find((row) => row.botId === "offline-bot")?.costStatus).toBe("unavailable");
    expect(summary.rows.find((row) => row.botId === "broken-bot")?.costStatus).toBe("unavailable");
    expect(summary.totalTokens).toBe(1500);
    expect(summary.totalCostUsd).toBe(0.05);
  });

  it("handles invalid date ranges and empty buckets cleanly", () => {
    const usage = ledger(bucket({ totalInputTokens: 100 }), { "2026-12-05": bucket({ totalInputTokens: 100, requestCount: 1 }) });
    expect(
      extractUsageBucketForRange(usage, { kind: "date_range", startDate: "2026-12-10", endDate: "2026-12-01" }, now),
    ).toBeUndefined();
    const row = computeBotUsageRow(
      {
        hostId: "host-a",
        hostName: "macmini",
        hostOnline: true,
        botId: "a",
        botName: "A",
        engine: "claude",
        model: "sonnet",
        status: "ready",
        usage,
        warnings: [],
      },
      true,
      { kind: "last_month" },
      now,
    );
    expect(row.costStatus).toBe("no_usage");
    expect(row.hasActivity).toBe(false);
    expect(row.hasPartialCost).toBe(false);
  });

  it("persists, renames, deletes, and matches named project groups in storage", () => {
    const storage = makeMemoryStorage();
    const k1 = usageBotKey("host-a", "alpha");
    const k2 = usageBotKey("host-b", "gamma");

    const { groups: afterCreate, created } = createUsageProjectGroup([], "  Launch Team  ", [k1, k2, k1], 1000, "g1");
    expect(created).toEqual({ id: "g1", name: "Launch Team", botKeys: [k1, k2], updatedAt: 1000 });
    saveUsageProjectGroups(afterCreate, storage);

    const loaded = loadUsageProjectGroups(storage);
    expect(loaded).toEqual([{ id: "g1", name: "Launch Team", botKeys: [k1, k2], updatedAt: 1000 }]);
    expect(findMatchingUsageProjectGroup(loaded, new Set([k2, k1]), "custom", [k1, k2])?.id).toBe("g1");
    expect(findMatchingUsageProjectGroup(loaded, new Set([k1]), "custom", [k1, k2])).toBeUndefined();

    const renamed = renameUsageProjectGroup(loaded, "g1", "Core Project", 2000);
    expect(renamed[0]).toMatchObject({ id: "g1", name: "Core Project", updatedAt: 2000 });

    const deleted = deleteUsageProjectGroup(renamed, "g1");
    expect(deleted).toEqual([]);

    // Corrupt localStorage fails softly to an empty list.
    storage.setItem(USAGE_PROJECT_GROUPS_STORAGE_KEY, "{not-valid-json");
    expect(loadUsageProjectGroups(storage)).toEqual([]);
  });

  it("parses composite host/bot keys safely and flags empty offline Hosts in all and custom modes", () => {
    expect(parseUsageBotKey(usageBotKey("host-a", "alpha"))).toEqual(["host-a", "alpha"]);
    expect(parseUsageBotKey("not-json")).toBeUndefined();
    expect(parseUsageBotKey(JSON.stringify(["host-a"]))).toBeUndefined();
    expect(parseUsageBotKey(JSON.stringify(["", "alpha"]))).toBeUndefined();
    expect(parseUsageBotKey(JSON.stringify(["host-a", 123]))).toBeUndefined();

    const onlineBucket = bucket({
      totalInputTokens: 4000,
      totalOutputTokens: 1000,
      totalCachedTokens: 0,
      totalCostUsd: 0.25,
      requestCount: 2,
    });
    const hosts: UsageHostDescriptor[] = [
      { id: "host-a", name: "macmini", online: true },
      { id: "host-b", name: "workstation", online: false, unavailableReason: "host_offline" },
    ];
    const snapshots: UsageBotSnapshot[] = [
      {
        hostId: "host-a",
        hostName: "macmini",
        hostOnline: true,
        botId: "alpha",
        botName: "Alpha",
        engine: "claude",
        model: "sonnet",
        status: "ready",
        usage: ledger(onlineBucket, {}, { "2026-12": onlineBucket }),
        warnings: [],
      },
    ];

    // (a) Online Host + offline Host with bots: [] in "all" mode -> partial cost + selectedUnavailableHosts.
    const allMode = aggregateUsageOverview(snapshots, hosts, new Set(), "all", { kind: "this_month" }, now);
    expect(allMode.totalCostUsd).toBe(0.25);
    expect(allMode.hasUnavailableSelectedBots).toBe(false);
    expect(allMode.hasUnavailableEmptyHost).toBe(true);
    expect(allMode.unavailableEmptyHostCount).toBe(1);
    expect(allMode.selectedUnavailableHosts).toEqual([
      { hostId: "host-b", hostName: "workstation", reason: "host_offline", botCount: 0 },
    ]);
    expect(allMode.isPartialCost).toBe(true);
    expect(resolveUsageTotalDisplayState(allMode)).toBe("normal");

    // Custom saved group referencing a Bot on the offline empty Host -> still flagged partial & selected.
    const groupWithOfflineHost = aggregateUsageOverview(
      snapshots,
      hosts,
      new Set([usageBotKey("host-a", "alpha"), usageBotKey("host-b", "gamma")]),
      "custom",
      { kind: "this_month" },
      now,
    );
    expect(groupWithOfflineHost.hasUnavailableEmptyHost).toBe(true);
    expect(groupWithOfflineHost.unavailableEmptyHostCount).toBe(1);
    expect(groupWithOfflineHost.selectedUnavailableHosts.map((h) => h.hostId)).toEqual(["host-b"]);
    expect(groupWithOfflineHost.isPartialCost).toBe(true);

    // Custom selection referencing only Host A -> Host B is NOT selected and cost is NOT partial.
    const hostAOnly = aggregateUsageOverview(
      snapshots,
      hosts,
      new Set([usageBotKey("host-a", "alpha")]),
      "custom",
      { kind: "this_month" },
      now,
    );
    expect(hostAOnly.hasUnavailableEmptyHost).toBe(false);
    expect(hostAOnly.unavailableEmptyHostCount).toBe(0);
    expect(hostAOnly.selectedUnavailableHosts).toEqual([]);
    expect(hostAOnly.isPartialCost).toBe(false);

    // (b) Only an offline Host with bots: [] -> unavailable display state (not empty_selection).
    const onlyOfflineEmpty = aggregateUsageOverview(
      [],
      [{ id: "host-b", name: "workstation", online: false, unavailableReason: "host_offline" }],
      new Set(),
      "all",
      { kind: "this_month" },
      now,
    );
    expect(onlyOfflineEmpty.selectedCount).toBe(0);
    expect(onlyOfflineEmpty.hasUnavailableEmptyHost).toBe(true);
    expect(onlyOfflineEmpty.isPartialCost).toBe(true);
    expect(resolveUsageTotalDisplayState(onlyOfflineEmpty)).toBe("unavailable");

    // (c) One offline Bot + one loading Bot -> loading takes precedence over unavailable.
    const loadingAndOffline = aggregateUsageOverview(
      [
        {
          hostId: "host-a",
          hostName: "macmini",
          hostOnline: true,
          botId: "alpha",
          botName: "Alpha",
          engine: "claude",
          model: "sonnet",
          status: "loading",
          usage: null,
          warnings: [],
        },
        {
          hostId: "host-b",
          hostName: "workstation",
          hostOnline: false,
          botId: "gamma",
          botName: "Gamma",
          engine: "claude",
          model: "opus",
          status: "unavailable",
          unavailableReason: "host_offline",
          usage: null,
          warnings: [],
        },
      ],
      hosts,
      new Set(),
      "all",
      { kind: "this_month" },
      now,
    );
    expect(resolveUsageTotalDisplayState(loadingAndOffline)).toBe("loading");

    // (d) Invalid date range + offline Bot -> invalid_date_range takes precedence over unavailable.
    const invalidRangeOffline = aggregateUsageOverview(
      [
        {
          hostId: "host-b",
          hostName: "workstation",
          hostOnline: false,
          botId: "gamma",
          botName: "Gamma",
          engine: "claude",
          model: "opus",
          status: "unavailable",
          unavailableReason: "host_offline",
          usage: null,
          warnings: [],
        },
      ],
      [{ id: "host-b", name: "workstation", online: false, unavailableReason: "host_offline" }],
      new Set(),
      "all",
      { kind: "date_range", startDate: "2026-12-15", endDate: "2026-12-01" },
      now,
    );
    expect(resolveUsageTotalDisplayState(invalidRangeOffline)).toBe("invalid_date_range");
  });
});
