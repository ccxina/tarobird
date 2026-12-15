import { expect, test, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { HubServer } from "../../src/hub/server.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { mobileHome, openWorkspacePage, waitForClientOnline } from "./fixtures/mobile.js";
import { openStartPage } from "./fixtures/side-panel.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

// #724: a plugin installed while one Host is selected stays installed, with the
// same saved data, when a conversation on another Host is open.

test.use({ serviceWorkers: "block" });

const workspace = (page: Page) => page.locator(".host-workspace:not([hidden])");
const NOTE = "在主机 A 写下的速记";

async function pairHost(page: Page, hub: HubServer, name: string, add: boolean, phone: boolean) {
  await hub.store.db.run(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (!add) {
    await page.goto(hub.url);
  } else if (phone) {
    await mobileHome(page).getByRole("button", { name: "我的", exact: true }).click();
    await mobileHome(page).getByRole("button", { name: "设备与网络", exact: true }).click();
    await page.getByRole("dialog", { name: "设备与网络", exact: true }).getByRole("button", { name: /^此设备连接另一台主机/ }).click();
  } else {
    await clickAppAction(page, "连接另一台主机", workspace(page).getByRole("button", { name: "连接另一台主机", exact: true }));
  }
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  if (phone) await expect(mobileHome(page)).toBeVisible();
  else await waitForClientOnline(page);
}

async function installScratchpad(page: Page) {
  const modal = page.getByRole("region", { name: "插件市场", exact: true }).or(page.getByRole("dialog", { name: "插件市场", exact: true }));
  await expect(modal).toBeVisible();
  const card = modal.locator('[data-plugin-id="tarobird.quick-scratchpad"]').first();
  await card.getByRole("button", { name: "安装" }).click();
  await modal.locator(".plugin-consent-box").getByRole("button", { name: "确认并安装" }).click();
  await expect(card.getByRole("button", { name: "打开" })).toBeVisible();
  return card;
}

const scratchpad = (page: Page) => page.frameLocator(".plugin-sandbox-frame:visible").frameLocator("iframe").locator("#pad");

async function startHubs(root: string) {
  const hubA = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist"), pluginArtifactsDir: path.resolve("../dist/plugins") });
  const hubB = await HubServer.start({ stateDir: path.join(root, "b"), origins: [hubA.url] });
  await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha 助手','fixture',1)");
  await hubA.store.createConversation("owner", ["alpha"], "主机 A 的对话", "host_a_chat");
  await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('beta','Beta 助手','fixture',1)");
  await hubB.store.createConversation("owner", ["beta"], "主机 B 的对话", "host_b_chat");
  return { hubA, hubB };
}

test("desktop: Host B gets a separate plugin session with the device data saved under Host A", async ({ browser }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "plugins-device-desktop-"));
  const { hubA, hubB } = await startHubs(root);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    await pairHost(page, hubA, "主机 A", false, false);
    await workspace(page).locator(".conversation-row").filter({ has: page.getByText("主机 A 的对话", { exact: true }) }).click();
    await openWorkspacePage(page, "插件市场");
    await installScratchpad(page);
    await page.keyboard.press("Escape");
    await (await openStartPage(page)).getByRole("button", { name: "速记面板", exact: true }).click();
    await expect(page.locator("aside.plugin-side-panel")).toBeVisible();
    await scratchpad(page).fill(NOTE);
    await scratchpad(page).evaluate(el => { el.dataset.session = "first"; });

    await pairHost(page, hubB, "主机 B", true, false);
    await workspace(page).locator(".conversation-row").filter({ has: page.getByText("主机 B 的对话", { exact: true }) }).click();
    await expect(workspace(page).getByRole("heading", { name: "主机 B 的对话", exact: true, level: 1 })).toBeVisible();
    await (await openStartPage(page)).getByRole("button", { name: "速记面板", exact: true }).click();
    await expect(workspace(page).locator("aside.plugin-side-panel")).toBeVisible();
    await expect(scratchpad(page)).toHaveValue(NOTE);
    await expect(scratchpad(page)).not.toHaveAttribute("data-session", "first");
  } finally {
    await context.close();
    await hubA.close();
    await hubB.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("phone: the Me tab offers the plugin while Host B is selected, with its data", async ({ browser }) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "plugins-device-phone-"));
  const { hubA, hubB } = await startHubs(root);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    await pairHost(page, hubA, "主机 A", false, true);
    await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
    await mobileHome(page).getByRole("button", { name: /插件市场/ }).click();
    const card = await installScratchpad(page);
    await card.getByRole("button", { name: "打开" }).click();
    const sheet = page.locator("dialog.plugin-mobile-sheet[open]");
    await expect(sheet).toBeVisible();
    await scratchpad(page).fill(NOTE);
    expect(await page.evaluate(() => !window.dispatchEvent(new Event("tarocub-native-back", { cancelable: true })))).toBe(true);
    await expect(sheet).toHaveCount(0);

    await pairHost(page, hubB, "主机 B", true, true);
    await mobileHome(page).getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "我的", exact: true }).click();
    const entry = mobileHome(page).getByRole("button", { name: /速记面板/ });
    await expect(entry).toBeVisible();
    await entry.click();
    await expect(sheet).toBeVisible();
    await expect(scratchpad(page)).toHaveValue(NOTE);
  } finally {
    await context.close();
    await hubA.close();
    await hubB.close();
    await rm(root, { recursive: true, force: true });
  }
});
