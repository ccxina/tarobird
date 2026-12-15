import { test, expect } from "@playwright/test";
import type { ViteDevServer } from "vite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "./fixtures/vite.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openWorkspacePage, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

const SHOTS_DIR = process.env.TARO_753A_SHOTS_DIR;

test.describe("Linux Phase 1 UI gaps (#753)", () => {
  let server: ViteDevServer;
  test.beforeAll(async () => {
    server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
  });
  test.afterAll(async () => {
    await server?.close();
  });

  test("Linux remote screen viewer hides the Windows-only Ctrl+Alt+Del / Win+L hint while Windows keeps it", async ({ page }) => {
    if (SHOTS_DIR) await mkdir(SHOTS_DIR, { recursive: true });

    // Linux desktop viewer (`?shell=linux`) must NOT display the Windows-only hint.
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/remote-screen.html?shell=linux");
    await page.getByRole("button", { name: "连接屏幕", exact: true }).click();
    await expect(page.getByRole("button", { name: "开始控制", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "屏幕更多操作", exact: true }).click();
    await page.getByText("查看全屏快捷键映射", { exact: true }).click();
    await expect(page.locator(".screen-shortcut-mapping")).toBeVisible();
    await expect(page.locator(".screen-shortcut-mapping")).toContainText("Ctrl+Alt+Shift+Esc");
    await expect(page.locator(".screen-shortcut-mapping")).not.toContainText("Ctrl+Alt+Del");
    await expect(page.locator(".screen-shortcut-mapping")).not.toContainText("Win+L");
    if (SHOTS_DIR) {
      await page.screenshot({ path: path.join(SHOTS_DIR, "remote-screen-linux-zh.png") });
    }

    // Windows desktop viewer (`?shell=win32`) keeps the Windows-only hint.
    await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/remote-screen.html?shell=win32");
    await page.getByRole("button", { name: "连接屏幕", exact: true }).click();
    await expect(page.getByRole("button", { name: "开始控制", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "屏幕更多操作", exact: true }).click();
    await page.getByText("查看全屏快捷键映射", { exact: true }).click();
    await expect(page.locator(".screen-shortcut-mapping")).toContainText("Ctrl+Alt+Del 与 Win+L 由 Windows 保留在本地。");
  });

  test("EngineSettings clearly distinguishes platform-unsupported engines on desktop and phone (zh/en)", async ({ page }) => {
    if (SHOTS_DIR) await mkdir(SHOTS_DIR, { recursive: true });
    const root = await mkdtemp(path.join(os.tmpdir(), "linux-engine-ui-"));
    const hub = await HubServer.start({
      stateDir: root,
      clientDir: path.resolve("dist"),
      managedBots: { entrypoint: path.resolve("../dist/src/index.js"), env: { HOME: root, PATH: root, TAROBOT_MODEL_DISCOVERY: "0" } },
    });
    try {
      await hub.profile.update({ name: "Linux host", revision: (await hub.profile.read()).revision });
      // Intercept /api/settings/engines to mark one engine as platformUnsupported on a simulated Linux host.
      await page.route("**/api/settings/engines*", async route => {
        const res = await route.fetch();
        const json = await res.json();
        json.platform = "linux";
        json.engines = json.engines.map((engine: { id: string }) =>
          engine.id === "antigravity"
            ? { ...engine, available: false, executable: null, platformUnsupported: true }
            : engine,
        );
        await route.fulfill({ response: res, json });
      });

      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(hub.url);
      await preparePairing(page, hub);
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
      await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
      await waitForClientOnline(page);

      const openEngines = async (locale: "zh" | "en") => {
        await openWorkspacePage(page, locale === "zh" ? "设置" : "Settings");
        await page.getByRole("navigation", { name: locale === "zh" ? "设置分类" : "Settings categories" })
          .getByRole("button", { name: locale === "zh" ? /^引擎程序/ : /^Engine programs/ })
          .click();
      };

      // Desktop zh
      await openEngines("zh");
      const card = page.locator(".engine-settings:visible").getByRole("region", { name: "Antigravity", exact: true });
      await expect(card).toContainText("当前系统暂不支持");
      await expect(card).toContainText("此引擎暂不支持在当前主机系统上运行。");
      await expect(card).not.toContainText("未检测到 CLI");
      await expect(card.getByRole("button", { name: "指定路径", exact: true })).toHaveCount(0);
      await card.scrollIntoViewIfNeeded();
      if (SHOTS_DIR) await page.screenshot({ path: path.join(SHOTS_DIR, "desktop-zh.png") });

      // Phone zh
      await page.setViewportSize({ width: 390, height: 844 });
      await card.scrollIntoViewIfNeeded();
      await expect(card).toContainText("当前系统暂不支持");
      if (SHOTS_DIR) await page.screenshot({ path: path.join(SHOTS_DIR, "phone-zh.png") });

      // Switch to English
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^通用/ }).click();
      await page.locator("#language").selectOption("en");
      await page.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: /^Engine programs/ }).click();
      await expect(card).toContainText("Unsupported on this OS");
      await expect(card).toContainText("This engine is not supported on the current Host operating system.");
      await expect(card).not.toContainText("CLI not detected");
      await card.scrollIntoViewIfNeeded();
      if (SHOTS_DIR) await page.screenshot({ path: path.join(SHOTS_DIR, "desktop-en.png") });

      // Phone en
      await page.setViewportSize({ width: 390, height: 844 });
      await card.scrollIntoViewIfNeeded();
      await expect(card).toContainText("Unsupported on this OS");
      if (SHOTS_DIR) await page.screenshot({ path: path.join(SHOTS_DIR, "phone-en.png") });
    } finally {
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
