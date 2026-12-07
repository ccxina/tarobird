import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Block } from '../../src/client-protocol/index.js';
import { ConversationFolders } from '../../src/hub/conversation-folders.js';
import { HOST_PROFILE_KEY } from '../../src/hub/host-profile.js';
import { HubServer } from '../../src/hub/server.js';
import { openMobileSearch } from './fixtures/mobile.js';
import { preparePairing } from './fixtures/pairing-invite.js';

test.use({ serviceWorkers: 'block', hasTouch: true });

const home = (page: Page) => page.locator('.host-workspace:not([hidden]) .mobile-home');
const hostTrigger = (page: Page) => home(page).locator('button.mh-host-trigger');
const back = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event('tarocub-native-back', { cancelable: true })));

function approvalCard(title: string): Block[] {
  return [{
    type: 'card',
    title,
    elements: [{
      type: 'columns',
      children: [{
        type: 'column',
        children: [{
          type: 'button',
          actionId: 'approve',
          text: '允许此次',
          value: { cctb_lark: 'approval', requestId: title, decision: 'allow_once' },
        }],
      }],
    }],
  }];
}

async function markRead(hub: HubServer, conversationId: string) {
  const row = await hub.store.db.get<{ seq: number }>('SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?', [conversationId]);
  if (row?.seq) await hub.store.markRead('owner', conversationId, row.seq);
}

async function pairHost(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run(
    'INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })],
  );
  if (add) {
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '我的', exact: true }).click();
    await home(page).getByRole('button', { name: '设备与网络', exact: true }).click();
    await page.getByRole('dialog', { name: '设备与网络', exact: true }).getByRole('button', { name: /^此设备连接另一台主机/ }).click();
  } else {
    await page.goto(hub.url);
  }
  await page.getByLabel('主机名称', { exact: true }).fill(name);
  await page.getByLabel('Hub 地址', { exact: true }).fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole('button', { name: '配对此设备', exact: true }).click();
  await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
  await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
  await expect(home(page)).toBeVisible();
  if (add) {
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
  }
}

async function selectHostFilter(page: Page, optionName: string, triggerLabel = '筛选运行主机') {
  const trigger = hostTrigger(page);
  await expect(trigger).toBeVisible();
  await trigger.click();
  const menu = home(page).getByRole('menu', { name: triggerLabel, exact: true });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitemradio', { name: optionName, exact: true }).click();
  await expect(menu).toHaveCount(0);
}

