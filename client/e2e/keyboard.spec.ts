import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from './fixtures/vite.js';
import { HubServer } from '../../src/hub/server.js';
import { messageAction } from './fixtures/message-actions.js';
import { showDisconnectedBots, selectConversation, waitForClientOnline } from './fixtures/mobile.js';

// Deliberate viewport-signal simulation, not a claim of a physical OS keyboard.
async function simulatedViewport(page: Page) {
  await page.addInitScript(() => {
    const visual = Object.assign(new EventTarget(), { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
    (window as any).setAcceptanceViewport = (height: number, top = 0, scale = 1) => {
      Object.assign(visual, { height, offsetTop: top, scale }); visual.dispatchEvent(new Event('resize')); visual.dispatchEvent(new Event('scroll'));
    };
  });
}
const viewport = (page: Page, height: number, top = 0, scale = 1) => page.evaluate(({ height, top, scale }) => (window as any).setAcceptanceViewport(height, top, scale), { height, top, scale });
async function pair(page: Page, hub: HubServer) {
  await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole('button', { name: '配对此设备', exact: true }).click();
  await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await showDisconnectedBots(page); await waitForClientOnline(page);
}
const within = async (page: Page, selector: string, top: number, bottom: number) => {
  await expect.poll(async () => page.locator(selector).filter({ visible: true }).evaluateAll(elements => elements.map(element => { const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom }; }))).toEqual(expect.arrayContaining([expect.objectContaining({ top: expect.any(Number), bottom: expect.any(Number) })]));
  await expect.poll(async () => page.locator(selector).filter({ visible: true }).evaluateAll((elements, bounds) => elements.every(element => { const rect = element.getBoundingClientRect(); return rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1; }), { top, bottom })).toBe(true);
};
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test('repeated keyboard opening and dismissal preserve the header and restore only one bottom inset', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'keyboard-inset-cycle-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await page.setViewportSize({ width: 430, height: 932 });
    await simulatedViewport(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','助手','fixture')");
    const chat = await hub.store.createConversation('owner', ['alpha'], '键盘切换布局', 'keyboard-insets');
    await pair(page, hub); await selectConversation(page, chat.title);
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--safe-area-inset-top', '59px');
      document.documentElement.style.setProperty('--safe-area-inset-bottom', '34px');
    });
    const input = page.getByRole('textbox', { name: '消息', exact: true });
    const geometry = () => page.evaluate(() => {
      const header = document.querySelector('.conversation-header')!.getBoundingClientRect();
      const composer = document.querySelector('.composer')!.getBoundingClientRect();
      return { headerTop: header.top, headerHeight: header.height, composerBottom: composer.bottom };
    });
    const closed = { headerTop: 0, headerHeight: 115, composerBottom: 932 - 34 };
    await expect.poll(geometry).toEqual(closed);
    await input.focus(); // Focus alone must not move either edge of the page.
    await expect.poll(geometry).toEqual(closed);
    for (let cycle = 0; cycle < 3; cycle++) {
      await viewport(page, 550);
      await expect.poll(geometry).toEqual({ headerTop: 0, headerHeight: 115, composerBottom: 550 - 8 });
      await input.fill('输入时标题保持原位');
      await expect.poll(geometry).toEqual({ headerTop: 0, headerHeight: 115, composerBottom: 550 - 8 });
      if (cycle === 0) await page.screenshot({ path: info.outputPath('keyboard-open.png'), clip: { x: 0, y: 0, width: 430, height: 550 } });
      await viewport(page, 932);
      await input.blur();
      await expect.poll(geometry).toEqual(closed);
      await expect(input).toHaveValue('输入时标题保持原位');
      await input.fill('');
      await expect.poll(geometry).toEqual(closed);
    }
    await page.screenshot({ path: info.outputPath('keyboard-closed-after-three-cycles.png') });
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test('visual keyboard keeps quoted attachment composer reachable and preserves the draft across hide and zoom', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'keyboard-chat-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await simulatedViewport(page);
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','产品搭档','fixture'),('beta','研究助手','fixture')");
    const group = await hub.store.createConversation('owner', ['alpha', 'beta'], '手机输入体验', 'group', { type: 'group' });
    const original = await hub.store.publishBotMessage('alpha', { conversationId: group.id, blocks: [{ type: 'text', text: '请引用这段建议，和文件说明一起发送。\n' + '消息区仍应可以阅读和滚动。\n'.repeat(20) }] });
    await pair(page, hub); await selectConversation(page, group.title);
    await messageAction(page, page.locator(`[data-message-id="${original.id}"]`), '引用回复');
    const draft = '这是一份键盘展开后仍可编辑的草稿。';
    await page.getByRole('textbox', { name: '消息', exact: true }).fill(draft);
    await page.locator('input[type="file"][multiple]').setInputFiles([{ name: '方案一.txt', mimeType: 'text/plain', buffer: Buffer.from('一') }, { name: '方案二.txt', mimeType: 'text/plain', buffer: Buffer.from('二') }]);
    await viewport(page, 500, 24);
    await expect(page.getByRole('region', { name: '群聊方式与讨论状态' })).toBeHidden();
    await within(page, '.conversation-header', 24, 524);
    await page.screenshot({ path: info.outputPath('keyboard-composer-before-bounds.png') });
    await within(page, '.composer textarea,.composer-toolbar', 24, 524);
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    await expect(page.getByRole('region', { name: '待发送的附件' }).getByRole('listitem')).toHaveCount(2);
    await expect.poll(() => page.locator('.message-scroll').evaluate(element => element.clientHeight)).toBeGreaterThan(80);
    await page.screenshot({ path: info.outputPath('keyboard-composer.png'), clip: { x: 0, y: 24, width: 390, height: 500 } });
    await viewport(page, 422, 0, 2);
    await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--app-height'))).toBe('');
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveValue(draft);
    await viewport(page, 844);
    await expect(page.getByRole('region', { name: '群聊方式与讨论状态' })).toBeVisible();
    await within(page, '.composer-toolbar', 0, 844);
    await expect(page.getByRole('region', { name: '待发送的附件' }).getByRole('listitem')).toHaveCount(2);
    await viewport(page, 500);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect.poll(async () => (await hub.store.snapshot('owner', group.id)).messages.filter(message => message.authorType === 'user').length).toBe(1);
    const sent = (await hub.store.snapshot('owner', group.id)).messages.find(message => message.authorType === 'user')!;
    expect(sent.replyTo).toBe(original.id); expect(sent.blocks.filter(block => block.type === 'file')).toHaveLength(2);
    expect(sent.blocks).toContainEqual({ type: 'text', text: draft });
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test('short visual viewport keeps group creation scrollable and settings navigation inside the visible area', async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'keyboard-dialog-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await simulatedViewport(page);
    for (let i = 0; i < 8; i++) await hub.store.db.run('INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)', [`bot${i}`, `项目助手 ${i + 1}`, 'fixture']);
    await pair(page, hub);
    const home = page.locator('.mobile-home');
    await home.getByRole('button', { name: '新建', exact: true }).click();
    await home.getByRole('menu').getByRole('menuitem', { name: '新建群组', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建群组', exact: true });
    await dialog.getByLabel('群组名称（可选）', { exact: true }).fill('键盘下创建的群组');
    await viewport(page, 420, 20);
    await within(page, '.creation-dialog[open]', 20, 440);
    await expect.poll(() => dialog.locator('.profile-avatar').evaluateAll(elements => elements.every(element => { const rect = element.getBoundingClientRect(); return Math.abs(rect.width - rect.height) < 1 && rect.width >= 28; }))).toBe(true);
    await dialog.getByRole('checkbox').first().check();
    const create = dialog.getByRole('button', { name: '创建群组', exact: true }); await create.scrollIntoViewIfNeeded();
    await within(page, '.creation-dialog button.primary', 20, 440);
    await page.screenshot({ path: info.outputPath('keyboard-creation.png'), clip: { x: 0, y: 20, width: 390, height: 420 } });
    await create.click(); await expect(dialog).toBeHidden();
    await viewport(page, 844);
    await page.getByRole('button', { name: '更多聊天操作', exact: true }).click();
    await page.getByRole('dialog', { name: '聊天操作', exact: true }).getByRole('button', { name: '打开连接设置', exact: true }).click();
    await viewport(page, 420, 20);
    await within(page, '.preferences-dialog[open]', 20, 440);
    await within(page, '.preferences-header', 20, 440);
    await expect.poll(() => page.locator('.settings-content').evaluate(element => element.clientHeight)).toBeGreaterThan(100);
    await page.screenshot({ path: info.outputPath('keyboard-settings.png'), clip: { x: 0, y: 20, width: 390, height: 420 } });
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

for (const kind of ['对话', '群组'] as const) for (const keyboard of ['visual', 'android'] as const) {
  test(`phone ${kind} ${keyboard} creation keeps its heading and name label clear of the sheet edge after focus scrolling`, async ({ page }, info) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'keyboard-create-heading-'));
    const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
    try {
      await simulatedViewport(page); await page.emulateMedia({ reducedMotion: 'reduce' });
      for (let i = 0; i < 6; i++) await hub.store.db.run('INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)', [`bot${i}`, `助手 ${i + 1}`, 'fixture']);
      await pair(page, hub);
      await page.evaluate(mode => {
        document.documentElement.dataset.density = mode === 'android' ? 'compact' : 'standard';
        if (mode === 'android') document.documentElement.dataset.nativeInsets = 'android';
      }, keyboard);
      const home = page.locator('.mobile-home');
      await home.getByRole('button', { name: '新建', exact: true }).click();
      await home.getByRole('menuitem', { name: `新建${kind}`, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: `新建${kind}`, exact: true });
      const name = dialog.getByLabel(`${kind}名称（可选）`, { exact: true });
      await name.fill(`键盘下的${kind}`);
      const top = keyboard === 'android' ? 0 : 20;
      if (keyboard === 'android') await page.setViewportSize({ width: 390, height: 420 });
      await viewport(page, 420, top);
      // Model the native focus scroll that revealed the field while scrolling
      // the title and close button outside the original sheet's clipping box.
      await name.evaluate(element => element.scrollIntoView({ block: 'start' }));
      // Also exercise a native scroll that brings the label to the very edge
      // of the form, without consulting scroll-padding / scroll-margin.
      await name.evaluate(element => {
        const form = element.closest('form')!;
        const label = element.closest('label')!;
        form.scrollTop += label.getBoundingClientRect().top - form.getBoundingClientRect().top;
      });
      await page.screenshot({ path: info.outputPath(`creation-${kind}-focus.png`), clip: { x: 0, y: top, width: 390, height: 420 } });
      await expect(dialog.getByRole('heading', { name: `新建${kind}`, exact: true })).toBeInViewport();
      await expect(dialog.getByRole('button', { name: '关闭新建对话', exact: true })).toBeInViewport();
      const host = dialog.locator(':scope > .runtime-host-label');
      await expect(host).toBeVisible();
      // Native focus scrolling does not always honour CSS scroll margins.
      // The scrollport itself must never paint over the fixed host caption.
      await expect.poll(async () => {
        const hostBox = (await host.boundingBox())!;
        const form = (await dialog.locator(':scope > form').boundingBox())!;
        return form.y - hostBox.y - hostBox.height;
      }).toBeGreaterThanOrEqual(8);
      await expect.poll(async () => {
        const hostBox = (await host.boundingBox())!;
        const label = (await name.locator('..').boundingBox())!;
        return label.y - hostBox.y - hostBox.height;
      }).toBeGreaterThanOrEqual(8);
      await expect.poll(async () => {
        const header = (await dialog.locator(':scope > header').boundingBox())!;
        const label = (await name.locator('..').boundingBox())!;
        return label.y - header.y - header.height;
      }).toBeGreaterThanOrEqual(8);
      await expect(name).toHaveValue(`键盘下的${kind}`);
      await dialog.getByRole('checkbox').last().check();
      await expect(dialog.getByRole('heading', { name: `新建${kind}`, exact: true })).toBeInViewport();
      await dialog.getByRole('button', { name: `创建${kind}`, exact: true }).click();
      await expect(dialog).toBeHidden();
      expect((await hub.store.conversations('owner')).map(chat => ({ title: chat.title, botIds: chat.botIds }))).toEqual([{ title: `键盘下的${kind}`, botIds: ['bot5'] }]);
    } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
  });
}

test('pairing input and desktop layout survive keyboard-sized viewport signals and rotation', async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'keyboard-pairing-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await simulatedViewport(page); await page.goto(hub.url);
    await page.getByLabel('主机名称', { exact: true }).fill('我的 Mac mini');
    await viewport(page, 420);
    // Viewport events commit in the controller's next animation frame. Wait
    // for that band before asking the browser whether the action needs scroll.
    await expect.poll(() => page.locator('.pairing-page').evaluate(element => element.getBoundingClientRect().height)).toBe(420);
    const connect = page.getByRole('button', { name: '配对此设备', exact: true }); await connect.scrollIntoViewIfNeeded();
    await within(page, '.pairing-card form > button.primary', 0, 420);
    await expect(page.getByLabel('主机名称', { exact: true })).toHaveValue('我的 Mac mini');
    // Import and manual pairing are separate actions in a scrollable form;
    // both remain reachable, but need not fit in the keyboard band together.
    await page.getByRole('button', { name: '粘贴连接信息', exact: true }).scrollIntoViewIfNeeded();
    await within(page, '.pairing-import-actions button.primary', 0, 420);
    await viewport(page, 844);
    await page.setViewportSize({ width: 1360, height: 900 }); await viewport(page, 900);
    await expect.poll(() => page.locator('.pairing-card').evaluate(element => element.getBoundingClientRect().width)).toBeLessThan(500);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test('keyboard resize follows the latest message but preserves an explicit history position', async ({ page, browserName }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'keyboard-scroll-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  try {
    await simulatedViewport(page); await page.emulateMedia({ reducedMotion: 'reduce' });
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','助手','fixture')");
    const chat = await hub.store.createConversation('owner', ['alpha'], '键盘与阅读位置', 'scroll');
    for (let i = 0; i < 40; i++) await hub.store.publishBotMessage('alpha', { conversationId: chat.id, blocks: [{ type: 'text', text: `阅读记录 ${i}：收起和展开键盘时，保持正在阅读的位置。` }] });
    await pair(page, hub); await selectConversation(page, chat.title);
    const scroll = page.locator('.message-scroll');
    const distance = () => scroll.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight);
    await expect.poll(distance).toBeLessThan(3);
    await viewport(page, 500, 24); await expect.poll(distance).toBeLessThan(3);
    // An explicit user intent, unlike resize-generated scroll events, opts out
    // of following the tail before moving to older messages.
    if (browserName === 'webkit') {
      // Playwright does not support wheel input in mobile WebKit.
      await scroll.evaluate(element => { element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1000 })); element.scrollTop = 0; });
    } else {
      // A synthetic wheel + scrollTop assignment does not produce Chromium's
      // native scrolling sequence and can race the virtualizer's end anchor.
      await scroll.hover(); await page.mouse.wheel(0, -1000);
    }
    await expect(page.getByRole('button', { name: '回到最新消息', exact: true })).toBeVisible();
    // The jump mounts previously unmeasured rows. WebKit can publish their
    // ResizeObserver corrections after the button is already visible. Capture
    // a settled reading position, including the virtualizer's 150 ms deferred
    // iOS inertia correction, not its temporary size estimate.
    await scroll.evaluate(async element => {
      let previous = '', stableFrames = 0;
      for (let frame = 0; frame < 120; frame++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const signature = `${element.scrollTop}/${element.scrollHeight}/${[...element.querySelectorAll<HTMLElement>('.message')].map(row => `${row.dataset.index}:${row.style.transform}:${row.getBoundingClientRect().height}`).join(',')}`;
        stableFrames = signature === previous ? stableFrames + 1 : 0;
        if (stableFrames >= 12) return;
        previous = signature;
      }
      throw new Error('History rows did not finish measuring before keyboard resize');
    });
    await expect.poll(distance).toBeGreaterThan(844);
    const position = await scroll.evaluate(element => element.scrollTop);
    await viewport(page, 844);
    await expect.poll(() => scroll.evaluate((element, before) => Math.abs(element.scrollTop - before), position)).toBeLessThan(3);
    await viewport(page, 500);
    await expect.poll(() => scroll.evaluate((element, before) => Math.abs(element.scrollTop - before), position)).toBeLessThan(3);
    await page.getByRole('button', { name: '回到最新消息', exact: true }).click(); await expect.poll(distance).toBeLessThan(3);
    // Also exercise a genuinely resized browser layout, as with native resize.
    await page.setViewportSize({ width: 390, height: 500 }); await viewport(page, 500);
    await within(page, '.composer textarea,.composer-toolbar', 0, 500);
    await expect.poll(distance).toBeLessThan(3);
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});


