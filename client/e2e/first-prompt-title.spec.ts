import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test, type Page } from "@playwright/test";
import { initializeHost } from "../../src/host-cli/setup.js";
import { HubServer } from "../../src/hub/server.js";
import { startHubControl } from "../../src/hub/service.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { mobileHome, selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });
const placeholder = "与 Sol 的新对话";
const desktopRow = (page: Page, title: string) =>
  page.locator(".conversation-row").filter({ has: page.getByText(title, { exact: true }) });
const phoneTitle = (page: Page, title: string) =>
  mobileHome(page).locator(".mh-row-title").and(page.getByText(title, { exact: true }));

async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  const code = page.getByLabel("配对码", { exact: true });
  await hub.auth.approve(await code.innerText(), "local-owner");
  await expect(code).toBeHidden({ timeout: 15_000 });
  await waitForClientOnline(page);
  await showDisconnectedBots(page);
}

async function createDirect(page: Page, name?: string) {
  await clickAppAction(page, "新建对话", page.getByRole("button", { name: "新建对话", exact: true }).last());
  const dialog = page.getByRole("dialog", { name: "新建对话", exact: true });
  await dialog.getByRole("checkbox", { name: /Sol/ }).check();
  if (name !== undefined) await dialog.getByPlaceholder("为这段对话起个名字").fill(name);
  await dialog.getByRole("button", { name: "创建对话", exact: true }).click();
  await expect(page.getByRole("heading", { name: name ?? placeholder, exact: true, level: 1 })).toBeVisible();
}

async function send(page: Page, text: string) {
  await page.getByRole("textbox", { name: "消息", exact: true }).fill(text);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(page.locator(".message.user").getByText(text, { exact: true })).toBeVisible();
}

test("syncs first-prompt titles across two paired clients and preserves explicit titles", async ({ page, browser }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "first-prompt-e2e-"));
  await initializeHost(root, "Title Fixture");
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  const phoneContext = await browser.newContext({ locale: "zh-CN", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  const phone = await phoneContext.newPage();
  let stopControl: (() => Promise<void>) | undefined;
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','Sol','fixture')");
    await pair(page, hub);
    await pair(phone, hub);

    await createDirect(page);
    await expect(phoneTitle(phone, placeholder)).toBeVisible();
    const firstTitle = "帮我修 Windows 对话列表跳动";
    await send(page, `${firstTitle}。再补测试。`);
    await expect(page.getByRole("heading", { name: firstTitle, exact: true })).toBeVisible();
    await expect(desktopRow(page, firstTitle)).toBeVisible();
    await expect(phoneTitle(phone, firstTitle)).toBeVisible();
    await send(page, "这条后续消息不会改标题");
    await expect(desktopRow(page, firstTitle)).toBeVisible();
    await expect(phoneTitle(phone, firstTitle)).toBeVisible();

    await createDirect(page);
    await desktopRow(page, placeholder).press("F2");
    const rename = page.getByRole("dialog", { name: "重命名对话", exact: true });
    await rename.getByRole("textbox", { name: "对话名称", exact: true }).fill("手动名称");
    await rename.getByRole("button", { name: "保存", exact: true }).click();
    await expect(rename).toBeHidden();
    await expect(phoneTitle(phone, "手动名称")).toBeVisible();
    await send(page, "先手动改名之后的第一条消息");
    await expect(page.getByRole("heading", { name: "手动名称", exact: true })).toBeVisible();

    await createDirect(page, placeholder);
    await send(page, "名称和占位文字相同也是显式命名");
    await expect(page.getByRole("heading", { name: placeholder, exact: true })).toBeVisible();

    stopControl = await startHubControl(root, {
      running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey,
    }, () => {}, { enrollController: value => hub.enrollLocalController(value) });
    const exec = promisify(execFile);
    const cli = (...args: string[]) => exec(process.execPath, [
      "--import", "tsx", "src/index.ts", ...args, "--state-dir", root, "--json",
    ], { cwd: path.resolve("..") });
    await cli("enroll");
    const { stdout } = await cli("conversations", "create", "--bot", "bot");
    const cliChat = JSON.parse(stdout).conversation;
    expect(cliChat.title).toBe(placeholder);
    await page.locator(`.conversation-row[data-conversation-id="${cliChat.id}"]`).click();
    await send(page, "Check the Windows conversation list after the next restart.");
    const cliTitle = "Check the Windows conversation list";
    await expect(phoneTitle(phone, cliTitle)).toBeVisible();
    expect((await hub.store.conversations("owner")).find(c => c.id === cliChat.id)?.title).toBe(cliTitle);

    await Promise.all([page.reload(), phone.reload()]);
    await Promise.all([waitForClientOnline(page), waitForClientOnline(phone)]);
    for (const title of [firstTitle, "手动名称", placeholder, cliTitle]) {
      await expect(desktopRow(page, title)).toBeVisible();
      await expect(phoneTitle(phone, title)).toBeVisible();
    }
    await selectConversation(phone, firstTitle);
    await expect(phone.locator(".message.user")).toHaveCount(2);
  } finally {
    await phoneContext.close();
    await stopControl?.();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const entry of ["rename", "settings"] as const) {
  test(`saving the displayed name from ${entry} keeps it after the first prompt`, async ({ page }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "saved-chat-title-"));
    await initializeHost(root, "Title Fixture");
    const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
    try {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','Sol','fixture')");
      await pair(page, hub);
      await createDirect(page);
      if (entry === "rename") {
        await desktopRow(page, placeholder).press("F2");
        const dialog = page.getByRole("dialog", { name: "重命名对话", exact: true });
        await dialog.getByRole("button", { name: "保存", exact: true }).click();
        await expect(dialog).toBeHidden();
      } else {
        await clickAppAction(page, "对话设置", page.getByRole("button", { name: "对话设置", exact: true }));
        const save = page.getByRole("button", { name: "保存名称", exact: true });
        await expect(save).toBeEnabled();
        await save.click();
        await expect(page.getByText("对话名称已保存", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "关闭对话设置", exact: true }).click();
      }
      await send(page, "Keep my chosen title");
      expect((await hub.store.conversations("owner")).find(chat => chat.botIds.includes("bot"))?.title).toBe(placeholder);
      await page.reload();
      await waitForClientOnline(page);
      await expect(desktopRow(page, placeholder)).toBeVisible();
    } finally {
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
