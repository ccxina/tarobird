import { test, expect, type Page } from '@playwright/test';
import { preparePairing } from './fixtures/pairing-invite.js';
import { selectConversation } from './fixtures/mobile.js';
import { codexSendChoiceFixture } from './fixtures/codex-send-choice.js';
import { messageAction } from './fixtures/message-actions.js';
import { openSettings, closeSettings } from './fixtures/settings.js';

test.use({ serviceWorkers: 'block' });
async function open(page: Page, f: Awaited<ReturnType<typeof codexSendChoiceFixture>>) {
  await page.goto(f.hub.url); await preparePairing(page, f.hub);
  await page.getByRole('button', { name: '配对此设备', exact: true }).click();
  await f.hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
  await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
  await selectConversation(page, f.chats[0]!.title);
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  await expect(page.locator('.claude-send-choice')).toHaveCount(0);
  await input.fill('先核对方案'); await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect.poll(() => f.turns.length).toBe(1);
  return input;
}

for (const phone of [false, true]) test(`${phone ? 'phone' : 'desktop'}: Codex supplements the running task by default and can explicitly queue`, async ({ page }, info) => {
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1360, height: 900 });
  const f = await codexSendChoiceFixture();
  try {
    const input = await open(page, f), send = page.getByRole('button', { name: '发送消息', exact: true });
    const next = page.getByRole('radio', { name: /^(排到下一轮|排队)$/ });
    const current = page.getByRole('radio', { name: /^(补充当前|补充)$/ });
    await expect(current).toBeChecked();
    await input.fill('先只看手机布局');
    if (phone) await send.click(); else await input.press('Enter');
    await expect.poll(() => f.inputs).toEqual(['先只看手机布局']);
    await expect(input).toHaveValue(''); await expect(current).toBeChecked();
    await expect(page.getByRole('button', { name: /管理待执行消息/ })).toHaveCount(0);
    await next.check();
    await input.fill('这一轮结束后再整理摘要'); await send.click();
    await expect(page.getByRole('button', { name: '管理待执行消息，共 1 条', exact: true })).toBeVisible();
    await expect(next).toBeChecked();
    expect(f.inputs).toEqual(['先只看手机布局']); expect(f.turns).toHaveLength(1);
    await input.fill('保留未发送的草稿');
    await page.screenshot({ path: info.outputPath('send-choice.png'), animations: 'disabled' });
    f.finish(); await expect.poll(() => f.turns.length).toBe(2);
    await expect(current).toBeChecked({ timeout: 10_000 });
    expect(f.turns[1]).toContain('这一轮结束后再整理摘要');
    await expect(input).toHaveValue('保留未发送的草稿');
  } finally { await page.close(); await f.close(); }
});

test('selection stays in its conversation; attachments and quotes force queue and commands keep their route', async ({ page }) => {
  const f = await codexSendChoiceFixture();
  try {
    const input = await open(page, f), current = page.getByRole('radio', { name: /^(补充当前|补充)$/ }), next = page.getByRole('radio', { name: /^(排到下一轮|排队)$/ });
    await next.check(); await input.fill('保留这段草稿');
    await selectConversation(page, f.chats[1]!.title); await expect(page.locator('.claude-send-choice')).toHaveCount(0);
    await selectConversation(page, f.chats[0]!.title); await expect(next).toBeChecked(); await expect(input).toHaveValue('保留这段草稿');
    await current.check();
    await page.locator('input.attachment-picker-input').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('next task attachment') });
    await expect(next).toBeChecked(); await expect(current).toBeDisabled();
    await page.getByRole('button', { name: '发送消息', exact: true }).click(); await expect(input).toHaveValue('');
    await expect(page.getByRole('button', { name: '管理待执行消息，共 1 条', exact: true })).toBeVisible();
    expect(f.inputs).toEqual([]); await expect(current).toBeChecked();
    const original = page.locator('article.message.user[data-message-id]').filter({ has: page.getByText('先核对方案', { exact: true }) });
    const originalId = await original.getAttribute('data-message-id');
    await messageAction(page, original, '引用回复');
    await input.fill('引用原话交给下一轮');
    await expect(next).toBeChecked(); await expect(current).toBeDisabled();
    await page.getByRole('button', { name: '发送消息', exact: true }).click(); await expect(input).toHaveValue('');
    await expect(page.getByRole('button', { name: '管理待执行消息，共 2 条', exact: true })).toBeVisible();
    const { messages } = await f.hub.store.snapshot('owner', f.chats[0]!.id);
    expect(messages.find(message => message.blocks.some(block => block.type === 'text' && block.text === '引用原话交给下一轮'))?.replyTo).toBe(originalId);
    expect(f.inputs).toEqual([]); await expect(current).toBeChecked();
    await input.fill('/help'); await expect(page.locator('.claude-send-choice')).toHaveCount(0);
    await page.getByRole('button', { name: '发送消息', exact: true }).click(); await expect(input).toHaveValue('');
    expect(f.inputs).toEqual([]);
  } finally { await page.close(); await f.close(); }
});

