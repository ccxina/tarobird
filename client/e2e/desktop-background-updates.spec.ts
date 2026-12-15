import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { pairFixtureHost } from "./fixtures/pair-registered-host.js";
import type { multipleHosts } from "./fixtures/multiple-hosts.js";
import { closeSettings, openSettings } from "./fixtures/settings.js";
import type { ViteDevServer } from "vite";
import { createServer } from "./fixtures/vite.js";

let server: ViteDevServer;

function updateCommands(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as any).bgUpdateFixture.calls
    .map((c: { command: string }) => c.command)
    .filter((command: string) => command.startsWith("github_update_") || command === "restart_client" || command === "desktop_open_url"));
}

test.beforeAll(async () => {
  const html = `<!doctype html><html data-theme="system"><head><meta charset="utf-8"/></head><body>
    <div class="app-shell">
      <aside class="sidebar"><div id="sidebar-root"></div></aside>
      <main class="conversation-main">
        <div class="chat-stub composer-wrap" style="margin-top:auto">
          <textarea aria-label="聊天输入"></textarea>
          <button id="send-stub" type="button">发送</button>
          <button id="toggle-settings" type="button">切换设置</button>
          <button id="toggle-sidebar" type="button">切换侧栏</button>
        </div>
        <div id="settings-root"></div>
      </main>
      <div id="notice-root"></div>
    </div>
    <script type="module">
      import React, { useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { DesktopUpdates, DesktopUpdateNotice, startDesktopUpdateChecks } from '/src/DesktopUpdates.tsx';
      import { WorkspaceFooter } from '/src/WorkspaceFooter.tsx';
      import { setLocale } from '/src/i18n.ts';
      import '/src/styles.css';
      import '/src/brand-theme.css';
      import '/src/palette-tokens.css';
      import '/src/hosts.css';

      const f = window.bgUpdateFixture;
      f.locale = setLocale;

      function Harness() {
        const [settingsOpen, setSettingsOpen] = useState(!f.startOutsideSettings);
        const [updatesTabVisible, setUpdatesTabVisible] = useState(true);
        const [sidebarOpen, setSidebarOpen] = useState(true);
        const triggerRef = useRef(null);
        f.setSettingsOpen = setSettingsOpen;
        f.setUpdatesTabVisible = setUpdatesTabVisible;
        f.setSidebarOpen = setSidebarOpen;
        return React.createElement(React.Fragment, null,
          React.createElement(WorkspaceFooter, {
            hostName: 'Mac Studio',
            status: 'online',
            archivedCount: 0,
            menuId: 'bg-wf-menu',
            menuOpen: false,
            trigger: triggerRef,
            toggleMenu: () => {},
            closeMenu: () => {},
            open: (tool) => { if (tool === 'settings') { setUpdatesTabVisible(true); setSettingsOpen(true); } },
            updateStatusVisible: sidebarOpen,
          }),
          settingsOpen && React.createElement('section', { className: 'settings-panel' }, React.createElement(DesktopUpdates, { visible: updatesTabVisible })),
          React.createElement(DesktopUpdateNotice, {
            hasSidebarFooter: sidebarOpen,
            onOpenSettings: () => { setUpdatesTabVisible(true); setSettingsOpen(true); },
          }),
        );
      }

      createRoot(document.getElementById('settings-root')).render(React.createElement(Harness));
      f.stop = startDesktopUpdateChecks();
    </script>
  </body></html>`;
  const hostHtml = `<!doctype html><html><head><meta charset="utf-8"/></head><body>
    <div id="root"></div>
    <script type="module">
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import '/e2e/fixtures/multiple-hosts.ts';
      import '/src/styles.css';
      import '/src/brand-theme.css';
      import '/src/hosts.css';

      window.mountUpdateHostApp = async () => {
        window.enableDesktopFixture();
        const { default: App } = await import('/src/Bootstrap.tsx');
        createRoot(document.getElementById('root')).render(React.createElement(App));
      };
    </script>
  </body></html>`;
  server = await createServer({
    plugins: [{
      name: "bg-update-fixture",
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          const route = req.url?.split("?")[0];
          if (route !== "/__bg-updates" && route !== "/__hostapp-bg-updates") return next();
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(await vite.transformIndexHtml(route, route === "/__bg-updates" ? html : hostHtml));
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
    const params = new URLSearchParams(location.search);
    const platform = params.has("windows") ? "win32" : params.has("linux") ? "linux" : "darwin";
    const noticeOnly = platform === "linux";
    const releaseUrl = "https://github.com/cloveric/tarobird/releases/latest";
    const f = browser.bgUpdateFixture = {
      calls: [] as { command: string; args: unknown }[],
      authenticated: !params.has("staged-offline"),
      staged: params.has("staged") || params.has("staged-offline"),
      startOutsideSettings: params.has("outside-settings"),
      holdCheck: params.has("hold-check"),
      releaseCheck: undefined as undefined | (() => void),
      version: "1.2.4",
      notes: params.has("no-notes") ? " \n " : params.has("long-notes")
        ? "<img src=x onerror='window.notesExecuted=true'>\n" + "A".repeat(500) + "\nMore notes".repeat(100)
        : "Background release notes",
      restarts: 0,
      emit(offerId: string, event: unknown) {
        for (const listener of listeners.get("github-update-progress") ?? []) listener({ offerId, event });
      },
      finishDownload: undefined as undefined | (() => void),
      failDownload: undefined as undefined | ((err: string) => void),
      failDownloadImmediately: "",
      finishInstall: undefined as undefined | (() => void),
      failInstall: undefined as undefined | ((err: string) => void),
      failInstallImmediately: "",
    };
    const desktop = {
      version: 1,
      engine: "electron",
      platform,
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
            provider: noticeOnly ? "linux-notice" : "github",
            authenticated: f.authenticated,
            login: f.authenticated ? "lab-user" : undefined,
            ...(noticeOnly ? { noticeOnly, public: true, releaseUrl } : {}),
            ...(f.staged ? { staged: { offerId: "offer-1", version: f.version, body: f.notes, staged: true } } : {}),
          };
        }
        if (command === "github_update_check") {
          if (f.holdCheck) {
            await new Promise<void>(resolve => { f.releaseCheck = () => { f.holdCheck = false; resolve(); }; });
          }
          return { offerId: "offer-1", version: f.version, body: f.notes, ...(f.staged ? { staged: true } : {}), ...(noticeOnly ? { noticeOnly, releaseUrl } : {}) };
        }
        if (command === "github_update_download") {
          if (f.failDownloadImmediately) {
            const err = f.failDownloadImmediately;
            f.failDownloadImmediately = "";
            throw new Error(err);
          }
          return new Promise((resolve, reject) => {
            f.finishDownload = () => {
              f.staged = true;
              f.emit(args.offerId, { event: "Finished" });
              resolve({ offerId: args.offerId, version: f.version, body: f.notes, staged: true });
            };
            f.failDownload = (err: string) => reject(new Error(err));
          });
        }
        if (command === "github_update_install") {
          if (f.failInstallImmediately) {
            const err = f.failInstallImmediately;
            f.failInstallImmediately = "";
            if (["github_update_redownload_required", "github_update_bounds"].includes(err)) f.staged = false;
            throw new Error(err);
          }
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
        if (command === "desktop_open_url") return null;
        if (command === "net_document") return null;
        if (command === "desktop_host") return { available: false, running: false };
        throw new Error(`Unexpected command: ${command}`);
      },
    };
    // Pair with real isolated Hubs over the browser transport, then expose the
    // desktop update bridge before importing the real HostApp and Workspace.
    browser.enableDesktopFixture = () => { browser.tarobotDesktop = desktop; };
    if (location.pathname !== "/__hostapp-bg-updates") browser.enableDesktopFixture();
  });
  await page.goto(server.resolvedUrls!.local[0] + "__bg-updates");
  await expect(page.getByRole("heading", { name: "应用更新" })).toBeVisible();
});

