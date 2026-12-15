import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { mobileHome, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

const firstTitle = "示例对话一";
const secondTitle = "示例对话二";
const draft = "保留这份未发送的草稿";
const workspaceKey = "tarobird.workspaceRailOpen";

const layout = test.extend<{ hub: HubServer }>({
  hub: async ({}, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "workspace-navigation-"));
    const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
    try {
      await hub.profile.update({ name: "Example Host", revision: 0 });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('example','示例助手','fixture')");
      await hub.store.createConversation("owner", ["example"], firstTitle, "example-first");
      await hub.store.createConversation("owner", ["example"], secondTitle, "example-second");
      await use(hub);
    } finally {
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  },
});

layout.use({ serviceWorkers: "block", reducedMotion: "reduce" });
layout.beforeEach(async ({ page, hub }) => {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByLabel("设备名称", { exact: true }).fill("Example Browser");
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
  await showDisconnectedBots(page);
});

function workspaceUI(page: Page) {
  const sidebar = page.locator(".app-shell > .sidebar");
  return {
    sidebar,
    row: (title: string) => sidebar.locator(".conversation-row").filter({ has: page.getByText(title, { exact: true }) }),
    chat: (title: string) => page.getByRole("heading", { name: title, level: 1, exact: true }),
    button: (name: string) => page.getByRole("button", { name, exact: true }),
    rail: page.getByRole("complementary", { name: "会话工作区", exact: true }),
    composer: page.getByRole("textbox", { name: "消息", exact: true }),
  };
}

async function insideSafeArea(button: Locator, bounds: { left?: number; top: number; right: number }) {
  await button.tap({ trial: true });
  const box = (await button.boundingBox())!;
  expect.soft(box.x, "the hit target clears the left inset").toBeGreaterThanOrEqual(bounds.left ?? 0);
  expect.soft(box.y, "the hit target clears the top inset").toBeGreaterThanOrEqual(bounds.top);
  expect.soft(box.x + box.width, "the hit target clears the right inset").toBeLessThanOrEqual(bounds.right);
}

