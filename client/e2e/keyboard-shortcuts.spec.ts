import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { microphone } from "./fixtures/microphone.js";

test.use({ serviceWorkers: "block" });

async function pairDesktop(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
}

test("restores the global shortcut after desktop migration without a paired host (#191)", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "keyboard-shortcuts-pairing-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const restored = { show_app: "Mod+Shift+U", toggle_side: "Alt+Shift+K" };
  try {
    await page.addInitScript(() => {
      const probe = { finishMigration: undefined as (() => void) | undefined, shortcuts: [] as Record<string, unknown>[] };
      Object.assign(window, { shortcutBootProbe: probe, tarobotDesktop: {
        version: 1, engine: "electron", platform: "darwin",
        on: () => () => {}, openSocket: async () => { throw new Error("unpaired_socket"); },
        async invoke(command: string, args: Record<string, unknown>) {
          if (command === "desktop_migration_inspect") return { state: "profile" };
          if (command === "desktop_migration_complete") {
            await new Promise<void>(resolve => { probe.finishMigration = resolve; });
            return null;
          }
          if (command === "desktop_host") return { available: true, running: false };
          if (command === "desktop_set_global_shortcut") {
            probe.shortcuts.push(args);
            return { ok: true, registered: true, accelerator: args.accelerator };
          }
          throw new Error(`fixture_unhandled_${command}`);
        },
      } });
    });
    const recorded = () => page.evaluate(() => (window as any).shortcutBootProbe.shortcuts);
    const welcome = page.getByRole("heading", { name: "从这台电脑开始" });
    await page.goto(hub.url);
    await page.waitForFunction(() => Boolean((window as any).shortcutBootProbe.finishMigration));
    expect(await recorded()).toEqual([]);
    await expect(welcome).toHaveCount(0);

    await page.evaluate(shortcuts => {
      localStorage.setItem("tarobot.keyboard-shortcuts.v1", JSON.stringify(shortcuts));
      (window as any).shortcutBootProbe.finishMigration();
    }, restored);
    await expect(welcome).toBeVisible();
    await expect(page.locator(".host-workspace")).toHaveCount(0);
    await expect.poll(recorded).toEqual([{ action: "show_app", accelerator: "CommandOrControl+Shift+U" }]);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("tarobot.keyboard-shortcuts.v1")!))).toEqual(restored);
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop voice shortcut starts/finishes/cancels recording, enforces strict platform modifiers & reserved keys, translates feedback on locale switch, and serializes capture (#191)", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "keyboard-shortcuts-"));
  const stateDir = path.join(root, "instance");
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ engine: "codex", locale: "zh" }));

  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const secret = randomBytes(32).toString("base64url");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','快捷键测试助手',?)", [hashSecret(secret)]);
  const gateway = await attachGateway({
    stateDir,
    url: hub.instanceUrl.replace("http", "ws") + "/instance",
    botId: "alpha",
    secret,
    engine: "codex",
    runtime: createCoreServiceRuntime({ transcribeMedia: async () => "快捷键语音内容" }),
    bridge: { handleAuthorizedMessage: async () => ({ text: "收到语音" }) },
  });
  const conv = await hub.store.createConversation("owner", ["alpha"], "快捷键对话", "shortcuts-chat");

  try {
    await microphone(page);
    await pairDesktop(page, hub);
    await page.locator(`[data-conversation-id="${conv.id}"]`).click();
    await expect(page.getByRole("heading", { name: "快捷键对话", exact: true })).toBeVisible();

    // 1. Default voice shortcut (Alt+Shift+V) starts recording, shows keyboard hint, and Esc cancels cleanly.
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    await composer.focus();
    // Unconfigured Control+Shift+V does NOT trigger recording!
    await page.keyboard.press("Control+Shift+V");
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);

    await page.keyboard.press("Alt+Shift+V");
    await expect(page.getByText("正在录音", { exact: true })).toBeVisible();
    await expect(page.locator(".voice-recording-shortcut-hint")).toContainText("Esc");
    await page.keyboard.press("Escape");
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "待发送的附件", exact: true })).toHaveCount(0);

    // 2. IME composition (keyCode 229) and key repeat never trigger recording.
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", altKey: true, shiftKey: true, repeat: true, bubbles: true, cancelable: true }));
      const imeEvt = new KeyboardEvent("keydown", { key: "V", code: "KeyV", altKey: true, shiftKey: true, bubbles: true, cancelable: true });
      Object.defineProperty(imeEvt, "keyCode", { value: 229 });
      window.dispatchEvent(imeEvt);
    });
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);

    // 3. Pressing voice shortcut again finishes recording and attaches audio to the composer draft.
    await page.keyboard.press("Alt+Shift+V");
    await expect(page.getByText("正在录音", { exact: true })).toBeVisible();
    await expect(page.getByLabel("录音时长", { exact: true })).not.toHaveText("00:00");
    await page.keyboard.press("Alt+Shift+V");
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);
    const preview = page.getByRole("region", { name: "待发送的附件", exact: true });
    await expect(preview.locator("audio")).toHaveCount(1);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.locator(".message-blocks audio")).toHaveCount(1);

    // 4. Open Settings → Keyboard Shortcuts with a controllable deferred native global shortcut mock.
    await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.__globalCalls = [];
      w.__pendingResolve = null;
      w.__deferNextGlobal = false;
      w.__tarobotGlobalShortcutUpdate = async (action: string, accelerator: string) => {
        w.__globalCalls.push({ action, accelerator });
        if (accelerator === "CommandOrControl+Shift+Y") {
          return { ok: false, registered: true, accelerator: "CommandOrControl+Shift+T" };
        }
        if (w.__deferNextGlobal) {
          w.__deferNextGlobal = false;
          await new Promise<void>((resolve) => { w.__pendingResolve = resolve; });
        }
        return { ok: true, registered: true, accelerator };
      };
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settingsDialog = page.locator("dialog.preferences-dialog");
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    const shortcutsSection = settingsDialog.locator('section[aria-label="快捷键"]');
    await expect(shortcutsSection).toBeVisible();
    for (const id of ["voice_message", "toggle_side", "search_conversation", "show_app", "screen_emergency_stop"]) {
      await expect(shortcutsSection.locator(`[data-shortcut-id="${id}"]`)).toBeVisible();
    }

    // Light zh screenshot
    await page.screenshot({ path: info.outputPath("shortcuts-zh-light.png"), fullPage: true });

    // 5. Conflict detection: binding voice_message to toggle_side (Mod+Shift+K) fails with clear alert & keeps old binding.
    const voiceRow = shortcutsSection.locator('[data-shortcut-id="voice_message"]');
    await voiceRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("ControlOrMeta+Shift+K");
    await expect(shortcutsSection.getByRole("alert")).toContainText("侧边对话");
    await voiceRow.getByRole("button", { name: "取消", exact: true }).click();

    // 6. Live rebinding voice_message to Alt+M applies immediately without restart.
    await voiceRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("Alt+m");
    await expect(shortcutsSection.getByRole("status")).toContainText("语音消息");
    await expect(voiceRow.locator(".shortcut-kbd")).toContainText("M");

    // 7. Rebinding global show_app:
    //    (a) OS registration failure keeps old binding T.
    const globalRow = shortcutsSection.locator('[data-shortcut-id="show_app"]');
    await globalRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("ControlOrMeta+Shift+Y");
    await expect(shortcutsSection.getByRole("alert")).toContainText("系统无法注册全局快捷键");
    await globalRow.getByRole("button", { name: "取消", exact: true }).click();
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("T");

    //    (b) While an IPC update to U is in flight, pressing another combo I MUST NOT submit a second request!
    await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.__globalCalls = [];
      w.__deferNextGlobal = true;
    });
    await globalRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("ControlOrMeta+Shift+U");
    await page.keyboard.press("ControlOrMeta+Shift+I");
    const inFlightCalls = await page.evaluate(() => (window as unknown as Record<string, any>).__globalCalls.length);
    expect(inFlightCalls).toBe(1);
    await page.evaluate(() => (window as unknown as Record<string, any>).__pendingResolve?.());
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("U");

    // 8. Rebinding search_conversation to Alt+S -> then switch to English: feedback MUST translate to English (zero stale Chinese)!
    const searchRow = shortcutsSection.locator('[data-shortcut-id="search_conversation"]');
    await searchRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("Alt+s");
    await expect(searchRow.locator(".shortcut-kbd")).toContainText("S");
    await expect(shortcutsSection.locator(".shortcuts-feedback")).toContainText("搜索当前对话");

    await settingsDialog.locator('button[data-section="general"]').click();
    await settingsDialog.getByLabel("主题", { exact: true }).selectOption("dark");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    await page.screenshot({ path: info.outputPath("shortcuts-zh-dark.png"), fullPage: true });

    await settingsDialog.locator('button[data-section="general"]').click();
    await settingsDialog.getByLabel("语言", { exact: true }).selectOption("en");
    await settingsDialog.getByLabel("Theme", { exact: true }).selectOption("light");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    const enShortcutsSection = settingsDialog.locator('section[aria-label="Shortcuts"]');
    await expect(enShortcutsSection).toBeVisible();
    await expect(enShortcutsSection.locator(".shortcuts-feedback")).toContainText("Search this conversation");
    await expect(enShortcutsSection.locator(".shortcuts-feedback")).not.toContainText("搜索当前对话");
    await page.screenshot({ path: info.outputPath("shortcuts-en-light.png"), fullPage: true });

    await settingsDialog.locator('button[data-section="general"]').click();
    await settingsDialog.getByLabel("Theme", { exact: true }).selectOption("dark");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    await expect(enShortcutsSection).toBeVisible();
    await expect(enShortcutsSection.locator(".shortcuts-feedback")).toContainText("Search this conversation");
    await page.screenshot({ path: info.outputPath("shortcuts-en-dark.png"), fullPage: true });

    // Restore zh + light for remaining assertions
    await settingsDialog.locator('button[data-section="general"]').click();
    await settingsDialog.getByLabel("Language", { exact: true }).selectOption("zh");
    await settingsDialog.getByLabel("主题", { exact: true }).selectOption("light");
    await settingsDialog.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(settingsDialog).toBeHidden();

    // 9. Verify tooltips synced dynamically to the new bindings!
    await expect(page.getByRole("button", { name: "录制语音", exact: true })).toHaveAttribute("title", /M/);
    await page.getByRole("button", { name: "更多聊天操作", exact: true }).click();
    await expect(page.locator(".chat-menu").getByRole("button", { name: /^搜索当前对话/ })).toContainText(/S/);
    await page.keyboard.press("Escape");

    // Old voice binding no longer triggers; new Alt+M triggers and Esc cancels!
    await composer.focus();
    await page.keyboard.press("Alt+Shift+V");
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Alt+m");
    await expect(page.getByText("正在录音", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);

    // New Alt+S opens conversation search!
    await page.keyboard.press("Alt+s");
    await expect(page.locator(".history-search-header")).toBeVisible();
    // While focused inside search input, Alt+M does NOT trigger composer voice recording!
    await page.keyboard.press("Alt+m");
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.locator(".history-search-header")).toHaveCount(0);

    // 10. Reset all restores all defaults immediately.
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    await shortcutsSection.getByRole("button", { name: "全部恢复默认", exact: true }).click();
    await expect(shortcutsSection.getByRole("status")).toContainText("已将全部快捷键恢复为默认设置");
    await expect(voiceRow.locator(".shortcut-kbd")).toContainText("V");
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("T");
    await expect(searchRow.locator(".shortcut-kbd")).toContainText("F");
  } finally {
    await gateway.disconnect();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("reconciles failed boot global shortcut restore (custom fallback to default, and default failure) with explicit alert and retry (#191)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "keyboard-shortcuts-boot-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });

  try {
    // Pre-seed saved custom global shortcut Mod+Shift+U; on boot, OS rejects U and keeps default T active!
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, any>;
      localStorage.setItem("tarobot.keyboard-shortcuts.v1", JSON.stringify({ show_app: "Mod+Shift+U" }));
      w.__allowU = false;
      w.__tarobotGlobalShortcutUpdate = async (_action: string, accelerator: string) => {
        if (accelerator === "CommandOrControl+Shift+U" && !w.__allowU) {
          return { ok: false, registered: true, accelerator: "CommandOrControl+Shift+T" };
        }
        return { ok: true, registered: true, accelerator };
      };
    });

    await pairDesktop(page, hub);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settingsDialog = page.locator("dialog.preferences-dialog");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    const globalRow = settingsDialog.locator('[data-shortcut-id="show_app"]');

    // MUST display actually active T (not failed U!) AND show recoverable alert + Retry button
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("T");
    await expect(globalRow.getByRole("alert")).toContainText("未能注册已保存的全局快捷键");
    await expect(globalRow.getByRole("button", { name: "重试注册", exact: true })).toBeVisible();

    // While fallback global shortcut T is actually active in the OS, binding an in-app action
    // (toggle_side) to Mod+Shift+T MUST be rejected as a conflict and preserve toggle_side=K!
    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    const sideRow = settingsDialog.locator('[data-shortcut-id="toggle_side"]');
    await sideRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press(`${modKey}+Shift+T`);
    await expect(settingsDialog.locator(".shortcuts-feedback")).toContainText("唤出 TaroBird");
    await page.keyboard.press("Escape");
    await expect(sideRow.locator(".shortcut-kbd")).toContainText("K");

    // Once OS frees U, clicking Retry succeeds and updates displayed binding to U!
    await page.evaluate(() => { (window as unknown as Record<string, any>).__allowU = true; });
    await globalRow.getByRole("button", { name: "重试注册", exact: true }).click();
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("U");
    await expect(globalRow.getByRole("alert")).toHaveCount(0);
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves pending boot restore failure when a conflicting global shortcut edit is queued behind it (#191)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "keyboard-shortcuts-boot-conflict-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });

  try {
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, any>;
      localStorage.setItem("tarobot.keyboard-shortcuts.v1", JSON.stringify({ show_app: "Mod+Shift+U" }));
      w.__bootAckGate = new Promise<void>((resolve) => { w.__releaseBootAck = resolve; });
      w.__tarobotGlobalShortcutUpdate = async (_action: string, accelerator: string) => {
        if (accelerator === "CommandOrControl+Shift+U") {
          await w.__bootAckGate;
          return { ok: false, registered: true, accelerator: "CommandOrControl+Shift+T" };
        }
        return { ok: true, registered: true, accelerator };
      };
    });

    await pairDesktop(page, hub);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settingsDialog = page.locator("dialog.preferences-dialog");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    const globalRow = settingsDialog.locator('[data-shortcut-id="show_app"]');

    // While boot restore ack is still pending, attempt a conflicting binding (Meta/Ctrl+Shift+K = side_chat)
    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    await globalRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press(`${modKey}+Shift+K`);

    // Now release the pending boot restore failure ack (OS keeps T active while U failed)
    await page.evaluate(() => { (window as unknown as Record<string, any>).__releaseBootAck?.(); });

    // Conflict feedback appears for K, and after cancelling capture, the boot failure state MUST be shown (active T, alert, Retry)!
    await expect(settingsDialog.locator(".shortcuts-feedback")).toContainText("侧边对话");
    await page.keyboard.press("Escape");
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("T");
    await expect(globalRow.getByRole("alert")).toContainText("未能注册已保存的全局快捷键");
    await expect(globalRow.getByRole("button", { name: "重试注册", exact: true })).toBeVisible();
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves in-app edits made after closing and reopening Settings while a global shortcut ack is pending (#191)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "keyboard-shortcuts-remount-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });

  try {
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, any>;
      w.__uAckGate = new Promise<void>((resolve) => { w.__releaseUAck = resolve; });
      w.__tarobotGlobalShortcutUpdate = async (_action: string, accelerator: string) => {
        if (accelerator === "CommandOrControl+Shift+U") {
          await w.__uAckGate;
        }
        return { ok: true, registered: true, accelerator };
      };
    });

    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    await pairDesktop(page, hub);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settingsDialog = page.locator("dialog.preferences-dialog");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();

    // Start updating show_app to Mod+Shift+U (native ack held pending)
    const globalRow = settingsDialog.locator('[data-shortcut-id="show_app"]');
    await globalRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press(`${modKey}+Shift+U`);

    // Close and reopen Settings while U ack is still in flight
    await settingsDialog.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(settingsDialog).toBeHidden();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await settingsDialog.locator('button[data-section="shortcuts"]').click();

    // Rebind toggle_side from K to X and verify it commits immediately
    const sideRow = settingsDialog.locator('[data-shortcut-id="toggle_side"]');
    await sideRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press(`${modKey}+Shift+X`);
    await expect(sideRow.locator(".shortcut-kbd")).toContainText("X");

    // Release pending U ack -> BOTH show_app=U and toggle_side=X MUST remain persisted!
    await page.evaluate(() => { (window as unknown as Record<string, any>).__releaseUAck?.(); });
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("U");
    await expect(sideRow.locator(".shortcut-kbd")).toContainText("X");
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("tarobot.keyboard-shortcuts.v1") || "{}"));
    expect(stored).toMatchObject({ show_app: "Mod+Shift+U", toggle_side: "Mod+Shift+X" });
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("detects and resolves overlap when boot global fallback collides with a previously saved in-app shortcut (#191 R7)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "keyboard-shortcuts-fallback-overlap-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });

  try {
    // Session 1 legally saved show_app=U and toggle_side=T.
    // On restart, OS rejects U and falls back to default T!
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, any>;
      localStorage.setItem("tarobot.keyboard-shortcuts.v1", JSON.stringify({
        show_app: "Mod+Shift+U",
        toggle_side: "Mod+Shift+T",
      }));
      w.__allowU = false;
      w.__tarobotGlobalShortcutUpdate = async (_action: string, accelerator: string) => {
        if (accelerator === "CommandOrControl+Shift+U" && !w.__allowU) {
          return { ok: false, registered: true, accelerator: "CommandOrControl+Shift+T" };
        }
        return { ok: true, registered: true, accelerator };
      };
    });

    await pairDesktop(page, hub);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settingsDialog = page.locator("dialog.preferences-dialog");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();

    const globalRow = settingsDialog.locator('[data-shortcut-id="show_app"]');
    const sideRow = settingsDialog.locator('[data-shortcut-id="toggle_side"]');

    // Both rows preserve the user's saved binding AND clearly flag the resolvable runtime overlap!
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("T");
    await expect(sideRow.locator(".shortcut-kbd")).toContainText("T");
    await expect(sideRow).toHaveAttribute("data-runtime-conflict", "show_app");
    await expect(globalRow.getByRole("alert")).toContainText("重叠");
    await expect(sideRow.getByRole("alert")).toContainText("重叠");

    // Resolve via Retry once U becomes available -> conflict clears while toggle_side=T stays preserved!
    await page.evaluate(() => { (window as unknown as Record<string, any>).__allowU = true; });
    await globalRow.getByRole("button", { name: "重试注册", exact: true }).click();
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("U");
    await expect(sideRow.locator(".shortcut-kbd")).toContainText("T");
    await expect(sideRow).not.toHaveAttribute("data-runtime-conflict", "show_app");
    await expect(sideRow.getByRole("alert")).toHaveCount(0);
    await expect(globalRow.getByRole("alert")).toHaveCount(0);
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