test("startup offers a background download without taking focus and safely expands long release notes", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 600, height: 480 });
  await page.goto(`${server.resolvedUrls!.local[0]}__bg-updates?outside-settings&hold-check&long-notes`);
  await page.waitForFunction(() => typeof (window as any).bgUpdateFixture.releaseCheck === "function");
  const composer = page.getByLabel("聊天输入");
  await composer.fill("继续处理这条草稿");
  await page.evaluate(() => (window as any).bgUpdateFixture.releaseCheck());
  const card = page.locator(".desktop-update-card.is-available");
  await expect(card.getByRole("heading", { name: "发现新版本 TaroBird 1.2.4" })).toBeVisible();
  await expect(card).toHaveCSS("color-scheme", "dark");
  await expect(card).toContainText("下载在后台进行，你可以继续使用 TaroBird。");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("继续处理这条草稿");
  expect(await updateCommands(page)).toEqual([
    "github_update_info", "github_update_check",
  ]);

  const notes = card.locator(".desktop-update-card-notes-text");
  const summary = card.locator("summary");
  await expect(notes).toBeHidden();
  await expect(summary).toHaveText("更新说明");
  await summary.focus();
  await summary.press("Enter");
  await expect(notes).toBeVisible();
  await expect(notes).toContainText("<img src=x onerror='window.notesExecuted=true'>");
  await expect(notes.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).notesExecuted)).toBeUndefined();
  expect(await notes.evaluate(node => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth)).toBe(true);
  await summary.press("Enter");
  await expect(notes).toBeHidden();

  await page.evaluate(() => (window as any).bgUpdateFixture.locale("en"));
  await expect(card.getByRole("heading", { name: "TaroBird 1.2.4 is available" })).toBeVisible();
  await expect(summary).toHaveText("Release notes");
  await page.evaluate(() => {
    (window as any).bgUpdateFixture.locale("ja");
    (window as any).bgUpdateFixture.setSidebarOpen(false);
  });
  await expect(card.getByRole("heading", { name: "新しいバージョン TaroBird 1.2.4 が公開されました" })).toBeVisible();
  await expect(summary).toHaveText("リリースノート");

  // A taller composer must move the card above both the input and Send.
  const bottomBefore = (await card.boundingBox())!;
  await composer.evaluate(node => { node.style.height = "140px"; });
  await expect.poll(async () => {
    const box = (await card.boundingBox())!;
    const input = (await composer.boundingBox())!;
    const send = (await page.locator("#send-stub").boundingBox())!;
    return box.x + box.width <= 600 && box.x + box.width > 570 && box.y >= 0
      && box.y < bottomBefore.y && box.y + box.height <= Math.min(input.y, send.y);
  }).toBe(true);

  await card.getByRole("button", { name: "アップデートをダウンロード", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.locator(".desktop-update-toast")).toContainText("TaroBird 1.2.4 をダウンロード中");
  await composer.focus();
  await page.evaluate(() => (window as any).bgUpdateFixture.finishDownload());
  const ready = page.locator(".desktop-update-card.is-ready");
  await expect(ready.getByRole("heading", { name: "TaroBird 1.2.4 をダウンロード済み" })).toBeVisible();
  await expect(ready.getByRole("button", { name: "今すぐ再起動して更新", exact: true })).toBeVisible();
  await expect(ready.getByRole("button", { name: "あとで", exact: true })).toBeVisible();
  await expect(composer).toBeFocused();
  expect(await updateCommands(page)).toEqual([
    "github_update_info", "github_update_check", "github_update_download",
  ]);
  await ready.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(ready).toHaveCount(0);
});

