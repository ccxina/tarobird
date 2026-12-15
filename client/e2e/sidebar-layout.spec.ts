import { setListOption, expectListOption, openMobileListOptions, closeMobileListOptions, openFolderManager } from './fixtures/mobile.js';
import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { HOST_PROFILE_KEY } from "../../src/hub/host-profile.js";
import { ConversationFolders } from "../../src/hub/conversation-folders.js";
import { HubServer } from "../../src/hub/server.js";
import type { Block } from "../../src/client-protocol/index.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { openMobileHome, openMobileSearch } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });
const workspace = (page: Page) => page.locator('.host-workspace:not([hidden])');
const sidebar = (page: Page) => workspace(page).locator('.sidebar');
const mode = (page: Page, name: string) => sidebar(page).getByRole('button', { name, exact: true });

test('empty conversation lists do not mistake hidden Bots for hidden history or remove creation', async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'empty-bot-history-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('on','在线助手','fixture',1),('off','离线助手','fixture',0)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('off','离线助手','fixture',0)");
    await pair(page, a, '主机 A');
    await mode(page, '按对话').click();
    await expect(sidebar(page).locator('.empty-sidebar')).toHaveText('选择 Bot 开始新对话，或点击新建群组。');
    await pair(page, b, '主机 B', true);
    await expect(sidebar(page).getByText('未连接的 Bot 已隐藏，勾选「显示未连接 Bot」即可查看。', { exact: true })).toHaveCount(0);
    await setListOption(page, '按主机分组', true);
    await expect(sidebar(page).getByText('未连接的 Bot 已隐藏，勾选「显示未连接 Bot」即可查看。', { exact: true })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 }); await openMobileHome(page);
    const home = workspace(page).locator('.mobile-home');
    await expectListOption(page, '显示未连接 Bot', false);
    await expect(home.getByText('还没有会话', { exact: true })).toBeVisible();
    await expect(home.getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
    // If history really is hidden, explain it without blocking a different,
    // connected Bot's creation action.
    await a.store.createConversation('owner', ['off'], '离线历史', 'empty-history');
    await page.reload(); await openMobileHome(page);
    await expect(home).toContainText('未连接的 Bot 已隐藏');
    await home.getByRole('button', { name: '新建对话', exact: true }).click();
    // With two Hosts a new conversation opens the auto/manual Host dialog, titled like the action itself.
    await expect(page.getByRole('dialog', { name: '新建对话', exact: true })).toBeVisible();
  } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});

test('disconnected Bots default hidden across hosts, layouts and phone; presence and saved choices preserve drafts and pins', async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.clock.install();
  const root = await mkdtemp(path.join(os.tmpdir(), 'disconnected-bots-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  let bClosed = false;
  const home = () => workspace(page).locator('.mobile-home');
  const presence = async (online: number) => {
    await a.store.botStatus('same', { online });
    await (a as unknown as { broadcastBotStatus(id: string): Promise<void> }).broadcastBotStatus('same');
  };
  try {
    for (const hub of [a, b]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('same','在线助手','fixture',1)");
      await hub.store.createConversation('owner', ['same'], hub === a ? 'Mac 对话' : 'Windows 对话', 'chat');
    }
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('off','未连接助手','fixture',0)");
    const offline = await a.store.createConversation('owner', ['off'], '离线历史', 'offline');
    const group = await a.store.createConversation('owner', ['off'], '保留群组', 'group', { type: 'group' });
    await new ConversationFolders(a.store.db).change('owner', { type: 'create', id: 'work', name: '工作', conversationId: offline.id, revision: 0 });
    await pair(page, a, 'example-mac'); await pair(page, b, '示例电脑', true);
    await expectListOption(page, '显示未连接 Bot', false);
    await expect(sidebar(page).locator('.bot-tree')).toHaveCount(2);
    await expect(sidebar(page).locator(`[data-conversation-id="${offline.id}"]`)).toHaveCount(0);
    await setListOption(page, '显示未连接 Bot', true);
    const offlineRow = sidebar(page).locator(`[data-conversation-id="${offline.id}"]`);
    await offlineRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '分组置顶', exact: true }).click();
    await page.keyboard.press('Escape');
    await setListOption(page, '显示未连接 Bot', false);
    await expect(offlineRow).toHaveCount(0);
    const mac = (await a.store.conversations('owner')).find(c => c.title === 'Mac 对话')!;
    await sidebar(page).locator(`[data-conversation-id="${mac.id}"]`).click();
    const composer = () => workspace(page).getByRole('textbox', { name: '消息', exact: true });
    await composer().fill('断开时保留的草稿');
    await presence(0);
    await expect(sidebar(page).locator('.bot-tree')).toHaveCount(1);
    await expect(composer()).toHaveValue('断开时保留的草稿');
    await mode(page, '按对话').click();
    await expect(sidebar(page).locator('.conversation-row')).toHaveCount(2); // remote Bot + group
    await setListOption(page, '按主机分组', true);
    await expect(sidebar(page).locator('.conversation-row')).toHaveCount(2);
    await setListOption(page, '按主机分组', false);
    await setListOption(page, '显示未连接 Bot', true);
    await expect.poll(() => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open('tarocub-hosts-v1'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      try { return await new Promise<boolean>((resolve, reject) => { const request = db.transaction('meta').objectStore('meta').get('preferences'); request.onsuccess = () => resolve(JSON.parse(request.result).showDisconnectedBots); request.onerror = () => reject(request.error); }); } finally { db.close(); }
    })).toBe(true);
    await page.reload();
    await expectListOption(page, '显示未连接 Bot', true);
    await expect(composer()).toHaveValue('断开时保留的草稿');
    await expect(sidebar(page).locator(`[data-conversation-id="${offline.id}"]`).getByLabel('已分组置顶')).toBeVisible();
    await setListOption(page, '显示未连接 Bot', false);
    await page.setViewportSize({ width: 390, height: 844 }); await openMobileHome(page);
    await expectListOption(page, '显示未连接 Bot', false);
    await expect(home().locator('.mh-row')).toHaveCount(2);
    await setListOption(page, '按主机分组', true);
    await expect(home().locator('.mh-row')).toHaveCount(2);
    await setListOption(page, '按主机分组', false);
    await openMobileSearch(page);
    await home().getByLabel('查找会话或 Bot', { exact: true }).fill('未连接助手');
    await expect(home().locator('.mh-bot-main')).toHaveCount(0);
    await expect(home().locator('.mh-row')).toHaveCount(1); // participating group remains searchable
    await expect(home().locator(`[data-conversation-id="${offline.id}"]`)).toHaveCount(0);
    await setListOption(page, '显示未连接 Bot', true);
    await expect(home().locator('.mh-bot-main')).toHaveCount(1);
    await expect(home().locator('.mh-row')).toHaveCount(2);
    await setListOption(page, '显示未连接 Bot', false);
    await home().getByRole('button', { name: '关闭搜索', exact: true }).click();
    await page.screenshot({ path: info.outputPath('phone-hidden.png') });
    await home().locator('.mh-tabbar').getByRole('button', { name: 'Bot', exact: true }).click();
    await expect(home().locator('.mh-bot-main')).toHaveCount(1);
    await setListOption(page, '显示未连接 Bot', true); await expect(home().locator('.mh-bot-main')).toHaveCount(3);
    await setListOption(page, '显示未连接 Bot', false);
    await b.close(); bClosed = true;
    await expect(home().locator('.mh-bot-main').getByRole('img', { name: '在线', exact: true })).toHaveCount(0);
    await expect(home().locator('.mh-bot-main')).toHaveCount(1); // Short host loss retains the original list.
    await page.setViewportSize({ width: 1360, height: 900 });
    await expect(sidebar(page).locator('.conversation-row').filter({ hasText: 'Windows 对话' })).toBeVisible();
    await expect(sidebar(page).locator('.conversation-row').filter({ hasText: 'Windows 对话' }).locator('.avatar i.online')).toHaveCount(0);
    await page.clock.fastForward(301_000);
    await expect(sidebar(page).locator('.conversation-row').filter({ hasText: 'Windows 对话' })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(home().locator('.mh-bot-main')).toHaveCount(0);
    await expect(home()).toContainText('未连接的 Bot 已隐藏');
    await presence(1);
    await expect(home().locator('.mh-bot-main')).toHaveCount(1);
    await home().locator('.mh-tabbar').getByRole('button', { name: /^消息/ }).click();
    await expect(home().locator('.mh-row')).toHaveCount(2);
    await expect(home().locator(`[data-conversation-id="${group.id}"]`)).toBeVisible();
    await setListOption(page, '显示未连接 Bot', true);
    await page.setViewportSize({ width: 320, height: 740 });
    await expect(home().locator('.mh-row')).toHaveCount(4);
    await expect(home().locator(`[data-conversation-id="${mac.id}"]`)).toContainText('草稿');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const checkbox of await home().getByRole('checkbox').all()) {
      const box = await checkbox.locator('..').boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    }
    await page.screenshot({ path: info.outputPath('phone-show-320.png') });
    await page.setViewportSize({ width: 1360, height: 900 });
    await expectListOption(page, '显示未连接 Bot', true);
    const remoteRow = sidebar(page).locator('.conversation-row').filter({ hasText: 'Windows 对话' });
    await expect(remoteRow.locator('.avatar i.online')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('desktop-show.png') });
    // Upgrade from preferences written before the toggle existed also defaults off.
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>(resolve => { const request = indexedDB.open('tarocub-hosts-v1'); request.onsuccess = () => resolve(request.result); });
      try { await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('meta', 'readwrite'), store = tx.objectStore('meta'), read = store.get('preferences');
        read.onsuccess = () => { const prefs = JSON.parse(read.result); delete prefs.showDisconnectedBots; store.put(JSON.stringify(prefs), 'preferences'); };
        tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      }); } finally { db.close(); }
    });
    await page.reload(); await expectListOption(page, '显示未连接 Bot', false);
    expect((await a.store.conversations('owner')).filter(c => !c.archived)).toHaveLength(3);
    expect((await a.store.bots('owner')).map(bot => bot.id).sort()).toEqual(['off', 'same']);
  } finally { await page.close(); await a.close(); if (!bClosed) await b.close(); await rm(root, { recursive: true, force: true }); }
});
for (const outage of ["Bot", "host"] as const) {
  test(`host-grouped desktop unread conversations recover after a background ${outage} disconnects`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.install();
    const root = await mkdtemp(path.join(os.tmpdir(), "sidebar-presence-"));
    const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
    const b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
    let hostUnreachable = false;
    let disconnectHost: (() => Promise<void>) | undefined;
    const presence = async (online: number) => {
      await b.store.botStatus("helper", { online });
      await (b as unknown as { broadcastBotStatus(id: string): Promise<void> }).broadcastBotStatus("helper");
    };
    try {
      if (outage === "host") {
        await page.route(`${b.url}/health`, route => hostUnreachable ? route.abort("internetdisconnected") : route.continue());
        await page.routeWebSocket(`${b.url.replace(/^http/, "ws")}/ws`, socket => {
          if (hostUnreachable) { void socket.close(); return; }
          socket.connectToServer();
          disconnectHost = () => socket.close({ code: 1012, reason: "fixture link interrupted" });
        });
      }
      for (const hub of [a, b]) {
        await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('helper','示例助手','fixture',1)");
      }
      const local = await a.store.createConversation("owner", ["helper"], "主机 A 对话", "local-chat");
      const first = await b.store.createConversation("owner", ["helper"], "主机 B 对话一", "remote-chat-1");
      const second = await b.store.createConversation("owner", ["helper"], "主机 B 对话二", "remote-chat-2");
      await pair(page, a, "主机 A");
      await pair(page, b, "主机 B", true);
      await mode(page, "按对话").click();
      await setListOption(page, "按主机分组", true);
      const localRow = sidebar(page).locator(`[data-conversation-id="${local.id}"]`);
      await localRow.click();
      await expect(workspace(page).getByRole("heading", { name: local.title, exact: true })).toBeVisible();
      await expectListOption(page, "显示未连接 Bot", false);
      const remote = sidebar(page).getByRole("region", { name: "主机：主机 B", exact: true });
      const rows = remote.locator(".conversation-row");
      const greenDots = rows.locator(".avatar i.online");
      await expect(rows).toHaveCount(2);
      await expect(greenDots).toHaveCount(2);
      for (const chat of [first, second]) {
        await b.store.publishBotMessage("helper", { conversationId: chat.id, blocks: [{ type: "text", text: "测试消息" }] });
      }
      await b.store.publishBotMessage("helper", { conversationId: first.id, blocks: [{ type: "text", text: "第二条测试消息" }] });
      const unread = sidebar(page).getByRole("button", { name: /^未读/ });
      const hiddenMatches = sidebar(page).getByText("未连接的 Bot 已隐藏，勾选「显示未连接 Bot」即可查看。", { exact: true });
      await expect(unread.locator(".sidebar-unread-total")).toHaveText("3");
      await unread.click();
      await expect(rows).toHaveCount(2);

      if (outage === "host") {
        hostUnreachable = true;
        await disconnectHost!();
        await expect(remote.getByRole("button", { name: "主机 B，离线", exact: true })).toBeVisible();
        await expect(greenDots).toHaveCount(0);
        await page.clock.fastForward(295_000);
        await expect(rows).toHaveCount(2);
        await page.clock.fastForward(6_000);
      } else {
        await presence(0);
        await expect(remote.getByRole("button", { name: "主机 B，已连接", exact: true })).toBeVisible();
      }
      await expect(greenDots).toHaveCount(0);
      await expect(rows).toHaveCount(0);
      await expect(unread.locator(".sidebar-unread-total")).toHaveText("3");
      await expect(page).toHaveTitle("(3) TaroBird");
      await expect(hiddenMatches).toBeVisible();
      await setListOption(page, "按主机分组", false);
      await expect(hiddenMatches).toBeVisible();
      await mode(page, "按 Bot").click();
      await expect(hiddenMatches).toBeVisible();
      await mode(page, "按对话").click();
      await setListOption(page, "按主机分组", true);

      await setListOption(page, "显示未连接 Bot", true);
      await expect(rows).toHaveCount(2);
      await expect(greenDots).toHaveCount(0);
      await expect(hiddenMatches).toHaveCount(0);
      await setListOption(page, "显示未连接 Bot", false);
      await expect(rows).toHaveCount(0);

      if (outage === "host") {
        hostUnreachable = false;
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
      } else {
        await presence(1);
      }
      await expect(greenDots).toHaveCount(2);
      await expect(rows).toHaveCount(2);
      await expect(unread.locator(".sidebar-unread-total")).toHaveText("3");
      await expect(workspace(page).getByRole("heading", { name: local.title, exact: true })).toBeVisible();
    } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
  });
}