async function cdpSwipe(cdp: CDPSession, page: Page, start: { x: number; y: number }, end: { x: number; y: number }) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x, y: start.y, id: 1 }] });
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    const p = i / steps;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(start.x + (end.x - start.x) * p), y: Math.round(start.y + (end.y - start.y) * p), id: 1 }],
    });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('phone header Host filter scopes Messages list, filters, swipe, search, overview, folders and creation while keeping Bots tab and global badges', async ({ page }) => {
  test.setTimeout(150_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-host-filter-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bravo','Bravo Bot','fixture',1)");

    const alphaUnread = await a.store.createConversation('owner', ['alpha'], 'Alpha Unread', 'alpha-unread');
    await a.store.publishBotMessage('alpha', { conversationId: alphaUnread.id, blocks: [{ type: 'text', text: 'Alpha unread body' }], status: 'complete' });

    const alphaPending = await a.store.createConversation('owner', ['alpha'], 'Alpha Pending', 'alpha-pending');
    await a.store.publishBotMessage('alpha', { conversationId: alphaPending.id, blocks: approvalCard('Alpha Approval'), status: 'complete' });
    await markRead(a, alphaPending.id);

    const alphaWorking = await a.store.createConversation('owner', ['alpha'], 'Alpha Working', 'alpha-working');
    await a.store.publishBotMessage('alpha', { conversationId: alphaWorking.id, blocks: [{ type: 'text', text: 'Streaming on Alpha…' }], status: 'streaming' });
    await markRead(a, alphaWorking.id);

    const alphaRead = await a.store.createConversation('owner', ['alpha'], 'Alpha Read', 'alpha-read');
    await a.store.publishBotMessage('alpha', { conversationId: alphaRead.id, blocks: [{ type: 'text', text: 'Alpha history token' }], status: 'complete' });
    await markRead(a, alphaRead.id);
    await new ConversationFolders(a.store.db).change('owner', { type: 'create', id: 'f-alpha', name: 'Alpha Folder', conversationId: alphaRead.id, revision: 0 });

    const bravoUnread = await b.store.createConversation('owner', ['bravo'], 'Bravo Unread', 'bravo-unread');
    await b.store.publishBotMessage('bravo', { conversationId: bravoUnread.id, blocks: [{ type: 'text', text: 'Bravo unread body' }], status: 'complete' });

    const bravoWorking = await b.store.createConversation('owner', ['bravo'], 'Bravo Working', 'bravo-working');
    await b.store.publishBotMessage('bravo', { conversationId: bravoWorking.id, blocks: [{ type: 'text', text: 'Streaming on Bravo…' }], status: 'streaming' });
    await markRead(b, bravoWorking.id);

    const bravoRead = await b.store.createConversation('owner', ['bravo'], 'Bravo Read', 'bravo-read');
    await b.store.publishBotMessage('bravo', { conversationId: bravoRead.id, blocks: [{ type: 'text', text: 'Bravo history token' }], status: 'complete' });
    await markRead(b, bravoRead.id);
    await new ConversationFolders(b.store.db).change('owner', { type: 'create', id: 'f-bravo', name: 'Bravo Folder', conversationId: bravoRead.id, revision: 0 });

    await page.setViewportSize({ width: 390, height: 844 });
    await pairHost(page, a, 'Fixture Alpha');

    // Single Host: no Host switcher shown, plain header unchanged.
    await expect(home(page).getByRole('heading', { name: '消息', exact: true })).toBeVisible();
    await expect(hostTrigger(page)).toHaveCount(0);

    // Pair second Host.
    await pairHost(page, b, 'Fixture Bravo', true);
    const navBadge = () => home(page).getByRole('navigation', { name: '主导航' }).locator('.mh-tab-badge');
    const unreadChip = () => home(page).getByRole('button', { name: '未读', exact: true });
    const pendingChip = () => home(page).getByRole('button', { name: '待处理', exact: true });
    const workingChip = () => home(page).getByRole('button', { name: '工作中', exact: true });
    const allChip = () => home(page).getByRole('button', { name: '全部', exact: true });

    await expect(home(page).getByRole('heading', { name: '消息', exact: true })).toBeVisible();
    await expect(hostTrigger(page)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaUnread.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoUnread.id}"]`)).toBeVisible();
    await expect(unreadChip().locator('.sidebar-unread-total')).toHaveText('2');
    await expect(pendingChip().locator('.sidebar-pending-total')).toHaveText('1');
    await expect(workingChip().locator('.sidebar-working-total')).toHaveText('3');
    await expect(navBadge()).toHaveText('2');
    await expect(page).toHaveTitle('(2) TaroBird');

    // Pick Fixture Alpha from header dropdown.
    await selectHostFilter(page, 'Fixture Alpha');
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaUnread.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaRead.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoUnread.id}"]`)).toHaveCount(0);
    await expect(home(page).locator(`[data-conversation-id="${bravoRead.id}"]`)).toHaveCount(0);
    await expect(home(page).locator('.mh-row .host-source-badge')).toHaveCount(0);

    // Filter counts follow Fixture Alpha, while global tab badge & window title count all Hosts.
    await expect(unreadChip().locator('.sidebar-unread-total')).toHaveText('1');
    await expect(pendingChip().locator('.sidebar-pending-total')).toHaveText('1');
    await expect(workingChip().locator('.sidebar-working-total')).toHaveText('2');
    await expect(navBadge()).toHaveText('2');
    await expect(page).toHaveTitle('(2) TaroBird');

    // Tapping filters keeps Fixture Alpha.
    await unreadChip().click();
    await expect(unreadChip()).toHaveAttribute('aria-pressed', 'true');
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaUnread.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoUnread.id}"]`)).toHaveCount(0);

    await workingChip().click();
    await expect(workingChip()).toHaveAttribute('aria-pressed', 'true');
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaWorking.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoWorking.id}"]`)).toHaveCount(0);

    // Swiping between filters keeps Fixture Alpha.
    const cdp = await page.context().newCDPSession(page);
    await cdpSwipe(cdp, page, { x: 80, y: 340 }, { x: 300, y: 342 });
    await expect(pendingChip()).toHaveAttribute('aria-pressed', 'true');
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaPending.id}"]`)).toBeVisible();
    await allChip().click();

    // Search & history search follow Fixture Alpha (even after switching active Host on the Me tab).
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '我的', exact: true }).click();
    await home(page).getByRole('button', { name: /Fixture Bravo 已连接/ }).click();
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();

    await openMobileSearch(page);
    const searchInput = home(page).getByLabel('查找会话或 Bot', { exact: true });
    await searchInput.fill('Bravo');
    await expect(home(page).locator('.mh-row')).toHaveCount(0);
    await expect(home(page).locator('.mh-bot-row')).toHaveCount(0);
    await expect(home(page).getByRole('button', { name: '搜索历史消息', exact: true })).toContainText('仅当前主机：Fixture Alpha');
    await searchInput.fill('history token');
    await home(page).getByRole('button', { name: '搜索历史消息', exact: true }).click();
    await expect(page.locator('.host-workspace:not([hidden]) .history-search-header')).toBeVisible();
    await expect(page.locator('.host-workspace:not([hidden])')).toContainText('Alpha history token');
    await expect(page.locator('.host-workspace:not([hidden])')).not.toContainText('Bravo history token');
    await page.locator('.host-workspace:not([hidden]) .history-search-header').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await searchInput.fill('Alpha');
    await expect(home(page).locator('.mh-bot-row')).toHaveCount(1);
    await expect(home(page).locator('.mh-bot-row')).toContainText('Alpha Bot');
    await home(page).getByRole('button', { name: '关闭搜索', exact: true }).click();

    // 对话全览 follows Fixture Alpha.
    await home(page).getByRole('button', { name: '对话全览', exact: true }).click();
    await expect(home(page).locator('.mh-scope-host')).toHaveText('Fixture Alpha');
    await expect(home(page).locator('.conversation-overview')).toContainText('Alpha Working');
    await expect(home(page).locator('.conversation-overview')).not.toContainText('Bravo Working');
    await home(page).getByRole('button', { name: '返回消息列表', exact: true }).click();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();

    // List options hide 按主机分组 and scope folder management to Fixture Alpha.
    await home(page).getByRole('button', { name: '列表选项', exact: true }).click();
    const listDialog = page.getByRole('dialog', { name: '列表选项', exact: true });
    await expect(listDialog.getByRole('checkbox', { name: '按主机分组', exact: true })).toHaveCount(0);
    await expect(listDialog).not.toContainText('跨主机排序与管理');
    await listDialog.getByRole('button', { name: '管理分组', exact: true }).click();
    const folderDialog = page.getByRole('dialog', { name: '管理分组', exact: true });
    await expect(folderDialog).toContainText('Alpha Folder');
    await expect(folderDialog).not.toContainText('Bravo Folder');
    await folderDialog.getByRole('button', { name: '关闭分组', exact: true }).click();

    // ＋ new chat defaults to Fixture Alpha (skips multi-host picker).
    await home(page).getByRole('button', { name: '新建', exact: true }).click();
    const newChatItem = home(page).getByRole('menuitem', { name: '新建对话', exact: true });
    await expect(newChatItem).toHaveAccessibleDescription('在 Fixture Alpha 上新建');
    await expect(home(page).getByRole('menuitem', { name: '新建群组', exact: true })).toHaveAccessibleDescription('在 Fixture Alpha 上新建');
    await expect(home(page).getByRole('menuitem', { name: '新建 Bot', exact: true })).toHaveAccessibleDescription('');
    await newChatItem.click();
    const newChatDialog = page.getByRole('dialog', { name: '新建对话', exact: true });
    await expect(newChatDialog).toBeVisible();
    await expect(newChatDialog).toContainText('Fixture Alpha');
    await page.keyboard.press('Escape');
    await expect(newChatDialog).toHaveCount(0);

    // Bots tab stays multi-host and unchanged.
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Bot', exact: true }).click();
    await expect(hostTrigger(page)).toHaveCount(0);
    await expect(home(page).getByRole('button', { name: '查看 Alpha Bot 的全部对话', exact: true })).toBeVisible();
    await expect(home(page).getByRole('button', { name: '查看 Bravo Bot 的全部对话', exact: true })).toBeVisible();
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();

    // Switching Hosts from the header stays on MobileHome even after both Hosts previously had chats open.
    await home(page).locator(`[data-conversation-id="${alphaRead.id}"]`).click();
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-header')).toContainText('Alpha Read');
    await page.locator('.host-workspace:not([hidden])').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();

    await selectHostFilter(page, 'Fixture Bravo');
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Bravo', exact: true })).toBeVisible();
    await home(page).locator(`[data-conversation-id="${bravoRead.id}"]`).click();
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-header')).toContainText('Bravo Read');
    await page.locator('.host-workspace:not([hidden])').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Bravo', exact: true })).toBeVisible();

    // Switch back to Alpha: must remain on MobileHome, not jump into Alpha Read chat.
    await selectHostFilter(page, 'Fixture Alpha');
    await expect(home(page)).toBeVisible();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();

    // Empty Unread on Bravo keeps Bravo selected while global badges keep Alpha's unread.
    await markRead(b, bravoUnread.id);
    await selectHostFilter(page, 'Fixture Bravo');
    await expect(unreadChip().locator('.sidebar-unread-total')).toHaveCount(0);
    await expect(navBadge()).toHaveText('1');
    await expect(page).toHaveTitle('(1) TaroBird');
    await unreadChip().click();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Bravo', exact: true })).toBeVisible();
    await expect(home(page).locator('.mh-empty')).toContainText('没有未读会话');
    await allChip().click();

    // Same-Host notification keeps Host filter; Cross-Host notification widens to All hosts.
    const hostIds = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('.host-workspace')).map(el => el.dataset.activeHost ?? ''));
    const bravoHostId = await page.locator('.host-workspace:not([hidden])').getAttribute('data-active-host');
    const alphaHostId = hostIds.find(id => id && id !== bravoHostId);
    expect(alphaHostId).toBeTruthy();
    expect(bravoHostId).toBeTruthy();

    await selectHostFilter(page, 'Fixture Alpha');
    await page.evaluate(detail => window.dispatchEvent(new CustomEvent('tarocub-navigate', { cancelable: true, detail })), { hostId: alphaHostId, conversationId: alphaRead.id });
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-header')).toContainText('Alpha Read');
    await page.locator('.host-workspace:not([hidden])').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Alpha', exact: true })).toBeVisible();

    await page.evaluate(detail => window.dispatchEvent(new CustomEvent('tarocub-navigate', { cancelable: true, detail })), { hostId: bravoHostId, conversationId: bravoRead.id });
    await expect(page.locator('.host-workspace:not([hidden]) .conversation-header')).toContainText('Bravo Read');
    await page.locator('.host-workspace:not([hidden])').getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expect(home(page).getByRole('heading', { name: '消息', exact: true })).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${alphaRead.id}"]`)).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${bravoRead.id}"]`)).toBeVisible();

    // Removing one Host drops to single-Host and hides the Host switch cleanly.
    await selectHostFilter(page, 'Fixture Alpha');
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '我的', exact: true }).click();
    await home(page).getByRole('button', { name: '设备与网络', exact: true }).click();
    const network = page.getByRole('dialog', { name: '设备与网络', exact: true });
    await network.getByRole('button', { name: '此设备的连接', exact: true }).click();
    const manager = page.getByRole('dialog', { name: '此设备的连接', exact: true });
    await manager.locator('.host-manager-row').filter({ hasText: 'Fixture Alpha' }).getByRole('button', { name: '从此设备移除', exact: true }).click();
    await page.getByRole('dialog', { name: '从此设备移除「Fixture Alpha」？', exact: true }).getByRole('button', { name: '确认移除', exact: true }).click();
    await expect(manager.locator('.host-manager-row')).toHaveCount(1);
    await manager.getByRole('button', { name: '关闭连接管理', exact: true }).click();
    await network.getByRole('button', { name: '关闭设备与网络', exact: true }).click();
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
    await expect(home(page).getByRole('heading', { name: '消息', exact: true })).toBeVisible();
    await expect(hostTrigger(page)).toHaveCount(0);
    await expect(home(page).locator(`[data-conversation-id="${bravoRead.id}"]`)).toBeVisible();
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

const creationTest = test.extend<{ chats: { alpha: string; bravo: string } }>({
  chats: async ({ page }, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-host-filter-create-'));
    const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
    const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
    try {
      await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
      await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bravo','Bravo Bot','fixture',1)");
      const alpha = await a.store.createConversation('owner', ['alpha'], 'Alpha Chat', 'alpha-chat');
      const bravo = await b.store.createConversation('owner', ['bravo'], 'Bravo Chat', 'bravo-chat');
      await page.setViewportSize({ width: 390, height: 844 });
      await pairHost(page, a, 'Fixture Alpha');
      await pairHost(page, b, 'Fixture Bravo', true);
      await selectHostFilter(page, 'Fixture Bravo');
      await use({ alpha: alpha.id, bravo: bravo.id });
    } finally {
      await page.close();
      await a.close();
      await b.close();
      await rm(root, { recursive: true, force: true });
    }
  },
});

for (const entry of ['Bot row', 'manual direct picker', 'group picker'] as const) {
  creationTest(`phone keeps the Messages Host filter after cancelling creation from the ${entry}`, async ({ page, chats }) => {
    const nav = () => home(page).getByRole('navigation', { name: '主导航' });
    await nav().getByRole('button', { name: 'Bot', exact: true }).click();
    const title = entry === 'group picker' ? '新建群组' : '新建对话';
    if (entry === 'Bot row') {
      await home(page).getByRole('button', { name: '与 Alpha Bot 新建对话', exact: true }).click();
    } else {
      await home(page).getByRole('button', { name: '新建', exact: true }).click();
      await home(page).getByRole('menuitem', { name: title, exact: true }).click();
      const picker = page.getByRole('dialog', { name: entry === 'group picker' ? '选择运行主机' : title, exact: true });
      if (entry === 'manual direct picker') await picker.getByRole('tab', { name: '手动选择主机', exact: true }).click();
      await picker.getByRole('button', { name: /^Fixture Alpha/ }).click();
    }
    const form = page.getByRole('dialog', { name: title, exact: true });
    await expect(form).toContainText('Fixture Alpha');
    await form.getByRole('button', { name: '关闭新建对话', exact: true }).click();
    await expect(form).toHaveCount(0);
    await nav().getByRole('button', { name: /^消息/ }).click();
    await expect(home(page).getByRole('heading', { name: '消息 · Fixture Bravo', exact: true })).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${chats.alpha}"]`)).toHaveCount(0);
    await expect(home(page).locator(`[data-conversation-id="${chats.bravo}"]`)).toBeVisible();
  });
}

