import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { attachGateway } from "../../src/gateway/service.js";
import { hashSecret } from "../../src/hub/auth.js";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { isPhone, mobileHome, openWorkspacePage, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");

function utcKeys(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth(); // 0-based
  const prevYear = month === 0 ? year - 1 : year;
  const prevMonth = month === 0 ? 12 : month;
  const thisMonth = `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}`;
  const lastMonth = `${String(prevYear).padStart(4, "0")}-${String(prevMonth).padStart(2, "0")}`;
  const day1 = `${thisMonth}-01`;
  const day2 = `${thisMonth}-02`;
  return { thisMonth, lastMonth, day1, day2 };
}

async function pairHost(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) {
    if (isPhone(page)) {
      await openWorkspacePage(page, "设备与网络");
      await page.getByRole("dialog", { name: "设备与网络", exact: true }).getByRole("button", { name: /^此设备连接另一台主机/ }).click();
    } else {
      await clickAppAction(page, "连接另一台主机", workspace(page).getByRole("button", { name: "连接另一台主机", exact: true }));
    }
  } else {
    await page.goto(hub.url);
  }
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
}

async function setLanguage(page: Page, value: "zh" | "en" | "ja") {
  if (isPhone(page)) {
    const home = mobileHome(page);
    if (await home.isVisible()) {
      const tab = await home.getAttribute("data-tab");
      if (tab !== "me") {
        await home.locator(".mh-tabbar button").last().click();
      }
      await home.locator('[data-settings-entry="settings"]').click();
    }
  } else {
    await workspace(page).locator('[data-settings-entry="settings"]').click();
  }
  const generalNav = page.locator("nav").getByRole("button", { name: /^(通用|General|一般)/ });
  if (await generalNav.isVisible()) await generalNav.click();
  const select = page.locator("select").filter({ has: page.locator('option[value="ja"]') }).first();
  await select.selectOption(value);
  const backBtn = page.getByRole("button", { name: /^(返回设置分类|Back to settings categories|設定カテゴリに戻る)$/, exact: false });
  if (await backBtn.isVisible()) await backBtn.click();
  await page.getByRole("button", { name: /^(关闭设置|Close settings|設定を閉じる)$/ }).click();
}