test("Windows dismissal survives the daily check and keeps manual Settings available", async ({ page }) => {
  await page.clock.install();
  await page.goto(`${server.resolvedUrls!.local[0]}__bg-updates?outside-settings&windows&no-notes`);
  const card = page.locator(".desktop-update-card.is-available");
  await expect(card).toContainText("发现新版本 TaroBird 1.2.4");
  await expect(card.locator("details")).toHaveCount(0);
  await card.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(card).toHaveCount(0);
  const checkCount = () => page.evaluate(() => (window as any).bgUpdateFixture.calls.filter((c: any) => c.command === "github_update_check").length);
  await page.clock.fastForward(43_200_000);
  expect(await checkCount()).toBe(1);
  await page.clock.fastForward(43_200_000);
  await expect.poll(checkCount).toBe(2);
  await expect(card).toHaveCount(0);

  // General still offers the dismissed release, with no duplicate button or card.
  const settings = page.locator(".desktop-updates");
  await page.evaluate(() => (window as any).bgUpdateFixture.setSettingsOpen(true));
  await expect(settings.getByRole("button", { name: "下载更新", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "下载更新", exact: true })).toHaveCount(1);
  await expect(card).toHaveCount(0);
  await page.evaluate(() => (window as any).bgUpdateFixture.setSettingsOpen(false));
  await expect(card).toHaveCount(0);
  await page.evaluate(() => { (window as any).bgUpdateFixture.version = "1.2.5"; });
  await page.clock.fastForward(86_400_000);
  await expect(card).toContainText("发现新版本 TaroBird 1.2.5");
  expect(await checkCount()).toBe(3);
  expect(await page.evaluate(() => (window as any).bgUpdateFixture.calls.some((c: any) =>
    ["github_update_download", "github_update_install", "restart_client"].includes(c.command)))).toBe(false);
  await page.evaluate(() => { (window as any).bgUpdateFixture.failDownloadImmediately = "github_update_network"; });
  await card.getByRole("button", { name: "下载更新", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.locator(".desktop-update-toast.is-error")).toContainText("无法连接 GitHub");
});

test("a verified staged update at startup skips the download prompt and can be put off for this session", async ({ page }) => {
  await page.clock.install();
  await page.goto(`${server.resolvedUrls!.local[0]}__bg-updates?outside-settings&staged-offline`);
  const ready = page.locator(".desktop-update-card.is-ready");
  await expect(ready).toContainText("TaroBird 1.2.4 已下载");
  await expect(page.locator(".desktop-update-card.is-available")).toHaveCount(0);
  expect(await updateCommands(page)).toEqual(["github_update_info"]);
  await ready.getByRole("button", { name: "稍后", exact: true }).click();
  await expect(ready).toHaveCount(0);

  await page.evaluate(() => { (window as any).bgUpdateFixture.authenticated = true; });
  await page.clock.fastForward(86_400_000);
  await expect.poll(() => page.evaluate(() => (window as any).bgUpdateFixture.calls.filter((c: any) => c.command === "github_update_check").length)).toBe(1);
  await expect(ready).toHaveCount(0);
  await page.evaluate(() => (window as any).bgUpdateFixture.setSettingsOpen(true));
  const settings = page.locator(".desktop-updates");
  await expect(settings.getByRole("button", { name: "立即重启更新", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "立即重启更新", exact: true })).toHaveCount(1);
  await page.evaluate(() => (window as any).bgUpdateFixture.setSettingsOpen(false));
  await expect(settings).toHaveCount(0);
  await expect(ready).toHaveCount(0);
});

test("Linux keeps the release-page notice without in-app download or install actions", async ({ page }) => {
  await page.goto(`${server.resolvedUrls!.local[0]}__bg-updates?outside-settings&linux`);
  const notice = page.locator(".desktop-update-toast");
  await expect(notice).toContainText("发现新版本 TaroBird 1.2.4");
  await expect(page.locator(".desktop-update-card")).toHaveCount(0);
  await expect(notice.getByRole("button", { name: "下载更新", exact: true })).toHaveCount(0);
  await expect(notice.getByRole("button", { name: "立即重启更新", exact: true })).toHaveCount(0);
  await notice.getByRole("button", { name: "打开发布页", exact: true }).click();
  await expect(notice).toHaveCount(0);
  expect(await updateCommands(page)).toEqual([
    "github_update_info", "github_update_check", "desktop_open_url",
  ]);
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
  expect(await page.evaluate(() => (window as any).bgUpdateFixture.calls.map((c: any) => c.command).filter((cmd: string) => cmd.startsWith("github_update_")))).toEqual([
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

test("WorkspaceFooter ready dot, collapsed-sidebar View button, fast outside-Settings errors, hidden Settings tab, and narrow dark mode all behave cleanly", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 760, height: 640 });

  // 1. Start background download, close Settings, collapse sidebar -> click "查看" to jump back into Settings.
  await page.getByRole("button", { name: "下载更新", exact: true }).click();
  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.setSettingsOpen(false);
    f.setSidebarOpen(false);
    f.emit("offer-1", { event: "Started", data: { contentLength: 100 } });
    f.emit("offer-1", { event: "Progress", data: { chunkLength: 50 } });
  });
  await expect(page.locator(".desktop-update-toast")).toContainText("50%");
  await page.locator(".desktop-update-toast").getByRole("button", { name: "查看", exact: true }).click();
  await expect(page.getByRole("heading", { name: "应用更新" })).toBeVisible();

  // 2. Close Settings, finish download -> WorkspaceFooter Settings button gets ready dot and stays after clicking "稍后".
  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.setSidebarOpen(true);
    f.setSettingsOpen(false);
    f.finishDownload();
  });
  const settingsBtn = page.locator('[data-settings-entry="settings"]');
  await expect(settingsBtn).toHaveAttribute("data-update-ready", "true");
  await expect(settingsBtn.locator(".update-ready-dot")).toBeVisible();

  // 3. Clicking "立即重启更新" on the toast when install immediately rejects with design_not_saved MUST surface the error toast (not vanish silently).
  await page.evaluate(() => { (window as any).bgUpdateFixture.failInstallImmediately = "design_not_saved"; });
  await page.locator(".desktop-update-toast").getByRole("button", { name: "立即重启更新", exact: true }).click();
  const errorToast = page.locator(".desktop-update-toast.is-error");
  await expect(errorToast).toContainText("设计尚未保存");
  await expect(errorToast.getByRole("button", { name: "立即重启更新", exact: true })).toBeVisible();
  expect(await errorToast.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

  // 4. Retrying directly from the error toast when staged file is invalid (github_update_redownload_required) clears ready state and removes retry button.
  await page.evaluate(() => { (window as any).bgUpdateFixture.failInstallImmediately = "github_update_redownload_required"; });
  await errorToast.getByRole("button", { name: "立即重启更新", exact: true }).click();
  await expect(errorToast).toContainText("已下载的更新文件已失效");
  await expect(errorToast.getByRole("button", { name: "立即重启更新", exact: true })).toHaveCount(0);
  await expect(settingsBtn).not.toHaveAttribute("data-update-ready", "true");
  await errorToast.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(errorToast).toHaveCount(0);

  // 5. Errors seen while Settings General tab is visible must NOT replay as a toast when Settings closes.
  await settingsBtn.click();
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await page.evaluate(() => { (window as any).bgUpdateFixture.failDownloadImmediately = "github_update_network"; });
  await page.getByRole("button", { name: "下载更新", exact: true }).click();
  await expect(page.locator(".desktop-updates").getByRole("alert")).toContainText("无法连接 GitHub");
  await page.evaluate(() => (window as any).bgUpdateFixture.setSettingsOpen(false));
  await expect(page.locator(".desktop-update-toast")).toHaveCount(0);

  // 6. A background download error occurring while Settings is open on ANOTHER tab (updatesTabVisible = false) still surfaces outside General.
  await settingsBtn.click();
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await page.getByRole("button", { name: "下载更新", exact: true }).click();
  await page.evaluate(() => { (window as any).bgUpdateFixture.setUpdatesTabVisible(false); });
  await expect(page.locator(".desktop-update-sidebar-status")).toBeVisible();
  await page.evaluate(() => {
    const f = (window as any).bgUpdateFixture;
    f.failDownload("github_update_network");
    f.setSettingsOpen(false);
  });
  await expect(page.locator(".desktop-update-toast.is-error")).toContainText("无法连接 GitHub");
});