async function pair(page: Page, hub: HubServer, name: string, add = false) {
  await hub.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [HOST_PROFILE_KEY, JSON.stringify({ name, revision: 1 })]);
  if (add) await clickAppAction(page, "连接另一台主机", workspace(page).getByRole("button", { name: "连接另一台主机", exact: true }));
  else await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill(name);
  await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
  await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await expect(workspace(page).locator('.connection-pill.online')).toBeAttached();
}

test('source icons follow each authenticated Host even with identical names', async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sidebar-source-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    let system: string | undefined = 'win32';
    for (const hub of [a, b]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bot','助手','fixture',1)");
      await hub.store.createConversation('owner', ['bot'], hub === a ? '设计任务' : '测试任务', 'chat');
      await page.routeWebSocket(hub.url.replace('http', 'ws') + '/ws', ws => {
        ws.connectToServer().onMessage(data => {
          if (typeof data !== 'string') return ws.send(data);
          const frame = JSON.parse(data);
          if (frame.type !== 'ready') return ws.send(data);
          ws.send(JSON.stringify({ ...frame, hostPlatform: hub === a ? 'darwin' : system }));
        });
      });
    }
    await pair(page, a, '工作站');
    await mode(page, '按对话').click();
    await pair(page, b, '工作站', true);
    const row = (title: string) => sidebar(page).locator('.conversation-row').filter({ hasText: title });
    const badge = (title: string) => sidebar(page).locator('.conversation-folder').filter({ hasText: title }).locator('.folder-heading .host-source-badge');
    const first = badge('设计任务');
    const second = badge('测试任务');
    await expect(first).toHaveAttribute('aria-description', 'macOS');
    await expect(second).toHaveAttribute('aria-description', 'Windows');
    await expect(first.locator('svg path')).toHaveCSS('fill', 'rgb(89, 99, 115)');
    await expect(second.locator('svg path')).toHaveCSS('fill', 'rgb(50, 135, 216)');
    await row('测试任务').click();
    await expect(workspace(page).locator('.conversation-header .host-source-badge')).toHaveAttribute('aria-description', 'Windows');
    system = 'linux';
    await page.reload();
    await expect(second).toHaveAttribute('aria-description', 'Linux');
    await expect(second.locator('svg')).toHaveCSS('width', '12px');
    await page.setViewportSize({ width: 390, height: 844 });
    await openMobileHome(page);
    const home = workspace(page).locator('.mobile-home');
    for (const os of ['macOS', 'Linux']) await expect(home.locator(`.host-source-badge[aria-description="${os}"]`).first()).toBeVisible();
    await page.setViewportSize({ width: 1360, height: 900 });
    for (system of ['future-system', undefined]) {
      await page.reload();
      await expect(first).toHaveAttribute('aria-description', 'macOS');
      await expect(second.locator('.lucide-monitor')).toBeVisible();
      await row('测试任务').click();
      await expect(workspace(page).locator('.connection-pill.online')).toBeAttached();
      await expect(workspace(page).locator('.conversation-header .host-source-badge .lucide-monitor')).toBeVisible();
    }
  } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});

