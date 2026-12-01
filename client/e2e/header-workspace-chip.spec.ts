import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url); await page.getByLabel("主机名称", { exact: true }).fill("example-mac");
  await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page);
}

test("conversation headers omit the workspace folder label on desktop, ADHD split view and phones", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "header-workspace-chip-"));
  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  try {
    await hub.profile.update({ name: "example-mac", revision: (await hub.profile.read()).revision });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const folder = path.join(root, "project-alpha");
    await hub.store.createConversation("owner", ["alpha"], "与 Alpha Bot 的新对话", "chip", { workspacePath: folder });
    await page.setViewportSize({ width: 1360, height: 900 });
    await pair(page, hub);
    const header = () => page.locator(".host-workspace:not([hidden]) .conversation-header");
    await page.locator(".host-workspace:not([hidden]) .sidebar").getByText("与 Alpha Bot 的新对话", { exact: true }).click();
    await expect(header().getByRole("heading", { level: 1 })).toContainText("与 Alpha Bot 的新对话");
    await expect(header().locator(".header-workspace-name")).toHaveCount(0);
    // Conversation details still expose the configured workspace folder.
    await header().getByRole("button", { name: "查看对话详情", exact: true }).click();
    await expect(page.locator(".details-workspace-row")).toContainText("project-alpha");
    await page.keyboard.press("Escape");

    // ADHD split-view pane headers also omit the workspace folder label.
    await page.getByRole("button", { name: "打开 ADHD 模式", exact: true }).click();
    await page.getByRole("checkbox", { name: "加入面板：example-mac · 与 Alpha Bot 的新对话", exact: true }).check();
    const adhdHeader = page.locator(".adhd-card .conversation-header").first();
    await expect(adhdHeader).toBeVisible();
    await expect(adhdHeader.locator(".header-workspace-name")).toHaveCount(0);
    await page.getByRole("button", { name: "返回聊天", exact: true }).click();

    // Phone behavior from #317 stays preserved.
    await page.setViewportSize({ width: 390, height: 844 });
    await selectConversation(page, "与 Alpha Bot 的新对话");
    await expect(header().locator(".header-workspace-name")).toHaveCount(0);
    const title = header().getByRole("heading", { level: 1 });
    await expect(title).toBeVisible();
    expect(await title.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