creationTest('phone widens the Messages Host filter when creation opens a conversation on another Host', async ({ page, chats }) => {
  const workspace = page.locator('.host-workspace:not([hidden])');
  for (const host of ['Bravo', 'Alpha'] as const) {
    const title = `New ${host} Chat`;
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Bot', exact: true }).click();
    await home(page).getByRole('button', { name: `与 ${host} Bot 新建对话`, exact: true }).click();
    const form = page.getByRole('dialog', { name: '新建对话', exact: true });
    await expect(form).toContainText(`Fixture ${host}`);
    await form.getByRole('textbox', { name: '对话名称（可选）' }).fill(title);
    await form.getByRole('button', { name: '创建对话', exact: true }).click();
    await expect(workspace.locator('.conversation-header').getByRole('heading', { name: title, exact: true })).toBeVisible();
    await workspace.getByRole('button', { name: '打开会话列表', exact: true }).click();
    await home(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^消息/ }).click();
    await expect(home(page).getByRole('heading', { name: host === 'Bravo' ? '消息 · Fixture Bravo' : '消息', exact: true })).toBeVisible();
    await expect(home(page).locator(`[data-conversation-id="${chats.bravo}"]`)).toBeVisible();
    const alpha = home(page).locator(`[data-conversation-id="${chats.alpha}"]`);
    if (host === 'Bravo') await expect(alpha).toHaveCount(0);
    else await expect(alpha).toBeVisible();
  }
});