test('phone host grouping defaults off, labels each branch once and retains host-scoped drafts across reload and desktop layout', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'phone-host-grouping-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  const home = () => workspace(page).locator('.mobile-home');
  const grouping = () => home().getByRole('checkbox', { name: '按主机分组', exact: true });
  try {
    for (const hub of [a, b]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bot','助手','fixture',1)");
      await hub.store.db.run("INSERT INTO conversations(id,type,title,owner_id,created_at,client_action_id) VALUES('same','direct','同名会话','owner',1,'same')");
      await hub.store.db.run("INSERT INTO conversation_members VALUES('same','user','owner',0),('same','bot','bot',0)");
      await hub.store.createConversation('owner', ['bot'], '日常', 'other');
      await new ConversationFolders(hub.store.db).change('owner', { type: 'create', id: 'work', name: '工作', conversationId: 'same', revision: 0 });
    }
    await pair(page, a, 'example-mac');
    await page.setViewportSize({ width: 390, height: 844 });
    await openMobileHome(page);
    await expect(home().locator('.mh-row')).toHaveCount(2);
    await expect(home().locator('.host-source-badge')).toHaveCount(0);
    await openMobileListOptions(page);
    await expect(grouping()).toHaveCount(0);
    await closeMobileListOptions(page);
    await page.setViewportSize({ width: 1360, height: 900 });
    await pair(page, b, '笔记本', true);
    await page.setViewportSize({ width: 320, height: 844 });
    await openMobileHome(page);
    const more = home().getByRole('button', { name: '列表选项', exact: true });
    const lastFilter = home().getByRole('group', { name: '筛选会话', exact: true }).getByRole('button').last();
    const moreBox = await more.boundingBox(), groupsBox = await lastFilter.boundingBox();
    // WebKit can report a 44px hit target as 43.99998474121094 after layout.
    // Keep the hit-target boundary, allowing only sub-millipixel coordinate noise.
    expect(moreBox!.width + .001).toBeGreaterThanOrEqual(44);
    expect(Math.abs(moreBox!.y - groupsBox!.y)).toBeLessThan(2);
    await expect(home().locator('.mh-body .folder-toolbar')).toHaveCount(0);
    await expect(grouping()).toHaveCount(0);
    await openMobileListOptions(page);
    await expect(grouping()).toBeVisible();
    await expect(home().getByRole('button', { name: '管理分组', exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('phone-list-options-320.png'), animations: 'disabled' });
    expect(await page.evaluate(() => !window.dispatchEvent(new Event('tarocub-native-back', { cancelable: true })))).toBe(true);
    await expect(page.getByRole('dialog', { name: '列表选项', exact: true })).toHaveCount(0);
    await expect(more).toBeFocused();
    // Combined view opens the unified cross-host manager without a host-picker step;
    // creating on a specific host still routes writes strictly to that host.
    await openFolderManager(page);
    await page.getByRole('button', { name: '新建分组', exact: true }).click();
    await page.getByLabel('所属主机', { exact: true }).selectOption({ label: '笔记本' });
    await page.getByLabel('分组名称', { exact: true }).fill('手机整理');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('button', { name: '关闭分组', exact: true }).click();
    expect((await new ConversationFolders(a.store.db).read('owner')).folders.some(f => f.name === '手机整理')).toBe(false);
    const created = (await new ConversationFolders(b.store.db).read('owner')).folders.find(f => f.name === '手机整理')!;
    expect(created).toBeTruthy();
    await openFolderManager(page);
    await page.getByRole('button', { name: '分组操作：手机整理（笔记本）', exact: true }).click();
    await page.getByRole('button', { name: '删除分组「手机整理（笔记本）」', exact: true }).click();
    await page.getByRole('button', { name: '删除分组', exact: true }).click();
    await page.getByRole('button', { name: '关闭分组', exact: true }).click();

    await expectListOption(page, '按主机分组', false);
    await expect(home().locator('.mh-folder-host-title')).toHaveCount(0);
    await expect(home().locator('.mh-row')).toHaveCount(4);
    await expect(home().locator('.mh-row .host-source-badge')).toHaveCount(0);
    await expect(home().locator('.folder-heading .host-source-badge')).toHaveCount(4);
    await expect(more).toHaveCount(1);
    const hostB = () => home().locator('.mh-folder-host').filter({ has: page.locator('.folder-heading .host-source-badge', { hasText: '笔记本' }) });
    await hostB().locator('[data-conversation-id="same"]').click();
    await workspace(page).getByRole('textbox', { name: '消息', exact: true }).fill('B 的草稿');
    await workspace(page).getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expect(hostB().locator('[data-conversation-id="same"]')).toContainText('草稿');
    const firstFolder = () => home().locator('.folder-heading').first();
    await firstFolder().click(); await expect(firstFolder()).toHaveAttribute('aria-expanded', 'false');
    await setListOption(page, '按主机分组', true);
    await expect(firstFolder()).toHaveAttribute('aria-expanded', 'false');
    await firstFolder().click();
    await expect(home().locator('.mh-folder-host-title')).toHaveText(['example-mac', '笔记本']);
    await expect(home().locator('.host-source-badge')).toHaveCount(0);
    await expectListOption(page, '按主机分组', true);
    await openMobileListOptions(page);
    await expect(home().getByRole('button', { name: '管理 example-mac 的分组', exact: true })).toBeVisible();
    await expect(home().getByRole('button', { name: '管理 笔记本 的分组', exact: true })).toBeVisible();
    await closeMobileListOptions(page);
    const groupedB = () => home().locator('.mh-folder-host').filter({ has: page.getByRole('heading', { name: '笔记本', exact: true }) });
    await groupedB().locator('[data-conversation-id="same"]').click({ button: 'right' });
    await page.getByRole('dialog', { name: '对话操作', exact: true }).getByRole('button', { name: '重命名', exact: true }).click();
    await page.getByRole('dialog', { name: '重命名对话', exact: true }).getByRole('textbox').fill('仅修改笔记本');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '重命名对话', exact: true })).toHaveCount(0);
    await expect(groupedB().locator('[data-conversation-id="same"]')).toContainText('仅修改笔记本');
    expect((await a.store.conversations('owner')).find(c => c.id === 'same')?.title).toBe('同名会话');
    await page.screenshot({ path: info.outputPath('phone-grouped-hosts.png') });
    await page.reload(); await openMobileHome(page); await expectListOption(page, '按主机分组', true);
    await groupedB().locator('[data-conversation-id="same"]').click();
    await expect(workspace(page).getByRole('textbox', { name: '消息', exact: true })).toHaveValue('B 的草稿');
    await workspace(page).getByRole('button', { name: '打开会话列表', exact: true }).click();
    await setListOption(page, '按主机分组', false);
    await expect(home().locator('.mh-folder-host-title')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('phone-combined-folders.png') });
    expect(await home().evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1360, height: 900 });
    await expectListOption(page, '按主机分组', false);
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });
    await openMobileHome(page);
    await expectListOption(page, '按主机分组', false);
    for (const platform of ['android', 'ios']) for (const theme of ['light', 'dark']) {
      await page.evaluate(({platform, theme}) => { document.documentElement.dataset.platform = platform; document.documentElement.dataset.theme = theme; }, {platform, theme});
      const button = home().getByRole('button', { name: '列表选项', exact: true });
      const rect = await button.boundingBox();
      expect(rect!.width).toBeGreaterThanOrEqual(44);
      expect(rect!.height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`phone-list-${platform}-${theme}.png`), animations: 'disabled' });
      await openMobileListOptions(page);
      await expect(grouping()).not.toBeChecked();
      await page.screenshot({ path: info.outputPath(`phone-options-${platform}-${theme}.png`), animations: 'disabled' });
      await closeMobileListOptions(page);
    }
    await openMobileListOptions(page);
    await page.setViewportSize({ width: 1000, height: 844 });
    await expect(page.locator('dialog:modal')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('dialog:modal')).toHaveCount(0);
  } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});

