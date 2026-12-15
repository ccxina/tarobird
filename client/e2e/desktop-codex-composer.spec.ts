import { test, expect, type Locator } from '@playwright/test';
import { codexSendChoiceFixture } from './fixtures/codex-send-choice.js';
import { preparePairing } from './fixtures/pairing-invite.js';
import { selectConversation } from './fixtures/mobile.js';
import { openSettings, closeSettings } from './fixtures/settings.js';

test.use({ serviceWorkers: 'block' });

test('desktop composer controls stay inside the input and receive separate clicks with a narrow workbench split', async ({ page }, info) => {
  const model = 'gpt-6.1-sol';
  const f = await codexSendChoiceFixture({ model, effort: 'high' });
  try {
    // Deterministic status readings keep the usage and speed controls populated.
    await page.route('**/context-usage?*', route => route.fulfill({
      json: { supported: true, usedTokens: 76_000, windowTokens: 200_000 },
    }));
    await page.route('**/api/engine-quotas/bot?*', route => {
      const observedAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 60_000).toISOString();
      return route.fulfill({
        json: {
          id: 'bot', label: 'Codex', botIds: ['bot'], sharing: 'unverified', engine: 'codex', revision: 'fixture', authMode: 'subscription',
          capability: { mode: 'active' }, state: 'ready', availability: 'unknown', observedAt, lastAttemptAt: observedAt,
          constraints: [], help: 'codex_usage',
          pools: [{
            id: 'codex', label: 'Codex', sharing: 'unspecified', availability: 'unknown', balances: [], constraints: [],
            windows: [{ id: 'primary', label: 'Primary', metric: 'percent', usedPercent: 20, periodSeconds: 18_000, availability: 'unknown', observedAt, expiresAt }],
          }],
        },
      });
    });
    await page.route('**/api/bots/bot/speed?*', route => route.fulfill({
      json: {
        supported: true, scope: 'bot', revision: 'a'.repeat(64), engine: 'codex', model,
        configured: 'ultrafast', effective: 'ultrafast', effectiveStatus: 'active', capabilitySource: 'cli_catalog',
        tiers: [
          { id: 'default', label: 'Standard', billingImpact: 'standard', eligible: true },
          { id: 'ultrafast', label: 'Ultrafast', billingImpact: 'higher', eligible: true },
        ],
        activeTurns: f.turns.length ? 1 : 0,
      },
    }));
    await page.goto(f.hub.url);
    await preparePairing(page, f.hub);
    await page.getByRole('button', { name: '配对此设备', exact: true }).click();
    await f.hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
    await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
    await selectConversation(page, f.chats[0]!.title);

    const composer = page.locator('.composer');
    const input = composer.locator('textarea');
    const send = composer.locator('.send-button');
    const queue = page.locator('.prompt-queue-trigger');
    const modelControls = ['.composer-model-trigger', '.composer-effort-trigger', '.composer-speed-trigger'].map(selector => composer.locator(selector));
    await expect(composer.locator('.usage-indicators')).toContainText('62%');
    await expect(composer.locator('.usage-indicators')).toContainText('80%');
    await expect(modelControls[2]!).toHaveClass(/is-active/);

    const clickAtCenter = async (control: Locator) => {
      await expect(control).toBeInViewport();
      const { x, y, width, height } = (await control.boundingBox())!;
      await page.mouse.click(x + width / 2, y + height / 2);
    };
    const checkToolbar = async (label: string, { width, live, oneRow = false }: { width: [number, number]; live: boolean; oneRow?: boolean }) => {
      if (live) await expect(composer).toHaveClass(/is-live/);
      else await expect(composer).not.toHaveClass(/is-live/);
      const geometry = await composer.evaluate(root => {
        const bounds = root.getBoundingClientRect();
        const toolbar = root.querySelector('.composer-toolbar')!;
        const buttons = Array.from(toolbar.querySelectorAll('button')).filter(button => button.getClientRects().length && getComputedStyle(button).visibility === 'visible');
        return {
          width: bounds.width,
          viewport: innerWidth,
          overflow: toolbar.scrollWidth - toolbar.clientWidth,
          controls: buttons.map(button => {
            const box = button.getBoundingClientRect();
            const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            return {
              label: button.getAttribute('aria-label'), centerHit: hit === button || button.contains(hit),
              left: box.left - bounds.left, right: box.right - bounds.left,
              top: box.top - bounds.top, bottom: box.bottom - bounds.top,
            };
          }),
        };
      });
      await info.attach(label, { body: JSON.stringify(geometry), contentType: 'application/json' });
      expect(geometry.width).toBeGreaterThanOrEqual(width[0]);
      expect(geometry.width).toBeLessThanOrEqual(width[1]);
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      for (const [index, control] of geometry.controls.entries()) {
        expect(control.left, control.label ?? undefined).toBeGreaterThanOrEqual(0);
        expect(control.right, control.label ?? undefined).toBeLessThanOrEqual(geometry.width);
        if (oneRow) expect(Math.abs(control.top - geometry.controls[0]!.top)).toBeLessThanOrEqual(3);
        for (const other of geometry.controls.slice(index + 1)) {
          const overlapX = Math.min(control.right, other.right) - Math.max(control.left, other.left);
          const overlapY = Math.min(control.bottom, other.bottom) - Math.max(control.top, other.top);
          expect(overlapX <= 0 || overlapY <= 0, `${control.label} and ${other.label}`).toBe(true);
        }
      }
      for (const [index, trigger] of modelControls.entries()) {
        const accessibleLabel = await trigger.getAttribute('aria-label');
        expect(geometry.controls.find(control => control.label === accessibleLabel)?.centerHit).toBe(true);
        await clickAtCenter(trigger);
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        const menuId = await trigger.getAttribute('aria-controls');
        await expect(page.locator(`[id="${menuId}"].composer-settings-menu`)).toBeVisible();
        for (const other of modelControls.filter((_, position) => position !== index)) {
          await expect(other).toHaveAttribute('aria-expanded', 'false');
        }
        await page.keyboard.press('Escape');
        await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      }
    };

    await checkToolbar('regular desktop idle', { width: [800, 1360], live: false, oneRow: true });
    await input.fill('Run the first check');
    await clickAtCenter(send);
    await expect.poll(() => f.turns.length).toBe(1);
    await page.locator('.claude-send-choice [data-mode=next]').check();
    for (const text of ['Queued check one', 'Queued check two', 'Queued check three']) {
      await input.fill(text);
      await clickAtCenter(send);
      await expect(input).toHaveValue('');
    }
    await expect(queue).toHaveAccessibleName('管理待执行消息，共 3 条');
    await checkToolbar('regular desktop running', { width: [800, 1360], live: true, oneRow: true });
    const sidebarSplitter = page.getByRole('separator', { name: '调整侧栏宽度', exact: true });
    await page.setViewportSize({ width: 881, height: 900 });
    await sidebarSplitter.press('End');
    await checkToolbar('345px composer without the right panel', { width: [340, 350], live: true });
    await page.setViewportSize({ width: 1360, height: 900 });
    await sidebarSplitter.dblclick();

    await page.getByRole('button', { name: '侧边栏', exact: true }).click();
    const workbench = page.getByRole('complementary', { name: '工作台', exact: true });
    await expect(workbench).toBeVisible();
    const splitter = workbench.getByRole('separator', { name: '调整工作台宽度', exact: true });
    await splitter.press('End');
    await checkToolbar('wide window with narrow conversation', { width: [405, 425], live: true });

    await page.setViewportSize({ width: 940, height: 900 });
    await splitter.press('End');
    await input.fill('Queued check four');
    await checkToolbar('345px composer running', { width: [340, 350], live: true });
    await clickAtCenter(send);
    await expect(input).toHaveValue('');
    await expect(queue).toHaveAccessibleName('管理待执行消息，共 4 条');
    for (const trigger of modelControls) await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await clickAtCenter(queue);
    const queuePanel = page.locator('.prompt-queue-panel');
    await expect(queuePanel).toContainText('Queued check four');
    for (const trigger of modelControls) await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await page.getByRole('button', { name: '关闭待执行消息', exact: true }).click();
    await expect(queuePanel).toHaveCount(0);
    expect(f.inputs).toEqual([]);

    for (let index = 0; index < 4; index++) {
      f.finish(index);
      await expect.poll(() => f.turns.length).toBe(index + 2);
    }
    f.finish(4);
    await expect(queue).toHaveCount(0);
    await checkToolbar('345px composer idle', { width: [340, 350], live: false });
    await page.setViewportSize({ width: 1360, height: 900 });
    await splitter.press('End');
    await checkToolbar('wide window with narrow idle conversation', { width: [405, 425], live: false });
  } finally {
    await page.close();
    await f.close();
  }
});

