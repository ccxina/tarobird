import { expect, test } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { mobileHome, openMobileHome, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

test("desktop and phone Recent show topic rows and rank a later reply completion by activity", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 860 });
  const root = await mkdtemp(path.join(os.tmpdir(), "recent-topics-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    const group = await hub.store.createConversation("owner", ["alpha"], "验收群组", "group", { type: "group" });
    const older = await hub.store.createConversation("owner", ["alpha"], "较早话题", "older", { type: "group", parentId: group.id });
    await expect.poll(Date.now).toBeGreaterThan(group.createdAt);
    const blocks = [{ type: "text" as const, text: "构建检查" }];
    const reply = await hub.store.publishBotMessage("alpha", { conversationId: older.id, blocks, status: "streaming" });
    await expect.poll(Date.now).toBeGreaterThan(reply.createdAt);
    const newer = await hub.store.createConversation("owner", ["alpha"], "较新话题", "newer", { type: "group", parentId: group.id });
    await hub.store.publishBotMessage("alpha", { conversationId: newer.id, blocks: [{ type: "text", text: "整理结果" }] });

    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Fixture Host");
    await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);

    const workspace = page.locator(".host-workspace:not([hidden])");
    const sidebar = workspace.locator(".sidebar");
    await sidebar.getByRole("button", { name: "最近", exact: true }).click();
    const desktop = sidebar.locator(".recent-sidebar");
    const groupRow = desktop.locator(`[data-conversation-id="${group.id}"]`);
    const topicRow = desktop.locator(`[data-conversation-id="${older.id}"]`);
    await expect(desktop.locator(".conversation-row strong")).toHaveText([newer.title, older.title, group.title]);
    await expect(topicRow).toContainText(group.title);
    await groupRow.click();
    await expect(workspace.getByRole("heading", { name: group.title, exact: true })).toBeVisible();

    await hub.store.publishBotMessage("alpha", { id: reply.id, conversationId: older.id, blocks, status: "complete" });
    const expected = [older.title, newer.title, group.title];
    await expect(desktop.locator(".conversation-row strong")).toHaveText(expected);
    await expect(topicRow.locator(".unread-badge")).toHaveText("1");
    await expect(groupRow.locator(".unread-badge")).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await openMobileHome(page);
    const phone = mobileHome(page);
    await phone.getByRole("button", { name: "最近对话", exact: true }).click();
    const list = phone.locator(".mh-recent-list");
    await expect(list.locator(".mh-row-title")).toHaveText(expected);
    await expect(list.locator(`[data-conversation-id="${older.id}"] .mh-row-tag`)).toHaveText(group.title);
    await expect(list.locator(`[data-conversation-id="${group.id}"] .mh-badge`)).toHaveCount(0);
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