test('phone Hosts without custom folders get host-scoped Unfiled headings without duplicate source labels', async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'phone-hosts-flat-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  const home = () => workspace(page).locator('.mobile-home');
  try {
    for (const hub of [a, b]) await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bot','助手','fixture',1)");
    const old = await a.store.createConversation('owner', ['bot'], '旧对话', 'old');
    await b.store.createConversation('owner', ['bot'], '新对话', 'new');
    await pair(page, a, 'example-mac'); await pair(page, b, '笔记本', true);
    await page.setViewportSize({ width: 390, height: 844 }); await openMobileHome(page);
    const folder = (name: string) => home().locator('.conversation-folder[data-folder-id=""]').filter({ has: page.locator('.host-source-badge', { hasText: name }) });
    await expect(folder('example-mac').locator('.mh-row-title')).toHaveText('旧对话');
    await expect(folder('笔记本').locator('.mh-row-title')).toHaveText('新对话');
    await expect(home().locator('.mh-row .host-source-badge')).toHaveCount(0);
    await a.store.publishBotMessage('bot', { conversationId: old.id, blocks: [{ type: 'text', text: '最新进展' }] });
    await setListOption(page, '按主机分组', true);
    await expect(home().locator('.mh-folder-host-title')).toHaveText(['example-mac', '笔记本']);
    await expect(home().locator('.mh-row')).toHaveCount(2);
    await expect(home().locator('.host-source-badge')).toHaveCount(0);
    await home().getByRole('button', { name: '未读', exact: true }).click();
    await expect(home().locator('.mh-row')).toHaveCount(1);
    await expect(home().locator('.mh-row')).toContainText('旧对话');
    await expect(home().getByRole('heading', { name: 'example-mac', exact: true })).toBeVisible();
    await expect(home().getByRole('heading', { name: '笔记本', exact: true })).toHaveCount(0);
    await setListOption(page, '按主机分组', false);
    await expect(home().locator('.mh-folder-host-title')).toHaveCount(0);
    await expect(home().locator('.mh-row')).toHaveCount(1);
    await home().getByRole('button', { name: '全部', exact: true }).click();
    await expect(folder('example-mac').locator('.mh-row-title')).toHaveText('旧对话');
    await expect(folder('笔记本').locator('.mh-row-title')).toHaveText('新对话');
  } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});

for (const width of [390, 1360]) test(`mixed folder and folder-free hosts use one source-label hierarchy at ${width}px`, async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mixed-host-folders-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    for (const hub of [a, b]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bot','助手','fixture',1)");
      await hub.store.db.run("INSERT INTO conversations(id,type,title,owner_id,created_at,client_action_id) VALUES('same','direct','同名对话','owner',1,'same')");
      await hub.store.db.run("INSERT INTO conversation_members VALUES('same','user','owner',0),('same','bot','bot',0)");
    }
    await new ConversationFolders(a.store.db).change('owner', { type: 'create', id: 'work', name: '工作', conversationId: 'same', revision: 0 });
    await pair(page, a, 'example-mac'); await pair(page, b, '示例电脑', true);
    await mode(page, '按对话').click();
    await page.setViewportSize({ width, height: 844 });
    if (width < 761) await openMobileHome(page);
    const list = width < 761 ? workspace(page).locator('.mobile-home') : sidebar(page);
    await expectListOption(page, '按主机分组', false);
    await expect(list.locator('[data-conversation-id="same"]')).toHaveCount(2);
    for (const name of ['example-mac', '示例电脑']) await expect(list.locator('.host-source-badge').filter({ hasText: name }).first()).toBeVisible();
    await page.screenshot({ path: info.outputPath(`mixed-host-folders-${width}.png`) });
    const folderSources = await list.locator('.folder-heading .host-source-badge').count();
    const rowSources = await list.locator(':is(.mh-row,.conversation-row) .host-source-badge').count();
    expect(folderSources > 0 && rowSources > 0, 'one host must not be labeled at folder level while another is labeled at conversation level').toBe(false);
    expect(rowSources).toBe(0);
    const unfiled = list.locator('.conversation-folder').filter({ has: page.locator('.folder-heading .host-source-badge', { hasText: '示例电脑' }) });
    await expect(unfiled.locator('.folder-name')).toHaveText('未分组');
    await expect(unfiled.locator('.folder-count')).toHaveText('1');
    await unfiled.locator('[data-conversation-id="same"]').click();
    expect(await workspace(page).getAttribute('data-active-host')).toBe(`hub_${createHash('sha256').update(Buffer.from(b.auth.publicKey, 'base64')).digest('hex')}`);
    await workspace(page).getByRole('textbox', { name: '消息', exact: true }).fill('示例电脑草稿');
    if (width < 761) await openMobileHome(page);
    await expect(unfiled.locator('[data-conversation-id="same"]')).toContainText('示例电脑草稿');
    await setListOption(page, '按主机分组', true); await expect(list.locator('.host-source-badge')).toHaveCount(0);
    await setListOption(page, '按主机分组', false);
    await expect(unfiled.locator('[data-conversation-id="same"]')).toContainText('示例电脑草稿');
    await expect(list.locator('[data-conversation-id="same"]')).toHaveCount(2);
    expect((await new ConversationFolders(b.store.db).read('owner')).folders).toEqual([]);
    // The desktop splitter intentionally extends 4px outside its sidebar.
    const content = width < 761 ? list : list.locator('.combined-sidebar');
    expect(await content.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});

