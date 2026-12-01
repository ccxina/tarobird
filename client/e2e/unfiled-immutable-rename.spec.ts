import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HOST_PROFILE_KEY } from '../../src/hub/host-profile.js';
import { HubServer } from '../../src/hub/server.js';
import { ConversationFolders } from '../../src/hub/conversation-folders.js';
import { preparePairing } from './fixtures/pairing-invite.js';
import { clickAppAction } from './fixtures/desktop-actions.js';
import { mobileHome, openFolderManager, showDisconnectedBots, waitForClientOnline } from './fixtures/mobile.js';

test.use({ serviceWorkers: 'block' });
const workspace = (page: Page) => page.locator('.host-workspace:not([hidden])');
const sidebar = (page: Page) => workspace(page).locator('.sidebar');
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true });

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })]);
  if (add) await clickAppAction(page, '连接另一台主机', workspace(page).getByRole('button', { name: '连接另一台主机', exact: true }));
  else await page.goto(hub.url);
  await page.getByLabel('主机名称', { exact: true }).fill(name);
  await page.getByLabel('Hub 地址', { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole('button', { name: '配对此设备', exact: true }).click();
  await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
  await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
  await showDisconnectedBots(page);
  await waitForClientOnline(page);
}

test('Unfiled omits Rename across desktop right-click, keyboard menu, manager dialogs and mobile hold while custom rename works (#334)', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), 'unfiled-immutable-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  const folders = new ConversationFolders(hub.store.db);
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' });
  const phone = await mobileCtx.newPage();
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手','fixture')");
    const c1 = await hub.store.createConversation('owner', ['bot'], '未分组对话', 'c1');
    const c2 = await hub.store.createConversation('owner', ['bot'], '项目对话', 'c2');
    await folders.change('owner', { type: 'create', id: 'work', name: '项目', conversationId: c2.id, revision: 0 });
    await pair(page, hub, '示例主机');
    await pair(phone, hub, '示例主机');

    await sidebar(page).getByRole('button', { name: '按对话', exact: true }).click();
    const unfiledHeading = sidebar(page).locator('.conversation-folder[data-folder-id=""] .folder-heading');
    const customHeading = sidebar(page).locator('.conversation-folder[data-folder-id="work"] .folder-heading');
    const menu = page.getByRole('menu', { name: '分组操作', exact: true });

    // 1. Desktop right-click on Unfiled omits Rename.
    await unfiledHeading.click({ button: 'right' });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('button', { name: '置顶分组', exact: true })).toBeVisible();
    await expect(menu.getByRole('button', { name: '重命名分组', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // 2. Keyboard Shift+F10 on Unfiled also omits Rename.
    await unfiledHeading.focus();
    await unfiledHeading.press('Shift+F10');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('button', { name: '重命名分组', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // 3. Single-host FolderManager omits Rename/Delete for Unfiled while offering both for custom folder.
    await openFolderManager(page);
    const manager = dialog(page, '管理分组');
    await manager.getByRole('button', { name: '分组操作：未分组', exact: true }).click();
    await expect(manager.getByRole('button', { name: '重命名分组「未分组」', exact: true })).toHaveCount(0);
    await expect(manager.getByRole('button', { name: '删除分组「未分组」', exact: true })).toHaveCount(0);
    await manager.getByRole('button', { name: '分组操作：项目', exact: true }).click();
    await expect(manager.getByRole('button', { name: '重命名分组「项目」', exact: true })).toBeVisible();
    await manager.getByRole('button', { name: '关闭分组', exact: true }).click();

    // 4. Desktop right-click Rename on custom folder works, preserves assignments, and keeps single Unfiled after creating a new conversation and reloading.
    await customHeading.click({ button: 'right' });
    await menu.getByRole('button', { name: '重命名分组', exact: true }).click();
    const renameDialog = dialog(page, '重命名分组');
    await renameDialog.getByLabel('分组名称').fill('研发');
    await renameDialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(renameDialog).toHaveCount(0);
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id="work"] .folder-name')).toHaveText('研发');
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id="work"]')).toContainText('项目对话');
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id=""]')).toContainText('未分组对话');

    await hub.store.createConversation('owner', ['bot'], '新建未分组对话', 'c3');
    await page.reload();
    await waitForClientOnline(page);
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id=""]')).toHaveCount(1);
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id=""] .folder-count')).toHaveText('2');
    await expect(sidebar(page).locator('.conversation-folder[data-folder-id="work"] .folder-name')).toHaveText('研发');
    await expect(sidebar(page).locator(`[data-conversation-id="${c1.id}"]`)).toBeVisible();

    // 5. Mobile long-press on Unfiled omits Rename while custom folder includes Rename.
    const phoneUnfiled = mobileHome(phone).locator('.conversation-folder[data-folder-id=""] .folder-heading');
    await phoneUnfiled.dispatchEvent('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0, clientX: 100, clientY: 200 });
    const mobileActions = dialog(phone, '分组操作');
    await expect(mobileActions).toBeVisible();
    await expect(mobileActions.getByRole('button', { name: '重命名分组', exact: true })).toHaveCount(0);
    await mobileActions.getByRole('button', { name: '关闭分组', exact: true }).click();

    const phoneCustom = mobileHome(phone).locator('.conversation-folder[data-folder-id="work"] .folder-heading');
    await phoneCustom.dispatchEvent('pointerdown', { pointerId: 4, pointerType: 'touch', isPrimary: true, button: 0, clientX: 100, clientY: 120 });
    await expect(mobileActions).toBeVisible();
    await expect(mobileActions.getByRole('button', { name: '重命名分组', exact: true })).toBeVisible();
  } finally {
    await mobileCtx.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('dual-host CrossHostFolderManager and combined right-click menu omit Rename for Unfiled (#334)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const rootA = await mkdtemp(path.join(os.tmpdir(), 'unfiled-multi-a-'));
  const rootB = await mkdtemp(path.join(os.tmpdir(), 'unfiled-multi-b-'));
  const hubA = await HubServer.start({ stateDir: rootA, clientDir: path.resolve('dist') });
  const hubB = await HubServer.start({ stateDir: rootB, origins: [hubA.url] });
  const foldersA = new ConversationFolders(hubA.store.db);
  try {
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手甲','fixture')");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手乙','fixture')");
    await hubA.store.createConversation('owner', ['bot'], '主机甲对话', 'ca');
    await hubB.store.createConversation('owner', ['bot'], '主机乙对话', 'cb');
    await foldersA.change('owner', { type: 'create', id: 'work', name: '项目', revision: 0 });
    await pair(page, hubA, '示例主机甲');
    await pair(page, hubB, '示例主机乙', true);
    await sidebar(page).getByRole('button', { name: '按对话', exact: true }).click();

    const unfiledHeading = sidebar(page).locator('.conversation-folder[data-folder-id=""] .folder-heading').first();
    await unfiledHeading.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: '分组操作', exact: true });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('button', { name: '重命名分组', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');

    await openFolderManager(page);
    const manager = dialog(page, '管理分组');
    await manager.getByRole('button', { name: '分组操作：未分组（示例主机甲）', exact: true }).click();
    await expect(manager.getByRole('button', { name: /重命名分组/ })).toHaveCount(0);
    await expect(manager.getByRole('button', { name: /删除分组/ })).toHaveCount(0);
  } finally {
    await hubA.close();
    await hubB.close();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});
