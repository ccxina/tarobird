import { act, createElement } from "react";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// React evaluates canUseDOM and isInputEventSupported once at module load time.
// Provide a minimal document with `oninput` before importing react-dom/client so
// controlled <input> onChange events fire under linkedom just as in real browsers.
vi.hoisted(() => {
  if (typeof globalThis.document === "undefined") {
    const doc = { createElement: () => ({ style: {} }), oninput: null };
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).window = { document: doc };
  }
});

import { createRoot, type Root } from "react-dom/client";
import type { BotDashboard, DashboardUsageBucket } from "../../src/client-protocol/dashboard.js";
import type { Bot, HubConnection } from "../src/connection.js";
import { setLocale } from "../src/i18n.js";
import { USAGE_PROJECT_GROUPS_STORAGE_KEY, usageBotKey } from "../src/usage-overview.js";
import { UsageOverviewWorkspace, type UsageOverviewHostSource } from "../src/UsageOverviewWorkspace.js";

let root: Root;
let container: HTMLElement;
let storageMap: Map<string, string>;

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

function makeDashboard(
  usage: BotDashboard["usage"],
  options: { engine?: string | null; model?: string | null; warnings?: string[] } = {},
): BotDashboard {
  return {
    generatedAt: "2026-12-10T12:00:00.000Z",
    live: null,
    config: {
      engine: options.engine ?? "claude",
      model: options.model ?? "sonnet",
      effort: "high",
      approvalMode: null,
      budgetUsd: null,
    },
    sessions: 1,
    usage,
    cron: [],
    crew: null,
    warnings: options.warnings ?? [],
  };
}

function makeBot(overrides: Partial<Bot> & { id: string; name: string }): Bot {
  return {
    engine: "claude",
    model: "sonnet",
    effort: "high",
    online: 1,
    ...overrides,
  };
}

