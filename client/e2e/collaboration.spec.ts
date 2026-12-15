import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { openWorkspacePage, waitForClientOnline } from "./fixtures/mobile.js";

// #847: the Team work 「旧版 Agent Bus」 button is the only legacy Agent Bus entry.
// 运行状态 keeps its managed-Bot actions but no longer opens 协作设置, and 详细概览
// has no 协作流程 tab. The Host keeps the Bot's saved collaboration config.
test("运行状态 has no 协作设置 entry and 详细概览 no 协作流程 tab on desktop and phone", async ({ page, browser }, info) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "client-collaboration-")), home = path.join(root, "home"); await mkdir(home);
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist"), managedBots: { entrypoint: path.resolve("../dist/src/index.js"), env: { PATH: process.env.PATH, HOME: home, CODEX_EXECUTABLE: process.execPath } } });
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }), phone = await phoneContext.newPage();
  const errors: string[] = []; for (const device of [page, phone]) device.on("pageerror", (error) => errors.push(error.message));
  async function pair(device: Page) {
    await device.goto(hub.url); await preparePairing(device, hub); await device.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await device.getByLabel("配对码", { exact: true }).innerText(), "local-owner"); await device.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(device); await openWorkspacePage(device, "运行状态");
  }
  try {
    const bot = await hub.botManager!.create("owner", { requestId: "collaboration_entry", name: "协调助手", engine: "codex", model: "", effort: "", workspace: "" });
    await expect.poll(async () => (await hub.store.bots("owner")).filter((item) => item.online).length, { timeout: 15000 }).toBe(1);
    const config = path.join(root, "hub", "bots", bot.id, "config.json"), saved = await readFile(config, "utf8");
    for (const device of [page, phone]) {
      await pair(device);
      const card = device.locator(".operation-bot").filter({ hasText: "协调助手" });
      // A managed Bot used to show 协作设置 first; the remaining actions are unchanged.
      await expect(card.locator(".quick-actions > button")).toHaveText(["详细概览", "运行记录", "服务详情", "空闲后重启"]);
      await expect(device.getByRole("button", { name: "协作设置", exact: true })).toHaveCount(0);
      await device.locator(".operations-panel").evaluate((el) => { el.scrollTop = 0; });
      await card.screenshot({ path: info.outputPath(device === page ? "operations-card-desktop.png" : "operations-card-phone.png") });
      await card.getByRole("button", { name: "详细概览", exact: true }).click();
      await expect(device.getByRole("navigation", { name: "概览分类" }).getByRole("button")).toHaveText(["当前活动", "定时任务", "日/月用量"]);
      await expect(device.locator(".collaboration-panel")).toHaveCount(0);
    }
    // UI only: the Bot's saved collaboration config is unchanged.
    expect(await readFile(config, "utf8")).toBe(saved);
    expect(errors).toEqual([]);
  } finally { await phoneContext.close(); await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