for (const width of [320, 430]) test(`native overlay keeps the new Bot form and close action visible after a window shrink at ${width}px`, async ({ page }, info) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'keyboard-window-shrink-'));
  const vite = await createServer({ plugins: [{ name: 'native-overlay-fixture', enforce: 'pre', transform(code, id) {
    if (id.endsWith('/src/MobileViewport.tsx')) return code.replace("platform === 'ios' || platform === 'android' ? nativeKeyboardMotion[platform] : false", 'nativeKeyboardMotion.android');
  } }], server: { port: 0, host: '127.0.0.1' } });
  await vite.listen(); const url = vite.resolvedUrls!.local[0]!;
  const hub = await HubServer.start({ stateDir: root, origins: [new URL(url).origin] });
  try {
    await page.setViewportSize({ width, height: 932 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(url); await page.getByLabel('Hub 地址', { exact: true }).fill(hub.url);
    await preparePairing(page, hub); await page.getByRole('button', { name: '配对此设备', exact: true }).click();
    await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
    await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' }); await waitForClientOnline(page);
    await page.route('**/api/bots/catalog', route => route.fulfill({ status: 200, json: { engines: [{ id: 'codex', available: true, models: [{ id: 'default', efforts: [] }], defaultModel: 'default', defaultEffort: '' }] } }));
    await page.getByRole('button', { name: '新建', exact: true }).filter({ visible: true }).click();
    await page.getByRole('menuitem', { name: '新建 Bot', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建 Bot', exact: true });
    await dialog.getByText('高级设置', { exact: true }).click();
    const field = dialog.getByLabel('工作区（可选）', { exact: true });
    await field.fill('/tmp/retained-draft');
    const keyboard = (height: number) => page.evaluate(height => window.dispatchEvent(new CustomEvent('tarobot-keyboard', { detail: { height, at: Date.now() - 1000 } })), height);
    await keyboard(400);
    const bounds = () => field.evaluate(node => ({ top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom }));
    await expect.poll(async () => (await bounds()).bottom).toBeLessThanOrEqual(532);
    await page.setViewportSize({ width, height: 750 });
    await expect.poll(() => page.locator('html').evaluate(node => node.style.getPropertyValue('--app-height'))).toBe('350px');
    await page.waitForTimeout(250);
    await page.screenshot({ path: info.outputPath('new-bot-after-window-shrink.png') });
    await info.attach('new-bot-field-after-window-shrink', { body: JSON.stringify(await bounds()), contentType: 'application/json' });
    await expect.poll(async () => (await bounds()).bottom).toBeLessThanOrEqual(350);
    await expect.poll(async () => (await bounds()).top).toBeGreaterThanOrEqual(0);
    await expect(field).toBeFocused(); await expect(field).toHaveValue('/tmp/retained-draft');
    expect(await page.evaluate(() => scrollY)).toBe(0);
    await expect(dialog.getByRole('heading', { name: '新建 Bot', exact: true })).toBeInViewport();
    await expect(dialog.getByRole('button', { name: '关闭新建对话', exact: true })).toBeInViewport();
    // Repeated native/window signals must not pull a form the reader scrolled
    // back to the field; only an actual geometry change needs another reveal.
    const form = dialog.locator(':scope > form');
    const offset = await form.evaluate(node => { node.scrollTop -= 25; return node.scrollTop; });
    await keyboard(400); await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForTimeout(100);
    expect(await form.evaluate(node => node.scrollTop)).toBeCloseTo(offset, 1);
    // A visible upper field must not produce even a redundant scroll write.
    const name = dialog.getByLabel('Bot 名称', { exact: true });
    await name.fill('保留名称');
    await page.setViewportSize({ width, height: 780 });
    await page.waitForTimeout(100);
    await form.evaluate(node => {
      const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
      (window as any).focusResizeWrites = [];
      Object.defineProperty(node, 'scrollTop', { configurable: true,
        get() { return descriptor.get!.call(this); },
        set(value) { (window as any).focusResizeWrites.push(value); descriptor.set!.call(this, value); },
      });
    });
    await page.setViewportSize({ width, height: 750 });
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => (window as any).focusResizeWrites)).toEqual([]);
    await expect(name).toBeFocused();
    // With no native keyboard, a lower focused field is left to normal browser
    // scrolling; the controller must not take ownership of that resize.
    await keyboard(0); await page.waitForTimeout(100);
    await field.fill('/tmp/retained-draft');
    await form.evaluate(node => { node.scrollTop -= 25; (window as any).focusResizeWrites = []; });
    await page.setViewportSize({ width, height: 700 });
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => (window as any).focusResizeWrites)).toEqual([]);
    await dialog.getByRole('button', { name: '关闭新建对话', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  } finally { await page.close(); await hub.close(); await vite.close(); await rm(root, { recursive: true, force: true }); }
});

