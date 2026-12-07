import { test, expect } from "@playwright/test";
import type { ViteDevServer } from "vite";
import { createServer } from "./fixtures/vite.js";

let server: ViteDevServer;

test.beforeAll(async () => {
  const html = `<!doctype html><html><head><meta charset="utf-8"/></head><body>
    <div class="app-shell">
      <aside class="sidebar"><div id="sidebar-root"></div></aside>
      <main class="conversation-main">
        <div class="chat-stub">
          <textarea aria-label="聊天输入"></textarea>
          <button id="toggle-settings" type="button">切换设置</button>
          <button id="toggle-sidebar" type="button">切换侧栏</button>
        </div>
        <div id="settings-root"></div>
      </main>
      <div id="notice-root"></div>
    </div>
    <script type="module">
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { DesktopUpdates, DesktopUpdateSidebarStatus, DesktopUpdateNotice, startDesktopUpdateChecks } from '/src/DesktopUpdates.tsx';
      import { setLocale } from '/src/i18n.ts';
      import '/src/styles.css';
      import '/src/brand-theme.css';
      import '/src/hosts.css';

      const f = window.bgUpdateFixture;
      f.locale = setLocale;

      function Harness() {
        const [settingsOpen, setSettingsOpen] = useState(true);
        const [sidebarOpen, setSidebarOpen] = useState(true);
        f.setSettingsOpen = setSettingsOpen;
        f.setSidebarOpen = setSidebarOpen;
        return React.createElement(React.Fragment, null,
          sidebarOpen && React.createElement(DesktopUpdateSidebarStatus, { onOpenSettings: () => setSettingsOpen(true) }),
          settingsOpen && React.createElement('section', { className: 'settings-panel' }, React.createElement(DesktopUpdates)),
          React.createElement(DesktopUpdateNotice, { hasSidebarFooter: sidebarOpen, onOpenSettings: () => setSettingsOpen(true) }),
        );
      }

      createRoot(document.getElementById('settings-root')).render(React.createElement(Harness));
      f.stop = startDesktopUpdateChecks();
    </script>
  </body></html>`;
  server = await createServer({
    plugins: [{
      name: "bg-update-fixture",
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          if (req.url?.split("?")[0] !== "/__bg-updates") return next();
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(await vite.transformIndexHtml("/__bg-updates", html));
        });
      },
    }],
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
});

test.afterAll(async () => { await server?.close(); });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const browser = window as any;
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const f = browser.bgUpdateFixture = {
      calls: [] as { command: string; args: unknown }[],
      authenticated: true,
      staged: false,
      restarts: 0,
      emit(offerId: string, event: unknown) {
        for (const listener of listeners.get("github-update-progress") ?? []) listener({ offerId, event });
      },
      finishDownload: undefined as undefined | (() => void),
      failDownload: undefined as undefined | ((err: string) => void),
      finishInstall: undefined as undefined | (() => void),
      failInstall: undefined as undefined | ((err: string) => void),
    };
    browser.tarobotDesktop = {
      version: 1,
      engine: "electron",
      platform: "darwin",
      openSocket: async () => undefined,
      on(event: string, receive: (payload: unknown) => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(receive);
        listeners.set(event, set);
        return () => { set.delete(receive); };
      },
      invoke: async (command: string, args: any = {}) => {
        f.calls.push({ command, args });
        if (command === "github_update_info") {
          return {
            configured: true,
            version: "1.2.3",
            provider: "github",
            authenticated: f.authenticated,
            login: f.authenticated ? "lab-user" : undefined,
            ...(f.staged ? { staged: { offerId: "offer-1", version: "1.2.4", body: "Background release notes", staged: true } } : {}),
          };
        }
        if (command === "github_update_check") {
          return { offerId: "offer-1", version: "1.2.4", body: "Background release notes", ...(f.staged ? { staged: true } : {}) };
        }
        if (command === "github_update_download") {
          return new Promise((resolve, reject) => {
            f.finishDownload = () => {
              f.staged = true;
              f.emit(args.offerId, { event: "Finished" });
              resolve({ offerId: args.offerId, version: "1.2.4", body: "Background release notes", staged: true });
            };
            f.failDownload = (err: string) => reject(new Error(err));
          });
        }
        if (command === "github_update_install") {
          return new Promise((resolve, reject) => {
            f.finishInstall = () => {
              f.staged = false;
              f.emit(args.offerId, { event: "Finished" });
              resolve(null);
            };
            f.failInstall = (err: string) => reject(new Error(err));
          });
        }
        if (command === "github_update_close") {
          if (f.failDownload) { const fn = f.failDownload; f.failDownload = undefined; fn("github_update_cancelled"); }
          if (f.failInstall) { const fn = f.failInstall; f.failInstall = undefined; fn("github_update_cancelled"); }
          return null;
        }
        if (command === "restart_client") { f.restarts++; return null; }
        throw new Error(`Unexpected command: ${command}`);
      },
    };
  });
  await page.goto(server.resolvedUrls!.local[0] + "__bg-updates");
  await expect(page.getByRole("heading", { name: "应用更新" })).toBeVisible();
});

