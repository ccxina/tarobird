import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { createServer } from "./fixtures/vite.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { mobileHome, openMobileHome, openWorkspacePage, selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block", hasTouch: true });

async function enableWorkspaceFiles(root: string, hub: HubServer, botId: string) {
  const workspaceDir = path.join(root, "workspace");
  const botStateDir = path.join(root, "bots", botId);
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(botStateDir, { recursive: true });
  await writeFile(path.join(workspaceDir, "README.md"), "# Example workspace\n");
  await writeFile(path.join(botStateDir, "config.json"), JSON.stringify({ workspacePath: workspaceDir }));
  (hub as unknown as { botManager: unknown }).botManager = {
    owns: async (id: string) => id === botId,
    beginShutdown: () => {},
    close: async () => {},
    shutdownComplete: true,
  };
}

async function assertPhoneHeaderUncrowded(page: Page) {
  const header = page.locator(".host-workspace:not([hidden]) .conversation-header");
  const metrics = await header.evaluate((node) => {
    const headerRect = node.getBoundingClientRect();
    const titleSpan = node.querySelector<HTMLElement>(".chat-identity > span[title]");
    const buttons = [...node.querySelectorAll<HTMLButtonElement>("button")].filter((button) => {
      const style = getComputedStyle(button);
      const rect = button.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    });
    const rects = buttons.map((button) => {
      const rect = button.getBoundingClientRect();
      return {
        label: button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "",
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    });
    let overlap = false;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!, b = rects[j]!;
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
          && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
          overlap = true;
        }
      }
    }
    return {
      horizontalOverflow: node.scrollWidth - node.clientWidth,
      docOverflow: document.documentElement.scrollWidth - innerWidth,
      titleWidth: titleSpan?.clientWidth ?? 0,
      titleMinWidth: titleSpan ? Math.min(60, titleSpan.scrollWidth) : 60,
      allWithinHeader: rects.every((rect) => rect.left >= headerRect.left - 1 && rect.right <= headerRect.right + 1),
      allTouchSized: rects.every((rect) => rect.width >= 44 && rect.height >= 44),
      overlap,
      labels: rects.map((rect) => rect.label),
    };
  });
  expect(metrics.horizontalOverflow).toBeLessThanOrEqual(1);
  expect(metrics.docOverflow).toBeLessThanOrEqual(1);
  expect(metrics.titleWidth).toBeGreaterThanOrEqual(metrics.titleMinWidth);
  expect(metrics.allWithinHeader).toBe(true);
  expect(metrics.allTouchSized).toBe(true);
  expect(metrics.overlap).toBe(false);
}

