import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import type { WorkbenchBroker } from "../../src/hub/workbench.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { workbenchContentTargets } from "./fixtures/workbench-targets.js";

const panel = (page: Page) => page.getByRole("complementary", { name: "工作台", exact: true });
const note = (page: Page) => panel(page).getByRole("textbox", { name: "笔记内容", exact: true });
const save = (page: Page) => panel(page).getByRole("button", { name: "保存到主机", exact: true });

async function hostList(page: Page) {
  await panel(page).getByRole("button", { name: "新建内容", exact: true }).click();
  await panel(page).getByRole("button", { name: "从主机打开", exact: true }).click();
  return page.getByRole("dialog", { name: "从主机打开", exact: true });
}

test.use({ serviceWorkers: "block" });
test("two paired App profiles continue editing Host notes and whiteboards with their image assets", async ({ page: a, browser }) => {
  test.setTimeout(100_000);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "workbench-host-copy-app-"));
  const hub = await HubServer.start({ stateDir, clientDir: process.env.TAROBIRD_HOST_COPY_CLIENT_DIR ?? path.resolve("dist") });
  const profileB = await browser.newContext({ serviceWorkers: "block", locale: "zh-CN", viewport: { width: 1360, height: 900 } });
  const b = await profileB.newPage();
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('fixture','Fixture Bot','fixture')");
    const chat = await hub.store.createConversation("owner", ["fixture"], "Workbench continuity fixture", "workbench-copy");
    const enter = async (page: Page) => {
      await waitForClientOnline(page); await showDisconnectedBots(page); await selectConversation(page, chat.title);
      await page.getByRole("button", { name: "工作台", exact: true }).click(); await expect(panel(page)).toBeVisible();
    };
    const pair = async (page: Page) => {
      await page.goto(hub.url); await preparePairing(page, hub);
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
      await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
      await enter(page);
    };
    const open = async (page: Page, title: string) => {
      const dialog = await hostList(page);
      await dialog.locator(".workbench-start-row").filter({ hasText: title }).click();
      await expect(dialog).toHaveCount(0);
    };
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ioAAAAASUVORK5CYII=";
    const boardFile = { type: "excalidraw", version: 2, appState: {}, elements: [{
      id: "fixture-picture", type: "image", fileId: "picture", status: "saved", scale: [1, 1], x: 20, y: 20, width: 100, height: 100,
      angle: 0, strokeColor: "#000000", backgroundColor: "transparent", strokeWidth: 1, strokeStyle: "solid", fillStyle: "solid", opacity: 100,
      roughness: 0, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, index: "a0", isDeleted: false,
      boundElements: null, updated: 1, link: null, locked: false,
    }], files: { picture: { id: "picture", mimeType: "image/png", dataURL: png, created: 1 } } };
    const put = async (page: Page) => {
      const response = page.waitForResponse(value => value.request().method() === "PUT" && value.url().includes("/workbench-copies/"));
      await save(page).click();
      return response;
    };

    await pair(a);
    await panel(a).locator('input[accept^=".md"]').setInputFiles({ name: "Fixture.md", mimeType: "text/markdown", buffer: Buffer.from("# On device A\n") });
    await expect(note(a)).toHaveValue("# On device A\n");
    const empty = await hostList(a);
    await expect(empty.getByText("此对话没有已保存到主机的笔记或白板。")).toBeVisible();
    await empty.getByRole("button", { name: "关闭", exact: true }).click();
    expect((await put(a)).ok()).toBe(true);
    await expect(panel(a).getByText("已保存到主机 · 版本 1", { exact: true })).toBeVisible();
    const noteTabs = (page: Page) => panel(page).getByRole("tab", { name: "Fixture.md", exact: true });
    await open(a, "Fixture.md");
    await expect(noteTabs(a)).toHaveCount(1);
    await note(a).fill("# Private newer draft\n");
    await expect(panel(a).getByText("主机版本 1 · 有本机更改", { exact: true })).toBeVisible();
    await open(a, "Fixture.md");
    await expect(note(a)).toHaveValue("# On device A\n");
    await expect(noteTabs(a)).toHaveCount(2);
    await open(a, "Fixture.md");
    await expect(noteTabs(a)).toHaveCount(2);
    await noteTabs(a).first().click();
    await expect(note(a)).toHaveValue("# Private newer draft\n");

    await panel(a).getByRole("button", { name: "新建内容", exact: true }).click();
    await panel(a).getByRole("button", { name: "新建白板", exact: true }).click();
    await panel(a).locator('.workbench-pane:visible input[type="file"]').setInputFiles({ name: "Fixture board.excalidraw", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(boardFile)) });
    await expect(panel(a).getByRole("tab", { name: "Fixture board", exact: true })).toBeVisible();
    const firstBoard = await put(a);
    expect(firstBoard.ok()).toBe(true);
    expect(firstBoard.request().postDataJSON().content.files.picture.dataURL).toBe(png);
    await expect(panel(a).getByText("已保存到主机 · 版本 1", { exact: true })).toBeVisible();
    await a.goto("about:blank");

    await pair(b);
    await open(b, "Fixture.md");
    await expect(note(b)).toHaveValue("# On device A\n");
    await open(b, "Fixture.md");
    await expect(noteTabs(b)).toHaveCount(1);
    await note(b).fill("# Edited on device B\n");
    await expect(panel(b).getByText("主机版本 1 · 有本机更改", { exact: true })).toBeVisible();
    await open(b, "Fixture.md");
    await expect(note(b)).toHaveValue("# On device A\n");
    await expect(noteTabs(b)).toHaveCount(2);
    await open(b, "Fixture.md");
    await expect(noteTabs(b)).toHaveCount(2);
    await noteTabs(b).last().click({ button: "right" });
    await b.getByRole("menu", { name: "标签选项", exact: true }).getByRole("button", { name: "重命名", exact: true }).click();
    await panel(b).getByLabel("重命名标签", { exact: true }).fill("Local title only.md");
    await panel(b).getByRole("dialog").getByRole("button", { name: "保存", exact: true }).click();
    await expect(panel(b).getByRole("tab", { name: "Local title only.md", exact: true })).toHaveCount(1);
    await open(b, "Fixture.md");
    await expect(note(b)).toHaveValue("# On device A\n");
    await expect(noteTabs(b)).toHaveCount(2);
    await open(b, "Fixture.md");
    await expect(noteTabs(b)).toHaveCount(2);
    await noteTabs(b).first().click();
    await expect(note(b)).toHaveValue("# Edited on device B\n");
    const interrupted = "**/workbench-copies/*";
    await b.route(interrupted, route => route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.continue());
    await save(b).click();
    await expect(panel(b).getByRole("alert")).toBeVisible();
    await expect(note(b)).toHaveValue("# Edited on device B\n");
    await expect(panel(b).getByText("主机版本 1 · 有本机更改", { exact: true })).toBeVisible();
    await b.unroute(interrupted);
    expect((await put(b)).ok()).toBe(true);
    await expect(panel(b).getByText("已保存到主机 · 版本 2", { exact: true })).toBeVisible();
    await open(b, "Fixture board");
    const broker = (hub as unknown as { workbench: WorkbenchBroker }).workbench;
    const actor = { userId: "owner", conversationId: chat.id, validate: async () => undefined };
    await expect.poll(async () => (await workbenchContentTargets(broker, actor)).flatMap(target => target.tabs).filter(tab => tab.title === "Fixture board").length).toBe(1);
    const window = (await workbenchContentTargets(broker, actor)).find(target => target.tabs.some(tab => tab.title === "Fixture board"))!;
    const tab = window.tabs.find(value => value.title === "Fixture board")!;
    const target = { deviceId: window.deviceId, windowId: window.windowId, tabId: tab.id };
    expect(await broker.request(actor, { target, requestId: "edit-fixture-board", operation: "whiteboard.patch", expectedRevision: tab.revision,
      payload: { ops: [{ op: "add", id: "device-b-rectangle", type: "rectangle", x: 160, y: 20, width: 100, height: 60 }] },
    })).toMatchObject({ status: "applied", saved: true });
    const boardTabs = panel(b).getByRole("tab", { name: "Fixture board", exact: true });
    await open(b, "Fixture board");
    await expect(boardTabs).toHaveCount(2);
    await open(b, "Fixture board");
    await expect(boardTabs).toHaveCount(2);
    const activeTab = async () => (await workbenchContentTargets(broker, actor)).find(value => value.deviceId === window.deviceId && value.windowId === window.windowId)?.activeTabId;
    await expect.poll(activeTab).not.toBe(tab.id);
    const cleanBoard = await broker.request(actor, { target: { ...target, tabId: (await activeTab())! }, requestId: "read-saved-fixture-board", operation: "whiteboard.read", payload: {} });
    expect(cleanBoard).toMatchObject({ status: "success", result: { scene: { elements: [expect.objectContaining({ id: "fixture-picture" })] } } });
    await boardTabs.first().click();
    await expect.poll(activeTab).toBe(tab.id);
    const nextBoard = await put(b);
    expect(nextBoard.ok()).toBe(true);
    expect(nextBoard.request().postDataJSON().content).toMatchObject({
      scene: { elements: expect.arrayContaining([expect.objectContaining({ id: "device-b-rectangle" })]) },
      files: { picture: { dataURL: png } },
    });
    await expect(panel(b).getByText("已保存到主机 · 版本 2", { exact: true })).toBeVisible();

    await a.goto(hub.url); await enter(a);
    await noteTabs(a).first().click();
    await expect(note(a)).toHaveValue("# Private newer draft\n");
    await note(a).fill("# Keep this concurrent local draft\n");
    expect((await put(a)).status()).toBe(409);
    await expect(note(a)).toHaveValue("# Keep this concurrent local draft\n");
    await open(a, "Fixture.md");
    await expect(note(a)).toHaveValue("# Edited on device B\n");
    await expect(noteTabs(a)).toHaveCount(3);
    await open(a, "Fixture board");
    const reloadedBoard = await put(a);
    expect(reloadedBoard.ok()).toBe(true);
    expect(reloadedBoard.request().postDataJSON().content).toMatchObject({
      scene: { elements: expect.arrayContaining([expect.objectContaining({ id: "device-b-rectangle" })]) },
      files: { picture: { dataURL: png } },
    });
    const copies = await hostList(a);
    await copies.getByRole("button", { name: "从主机删除「Fixture board」", exact: true }).click();
    await expect(copies.getByText(/本机内容会保留/)).toBeVisible();
    const deletion = a.waitForResponse(value => value.request().method() === "DELETE" && value.url().includes("/workbench-copies/"));
    await copies.getByRole("button", { name: "确认删除主机副本", exact: true }).click();
    expect((await deletion).ok()).toBe(true);
    await expect(copies.getByRole("button", { name: "从主机删除「Fixture board」", exact: true })).toHaveCount(0);
    await copies.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(panel(a).getByRole("tabpanel", { name: "Fixture board", exact: true })).toBeVisible();
    await expect(panel(a).getByText("仅保存在本机", { exact: true })).toBeVisible();
    const republished = await put(a);
    expect(republished.ok()).toBe(true);
    expect(republished.url()).not.toBe(reloadedBoard.url());
    expect(republished.request().postDataJSON().content.files.picture.dataURL).toBe(png);
  } finally {
    await a.close({ runBeforeUnload: false });
    await profileB.close();
    await hub.close();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
