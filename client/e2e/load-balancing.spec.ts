import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { HubServer } from "../../src/hub/server.js";
import { defaultDispatcherSettings, type DispatchEngine } from "../../src/client-protocol/dispatch.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { openWorkspacePage, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { closeSettings } from "./fixtures/settings.js";

test.use({ serviceWorkers: "block", actionTimeout: 15_000 });

const clientDir = () => path.resolve(process.env.TAROBOT_E2E_CLIENT_DIR ?? "dist");
const screenshotDir = process.env.TB_88_SCREENSHOT_DIR;
const ENGINES: readonly DispatchEngine[] = ["codex", "claude", "kimi", "deepseek", "antigravity"];
const owner = { kind: "owner" as const, userId: "owner" };
const makeResources = (cpuPercent: number, memoryUsedPercent: number, activeTurns: number, activeTickets: number) => ({
  cpuPercent,
  cpuCores: 8,
  loadAvg1m: Math.round((cpuPercent / 100) * 8 * 100) / 100,
  memoryUsedPercent,
  memoryFreeBytes: Math.round(((100 - memoryUsedPercent) / 100) * 16 * 1024 ** 3),
  memoryTotalBytes: 16 * 1024 ** 3,
  activeTurns,
  activeTickets,
  capturedAt: Date.now(),
});

async function openSettingsSection(page: Page, section: "general" | "network", lang: "zh" | "en" = "zh", phone = false) {
  if (lang === "zh") {
    await openWorkspacePage(page, "设置");
    await page.getByRole("navigation", { name: "设置分类" }).locator(`button[data-section="${section}"]`).click();
  } else {
    if (phone) {
      const mobileHome = page.locator(".host-workspace:not([hidden]) .mobile-home");
      await mobileHome.locator(".mh-tabbar .mh-tab").last().click();
      await mobileHome.getByRole("button", { name: "Settings", exact: true }).click();
    } else {
      await openWorkspacePage(page, "Settings");
    }
    await page.getByRole("navigation", { name: "Settings categories" }).locator(`button[data-section="${section}"]`).click();
  }
}

async function pairHost(page: Page, hub: HubServer, name: string, add = false, phone = false) {
  await hub.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) {
    if (phone) {
      await openSettingsSection(page, "network", "zh");
      await page.locator(".network-settings-option").filter({ hasText: "设备与网络" }).click();
      await page.getByRole("dialog", { name: "设备与网络", exact: true }).getByRole("button", { name: /^此设备连接另一台主机/ }).click();
    } else {
      await clickAppAction(page, "连接另一台主机");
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

async function switchLocale(page: Page, locale: "zh" | "en", phone = false) {
  if (locale === "en") {
    await openSettingsSection(page, "general", "zh");
    await page.locator("#language").selectOption("en");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    const back = page.getByRole("button", { name: "Back to settings categories", exact: true });
    if (phone && await back.isVisible()) await back.click();
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
  } else {
    await openSettingsSection(page, "general", "en");
    await page.locator("#language").selectOption("zh");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    const back = page.getByRole("button", { name: "返回设置分类", exact: true });
    if (phone && await back.isVisible()) await back.click();
    await closeSettings(page);
  }
}

async function maybeShot(page: Page, filename: string) {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, filename), animations: "disabled" });
}