test('uncertain supplement cannot become a duplicate queue message, including after reload and task completion', async ({ page }) => {
  const f = await codexSendChoiceFixture();
  try {
    const input = await open(page, f), send = page.getByRole('button', { name: '发送消息', exact: true });
    const current = page.locator('.claude-send-choice [data-mode=current]'), next = page.locator('.claude-send-choice [data-mode=next]');
    await expect(current).toBeChecked(); f.options.loseAdmission = true;
    await input.fill('这条补充只发送一次'); await send.click();
    await expect(page.locator('.steering-receipt')).toContainText('待确认'); await expect(send).toBeEnabled();
    await next.check(); await expect(next).toBeChecked(); await send.click();
    await expect(page.locator('.error-banner')).toContainText('本次未重复排队');
    await expect(input).toHaveValue('这条补充只发送一次');
    await expect(page.getByRole('button', { name: /管理待执行消息/ })).toHaveCount(0);
    await page.reload(); await expect(input).toHaveValue('这条补充只发送一次');
    await expect(current).toBeChecked();
    f.finish(); await expect(page.getByText('本轮已完成。', { exact: true })).toBeVisible();
    // The finished reply can render before the composer receives idle status.
    // Exercise ordinary sending after that status, so this checks queue recovery.
    await expect(page.locator('.claude-send-choice')).toHaveCount(0, { timeout: 10_000 });
    await send.click(); await expect(page.locator('.error-banner')).toContainText('本次未重复排队');
    expect(f.inputs).toEqual(['这条补充只发送一次']); expect(f.turns).toHaveLength(1);
    await expect(page.getByRole('button', { name: /管理待执行消息/ })).toHaveCount(0);
    await expect(input).toHaveValue('这条补充只发送一次');
    const { messages } = await f.hub.store.snapshot('owner', f.chats[0]!.id);
    const authorMessages = messages.filter(message => message.authorType === 'user');
    expect(authorMessages).toHaveLength(2);
    expect(authorMessages.flatMap(message => message.blocks)).toContainEqual(expect.objectContaining({ type: 'steering', outcome: 'unknown' }));
  } finally { await page.close(); await f.close(); }
});

test('a task transition during preflight never steers the next task or silently queues the text', async ({ page }) => {
  const f = await codexSendChoiceFixture();
  let release = () => {};
  try {
    const input = await open(page, f), send = page.getByRole('button', { name: '发送消息', exact: true });
    await page.locator('[data-mode=next]').check(); await input.fill('预先排队的第二个任务'); await send.click(); await expect(input).toHaveValue('');
    await page.getByRole('radio', { name: /^(补充当前|补充)$/ }).check(); await input.fill('只补充第一个任务');
    let entered = false; const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/steer?botId=bot', async route => { entered = true; await gate; await route.continue(); });
    await send.click(); await expect.poll(() => entered).toBe(true);
    f.finish(); await expect.poll(() => f.turns.length).toBe(2); release();
    await expect(page.locator('.error-banner')).toBeVisible(); await expect(send).toBeEnabled();
    expect(f.inputs).toEqual([]); await expect(input).toHaveValue('只补充第一个任务');
    await expect(page.getByRole('button', { name: /管理待执行消息/ })).toHaveCount(0);
  } finally { release(); await page.close(); await f.close(); }
});

