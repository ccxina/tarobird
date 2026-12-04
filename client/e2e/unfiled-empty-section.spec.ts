import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HOST_PROFILE_KEY } from '../../src/hub/host-profile.js';
import { HubServer } from '../../src/hub/server.js';
import { ConversationFolders } from '../../src/hub/conversation-folders.js';
import { preparePairing } from './fixtures/pairing-invite.js';
import { clickAppAction } from './fixtures/desktop-actions.js';
import { mobileHome, showDisconnectedBots, waitForClientOnline } from './fixtures/mobile.js';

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

async function desktopMove(page: Page, id: string, folderName: string) {
  await sidebar(page).locator(`[data-conversation-id="${id}"]`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '移至分组', exact: true }).click();
  await dialog(page, '移至分组').getByRole('button', { name: folderName, exact: true }).click();
  await expect(dialog(page, '移至分组')).toHaveCount(0);
}

test('single-host desktop keeps empty Unfiled visible across individual/bulk moves, collapse, filters and reload (#332)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), 'unfiled-single-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  const folders = new ConversationFolders(hub.store.db);
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手','fixture')");
    const c1 = await hub.store.createConversation('owner', ['bot'], '收件对话一', 'c1');
    const c2 = await hub.store.createConversation('owner', ['bot'], '收件对话二', 'c2');
    await folders.change('owner', { type: 'create', id: 'work', name: '工作', revision: 0 });
    await pair(page, hub, '示例主机一');
    await sidebar(page).getByRole('button', { name: '按对话', exact: true }).click();

    const unfiledSection = sidebar(page).locator('.conversation-folder[data-folder-id=""]');
    const unfiledHeading = unfiledSection.locator('.folder-heading');
    const workSection = sidebar(page).locator('.conversation-folder[data-folder-id="work"]');
    await expect(unfiledHeading.locator('.folder-name')).toHaveText('未分组');
    await expect(unfiledHeading.locator('.folder-count')).toHaveText('2');

    // Move remaining conversations out individually until Unfiled is empty.
    await desktopMove(page, c1.id, '工作');
    await desktopMove(page, c2.id, '工作');
    await expect(workSection.locator('.folder-count')).toHaveText('2');
    await expect(unfiledSection).toBeVisible();
    await expect(unfiledHeading.locator('.folder-count')).toHaveText('0');
    await expect(unfiledSection.locator('.folder-empty')).toHaveText('暂无对话');

    // Collapse empty Unfiled, reload, verify collapsed empty state persists, then expand.
    await unfiledHeading.click();
    await expect(unfiledHeading).toHaveAttribute('aria-expanded', 'false');
    await page.reload();
    await waitForClientOnline(page);
    await expect(unfiledSection).toBeVisible();
    await expect(unfiledHeading).toHaveAttribute('aria-expanded', 'false');
    await expect(unfiledHeading.locator('.folder-count')).toHaveText('0');
    await unfiledHeading.click();
    await expect(unfiledSection.locator('.folder-empty')).toHaveText('暂无对话');

    // Unread filter hides empty Unfiled while active; returning to All restores empty Unfiled.
    await sidebar(page).getByRole('button', { name: /未读/ }).click();
    await expect(unfiledSection).toHaveCount(0);
    await sidebar(page).getByRole('button', { name: '全部', exact: true }).click();
    await expect(unfiledSection).toBeVisible();
    await expect(unfiledSection.locator('.folder-empty')).toHaveText('暂无对话');

    // Move one conversation back to Unfiled via menu.
    await desktopMove(page, c1.id, '未分组');
    await expect(unfiledHeading.locator('.folder-count')).toHaveText('1');
    await expect(unfiledSection.locator(`[data-conversation-id="${c1.id}"]`)).toBeVisible();

    // Move c2 back to Unfiled too, then bulk-move ALL Unfiled conversations into 工作.
    await desktopMove(page, c2.id, '未分组');
    await expect(unfiledHeading.locator('.folder-count')).toHaveText('2');

    await sidebar(page).locator(`[data-conversation-id="${c1.id}"]`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '多选', exact: true }).click();
    await sidebar(page).locator(`[data-conversation-id="${c2.id}"]`).click();
    await sidebar(page).getByRole('button', { name: '移至分组', exact: true }).click();
    const bulkDialog = dialog(page, '移动选中对话');
    await bulkDialog.getByRole('radio', { name: '工作', exact: true }).click();
    await bulkDialog.getByRole('button', { name: '移动 2 个对话', exact: true }).click();
    await expect(bulkDialog).toHaveCount(0);

    // After bulk-emptying Unfiled, it stays visible with 0 / 暂无对话 and survives reload.
    await expect(unfiledSection).toBeVisible();
    await expect(unfiledHeading.locator('.folder-count')).toHaveText('0');
    await expect(unfiledSection.locator('.folder-empty')).toHaveText('暂无对话');
    await page.reload();
    await waitForClientOnline(page);
    await expect(unfiledSection).toBeVisible();
    await expect(unfiledHeading.locator('.folder-count')).toHaveText('0');
    await expect(unfiledSection.locator('.folder-empty')).toHaveText('暂无对话');

    // Bulk-move back into Unfiled restores membership.
    await sidebar(page).locator(`[data-conversation-id="${c1.id}"]`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '多选', exact: true }).click();
    await sidebar(page).locator(`[data-conversation-id="${c2.id}"]`).click();
    await sidebar(page).getByRole('button', { name: '移至分组', exact: true }).click();
    await bulkDialog.getByRole('radio', { name: '未分组', exact: true }).click();
    await bulkDialog.getByRole('button', { name: '移动 2 个对话', exact: true }).click();
    await expect(bulkDialog).toHaveCount(0);
    await expect(unfiledHeading.locator('.folder-count')).toHaveText('2');
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('multi-host desktop and mobile portrait retain empty Unfiled after last item moves out (#332)', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const rootA = await mkdtemp(path.join(os.tmpdir(), 'unfiled-host-a-'));
  const rootB = await mkdtemp(path.join(os.tmpdir(), 'unfiled-host-b-'));
  const hubA = await HubServer.start({ stateDir: rootA, clientDir: path.resolve('dist') });
  const hubB = await HubServer.start({ stateDir: rootB, origins: [hubA.url] });
  const foldersA = new ConversationFolders(hubA.store.db);
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' });
  const phone = await mobileCtx.newPage();
  try {
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手甲','fixture')");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手乙','fixture')");
    const chatA = await hubA.store.createConversation('owner', ['bot'], '主机甲对话', 'chat-a');
    await hubB.store.createConversation('owner', ['bot'], '主机乙对话', 'chat-b');
    await foldersA.change('owner', { type: 'create', id: 'work', name: '项目', revision: 0 });

    await pair(page, hubA, '示例主机甲');
    await pair(page, hubB, '示例主机乙', true);
    await sidebar(page).getByRole('button', { name: '按对话', exact: true }).click();

    // Move Host A's only Unfiled conversation into its custom folder.
    await desktopMove(page, chatA.id, '项目');
    const hostAUnfiled = sidebar(page).locator('.conversation-folder[data-folder-id=""]').filter({ has: page.locator('.host-source-badge', { hasText: '示例主机甲' }) });
    await expect(hostAUnfiled).toBeVisible();
    await expect(hostAUnfiled.locator('.folder-count')).toHaveText('0');
    await expect(hostAUnfiled.locator('.folder-empty')).toHaveText('暂无对话');
    await page.reload();
    await waitForClientOnline(page);
    await expect(hostAUnfiled).toBeVisible();
    await expect(hostAUnfiled.locator('.folder-count')).toHaveText('0');

    // Mobile portrait paired with Host A also displays empty Unfiled and allows moving back via Hub.
    await pair(phone, hubA, '示例主机甲');
    const mobileUnfiled = mobileHome(phone).locator('.conversation-folder[data-folder-id=""]');
    await expect(mobileUnfiled).toBeVisible();
    await expect(mobileUnfiled.locator('.folder-count')).toHaveText('0');
    await expect(mobileUnfiled.locator('.folder-empty')).toHaveText('暂无对话');

    // Move back to Unfiled on desktop and confirm both desktop and phone reflect count 1.
    await desktopMove(page, chatA.id, '未分组');
    await expect(hostAUnfiled.locator('.folder-count')).toHaveText('1');
    await expect(mobileUnfiled.locator('.folder-count')).toHaveText('1');
  } finally {
    await mobileCtx.close();
    await hubA.close();
    await hubB.close();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});
