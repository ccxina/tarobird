import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HOST_PROFILE_KEY } from '../../src/hub/host-profile.js';
import { HubServer } from '../../src/hub/server.js';
import { ConversationFolders } from '../../src/hub/conversation-folders.js';
import { preparePairing } from './fixtures/pairing-invite.js';
import { clickAppAction } from './fixtures/desktop-actions.js';
import { mobileHome, openFolderManager, openMobileHome, openMobileSearch, showDisconnectedBots, waitForClientOnline } from './fixtures/mobile.js';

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

const unfiled = (root: Locator) => root.locator('.conversation-folder[data-folder-id=""]');
const heading = (section: Locator) => section.locator('.folder-heading');
const namedFolder = (root: Locator, name: string) => root.locator('.conversation-folder')
  .filter({ has: root.page().getByText(name, { exact: true }).and(root.page().locator('.folder-name')) });
const row = (section: Locator, id: string) => section.locator(`[data-conversation-id="${id}"]`);

async function openDesktopRename(page: Page, section: Locator, keyboard = false) {
  if (keyboard) await heading(section).press('Shift+F10');
  else await heading(section).click({ button: 'right' });
  await page.getByRole('menu', { name: '分组操作', exact: true }).getByRole('button', { name: '重命名分组', exact: true }).click();
}

async function submitName(page: Page, name: string) {
  const form = dialog(page, '重命名分组');
  await form.getByLabel('分组名称').fill(name);
  await form.getByRole('button', { name: '保存', exact: true }).click();
}