for (const width of [390, 950]) test(`native phone uses More while keeping wide/ADHD layouts unchanged (${width})`, async ({ page }, info) => {
  await mkdir(path.resolve("../lab"), { recursive: true });
  const root = await mkdtemp(path.resolve("../lab/screen-mobile-entry-"));
  // Only select the native presentation branch and visible lifecycle. Pairing,
  // connection, App menus and settings use the real synthetic Hub. This test
  // never opens a screen socket; native networking is covered separately.
  const vite = await createServer({ plugins: [{ name: "screen-mobile-entry", enforce: "pre", transform(code, id) {
    if (id.endsWith("/src/mobile-screen-viewer-transport.ts")) return code.replace('() => !isDesktop() && ["ios", "android"].includes(Capacitor.getPlatform())', '() => true');
    if (id.endsWith("/src/use-screen-mobile-lifecycle.ts")) return 'export function useScreenMobileLifecycle(_mobile,visible){return visible;}';
  } }], server: { host: "127.0.0.1", port: 0 } });
  await vite.listen(); const url = vite.resolvedUrls!.local[0]!;
  const hub = await HubServer.start({ stateDir: root, origins: [new URL(url).origin] });
  try {
    await enableWorkspaceFiles(root, hub, "screen-fixture");
    await page.setViewportSize({ width, height: 844 });
    await hub.profile.update({ name: "示例主机", revision: (await hub.profile.read()).revision });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('screen-fixture','示例助手','fixture')");
    const chat = await hub.store.createConversation("owner", ["screen-fixture"], "屏幕入口检查", "direct");
    await page.goto(url); await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url); await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click(); await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page); await showDisconnectedBots(page); await selectConversation(page, chat.title);
    const header = page.locator(".host-workspace:not([hidden]) .conversation-header");
    if (width <= 760) {
      await expect(header.locator(".screen-trigger")).toHaveCount(0);
      await expect(header.locator(".workbench-trigger")).toHaveCount(0);
      await expect(header.locator(".files-trigger")).toHaveCount(0);
      await expect(header.getByRole("button", { name: "文件", exact: true })).toHaveCount(0);
      await assertPhoneHeaderUncrowded(page);
      const more = header.getByRole("button", { name: "更多聊天操作", exact: true });
      const moreDialog = page.getByRole("dialog", { name: "聊天操作", exact: true });
      await more.click();
      const entry = moreDialog.getByRole("button", { name: "查看屏幕", exact: true });
      await expect(entry).toHaveCount(1);
      await expect(entry.locator("svg").first()).toHaveAttribute("width", "20");
      await expect(entry.locator("svg path[fill=currentColor]")).toHaveCount(1);
      // A resize across the phone breakpoint must not remove actions from an open sheet.
      await page.setViewportSize({ width: 844, height: width });
      await expect(moreDialog.getByRole("button", { name: "屏幕控制设置", exact: true })).toBeVisible();
      await expect(entry).toBeVisible();
      await page.setViewportSize({ width, height: 844 });
      await expect.poll(async () => (await entry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await entry.click();
      await expect(moreDialog).toBeHidden();
      await expect(page.getByRole("complementary", { name: "远程屏幕", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "断开并关闭屏幕", exact: true }).click();
      await expect(page.getByRole("complementary", { name: "远程屏幕", exact: true })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: chat.title, exact: true, level: 1 })).toBeVisible();

      await expect(more).toBeFocused();
      await more.click();
      const wbEntry = moreDialog.getByRole("button", { name: "工作台", exact: true });
      await expect(wbEntry).toBeVisible();
      await expect.poll(async () => (await wbEntry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await wbEntry.evaluate((node) => node.nextElementSibling?.textContent?.trim())).toBe("查看屏幕");
      await page.screenshot({ path: info.outputPath("ordinary-menu.png") });
      await wbEntry.click();
      const wbPanel = page.getByRole("complementary", { name: "工作台", exact: true });
      await expect(wbPanel).toBeVisible();
      await wbPanel.getByRole("button", { name: "返回聊天", exact: true }).click();
      await expect(wbPanel).toBeHidden();
      await expect(page.getByRole("heading", { name: chat.title, exact: true, level: 1 })).toBeVisible();
    } else {
      // Wide / tablet layout: the side panel stays in the header, View screen stays in More.
      await expect(header.locator(".screen-trigger")).toHaveCount(0);
      await expect(header.locator(".side-panel-trigger")).toHaveCount(1);
      await page.getByRole("button", { name: "更多聊天操作", exact: true }).filter({ visible: true }).click();
      const entry = page.getByRole("button", { name: "查看屏幕", exact: true }); await expect(entry).toBeVisible(); await expect.poll(async () => (await entry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expect(page.locator(".chat-menu").getByRole("button", { name: "工作台", exact: true })).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("ordinary-menu.png") }); await entry.click();
      await expect(page.getByRole("complementary", { name: "远程屏幕", exact: true })).toBeVisible(); await page.getByRole("button", { name: "断开并关闭屏幕", exact: true }).click();
    }
    if (width <= 760) {
      await page.getByRole("button", { name: "更多聊天操作", exact: true }).filter({ visible: true }).click();
      await page.getByRole("button", { name: "打开连接设置", exact: true }).filter({ visible: true }).click();
    } else await openWorkspacePage(page, "连接状态与线路"); // Online, the desktop header keeps the pill out of the way.
    // The connection page keeps one row to Screen control, now its own page.
    const settings = page.getByRole("dialog", { name: "连接状态与线路", exact: true }); await expect(settings.locator(".screen-settings")).toHaveCount(0);
    await settings.getByRole("button", { name: /^屏幕控制设置/ }).click();
    const screen = page.getByRole("dialog", { name: "屏幕控制设置", exact: true }); await expect(screen.locator(".screen-settings")).toBeVisible(); await expect(screen.getByRole("button", { name: "查看屏幕", exact: true })).toBeVisible();
    await page.keyboard.press("Escape"); await expect(screen).toBeHidden(); await page.keyboard.press("Escape"); await expect(settings).toBeHidden();
    // The chat menu also opens Screen control settings directly.
    await page.getByRole("button", { name: "更多聊天操作", exact: true }).filter({ visible: true }).click();
    const direct = page.getByRole("button", { name: "屏幕控制设置", exact: true }).filter({ visible: true }); await expect(direct).toBeVisible(); await expect.poll(async () => (await direct.boundingBox())!.height).toBeGreaterThanOrEqual(44); await direct.click();
    await expect(screen.locator(".screen-settings")).toBeVisible(); await page.keyboard.press("Escape"); await expect(screen).toBeHidden();
    if (width <= 760) {
      // "Me" lists Screen control right after Connection status and routes, for the selected computer.
      await openMobileHome(page); await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
      const cell = mobileHome(page).getByRole("button", { name: "屏幕控制设置", exact: true }); await expect(cell).toBeVisible();
      expect(await cell.evaluate(node => node.closest("li")?.previousElementSibling?.querySelector("button")?.getAttribute("aria-label"))).toBe("连接状态与线路");
      await page.screenshot({ path: info.outputPath("me-screen-control.png") });
      await cell.click(); const own = page.getByRole("dialog", { name: "屏幕控制设置", exact: true }); await expect(own.locator(".screen-settings")).toBeVisible();
      await page.getByRole("button", { name: "关闭屏幕控制设置", exact: true }).click(); await expect(own).toHaveCount(0); await expect(cell).toBeFocused();
      await expect(page.getByRole("button", { name: "打开 ADHD 模式", exact: true })).toHaveCount(0); return;
    }
    await openWorkspacePage(page, "打开 ADHD 模式"); await page.getByRole("checkbox", { name: new RegExp(`^加入面板：.*${chat.title}$`) }).check();
    const card = page.locator(".adhd-card"); await expect(card).toHaveCount(1);
    await expect(card.locator(".screen-trigger,.screen-mobile-entry,.workbench-trigger")).toHaveCount(0);
    const more = card.getByRole("button", { name: "更多聊天操作", exact: true });
    if (await more.isVisible()) { await more.click(); await expect(page.getByRole("button", { name: "查看屏幕", exact: true }).filter({ visible: true })).toHaveCount(0); await expect(page.getByRole("button", { name: "屏幕控制设置", exact: true }).filter({ visible: true })).toHaveCount(0); }
    await page.screenshot({ path: info.outputPath("adhd-menu.png") });
  } finally { await page.close(); await hub.close(); await vite.close(); await rm(root, { recursive: true, force: true }); }
});