test("downloads in the background while chatting, shows progress outside Settings, prompts Restart/Later, and installs only on confirmation", async ({ page }) => {
  await expect(page.getByRole("button", { name: "下载更新", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "下载更新", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("正在后台下载并验证签名");

  // Close Settings and continue chatting while progress stays visible outside Settings.
  await page.evaluate(() => (window as any).bgUpdateFixture.setSettingsOpen(false));
  const composer = page.getByLabel("聊天输入");
  await composer.fill("继续正常和 Bot 聊天");
  await expect(composer).toHaveValue("继续正常和 Bot 聊天");

  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.emit("offer-1", { event: "Started", data: { contentLength: 100 } });
    f.emit("offer-1", { event: "Progress", data: { chunkLength: 40 } });
  });
  await expect(page.locator(".desktop-update-sidebar-status")).toContainText("更新下载中 40%");

  // Collapsing the sidebar falls back to the non-blocking floating pill with percentage.
  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.setSidebarOpen(false);
    f.emit("offer-1", { event: "Progress", data: { chunkLength: 20 } });
  });
  await expect(page.locator(".desktop-update-toast")).toContainText("正在下载 TaroBird 1.2.4 · 60%");
  await page.evaluate(() => (window as any).bgUpdateFixture.setSidebarOpen(true));

  // Finishing the download shows the non-blocking prompt without starting install or restart.
  await page.evaluate(() => (window as any).bgUpdateFixture.finishDownload());
  const toast = page.locator(".desktop-update-toast");
  await expect(toast).toContainText("TaroBird 1.2.4 已下载");
  await expect(toast.getByRole("button", { name: "立即重启更新", exact: true })).toBeVisible();
  await expect(toast.getByRole("button", { name: "稍后", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).bgUpdateFixture.calls.some((c: any) => c.command === "github_update_install" || c.command === "restart_client"))).toBe(false);

  // "稍后" dismisses the prompt while keeping the staged update ready in Settings.
  await toast.getByRole("button", { name: "稍后", exact: true }).click();
  await expect(toast).toHaveCount(0);
  await page.evaluate(() => (window as any).bgUpdateFixture.setSettingsOpen(true));
  await expect(page.getByText("TaroBird 1.2.4 已下载，可随时重启更新。", { exact: true })).toBeVisible();

  // "立即重启更新" runs the existing WaitingForHost -> cancel -> retry -> Installing -> RestartingHost -> restart flow.
  await page.getByRole("button", { name: "立即重启更新", exact: true }).click();
  await page.evaluate(() => (window as any).bgUpdateFixture.emit("offer-1", { event: "WaitingForHost" }));
  await expect(page.getByRole("status")).toContainText("正在等待 Bot 任务结束");
  await page.getByRole("button", { name: "取消更新，继续任务", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("已取消");
  // Staged update stays ready without re-downloading.
  await expect(page.getByRole("button", { name: "立即重启更新", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "立即重启更新", exact: true }).click();
  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.emit("offer-1", { event: "Installing" });
    f.emit("offer-1", { event: "RestartingHost" });
    f.finishInstall();
  });
  await expect(page.getByText("更新已安装，重新启动后生效。", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "重新启动 TaroBird", exact: true }).click();
  expect(await page.evaluate(() => (window as any).bgUpdateFixture.restarts)).toBe(1);
});

test("cancelling background download outside Settings sends close without installing, and English/Japanese labels localize cleanly", async ({ page }) => {
  await page.getByRole("button", { name: "下载更新", exact: true }).click();
  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.setSettingsOpen(false);
    f.emit("offer-1", { event: "Started", data: { contentLength: 100 } });
    f.emit("offer-1", { event: "Progress", data: { chunkLength: 25 } });
  });
  await expect(page.locator(".desktop-update-sidebar-status")).toContainText("25%");
  await page.getByRole("button", { name: "取消下载", exact: true }).click();
  await expect(page.locator(".desktop-update-sidebar-status")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).bgUpdateFixture.calls.map((c: any) => c.command))).toEqual([
    "github_update_info", "github_update_check", "github_update_download", "github_update_close",
  ]);

  // Verify English and Japanese localization for ready prompt.
  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.locale("en");
    f.setSettingsOpen(true);
  });
  await page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await page.getByRole("button", { name: "Download update", exact: true }).click();
  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.setSettingsOpen(false);
    f.finishDownload();
  });
  await expect(page.locator(".desktop-update-toast")).toContainText("TaroBird 1.2.4 downloaded");
  await expect(page.getByRole("button", { name: "Restart to update now", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Later", exact: true })).toBeVisible();

  await page.evaluate(() => (window as any).bgUpdateFixture.locale("ja"));
  await expect(page.locator(".desktop-update-toast")).toContainText("TaroBird 1.2.4 をダウンロード済み");
  await expect(page.getByRole("button", { name: "今すぐ再起動して更新", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "あとで", exact: true })).toBeVisible();
});