test('failed supplement preflight keeps the draft; unsupported engines retain ordinary sending', async ({ page }) => {
  const f = await codexSendChoiceFixture();
  try {
    const input = await open(page, f), send = page.getByRole('button', { name: '发送消息', exact: true });
    await page.getByRole('radio', { name: /^(补充当前|补充)$/ }).check(); await input.fill('连接恢复后核对');
    await page.route('**/steer?botId=bot', route => route.fulfill({ status: 503, body: 'offline' }));
    await send.click(); await expect(page.locator('.error-banner')).toBeVisible(); await expect(send).toBeEnabled();
    await expect(input).toHaveValue('连接恢复后核对'); expect(f.inputs).toEqual([]); expect(f.turns).toHaveLength(1);
    await expect(page.getByRole('button', { name: /管理待执行消息/ })).toHaveCount(0);
    await page.unroute('**/steer?botId=bot'); f.options.supported = false;
    await page.reload(); await expect(input).toHaveValue('连接恢复后核对');
    await expect(page.locator('.claude-send-choice')).toHaveCount(0); await send.click(); await expect(input).toHaveValue('');
    await expect(page.getByRole('button', { name: '管理待执行消息，共 1 条', exact: true })).toBeVisible(); expect(f.inputs).toEqual([]);
  } finally { await page.close(); await f.close(); }
});

test('Chinese and English choices fit narrow phone and expanded layouts without shrinking send', async ({ page }, info) => {
  const f = await codexSendChoiceFixture();
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const input = await open(page, f); await input.fill('Keep this draft while resizing');
    for (const locale of ['zh', 'en']) {
      if (locale === 'en') {
        await page.setViewportSize({ width: 1360, height: 900 });
        await openSettings(page); await page.getByLabel('语言', { exact: true }).selectOption('en'); await closeSettings(page, true);
      }
      for (const [platform, width] of [['ios', 320], ['ios', 390], ['android', 360], ['ios', 844]] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(platform => document.documentElement.setAttribute('data-platform', platform), platform);
        const choice = page.locator('.claude-send-choice'), next = choice.locator('[data-mode="next"]'), current = choice.locator('[data-mode="current"]');
        await next.check(); const send = page.locator('.send-button'); const before = (await send.boundingBox())!.width;
        await current.check(); await expect(current).toBeChecked(); expect((await send.boundingBox())!.width).toBe(before);
        const geometry = await choice.evaluate(node => ({ right: node.getBoundingClientRect().right, left: node.getBoundingClientRect().left, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, heights: [...node.querySelectorAll('[role=radio]')].map(n => n.getBoundingClientRect().height) }));
        expect(geometry.left).toBeGreaterThanOrEqual(0); expect(geometry.right).toBeLessThanOrEqual(width); expect(geometry.scroll).toBe(geometry.client);
        if (width < 760) expect(Math.min(...geometry.heights)).toBeGreaterThanOrEqual(44);
        await expect(page.locator('.composer textarea')).toHaveValue('Keep this draft while resizing');
        if (width === 390) await page.screenshot({ path: info.outputPath(`phone-${locale}.png`), animations: 'disabled' });
      }
    }
    expect(errors).toEqual([]); expect(f.inputs).toEqual([]);
  } finally { await page.close(); await f.close(); }
});

test('a temporary capability failure cannot silently change a default supplement into queue', async ({ page }) => {
  const f = await codexSendChoiceFixture();
  try {
    const input = await open(page, f), current = page.getByRole('radio', { name: /^(补充当前|补充)$/ });
    await expect(current).toBeChecked(); await input.fill('保留补充意图');
    await page.route('**/steer?botId=bot&review=1', route => route.fulfill({ json: { supported: false, reason: 'not_ready' } }));
    await page.waitForResponse(response => response.url().endsWith('/steer?botId=bot&review=1'));
    // Wait for the delivered poll to paint its capability update.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(current).toBeChecked();
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect.poll(() => f.inputs).toEqual(['保留补充意图']); await expect(input).toHaveValue('');
    expect(f.turns).toHaveLength(1); await expect(page.getByRole('button', { name: /管理待执行消息/ })).toHaveCount(0);
  } finally { await page.close(); await f.close(); }
});