for (const platform of ["ios", "android"] as const) test(`portrait ${platform}: More keeps both tools, return-to-chat and narrow 320px/390px headers in zh & en`, async ({ page }, info) => {
  await mkdir(path.resolve("../lab"), { recursive: true });
  const root = await mkdtemp(path.resolve(`../lab/screen-swap-${platform}-`));
  const vite = await createServer({ plugins: [{ name: `screen-swap-${platform}`, enforce: "pre", transform(code, id) {
    if (id.endsWith("/src/mobile-screen-viewer-transport.ts")) return code.replace('() => !isDesktop() && ["ios", "android"].includes(Capacitor.getPlatform())', '() => true');
    if (id.endsWith("/src/use-screen-mobile-lifecycle.ts")) return 'export function useScreenMobileLifecycle(_mobile,visible){return visible;}';
    if (id.endsWith("/src/appearance.ts") || id.endsWith("/src/MobileViewport.tsx")) return code.replaceAll("Capacitor.getPlatform()", JSON.stringify(platform));
  } }], server: { host: "127.0.0.1", port: 0 } });
  await vite.listen(); const url = vite.resolvedUrls!.local[0]!;
  const hub = await HubServer.start({ stateDir: root, origins: [new URL(url).origin] });
  try {
    await enableWorkspaceFiles(root, hub, "screen-fixture");
    await hub.profile.update({ name: "示例主机", revision: (await hub.profile.read()).revision });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('screen-fixture','示例助手','fixture',1)");
    const activeChat = await hub.store.createConversation("owner", ["screen-fixture"], "移动快捷入口验收对话", "active_swap");
    const archivedChat = await hub.store.createConversation("owner", ["screen-fixture"], "已归档的旧对话", "archived_swap");
    await hub.store.updateConversation("owner", archivedChat.id, { archived: true });
    await hub.store.publishBotMessage("screen-fixture", { conversationId: activeChat.id, status: "complete", blocks: [{ type: "text", text: "可以在更多菜单中打开工作台或查看屏幕。" }] });

    await page.addInitScript((targetPlatform) => {
      document.documentElement.dataset.platform = targetPlatform;
      (window as unknown as { Capacitor?: { getPlatform: () => string } }).Capacitor = { getPlatform: () => targetPlatform };
    }, platform);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url);
    await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.platform)).toBe(platform);
    await selectConversation(page, activeChat.title);

    const header = page.locator(".host-workspace:not([hidden]) .conversation-header");
    const locales = [
      {
        code: "zh" as const,
        viewScreen: "查看屏幕",
        workbench: "工作台",
        screenControl: "屏幕控制设置",
        workspaceFiles: "工作区文件",
        filesShort: "文件",
        more: "更多聊天操作",
        chatActions: "聊天操作",
        remoteScreen: "远程屏幕",
        closeScreen: "断开并关闭屏幕",
        backToChat: "返回聊天",
        archivedMenu: "已归档对话",
        archivedDialog: "已归档对话",
        viewRecord: "查看记录",
      },
      {
        code: "en" as const,
        viewScreen: "View screen",
        workbench: "Workbench",
        screenControl: "Screen control",
        workspaceFiles: "Workspace files",
        filesShort: "Files",
        more: "More chat actions",
        chatActions: "Chat actions",
        remoteScreen: "Remote screen",
        closeScreen: "Disconnect and close screen",
        backToChat: "Back to chat",
        archivedMenu: "Archived chats",
        archivedDialog: "Archived chats",
        viewRecord: "View record",
        openList: "Open conversation list",
        mainNav: "Main navigation",
        messagesTab: /^(Chats|Messages?)/,
      },
    ];

    for (const loc of locales) {
      if (loc.code === "en") {
        await openMobileHome(page);
        await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
        await mobileHome(page).getByRole("button", { name: "设置", exact: true }).click();
        await page.getByRole("navigation", { name: "设置分类" }).locator('button[data-section="general"]').click();
        await page.locator("#language").selectOption("en");
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        await page.getByRole("button", { name: "Back to settings categories", exact: true }).click();
        await page.getByRole("button", { name: "Close settings", exact: true }).click();
        await mobileHome(page).getByRole("navigation", { name: loc.mainNav }).getByRole("button", { name: loc.messagesTab }).click();
        await mobileHome(page).locator(".mh-row").filter({ has: page.getByText(activeChat.title, { exact: true }) }).click();
        await expect(page.getByRole("heading", { name: activeChat.title, exact: true, level: 1 })).toBeVisible();
      }

      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: width === 320 ? 669 : 844 });
        await expect(header.locator(".screen-trigger")).toHaveCount(0);
        await expect(header.locator(".workbench-trigger")).toHaveCount(0);
        await expect(header.locator(".files-trigger")).toHaveCount(0);
        await expect(header.getByRole("button", { name: loc.filesShort, exact: true })).toHaveCount(0);
        await assertPhoneHeaderUncrowded(page);
        await page.screenshot({ path: info.outputPath(`${platform}-${loc.code}-${width}-header.png`), animations: "disabled" });

        const more = header.getByRole("button", { name: loc.more, exact: true });
        const dialog = page.getByRole("dialog", { name: loc.chatActions, exact: true });
        await more.click();
        const screenBtn = dialog.getByRole("button", { name: loc.viewScreen, exact: true });
        await expect(screenBtn).toHaveCount(1);
        await expect(screenBtn.locator("svg")).toHaveCount(2);
        expect(await screenBtn.evaluate(node => node.nextElementSibling?.textContent?.trim())).toBe(loc.screenControl);
        await screenBtn.click();
        await expect(dialog).toBeHidden();
        await expect(page.getByRole("complementary", { name: loc.remoteScreen, exact: true })).toBeVisible();
        await page.getByRole("button", { name: loc.closeScreen, exact: true }).click();
        await expect(page.getByRole("complementary", { name: loc.remoteScreen, exact: true })).toHaveCount(0);
        await expect(page.getByRole("heading", { name: activeChat.title, exact: true, level: 1 })).toBeVisible();

        await expect(more).toBeFocused();
        await more.click();
        const wbBtn = dialog.getByRole("button", { name: loc.workbench, exact: true });
        await expect(wbBtn).toBeVisible();
        await expect(wbBtn.locator("svg")).toHaveCount(2); // Monitor icon + ChevronRight
        expect(await wbBtn.evaluate((node) => ({
          prev: node.previousElementSibling?.textContent?.trim(),
          next: node.nextElementSibling?.textContent?.trim(),
        }))).toEqual({ prev: loc.workspaceFiles, next: loc.viewScreen });
        await wbBtn.scrollIntoViewIfNeeded();
        await page.screenshot({ path: info.outputPath(`${platform}-${loc.code}-${width}-more.png`), animations: "disabled" });
        await wbBtn.click();
        const wbPanel = page.getByRole("complementary", { name: loc.workbench, exact: true });
        await expect(wbPanel).toBeVisible();
        await wbPanel.getByRole("button", { name: loc.backToChat, exact: true }).click();
        await expect(wbPanel).toBeHidden();
        await expect(page.getByRole("heading", { name: activeChat.title, exact: true, level: 1 })).toBeVisible();
      }

      // Archived conversations omit Workbench but keep viewing and control settings.
      await page.setViewportSize({ width: 390, height: 844 });
      await header.getByRole("button", { name: loc.more, exact: true }).click();
      await page.getByRole("dialog", { name: loc.chatActions, exact: true }).getByRole("button", { name: new RegExp(`^${loc.archivedMenu}`) }).click();
      const archivedDialog = page.getByRole("dialog", { name: loc.archivedDialog, exact: true });
      await archivedDialog.getByRole("article", { name: archivedChat.title, exact: true }).getByRole("button", { name: loc.viewRecord, exact: true }).click();
      await expect(page.getByRole("heading", { name: archivedChat.title, exact: true, level: 1 })).toBeVisible();
      await expect(header.locator(".screen-trigger")).toHaveCount(0);
      await expect(header.locator(".workbench-trigger")).toHaveCount(0);
      await expect(header.locator(".files-trigger")).toHaveCount(0);
      await header.getByRole("button", { name: loc.more, exact: true }).click();
      const archivedMore = page.getByRole("dialog", { name: loc.chatActions, exact: true });
      await expect(archivedMore.getByRole("button", { name: loc.workbench, exact: true })).toHaveCount(0);
      await expect(archivedMore.getByRole("button", { name: loc.viewScreen, exact: true })).toBeVisible();
      await expect(archivedMore.getByRole("button", { name: loc.screenControl, exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(archivedMore).toBeHidden();
      // Return to active chat before switching locale.
      if (loc.code === "zh") {
        await openMobileHome(page);
        await selectConversation(page, activeChat.title);
      }
    }
  } finally { await page.close(); await hub.close(); await vite.close(); await rm(root, { recursive: true, force: true }); }
});