test("HostApp shows one download entry point when the real narrow desktop sidebar is covered", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 945, height: 850 });
  const root = await mkdtemp(path.join(os.tmpdir(), "update-hostapp-"));
  const base = server.resolvedUrls!.local[0]!;
  const origins = [new URL(base).origin];
  const first = await HubServer.start({ stateDir: path.join(root, "first"), origins });
  const second = await HubServer.start({ stateDir: path.join(root, "second"), origins });
  try {
    await second.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('beta','Update Bot','fixture',1)");
    const target = await second.store.createConversation("owner", ["beta"], "Update Chat", "update_chat");
    await page.goto(`${base}__hostapp-bg-updates`);
    await page.waitForFunction(() => typeof (window as any).mountUpdateHostApp === "function");
    const alpha = await pairFixtureHost(page, first, "Example Alpha");
    const beta = await pairFixtureHost(page, second, "Example Beta");
    await first.auth.approve(alpha.code, "local-owner");
    await second.auth.approve(beta.code, "local-owner");
    await page.evaluate(async (registrations) => {
      const fixture = window as unknown as { multipleHosts: typeof multipleHosts; mountUpdateHostApp: () => Promise<void> };
      await fixture.multipleHosts.registry.selectHost(registrations.alpha);
      await fixture.mountUpdateHostApp();
    }, { alpha: alpha.host.id });
    await waitForClientOnline(page);
    // Visit the second Host through the real shell, including its Workspace.
    await selectConversation(page, target.title);
    await expect(page.locator(".host-workspace")).toHaveCount(2);
    const offerCard = page.locator(".desktop-update-card.is-available");
    await expect(offerCard).toBeVisible();
    const composer = page.locator(".host-workspace:not([hidden]) .conversation-main > .composer-wrap");
    await expect(composer).toBeVisible();
    await expect.poll(async () => {
      const card = (await offerCard.boundingBox())!;
      const input = (await composer.boundingBox())!;
      return { rightEdge: Math.round(card.x + card.width), clearsComposer: input.y - card.y - card.height >= 8 };
    }).toEqual({ rightEdge: 929, clearsComposer: true });
    await openSettings(page);
    await expect(offerCard).toHaveCount(0);
    await page.getByRole("button", { name: "下载更新", exact: true }).click();
    await page.evaluate(() => {
      const f = (window as any).bgUpdateFixture;
      f.emit("offer-1", { event: "Started", data: { contentLength: 100 } });
      f.emit("offer-1", { event: "Progress", data: { chunkLength: 40 } });
    });
    await closeSettings(page);
    const sidebarProgress = page.locator(".desktop-update-sidebar-status:visible");
    const fallback = page.locator(".desktop-update-toast").filter({ has: page.getByRole("button", { name: "取消下载", exact: true }) });
    await expect(sidebarProgress).toHaveCount(1);
    await expect(sidebarProgress).toContainText("40%");
    await expect(fallback).toHaveCount(0);

    const details = page.getByRole("button", { name: "查看对话详情", exact: true });
    await details.click();
    await expect(sidebarProgress).toHaveCount(0);
    await expect(fallback).toBeVisible();
    await expect(fallback).toContainText("40%");
    await expect(fallback.getByRole("button", { name: "取消下载" })).toBeVisible();
    await details.click();
    await expect(sidebarProgress).toHaveCount(1);
    await expect(fallback).toHaveCount(0);

    const workspacePanel = page.getByRole("button", { name: "会话工作区", exact: true });
    await workspacePanel.click();
    await expect(sidebarProgress).toHaveCount(0);
    await expect(fallback).toContainText("40%");
    await workspacePanel.click();
    await expect(sidebarProgress).toHaveCount(1);
    await expect(fallback).toHaveCount(0);

    await details.click();
    await fallback.getByRole("button", { name: "查看", exact: true }).click();
    await expect(page.locator(".desktop-updates")).toBeVisible();
    await closeSettings(page);
    await fallback.getByRole("button", { name: "取消下载", exact: true }).click();
    await expect(fallback).toHaveCount(0);
  } finally {
    await page.close();
    await first.close();
    await second.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an offline staged offer describes login as a check for newer releases and clears ready on bounds refusal", async ({ page }) => {
  await page.goto(`${server.resolvedUrls!.local[0]}__bg-updates?staged-offline`);
  const settings = page.locator(".desktop-updates");
  await expect(settings.getByText("登录 GitHub 后可检查新版本。")).toBeVisible();
  await expect(settings.getByText("登录 GitHub 后可检查和安装私有更新。")).toHaveCount(0);
  await page.evaluate(() => { (window as any).bgUpdateFixture.failInstallImmediately = "github_update_bounds"; });
  await settings.getByRole("button", { name: "立即重启更新", exact: true }).click();
  await expect(settings.getByRole("alert")).toContainText("GitHub 更新信息无效");
  await expect(settings.getByRole("button", { name: "立即重启更新", exact: true })).toHaveCount(0);
});