test('lost before reaching the Hub recovers the original ID after idle and permits the requested queued send', async ({ page }) => {
  const f = await codexSendChoiceFixture();
  try {
    const input = await open(page, f), send = page.getByRole('button', { name: '发送消息', exact: true });
    await page.getByRole('radio', { name: /^(补充当前|补充)$/ }).check(); await input.fill('这条未到达主机');
    await page.route('**/steer', route => route.abort()); await send.click();
    await expect(page.locator('.error-banner')).toBeVisible(); await expect(send).toBeEnabled(); expect(f.inputs).toEqual([]);
    await page.unroute('**/steer'); f.finish(); await expect(page.getByText('本轮已完成。', { exact: true })).toBeVisible();
    await expect(page.locator('.claude-send-choice')).toHaveCount(0, { timeout: 10_000 });
    await send.click(); await expect(input).toHaveValue(''); await expect.poll(() => f.turns.length).toBe(2);
    expect(f.inputs).toEqual([]); expect(f.turns[1]).toContain('这条未到达主机');
  } finally { await page.close(); await f.close(); }
});

test('an accepted old receipt never silently clears a supplement intended for the new task', async ({ page }) => {
  const f = await codexSendChoiceFixture();
  try {
    const input = await open(page, f), send = page.getByRole('button', { name: '发送消息', exact: true });
    await page.locator('[data-mode=next]').check(); await input.fill('第二个任务'); await send.click(); await expect(input).toHaveValue('');
    await page.getByRole('radio', { name: /^(补充当前|补充)$/ }).check(); await input.fill('任务中的补充');
    await page.route('**/steer', async route => { await route.fetch(); await route.abort(); }); await send.click();
    await expect(page.locator('.error-banner')).toBeVisible(); await expect(send).toBeEnabled();
    await expect.poll(() => f.inputs).toEqual(['任务中的补充']); await page.unroute('**/steer');
    await page.locator('[data-mode=next]').check();
    f.finish(); await expect.poll(() => f.turns.length).toBe(2);
    await expect(page.getByRole('radio', { name: /^(补充当前|补充)$/ })).toBeChecked({ timeout: 10_000 });
    await send.click();
    await expect(page.locator('.error-banner')).toContainText('已补充到之前的任务');
    await expect(input).toHaveValue('任务中的补充'); expect(f.inputs).toHaveLength(1);
    await input.fill('当前任务的新补充'); await send.click(); await expect(input).toHaveValue('');
    expect(f.inputs).toEqual(['任务中的补充', '当前任务的新补充']);
  } finally { await page.close(); await f.close(); }
});

test('receipt recovery owns submission so repeated Enter cannot create duplicate queued messages', async ({ page }) => {
  const f = await codexSendChoiceFixture(); let release = () => {};
  try {
    const input = await open(page, f), send = page.getByRole('button', { name: '发送消息', exact: true });
    await page.getByRole('radio', { name: /^(补充当前|补充)$/ }).check(); await input.fill('恢复后只排队一次');
    await page.route('**/steer', route => route.abort()); await send.click();
    await expect(page.locator('.error-banner')).toBeVisible(); await expect(send).toBeEnabled();
    await page.unroute('**/steer'); f.finish(); await expect(page.locator('.claude-send-choice')).toHaveCount(0, { timeout: 10_000 });
    let preflights = 0; const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/steer?botId=bot', async route => { preflights++; await gate; await route.continue(); });
    await send.click(); await expect.poll(() => preflights).toBe(1); await expect(send).toBeDisabled();
    await input.press('Enter'); await input.press('Enter');
    release(); await expect(input).toHaveValue(''); await expect.poll(() => f.turns.length).toBe(2);
    expect(preflights).toBe(1); expect(f.inputs).toEqual([]);
    await expect(page.getByRole('button', { name: /管理待执行消息/ })).toHaveCount(0);
  } finally { release(); await page.close(); await f.close(); }
});