test("#742 desktop layout keeps Workbench, Files and Workspace unchanged in zh & en", async ({ page }, info) => {
  await mkdir(path.resolve("../lab"), { recursive: true });
  const root = await mkdtemp(path.resolve("../lab/screen-swap-desktop-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await enableWorkspaceFiles(root, hub, "screen-fixture");
    await hub.profile.update({ name: "macmini", revision: (await hub.profile.read()).revision });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('screen-fixture','示例助手','fixture',1)");
    const chat = await hub.store.createConversation("owner", ["screen-fixture"], "桌面布局保持不变", "desktop_unchanged");
    await hub.store.publishBotMessage("screen-fixture", { conversationId: chat.id, status: "complete", blocks: [{ type: "text", text: "桌面端顶栏保留侧边栏与工作区入口。" }] });

    await page.setViewportSize({ width: 1360, height: 900 });
    await page.goto(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    await selectConversation(page, chat.title);

    const header = page.locator(".host-workspace:not([hidden]) .conversation-header");
    for (const loc of [
      { code: "zh" as const, panel: "侧边栏", workspace: "会话工作区" },
      { code: "en" as const, panel: "Side panel", workspace: "Conversation Workspace" },
    ]) {
      if (loc.code === "en") {
        await openWorkspacePage(page, "设置");
        await page.getByRole("navigation", { name: "设置分类" }).locator('button[data-section="general"]').click();
        await page.locator("#language").selectOption("en");
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        const backCategories = page.getByRole("button", { name: "Back to settings categories", exact: true });
        if (await backCategories.isVisible()) await backCategories.click();
        await page.getByRole("button", { name: "Close settings", exact: true }).click();
      }
      await expect(header.locator(".header-action-group > .side-panel-trigger")).toHaveAccessibleName(loc.panel);
      await expect(header.locator(".header-action-group > .workspace-rail-trigger")).toHaveAccessibleName(loc.workspace);
      await expect(header.locator(".workbench-trigger, .files-trigger")).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`desktop-${loc.code}-1360.png`), animations: "disabled" });
    }
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
