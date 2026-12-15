import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";

test.use({ serviceWorkers: "block" });
const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const sidebar = (page: Page) => workspace(page).locator(".sidebar");

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) await clickAppAction(page, "连接另一台主机", workspace(page).getByRole("button", { name: "连接另一台主机", exact: true }));
  else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect(workspace(page).locator(".connection-pill.online")).toBeAttached();
}

test("最近 lists every Host's conversations in one list, newest first, with the Host under the time (#744)", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 860 });
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-recent-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('gamma','Gamma Bot','fixture',1)");
    const oldest = await a.store.createConversation("owner", ["alpha"], "周报整理", "a_old");
    const middle = await b.store.createConversation("owner", ["gamma"], "部署检查", "b_mid");
    const newest = await a.store.createConversation("owner", ["alpha"], "合同条款核对", "a_new");
    await pair(page, a, "macmini");
    await pair(page, b, "studio-b", true);
    await a.store.publishBotMessage("alpha", { conversationId: oldest.id, blocks: [{ type: "text", text: "周报好了" }] });
    await new Promise(resolve => setTimeout(resolve, 30));
    await b.store.publishBotMessage("gamma", { conversationId: middle.id, blocks: [{ type: "text", text: "部署完成" }] });
    await new Promise(resolve => setTimeout(resolve, 30));
    await a.store.publishBotMessage("alpha", { conversationId: newest.id, blocks: [{ type: "text", text: "条款核对完" }] });

    const views = sidebar(page).getByRole("group", { name: "列表排列方式", exact: true });
    await views.getByRole("button", { name: "最近", exact: true }).click();
    await expect(views.getByRole("button", { name: "最近", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(views.getByRole("button", { name: "按对话", exact: true })).toHaveAttribute("aria-pressed", "false");
    const list = sidebar(page).locator(".recent-sidebar");
    const rows = list.locator(".conversation-row");
    await expect(rows.locator("strong")).toHaveText(["合同条款核对", "部署检查", "周报整理"]);
    await expect(rows.locator(".inbox-row-host")).toHaveText(["macmini", "studio-b", "macmini"]);
    // No folder or Host headings: one flat list.
    await expect(list.locator(".folder-section, .sidebar-list-heading, .host-section")).toHaveCount(0);

    // Pairing opened B's only chat, so its visible first reply is read.
    const deployment = list.locator(`.conversation-row[data-conversation-id="${middle.id}"]`);
    await expect(deployment).toHaveAttribute("aria-current", "page");
    await expect(deployment).toContainText("部署完成");
    await expect(deployment.locator(".unread-badge")).toHaveCount(0);

    // Move away before publishing to B again. A selection in a hidden Host
    // workspace must not consume the newer reply.
    const weekly = list.locator(`.conversation-row[data-conversation-id="${oldest.id}"]`);
    await weekly.click();
    await expect(workspace(page).getByRole("heading", { name: "周报整理", exact: true })).toBeVisible();
    await expect(weekly.locator(".unread-badge")).toHaveCount(0);
    await b.store.publishBotMessage("gamma", { conversationId: middle.id, blocks: [{ type: "text", text: "又部署了一次" }] });
    await expect(rows.locator("strong")).toHaveText(["部署检查", "合同条款核对", "周报整理"]);

    // Both Hosts contribute an unread row while the already-read current chat is excluded.
    const filters = sidebar(page).getByRole("group", { name: "筛选会话", exact: true });
    const unread = filters.getByRole("button", { name: /^未读/ });
    await expect(sidebar(page).getByLabel("筛选运行主机", { exact: true })).toHaveValue("");
    await unread.click();
    await expect(rows.locator("strong")).toHaveText(["部署检查", "合同条款核对"]);
    await expect(rows.locator(".inbox-row-host")).toHaveText(["studio-b", "macmini"]);
    await expect(rows.locator(".unread-badge")).toHaveText(["1", "1"]);
    await expect(unread.locator(".sidebar-unread-total")).toHaveText("2");
    await filters.getByRole("button", { name: "全部", exact: true }).click();

    // The choice survives a reload.
    await page.reload();
    await expect(sidebar(page).getByRole("group", { name: "列表排列方式", exact: true }).getByRole("button", { name: "最近", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(sidebar(page).locator(".recent-sidebar .conversation-row strong")).toHaveText(["部署检查", "合同条款核对", "周报整理"]);

    // Back to 按对话 restores the grouped list.
    await sidebar(page).getByRole("group", { name: "列表排列方式", exact: true }).getByRole("button", { name: "按对话", exact: true }).click();
    await expect(sidebar(page).locator(".recent-sidebar")).toHaveCount(0);
  } finally {
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});