test('opening a Workbench whiteboard keeps Codex Add selectable, preserves board context, and still queues attachments', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const f = await codexSendChoiceFixture();
  try {
    const input = await open(page, f), send = page.getByRole('button', { name: '发送消息', exact: true });
    const current = page.getByRole('radio', { name: /^(补充当前|补充)$/ });
    const next = page.getByRole('radio', { name: /^(排到下一轮|排队)$/ });
    const draftText = '请直接更新当前打开的白板标题';

    // With Workbench closed, plain text leaves Add and Queue both selectable.
    await input.fill(draftText);
    await expect(current).toBeEnabled();
    await expect(next).toBeEnabled();
    await expect(current).toBeChecked();

    // Open Workbench and open a whiteboard tab without altering the turn or draft.
    await page.getByRole('button', { name: '侧边栏', exact: true }).click();
    const panel = page.getByRole('complementary', { name: '工作台', exact: true });
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: '白板', exact: true }).click();
    await expect(panel.locator('.workbench-canvas')).toBeVisible();
    await expect(input).toHaveValue(draftText);

    // The default Add delivers once into the current turn with board context.
    await expect(current).toBeEnabled();
    await expect(next).toBeEnabled();
    await expect(current).toBeChecked();
    await send.click();
    await expect(input).toHaveValue('');
    await expect.poll(() => f.inputs.length).toBe(1);
    expect(f.turns).toHaveLength(1);
    await expect(page.getByRole('button', { name: /管理待执行消息/ })).toHaveCount(0);
    expect(f.inputs[0]).toContain('"kind":"whiteboard"');
    expect(f.inputs[0]).toContain('"tabId":');
    expect(f.inputs[0]).toContain(draftText);

    // Verify the Hub froze the matching open whiteboard context on the steering record.
    const stored = await f.hub.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key LIKE 'workbench-context:%' ORDER BY rowid DESC LIMIT 1",
    );
    expect(stored).toBeTruthy();
    expect(JSON.parse(stored!.value)).toMatchObject({ kind: 'whiteboard', target: { tabId: expect.any(String), windowId: expect.any(String) } });

    // Queue still sends to the next turn when explicitly selected with the whiteboard open.
    await next.check();
    await input.fill('下一轮再整理白板摘要');
    await send.click();
    await expect(input).toHaveValue('');
    await expect(page.getByRole('button', { name: '管理待执行消息，共 1 条', exact: true })).toBeVisible();
    expect(f.inputs).toHaveLength(1);
    expect(f.turns).toHaveLength(1);

    // Inputs that genuinely require queuing (e.g., attachments) still disable Add and force Queue.
    await current.check();
    await expect(current).toBeChecked();
    await page.locator('input.attachment-picker-input').setInputFiles({ name: 'spec.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment requires next turn') });
    await expect(current).toBeDisabled();
    await expect(next).toBeChecked();
    await page.getByRole('button', { name: /移除.*spec\.txt/ }).click();
    await expect(current).toBeEnabled();

    // Closing Workbench keeps Add selectable and delivers plain text without board context metadata.
    await page.getByRole('button', { name: '侧边栏', exact: true }).click();
    await expect(panel).toBeHidden();
    await expect(current).toBeEnabled();
    await current.check();
    await input.fill('关闭白板后的普通补充');
    await send.click();
    await expect.poll(() => f.inputs.length).toBe(2);
    expect(f.inputs[1]).toBe('关闭白板后的普通补充');

    // Finishing turn 1 advances to the queued turn 2.
    f.finish();
    await expect.poll(() => f.turns.length).toBe(2);
    expect(f.turns[1]).toContain('下一轮再整理白板摘要');
  } finally { await page.close(); await f.close(); }
});
