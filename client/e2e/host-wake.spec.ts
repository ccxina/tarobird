import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { openWorkspacePage } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

async function installDesktopWakeShim(page: Page) {
  await page.evaluate(() => {
    const vault = new Map<string, { url: string; token?: string }>();
    const state = {
      wakeCalls: [] as Array<{ hostId: string; extraKeys: string[] }>,
      clearCalls: [] as string[],
      nextWakeResult: { ok: true, status: 202 } as Record<string, unknown>,
    };
    Object.defineProperty(window, "__hostWakeFixture", { value: state, configurable: true });
    Object.defineProperty(window, "tarobotDesktop", {
      configurable: true,
      value: {
        version: 1,
        engine: "electron",
        platform: "darwin",
        on: () => () => {},
        openSocket: async () => { throw new Error("unexpected_socket"); },
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === "desktop_host") {
            return { running: false, publicKey: undefined };
          }
          if (command === "desktop_host_wake") {
            const action = String(args.action ?? "");
            if (action === "capabilities") return { available: true };
            if (action === "load") {
              const saved = vault.get(String(args.hostId ?? ""));
              return saved ? { configured: true, url: saved.url, hasToken: Boolean(saved.token) } : { configured: false, hasToken: false };
            }
            if (action === "save") {
              const hostId = String(args.hostId ?? "");
              const url = String(args.url ?? "");
              const prev = vault.get(hostId);
              const token = args.clearToken ? undefined : typeof args.token === "string" ? args.token : prev?.token;
              vault.set(hostId, { url, ...(token ? { token } : {}) });
              return { configured: true, url, hasToken: Boolean(token) };
            }
            if (action === "clear") {
              const hostId = String(args.hostId ?? "");
              state.clearCalls.push(hostId);
              vault.delete(hostId);
              return null;
            }
            if (action === "wake") {
              const hostId = String(args.hostId ?? "");
              const extraKeys = Object.keys(args).filter(k => k !== "action" && k !== "hostId");
              state.wakeCalls.push({ hostId, extraKeys });
              if (!vault.has(hostId)) return { ok: false, kind: "not_configured" };
              return { ...state.nextWakeResult };
            }
            throw new Error("host_wake_request_invalid");
          }
          return undefined;
        },
      },
    });
  });
}

async function pairAndCreateChat(page: Page, hub: HubServer) {
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot_wake','WakeBot','fixture')");
  const conv = await hub.store.createConversation("owner", ["bot_wake"], "Wake VM Chat", "wake_vm");
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await waitForClientOnline(page);
  await expect(page.getByRole("heading", { name: "Wake VM Chat", exact: true })).toBeVisible();
  return conv.id;
}