test("3-Host load balancing settings, AutoHostDialog selection reason & stability, and task card pre-start redirect on desktop (zh & en) (#88)", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lb-e2e-desktop-"));
  const hubA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: clientDir() });
  const hubB = await HubServer.start({ stateDir: path.join(root, "b"), origins: [hubA.url] });
  const hubC = await HubServer.start({ stateDir: path.join(root, "c"), origins: [hubA.url] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  try {
    const idA = messageHostId(hubA.auth.publicKey);
    const idB = messageHostId(hubB.auth.publicKey);
    const idC = messageHostId(hubC.auth.publicKey);

    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online,role) VALUES('disp_a','幕僚长','x','claude',1,'dispatcher')");
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('claude_a','Claude Busy','x','claude',1)");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('claude_b','Claude LessOften','x','claude',1)");
    await hubC.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('claude_c','Claude Idle','x','claude',1)");
    const dispConv = await hubA.store.createConversation("owner", ["disp_a"], "跨机派活对话", "disp-home");

    const catalogFor = () => ({ engines: ENGINES.map(id => ({ id, available: id === "codex" || id === "claude", models: [{ id: "", efforts: [""] }], defaultModel: "", defaultEffort: "" })) });
    hubA.dispatch.workers = {
      catalog: async () => catalogFor(),
      dispatchWorker: async () => "claude_a",
      ticketWorkspace: async (_d, id) => path.join(root, "a", "tickets", id),
    };
    await hubA.dispatch.updateSettings("owner", "disp_a", {
      settings: {
        ...defaultDispatcherSettings(),
        mode: "ask",
        maxConcurrent: 4,
        nodes: [
          { hostId: idA, enabled: true, maxConcurrent: 2, preference: "normal" },
          { hostId: idB, enabled: true, maxConcurrent: 2, preference: "less_often" },
          { hostId: idC, enabled: true, maxConcurrent: 2, preference: "normal" },
        ],
      },
      expectedRevision: (await hubA.dispatch.settings("owner", "disp_a")).revision,
    });

    // Seed a queued ticket assigned to Studio Idle (least_busy) and a completed remote ticket with result excerpt.
    const now = Date.now();
    await hubA.store.db.run(
      "INSERT INTO dispatch_tickets(id,dispatcher_bot_id,conversation_id,request_id,title,request,status,paused,attempts_json,host_id,host_name,host_selection_reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ["tk_q1", "disp_a", dispConv.id, "req_q1", "编译检查任务", "run build", "queued", 0, "[]", idC, "Studio Idle", "least_busy", now - 20_000, now - 10_000],
    );
    await hubA.store.db.run(
      "INSERT INTO dispatch_tickets(id,dispatcher_bot_id,conversation_id,request_id,title,request,status,paused,attempts_json,result,host_id,host_name,host_selection_reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ["tk_done1", "disp_a", dispConv.id, "req_done1", "性能基准测试", "run bench", "needs_review", 0, JSON.stringify([{ id: "ta_1", botId: "claude_c", engine: "claude", model: "", effort: "", conversationId: "rc_1", inputMessageId: "rm_1", hostId: idC, hostName: "Studio Idle", hostSelectionReason: "least_busy", remoteTicketId: "rtk_1", remoteConversationId: "rc_1", remoteMessageId: "rm_1", startedAt: now - 60_000, endedAt: now - 30_000, outcome: "completed" }]), "Studio Idle 已完成基准测试：全部通过。", idC, "Studio Idle", "least_busy", now - 60_000, now - 30_000],
    );

    // Deterministic telemetry for the 3 Hosts in the browser: A busy, B idle (will be set to less_often), C idle.
    await page.route("**/api/host-balance-resources", async route => {
      const reqUrl = route.request().url();
      const body = reqUrl.startsWith(hubA.url)
        ? makeResources(86, 82, 3, 1)
        : reqUrl.startsWith(hubB.url)
          ? makeResources(14, 32, 0, 0)
          : makeResources(11, 28, 0, 0);
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });

    // Mock dispatch-nodes & redirect for the 3-host UI check on Hub A's ticket card.
    let currentQueuedHostId = idC;
    let currentQueuedHostName = "Studio Idle";
    let currentQueuedReason = "least_busy";
    await page.route("**/api/bots/disp_a/dispatch-nodes*", async route => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ownHostId: idA,
          settings: defaultDispatcherSettings(),
          nodes: [
            { hostId: idA, hostName: "MacBook Busy", local: true, enabled: true, online: true, authorized: true, preference: "normal", maxConcurrent: 2, activeOnNode: 1, latencyMs: 0, load: { hostId: idA, hostName: "MacBook Busy", online: true, authorized: true, activeTurns: 2, activeTickets: 1, engines: [], observedAt: Date.now() }, eligible: true, score: 10 },
            { hostId: idB, hostName: "Workstation LessOften", local: false, enabled: true, online: true, authorized: true, preference: "less_often", maxConcurrent: 2, activeOnNode: 0, latencyMs: 14, load: { hostId: idB, hostName: "Workstation LessOften", online: true, authorized: true, activeTurns: 0, activeTickets: 0, engines: [], observedAt: Date.now() }, eligible: true, score: 20 },
            { hostId: idC, hostName: "Studio Idle", local: false, enabled: true, online: true, authorized: true, preference: "normal", maxConcurrent: 2, activeOnNode: 0, latencyMs: 12, load: { hostId: idC, hostName: "Studio Idle", online: true, authorized: true, activeTurns: 0, activeTickets: 0, engines: [], observedAt: Date.now() }, eligible: true, score: 50 },
          ],
        }),
      });
    });
    await page.route("**/api/bots/disp_a/tickets/redirect*", async route => {
      const body = JSON.parse(route.request().postData() ?? "{}") as { ticketId: string; hostId: string };
      if (body.hostId === idB) {
        currentQueuedHostId = idB;
        currentQueuedHostName = "Workstation LessOften";
        currentQueuedReason = "manual";
      } else {
        currentQueuedHostId = idC;
        currentQueuedHostName = "Studio Idle";
        currentQueuedReason = "least_busy";
      }
      await hubA.store.db.run(
        "UPDATE dispatch_tickets SET host_id=?, host_name=?, host_selection_reason=?, updated_at=? WHERE id=?",
        [currentQueuedHostId, currentQueuedHostName, currentQueuedReason, Date.now(), body.ticketId],
      );
      const updated = await hubA.dispatch.show(owner, body.ticketId);
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(updated) });
    });

    // Pair all 3 real Hubs!
    await pairHost(page, hubA, "MacBook Busy", false);
    await pairHost(page, hubB, "Workstation LessOften", true);
    await pairHost(page, hubC, "Studio Idle", true);

    // 1. Settings -> Network -> Load Balancing (zh): enable default auto-select & set Workstation LessOften to "少用".
    await openSettingsSection(page, "network", "zh");
    const lbSection = page.locator("section.lb-settings");
    await expect(lbSection).toBeVisible();
    await lbSection.getByRole("switch").click();
    await expect(lbSection.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    await lbSection.getByLabel("Workstation LessOften 的负载均衡偏好").selectOption("less_often");
    await expect(lbSection).toContainText("CPU 86%");
    await maybeShot(page, "desktop-zh-settings.png");
    await closeSettings(page);

    // 2. New Conversation (AutoHostDialog, zh): picks Studio Idle with visible "最空闲" reason pill!
    await page.locator(".host-workspace:not([hidden]) .sidebar-create-trigger").click();
    await page.getByRole("group", { name: "新建" }).getByRole("button", { name: "新建对话", exact: true }).click();
    const autoDialog = page.locator("dialog.lb-create-dialog[open]");
    await expect(autoDialog).toBeVisible();
    await expect(autoDialog.locator(".lb-result-host")).toContainText("Studio Idle");
    await expect(autoDialog.locator(".lb-selection-reason")).toHaveText("最空闲");
    await maybeShot(page, "desktop-zh-autohost.png");
    await autoDialog.getByRole("button", { name: "在选定主机创建对话" }).click();
    await expect(autoDialog).toHaveCount(0);

    // 3. Task Dispatch card on MacBook Busy: shows chosen Host + reason ("最空闲") + pre-start redirect ("切换主机" -> Workstation LessOften -> "手动指定")!
    await page.getByRole("button", { name: /跨机派活对话/ }).first().click();
    const ticketTrigger = page.locator(".dispatch-tickets-trigger");
    await expect(ticketTrigger).toBeVisible();
    await ticketTrigger.click();
    const queuedCard = page.locator('.dispatch-ticket[data-ticket-id="tk_q1"]');
    await expect(queuedCard).toBeVisible();
    await expect(queuedCard.locator(".dispatch-ticket-reason")).toHaveText("最空闲");
    const doneCard = page.locator('.dispatch-ticket[data-ticket-id="tk_done1"]');
    await expect(doneCard).toContainText("Studio Idle 已完成基准测试：全部通过。");
    await queuedCard.getByRole("button", { name: "切换主机", exact: true }).click();
    const redirectBox = queuedCard.locator(".dispatch-ticket-redirect");
    await expect(redirectBox).toBeVisible();
    await maybeShot(page, "desktop-zh-dispatch-redirect.png");
    await redirectBox.getByRole("button", { name: /Workstation LessOften/ }).click();
    await expect(queuedCard.locator(".dispatch-ticket-reason")).toHaveText("手动指定");

    // 4. Switch to English and verify Settings + AutoHostDialog + Task Card!
    await switchLocale(page, "en", false);
    await openSettingsSection(page, "network", "en");
    await expect(page.locator("section.lb-settings")).toBeVisible();
    await maybeShot(page, "desktop-en-settings.png");
    await page.getByRole("button", { name: "Close settings", exact: true }).click();

    await page.locator(".host-workspace:not([hidden]) .sidebar-create-trigger").click();
    await page.getByRole("group", { name: "New" }).getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(autoDialog).toBeVisible();
    await expect(autoDialog.locator(".lb-result-host")).toContainText("Studio Idle");
    await expect(autoDialog.locator(".lb-selection-reason")).toHaveText("Least busy");
    await maybeShot(page, "desktop-en-autohost.png");
    await page.keyboard.press("Escape");
  } finally {
    await context.close();
    await Promise.allSettled([hubA.close(), hubB.close(), hubC.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("390x844 phone load balancing settings and AutoHostDialog in Chinese and English (#88)", async ({ browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lb-e2e-phone-"));
  const hubA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: clientDir() });
  const hubB = await HubServer.start({ stateDir: path.join(root, "b"), origins: [hubA.url] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();

  try {
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('claude_a','Claude Busy','x','claude',1)");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('claude_b','Claude Idle','x','claude',1)");
    await page.route("**/api/host-balance-resources", async route => {
      const isA = route.request().url().startsWith(hubA.url);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(isA ? makeResources(84, 80, 2, 0) : makeResources(10, 26, 0, 0)),
      });
    });

    await pairHost(page, hubA, "MacBook Busy", false, true);
    await pairHost(page, hubB, "Studio Idle", true, true);

    // Phone Chinese: Settings -> Network -> Load Balancing
    await openSettingsSection(page, "network", "zh");
    const lbSection = page.locator("section.lb-settings");
    await expect(lbSection).toBeVisible();
    await lbSection.getByRole("switch").click();
    await maybeShot(page, "phone-zh-settings.png");
    await page.getByRole("button", { name: "返回设置分类", exact: true }).click();
    await closeSettings(page);

    // Phone Chinese: switch to Chats tab, then open New -> New conversation -> AutoHostDialog
    const activeWorkspace = page.locator(".host-workspace:not([hidden])");
    await activeWorkspace.locator(".mh-tabbar .mh-tab").first().click();
    await activeWorkspace.locator(".mh-create button[aria-label='新建']").click();
    await page.locator(".mh-create-menu").getByRole("menuitem", { name: "新建对话", exact: true }).click();
    const autoDialog = page.locator("dialog.lb-create-dialog[open]");
    await expect(autoDialog).toBeVisible();
    await expect(autoDialog.locator(".lb-result-host")).toContainText("Studio Idle");
    await expect(autoDialog.locator(".lb-selection-reason")).toHaveText("最空闲");
    await maybeShot(page, "phone-zh-autohost.png");
    await autoDialog.getByRole("button", { name: "关闭新建对话", exact: true }).click();

    // Switch to English on Phone
    await switchLocale(page, "en", true);
    await openSettingsSection(page, "network", "en", true);
    await expect(page.locator("section.lb-settings")).toBeVisible();
    await maybeShot(page, "phone-en-settings.png");
    await page.getByRole("button", { name: "Back to settings categories", exact: true }).click();
    await page.getByRole("button", { name: "Close settings", exact: true }).click();

    await activeWorkspace.locator(".mh-tabbar .mh-tab").first().click();
    await activeWorkspace.locator(".mh-create button[aria-label='New']").click();
    await page.locator(".mh-create-menu").getByRole("menuitem", { name: "New conversation", exact: true }).click();
    await expect(autoDialog).toBeVisible();
    await expect(autoDialog.locator(".lb-result-host")).toContainText("Studio Idle");
    await expect(autoDialog.locator(".lb-selection-reason")).toHaveText("Least busy");
    await maybeShot(page, "phone-en-autohost.png");
  } finally {
    await context.close();
    await Promise.allSettled([hubA.close(), hubB.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