test('conversation lists stay ordered while two replies from one Bot stream', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sidebar-stream-order-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','Fixture Bot','fixture',1)");
    const a = await hub.store.createConversation('owner', ['alpha'], 'Session A', 'session-a');
    const b = await hub.store.createConversation('owner', ['alpha'], 'Session B', 'session-b');
    await new ConversationFolders(hub.store.db).change('owner', { type: 'create', id: 'work', name: 'Work', conversationId: a.id, revision: 0 });
    await new ConversationFolders(hub.store.db).change('owner', { type: 'move', folderId: 'work', conversationId: b.id, revision: 1 });
    await pair(page, hub, 'Fixture Host');
    const publish = (conversationId: string, text: string, status: 'streaming' | 'complete', id?: string) =>
      hub.store.publishBotMessage('alpha', { conversationId, id, status, blocks: [{ type: 'text', text }] });

    await mode(page, '打开 ADHD 模式').click();
    const picker = page.locator('.adhd-shell .sidebar');
    const rows = picker.locator('.conversation-row');
    const row = (chat: typeof a) => picker.locator(`[data-conversation-id="${chat.id}"]`);
    const pane = (chat: typeof a) => page.locator(`.adhd-card[data-pane-conversation="${chat.id}"]`);
    for (const chat of [a, b]) {
      await picker.getByRole('checkbox', { name: `加入面板：Fixture Host · ${chat.title}`, exact: true }).check();
    }
    await expect(picker.locator('.conversation-folder[data-folder-id="work"] .conversation-row')).toHaveCount(2);
    const text = new Map([[a.id, 'Synthetic A '.repeat(35)], [b.id, 'Synthetic B '.repeat(35)]]);
    const first = await publish(a.id, text.get(a.id)!, 'streaming');
    await expect(pane(a).locator('.message .markdown').last()).toContainText('Synthetic A');
    const second = await publish(b.id, text.get(b.id)!, 'streaming');
    await expect(pane(b).locator('.message .markdown').last()).toContainText('Synthetic B');
    const readOrder = () => rows.locator('strong').allTextContents();
    await expect.poll(readOrder).toEqual(['Session B', 'Session A']);
    await expect(rows.locator('[data-agent-state="working"]')).toHaveCount(2);
    const initial = await readOrder();
    const observed: { step: string; order: string[] }[] = [{ step: 'Both replies started', order: initial }];
    for (const [index, [chat, message]] of ([[a, first], [b, second], [a, first], [b, second], [a, first], [b, second]] as const).entries()) {
      const step = `Fragment ${index + 1} in ${chat.title}`;
      const next = text.get(chat.id)! + `\n\n${step}`;
      text.set(chat.id, next);
      const time = row(chat).locator('time');
      const before = await time.getAttribute('datetime');
      await publish(chat.id, next, index > 3 ? 'complete' : 'streaming', message.id);
      await expect(pane(chat).locator('.message .markdown').last()).toContainText(step);
      await expect(time).not.toHaveAttribute('datetime', before!);
      await expect(rows.locator('[data-agent-state="working"]')).toHaveCount(Math.min(2, 5 - index));
      observed.push({ step, order: await readOrder() });
    }
    await publish(a.id, 'A new independent message', 'complete');
    await expect(row(a)).toContainText('A new independent message');
    await expect.poll(readOrder).toEqual(['Session A', 'Session B']);
    observed.push({ step: 'New message in Session A', order: await readOrder() });

    await picker.getByRole('button', { name: '按对话', exact: true }).click();
    const flat = sidebar(page).locator('.conversation-row strong');
    await sidebar(page).locator(`[data-conversation-id="${b.id}"]`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '分组置顶', exact: true }).click();
    await expect(sidebar(page).locator('.conversation-row').first().getByLabel('已分组置顶')).toBeVisible();
    await publish(a.id, 'A new message while B is pinned', 'complete');
    await expect(sidebar(page).getByText('A new message while B is pinned', { exact: false })).toBeVisible();
    await expect(flat).toHaveText(['Session B', 'Session A']);
    observed.push({ step: 'New message in A with B pinned', order: await flat.allTextContents() });
    await page.setViewportSize({ width: 390, height: 844 });
    await openMobileHome(page);
    const phone = workspace(page).locator('.mh-row .mh-row-title');
    await expect(phone).toHaveText(['Session B', 'Session A']);
    observed.push({ step: 'Phone inbox with B pinned', order: await phone.allTextContents() });
    await info.attach('session-order.json', {
      body: JSON.stringify({ browser: page.context().browser()?.version(), observed }, null, 2),
      contentType: 'application/json',
    });
    expect(observed.slice(1, 7).map(entry => entry.order)).toEqual(Array.from({ length: 6 }, () => initial));
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test('new messages rank Bots across combined, host-grouped and snapshot views', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sidebar-bot-recency-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    for (const [id, name] of [['aa1', 'AA1'], ['gg1', 'GG1']])
      await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,'fixture',1)", [id, name]);
    const gg = await a.store.createConversation('owner', ['gg1'], 'TaroBird', 'gg');
    const running = await a.store.publishBotMessage('gg1', { conversationId: gg.id, blocks: [{ type: 'text', text: '正在检查。'.repeat(100) }], status: 'streaming' });
    const aa = await a.store.createConversation('owner', ['aa1'], 'AGY 日常', 'aa');
    await a.store.publishBotMessage('aa1', { conversationId: aa.id, blocks: [{ type: 'text', text: '已完成旧任务' }] });
    await pair(page, a, '主机 A'); await pair(page, b, '主机 B', true);
    const firstBot = () => sidebar(page).locator('.bot-tree').first();
    await expect(firstBot()).toHaveAttribute('data-bot-id', 'aa1');
    await sidebar(page).locator(`[data-conversation-id="${aa.id}"]`).click();
    const composer = () => workspace(page).getByRole('textbox', { name: '消息', exact: true });
    await composer().fill('排序时保留草稿');
    const progress = async (suffix: string) => a.store.publishBotMessage('gg1', { id: running.id, conversationId: gg.id, blocks: [{ type: 'text', text: suffix }], status: 'streaming' });
    await progress('第一轮进展');
    await expect(sidebar(page).getByText('第一轮进展', { exact: true })).toBeVisible();
    await expect(firstBot()).toHaveAttribute('data-bot-id', 'aa1');
    await expect(sidebar(page).locator(`[data-conversation-id="${aa.id}"]`)).toHaveAttribute('aria-current', 'page');
    await expect(composer()).toHaveValue('排序时保留草稿');
    await setListOption(page, '按主机分组', true);
    await expect(firstBot()).toHaveAttribute('data-bot-id', 'aa1');
    await a.store.publishBotMessage('aa1', { conversationId: aa.id, blocks: [{ type: 'text', text: 'AA1 这次确实有新消息' }] });
    await expect(firstBot()).toHaveAttribute('data-bot-id', 'aa1');
    await progress('第二轮进展');
    await expect(sidebar(page).getByText('第二轮进展', { exact: true })).toBeVisible();
    await expect(firstBot()).toHaveAttribute('data-bot-id', 'aa1');
    await setListOption(page, '按主机分组', false);
    await expect(firstBot()).toHaveAttribute('data-bot-id', 'aa1');
    await page.reload();
    await expect(firstBot()).toHaveAttribute('data-bot-id', 'aa1');
    await expect(composer()).toHaveValue('排序时保留草稿');
    await page.goto('about:blank');
    // Force the real offline snapshot path rather than replaying a few events.
    for (let i = 0; i < 1001; i++) await a.store.appendBotEvent('gg1', gg.id, 'turn.state', { phase: 'thinking', i });
    await progress('离线期间的新进展');
    const snapshots: unknown[] = [];
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => { const frame = JSON.parse(String(payload)); if (frame.type === 'snapshot.message') snapshots.push(frame); }));
    await page.goto(a.url);
    await expect.poll(() => snapshots.length).toBeGreaterThan(0);
    await expect(sidebar(page).getByText('离线期间的新进展', { exact: true })).toBeVisible();
    await expect(firstBot()).toHaveAttribute('data-bot-id', 'aa1');
    await mode(page, '按对话').click();
    await expect(sidebar(page).locator('.conversation-row').first()).toHaveAttribute('data-conversation-id', aa.id);
    await a.store.publishBotMessage('gg1', { conversationId: gg.id, blocks: [{ type: 'text', text: 'GG1 的独立新消息' }] });
    await expect(sidebar(page).locator('.conversation-row').first()).toHaveAttribute('data-conversation-id', gg.id);
    await mode(page, '按 Bot').click();
    await page.screenshot({ path: info.outputPath('bot-recent-activity.png') });
  } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});