test("hides Wake on Send settings completely in plain Web browsers", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "host-wake-web-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await pairAndCreateChat(page, hub);
    await openWorkspacePage(page, "连接状态与线路");
    await expect(page.getByRole("dialog", { name: "连接状态与线路", exact: true })).toBeVisible();
    await expect(page.getByText("发送时唤醒主机", { exact: true })).toHaveCount(0);
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Wake on Send configures HTTPS URL + token, wakes only on offline Send (60s cooldown), handles failure retry, and delivers on reconnect", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "host-wake-e2e-"));
  let hub: HubServer | undefined = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const port = Number(new URL(hub.url).port);
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    const convId = await pairAndCreateChat(page, hub);
    await installDesktopWakeShim(page);

    // 1. Open Connection Settings and configure Wake on Send.
    await openWorkspacePage(page, "连接状态与线路");
    const dialog = page.getByRole("dialog", { name: "连接状态与线路", exact: true });
    await expect(dialog).toBeVisible();
    const wakeDetails = dialog.locator("details.host-wake-settings");
    await expect(wakeDetails).toBeVisible();
    await expect(wakeDetails).not.toHaveAttribute("open", "");
    await wakeDetails.locator("summary").click();
    await expect(wakeDetails).toHaveAttribute("open", "");

    // Reject http:// URL.
    await dialog.getByLabel("唤醒地址（https://…）", { exact: true }).fill("http://192.168.1.10/wake");
    await wakeDetails.getByRole("button", { name: "保存", exact: true }).click();
    await expect(wakeDetails.getByRole("alert")).toContainText("https://");

    // Save valid https:// URL + Bearer token.
    await dialog.getByLabel("唤醒地址（https://…）", { exact: true }).fill("https://wake.example.test/vm/start");
    await dialog.getByLabel("访问令牌（可选，以 Authorization: Bearer 发送）", { exact: true }).fill("secret-wake-token");
    await wakeDetails.getByRole("button", { name: "保存", exact: true }).click();
    await expect(wakeDetails.getByText("已保存唤醒设置。", { exact: true })).toBeVisible();
    // Raw token input is cleared and never returned in DOM.
    await expect(dialog.getByLabel("访问令牌（可选，以 Authorization: Bearer 发送）", { exact: true })).toHaveValue("");
    await expect(wakeDetails.getByText("已在本机安全存储中保存访问令牌。", { exact: true })).toBeVisible();

    // Test wake: 202, 401, and 302 redirect.
    await wakeDetails.getByRole("button", { name: "测试唤醒", exact: true }).click();
    await expect(wakeDetails.getByText("唤醒地址已响应（HTTP 202）", { exact: true })).toBeVisible();

    await page.evaluate(() => { (window as any).__hostWakeFixture.nextWakeResult = { ok: false, kind: "http", status: 401 }; });
    await wakeDetails.getByRole("button", { name: "测试唤醒", exact: true }).click();
    await expect(wakeDetails.getByText("唤醒地址返回 401，请检查令牌", { exact: true })).toBeVisible();

    await page.evaluate(() => { (window as any).__hostWakeFixture.nextWakeResult = { ok: false, kind: "redirect" }; });
    await wakeDetails.getByRole("button", { name: "测试唤醒", exact: true }).click();
    await expect(wakeDetails.getByText("唤醒地址返回了跳转，请填写最终地址", { exact: true })).toBeVisible();

    // Reset wakeCalls counter after manual tests and close settings.
    await page.evaluate(() => {
      const f = (window as any).__hostWakeFixture;
      f.wakeCalls.length = 0;
      f.nextWakeResult = { ok: false, kind: "http", status: 403 };
    });
    await dialog.getByRole("button", { name: "返回网络与连接", exact: true }).click();
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(dialog).toBeHidden();

    // 2. Put the Host to sleep (close real HubServer) — background disconnect/reconnect must NEVER call wake!
    await hub.close();
    hub = undefined;
    await expect(page.locator(".offline-banner")).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => (window as any).__hostWakeFixture.wakeCalls.length)).toBe(0);

    // 3. Hit Send while offline -> queues message and triggers wake ONCE (403 failure shows inline alert + Wake again).
    const composer = page.getByPlaceholder(/发消息/);
    await composer.fill("请帮我查看服务状态");
    await composer.press("Enter");

    await expect(page.locator(".queued-message")).toContainText("请帮我查看服务状态");
    await expect(page.locator(".host-wake-inline")).toContainText("唤醒请求失败（HTTP 403），消息仍在待发送队列");
    const callsAfterFirst = await page.evaluate(() => (window as any).__hostWakeFixture.wakeCalls);
    expect(callsAfterFirst.length).toBe(1);
    expect(callsAfterFirst[0].extraKeys).toEqual([]);

    // 4. Second send within 60s cooldown must NOT trigger a second wake call.
    await composer.fill("顺便检查磁盘占用");
    await composer.press("Enter");
    await expect(page.locator(".queued-message")).toHaveCount(2);
    expect(await page.evaluate(() => (window as any).__hostWakeFixture.wakeCalls.length)).toBe(1);

    // 5. Clicking manual "重新唤醒" bypasses cooldown and succeeds (202).
    await page.evaluate(() => { (window as any).__hostWakeFixture.nextWakeResult = { ok: true, status: 202 }; });
    await page.locator(".host-wake-inline").getByRole("button", { name: "重新唤醒", exact: true }).click();
    await expect(page.locator(".host-wake-inline")).toContainText("已请求唤醒主机，上线后自动发送");
    expect(await page.evaluate(() => (window as any).__hostWakeFixture.wakeCalls.length)).toBe(2);

    // 6. Restart the sleeping Host on the exact same port & stateDir -> queued messages flush automatically and wake status disappears!
    hub = await HubServer.start({ stateDir: root, port, clientDir: path.resolve("dist") });
    await expect(page.locator(".host-workspace:not([hidden]) .connection-pill.online")).toBeAttached({ timeout: 20_000 });
    await expect(page.locator(".queued-message")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator(".host-wake-inline")).toHaveCount(0);

    await expect.poll(async () => (await hub!.store.snapshot("owner", convId)).messages.map(m => m.blocks.map(b => b.type === "text" ? b.text : "").join("")), { timeout: 15_000 })
      .toEqual(expect.arrayContaining(["请帮我查看服务状态", "顺便检查磁盘占用"]));
    // Reconnecting never fired any extra wake call.
    expect(await page.evaluate(() => (window as any).__hostWakeFixture.wakeCalls.length)).toBe(2);
  } finally {
    await page.close();
    if (hub) await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
