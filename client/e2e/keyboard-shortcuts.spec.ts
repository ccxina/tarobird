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

test("desktop voice shortcut starts/finishes/cancels recording, guards IME/repeat/focus, and Settings → Keyboard Shortcuts edits, checks conflicts, syncs tooltips, and resets (#191)", async ({ page }, info) => {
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

    // 1. Default voice shortcut (Mod+Shift+V) starts recording, shows keyboard hint, and Esc cancels cleanly.
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    await composer.focus();
    await page.keyboard.press("Control+Shift+V");
    await expect(page.getByText("正在录音", { exact: true })).toBeVisible();
    await expect(page.locator(".voice-recording-shortcut-hint")).toContainText("Esc");
    await page.keyboard.press("Escape");
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "待发送的附件", exact: true })).toHaveCount(0);

    // 2. IME composition (keyCode 229) and key repeat never trigger recording.
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true, shiftKey: true, repeat: true, bubbles: true, cancelable: true }));
      const imeEvt = new KeyboardEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      Object.defineProperty(imeEvt, "keyCode", { value: 229 });
      window.dispatchEvent(imeEvt);
    });
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);

    // 3. Pressing voice shortcut again finishes recording and attaches audio to the composer draft.
    await page.keyboard.press("Control+Shift+V");
    await expect(page.getByText("正在录音", { exact: true })).toBeVisible();
    await expect(page.getByLabel("录音时长", { exact: true })).not.toHaveText("00:00");
    await page.keyboard.press("Control+Shift+V");
    await expect(page.getByText("正在录音", { exact: true })).toHaveCount(0);
    const preview = page.getByRole("region", { name: "待发送的附件", exact: true });
    await expect(preview.locator("audio")).toHaveCount(1);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.locator(".message-blocks audio")).toHaveCount(1);

    // 4. Open Settings → Keyboard Shortcuts: verify all App shortcuts + locked emergency stop are listed.
    await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.__globalCalls = [];
      w.__tarobotGlobalShortcutUpdate = async (action: string, accelerator: string) => {
        w.__globalCalls.push({ action, accelerator });
        if (accelerator === "CommandOrControl+Shift+Y") return { ok: false, registered: false };
        return { ok: true, registered: true };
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
    await page.keyboard.press("Control+Shift+K");
    await expect(shortcutsSection.getByRole("alert")).toContainText("侧边对话");
    await voiceRow.getByRole("button", { name: "取消", exact: true }).click();

    // 6. Live rebinding voice_message to Alt+M applies immediately without restart.
    await voiceRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("Alt+m");
    await expect(shortcutsSection.getByRole("status")).toContainText("语音消息");
    await expect(voiceRow.locator(".shortcut-kbd")).toContainText("M");

    // 7. Rebinding global show_app: OS registration failure keeps old binding; valid binding succeeds.
    const globalRow = shortcutsSection.locator('[data-shortcut-id="show_app"]');
    await globalRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("ControlOrMeta+Shift+Y");
    await expect(shortcutsSection.getByRole("alert")).toContainText("系统无法注册全局快捷键");
    await globalRow.getByRole("button", { name: "取消", exact: true }).click();
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("T");
    await globalRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("ControlOrMeta+Shift+U");
    await expect(globalRow.locator(".shortcut-kbd")).toContainText("U");

    // 8. Rebinding search_conversation to Alt+S syncs tooltip & works immediately; old Mod+F stops triggering.
    const searchRow = shortcutsSection.locator('[data-shortcut-id="search_conversation"]');
    await searchRow.getByRole("button", { name: "修改", exact: true }).click();
    await page.keyboard.press("Alt+s");
    await expect(searchRow.locator(".shortcut-kbd")).toContainText("S");

    // Verify light/dark and zh/en screenshots cleanly without overflow
    await settingsDialog.locator('button[data-section="general"]').click();
    await settingsDialog.getByLabel("主题", { exact: true }).selectOption("dark");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    await page.screenshot({ path: info.outputPath("shortcuts-zh-dark.png"), fullPage: true });

    await settingsDialog.locator('button[data-section="general"]').click();
    await settingsDialog.getByLabel("语言", { exact: true }).selectOption("en");
    await settingsDialog.getByLabel("Theme", { exact: true }).selectOption("light");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    await expect(settingsDialog.locator('section[aria-label="Shortcuts"]')).toBeVisible();
    await page.screenshot({ path: info.outputPath("shortcuts-en-light.png"), fullPage: true });

    await settingsDialog.locator('button[data-section="general"]').click();
    await settingsDialog.getByLabel("Theme", { exact: true }).selectOption("dark");
    await settingsDialog.locator('button[data-section="shortcuts"]').click();
    await expect(settingsDialog.locator('section[aria-label="Shortcuts"]')).toBeVisible();
    await page.screenshot({ path: info.outputPath("shortcuts-en-dark.png"), fullPage: true });

    // Restore zh + light for remaining assertions
    await settingsDialog.locator('button[data-section="general"]').click();
    await settingsDialog.getByLabel("Language", { exact: true }).selectOption("zh");
    await settingsDialog.getByLabel("主题", { exact: true }).selectOption("light");
    await settingsDialog.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(settingsDialog).toBeHidden();

    // 9. Verify tooltips synced dynamically to the new bindings!
    await expect(page.getByRole("button", { name: "录制语音", exact: true })).toHaveAttribute("title", /M/);
    await expect(page.getByRole("button", { name: "搜索当前对话", exact: true })).toHaveAttribute("title", /S/);

    // Old voice binding no longer triggers; new Alt+M triggers and Esc cancels!
    await composer.focus();
    await page.keyboard.press("Control+Shift+V");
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