const androidLandscapeTest = test.extend<{
  androidIme: {
    hub: HubServer;
    openChat: (title: string) => Promise<void>;
    showKeyboard: (height: number) => Promise<void>;
  };
}>({
  androidIme: async ({ page }, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'android-landscape-ime-'));
    const vite = await createServer({ plugins: [{ name: 'android-landscape-ime-fixture', enforce: 'pre', transform(code, id) {
      // Simulate the native overlap signal with the production viewport controller and browser pairing.
      if (id.endsWith('/src/MobileViewport.tsx')) return code.replace("platform === 'ios' || platform === 'android' ? nativeKeyboardMotion[platform] : false", 'nativeKeyboardMotion.android');
    } }], server: { port: 0, host: '127.0.0.1' } });
    await vite.listen();
    const url = vite.resolvedUrls!.local[0]!;
    const hub = await HubServer.start({ stateDir: root, origins: [new URL(url).origin] });
    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const openChat = async (title: string) => {
        await page.goto(url);
        await page.getByLabel('Hub 地址', { exact: true }).fill(hub.url);
        await preparePairing(page, hub);
        await page.getByRole('button', { name: '配对此设备', exact: true }).click();
        await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
        await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
        await waitForClientOnline(page);
        await selectConversation(page, title);

        await page.evaluate(() => {
          document.documentElement.dataset.platform = 'android';
          document.documentElement.dataset.nativeInsets = 'android';
          document.documentElement.style.setProperty('--safe-area-inset-bottom', '24px');
        });
      };
      const showKeyboard = (height: number) => page.evaluate(height =>
        window.dispatchEvent(new CustomEvent('tarobot-keyboard', { detail: { height, at: Date.now() - 1000 } })), height);
      await use({ hub, openChat, showKeyboard });
    } finally {
      await page.close();
      await hub.close();
      await vite.close();
      await rm(root, { recursive: true, force: true });
    }
  },
});