creationTest('phone stays on the filtered list after cancelling creation on a Host with an open chat', async ({ page, chats }) => {
  const workspace = page.locator('.host-workspace:not([hidden])');
  const bravoHostId = await workspace.getAttribute('data-active-host');
  await selectHostFilter(page, 'Fixture Alpha');
  await home(page).locator(`[data-conversation-id="${chats.alpha}"]`).click();
  await expect(workspace.locator('.conversation-header')).toContainText('Alpha Chat');

  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('tarocub-navigate', { cancelable: true, detail })), { hostId: bravoHostId, conversationId: chats.bravo });
  await expect(workspace.locator('.conversation-header')).toContainText('Bravo Chat');
  await workspace.getByRole('button', { name: '打开会话列表', exact: true }).click();
  await selectHostFilter(page, 'Fixture Bravo');

  const nav = () => home(page).getByRole('navigation', { name: '主导航' });
  await nav().getByRole('button', { name: 'Bot', exact: true }).click();
  await home(page).getByRole('button', { name: '与 Alpha Bot 新建对话', exact: true }).click();
  const form = page.getByRole('dialog', { name: '新建对话', exact: true });
  await expect(form).toContainText('Fixture Alpha');
  await form.getByRole('button', { name: '关闭新建对话', exact: true }).click();
  await expect(home(page)).toBeVisible();
  await expect(workspace.locator('.conversation-header')).toBeHidden();
  await nav().getByRole('button', { name: /^消息/ }).click();
  await expect(home(page).getByRole('heading', { name: '消息 · Fixture Bravo', exact: true })).toBeVisible();
  await expect(home(page).locator(`[data-conversation-id="${chats.bravo}"]`)).toBeVisible();
  await expect(home(page).locator(`[data-conversation-id="${chats.alpha}"]`)).toHaveCount(0);
});