test('desktop Codex queue and mode stay readable and independently operable while resizing', async ({ page }, info) => {
  const f = await codexSendChoiceFixture();
  try {
    await f.hub.profile.update({ name: '演示主机', revision: (await f.hub.profile.read()).revision });
    await page.goto(f.hub.url); await preparePairing(page, f.hub);
    await page.getByRole('button', { name: '配对此设备', exact: true }).click();
    await f.hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
    await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
    await selectConversation(page, f.chats[0]!.title);
    const input = page.locator('.composer textarea'), send = page.locator('.send-button');
    const choice = page.locator('.claude-send-choice'), queue = page.locator('.prompt-queue-trigger');
    await input.fill('先检查当前版本'); await send.click(); await expect.poll(() => f.turns.length).toBe(1);
    await expect(choice.locator('[data-mode=current]')).toBeChecked();
    await choice.locator('[data-mode=next]').check();
    await input.fill('请检查不同桌面窗口宽度，以及一段很长的中英文队列预览 Windows macOS desktop layout');
    await send.click(); await expect(queue).toBeVisible();
    await input.fill('保留未发送的草稿');
    for (const english of [false, true]) {
      if (english) {
        await page.setViewportSize({ width: 1360, height: 900 });
        await openSettings(page); await page.getByLabel('语言', { exact: true }).selectOption('en'); await closeSettings(page, true);
        await expect(page.getByRole('button', { name: 'Close settings', exact: true })).toHaveCount(0);
      }
      for (const width of [1360, 1000, 820]) {
        await page.setViewportSize({ width, height: 900 });
        await input.click({ trial: true });
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        // Measure all controls in the same frame after the viewport settles.
        const geometry = await page.locator('.composer-wrap').evaluate(root => {
          const bounds = (selector: string) => { const r = root.querySelector(selector)!.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
          return { queue: bounds('.prompt-queue-trigger'), choice: bounds('.claude-send-choice'), send: bounds('.send-button'), composer: bounds('.composer'), overflow: root.scrollWidth > root.clientWidth + 1 };
        });
        expect(geometry.overflow).toBe(false);
        expect(Math.abs((geometry.queue.top + geometry.queue.bottom) / 2 - (geometry.choice.top + geometry.choice.bottom) / 2)).toBeLessThanOrEqual(2);
        expect(geometry.queue.right).toBeLessThanOrEqual(geometry.choice.left);
        expect(geometry.send.width).toBeGreaterThanOrEqual(32);
        expect(geometry.send.right).toBeLessThanOrEqual(geometry.composer.right);
        await expect(input).toHaveValue('保留未发送的草稿');
        await page.screenshot({ path: info.outputPath(`codex-desktop-${english ? 'en' : 'zh'}-${width}.png`), animations: 'disabled' });
      }
    }
    await page.setViewportSize({ width: 1360, height: 900 });
    // A workbench constrains the chat by its container, independently of window width.
    await page.getByRole('button', { name: 'Side panel', exact: true }).click();
    const workbench = page.getByRole('complementary', { name: 'Workbench', exact: true });
    await expect(workbench).toBeVisible();
    for (const width of [1360, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      await input.click({ trial: true });
      for (const control of [queue, choice, send]) {
        const bounds = (await control.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      }
      expect(await page.locator('.composer-wrap').evaluate(root => root.scrollWidth > root.clientWidth + 1)).toBe(false);
      await expect(input).toHaveValue('保留未发送的草稿');
      await page.screenshot({ path: info.outputPath(`codex-with-workbench-${width}.png`), animations: 'disabled' });
    }
    await workbench.getByRole('button', { name: 'Back to chat', exact: true }).click();
    await page.setViewportSize({ width: 1360, height: 900 });
    // Opening the queue and help must preserve both the unsent draft and its route.
    await queue.click(); await expect(page.locator('.prompt-queue-panel')).toBeVisible();
    await page.getByRole('button', { name: 'Close pending messages', exact: true }).click();
    await expect(page.locator('.prompt-queue-panel')).toHaveCount(0);
    await choice.locator('.send-choice-help').click(); await expect(page.locator('.send-choice-explanation')).toBeVisible();
    await page.getByRole('button', { name: 'Close send mode help', exact: true }).click();
    await expect(input).toHaveValue('保留未发送的草稿');
    await expect(choice.locator('[data-mode=next]')).toBeChecked();
    expect(f.inputs).toEqual([]); expect(f.turns).toHaveLength(1);
  } finally { await page.close(); await f.close(); }
});