test('desktop turns A and B into an ordinary folder, while the first conversation for a new Bot C makes Unfiled return (#332, #334)', async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'unfiled-rename-'));
  const hub = await HubServer.start({
    stateDir: root, clientDir: path.resolve('dist'),
    managedBots: { entrypoint: path.resolve('../tests/fixtures/managed-bot-worker.mjs'), env: { ...process.env, CODEX_EXECUTABLE: process.execPath } },
  });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('a','助手甲','fixture'),('b','助手乙','fixture')");
    const a = await hub.store.createConversation('owner', ['a'], '甲组对话', 'chat-a');
    const b = await hub.store.createConversation('owner', ['b'], '乙组对话', 'chat-b');
    await pair(page, hub, '示例主机');
    await sidebar(page).getByRole('button', { name: '按对话', exact: true }).click();
    const system = unfiled(sidebar(page));
    const projects = namedFolder(sidebar(page), '项目组');
    await expect(system.locator('.folder-count')).toHaveText('2');
    await openDesktopRename(page, system, true);
    await submitName(page, '项目组');
    await expect(dialog(page, '重命名分组')).toHaveCount(0);
    await expect(system).toHaveCount(0);
    await expect(row(projects, a.id)).toBeVisible();
    await expect(row(projects, b.id)).toBeVisible();

    await clickAppAction(page, '新建 Bot', page.getByRole('button', { name: '新建 Bot', exact: true }).last());
    const create = dialog(page, '新建 Bot');
    await create.getByLabel('Bot 名称').fill('助手丙');
    await create.getByLabel('引擎', { exact: true }).selectOption('codex');
    await create.getByRole('button', { name: '创建 Bot', exact: true }).click();
    await create.getByRole('button', { name: /开始对话/ }).click();
    const expectMembership = async () => {
      await expect(system).toHaveCount(1);
      await expect(system.locator('.folder-count')).toHaveText('1');
      await expect(system.getByText('与 助手丙 的新对话', { exact: true })).toBeVisible();
      await expect(projects).toHaveCount(1);
      await expect(projects.locator('.folder-count')).toHaveText('2');
      await expect(row(projects, a.id)).toHaveCount(1);
      await expect(row(projects, b.id)).toHaveCount(1);
    };
    await expectMembership();
    await page.reload();
    await waitForClientOnline(page);
    await expectMembership();

    await openDesktopRename(page, projects);
    await submitName(page, '研发');
    await expect(dialog(page, '重命名分组')).toHaveCount(0);
    await expect(namedFolder(sidebar(page), '研发').locator('.folder-count')).toHaveText('2');
    await expect(system.locator('.folder-count')).toHaveText('1');
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('phone long-press snapshots the owning Host at confirmation, including rows hidden by search (#334)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const root = await mkdtemp(path.join(os.tmpdir(), 'unfiled-phone-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手','fixture')");
    const a = await hub.store.createConversation('owner', ['bot'], '匹配的对话', 'chat-a');
    const b = await hub.store.createConversation('owner', ['bot'], '另一场对话', 'chat-b');
    await pair(page, hub, '示例主机');
    const home = mobileHome(page);
    const system = unfiled(home);
    await expect(system.locator('.folder-count')).toHaveText('2');
    await openMobileSearch(page);
    await home.getByRole('searchbox', { name: '查找会话或 Bot' }).fill('匹配');
    await expect(system.locator('.folder-count')).toHaveText('1');
    await expect(row(system, b.id)).toHaveCount(0);
    await heading(system).dispatchEvent('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: 100, clientY: 200 });
    const actions = dialog(page, '分组操作');
    await expect(actions).toBeVisible();
    await heading(system).dispatchEvent('pointerup', { pointerId: 7, pointerType: 'touch', isPrimary: true });
    await actions.getByRole('button', { name: '重命名分组', exact: true }).click();
    const arriving = await hub.store.createConversation('owner', ['bot'], '确认前新增', 'arriving');
    await submitName(page, '项目组');
    await expect(dialog(page, '重命名分组')).toHaveCount(0);
    await expect(system).toHaveCount(0);
    await home.getByRole('button', { name: '关闭搜索', exact: true }).click();
    const projects = namedFolder(home, '项目组');
    await expect(row(projects, a.id)).toBeVisible();
    await expect(row(projects, b.id)).toBeVisible();
    await page.reload();
    await waitForClientOnline(page);
    await expect(projects.locator('.folder-count')).toHaveText('3');
    await expect(row(projects, arriving.id)).toBeVisible();
    await expect(system).toHaveCount(0);
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('combined sidebar and manager address only the selected Host and retain the dialog after a concurrent move', async ({ page }) => {
  const rootA = await mkdtemp(path.join(os.tmpdir(), 'unfiled-multi-a-'));
  const rootB = await mkdtemp(path.join(os.tmpdir(), 'unfiled-multi-b-'));
  const hubA = await HubServer.start({ stateDir: rootA, clientDir: path.resolve('dist') });
  const hubB = await HubServer.start({ stateDir: rootB, origins: [hubA.url] });
  const foldersA = new ConversationFolders(hubA.store.db);
  const foldersB = new ConversationFolders(hubB.store.db);
  try {
    await hubA.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手甲','fixture')");
    await hubB.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('bot','助手乙','fixture')");
    const a = await hubA.store.createConversation('owner', ['bot'], '主机甲对话', 'chat');
    const b = await hubB.store.createConversation('owner', ['bot'], '主机乙对话', 'chat');
    await foldersA.change('owner', { type: 'create', id: 'work', name: '工作', revision: 0 });
    await pair(page, hubA, '示例主机甲');
    await pair(page, hubB, '示例主机乙', true);
    await sidebar(page).getByRole('button', { name: '按对话', exact: true }).click();
    const hostUnfiled = (name: string) => unfiled(sidebar(page)).filter({ has: page.locator('.host-source-badge', { hasText: name }) });
    const aSystem = hostUnfiled('示例主机甲');
    const bSystem = hostUnfiled('示例主机乙');
    await openDesktopRename(page, aSystem);

    // Another client files A between opening and confirming the form.
    const other = await page.context().browser()!.newContext({ locale: 'zh-CN', serviceWorkers: 'block' });
    try {
      const peer = await other.newPage();
      await pair(peer, hubA, '示例主机甲');
      await sidebar(peer).getByRole('button', { name: '按对话', exact: true }).click();
      await row(unfiled(sidebar(peer)), a.id).click({ button: 'right' });
      await peer.getByRole('menuitem', { name: '移至分组', exact: true }).click();
      await dialog(peer, '移至分组').getByRole('button', { name: '工作', exact: true }).click();
      await expect(aSystem).toHaveCount(0);
      await submitName(page, '甲项目');
      const form = dialog(page, '重命名分组');
      await expect(form.getByRole('alert')).toHaveText('“未分组”已没有对话');
      expect((await foldersA.read('owner')).assignments).toEqual([{ conversationId: a.id, folderId: 'work' }]);
      expect((await foldersA.read('owner')).folders).toHaveLength(1);
      await form.getByRole('button', { name: '取消', exact: true }).click();
    } finally {
      await other.close();
    }

    await openFolderManager(page);
    const manager = dialog(page, '管理分组');
    await manager.getByRole('button', { name: '分组操作：未分组（示例主机甲）', exact: true }).click();
    await expect(manager.getByRole('button', { name: /重命名分组「未分组（示例主机甲）/ })).toHaveCount(0);
    await manager.getByRole('button', { name: '分组操作：未分组（示例主机乙）', exact: true }).click();
    await expect(manager.getByRole('button', { name: /删除分组/ })).toHaveCount(0);
    await manager.getByRole('button', { name: /重命名分组「未分组（示例主机乙）/ }).click();
    let patches = 0;
    await page.route(hubB.url + '/api/conversation-folders', async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      patches++;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort('failed');
    });
    await submitName(page, '乙项目');
    await expect(manager).toBeVisible();
    expect(patches).toBe(1);
    await manager.getByRole('button', { name: '关闭分组', exact: true }).click();
    await expect(bSystem).toHaveCount(0);
    await expect(row(namedFolder(sidebar(page), '乙项目'), b.id)).toBeVisible();
    expect((await foldersB.read('owner')).assignments).toEqual([{ conversationId: b.id, folderId: (await foldersB.read('owner')).folders[0]!.id }]);
    await page.reload();
    await waitForClientOnline(page);
    await expect(aSystem).toHaveCount(0);
    await expect(bSystem).toHaveCount(0);
    await expect(row(namedFolder(sidebar(page), '工作'), a.id)).toBeVisible();
    const bProject = namedFolder(sidebar(page), '乙项目');
    await expect(row(bProject, b.id)).toBeVisible();
    await page.unroute(hubB.url + '/api/conversation-folders');
    await row(bProject, b.id).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至分组', exact: true }).click();
    await dialog(page, '移至分组').getByRole('button', { name: '未分组', exact: true }).click();
    await expect(row(bSystem, b.id)).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await openMobileHome(page);
    const phoneB = unfiled(mobileHome(page)).filter({ has: page.locator('.host-source-badge', { hasText: '示例主机乙' }) });
    await expect(row(phoneB, b.id)).toBeVisible();
    await heading(phoneB).dispatchEvent('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: 100, clientY: 200 });
    const actions = dialog(page, '分组操作');
    await expect(actions).toBeVisible();
    await heading(phoneB).dispatchEvent('pointerup', { pointerId: 7, pointerType: 'touch', isPrimary: true });
    await actions.getByRole('button', { name: '重命名分组', exact: true }).click();
    await submitName(page, '乙手机项目');
    await expect(dialog(page, '重命名分组')).toHaveCount(0);
    await expect(phoneB).toHaveCount(0);
    await expect(row(namedFolder(mobileHome(page), '乙手机项目'), b.id)).toBeVisible();
    await expect(row(namedFolder(mobileHome(page), '工作'), a.id)).toBeVisible();
  } finally {
    await hubA.close();
    await hubB.close();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});