test('phone header Host filter fits 320px width in zh, en and ja across light and dark themes without overflow', async ({ page }, info) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-host-filter-320-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  const longHost = 'Living Room MacBook Pro Studio';
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Alpha Bot','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bravo','Bravo Bot','fixture',1)");
    const chatA = await a.store.createConversation('owner', ['alpha'], 'Release Checklist', 'chat-a');
    await a.store.publishBotMessage('alpha', { conversationId: chatA.id, blocks: [{ type: 'text', text: 'Ready on A' }], status: 'complete' });
    const chatB = await b.store.createConversation('owner', ['bravo'], 'Studio Notes', 'chat-b');
    await b.store.publishBotMessage('bravo', { conversationId: chatB.id, blocks: [{ type: 'text', text: 'Ready on B' }], status: 'complete' });

    await page.setViewportSize({ width: 320, height: 568 });
    await pairHost(page, a, longHost);
    await pairHost(page, b, 'Studio Desk', true);

    const assertNoOverflow = async (label: string, triggerLabel: string) => {
      const trigger = hostTrigger(page);
      await expect(trigger).toBeVisible();
      const metrics = await home(page).evaluate(() => {
        const vw = window.innerWidth;
        const bar = document.querySelector<HTMLElement>('.host-workspace:not([hidden]) .mh-titlebar')!;
        const titleEl = bar.querySelector<HTMLElement>('.mh-host-trigger-title')!;
        const buttons = Array.from(bar.querySelectorAll<HTMLElement>('button')).map(b => {
          const r = b.getBoundingClientRect();
          return { left: r.left, right: r.right, width: r.width };
        });
        return {
          docOverflow: document.documentElement.scrollWidth > vw + 1,
          barOverflow: bar.scrollWidth > bar.clientWidth + 1,
          titleClipped: titleEl.scrollWidth > titleEl.clientWidth + 1,
          anyClipped: buttons.some(b => b.left < -1 || b.right > vw + 1 || b.width < 20),
          vw,
        };
      });
      expect(metrics, `${label} closed state`).toEqual({ docOverflow: false, barOverflow: false, titleClipped: false, anyClipped: false, vw: 320 });

      await trigger.click();
      const menu = home(page).getByRole('menu', { name: triggerLabel, exact: true });
      await expect(menu).toBeVisible();
      const menuBox = (await menu.boundingBox())!;
      expect(menuBox.x, `${label} menu left`).toBeGreaterThanOrEqual(0);
      expect(menuBox.x + menuBox.width, `${label} menu right`).toBeLessThanOrEqual(320.5);
      await page.screenshot({ path: info.outputPath(`320-${label}-open.png`), animations: 'disabled' });

      // Native back closes menu cleanly and restores focus to trigger.
      expect(await back(page)).toBe(true);
      await expect(menu).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await page.screenshot({ path: info.outputPath(`320-${label}-closed.png`), animations: 'disabled' });
    };

    await selectHostFilter(page, longHost, '筛选运行主机');
    await assertNoOverflow('zh-light', '筛选运行主机');

    // Escape key also closes menu and restores focus.
    const triggerZh = hostTrigger(page);
    await triggerZh.click();
    await expect(home(page).getByRole('menu', { name: '筛选运行主机', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(home(page).getByRole('menu', { name: '筛选运行主机', exact: true })).toHaveCount(0);
    await expect(triggerZh).toBeFocused();

    // Switch locale & theme in Settings (phone settings opens category overview first).
    const setAppearance = async (
      from: { nav: string; me: string; settings: string; categories: string; general: RegExp },
      to: { locale: 'en' | 'ja' | 'zh'; theme: 'light' | 'dark'; backCategories: string; closeSettings: string; nav: string; msgPattern: RegExp },
    ) => {
      await home(page).getByRole('navigation', { name: from.nav }).getByRole('button', { name: from.me, exact: true }).click();
      await home(page).getByRole('button', { name: from.settings, exact: true }).click();
      await page.getByRole('navigation', { name: from.categories }).getByRole('button', { name: from.general }).click();
      await page.locator('#language').selectOption(to.locale);
      await page.locator('#theme').selectOption(to.theme);
      await page.getByRole('button', { name: to.backCategories, exact: true }).click();
      await page.getByRole('button', { name: to.closeSettings, exact: true }).click();
      await home(page).getByRole('navigation', { name: to.nav }).getByRole('button', { name: to.msgPattern }).click();
    };

    await setAppearance(
      { nav: '主导航', me: '我的', settings: '设置', categories: '设置分类', general: /^通用/ },
      { locale: 'en', theme: 'dark', backCategories: 'Back to settings categories', closeSettings: 'Close settings', nav: 'Main navigation', msgPattern: /^Message/ },
    );
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await assertNoOverflow('en-dark', 'Filter runtime hosts');

    await setAppearance(
      { nav: 'Main navigation', me: 'Me', settings: 'Settings', categories: 'Settings categories', general: /^General/ },
      { locale: 'ja', theme: 'light', backCategories: '設定カテゴリに戻る', closeSettings: '設定を閉じる', nav: 'メインナビゲーション', msgPattern: /^メッセージ/ },
    );
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await assertNoOverflow('ja-light', 'ホストで絞り込む');

    // Offline filtered Host at 320px: dismissing connection notice shows offline dot on the same title row without wrapping or overflow.
    await a.close();
    const notice = home(page).locator('.mh-connection-notice');
    await expect(notice).toBeVisible();
    await notice.locator('.mh-connection-close').click();
    const offlineDot = home(page).locator('.mh-offline-dot');
    await expect(offlineDot).toBeVisible();
    const offlineMetrics = await home(page).evaluate(() => {
      const vw = window.innerWidth;
      const bar = document.querySelector<HTMLElement>('.host-workspace:not([hidden]) .mh-titlebar')!;
      const dot = bar.querySelector<HTMLElement>('.mh-offline-dot')!.getBoundingClientRect();
      const trigger = bar.querySelector<HTMLElement>('.mh-host-trigger')!.getBoundingClientRect();
      return {
        docOverflow: document.documentElement.scrollWidth > vw + 1,
        barOverflow: bar.scrollWidth > bar.clientWidth + 1,
        sameRow: Math.abs((dot.top + dot.height / 2) - (trigger.top + trigger.height / 2)) < 12,
      };
    });
    expect(offlineMetrics).toEqual({ docOverflow: false, barOverflow: false, sameRow: true });
    await page.screenshot({ path: info.outputPath('320-ja-offline-dot.png'), animations: 'disabled' });

    await offlineDot.click();
    await expect(notice).toBeVisible();
    await notice.locator('.mh-connection-close').click();
    await hostTrigger(page).click();
    await expect(home(page).getByRole('menuitemradio', { name: longHost, exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await home(page).getByRole('button', { name: '会話の全体表示', exact: true }).click();
    await expect(home(page).locator('.mh-scope-host')).toHaveText(longHost);
    expect(await back(page)).toBe(true);
    await home(page).getByRole('button', { name: '会話または Bot を検索', exact: true }).click();
    await expect(home(page).getByRole('button', { name: '検索を閉じる', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await home(page).getByRole('button', { name: '検索を閉じる', exact: true }).click();
    await home(page).getByRole('button', { name: '新規作成', exact: true }).click();
    const create = home(page).getByRole('menuitem', { name: '新しい会話', exact: true });
    await expect(create).toHaveAccessibleDescription('');
    await create.click();
    const picker = page.getByRole('dialog', { name: '新しい会話', exact: true });
    await expect(picker.getByRole('tab', { name: 'ホストを手動で選択', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(picker.getByRole('button', { name: new RegExp(longHost) })).toBeDisabled();
    await expect(picker.getByRole('button', { name: /^Studio Desk/ })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(hostTrigger(page)).toHaveAccessibleName(`メッセージ · ${longHost}`);
  } finally {
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('phone Host titles show readable distinct names at narrow widths in all three locales', async ({ page }, info) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-host-title-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  const labels = {
    zh: { nav: '主导航', me: '我的', settings: '设置', categories: '设置分类', back: '返回设置分类', close: '关闭设置', messages: '消息', filter: '筛选运行主机' },
    en: { nav: 'Main navigation', me: 'Me', settings: 'Settings', categories: 'Settings categories', back: 'Back to settings categories', close: 'Close settings', messages: 'Message', filter: 'Filter runtime hosts' },
    ja: { nav: 'メインナビゲーション', me: 'マイページ', settings: '設定', categories: '設定カテゴリ', back: '設定カテゴリに戻る', close: '設定を閉じる', messages: 'メッセージ', filter: 'ホストで絞り込む' },
  };
  type Locale = keyof typeof labels;
  const measurements: object[] = [];
  try {
    await page.setViewportSize({ width: 320, height: 844 });
    await pairHost(page, a, 'MacBook Pro');
    await pairHost(page, b, 'Mac mini', true);

    let current: Locale = 'zh';
    for (const locale of ['ja', 'en', 'zh'] as const) {
      const from = labels[current];
      const to = labels[locale];
      await home(page).getByRole('navigation', { name: from.nav }).getByRole('button', { name: from.me, exact: true }).click();
      await home(page).getByRole('button', { name: from.settings, exact: true }).click();
      await page.getByRole('navigation', { name: from.categories }).locator('button[data-section="general"]').click();
      if (current === 'zh') await page.getByRole('radio', { name: '宽松', exact: true }).check();
      await page.locator('#language').selectOption(locale);
      await page.getByRole('button', { name: to.back, exact: true }).click();
      await page.getByRole('button', { name: to.close, exact: true }).click();
      await home(page).getByRole('navigation', { name: to.nav }).getByRole('button', { name: to.messages, exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('data-density', 'comfortable');
      current = locale;

      for (const width of [320, 360, 390, 480]) {
        await page.setViewportSize({ width, height: 844 });
        for (const name of ['MacBook Pro', 'Mac mini']) {
          await selectHostFilter(page, name, to.filter);
          const trigger = hostTrigger(page);
          await expect(trigger.locator('.mh-host-trigger-name')).toHaveText(name);
          const geometry = await trigger.evaluate((node) => {
            const title = node.querySelector<HTMLElement>('.mh-host-trigger-title')!;
            const host = node.querySelector<HTMLElement>('.mh-host-trigger-name')!;
            const bar = node.closest('.mh-titlebar')!;
            const box = host.getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(host);
            const ink = text.getBoundingClientRect();
            return {
              titleClipped: title.scrollWidth > title.clientWidth + 1,
              hostClipped: ink.width > box.width + 1 || ink.width === 0,
              hostWidth: Math.round(box.width),
              textWidth: Math.round(ink.width),
              sameRow: Math.abs(title.getBoundingClientRect().top - box.top) < 10,
              overflow: bar.scrollWidth > bar.clientWidth + 1 || document.documentElement.scrollWidth > window.innerWidth + 1,
            };
          });
          measurements.push({ locale, width, name, ...geometry });
          expect(geometry, `${locale} ${width}px ${name}`).toMatchObject({ titleClipped: false, hostClipped: false, sameRow: true, overflow: false });
          await expect(trigger).toHaveAccessibleName(`${to.messages} · ${name}`);
        }
        if (width === 320) await home(page).locator('.mh-header').screenshot({ path: info.outputPath(`${locale}-320-comfortable.png`), animations: 'disabled' });
      }
    }
  } finally {
    await info.attach('host-title-widths', { contentType: 'application/json', body: JSON.stringify(measurements, null, 2) });
    await page.close();
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
});