function makeMockConnection(
  initial: {
    status: "online" | "offline" | "connecting";
    bots: Bot[];
    role?: "owner" | "member";
    dashboards: Record<string, BotDashboard | (() => Promise<BotDashboard>)>;
  },
) {
  const listeners = new Set<() => void>();
  const conn = {
    state: {
      status: initial.status,
      bots: initial.bots,
      user: { id: "owner", name: "Owner", role: initial.role ?? "owner" },
      cacheRevision: 0,
      outbox: 0,
      avatars: [],
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    http: vi.fn(async (url: string) => {
      const match = url.match(/^\/api\/bots\/([^/]+)\/dashboard$/);
      if (!match) throw new Error(`unexpected_url:${url}`);
      const botId = decodeURIComponent(match[1]!);
      const entry = initial.dashboards[botId];
      if (!entry) throw new Error(`missing_dashboard:${botId}`);
      return typeof entry === "function" ? await entry() : entry;
    }),
  };
  return {
    connection: conn as unknown as HubConnection,
    emit(next: Partial<{ status: "online" | "offline" | "connecting"; bots: Bot[] }>) {
      conn.state = { ...conn.state, ...next };
      for (const listener of listeners) listener();
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const proto = Object.getPrototypeOf(input) as object;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
}

function submitForm(form: HTMLFormElement) {
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  storageMap = new Map();
  const mockStorage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageMap.set(key, value);
    },
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    clear: () => {
      storageMap.clear();
    },
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("HTMLInputElement", dom.HTMLInputElement);
  vi.stubGlobal("Event", dom.Event);
  vi.stubGlobal("localStorage", mockStorage);
  setLocale("zh");
  container = document.getElementById("root")!;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("UsageOverviewWorkspace", () => {
  const fixedNow = new Date("2026-12-10T12:00:00.000Z");

  it.each([false, true])("distinguishes missing owner access from offline hosts (mobile %s)", async mobile => {
    vi.stubGlobal("matchMedia", () => ({ matches: mobile, addEventListener() {}, removeEventListener() {} }));
    const bot = makeBot({ id: "memberbot", name: "Test", engine: "claude", model: "sonnet" });
    const member = makeMockConnection({ status: "online", role: "member", bots: [bot], dashboards: {} });
    const hosts = [{ id: "member", name: "Member", connection: member.connection, bots: [bot] }];
    await act(async () => root.render(createElement(UsageOverviewWorkspace, { hosts, close: vi.fn(), now: fixedNow })));
    expect(member.connection.http).not.toHaveBeenCalled();
    expect(container.textContent).toContain("1 台主机需要管理员权限");
    expect(container.textContent).not.toMatch(/1 (个)?离线|1 台主机离线/);
    if (!mobile) expect(container.querySelector("tfoot")?.textContent).toContain("1 个暂未获取");
  });

  it("refreshes once at UTC month rollover, including after a long month", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
      const bot = makeBot({ id: "alpha", name: "Test", engine: "claude", model: "sonnet" });
      const dec = bucket({ totalInputTokens: 1200, totalOutputTokens: 1, totalCachedTokens: 0, totalCostUsd: 0.01, requestCount: 1 });
      const jan = { ...dec, totalInputTokens: 3500 };
      const host = makeMockConnection({ status: "online", bots: [bot], dashboards: {
        alpha: makeDashboard({ source: "current", total: dec, daily: {}, monthly: { "2026-12": dec, "2027-01": jan } }),
      } });
      const hosts = [{ id: "a", name: "A", connection: host.connection, bots: [bot] }];
      await act(async () => root.render(createElement(UsageOverviewWorkspace, { hosts, close: vi.fn() })));
      await act(async () => vi.advanceTimersByTimeAsync(31 * 86_400_000 - 1));
      expect(host.connection.http).toHaveBeenCalledTimes(1);
      expect(container.querySelector("tfoot")?.textContent).toContain("1,200");
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container.querySelector('[data-kpi="tokens"]')?.textContent).toContain("2027-01");
      expect(container.querySelector("tfoot")?.textContent).toContain("3,500");
      expect(host.connection.http).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("sums multi-host ledgers across ranges, updates on subset ticks, and supports saved project groups", async () => {
    const botA = makeBot({ id: "alpha", name: "前端助手", engine: "claude", model: "sonnet" });
    const botB = makeBot({ id: "beta", name: "代码助手", engine: "codex", model: "gpt-5" });
    const botC = makeBot({ id: "gamma", name: "后端助手", engine: "claude", model: "opus" });

    const aDec = bucket({ totalInputTokens: 10000, totalOutputTokens: 2000, totalCachedTokens: 3000, totalCostUsd: 0.25, requestCount: 4, unmeteredRequestCount: 1 });
    const aNov = bucket({ totalInputTokens: 4000, totalOutputTokens: 1000, totalCachedTokens: 500, totalCostUsd: 0.1, requestCount: 2 });
    const aDay5 = bucket({ totalInputTokens: 6000, totalOutputTokens: 1200, totalCachedTokens: 1800, totalCostUsd: 0.15, requestCount: 2 });
    const aAll = bucket({ totalInputTokens: 14000, totalOutputTokens: 3000, totalCachedTokens: 3500, totalCostUsd: 0.35, requestCount: 6, unmeteredRequestCount: 1 });

    // Codex token-only Bot: costUsd = 0, tokens > 0 -> must NEVER show $0 and must flag partial cost!
    const bDec = bucket({ totalInputTokens: 5000, totalOutputTokens: 1500, totalCachedTokens: 500, totalCostUsd: 0, requestCount: 3 });
    const bAll = bucket({ totalInputTokens: 5000, totalOutputTokens: 1500, totalCachedTokens: 500, totalCostUsd: 0, requestCount: 3 });

    const cDec = bucket({ totalInputTokens: 8000, totalOutputTokens: 2000, totalCachedTokens: 1000, totalCostUsd: 0.2, requestCount: 5 });
    const cNov = bucket({ totalInputTokens: 2000, totalOutputTokens: 500, totalCachedTokens: 0, totalCostUsd: 0.05, requestCount: 1 });
    const cDay5 = bucket({ totalInputTokens: 8000, totalOutputTokens: 2000, totalCachedTokens: 1000, totalCostUsd: 0.2, requestCount: 5 });
    const cAll = bucket({ totalInputTokens: 10000, totalOutputTokens: 2500, totalCachedTokens: 1000, totalCostUsd: 0.25, requestCount: 6 });

    const hostA = makeMockConnection({
      status: "online",
      bots: [botA, botB],
      dashboards: {
        alpha: makeDashboard({ source: "current", total: aAll, daily: { "2026-12-05": aDay5 }, monthly: { "2026-12": aDec, "2026-11": aNov } }, { engine: "claude", model: "sonnet" }),
        beta: makeDashboard({ source: "current", total: bAll, daily: { "2026-12-09": bDec }, monthly: { "2026-12": bDec } }, { engine: "codex", model: "gpt-5" }),
      },
    });
    const hostB = makeMockConnection({
      status: "online",
      bots: [botC],
      dashboards: {
        gamma: makeDashboard({ source: "current", total: cAll, daily: { "2026-12-05": cDay5 }, monthly: { "2026-12": cDec, "2026-11": cNov } }, { engine: "claude", model: "opus" }),
      },
    });

    const hosts: UsageOverviewHostSource[] = [
      { id: "host-a", name: "macmini", connection: hostA.connection, bots: [botA, botB] },
      { id: "host-b", name: "workstation", connection: hostB.connection, bots: [botC] },
    ];

    await act(async () => {
      root.render(createElement(UsageOverviewWorkspace, { hosts, close: vi.fn(), now: fixedNow }));
    });
    await flushMicrotasks();

    // Default: this_month across all 3 Bots:
    // Input: 10000+5000+8000 = 23,000; Output: 2000+1500+2000 = 5,500; Cached: 3000+500+1000 = 4,500; Total: 33,000
    // Unmetered: 1; Recorded $: $0.4500 across 2 reported-cost Bots.
    const totalRow = container.querySelector('[data-testid="usage-overview-total-row"]')!;
    expect(totalRow.textContent).toContain("23,000");
    expect(totalRow.textContent).toContain("5,500");
    expect(totalRow.textContent).toContain("4,500");
    expect(totalRow.textContent).toContain("33,000");
    expect(totalRow.textContent).toContain("$0.4500");
    expect(totalRow.textContent).toContain("已记录");
    expect(totalRow.textContent).toContain("1 次");

    const tokensCard = container.querySelector('[data-kpi="tokens"]')!;
    expect(tokensCard.textContent).toContain("全部 Bot · 合计 Tokens");
    expect(tokensCard.textContent).toContain("2026-12");
    expect(tokensCard.textContent).toContain("33,000");
    expect(tokensCard.textContent).toContain("输入 23,000 · 输出 5,500 · 缓存 4,500");

    const costCard = container.querySelector('[data-kpi="cost"]')!;
    expect(costCard.textContent).toContain("已记录金额（不估算）");
    expect(costCard.textContent).toContain("已记录");
    expect(costCard.textContent).toContain("$0.4500");
    expect(costCard.textContent).toContain("仅含 2 个已上报费用 Bot");

    const alertsCard = container.querySelector('[data-kpi="alerts"]')!;
    expect(alertsCard.getAttribute("data-alert-active")).toBe("true");
    expect(alertsCard.textContent).toContain("缺失/离线提示");
    expect(alertsCard.textContent).toContain("0 离线 · 1 次未计量");
    expect(alertsCard.textContent).toContain("离线主机不计为 0");

    // Token-only row shows — 未上报 (never $0).
    const betaRow = container.querySelector('[data-usage-row=\'["host-a","beta"]\']')!;
    expect(betaRow.textContent).toContain("— 未上报");
    expect(betaRow.textContent).not.toContain("$0");

    // Uncheck Codex Bot (beta) and Claude Bot (alpha) -> only workstation/gamma remains ($0.2000, 0 offline & 0 unmetered -> calm neutral!).
    const alphaCheck = container.querySelector('input[aria-label="计入汇总：macmini · 前端助手"]') as HTMLInputElement;
    const betaCheck = container.querySelector('input[aria-label="计入汇总：macmini · 代码助手"]') as HTMLInputElement;
    await act(async () => {
      alphaCheck.click();
      betaCheck.click();
    });
    expect(totalRow.textContent).toContain("11,000");
    expect(totalRow.textContent).toContain("$0.2000");
    expect(costCard.textContent).toContain("仅含 1 个已上报费用 Bot");
    expect(alertsCard.getAttribute("data-alert-active")).toBe("false");
    expect(alertsCard.textContent).toContain("0 离线 · 0 次未计量");

    // Save current subset ([workstation/gamma]) as a named project group via "+ 新建"!
    const saveTrigger = container.querySelector(".usage-rail-create-btn") as HTMLButtonElement;
    await act(async () => saveTrigger.click());
    const nameInput = container.querySelector('input[aria-label="新项目组名称"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, "后端专项");
    });
    const createForm = nameInput.closest("form") as HTMLFormElement;
    await act(async () => submitForm(createForm));
    expect(storageMap.get(USAGE_PROJECT_GROUPS_STORAGE_KEY)).toContain("后端专项");
    expect(tokensCard.textContent).toContain("后端专项 · 合计 Tokens");

    // Click 全部 Bot -> returns to 33,000 tokens.
    const allBotsBtn = [...container.querySelectorAll<HTMLButtonElement>(".usage-preset-btn")].find((btn) =>
      btn.textContent?.includes("全部 Bot"),
    )!;
    await act(async () => allBotsBtn.click());
    expect(totalRow.textContent).toContain("33,000");

    // Click saved group "后端专项" -> immediately ticks only gamma (11,000 tokens).
    const savedGroupBtn = [...container.querySelectorAll<HTMLButtonElement>(".usage-preset-btn")].find((btn) =>
      btn.textContent?.includes("后端专项"),
    )!;
    await act(async () => savedGroupBtn.click());
    expect(totalRow.textContent).toContain("11,000");

    // Rename saved project group -> persists new name.
    const renameBtn = container.querySelector('button[aria-label="重命名项目组：后端专项"]') as HTMLButtonElement;
    await act(async () => renameBtn.click());
    const renameInput = container.querySelector('input[aria-label="项目组名称"]') as HTMLInputElement;
    await act(async () => setInputValue(renameInput, "核心后端"));
    await act(async () => submitForm(renameInput.closest("form") as HTMLFormElement));
    expect(storageMap.get(USAGE_PROJECT_GROUPS_STORAGE_KEY)).toContain("核心后端");

    // Delete saved project group -> removed from storage.
    const deleteBtn = container.querySelector('button[aria-label="删除项目组：核心后端"]') as HTMLButtonElement;
    await act(async () => deleteBtn.click());
    expect(storageMap.get(USAGE_PROJECT_GROUPS_STORAGE_KEY)).toBe("[]");

    // Switch back to 全部 Bot and verify 上月 / 自定义日期 / 全部.
    await act(async () => allBotsBtn.click());

    const rangeButtons = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="时间范围"] button')];
    const lastMonthBtn = rangeButtons.find((btn) => btn.textContent?.includes("上月"))!;
    await act(async () => lastMonthBtn.click());
    // Last month (2026-11): alpha (5500, $0.10) + gamma (2500, $0.05) = 8,000 tokens, $0.1500
    expect(totalRow.textContent).toContain("8,000");
    expect(totalRow.textContent).toContain("$0.1500");

    const dateRangeBtn = rangeButtons.find((btn) => btn.textContent?.includes("自定义日期"))!;
    await act(async () => dateRangeBtn.click());
    const startInput = container.querySelector('input[aria-label="开始日期"]') as HTMLInputElement;
    const endInput = container.querySelector('input[aria-label="结束日期"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(startInput, "2026-12-05");
      setInputValue(endInput, "2026-12-05");
    });
    // 2026-12-05: alphaDay5 (9000, $0.15) + cDay5 (11000, $0.20) = 20,000 tokens, $0.3500
    expect(totalRow.textContent).toContain("20,000");
    expect(totalRow.textContent).toContain("$0.3500");

    const allTimeBtn = rangeButtons.find((btn) => btn.textContent?.includes("全部"))!;
    await act(async () => allTimeBtn.click());
    // All-time: aAll (20500, $0.35) + bAll (7000, $0) + cAll (13500, $0.25) = 41,000 tokens, $0.6000
    expect(totalRow.textContent).toContain("41,000");
    expect(totalRow.textContent).toContain("$0.6000");
  });

  it("shows offline Host and unreadable ledger as unavailable (never 0) and fills in on reconnect", async () => {
    const okBot = makeBot({ id: "alpha", name: "在线助手", engine: "claude", model: "sonnet" });
    const corruptBot = makeBot({ id: "broken", name: "损坏账本助手", engine: "claude", model: "sonnet" });
    const remoteBot = makeBot({ id: "gamma", name: "远端助手", engine: "claude", model: "opus" });

    const okBucket = bucket({ totalInputTokens: 2000, totalOutputTokens: 500, totalCachedTokens: 500, totalCostUsd: 0.08, requestCount: 2 });
    const remoteBucket = bucket({ totalInputTokens: 4000, totalOutputTokens: 1000, totalCachedTokens: 0, totalCostUsd: 0.12, requestCount: 3 });

    const hostA = makeMockConnection({
      status: "online",
      bots: [okBot, corruptBot],
      dashboards: {
        alpha: makeDashboard({ source: "current", total: okBucket, daily: {}, monthly: { "2026-12": okBucket } }),
        broken: makeDashboard(null, { warnings: ["usage.json: unreadable"] }),
      },
    });
    const hostB = makeMockConnection({
      status: "offline",
      bots: [remoteBot],
      dashboards: {
        gamma: makeDashboard({ source: "current", total: remoteBucket, daily: {}, monthly: { "2026-12": remoteBucket } }),
      },
    });

    const hosts: UsageOverviewHostSource[] = [
      { id: "host-a", name: "macmini", connection: hostA.connection, bots: [okBot, corruptBot] },
      { id: "host-b", name: "workstation", connection: hostB.connection, bots: [remoteBot] },
    ];

    await act(async () => {
      root.render(createElement(UsageOverviewWorkspace, { hosts, close: vi.fn(), now: fixedNow }));
    });
    await flushMicrotasks();

    const alertsCard = container.querySelector('[data-kpi="alerts"]')!;
    expect(alertsCard.getAttribute("data-alert-active")).toBe("true");
    expect(alertsCard.textContent).toContain("2 暂未获取 · 0 次未计量");
    expect(alertsCard.textContent).toContain("暂未获取的 Bot 不计为 0");

    const brokenRow = container.querySelector('[data-usage-row=\'["host-a","broken"]\']')!;
    expect(brokenRow.textContent).toContain("暂未获取（账本不可读，未计为 0）");

    const remoteRow = container.querySelector('[data-usage-row=\'["host-b","gamma"]\']')!;
    expect(remoteRow.textContent).toContain("暂未获取（主机离线，未计为 0）");

    const totalRow = container.querySelector('[data-testid="usage-overview-total-row"]')!;
    expect(totalRow.textContent).toContain("3,000");
    expect(totalRow.textContent).toContain("$0.0800");
    expect(totalRow.textContent).toContain("已选 3 个 Bot，2 个暂未获取");

    // Reconnect workstation -> remoteBot fills in automatically!
    await act(async () => {
      hostB.emit({ status: "online" });
    });
    await flushMicrotasks();

    expect(totalRow.textContent).toContain("8,000");
    expect(totalRow.textContent).toContain("$0.2000");
    expect(totalRow.textContent).toContain("已选 3 个 Bot，1 个暂未获取");
    expect(alertsCard.textContent).toContain("1 暂未获取 · 0 次未计量");
  });

  it("renders cleanly in English and Japanese locales", async () => {
    const bot = makeBot({ id: "alpha", name: "Alpha", engine: "claude", model: "sonnet" });
    const b = bucket({ totalInputTokens: 100, totalOutputTokens: 50, totalCachedTokens: 0, totalCostUsd: 0.01, requestCount: 1 });
    const host = makeMockConnection({
      status: "online",
      bots: [bot],
      dashboards: { alpha: makeDashboard({ source: "current", total: b, daily: {}, monthly: { "2026-12": b } }) },
    });
    const hosts: UsageOverviewHostSource[] = [{ id: "h1", name: "macmini", connection: host.connection, bots: [bot] }];

    setLocale("en");
    await act(async () => {
      root.render(createElement(UsageOverviewWorkspace, { hosts, close: vi.fn(), now: fixedNow }));
    });
    await flushMicrotasks();
    expect(container.textContent).toContain("Cross-Bot usage");
    expect(container.textContent).toContain("Recorded (no estimate)");
    expect(container.textContent).toContain("Missing / offline");
    expect(container.textContent).toContain("Offline Hosts are not counted as 0");
    expect(container.textContent).toContain("This month");

    await act(async () => {
      setLocale("ja");
    });
    expect(container.textContent).toContain("クロス Bot 使用量");
    expect(container.textContent).toContain("記録済み金額（推定なし）");
    expect(container.textContent).toContain("未取得 / オフライン");
    expect(container.textContent).toContain("オフラインホストは 0 計上しません");
    expect(container.textContent).toContain("今月");
  });

  it("marks Partial cost when an offline Host has bots: [] and aligns KPIs with tfoot across edge states", async () => {
    // (a) Online Host ($0.25) + offline Host with bots: [] in default "all" mode.
    const alphaBot = makeBot({ id: "alpha", name: "在线助手", engine: "claude", model: "sonnet" });
    const alphaDec = bucket({ totalInputTokens: 4000, totalOutputTokens: 1000, totalCachedTokens: 0, totalCostUsd: 0.25, requestCount: 2 });
    const hostA = makeMockConnection({
      status: "online",
      bots: [alphaBot],
      dashboards: { alpha: makeDashboard({ source: "current", total: alphaDec, daily: {}, monthly: { "2026-12": alphaDec } }) },
    });
    const hostB = makeMockConnection({ status: "offline", bots: [], dashboards: {} });

    await act(async () => {
      root.render(
        createElement(UsageOverviewWorkspace, {
          hosts: [
            { id: "host-a", name: "macmini", connection: hostA.connection, bots: [alphaBot] },
            { id: "host-b", name: "workstation", connection: hostB.connection, bots: [] },
          ],
          close: vi.fn(),
          now: fixedNow,
        }),
      );
    });
    await flushMicrotasks();

    const costCard = container.querySelector('[data-kpi="cost"]')!;
    expect(costCard.textContent).toContain("$0.2500");
    expect(costCard.textContent).toContain("已记录");
    expect(costCard.textContent).toContain("仅含 1 个已上报费用 Bot");

    const alertsCard = container.querySelector('[data-kpi="alerts"]')!;
    expect(alertsCard.getAttribute("data-alert-active")).toBe("true");
    expect(alertsCard.textContent).toContain("1 离线 · 0 次未计量");
    expect(alertsCard.textContent).toContain("离线主机不计为 0");

    const totalRow = container.querySelector('[data-testid="usage-overview-total-row"]')!;
    expect(totalRow.textContent).toContain("$0.2500");
    expect(totalRow.textContent).toContain("另有 1 台主机暂未获取");

    const placeholderRow = container.querySelector("tbody tr.is-host-placeholder")!;
    expect(placeholderRow.textContent).toContain("workstation");
    expect(placeholderRow.textContent).toContain("暂未获取（主机离线，未计为 0）");

    // (b) Only an offline Host with bots: [] -> KPI cards and ALL tfoot cells consistently show 暂未获取 / 1 离线.
    await act(async () => {
      root.render(
        createElement(UsageOverviewWorkspace, {
          hosts: [{ id: "host-b", name: "workstation", connection: hostB.connection, bots: [] }],
          close: vi.fn(),
          now: fixedNow,
        }),
      );
    });
    await flushMicrotasks();

    for (const kpi of ["tokens", "cost"]) {
      const card = container.querySelector(`[data-kpi="${kpi}"]`)!;
      expect(card.querySelector(".usage-kpi-value")?.textContent).toBe("暂未获取");
    }
    expect(container.querySelector('[data-kpi="alerts"] .usage-kpi-value')?.textContent).toBe("1 离线 · 0 次未计量");
    expect(container.querySelector('[data-kpi="tokens"]')?.textContent).not.toContain("请在左侧勾选要汇总的 Bot");
    const offlineOnlyCells = [...container.querySelectorAll('[data-testid="usage-overview-total-row"] td.is-num')];
    expect(offlineOnlyCells).toHaveLength(6);
    for (const cell of offlineOnlyCells) {
      expect(cell.textContent).toBe("暂未获取");
    }

    // (c) One loading Bot + one offline Bot simultaneously -> KPIs and tfoot show loading/muted, never 暂未获取.
    let resolveAlpha!: (value: BotDashboard) => void;
    const alphaPending = new Promise<BotDashboard>((resolve) => {
      resolveAlpha = resolve;
    });
    const loadingHostA = makeMockConnection({
      status: "online",
      bots: [alphaBot],
      dashboards: { alpha: () => alphaPending },
    });
    const gammaBot = makeBot({ id: "gamma", name: "离线助手", engine: "claude", model: "opus" });
    const offlineHostB = makeMockConnection({ status: "offline", bots: [gammaBot], dashboards: {} });

    await act(async () => {
      root.render(
        createElement(UsageOverviewWorkspace, {
          hosts: [
            { id: "host-a", name: "macmini", connection: loadingHostA.connection, bots: [alphaBot] },
            { id: "host-b", name: "workstation", connection: offlineHostB.connection, bots: [gammaBot] },
          ],
          close: vi.fn(),
          now: fixedNow,
        }),
      );
    });

    for (const kpi of ["tokens", "cost", "alerts"]) {
      expect(container.querySelector(`[data-kpi="${kpi}"] .usage-kpi-value`)?.textContent).toBe("读取中…");
    }
    const loadingTotalCells = [...container.querySelectorAll('[data-testid="usage-overview-total-row"] td.is-num')].map(
      (cell) => cell.textContent,
    );
    expect(loadingTotalCells).toEqual(["—", "—", "—", "读取中…", "读取中…", "读取中…"]);

    // Resolve the loading Bot -> transitions cleanly to totals with 1 offline alert.
    await act(async () => {
      resolveAlpha(makeDashboard({ source: "current", total: alphaDec, daily: {}, monthly: { "2026-12": alphaDec } }));
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-kpi="cost"]')?.textContent).toContain("$0.2500");
    expect(container.querySelector('[data-kpi="alerts"] .usage-kpi-value')?.textContent).toBe("1 离线 · 0 次未计量");

    // (d) Invalid date range + only an offline Bot selected -> KPIs and ALL tfoot cells consistently show "—".
    const alphaCheckbox = container.querySelector('input[aria-label="计入汇总：macmini · 在线助手"]') as HTMLInputElement;
    await act(async () => alphaCheckbox.click());
    const dateRangeBtn = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="时间范围"] button')].find(
      (btn) => btn.textContent?.includes("自定义日期"),
    )!;
    await act(async () => dateRangeBtn.click());
    const startInput = container.querySelector('input[aria-label="开始日期"]') as HTMLInputElement;
    const endInput = container.querySelector('input[aria-label="结束日期"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(startInput, "2026-12-15");
      setInputValue(endInput, "2026-12-01");
    });

    for (const kpi of ["tokens", "cost", "alerts"]) {
      expect(container.querySelector(`[data-kpi="${kpi}"] .usage-kpi-value`)?.textContent).toBe("—");
    }
    const invalidCells = [...container.querySelectorAll('[data-testid="usage-overview-total-row"] td.is-num')].map(
      (cell) => cell.textContent,
    );
    expect(invalidCells).toEqual(["—", "—", "—", "—", "—", "—"]);
  });

  it("flags offline-empty Hosts referenced by saved groups and prunes stale deleted-Bot keys on edit/save", async () => {
    const alphaBot = makeBot({ id: "alpha", name: "前端助手", engine: "claude", model: "sonnet" });
    const betaBot = makeBot({ id: "beta", name: "后端助手", engine: "claude", model: "opus" });
    const gammaBot = makeBot({ id: "gamma", name: "远端助手", engine: "claude", model: "sonnet" });

    const alphaDec = bucket({ totalInputTokens: 3000, totalOutputTokens: 1000, totalCachedTokens: 0, totalCostUsd: 0.2, requestCount: 2 });
    const betaDec = bucket({ totalInputTokens: 2000, totalOutputTokens: 500, totalCachedTokens: 0, totalCostUsd: 0.1, requestCount: 1 });
    const gammaDec = bucket({ totalInputTokens: 5000, totalOutputTokens: 1000, totalCachedTokens: 0, totalCostUsd: 0.3, requestCount: 3 });

    storageMap.set(
      USAGE_PROJECT_GROUPS_STORAGE_KEY,
      JSON.stringify([
        {
          id: "g-offline",
          name: "跨主机组",
          botKeys: [usageBotKey("host-a", "alpha"), usageBotKey("host-b", "gamma")],
          updatedAt: 1000,
        },
        {
          id: "g-stale",
          name: "含已删 Bot",
          botKeys: [usageBotKey("host-a", "alpha"), usageBotKey("host-a", "deleted-bot")],
          updatedAt: 2000,
        },
      ]),
    );

    const hostA = makeMockConnection({
      status: "online",
      bots: [alphaBot, betaBot],
      dashboards: {
        alpha: makeDashboard({ source: "current", total: alphaDec, daily: {}, monthly: { "2026-12": alphaDec } }),
        beta: makeDashboard({ source: "current", total: betaDec, daily: {}, monthly: { "2026-12": betaDec } }),
      },
    });
    const hostB = makeMockConnection({
      status: "offline",
      bots: [],
      dashboards: {
        gamma: makeDashboard({ source: "current", total: gammaDec, daily: {}, monthly: { "2026-12": gammaDec } }),
      },
    });

    await act(async () => {
      root.render(
        createElement(UsageOverviewWorkspace, {
          hosts: [
            { id: "host-a", name: "macmini", connection: hostA.connection, bots: [alphaBot, betaBot] },
            { id: "host-b", name: "workstation", connection: hostB.connection, bots: [] },
          ],
          close: vi.fn(),
          now: fixedNow,
        }),
      );
    });
    await flushMicrotasks();

    // (a) Click saved group referencing an offline Host with bots: [] -> alerts KPI + totals row flag offline Host.
    const offlineGroupBtn = [...container.querySelectorAll<HTMLButtonElement>(".usage-preset-btn")].find((btn) =>
      btn.textContent?.includes("跨主机组"),
    )!;
    await act(async () => offlineGroupBtn.click());

    const alertsCard = container.querySelector('[data-kpi="alerts"]')!;
    expect(alertsCard.getAttribute("data-alert-active")).toBe("true");
    expect(alertsCard.textContent).toContain("1 离线 · 0 次未计量");
    expect(container.querySelector('[data-kpi="cost"]')?.textContent).toContain("$0.2000");
    expect(container.querySelector('[data-testid="usage-overview-total-row"]')?.textContent).toContain(
      "另有 1 台主机暂未获取",
    );

    // (b) Click saved group with stale deleted-Bot key, uncheck alpha, check beta, and save new group.
    const staleGroupBtn = [...container.querySelectorAll<HTMLButtonElement>(".usage-preset-btn")].find((btn) =>
      btn.textContent?.includes("含已删 Bot"),
    )!;
    await act(async () => staleGroupBtn.click());

    const alphaCheck = container.querySelector('input[aria-label="计入汇总：macmini · 前端助手"]') as HTMLInputElement;
    const betaCheck = container.querySelector('input[aria-label="计入汇总：macmini · 后端助手"]') as HTMLInputElement;
    await act(async () => {
      alphaCheck.click();
      betaCheck.click();
    });

    const saveTrigger = container.querySelector(".usage-rail-create-btn") as HTMLButtonElement;
    await act(async () => saveTrigger.click());
    const nameInput = container.querySelector('input[aria-label="新项目组名称"]') as HTMLInputElement;
    await act(async () => setInputValue(nameInput, "纯净新组"));
    await act(async () => submitForm(nameInput.closest("form") as HTMLFormElement));

    const saved = JSON.parse(storageMap.get(USAGE_PROJECT_GROUPS_STORAGE_KEY)!) as Array<{
      name: string;
      botKeys: string[];
    }>;
    const createdGroup = saved.find((g) => g.name === "纯净新组");
    expect(createdGroup?.botKeys).toEqual([usageBotKey("host-a", "beta")]);
    const createdBtn = [...container.querySelectorAll<HTMLButtonElement>(".usage-preset-btn")].find((btn) =>
      btn.textContent?.includes("纯净新组"),
    )!;
    expect(createdBtn.querySelector(".usage-preset-count")?.textContent).toBe("1");

    // Reconnecting Host B after re-applying 跨主机组 picks up gamma automatically.
    await act(async () => offlineGroupBtn.click());
    await act(async () => hostB.emit({ status: "online", bots: [gammaBot] }));
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="usage-overview-total-row"]')?.textContent).toContain("$0.5000");
    expect(container.querySelector('[data-kpi="alerts"]')?.getAttribute("data-alert-active")).toBe("false");
    expect(container.querySelector('[data-kpi="alerts"] .usage-kpi-value')?.textContent).toBe("0 离线 · 0 次未计量");
  });

  it("shows 全部 Bot in scope header and mobile summary when All Bots preset is active despite a matching saved group", async () => {
    const botA = makeBot({ id: "alpha", name: "前端助手", engine: "claude", model: "sonnet" });
    const botB = makeBot({ id: "beta", name: "后端助手", engine: "claude", model: "opus" });
    const dec = bucket({ totalInputTokens: 1000, totalOutputTokens: 200, totalCachedTokens: 0, totalCostUsd: 0.05, requestCount: 1 });

    const host = makeMockConnection({
      status: "online",
      bots: [botA, botB],
      dashboards: {
        alpha: makeDashboard({ source: "current", total: dec, daily: {}, monthly: { "2026-12": dec } }),
        beta: makeDashboard({ source: "current", total: dec, daily: {}, monthly: { "2026-12": dec } }),
      },
    });

    await act(async () => {
      root.render(
        createElement(UsageOverviewWorkspace, {
          hosts: [{ id: "host-a", name: "macmini", connection: host.connection, bots: [botA, botB] }],
          close: vi.fn(),
          now: fixedNow,
        }),
      );
    });
    await flushMicrotasks();

    // Save all Bots as a named project group.
    const saveTrigger = container.querySelector(".usage-rail-create-btn") as HTMLButtonElement;
    await act(async () => saveTrigger.click());
    const nameInput = container.querySelector('input[aria-label="新项目组名称"]') as HTMLInputElement;
    await act(async () => setInputValue(nameInput, "全员项目组"));
    await act(async () => submitForm(nameInput.closest("form") as HTMLFormElement));

    const tokensLabel = container.querySelector('[data-kpi="tokens"] .usage-kpi-label')!;
    const footer = container.querySelector(".usage-overview-footer")!;
    expect(tokensLabel.textContent).toContain("全员项目组");
    expect(footer.textContent).toContain("全员项目组");

    // Click 全部 Bot preset -> tokens KPI card and footer must display 全部 Bot, not 全员项目组!
    const allBotsBtn = [...container.querySelectorAll<HTMLButtonElement>(".usage-preset-btn")].find((btn) =>
      btn.textContent?.includes("全部 Bot"),
    )!;
    const savedGroupBtn = [...container.querySelectorAll<HTMLButtonElement>(".usage-preset-btn")].find((btn) =>
      btn.textContent?.includes("全员项目组"),
    )!;
    await act(async () => allBotsBtn.click());

    expect(allBotsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(savedGroupBtn.getAttribute("aria-pressed")).toBe("false");
    expect(tokensLabel.textContent).toContain("全部 Bot");
    expect(tokensLabel.textContent).not.toContain("全员项目组");
    expect(footer.textContent).toContain("全部 Bot");
    expect(footer.textContent).not.toContain("全员项目组");
  });
});