layout.describe("touch Workspace navigation", () => {
  layout.use({ hasTouch: true, isMobile: true, viewport: { width: 1101, height: 640 } });

  layout("restored Workspace leaves a direct way back to the conversation list", async ({ page, context, hub }) => {
    const ui = workspaceUI(page);
    await page.setViewportSize({ width: 1360, height: 720 });
    await expect.poll(() => page.evaluate(() => matchMedia("(hover: none) and (pointer: coarse)").matches)).toBe(true);
    await ui.row(firstTitle).tap();
    await ui.composer.fill(draft);
    await ui.button("会话工作区").tap();
    await expect(ui.rail.getByRole("tab", { name: "总览", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(ui.sidebar).toBeVisible();
    await page.setViewportSize({ width: 1101, height: 640 });
    await expect(ui.sidebar).toBeVisible();
    await page.setViewportSize({ width: 1100, height: 640 });
    await expect(ui.sidebar).toBeHidden();
    await expect(ui.button("会话工作区")).toHaveAttribute("aria-expanded", "true");

    // Rotate through the last compact width, and use the real mobile list.
    await page.setViewportSize({ width: 760, height: 1100 });
    await expect(ui.rail).toHaveCount(0);
    await ui.button("打开会话列表").tap();
    const inbox = mobileHome(page);
    await inbox.locator(".mh-row").filter({ has: page.getByText(secondTitle, { exact: true }) }).tap();
    await expect(ui.chat(secondTitle)).toBeVisible();
    await ui.button("打开会话列表").tap();
    await inbox.locator(".mh-row").filter({ has: page.getByText(firstTitle, { exact: true }) }).tap();
    await expect(ui.composer).toHaveValue(draft);
    await page.setViewportSize({ width: 761, height: 640 });
    await expect(ui.rail).toBeVisible();
    await expect(ui.sidebar).toBeHidden();

    // Reopen the same origin in the same browser context, with no state injection.
    const reopened = await context.newPage();
    await reopened.setViewportSize({ width: 761, height: 640 });
    await page.close();
    await reopened.goto(hub.url);
    const restored = workspaceUI(reopened);
    await expect(restored.chat(firstTitle)).toBeVisible();
    await expect(restored.composer).toHaveValue(draft);
    await expect(restored.rail).toBeVisible();
    await expect(restored.sidebar).toBeHidden();

    const expand = restored.button("展开侧栏");
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    await expand.tap();
    await expect(restored.rail).toHaveCount(0);
    await expect(restored.sidebar).toBeVisible();
    await expect(restored.button("收起侧栏")).toHaveAttribute("aria-expanded", "true");
    await expect(restored.composer).toHaveValue(draft);
    await restored.row(secondTitle).tap();
    await expect(restored.chat(secondTitle)).toBeVisible();
    await restored.row(firstTitle).tap();
    await expect(restored.composer).toHaveValue(draft);
    await reopened.reload();
    await expect(restored.chat(firstTitle)).toBeVisible();
    await expect(restored.composer).toHaveValue(draft);
    await expect(restored.button("会话工作区")).toHaveAttribute("aria-expanded", "false");
    await expect(restored.sidebar).toBeVisible();
  });

  layout("Workspace refresh and the chat toggle stay in the safe rectangle", async ({ page }) => {
    await page.setViewportSize({ width: 961, height: 640 });
    await page.evaluate(() => {
      const style = document.documentElement.style;
      style.setProperty("--safe-area-inset-top", "32px");
      style.setProperty("--safe-area-inset-right", "44px");
      style.setProperty("--safe-area-inset-left", "44px");
    });
    await page.locator(".conversation-row").filter({ has: page.getByText(firstTitle, { exact: true }) }).tap();
    const sidebar = page.locator(".app-shell > .sidebar");
    const toggle = page.getByRole("button", { name: "会话工作区", exact: true });
    const header = page.locator(".workspace-rail-header");
    const refresh = header.getByRole("button", { name: "刷新工作区", exact: true });

    await toggle.tap();
    await expect(sidebar).toBeHidden();
    await insideSafeArea(toggle, { top: 32, right: 961 - 44 });
    await toggle.tap();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(sidebar).toBeVisible();
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), workspaceKey)).toBe("0");

    // Keep refresh next to the heading on both sides of the 960px breakpoint.
    for (const width of [961, 960, 844]) {
      await page.setViewportSize({ width, height: width === 844 ? 390 : 640 });
      await toggle.tap();
      await expect(header.getByRole("button")).toHaveCount(1);
      await insideSafeArea(refresh, { top: 32, right: width - 44 });
      const title = (await header.getByRole("heading").boundingBox())!;
      const icon = (await refresh.boundingBox())!;
      expect(icon.x - title.x - title.width).toBeGreaterThanOrEqual(0);
      expect(icon.x - title.x - title.width).toBeLessThanOrEqual(8);
      await refresh.tap();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await insideSafeArea(toggle, { top: 32, right: width - 44 });
      await toggle.tap();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(sidebar).toBeVisible();
    }
    await toggle.tap();
    const expand = page.getByRole("button", { name: "展开侧栏", exact: true });
    await insideSafeArea(expand, { left: 44, top: 32, right: 844 - 44 });
    await expand.tap();
    await expect(sidebar).toBeVisible();

    // Android native-owned insets are zero for the web layout even if CSS has stale values.
    await page.evaluate(() => { document.documentElement.dataset.nativeInsets = "android"; });
    await toggle.tap();
    const rail = page.getByRole("complementary", { name: "会话工作区", exact: true });
    await expect(rail).toHaveCSS("padding-top", "0px");
    await expect(rail).toHaveCSS("padding-right", "0px");
    await toggle.tap();
    await expect(sidebar).toBeVisible();
  });
});

layout("desktop mouse keeps both columns above 1100px and can recover a manually collapsed list below it", async ({ page }) => {
  const sidebar = page.locator(".app-shell > .sidebar");
  const toggle = page.getByRole("button", { name: "会话工作区", exact: true });
  const collapse = page.getByRole("button", { name: "收起侧栏", exact: true });
  const expand = page.getByRole("button", { name: "展开侧栏", exact: true });
  await page.setViewportSize({ width: 1101, height: 720 });
  await toggle.click();
  await expect(sidebar).toBeVisible();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(collapse.locator("svg")).toHaveCSS("width", "16px");
  await expect(collapse.locator("svg path[fill=currentColor]")).toHaveCount(1);
  await collapse.click();
  await expect(sidebar).toBeHidden();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(expand.locator("svg rect")).toBeVisible();
  await expect(expand.locator("svg path[fill=currentColor]")).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.setViewportSize({ width: 1100, height: 720 });
  await expand.click({ timeout: 4_000 });
  await expect(collapse.locator("svg path[fill=currentColor]")).toHaveCount(1);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(sidebar).toBeVisible();
  await sidebar.locator(".conversation-row").filter({ has: page.getByText(secondTitle, { exact: true }) }).click();
  await expect(page.getByRole("heading", { name: secondTitle, level: 1, exact: true })).toBeVisible();
});
