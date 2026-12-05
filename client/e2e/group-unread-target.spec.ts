import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

async function fixture(page: Page) {
  const root = await mkdtemp(path.join(os.tmpdir(), "group-unread-target-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','研究助手','fixture')");
  const group = await hub.store.createConversation("owner", ["alpha"], "跨主机群", "unread-group", { type: "group" });
  const topic = await hub.store.createConversation("owner", ["alpha"], "话题B", "unread-topic", { type: "group", parentId: group.id });
  await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await waitForClientOnline(page); await showDisconnectedBots(page);
  // The topic has the newest unread, as in the owner's report (preview from 话题B).
  for (let i = 0; i < 3; i++) await hub.store.publishBotMessage("alpha", { conversationId: group.id, blocks: [{ type: "text", text: `群消息 ${i}` }] });
  await new Promise(resolve => setTimeout(resolve, 30));
  for (let i = 0; i < 5; i++) await hub.store.publishBotMessage("alpha", { conversationId: topic.id, blocks: [{ type: "text", text: `话题消息 ${i}` }] });
  return { hub, group, topic, close: async () => { await hub.close(); await rm(root, { recursive: true, force: true }); } };
}

test.describe("phone", () => {
  test.use({ viewport: { width: 411, height: 860 }, isMobile: true, hasTouch: true });
  test("a group row that counts its topics' unread opens where the newest unread is, so reading clears it", async ({ page }) => {
    const { group, close } = await fixture(page);
    try {
      const row = page.locator(`.mh-row[data-conversation-id="${group.id}"]`);
      const back = () => page.getByRole("button", { name: "打开会话列表", exact: true }).click();
      await expect(row.locator(".mh-badge")).toHaveText("8", { timeout: 15_000 });
      await row.click();
      await expect(page.getByRole("heading", { name: "话题B", exact: true })).toBeVisible();
      await expect(page.locator(".message-body").getByText("话题消息 4", { exact: true })).toBeVisible();
      // Read receipts follow a short dwell on the open chat; the window title totals unread.
      await expect(page).toHaveTitle("(3) TaroBird");
      await back();
      await expect(row.locator(".mh-badge")).toHaveText("3");
      await row.click();
      await expect(page.getByRole("heading", { name: group.title, exact: true })).toBeVisible();
      await expect(page.locator(".message-body").getByText("群消息 2", { exact: true })).toBeVisible();
      await expect(page).toHaveTitle("TaroBird");
      await back();
      await expect(row.locator(".mh-badge")).toHaveCount(0);
      // Nothing unread: the row opens the group discussion as before.
      await row.click();
      await expect(page.getByRole("heading", { name: group.title, exact: true })).toBeVisible();
    } finally { await page.close(); await close(); }
  });
});

test.describe("desktop", () => {
  test.use({ viewport: { width: 1360, height: 900 } });
  test("a folded group row opens its newest unread topic; an expanded one still opens the group", async ({ page }) => {
    const { group, topic, close } = await fixture(page);
    try {
      const groupRow = page.locator(`.sidebar .conversation-row[data-conversation-id="${group.id}"]`);
      const topicRow = page.locator(`.sidebar .conversation-row[data-conversation-id="${topic.id}"]`);
      const badge = (row: typeof groupRow) => row.locator(".unread-badge");
      // Expanded: each row counts its own unread and opens itself.
      await expect(badge(groupRow)).toHaveText("3", { timeout: 15_000 });
      await expect(badge(topicRow)).toHaveText("5");
      await groupRow.click();
      await expect(page.getByRole("heading", { name: group.title, exact: true })).toBeVisible();
      await expect(badge(groupRow)).toHaveCount(0);
      await expect(badge(topicRow)).toHaveText("5");
      // Folded: the group row counts the topic too and opens it.
      await page.getByRole("button", { name: `收起「${group.title}」的话题`, exact: true }).click();
      await expect(badge(groupRow)).toHaveText("5");
      await groupRow.click();
      await expect(page.getByRole("heading", { name: "话题B", exact: true })).toBeVisible();
      await expect(badge(groupRow)).toHaveCount(0);
    } finally { await page.close(); await close(); }
  });
});