androidLandscapeTest('short Android landscape keeps the draft line and touch Send above the native IME', async ({ page, androidIme: { hub, openChat, showKeyboard } }) => {
  const landscape = { width: 882, height: 344 };
  const draft = 'Draft visible above the IME';
  await page.setViewportSize(landscape);
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,model,effort,online) VALUES('example','示例助手','fixture','codex','gpt-5.4','xhigh',1)");
  const chat = await hub.store.createConversation('owner', ['example'], '横屏输入验收', 'landscape-ime-chat');
  await openChat(chat.title);
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  const title = page.getByRole('heading', { name: chat.title, exact: true }).getByText(chat.title, { exact: true });
  const sidebar = page.locator('.host-workspace:not([hidden]) .sidebar');
  const shell = page.locator('.host-workspace:not([hidden]) .app-shell');
  const model = shell.locator('.composer-model-controls');

  const lineVisible = () => input.evaluate((element: HTMLTextAreaElement) => {
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    const x = rect.left + parseFloat(style.paddingLeft);
    const y = rect.top + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2 - element.scrollTop;
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = style.font;
    const caretX = x + ctx.measureText(element.value.slice(0, element.selectionEnd)).width;
    return document.elementFromPoint(x + 1, y) === element && document.elementFromPoint(caretX, y) === element;
  });
  const activeTarget = () => send.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const band = element.closest('.app-shell')!.getBoundingClientRect();
    return rect.width >= 44 && rect.height >= 44 && rect.top >= band.top && rect.bottom <= band.bottom + 1
      && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });

  await expect(page.getByRole('button', { name: '工作台', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await expect(model).toBeVisible();
  await input.tap();
  await showKeyboard(212);
  await expect(shell).toHaveCSS('height', '132px');
  await page.keyboard.insertText(draft);
  await expect(input).toHaveValue(draft);
  await expect(input).toBeFocused();
  expect(await input.evaluate((element: HTMLTextAreaElement) => element.selectionEnd)).toBe(draft.length);
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(sidebar).toBeInViewport();
  await expect.soft.poll(lineVisible, { message: 'the typed line and caret must be inside the editable hit area' }).toBe(true);
  await expect.poll(activeTarget, { message: 'the 44px touch Send target must be hittable' }).toBe(true);

  await showKeyboard(0);
  await expect(shell).toHaveCSS('height', '344px');
  await expect(model).toBeVisible();
  await expect(input).toHaveValue(draft);
  await expect.poll(lineVisible).toBe(true);

  await page.setViewportSize({ width: 344, height: 882 });
  await expect(input).toHaveValue(draft);
  await showKeyboard(360);
  await expect(shell).toHaveCSS('height', '522px');
  await expect.poll(lineVisible).toBe(true);
  await input.fill('');
  await expect(send).toBeDisabled();

  await showKeyboard(0);
  await page.setViewportSize(landscape);
  await input.tap();
  await showKeyboard(262);
  await expect(shell).toHaveCSS('height', '82px');
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(sidebar).toBeInViewport();
  await page.keyboard.insertText('Touch Send check');
  await expect.poll(lineVisible).toBe(true);
  await expect.poll(activeTarget).toBe(true);
  await send.tap();
  await expect.poll(async () => (await hub.store.snapshot('owner', chat.id)).messages
    .filter(message => message.authorType === 'user').flatMap(message => message.blocks))
    .toContainEqual({ type: 'text', text: 'Touch Send check' });
  await expect(input).toHaveValue('');
  expect(await page.locator('html').evaluate(el => getComputedStyle(el).getPropertyValue('--app-safe-bottom').trim())).toBe('0px');
});

const landscapeGroups = [
  '群聊验收',
  '横屏群聊验收',
  '横屏群聊验收讨论测试',
  '跨主机长群聊名称测试待验收',
  '跨主机群聊名称很长时也要看见当前话题测试验收',
];
const landscapeGroupViewports = [
  { width: 882, height: 344 },
  { width: 839, height: 293 },
  { width: 768, height: 360 },
];

const landscapeToolbarLabels = [
  '工作台', '文件', '会话工作区', '打开插件市场', '搜索当前对话', '打开连接设置', '更多聊天操作',
];

for (const groupTitle of landscapeGroups) {
  androidLandscapeTest(`short Android landscape keeps both group and topic labels readable (${groupTitle.length} characters)`, async ({ page, browserName, androidIme: { hub, openChat, showKeyboard } }) => {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','示例助手','fixture',1),('beta','测试助手','fixture',1)");
    const group = await hub.store.createConversation('owner', ['alpha', 'beta'], groupTitle, 'landscape-ime-group', { type: 'group' });
    const topic = await hub.store.createConversation('owner', ['alpha', 'beta'], '短屏联调话题', 'landscape-ime-topic', { type: 'group', parentId: group.id });
    const draft = '测试群聊草稿';
    const shell = page.locator('.host-workspace:not([hidden]) .app-shell');
    const header = shell.locator('.conversation-header');
    const name = header.locator('h1 .chat-identity > span[title]');
    const topicButton = header.locator('.header-topic');
    const topicLabel = topicButton.locator('.header-topic-label');
    const toolbar = header.locator('.header-actions');
    const action = (name: string) => toolbar.getByRole('button', { name, exact: true });
    const scroll = () => toolbar.evaluate(node => ({
      start: node.scrollLeft, end: node.scrollWidth - node.clientWidth - node.scrollLeft,
    }));
    const items = header.getByRole('button', { name: '打开全群事项', exact: true });
    const input = shell.getByRole('textbox', { name: '消息', exact: true });
    const send = shell.getByRole('button', { name: '发送消息', exact: true });
    const centerHit = (target: Locator) => target.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    });
    const checkHeader = async (heading: string, topicText: string) => {
      await expect(name).toHaveText(heading);
      await expect(topicLabel).toHaveText(topicText);
      for (const label of [name, topicLabel]) {
        // Both labels must fit at least three em of text, or fit entirely.
        const { width, minimum } = await label.evaluate(element => ({
          width: element.getBoundingClientRect().width,
          minimum: Math.min(element.scrollWidth, parseFloat(getComputedStyle(element).fontSize) * 3),
        }));
        expect.soft(width, await label.innerText()).toBeGreaterThanOrEqual(minimum - 0.01);
        expect.soft(await centerHit(label), await label.innerText()).toBe(true);
      }
      if (topicText === '默认讨论') {
        // The fixed default label fits alongside the minimum readable group name.
        expect.soft(await topicLabel.evaluate(node => node.clientWidth)).toBe(await topicLabel.evaluate(node => node.scrollWidth));
      }
      const box = (await items.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual((await topicButton.boundingBox())!.x);
      expect(await centerHit(items)).toBe(true);
      expect(await centerHit(topicButton)).toBe(true);
    };
    const checkToolbar = async () => {
      await expect(toolbar.getByRole('button')).toHaveCount(landscapeToolbarLabels.length);
      expect((await scroll()).start).toBe(0);
      expect(await centerHit(action('工作台'))).toBe(true);
      for (const label of landscapeToolbarLabels) {
        const button = action(label);
        // Focusing a button should bring it inside the strip without scrolling the chat.
        await button.focus();
        await expect(button).toBeFocused();
        await expect.poll(() => centerHit(button), { message: label }).toBe(true);
        await expect.poll(() => button.evaluate(node => {
          const button = node.getBoundingClientRect();
          const strip = node.closest('.header-actions')!.getBoundingClientRect();
          return button.left >= strip.left - 0.5 && button.right <= strip.right + 0.5;
        }), { message: label }).toBe(true);
      }
      expect((await scroll()).end).toBeLessThanOrEqual(1);
      const first = action('工作台');
      await first.focus();
      await expect(first).toBeFocused();
      await expect.poll(() => centerHit(first)).toBe(true);
      await toolbar.evaluate(node => { node.scrollLeft = 0; });
      await input.focus();
      expect((await scroll()).start).toBe(0);
    };
    const checkBands = async (heading: string, topicText: string) => {
      for (const viewport of landscapeGroupViewports) {
        await page.setViewportSize(viewport);
        // Drive the keyboard signal independently of the inactive composer layout.
        await input.focus();
        for (const band of [132, 82]) {
          await androidLandscapeTest.step(`${viewport.width} × ${viewport.height}, ${band} px above IME`, async () => {
            await showKeyboard(viewport.height - band);
            await expect(shell).toHaveCSS('height', band + 'px');
            await checkHeader(heading, topicText);
            await checkToolbar();
            await expect(input).toHaveValue(draft);
            await expect(input).toBeFocused();
            expect(await centerHit(input)).toBe(true);
            expect(await centerHit(send)).toBe(true);
            expect((await send.boundingBox())!.height).toBeGreaterThanOrEqual(44);
            await within(page, '.composer textarea,.composer-toolbar [aria-label="发送消息"]', 0, band);
          });
        }
      }
    };

    await page.setViewportSize(landscapeGroupViewports[0]!);
    await openChat(group.title);
    await expect(shell.getByRole('button', { name: '工作台', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await input.tap();
    await page.keyboard.insertText(draft);
    await checkBands(group.title, '默认讨论');

    const activity = page.getByRole('dialog', { name: '群组活动', exact: true });
    const directory = page.getByRole('dialog', { name: '群内话题', exact: true });
    if (groupTitle.length === 22) {
      await header.getByRole('button', { name: /^群组活动 ·/ }).tap();
      await expect(activity.getByRole('button', { name: '群组成员', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await activity.getByRole('button', { name: '关闭群组活动', exact: true }).tap();
      await expect(activity).toHaveCount(0);
    }
    await items.tap();
    await expect(activity.getByRole('button', { name: '全群事项', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(directory).toHaveCount(0);
    await activity.getByRole('button', { name: '关闭群组活动', exact: true }).tap();
    await expect(activity).toHaveCount(0);
    await expect(input).toHaveValue(draft);
    await input.focus();
    await showKeyboard(360 - 82);
    await expect(shell).toHaveCSS('height', '82px');
    await topicButton.tap();
    await expect(directory).toBeVisible();
    await expect(activity).toHaveCount(0);
    await showKeyboard(0);
    await directory.locator('.topic-directory-row').filter({ hasText: topic.title }).tap();

    await expect(name).toHaveText(topic.title);
    await input.focus();
    await page.keyboard.insertText(draft);
    await checkBands(topic.title, group.title);

    if (groupTitle.length === 22 && browserName === 'chromium') {
      const session = await page.context().newCDPSession(page);
      const swipe = async (towardsEnd: boolean) => {
        const { x, y, width, height } = (await toolbar.boundingBox())!;
        const start = towardsEnd ? x + width - 8 : x + 8;
        const distance = (width - 16) * (towardsEnd ? -1 : 1);
        const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x?: number) =>
          session.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y: y + height / 2 }] });
        await touch('touchStart', start);
        for (let step = 1; step <= 8; step++) await touch('touchMove', start + distance * step / 8);
        await touch('touchEnd');
      };
      try {
        expect((await scroll()).end).toBeGreaterThan(0);
        await swipe(true);
        await expect.poll(async () => (await scroll()).end).toBeLessThanOrEqual(1);
        expect(await centerHit(action('更多聊天操作'))).toBe(true);
        await expect(input).toBeFocused();
        await swipe(false);
        await expect.poll(async () => (await scroll()).start).toBeLessThanOrEqual(1);
        expect(await centerHit(action('工作台'))).toBe(true);
        await expect(input).toBeFocused();
      } finally {
        await session.detach();
      }

      const restoreIme = async () => {
        await input.focus();
        await showKeyboard(360 - 82);
        await expect(shell).toHaveCSS('height', '82px');
        await expect(input).toHaveValue(draft);
      };
      for (const label of ['工作台', '文件', '会话工作区']) {
        const button = action(label);
        await button.tap();
        await expect(button).toHaveAttribute('aria-expanded', 'true');
        await showKeyboard(0);
        await expect(shell).toHaveCSS('height', '360px');
        await button.tap();
        await expect(button).toHaveAttribute('aria-expanded', 'false');
        await restoreIme();
      }

      await action('打开插件市场').tap();
      const market = page.getByRole('dialog', { name: '插件市场', exact: true });
      await expect(market).toBeVisible();
      await showKeyboard(0);
      await market.getByRole('button', { name: '关闭插件页', exact: true }).tap();
      await expect(market).toHaveCount(0);
      await restoreIme();

      await action('搜索当前对话').tap();
      await expect(page.locator('.history-search-header')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.history-search-header')).toHaveCount(0);
      await restoreIme();

      await action('打开连接设置').tap();
      const settings = page.getByRole('dialog', { name: '连接状态与线路', exact: true });
      await expect(settings).toBeVisible();
      await showKeyboard(0);
      await page.keyboard.press('Escape');
      await expect(settings).toHaveCount(0);
      await restoreIme();

      const more = action('更多聊天操作');
      await more.tap();
      await expect(more).toHaveAttribute('aria-expanded', 'true');
      await page.keyboard.press('Escape');
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await restoreIme();

      // The next IME session should start from the first action after a right-end tap.
      await showKeyboard(0);
      await expect(shell).toHaveCSS('height', '360px');
      await restoreIme();
      expect((await scroll()).start).toBe(0);
      expect(await centerHit(action('工作台'))).toBe(true);
      await checkHeader(topic.title, group.title);
    }

    await send.tap();
    await expect.poll(async () => (await hub.store.snapshot('owner', topic.id)).messages
      .filter(message => message.authorType === 'user').flatMap(message => message.blocks))
      .toContainEqual({ type: 'text', text: draft });
  });
}

androidLandscapeTest('short Android landscape keeps group input reachable through reconnect and history sync', async ({ page, androidIme: { hub, openChat, showKeyboard } }) => {
  const landscape = { width: 850, height: 314 };
  await page.setViewportSize({ width: 850, height: 560 });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','示例助手','fixture',1),('beta','同步助手','fixture',1)");
  const members = ['alpha', 'beta'];
  const group = await hub.store.createConversation('owner', members, '横屏群聊同步验收', 'ime-notices-group', { type: 'group' });
  const topic = await hub.store.createConversation('owner', members, '短屏同步话题', 'ime-notices-topic', { type: 'group', parentId: group.id });
  const history = await hub.store.createConversation('owner', ['alpha'], '另一段待同步历史', 'ime-notices-history');
  const old = await hub.store.publishBotMessage('alpha', { conversationId: history.id, blocks: [{ type: 'text', text: '初始历史' }] });
  let release = () => {};
  const pause = new Promise<void>(resolve => { release = resolve; });
  try {
    await openChat(group.title);
    await page.locator('.header-topic').tap();
    await page.getByRole('dialog', { name: '群内话题', exact: true }).locator('.topic-directory-row').filter({ hasText: topic.title }).tap();
    await expect(page.getByRole('heading', { name: topic.title, exact: true })).toBeVisible();
    const shell = page.locator('.host-workspace:not([hidden]) .app-shell');
    const input = shell.getByRole('textbox', { name: '消息', exact: true });
    const send = shell.getByRole('button', { name: '发送消息', exact: true });
    const historyStatus = shell.locator('.history-sync-status');
    const offlineBanner = shell.locator('.offline-banner');
    const noticeError = shell.locator('.conversation-notices .error-banner');
    const draft = 'Draft before drop';
    const edited = draft + ' offline';
    const sent = () => hub.store.snapshot('owner', topic.id).then(snapshot => snapshot.messages.filter(message => message.authorType === 'user'));
    const checkComposer = async (band: number, text: string) => {
      await expect(input).toHaveValue(text);
      await expect(input).toBeFocused();
      await expect.poll(() => input.evaluate((element: HTMLTextAreaElement) => {
        const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        const x = rect.left + parseFloat(style.paddingLeft);
        const lineY = rect.top + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2 - element.scrollTop;
        const context = document.createElement('canvas').getContext('2d')!;
        context.font = style.font;
        const caretX = x + context.measureText(element.value.slice(0, element.selectionEnd)).width;
        return document.elementFromPoint(rect.left + 12, rect.top + 5) === element
          && document.elementFromPoint(x + 1, lineY) === element
          && document.elementFromPoint(caretX, lineY) === element;
      })).toBe(true);
      await expect.poll(() => send.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.width >= 44 && rect.height >= 44
          && element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      })).toBe(true);
      await within(page, '.composer textarea,.composer-toolbar [aria-label="发送消息"]', 0, band);
    };
    const notice = shell.locator('.ime-notices-trigger');
    const dialog = page.getByRole('dialog', { name: '会话提示', exact: true });
    const closeNotice = async () => {
      await dialog.getByRole('button', { name: '关闭会话提示', exact: true }).tap();
      await expect(dialog).toHaveCount(0);
      await input.tap();
    };
    await expect(shell.getByRole('button', { name: '工作台', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await expect(historyStatus).toHaveCount(0);
    await input.tap();
    await page.keyboard.insertText(draft);
    await page.setViewportSize(landscape);
    await showKeyboard(196);
    await expect(shell).toHaveCSS('height', '118px');

    await page.context().setOffline(true);
    for (const peer of (hub as unknown as { clients: Set<{ ws: { terminate(): void } }> }).clients) peer.ws.terminate();
    await expect(offlineBanner).toBeAttached();
    await expect(noticeError).toBeAttached();
    await expect(notice).toHaveAccessibleName(/会话提示 · (连接中|离线)/);
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(offlineBanner).toBeHidden();
    await expect(noticeError).toBeHidden();
    await checkComposer(118, draft);
    await notice.tap();
    await expect(dialog.getByText(/已缓存的消息仍可阅读/)).toBeVisible();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await closeNotice();
    const editor = (await input.boundingBox())!;
    await input.tap({ position: { x: editor.width - 12, y: 16 } });
    await page.keyboard.insertText(' offline');
    await checkComposer(118, edited);
    expect(await sent()).toHaveLength(0);
    for (let version = 2; version <= 90; version++) {
      await hub.store.publishBotMessage('alpha', { id: old.id, conversationId: history.id, version, blocks: [{ type: 'text', text: `历史更新 ${version}` }] });
    }
    const original = hub.store.snapshotFrames.bind(hub.store);
    hub.store.snapshotFrames = async function* (...args) {
      for await (const frame of original(...args)) {
        yield frame;
        if (args[1] === history.id && frame.type === 'snapshot.message') await pause;
      }
    };

    await page.context().setOffline(false);
    await expect(historyStatus).toBeAttached({ timeout: 18000 });
    await expect(notice).toHaveAccessibleName(/会话提示 · .*同步历史/);
    await expect(historyStatus).toBeHidden();
    await checkComposer(118, edited);

    await showKeyboard(232);
    await expect(shell).toHaveCSS('height', '82px');
    await checkComposer(82, edited);
    await notice.tap();
    await expect(dialog.getByRole('progressbar')).toBeVisible();
    await closeNotice();
    await checkComposer(82, edited);

    await showKeyboard(0);
    await expect(shell).toHaveCSS('height', '314px');
    await expect(notice).toBeHidden();
    await expect(historyStatus).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await showKeyboard(274);
    await expect(shell).toHaveCSS('height', '570px');
    await expect(notice).toBeHidden();
    await expect(historyStatus).toBeVisible();
    await expect(input).toHaveValue(edited);

    await page.setViewportSize(landscape);
    await showKeyboard(196);
    await expect(shell).toHaveCSS('height', '118px');
    await input.tap();
    await checkComposer(118, edited);
    release();
    await expect(historyStatus).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    expect(await sent()).toHaveLength(0);
    await send.tap();
    await expect.poll(async () => (await sent()).flatMap(message => message.blocks)).toEqual([{ type: 'text', text: edited }]);
    await expect(input).toHaveValue('');
  } finally {
    release();
    await page.context().setOffline(false);
  }
});
