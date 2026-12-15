import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { setListOption } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const sidebar = (page: Page) => workspace(page).locator(".sidebar");
const hostSelect = (page: Page) => sidebar(page).getByLabel("筛选运行主机", { exact: true });

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })]);
  if (add) await clickAppAction(page, "连接另一台主机");
  else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect(workspace(page).locator(".connection-pill.online")).toBeAttached();
}

async function seed(hub: HubServer, prefix: string, ...titles: string[]) {
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,?,1)", [prefix, `${prefix} Assistant`, "fixture"]);
  return Promise.all(titles.map(title => hub.store.createConversation("owner", [prefix], title, title.replaceAll(" ", "_"))));
}

async function expectScope(page: Page, label: string, ...ids: string[]) {
  // Read the selector and the actual visible rows from the same active sidebar.
  await expect.poll(() => sidebar(page).evaluate(el => ({
    host: el.querySelector<HTMLSelectElement>(".host-controls select")?.selectedOptions[0]?.text,
    rows: Array.from(el.querySelectorAll<HTMLElement>(".conversation-row[data-conversation-id]"))
      .filter(row => row.getClientRects().length > 0)
      .map(row => row.dataset.conversationId).sort(),
  }))).toEqual({ host: label, rows: ids.sort() });
}

test("desktop host scope survives ordinary navigation, background updates and reconnect with an empty list", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-host-scope-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  let offline = false;
  const sockets = new Set<WebSocketRoute>();
  try {
    const [alpha, alphaNext] = await seed(a, "alpha", "Alpha Chat", "Alpha Next");
    const [bravo] = await seed(b, "bravo", "Bravo Chat");
    await page.route(a.url + "/health", route => offline ? route.abort("internetdisconnected") : route.continue());
    await page.routeWebSocket(a.url.replace("http", "ws") + "/ws", socket => {
      if (offline) { void socket.close({ code: 1012 }); return; }
      sockets.add(socket);
      const server = socket.connectToServer();
      socket.onClose(() => { sockets.delete(socket); return server.close(); });
    });
    await pair(page, a, "Fixture Alpha");
    await pair(page, b, "Fixture Bravo", true);
    await setListOption(page, "显示未连接 Bot", true);
    await expectScope(page, "全部主机", alpha.id, alphaNext.id, bravo.id);
    await hostSelect(page).selectOption({ label: "Fixture Alpha" });
    await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);

    await test.step("ordinary conversation and layout navigation", async () => {
      await sidebar(page).getByRole("button", { name: /^Alpha Next/ }).click();
      await expect(workspace(page).getByRole("heading", { name: "Alpha Next", exact: true })).toBeVisible();
      await sidebar(page).getByRole("button", { name: "按对话", exact: true }).click();
      await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);
    });
    await test.step("unread update from the other paired host", async () => {
      await b.store.publishBotMessage("bravo", { conversationId: bravo.id, blocks: [{ type: "text", text: "Background fixture reply" }] });
      await expect(page).toHaveTitle("(1) TaroBird");
      await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);
    });
    const disconnect = async () => {
      offline = true;
      await Promise.all([...sockets].map(socket => socket.close({ code: 1012, reason: "fixture link down" })));
      await expect(workspace(page).locator(".connection-pill.online")).toHaveCount(0);
    };
    const reconnect = async () => {
      offline = false;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(workspace(page).locator(".connection-pill.online")).toBeAttached({ timeout: 20_000 });
    };
    await test.step("same pairing offline, then empty and populated after reconnects", async () => {
      await disconnect();
      await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);
      for (const chat of [alpha, alphaNext]) await a.store.updateConversation("owner", chat.id, { archived: true });
      await reconnect();
      await expectScope(page, "Fixture Alpha");
      await disconnect();
      await a.store.updateConversation("owner", alpha.id, { archived: false });
      await reconnect();
      await expectScope(page, "Fixture Alpha", alpha.id);
    });

    await test.step("Unread keeps an empty host scope until All hosts is selected explicitly", async () => {
      await hostSelect(page).selectOption("");
      await expectScope(page, "全部主机", alpha.id, bravo.id);
      await hostSelect(page).selectOption({ label: "Fixture Alpha" });
      await sidebar(page).getByRole("button", { name: /^未读/ }).click();
      await expectScope(page, "Fixture Alpha");
      await expect(page).toHaveTitle("(1) TaroBird");
      await hostSelect(page).selectOption("");
      await expectScope(page, "全部主机", bravo.id);
    });
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop navigation keeps the selected host for an in-scope link and widens for a cross-host link or removal", async ({ page }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-host-navigation-"));
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
  const c = await HubServer.start({ stateDir: path.join(root, "c"), origins: [a.url] });
  try {
    const [alpha, alphaNext] = await seed(a, "alpha", "Alpha Chat", "Alpha Next");
    const [bravo] = await seed(b, "bravo", "Bravo Chat");
    const [charlie] = await seed(c, "charlie", "Charlie Chat");
    await pair(page, a, "Fixture Alpha");
    await pair(page, b, "Fixture Bravo", true);
    await pair(page, c, "Fixture Charlie", true);
    await setListOption(page, "显示未连接 Bot", true);
    await expectScope(page, "全部主机", alpha.id, alphaNext.id, bravo.id, charlie.id);
    const link = async (label: string, id: string, title: string) => {
      const host = await hostSelect(page).getByRole("option", { name: label, exact: true }).getAttribute("value");
      expect(host).toBeTruthy();
      await page.evaluate(({ host, id }) => { location.hash = new URLSearchParams({ host: host!, conversation: id }).toString(); }, { host, id });
      await expect(workspace(page).getByRole("heading", { name: title, exact: true })).toBeVisible();
    };
    await hostSelect(page).selectOption({ label: "Fixture Alpha" });
    await sidebar(page).getByRole("button", { name: /^Alpha Chat/ }).click();
    await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);
    await link("Fixture Alpha", alphaNext.id, "Alpha Next");
    await expectScope(page, "Fixture Alpha", alpha.id, alphaNext.id);

    await link("Fixture Bravo", bravo.id, "Bravo Chat");
    await expectScope(page, "全部主机", alpha.id, alphaNext.id, bravo.id, charlie.id);

    await hostSelect(page).selectOption({ label: "Fixture Alpha" });
    await clickAppAction(page, "设备与网络");
    const network = page.getByRole("dialog", { name: "设备与网络", exact: true });
    await network.getByRole("button", { name: "此设备的连接", exact: true }).click();
    const manager = page.getByRole("dialog", { name: "此设备的连接", exact: true });
    await manager.locator(".host-manager-row").filter({ hasText: "Fixture Alpha" }).getByRole("button", { name: "从此设备移除", exact: true }).click();
    await page.getByRole("dialog", { name: "从此设备移除「Fixture Alpha」？", exact: true })
      .getByRole("button", { name: "确认移除", exact: true }).click();
    await expect(manager.locator(".host-manager-row")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await network.getByRole("button", { name: "关闭设备与网络", exact: true }).click();
    await expect(hostSelect(page).getByRole("option", { name: "Fixture Alpha" })).toHaveCount(0);
    await expectScope(page, "全部主机", bravo.id, charlie.id);
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await c.close();
    await rm(root, { recursive: true, force: true });
  }
});