test('desktop defaults to Bots; flat inbox shares phone ordering and keeps selection, draft and saved layout', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sidebar-layout-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    for (const [id, name] of [['alpha', '产品助手'], ['beta', '研究助手']])
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES(?,?,'fixture',1)", [id, name]);
    await hub.store.db.run("UPDATE bots SET engine='claude', model='claude-opus-5-5' WHERE id='beta'");
    const old = await hub.store.createConversation('owner', ['alpha'], '设计讨论', 'old');
    const direct = await hub.store.createConversation('owner', ['beta'], '研究报告', 'direct');
    const group = await hub.store.createConversation('owner', ['alpha', 'beta'], '产品工作群', 'group', { type: 'group' });
    const topic = await hub.store.createConversation('owner', [], '界面体验', 'topic', { parentId: group.id });
    const archived = await hub.store.createConversation('owner', ['alpha'], '归档讨论', 'archived');
    await hub.store.updateConversation('owner', archived.id, { archived: true });
    await pair(page, hub, '主机 A');
    await expect(mode(page, '按 Bot')).toHaveAttribute('aria-pressed', 'true');
    await expect(sidebar(page).locator('.bot-tree')).toHaveCount(2);
    await sidebar(page).locator(`[data-conversation-id="${old.id}"]`).click();
    const composer = workspace(page).getByRole('textbox', { name: '消息', exact: true });
    await composer.fill('切换排列时保留草稿');
    await hub.store.publishBotMessage('beta', { conversationId: direct.id, blocks: [{ type: 'text', text: '研究报告最新进展' }], status: 'complete' });
    await hub.store.publishBotMessage('alpha', { conversationId: topic.id, blocks: [{ type: 'text', text: '群组话题最新消息' }], status: 'complete' });
    await mode(page, '按对话').click();
    const rows = sidebar(page).locator('.conversation-row');
    const groupRow = sidebar(page).locator(`[data-conversation-id="${group.id}"]`);
    await expect(sidebar(page).locator('.bot-tree')).toHaveCount(0);
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toHaveAttribute('data-conversation-id', group.id);
    await expect(rows.nth(1)).toHaveAttribute('data-conversation-id', direct.id);
    await expect(groupRow).toContainText('界面体验：群组话题最新消息');
    await expect(groupRow.locator('.unread-badge')).toHaveText('1');
    await expect(groupRow.locator('.avatar')).toBeVisible();
    await expect(sidebar(page).locator(`[data-conversation-id="${direct.id}"] .inbox-row-bot`)).toHaveText('研究助手');
    await expect(sidebar(page).locator(`[data-conversation-id="${old.id}"]`)).toHaveAttribute('aria-current', 'page');
    await expect(composer).toHaveValue('切换排列时保留草稿');
    // A short title must not leave a growing blank before its Bot identity.
    // Measure actual text, not the flex box, and retain a little breathing room.
    const directRow = sidebar(page).locator(`[data-conversation-id="${direct.id}"]`);
    const resize = workspace(page).getByRole('separator', { name: '调整侧栏宽度' });
    for (const size of ['default', 'wide']) {
      if (size === 'wide') { await resize.focus(); await page.keyboard.press('End'); }
      await expect(directRow.locator('.inbox-row-bot')).toBeVisible();
      const geometry = await directRow.evaluate(row => {
        const title = row.querySelector('strong')!, bot = row.querySelector('.inbox-row-bot')!, icon = row.querySelector('.inbox-row-meta .bot-brand-icon')!;
        const text = document.createRange(); text.selectNodeContents(title);
        const a = text.getBoundingClientRect(), b = bot.getBoundingClientRect(), c = icon.getBoundingClientRect();
        return { gap: b.left - Math.min(a.right, title.getBoundingClientRect().right), sameLine: Math.abs((a.top + a.bottom - b.top - b.bottom) / 2), iconWidth: c.width, contained: c.right <= row.getBoundingClientRect().right };
      });
      expect(geometry.gap).toBeGreaterThanOrEqual(7);
      expect(geometry.gap).toBeLessThanOrEqual(9);
      expect(geometry.sameLine).toBeLessThan(3);
      expect(geometry.iconWidth).toBe(12);
      expect(geometry.contained).toBe(true);
    }
    await expect(directRow.locator('.inbox-row-bot .bot-brand-icon')).toHaveCount(0);
    await expect(directRow.locator('.inbox-row-bot .bot-name')).toHaveAttribute('aria-label', '研究助手，当前配置模型：claude-opus-5-5');
    await expect(directRow.locator('.inbox-row-model')).toHaveAttribute('title', '当前配置模型：claude-opus-5-5');
    await expect(directRow.locator('.inbox-row-model .bot-brand-icon')).toHaveCSS('background-color', 'rgb(217, 119, 87)');
    await expect(groupRow.locator('.bot-brand-icon')).toHaveCount(0);
    await expect(sidebar(page).locator(`[data-conversation-id="${old.id}"] .bot-brand-icon`)).toHaveCount(0);
    await resize.dblclick();
    await page.screenshot({ path: info.outputPath('desktop-conversation-layout.png') });

    // Existing context actions operate on the same rows and pin precedes recency.
    await sidebar(page).locator(`[data-conversation-id="${old.id}"]`).click({ button: 'right' });
    await page.getByRole('menu', { name: '对话操作', exact: true }).getByRole('menuitem', { name: '分组置顶', exact: true }).click();
    await expect(rows.first()).toHaveAttribute('data-conversation-id', old.id);
    await expect(rows.first().getByLabel('已分组置顶', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await mode(page, '按 Bot').click();
    await expect(sidebar(page).locator('.bot-tree')).toHaveCount(2);
    await expect(sidebar(page).locator('.bot-tree[data-bot-id="beta"] .bot-name .bot-brand-icon')).toBeVisible();
    await expect(composer).toHaveValue('切换排列时保留草稿');
    await sidebar(page).locator(`[data-conversation-id="${topic.id}"]`).click();
    await mode(page, '按对话').click();
    await expect(groupRow).toHaveAttribute('aria-current', 'page');
    await sidebar(page).locator(`[data-conversation-id="${old.id}"]`).click();
    await page.reload();
    await expect(mode(page, '按对话')).toHaveAttribute('aria-pressed', 'true');
    await expect(composer).toHaveValue('切换排列时保留草稿');
    await expect(rows.first()).toHaveAttribute('data-conversation-id', old.id);

    // The narrowest desktop sidebar remains bounded in every shape-based theme.
    const separator = workspace(page).getByRole('separator', { name: '调整侧栏宽度' });
    await separator.focus(); await page.keyboard.press('Home');
    for (const palette of ['white-teal', 'cli', 'pixel']) {
      await page.evaluate(palette => { document.documentElement.dataset.palette = palette; }, palette);
      expect(await sidebar(page).locator('.conversation-list').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await sidebar(page).locator('.sidebar-layout-switch').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(mode(page, '按对话')).toBeVisible();
      await expect(sidebar(page).locator('.inbox-row-bot').first()).toBeHidden();
      await page.screenshot({ path: info.outputPath(`narrow-${palette}.png`), animations: 'disabled' });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(sidebar(page).locator('.sidebar-layout-switch')).toBeHidden();
    await workspace(page).getByRole('button', { name: '打开会话列表', exact: true }).click();
    await expect(workspace(page).locator('.mobile-home')).toBeVisible();
    await expect(workspace(page).locator('.mh-row')).toHaveCount(3);
    await expect(workspace(page).locator(`.mh-row[data-conversation-id="${direct.id}"] .bot-name .bot-brand-icon`)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test('desktop conversation marks align before the time while previews keep their space', async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sidebar-model-column-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online,engine,model) VALUES('beta','研究助手','fixture',1,'claude','claude-opus-5-5')");
    const { now, stamps } = await page.evaluate(() => ({
      now: new Date(2026, 11, 14, 21).getTime(),
      stamps: [
        new Date(2026, 11, 14, 20, 46).getTime(), new Date(2026, 11, 12, 12).getTime(),
        new Date(2026, 11, 5, 12).getTime(), new Date(2025, 11, 12, 12).getTime(),
      ],
    }));
    const cases = [
      { title: '今天', time: '20:46' },
      { title: '周末复盘', time: '周六' },
      { title: '月初对话', time: '12/5' },
      { title: '跨年后继续跟进的项目与调研进展记录', time: '2025/12/12' },
    ];
    const chats = [];
    const previewText = '这条消息预览在窄侧栏仍应显示，并且不能被尾部模型标记占用一整列';
    for (const [index, fixture] of cases.entries()) {
      const chat = await hub.store.createConversation('owner', ['beta'], fixture.title, `brand-column-${index}`);
      const message = await hub.store.publishBotMessage('beta', { conversationId: chat.id, blocks: [{ type: 'text', text: previewText }], status: 'complete' });
      const at = stamps[index]!;
      await hub.store.db.run("UPDATE messages SET created_at=? WHERE id=?", [at, message.id]);
      await hub.store.db.run("UPDATE events SET at=?, payload_json=json_set(payload_json,'$.createdAt',?) WHERE conversation_id=? AND json_extract(payload_json,'$.id')=? AND kind LIKE 'message.%'", [at, at, chat.id, message.id]);
      chats.push(chat);
    }
    await pair(page, hub, '示例主机');
    await page.clock.setFixedTime(now);
    await mode(page, '按对话').click();
    const rows = chats.map(chat => sidebar(page).locator(`[data-conversation-id="${chat.id}"]`));
    for (const [index, row] of rows.entries()) {
      await expect(row.locator('.inbox-row-meta time')).toHaveText(cases[index]!.time);
      await expect(row.locator('.inbox-row-meta .bot-brand-icon')).toBeVisible();
      await expect(row.locator('.row-text small')).toHaveText(previewText);
    }
    const ancient = rows[3]!;
    await ancient.click({ button: 'right' });
    await page.getByRole('menu', { name: '对话操作', exact: true }).getByRole('menuitem', { name: '分组置顶', exact: true }).click();
    await expect(ancient.getByLabel('已分组置顶', { exact: true })).toBeVisible();

    const geometry = () => Promise.all(rows.map(row => row.evaluate(element => {
      const box = (selector: string) => element.querySelector(selector)!.getBoundingClientRect();
      const time = element.querySelector('time')!, range = document.createRange();
      range.selectNodeContents(time);
      const printedTime = range.getBoundingClientRect();
      const mark = box('.inbox-row-model .bot-brand-icon'), title = box('.inbox-row-title>strong');
      const pin = element.querySelector('.inbox-row-title>.lucide-pin')?.getBoundingClientRect();
      const preview = box('.row-text small'), badge = element.querySelector('.unread-badge')?.getBoundingClientRect();
      return {
        titleRight: Math.max(title.right, pin?.right ?? 0),
        rowRight: element.getBoundingClientRect().right,
        markLeft: mark.left, markRight: mark.right, markWidth: mark.width,
        timeLeft: printedTime.left, timeRight: printedTime.right,
        timeCenter: (printedTime.top + printedTime.bottom) / 2, markCenter: (mark.top + mark.bottom) / 2,
        previewRight: preview.right, previewWidth: preview.width, badgeLeft: badge?.left,
      };
    })));
    const visible = await geometry();
    for (const row of visible) {
      expect(row.markWidth).toBe(12);
      expect(row.markLeft - row.titleRight).toBeGreaterThanOrEqual(5);
      expect(row.timeLeft - row.markRight).toBeGreaterThanOrEqual(5);
      expect(row.timeRight).toBeCloseTo(visible[0]!.timeRight, 0);
      expect(row.rowRight - row.timeRight).toBeLessThanOrEqual(10);
      expect(Math.abs(row.timeCenter - row.markCenter)).toBeLessThan(2);
      expect(row.previewRight).toBeGreaterThan(row.markLeft);
      if (row.badgeLeft !== undefined) expect(row.previewRight).toBeLessThanOrEqual(row.badgeLeft);
    }
    for (const row of visible.slice(1, 3)) expect(row.markLeft).toBeCloseTo(visible[0]!.markLeft, 0);

    await page.evaluate(() => { document.documentElement.dataset.modelIcons = 'hidden'; });
    const hidden = await geometry();
    for (const [index, row] of rows.entries()) {
      await expect(row.locator('.inbox-row-meta .bot-brand-icon')).toBeHidden();
      await expect(row.locator('.inbox-row-meta time')).toHaveText(cases[index]!.time);
      const preview = (await row.locator('.row-text small').boundingBox())!;
      expect(preview.width - visible[index]!.previewWidth).toBeLessThanOrEqual(12);
      const { titleRight, timeLeft } = hidden[index]!;
      expect(timeLeft - titleRight).toBeGreaterThanOrEqual(5);
    }
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test('rapid selections survive closing and reopening while IndexedDB writes are pending', async ({ page, context }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'selection-close-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  let reopened: Page | undefined;
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','助手','fixture',1)");
    const chats = [];
    for (const [index, title] of ['原对话', '快速切换中间对话', '关闭前最后对话'].entries()) {
      chats.push(await hub.store.createConversation('owner', ['alpha'], title, `close_${index}`));
    }
    await pair(page, hub, '主机 A');
    await sidebar(page).locator(`[data-conversation-id="${chats[0]!.id}"]`).click();
    await expect(workspace(page).getByRole('heading', { name: chats[0]!.title, exact: true })).toBeVisible();
    // A real queued IDB transaction makes the unload window deterministic.
    // Navigation closes it, just as a busy cache transaction is interrupted.
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('tarocub-v1');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const tx = db.transaction('settings', 'readwrite');
      const keepBusy = () => { tx.objectStore('settings').get('selection-close-fixture').onsuccess = keepBusy; };
      keepBusy();
      window.addEventListener('pagehide', () => { try { tx.abort(); } catch { /* Already closed. */ } db.close(); }, { once: true });
    });
    await sidebar(page).locator(`[data-conversation-id="${chats[1]!.id}"]`).click();
    await sidebar(page).locator(`[data-conversation-id="${chats[2]!.id}"]`).click();
    await expect(workspace(page).getByRole('heading', { name: chats[2]!.title, exact: true })).toBeVisible();
    await page.close();
    reopened = await context.newPage(); await reopened.goto(hub.url);
    await expect(workspace(reopened).getByRole('heading', { name: chats[2]!.title, exact: true })).toBeVisible();
    await expect(sidebar(reopened).locator(`[data-conversation-id="${chats[2]!.id}"]`)).toHaveAttribute('aria-current', 'page');
  } finally { await reopened?.close(); await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test('host grouping defaults off, removes redundant badges and preserves same-ID actions, drafts and saved choices', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sidebar-layout-hosts-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    for (const hub of [a, b]) {
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('bot','同名助手','fixture',1)");
      await hub.store.db.run("INSERT INTO conversations(id,type,title,owner_id,created_at,client_action_id) VALUES('same','direct','同名对话','owner',1,'same')");
      await hub.store.db.run("INSERT INTO conversation_members VALUES('same','user','owner',0)");
      await hub.store.db.run("INSERT INTO conversation_members VALUES('same','bot','bot',0)");
    }
    await pair(page, a, '主机 A'); await mode(page, '按对话').click();
    await pair(page, b, '主机 B', true);
    await expect(mode(page, '按对话')).toHaveAttribute('aria-pressed', 'true');
    const id = (hub: HubServer) => `hub_${createHash('sha256').update(Buffer.from(hub.auth.publicKey, 'base64')).digest('hex')}`;
    const hostA = () => sidebar(page).locator(`[data-host-id="${id(a)}"]`);
    const hostB = () => sidebar(page).locator(`[data-host-id="${id(b)}"]`);
    const savedGrouping = () => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open('tarocub-hosts-v1'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      try { return await new Promise<boolean>((resolve, reject) => { const request = db.transaction('meta').objectStore('meta').get('preferences'); request.onsuccess = () => resolve(JSON.parse(request.result).sidebarGroupByHost); request.onerror = () => reject(request.error); }); } finally { db.close(); }
    });
    await expectListOption(page, '按主机分组', false);
    await expect(sidebar(page).locator('.host-heading')).toHaveCount(0);
    await expect(sidebar(page).locator('.conversation-row')).toHaveCount(2);
    await expect(hostA().locator('.host-source-badge')).toHaveCount(1);
    await expect(hostB().locator('.host-source-badge')).toHaveCount(1);
    await b.store.publishBotMessage('bot', { conversationId: 'same', blocks: [{ type: 'text', text: 'B 最新消息' }], status: 'complete' });
    await expect(hostB().locator('.conversation-row')).toContainText('B 最新消息');
    await a.store.publishBotMessage('bot', { conversationId: 'same', blocks: [{ type: 'text', text: 'A 最新消息' }], status: 'complete' });
    await expect(hostA().locator('.conversation-row')).toContainText('A 最新消息');
    await page.screenshot({ path: info.outputPath('combined-conversations.png') });
    await hostA().locator('[data-conversation-id="same"]').click({ button: 'right' });
    await page.getByRole('menu', { name: '对话操作', exact: true }).getByRole('menuitem', { name: '重命名', exact: false }).click();
    const rename = page.getByRole('dialog', { name: '重命名对话', exact: true });
    await rename.getByRole('textbox').fill('A 独有名称');
    await rename.getByRole('button', { name: '保存', exact: true }).click();
    await expect(hostA().locator('.conversation-row')).toContainText('A 独有名称');
    await expect(hostB().locator('.conversation-row')).toContainText('同名对话');
    await hostA().locator('.conversation-row').click();
    await workspace(page).getByRole('textbox', { name: '消息', exact: true }).fill('A 的草稿');
    await expect(mode(page, '按对话')).toHaveAttribute('aria-pressed', 'true');
    await mode(page, '按 Bot').click();
    await expect(sidebar(page).getByRole('region', { name: 'Bot', exact: true })).toHaveCount(1);
    await expect(sidebar(page).locator('.bot-tree-heading .host-source-badge')).toHaveCount(2);
    await expect(sidebar(page).locator('.bot-tree-conversations .host-source-badge')).toHaveCount(0);
    await expect(sidebar(page).locator('.conversation-row').first()).toContainText('A 独有名称');
    await page.screenshot({ path: info.outputPath('combined-bots.png') });
    await hostB().locator('.conversation-row').click();
    await workspace(page).getByRole('textbox', { name: '消息', exact: true }).fill('B 的草稿');
    await hostA().locator('.conversation-row').click();
    await expect(workspace(page).getByRole('textbox', { name: '消息', exact: true })).toHaveValue('A 的草稿');
    await expect(mode(page, '按 Bot')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open('tarocub-hosts-v1'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      try { return await new Promise<string>((resolve, reject) => { const request = db.transaction('meta').objectStore('meta').get('selectedHost'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); } finally { db.close(); }
    })).toBe(id(a));
    await page.reload(); await expect(mode(page, '按 Bot')).toHaveAttribute('aria-pressed', 'true');
    await expect(workspace(page)).toHaveAttribute('data-active-host', id(a));
    await expectListOption(page, '按主机分组', false);
    await setListOption(page, '按主机分组', true);
    await expect(sidebar(page).locator('.host-heading')).toHaveCount(2);
    await expect(sidebar(page).locator('.host-source-badge')).toHaveCount(0);
    await expect(workspace(page).getByRole('textbox', { name: '消息', exact: true })).toHaveValue('A 的草稿');
    await page.screenshot({ path: info.outputPath('grouped-bots.png') });
    await expect.poll(savedGrouping).toBe(true);
    await page.reload(); await expectListOption(page, '按主机分组', true);
    await mode(page, '按对话').click();
    await expect(sidebar(page).locator('.host-heading')).toHaveCount(2);
    await expect(sidebar(page).locator('.host-source-badge')).toHaveCount(0);
    await sidebar(page).getByRole('combobox', { name: '筛选运行主机' }).selectOption(id(b));
    await expect(sidebar(page).locator('.host-heading')).toHaveCount(0);
    await expect(sidebar(page).locator('.conversation-row')).toHaveCount(1);
    await expect(workspace(page).getByRole('textbox', { name: '消息', exact: true })).toHaveValue('B 的草稿');
    await sidebar(page).getByRole('combobox', { name: '筛选运行主机' }).selectOption('');
    await setListOption(page, '按主机分组', false);
    await expect.poll(savedGrouping).toBe(false);
    await page.reload(); await expectListOption(page, '按主机分组', false);
    await expect(sidebar(page).locator('.host-heading')).toHaveCount(0);
    await expect(sidebar(page).locator('.conversation-row')).toHaveCount(2);
  } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});

// Reads every inbox row in one frame. "visible" counts the title characters a
// reader sees before the ellipsis; "label" is the painted part of the Bot name.
const inboxGeometry = (page: Page, scope = sidebar(page)) => scope.locator('.conversation-inbox .conversation-row').evaluateAll(rows => rows.map(row => {
  const title = row.querySelector<HTMLElement>('.inbox-row-title>strong')!, line = row.querySelector('.inbox-row-title')!.getBoundingClientRect();
  const box = title.getBoundingClientRect(), text = title.textContent ?? '', truncated = title.scrollWidth > title.clientWidth;
  const style = getComputedStyle(title), probe = document.createElement('canvas').getContext('2d')!;
  probe.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  let visible = text.length;
  if (truncated) {
    const limit = box.right - probe.measureText('…').width + 0.5;
    visible = [...text].findIndex((_, index) => { const range = document.createRange(); range.setStart(title.firstChild!, index); range.setEnd(title.firstChild!, index + 1); return range.getBoundingClientRect().right > limit; });
  }
  const bot = row.querySelector<HTMLElement>('.inbox-row-bot'), clip = bot?.getClientRects().length ? bot.getBoundingClientRect() : undefined;
  const painted = (selector: string) => { const node = row.querySelector<HTMLElement>(selector); if (!clip || !node?.getClientRects().length) return 0; const rect = node.getBoundingClientRect(); return Math.max(0, Math.min(rect.right, clip.right) - Math.max(rect.left, clip.left)); };
  const label = row.querySelector<HTMLElement>('.inbox-row-bot .bot-name-label'), badge = row.querySelector('.host-source-badge')?.getBoundingClientRect();
  const pin = row.querySelector('.inbox-row-title>.lucide-pin')?.getBoundingClientRect();
  const mark = row.querySelector('.inbox-row-meta .bot-brand-icon')?.getBoundingClientRect();
  const rowBox = row.getBoundingClientRect();
  const markWidth = mark ? Math.max(0, Math.min(mark.right, rowBox.right) - Math.max(mark.left, rowBox.left)) : 0;
  return { title: text, visible, truncated, label: painted('.inbox-row-bot .bot-name-label'), labelFull: label?.scrollWidth ?? 0, icon: Math.max(painted('.inbox-row-bot .bot-brand-icon'), markWidth),
    gap: clip && clip.width ? clip.left - box.right : undefined, line: { top: line.top, bottom: line.bottom, right: line.right },
    badge: badge && { top: badge.top, right: badge.right }, pin: pin && { right: pin.right, width: pin.width },
    overflow: row.scrollWidth > row.clientWidth + 1 || row.querySelector('.inbox-row-title')!.scrollWidth > row.querySelector('.inbox-row-title')!.clientWidth + 1 };
}));
type InboxGeometry = Awaited<ReturnType<typeof inboxGeometry>>[number];
function expectTitleFirst(row: InboxGeometry, where: string) {
  const at = `${where} ${JSON.stringify(row)}`;
  // While the title is cut, no Bot-name text may hold space on its line.
  if (row.truncated) expect(row.label, at).toBeLessThanOrEqual(0.5);
  // An engine icon is either whole or absent, never a clipped sliver.
  expect([0, 12], at).toContain(Math.round(row.icon));
  // The host label sits on the preview line and leaves the title line whole.
  if (row.badge) { expect(row.badge.top, at).toBeGreaterThanOrEqual(row.line.bottom - 1); expect(row.line.right, at).toBeGreaterThanOrEqual(row.badge.right - 1); }
  if (row.pin) { expect(row.pin.width, at).toBeGreaterThan(0); expect(row.pin.right, at).toBeLessThanOrEqual(row.line.right + 0.5); }
  expect(row.overflow, at).toBe(false);
}

test('inbox titles keep their width ahead of Bot names and host labels at every sidebar width', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sidebar-inbox-titles-'));
  const a = await HubServer.start({ stateDir: path.join(root, 'a'), clientDir: path.resolve('dist') });
  const b = await HubServer.start({ stateDir: path.join(root, 'b'), origins: [a.url] });
  try {
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online,engine) VALUES('kimi','KIMI 研究助手','fixture',1,'kimi')");
    await a.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('plain','资料整理员','fixture',1)");
    await b.store.db.run("INSERT INTO bots(id,name,secret_hash,online,engine) VALUES('gem','Gemini 助手','fixture',1,'antigravity')");
    const group = await a.store.createConversation('owner', ['kimi', 'plain'], '产品与研发联合周会讨论组', 'group', { type: 'group' });
    const pinned = await a.store.createConversation('owner', ['plain'], '供应链风险排查与周报汇总', 'pinned');
    const english = await a.store.createConversation('owner', ['kimi'], 'Quarterly budget review and planning', 'english');
    const short = await a.store.createConversation('owner', ['kimi'], '演讲', 'short');
    const long = await a.store.createConversation('owner', ['kimi'], '季度经营复盘与预算调整会', 'long');
    const other = await b.store.createConversation('owner', ['gem'], '跨主机同步的设计评审记录', 'other');
    for (const [hub, bot, chat] of [[a, 'kimi', group], [a, 'plain', pinned], [a, 'kimi', english], [a, 'kimi', short], [b, 'gem', other], [a, 'kimi', long]] as const)
      await hub.store.publishBotMessage(bot, { conversationId: chat.id, blocks: [{ type: 'text', text: `${chat.title} 的最新进展` }], status: 'complete' });
    await pair(page, a, '项目工作室的 Mac mini'); await pair(page, b, '主机 B', true);
    await mode(page, '按对话').click();
    await sidebar(page).locator(`[data-conversation-id="${pinned.id}"]`).click({ button: 'right' });
    await page.getByRole('menu', { name: '对话操作', exact: true }).getByRole('menuitem', { name: '分组置顶', exact: true }).click();
    await sidebar(page).locator(`[data-conversation-id="${short.id}"]`).click();
    await a.store.publishBotMessage('kimi', { conversationId: long.id, blocks: [{ type: 'text', text: '新的回复' }], status: 'complete' });
    await expect(sidebar(page).locator(`[data-conversation-id="${long.id}"] .unread-badge`)).toBeVisible();
    await expect(sidebar(page).locator('.folder-heading .host-source-badge')).toHaveCount(2);
    await expect(sidebar(page).locator('.conversation-row .host-source-badge')).toHaveCount(0);
    const width = (value: number) => page.evaluate(value => document.documentElement.style.setProperty('--desktop-sidebar-width', `${value}px`), value);
    const titled = (rows: InboxGeometry[], title: string) => rows.find(row => row.title === title)!;
    for (const palette of ['default', 'cli', 'white-teal']) {
      await page.evaluate(palette => { if (palette === 'default') delete document.documentElement.dataset.palette; else document.documentElement.dataset.palette = palette; }, palette);
      for (const size of [480, 360, 288, 272, 240, 200]) {
        await width(size);
        await expect(sidebar(page)).toHaveCSS('width', `${size}px`);
        const rows = await inboxGeometry(page);
        for (const row of rows) expectTitleFirst(row, `${palette}@${size}`);
        // The default width must keep enough of a 12-character title to tell chats apart.
        if (size === 272) expect(titled(rows, long.title).visible, `${palette}@272`).toBeGreaterThanOrEqual(6);
        if (size >= 360) {
          // Wide sidebars keep the title → Bot order and the short-title spacing.
          const brief = titled(rows, short.title);
          expect(brief.truncated).toBe(false);
          expect(brief.label).toBeGreaterThanOrEqual(brief.labelFull - 0.5);
          expect(brief.gap).toBeGreaterThanOrEqual(7); expect(brief.gap).toBeLessThanOrEqual(9);
        }
      }
    }
    await page.evaluate(() => { delete document.documentElement.dataset.palette; });
    await width(272);
    await page.screenshot({ path: info.outputPath('inbox-titles-272.png'), animations: 'disabled' });
    await width(240);
    await page.screenshot({ path: info.outputPath('inbox-titles-240.png'), animations: 'disabled' });

    // Selection checkboxes take room from the same line without reordering it.
    await width(272);
    await sidebar(page).locator(`[data-conversation-id="${long.id}"]`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '多选', exact: true }).click();
    await expect(sidebar(page).locator(`[data-conversation-id="${long.id}"]`)).toHaveAttribute('aria-checked', 'true');
    for (const row of await inboxGeometry(page)) expectTitleFirst(row, 'bulk@272');
    await sidebar(page).getByRole('button', { name: '取消多选', exact: true }).click();

    // ADHD picker rows add a pending marker and a checkbox around the same row.
    const question: Block[] = [{ type: 'card', title: '需要选择', elements: [{ type: 'button', text: '提交', actionId: 'askq_submit', value: { cctb_lark: 'ask_user_question', action: 'form_submit', requestId: 'question' } }] }];
    await a.store.publishBotMessage('kimi', { conversationId: long.id, blocks: question });
    await page.getByRole('button', { name: '打开 ADHD 模式', exact: true }).click();
    const picker = page.locator('.adhd-shell > .sidebar');
    await expect(picker.locator(`[data-conversation-id="${long.id}"] .adhd-picker-attention`)).toHaveText('待回答');
    for (const size of [480, 272, 200]) {
      await width(size);
      await expect(picker).toHaveCSS('width', `${size}px`);
      const rows = await inboxGeometry(page, picker);
      expect(rows).toHaveLength(6);
      for (const row of rows) expectTitleFirst(row, `adhd@${size}`);
    }
    await page.getByRole('button', { name: '返回聊天', exact: true }).click();

    // English titles follow the same order.
    await page.evaluate(() => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('tarocub-hosts-v1');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => { const db = open.result, tx = db.transaction('meta', 'readwrite'), store = tx.objectStore('meta'), get = store.get('preferences');
        get.onsuccess = () => store.put(JSON.stringify({ ...(get.result ? JSON.parse(get.result) : {}), locale: 'en' }), 'preferences');
        tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(tx.error); };
    }));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(sidebar(page).locator('.conversation-inbox .conversation-row')).toHaveCount(6);
    for (const size of [272, 200]) {
      await width(size);
      const rows = await inboxGeometry(page);
      for (const row of rows) expectTitleFirst(row, `en@${size}`);
      if (size === 272) expect(titled(rows, english.title).visible).toBeGreaterThanOrEqual(10);
    }
  } finally { await page.close(); await a.close(); await b.close(); await rm(root, { recursive: true, force: true }); }
});