test("cross-host usage overview matches Scheme C layout across desktop and phone in zh, en, and ja", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "usage-overview-e2e-"));
  const { thisMonth, lastMonth, day1, day2 } = utcKeys();
  const at = `${day2}T10:00:00.000Z`;
  const saveJson = (dir: string, file: string, data: unknown) =>
    writeFile(path.join(dir, file), JSON.stringify(data));

  const codexDir = path.join(root, "bot-codex");
  const claudeDir = path.join(root, "bot-claude");
  const geminiDir = path.join(root, "bot-gemini");
  const kimiDir = path.join(root, "bot-kimi");
  const builderDir = path.join(root, "bot-builder");
  await Promise.all([codexDir, claudeDir, geminiDir, kimiDir, builderDir].map((dir) => mkdir(dir, { recursive: true })));

  // Host 1 ("macmini"):
  // 1) Codex 助手 (Codex, recorded $4.8200)
  const codexDay1 = { totalInputTokens: 600000, totalOutputTokens: 150000, totalCachedTokens: 200000, totalCostUsd: 2.3, requestCount: 12, unmeteredRequestCount: 0, lastUpdatedAt: `${day1}T09:00:00.000Z` };
  const codexDay2 = { totalInputTokens: 640000, totalOutputTokens: 160000, totalCachedTokens: 280000, totalCostUsd: 2.52, requestCount: 12, unmeteredRequestCount: 0, lastUpdatedAt: at };
  const codexThisMonth = { totalInputTokens: 1240000, totalOutputTokens: 310000, totalCachedTokens: 480000, totalCostUsd: 4.82, requestCount: 24, unmeteredRequestCount: 0, lastUpdatedAt: at };
  const codexLastMonth = { totalInputTokens: 400000, totalOutputTokens: 100000, totalCachedTokens: 150000, totalCostUsd: 1.5, requestCount: 8, unmeteredRequestCount: 0, lastUpdatedAt: `${lastMonth}-15T08:00:00.000Z` };
  const codexTotal = { totalInputTokens: 1640000, totalOutputTokens: 410000, totalCachedTokens: 630000, totalCostUsd: 6.32, requestCount: 32, unmeteredRequestCount: 0, lastUpdatedAt: at };
  await saveJson(codexDir, "config.json", { engine: "codex", model: "gpt-5", effort: "high", locale: "zh" });
  await saveJson(codexDir, "usage.json", { ...codexTotal, daily: { [day1]: codexDay1, [day2]: codexDay2 }, monthly: { [thisMonth]: codexThisMonth, [lastMonth]: codexLastMonth } });

  // 2) Claude 审校 (Claude, recorded $6.1500)
  const claudeDay1 = { totalInputTokens: 400000, totalOutputTokens: 120000, totalCachedTokens: 300000, totalCostUsd: 3.0, requestCount: 9, unmeteredRequestCount: 0, lastUpdatedAt: `${day1}T10:00:00.000Z` };
  const claudeDay2 = { totalInputTokens: 460000, totalOutputTokens: 120000, totalCachedTokens: 320000, totalCostUsd: 3.15, requestCount: 9, unmeteredRequestCount: 0, lastUpdatedAt: at };
  const claudeThisMonth = { totalInputTokens: 860000, totalOutputTokens: 240000, totalCachedTokens: 620000, totalCostUsd: 6.15, requestCount: 18, unmeteredRequestCount: 0, lastUpdatedAt: at };
  const claudeLastMonth = { totalInputTokens: 200000, totalOutputTokens: 60000, totalCachedTokens: 140000, totalCostUsd: 1.2, requestCount: 4, unmeteredRequestCount: 0, lastUpdatedAt: `${lastMonth}-12T08:00:00.000Z` };
  const claudeTotal = { totalInputTokens: 1060000, totalOutputTokens: 300000, totalCachedTokens: 760000, totalCostUsd: 7.35, requestCount: 22, unmeteredRequestCount: 0, lastUpdatedAt: at };
  await saveJson(claudeDir, "config.json", { engine: "claude", model: "sonnet", effort: "high", locale: "zh" });
  await saveJson(claudeDir, "usage.json", { ...claudeTotal, daily: { [day1]: claudeDay1, [day2]: claudeDay2 }, monthly: { [thisMonth]: claudeThisMonth, [lastMonth]: claudeLastMonth } });

  // Host 2 ("macmini-win"):
  // 3) Gemini 调研 (Antigravity, token-only + 2 unmetered turns -> NEVER estimated!)
  const geminiDay1 = { totalInputTokens: 220000, totalOutputTokens: 80000, totalCachedTokens: 50000, totalCostUsd: 0, requestCount: 6, unmeteredRequestCount: 1, lastUpdatedAt: `${day1}T11:00:00.000Z` };
  const geminiDay2 = { totalInputTokens: 300000, totalOutputTokens: 100000, totalCachedTokens: 60000, totalCostUsd: 0, requestCount: 8, unmeteredRequestCount: 1, lastUpdatedAt: at };
  const geminiThisMonth = { totalInputTokens: 520000, totalOutputTokens: 180000, totalCachedTokens: 110000, totalCostUsd: 0, requestCount: 14, unmeteredRequestCount: 2, lastUpdatedAt: at };
  await saveJson(geminiDir, "config.json", { engine: "antigravity", model: "gemini-2.5", effort: "high", locale: "zh" });
  await saveJson(geminiDir, "usage.json", { ...geminiThisMonth, daily: { [day1]: geminiDay1, [day2]: geminiDay2 }, monthly: { [thisMonth]: geminiThisMonth } });

  // 4) Kimi 写作 (Kimi, token-only + 1 unmetered turn)
  const kimiThisMonth = { totalInputTokens: 310000, totalOutputTokens: 95000, totalCachedTokens: 0, totalCostUsd: 0, requestCount: 9, unmeteredRequestCount: 1, lastUpdatedAt: at };
  await saveJson(kimiDir, "config.json", { engine: "kimi", model: "kimi-k2", effort: "high", locale: "zh" });
  await saveJson(kimiDir, "usage.json", { ...kimiThisMonth, daily: { [day2]: kimiThisMonth }, monthly: { [thisMonth]: kimiThisMonth } });

  // Host 3 ("macmini-2"):
  // 5) 构建助手 (Codex -> paired then taken offline so Host offline state is verified end to end!)
  const builderThisMonth = { totalInputTokens: 150000, totalOutputTokens: 50000, totalCachedTokens: 0, totalCostUsd: 0.5, requestCount: 3, unmeteredRequestCount: 0, lastUpdatedAt: at };
  await saveJson(builderDir, "config.json", { engine: "codex", model: "gpt-5", effort: "high", locale: "zh" });
  await saveJson(builderDir, "usage.json", { ...builderThisMonth, daily: { [day2]: builderThisMonth }, monthly: { [thisMonth]: builderThisMonth } });

  const hubA = await HubServer.start({ stateDir: path.join(root, "hub-a"), clientDir: path.resolve("dist") });
  const hubB = await HubServer.start({ stateDir: path.join(root, "hub-b"), origins: [hubA.url] });
  const hubC = await HubServer.start({ stateDir: path.join(root, "hub-c"), origins: [hubA.url] });

  const sCodex = randomBytes(32).toString("base64url");
  const sClaude = randomBytes(32).toString("base64url");
  const sGemini = randomBytes(32).toString("base64url");
  const sKimi = randomBytes(32).toString("base64url");
  const sBuilder = randomBytes(32).toString("base64url");

  await hubA.store.db.run(
    "INSERT INTO bots(id,name,secret_hash,engine) VALUES('codex','Codex 助手',?,'codex'),('claude','Claude 审校',?,'claude')",
    [hashSecret(sCodex), hashSecret(sClaude)],
  );
  await hubB.store.db.run(
    "INSERT INTO bots(id,name,secret_hash,engine) VALUES('gemini','Gemini 调研',?,'antigravity'),('kimi','Kimi 写作',?,'kimi')",
    [hashSecret(sGemini), hashSecret(sKimi)],
  );
  await hubC.store.db.run(
    "INSERT INTO bots(id,name,secret_hash,engine) VALUES('builder','构建助手',?,'codex')",
    [hashSecret(sBuilder)],
  );

  // Seed conversations so the desktop left sidebar displays real workspace entries alongside 工具.
  await hubA.store.createConversation("owner", ["codex"], "Codex 助手", "conv-codex", { type: "direct" });
  await hubA.store.createConversation("owner", ["claude"], "Claude 审校", "conv-claude", { type: "direct" });
  await hubB.store.createConversation("owner", ["gemini"], "Gemini 调研", "conv-gemini", { type: "direct" });

  const bridge = { handleAuthorizedMessage: async () => ({ text: "unused" }) };
  const channels = await Promise.all([
    attachGateway({ stateDir: codexDir, botId: "codex", secret: sCodex, engine: "codex", url: hubA.url.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge }),
    attachGateway({ stateDir: claudeDir, botId: "claude", secret: sClaude, engine: "claude", url: hubA.url.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge }),
    attachGateway({ stateDir: geminiDir, botId: "gemini", secret: sGemini, engine: "antigravity", url: hubB.url.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge }),
    attachGateway({ stateDir: kimiDir, botId: "kimi", secret: sKimi, engine: "kimi", url: hubB.url.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge }),
    attachGateway({ stateDir: builderDir, botId: "builder", secret: sBuilder, engine: "codex", url: hubC.url.replace("http", "ws") + "/instance", runtime: createCoreServiceRuntime(), bridge }),
  ]);

  const desktopContext = await browser.newContext({ viewport: { width: 1320, height: 800 } });
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
  const desktop = await desktopContext.newPage();
  const phone = await phoneContext.newPage();
  const errors: string[] = [];
  for (const page of [desktop, phone]) page.on("pageerror", (error) => errors.push(error.message));

  try {
    await pairHost(desktop, hubA, "macmini");
    await pairHost(desktop, hubB, "macmini-win", true);
    await pairHost(desktop, hubC, "macmini-2", true);
    await pairHost(phone, hubA, "macmini");
    await pairHost(phone, hubB, "macmini-win", true);
    await pairHost(phone, hubC, "macmini-2", true);

    // Switch desktop sidebar to 按对话 and select macmini/Codex 助手 so sidebar & active host match Scheme C.
    const sidebar = workspace(desktop).locator(".sidebar");
    await sidebar.getByRole("button", { name: "按对话", exact: true }).click();
    await sidebar.locator(".conversation-row").filter({ hasText: "Codex 助手" }).first().click();

    // 1. Verify existing per-Bot BotDashboard still works unchanged on macmini/Codex 助手.
    await openWorkspacePage(desktop, "运行状态");
    await desktop.locator(".operation-bot").filter({ hasText: "Codex 助手" }).getByRole("button", { name: "详细概览", exact: true }).click();
    await desktop.getByRole("button", { name: "日/月用量", exact: true }).click();
    await desktop.getByLabel("统计周期", { exact: true }).selectOption("monthly");
    await desktop.getByLabel("统计期间（UTC）", { exact: true }).selectOption(thisMonth);
    await expect(desktop.locator(".dashboard-metrics")).toContainText("1,240,000");
    await expect(desktop.locator(".dashboard-metrics")).toContainText("$4.8200");
    await desktop.getByRole("button", { name: "关闭运行状态", exact: true }).click();

    // 2. Desktop Scheme C layout: open 跨 Bot 用量汇总 from the 工作台 menu (#819); the
    //    sidebar no longer carries a separate 工具 section for it.
    await expect(sidebar.getByRole("button", { name: "跨 Bot 用量汇总", exact: true })).toHaveCount(0);
    await openWorkspacePage(desktop, "跨 Bot 用量汇总");

    const overview = desktop.getByTestId("usage-overview-workspace");
    await expect(overview).toBeVisible();

    // Assert left App sidebar stays visible & highlighted, and overview renders beside it (NOT position: fixed).
    await expect(sidebar).toBeVisible();
    const [sidebarBox, overviewBox, overviewPosition] = await Promise.all([
      sidebar.boundingBox(),
      overview.boundingBox(),
      overview.evaluate((node) => getComputedStyle(node).position),
    ]);
    expect(sidebarBox).not.toBeNull();
    expect(overviewBox).not.toBeNull();
    expect(sidebarBox!.width).toBeGreaterThan(180);
    expect(overviewBox!.x).toBeGreaterThanOrEqual(sidebarBox!.x + sidebarBox!.width - 2);
    expect(overviewPosition).not.toBe("fixed");

    const totalRow = overview.getByTestId("usage-overview-total-row");
    // While all 3 hosts are online: total = 2,030,000 + 1,720,000 + 810,000 + 405,000 + 200,000 = 5,165,000
    await expect(totalRow).toContainText("5,165,000");
    await expect(totalRow).toContainText("$11.4700");

    // 3. Take Host 3 ("macmini-2") offline -> 构建助手 must show 暂未获取（主机离线，未计为 0） and Card 3 updates.
    await channels[4]!.disconnect();
    await hubC.close();
    await expect(overview.locator("tbody tr").filter({ hasText: "构建助手" })).toContainText("暂未获取（主机离线，未计为 0）", { timeout: 15_000 });
    await expect(totalRow).toContainText("4,965,000");
    await expect(totalRow).toContainText("$10.9700");

    // Assert all 3 KPI cards (including 缺失/离线提示 with 离线 + 未计量 + 离线主机不计为 0).
    const tokensCard = overview.locator('[data-kpi="tokens"]');
    const costCard = overview.locator('[data-kpi="cost"]');
    const alertsCard = overview.locator('[data-kpi="alerts"]');
    await expect(costCard).toContainText("已记录金额（不估算）");
    await expect(costCard).toContainText("$10.9700");
    await expect(costCard).toContainText("仅含 2 个已上报费用 Bot");
    await expect(alertsCard).toContainText("缺失/离线提示");
    await expect(alertsCard).toContainText("1 离线 · 3 次未计量");
    await expect(alertsCard).toContainText("离线主机不计为 0");
    await expect(alertsCard).toHaveAttribute("data-alert-active", "true");

    // Token-only row shows — 未上报 and never $0.
    const geminiRow = overview.locator("tbody tr").filter({ hasText: "Gemini 调研" });
    await expect(geminiRow).toContainText("— 未上报");
    await expect(geminiRow).not.toContainText("$0");

    // 4. Create saved project groups ("发版小组" excluding Kimi 写作, plus "内容制作") to verify Scheme C totals.
    await overview.getByRole("checkbox", { name: "计入汇总：macmini-win · Kimi 写作", exact: true }).click();
    await expect(tokensCard).toContainText("4,560,000");
    await expect(tokensCard).toContainText("输入 2,620,000 · 输出 730,000 · 缓存 1,210,000");
    await expect(alertsCard).toContainText("1 离线 · 2 次未计量");

    await overview.locator(".usage-rail-create-btn").click();
    await overview.getByLabel("新项目组名称", { exact: true }).fill("发版小组");
    await overview.getByRole("button", { name: "保存项目组", exact: true }).click();
    await expect(tokensCard).toContainText("发版小组 · 合计 Tokens");
    await expect(totalRow).toContainText("合计（已选 4 个 Bot，3 个在线 + 1 个离线暂未获取）");

    // Zero horizontal overflow on desktop (including inside the ledger table wrapper).
    expect(await overview.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await overview.locator(".usage-table-wrap").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

    // Capture desktop-zh.png (1320x800).
    await desktop.screenshot({ path: info.outputPath("desktop-zh.png"), animations: "disabled" });

    // 5. Verify mac-overlay chrome: visible sidebar means NO 88px topbar left pad; collapsed sidebar reserves 88px; <=760px reserves top inset.
    await desktop.evaluate(() => {
      document.documentElement.dataset.windowChrome = "mac-overlay";
    });
    const wideWithSidebar = await overview.locator(".usage-overview-topbar").evaluate((node) => getComputedStyle(node).paddingLeft);
    expect(wideWithSidebar).toBe("20px");
    await desktop.evaluate(() => {
      document.querySelector(".host-workspace:not([hidden]) .app-shell")?.classList.add("is-sidebar-collapsed");
    });
    const wideCollapsed = await overview.locator(".usage-overview-topbar").evaluate((node) => getComputedStyle(node).paddingLeft);
    expect(wideCollapsed).toBe("88px");
    await desktop.evaluate(() => {
      document.querySelector(".host-workspace:not([hidden]) .app-shell")?.classList.remove("is-sidebar-collapsed");
    });
    await desktop.setViewportSize({ width: 760, height: 800 });
    await expect(overview.locator(".usage-overview-topbar")).toHaveCSS("padding-top", "40px");
    await desktop.setViewportSize({ width: 1320, height: 800 });
    await desktop.evaluate(() => {
      delete document.documentElement.dataset.windowChrome;
    });

    // 6. Period switching: 上月 / 自定义日期 / 全部 / 本月.
    const rangeGroup = overview.getByRole("group", { name: "时间范围", exact: true });
    await rangeGroup.getByRole("button", { name: "上月", exact: true }).click();
    // Last month (发版小组): codexLastMonth (650,000, $1.50) + claudeLastMonth (400,000, $1.20) = 1,050,000, $2.7000
    await expect(totalRow).toContainText("1,050,000");
    await expect(totalRow).toContainText("$2.7000");

    await rangeGroup.getByRole("button", { name: "自定义日期", exact: true }).click();
    await overview.getByLabel("开始日期", { exact: true }).fill(day1);
    await overview.getByLabel("结束日期", { exact: true }).fill(day1);
    // day1 (发版小组): codexDay1 (950,000, $2.30) + claudeDay1 (820,000, $3.00) + geminiDay1 (350,000, $0) = 2,120,000, $5.3000
    await expect(totalRow).toContainText("2,120,000");
    await expect(totalRow).toContainText("$5.3000");

    await rangeGroup.getByRole("button", { name: "全部", exact: true }).click();
    // All-time (发版小组): codexTotal (2,680,000, $6.32) + claudeTotal (2,120,000, $7.35) + geminiThisMonth (810,000, $0) = 5,610,000, $13.6700
    await expect(totalRow).toContainText("5,610,000");
    await expect(totalRow).toContainText("$13.6700");
    await rangeGroup.getByRole("button", { name: "本月", exact: true }).click();
    await expect(totalRow).toContainText("4,560,000");

    // 7. Clicking a conversation in the sidebar seamlessly switches away; Escape closes smoothly too.
    await sidebar.locator(".conversation-row").filter({ hasText: "Codex 助手" }).first().click();
    await expect(overview).toHaveCount(0);
    await expect(workspace(desktop).locator(".conversation-main")).toBeVisible();

    await openWorkspacePage(desktop, "跨 Bot 用量汇总");
    await expect(overview).toBeVisible();
    await desktop.keyboard.press("Escape");
    await expect(overview).toHaveCount(0);

    // 8. Desktop English & Japanese verification + screenshots (1320x800).
    await setLanguage(desktop, "en");
    await openWorkspacePage(desktop, "Cross-Bot usage");
    await expect(overview).toBeVisible();
    // Apply saved group ("发版小组") so KPIs match Scheme C with 1 offline + 2 unmetered.
    const enGroupBtn = overview.locator(".usage-preset-btn").filter({ hasText: "发版小组" });
    await enGroupBtn.click();
    await expect(enGroupBtn).toHaveAttribute("aria-pressed", "true");
    await expect(overview.locator('[data-kpi="cost"]')).toContainText("Recorded (no estimate)");
    await expect(overview.locator('[data-kpi="alerts"]')).toContainText("Missing / offline");
    await expect(overview.locator('[data-kpi="alerts"]')).toContainText("1 offline · 2 unmetered");
    await expect(overview.locator('[data-kpi="alerts"]')).toContainText("Offline Hosts are not counted as 0");
    expect(await overview.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await overview.locator(".usage-table-wrap").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await desktop.screenshot({ path: info.outputPath("desktop-en.png"), animations: "disabled" });

    await setLanguage(desktop, "ja");
    await expect(overview.getByRole("heading", { name: "クロス Bot 使用量", exact: true })).toBeVisible();
    await expect(overview.locator('[data-kpi="cost"]')).toContainText("記録済み金額（推定なし）");
    await expect(overview.locator('[data-kpi="alerts"]')).toContainText("未取得 / オフライン");
    await expect(overview.locator('[data-kpi="alerts"]')).toContainText("1 オフライン · 2 回未計測");
    await expect(overview.locator('[data-kpi="alerts"]')).toContainText("オフラインホストは 0 計上しません");
    expect(await overview.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await overview.locator(".usage-table-wrap").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await desktop.screenshot({ path: info.outputPath("desktop-ja.png"), animations: "disabled" });

    // 9. Phone (390x780): open 用量汇总 from Me tab, verify Scheme C mobile layout + screenshots in zh/en/ja.
    await openWorkspacePage(phone, "用量汇总");
    const phoneOverview = phone.getByTestId("usage-overview-workspace");
    await expect(phoneOverview).toBeVisible();
    await expect(phoneOverview.locator(".usage-mobile-bot-card").filter({ hasText: "构建助手" })).toContainText("主机离线，不计为 0", { timeout: 15_000 });

    // Uncheck Kimi 写作 and save as "发版小组" via + 存为项目.
    await phoneOverview.getByRole("checkbox", { name: "计入汇总：macmini-win · Kimi 写作", exact: true }).click();
    await phoneOverview.getByRole("button", { name: "存为项目", exact: true }).click();
    await phoneOverview.getByLabel("新项目组名称", { exact: true }).fill("发版小组");
    await phoneOverview.getByRole("button", { name: "保存项目组", exact: true }).click();

    await expect(phoneOverview.getByTestId("usage-overview-total-row")).toContainText("4,560,000 tok");
    await expect(phoneOverview.getByTestId("usage-overview-total-row")).toContainText("$10.9700");
    await expect(phoneOverview.getByTestId("usage-overview-total-row")).toContainText("2 次未计量");
    expect(await phoneOverview.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await phone.screenshot({ path: info.outputPath("mobile-zh.png"), animations: "disabled" });

    // Phone keyboard overlay resizes the workspace shell cleanly via --shell-top / --shell-height.
    const keyboardBox = await phoneOverview.evaluate((node) => {
      const rootEl = document.documentElement;
      rootEl.dataset.keyboardOpen = "true";
      rootEl.style.setProperty("--app-height", "500px");
      rootEl.style.setProperty("--app-top", "12px");
      const style = getComputedStyle(node);
      const result = { top: style.top, height: style.height };
      delete rootEl.dataset.keyboardOpen;
      rootEl.style.removeProperty("--app-height");
      rootEl.style.removeProperty("--app-top");
      return result;
    });
    expect(keyboardBox).toEqual({ top: "12px", height: "500px" });

    // Switch mobile to English & Japanese and capture mobile-en.png + mobile-ja.png.
    await phoneOverview.getByRole("button", { name: "返回", exact: true }).click();
    await setLanguage(phone, "en");
    await mobileHome(phone).getByRole("button", { name: "Usage overview", exact: true }).click();
    await expect(phoneOverview).toBeVisible();
    await phoneOverview.getByLabel("Project group", { exact: true }).selectOption({ label: "发版小组" });
    await expect(phoneOverview.getByTestId("usage-overview-total-row")).toContainText("4,560,000 tok");
    await expect(phoneOverview.getByTestId("usage-overview-total-row")).toContainText("2 unmetered");
    expect(await phoneOverview.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await phone.screenshot({ path: info.outputPath("mobile-en.png"), animations: "disabled" });

    await phoneOverview.getByRole("button", { name: "Back", exact: true }).click();
    await setLanguage(phone, "ja");
    await mobileHome(phone).getByRole("button", { name: "使用量サマリー", exact: true }).click();
    await expect(phoneOverview).toBeVisible();
    await phoneOverview.getByLabel("プロジェクトグループ", { exact: true }).selectOption({ label: "发版小组" });
    await expect(phoneOverview.getByTestId("usage-overview-total-row")).toContainText("4,560,000 tok");
    await expect(phoneOverview.getByTestId("usage-overview-total-row")).toContainText("2 回未計測");
    expect(await phoneOverview.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await phone.screenshot({ path: info.outputPath("mobile-ja.png"), animations: "disabled" });

    expect(errors).toEqual([]);
  } finally {
    await desktopContext.close().catch(() => undefined);
    await phoneContext.close().catch(() => undefined);
    await Promise.all(channels.map((channel) => channel.disconnect().catch(() => undefined)));
    await hubA.close().catch(() => undefined);
    await hubB.close().catch(() => undefined);
    await hubC.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
