import { preparePairing } from './fixtures/pairing-invite.js';
import { test, expect, type Page, type CDPSession } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConversationFolders } from '../../src/hub/conversation-folders.js';
import { HubServer } from '../../src/hub/server.js';
import type { Block } from '../../src/client-protocol/index.js';
import { mobileHome, openMobileSearch, openWorkspacePage, setListOption, showDisconnectedBots, waitForClientOnline } from './fixtures/mobile.js';

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true });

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

async function setupPhoneInbox(page: Page, options: {
  seedUnread?: boolean;
  seedAttention?: boolean;
  seedGroup?: boolean;
  seedWorkingCases?: boolean;
  extraRows?: number;
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-filter-swipe-'));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve('dist') });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','研发助手','fixture')");
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('beta','设计助手','fixture')");

  const readChat = await hub.store.createConversation('owner', ['alpha'], '已读普通对话', 'read-direct');
  await hub.store.publishBotMessage('alpha', {
    conversationId: readChat.id,
    blocks: [{ type: 'text', text: '普通回复内容' }],
    status: 'complete',
  });
  // Mark readChat as read so it appears in All, not Unread.
  const readSeqRow = await hub.store.db.get<{ seq: number }>('SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?', [readChat.id]);
  if (readSeqRow?.seq) await hub.store.markRead('owner', readChat.id, readSeqRow.seq);

  let unreadChat: Awaited<ReturnType<typeof hub.store.createConversation>> | undefined;
  if (options.seedUnread !== false) {
    unreadChat = await hub.store.createConversation('owner', ['alpha'], '未读提醒对话', 'unread-direct');
    await hub.store.publishBotMessage('alpha', {
      conversationId: unreadChat.id,
      blocks: [{ type: 'text', text: '这是一条未读消息' }],
      status: 'complete',
    });
  }

  let attentionChat: Awaited<ReturnType<typeof hub.store.createConversation>> | undefined;
  if (options.seedAttention !== false) {
    attentionChat = await hub.store.createConversation('owner', ['beta'], '待审批工单', 'attention-direct');
    await hub.store.publishBotMessage('beta', {
      conversationId: attentionChat.id,
      blocks: approvalCard('部署确认'),
      status: 'complete',
    });
    const attSeqRow = await hub.store.db.get<{ seq: number }>('SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?', [attentionChat.id]);
    if (attSeqRow?.seq) await hub.store.markRead('owner', attentionChat.id, attSeqRow.seq);
  }

  let groupChat: Awaited<ReturnType<typeof hub.store.createConversation>> | undefined;
  if (options.seedGroup !== false) {
    groupChat = await hub.store.createConversation('owner', ['alpha', 'beta'], '核心研发群', 'team-group', { type: 'group' });
    await hub.store.publishBotMessage('alpha', {
      conversationId: groupChat.id,
      blocks: [{ type: 'text', text: '群组最新进展' }],
      status: 'complete',
    });
    const grpSeqRow = await hub.store.db.get<{ seq: number }>('SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?', [groupChat.id]);
    if (grpSeqRow?.seq) await hub.store.markRead('owner', groupChat.id, grpSeqRow.seq);
  }
  const workingCases = options.seedWorkingCases && groupChat ? {
    queued: await hub.store.createConversation('owner', ['alpha'], '仍在排队', 'queued-only'),
    topic: await hub.store.createConversation('owner', [], '群内确认话题', 'working-topic', { parentId: groupChat.id }),
  } : undefined;
  if (workingCases && groupChat) {
    await hub.profile.update({ name: '示例主机 A', revision: (await hub.profile.read()).revision });
    await new ConversationFolders(hub.store.db).change('owner', { type: 'create', id: 'working-folder', name: '示例项目', conversationId: groupChat.id, revision: 0 });
  }

  for (let i = 0; i < (options.extraRows ?? 0); i++) {
    const extra = await hub.store.createConversation('owner', ['alpha'], `长列表对话 ${i}`, `extra-${i}`);
    await hub.store.publishBotMessage('alpha', {
      conversationId: extra.id,
      blocks: [{ type: 'text', text: `用于竖向滚动验证的内容 ${i}` }],
      status: 'complete',
    });
    const extraSeq = await hub.store.db.get<{ seq: number }>('SELECT MAX(seq) AS seq FROM events WHERE conversation_id=?', [extra.id]);
    if (extraSeq?.seq) await hub.store.markRead('owner', extra.id, extraSeq.seq);
  }

  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole('button', { name: '配对此设备', exact: true }).click();
  await hub.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
  await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
  await waitForClientOnline(page);
  await showDisconnectedBots(page);

  return {
    hub,
    readChat,
    unreadChat,
    attentionChat,
    groupChat,
    workingCases,
    close: async () => {
      await page.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function activeFilterChip(page: Page) {
  return mobileHome(page).locator('.mh-filters .mh-chip[aria-pressed="true"]');
}

function pager(page: Page) {
  return mobileHome(page).locator('.mh-filter-pager');
}

function track(page: Page) {
  return mobileHome(page).locator('.mh-filter-track');
}

async function readTrackTranslateX(page: Page): Promise<number> {
  return await track(page).evaluate((el) => {
    const tf = getComputedStyle(el).transform;
    if (!tf || tf === 'none') return 0;
    return new DOMMatrixReadOnly(tf).m41;
  });
}

async function cdpSwipe(
  cdp: CDPSession,
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
  options: {
    steps?: number;
    stepDelayMs?: number;
    cancel?: boolean;
    onMidDrag?: () => Promise<void>;
  } = {},
) {
  const steps = options.steps ?? 8;
  const stepDelayMs = options.stepDelayMs ?? 16;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: start.x, y: start.y, id: 1 }],
  });
  for (let step = 1; step <= steps; step++) {
    const progress = step / steps;
    const x = Math.round(start.x + (end.x - start.x) * progress);
    const y = Math.round(start.y + (end.y - start.y) * progress);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y, id: 1 }],
    });
    if (stepDelayMs > 0) await page.waitForTimeout(stepDelayMs);
    if (options.onMidDrag && step === Math.ceil(steps / 2)) {
      await options.onMidDrag();
    }
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: options.cancel ? 'touchCancel' : 'touchEnd',
    touchPoints: [],
  });
}

test('swiping through All, Unread, Pending, Working and Groups keeps chip and list synced', async ({ page }) => {
  const h = await setupPhoneInbox(page);
  const cdp = await page.context().newCDPSession(page);
  try {
    await expect(activeFilterChip(page)).toContainText('全部');
    await expect(pager(page)).toHaveAttribute('data-filter', 'all');
    await expect(mobileHome(page).locator('.mh-row')).toHaveCount(4);

    // 1. From All, outward right swipe stays on All (never wraps around).
    await cdpSwipe(cdp, page, { x: 110, y: 320 }, { x: 260, y: 322 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('全部');
    await expect(pager(page)).toHaveAttribute('data-filter', 'all');

    // 2. From All, swipe left starting directly on a conversation row -> Unread enters from right without opening the row.
    const firstRowBox = (await mobileHome(page).locator('.mh-row').first().boundingBox())!;
    const rowY = Math.round(firstRowBox.y + firstRowBox.height / 2);
    let midDragAllToUnread: {
      tx: number;
      currentX: number;
      adjacentX: number;
      adjacentFilter: string | null;
      activeRows: number;
      adjacentRows: number;
      adjacentPreviewRows: number;
    } | undefined;
    await cdpSwipe(cdp, page, { x: 290, y: rowY }, { x: 110, y: rowY + 3 }, {
      onMidDrag: async () => {
        midDragAllToUnread = await pager(page).evaluate((root) => {
          const trackEl = root.querySelector<HTMLElement>('.mh-filter-track')!;
          const cur = root.querySelector<HTMLElement>('.mh-filter-pane[data-role="current"]')!;
          const adj = root.querySelector<HTMLElement>('.mh-filter-pane[data-role="adjacent"]');
          const tf = getComputedStyle(trackEl).transform;
          const tx = tf && tf !== 'none' ? new DOMMatrixReadOnly(tf).m41 : 0;
          return {
            tx,
            currentX: cur.getBoundingClientRect().x,
            adjacentX: adj ? adj.getBoundingClientRect().x : Number.NaN,
            adjacentFilter: adj?.dataset.filter ?? null,
            activeRows: root.querySelectorAll('.mh-row[data-conversation-id]').length,
            adjacentRows: adj ? adj.querySelectorAll('.mh-row').length : -1,
            adjacentPreviewRows: adj ? adj.querySelectorAll('.mh-preview-row').length : 0,
          };
        });
      },
    });
    expect(midDragAllToUnread).toBeDefined();
    expect(midDragAllToUnread!.tx).toBeLessThan(-20);
    expect(midDragAllToUnread!.adjacentFilter).toBe('unread');
    expect(midDragAllToUnread!.adjacentX).toBeGreaterThan(midDragAllToUnread!.currentX + 100);
    expect(midDragAllToUnread!.activeRows).toBe(4);
    expect(midDragAllToUnread!.adjacentRows).toBe(0);
    expect(midDragAllToUnread!.adjacentPreviewRows).toBe(1);
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');
    await expect(pager(page)).toHaveAttribute('data-filter', 'unread');
    // Swiping across the row must NEVER open the conversation!
    await expect(mobileHome(page)).toBeVisible();
    await expect(mobileHome(page).locator('.mh-row')).toHaveCount(1);
    await expect(mobileHome(page).locator('.mh-row')).toContainText('未读提醒对话');

    // 3. From Unread, swipe left -> Pending (attention) slides in from right.
    let midDragUnreadToPending: { tx: number; currentX: number; adjacentX: number; adjacentFilter: string | null } | undefined;
    await cdpSwipe(cdp, page, { x: 290, y: 360 }, { x: 110, y: 362 }, {
      onMidDrag: async () => {
        midDragUnreadToPending = await pager(page).evaluate((root) => {
          const trackEl = root.querySelector<HTMLElement>('.mh-filter-track')!;
          const cur = root.querySelector<HTMLElement>('.mh-filter-pane[data-role="current"]')!;
          const adj = root.querySelector<HTMLElement>('.mh-filter-pane[data-role="adjacent"]');
          const tf = getComputedStyle(trackEl).transform;
          const tx = tf && tf !== 'none' ? new DOMMatrixReadOnly(tf).m41 : 0;
          return {
            tx,
            currentX: cur.getBoundingClientRect().x,
            adjacentX: adj ? adj.getBoundingClientRect().x : Number.NaN,
            adjacentFilter: adj?.dataset.filter ?? null,
          };
        });
      },
    });
    expect(midDragUnreadToPending!.tx).toBeLessThan(-20);
    expect(midDragUnreadToPending!.adjacentFilter).toBe('attention');
    expect(midDragUnreadToPending!.adjacentX).toBeGreaterThan(midDragUnreadToPending!.currentX + 100);
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
    await expect(mobileHome(page).locator('.mh-row')).toContainText('待审批工单');

    // 4. From Pending, swipe left twice to visit Working and Groups.
    await cdpSwipe(cdp, page, { x: 290, y: 360 }, { x: 110, y: 360 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toHaveText('工作中1');
    await expect(mobileHome(page).locator('.mh-row')).toContainText('待审批工单');

    await cdpSwipe(cdp, page, { x: 290, y: 360 }, { x: 110, y: 360 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('群组');
    await expect(mobileHome(page).locator('.mh-row')).toContainText('核心研发群');

    // 5. At Groups (right boundary), outward left swipe stays on Groups.
    await cdpSwipe(cdp, page, { x: 290, y: 360 }, { x: 100, y: 360 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('群组');
    await expect(pager(page)).toHaveAttribute('data-filter', 'groups');

    // 6. Swipe right: Groups -> Working -> Pending -> Unread -> All.
    await cdpSwipe(cdp, page, { x: 100, y: 360 }, { x: 290, y: 360 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(pager(page)).toHaveAttribute('data-filter', 'working');

    await cdpSwipe(cdp, page, { x: 100, y: 360 }, { x: 290, y: 360 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');

    await cdpSwipe(cdp, page, { x: 100, y: 360 }, { x: 290, y: 360 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');

    let midDragUnreadToAll: { tx: number; currentX: number; adjacentX: number; adjacentFilter: string | null } | undefined;
    await cdpSwipe(cdp, page, { x: 100, y: 360 }, { x: 290, y: 360 }, {
      onMidDrag: async () => {
        midDragUnreadToAll = await pager(page).evaluate((root) => {
          const trackEl = root.querySelector<HTMLElement>('.mh-filter-track')!;
          const cur = root.querySelector<HTMLElement>('.mh-filter-pane[data-role="current"]')!;
          const adj = root.querySelector<HTMLElement>('.mh-filter-pane[data-role="adjacent"]');
          const tf = getComputedStyle(trackEl).transform;
          const tx = tf && tf !== 'none' ? new DOMMatrixReadOnly(tf).m41 : 0;
          return {
            tx,
            currentX: cur.getBoundingClientRect().x,
            adjacentX: adj ? adj.getBoundingClientRect().x : Number.NaN,
            adjacentFilter: adj?.dataset.filter ?? null,
          };
        });
      },
    });
    expect(midDragUnreadToAll!.tx).toBeGreaterThan(20);
    expect(midDragUnreadToAll!.adjacentFilter).toBe('all');
    expect(midDragUnreadToAll!.adjacentX).toBeLessThan(midDragUnreadToAll!.currentX - 100);
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('全部');
    await expect(mobileHome(page).locator('.mh-row')).toHaveCount(4);

    // 7. Tapping a filter chip still works and updates both chip and list; tapping a row immediately after (without waiting for settle) opens cleanly with zero duplicate rows.
    await mobileHome(page).getByRole('button', { name: '群组', exact: true }).tap();
    await expect(activeFilterChip(page)).toContainText('群组');
    await expect(mobileHome(page).locator('.mh-row')).toHaveCount(1);
    await expect(mobileHome(page).locator('.mh-row')).toContainText('核心研发群');
    await mobileHome(page).locator('.mh-row').filter({ has: page.getByText('核心研发群', { exact: true }) }).tap();
    await expect(page.getByRole('heading', { name: '核心研发群', exact: true, level: 1 })).toBeVisible();
  } finally {
    await cdp.detach();
    await h.close();
  }
});

test('empty filters remain swipeable across full list area; short, cancelled, reversed, and reduced-motion swipes behave accurately', async ({ page }) => {
  const h = await setupPhoneInbox(page, { seedUnread: false, seedAttention: false, seedGroup: false });
  const cdp = await page.context().newCDPSession(page);
  try {
    // Move to Unread (empty!) by swiping left from All.
    await cdpSwipe(cdp, page, { x: 290, y: 500 }, { x: 100, y: 500 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');
    await expect(mobileHome(page).getByText('没有未读会话', { exact: true })).toBeVisible();

    // Swipe left from the LOWER empty whitespace area (y = 620) -> moves to Pending (also empty!).
    await cdpSwipe(cdp, page, { x: 290, y: 620 }, { x: 100, y: 620 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
    await expect(mobileHome(page).getByText('暂无待处理请求', { exact: true })).toBeVisible();

    // Short drag (30px) -> snaps back, stays on Pending.
    await cdpSwipe(cdp, page, { x: 240, y: 520 }, { x: 210, y: 520 }, { steps: 6, stepDelayMs: 25 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
    expect(await readTrackTranslateX(page)).toBeCloseTo(0, 1);

    // Cancelled drag (`touchCancel`) after moving 150px -> snaps back, stays on Pending.
    await cdpSwipe(cdp, page, { x: 290, y: 520 }, { x: 120, y: 520 }, { cancel: true });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
    expect(await readTrackTranslateX(page)).toBeCloseTo(0, 1);

    // Rapid reversal: drag left 120px then reverse back right 100px before lifting -> stays on Pending.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 290, y: 500, id: 1 }] });
    for (const x of [260, 220, 170, 210, 250, 270]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 500, id: 1 }] });
      await page.waitForTimeout(18);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');

    // Reduced-motion mode: swipe still switches filters with ZERO horizontal track translation and ZERO adjacent sliding pane.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    let reducedMidDrag: { tx: number; adjacentCount: number } | undefined;
    await cdpSwipe(cdp, page, { x: 290, y: 500 }, { x: 100, y: 500 }, {
      onMidDrag: async () => {
        reducedMidDrag = await pager(page).evaluate((root) => {
          const trackEl = root.querySelector<HTMLElement>('.mh-filter-track')!;
          const tf = getComputedStyle(trackEl).transform;
          return {
            tx: tf && tf !== 'none' ? new DOMMatrixReadOnly(tf).m41 : 0,
            adjacentCount: root.querySelectorAll('.mh-filter-pane[data-role="adjacent"]').length,
          };
        });
      },
    });
    expect(reducedMidDrag).toEqual({ tx: 0, adjacentCount: 0 });
    await expect(activeFilterChip(page)).toHaveText('工作中');
    await expect(mobileHome(page).getByText('没有工作中的对话', { exact: true })).toBeVisible();
    expect(await pager(page).locator('.mh-filter-pane[data-role="adjacent"]').count()).toBe(0);
    expect(await readTrackTranslateX(page)).toBe(0);
  } finally {
    await cdp.detach();
    await h.close();
  }
});

test('preserves vertical scrolling, system edge-back zones, long-press actions, search/scope, and bulk selection across filter swipes', async ({ page }) => {
  const h = await setupPhoneInbox(page, { extraRows: 18 });
  const cdp = await page.context().newCDPSession(page);
  try {
    // 1. Vertical touch scroll on tall All list scrolls .mh-body without switching filters.
    const scrollBefore = await mobileHome(page).locator('.mh-body').evaluate(el => el.scrollTop);
    await cdpSwipe(cdp, page, { x: 195, y: 600 }, { x: 204, y: 260 }, { steps: 10, stepDelayMs: 12 });
    const scrollAfter = await mobileHome(page).locator('.mh-body').evaluate(el => el.scrollTop);
    expect(scrollAfter).toBeGreaterThan(scrollBefore + 50);
    await expect(activeFilterChip(page)).toContainText('全部');
    await expect(mobileHome(page)).toBeVisible();

    // 2. Left edge-back zone (x = 12) and right edge-back zone (x = 378 on 390px) NEVER trigger filter swipe.
    await mobileHome(page).getByRole('button', { name: '未读', exact: true }).tap();
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');

    await cdpSwipe(cdp, page, { x: 12, y: 360 }, { x: 240, y: 360 });
    await expect(activeFilterChip(page)).toContainText('未读');
    await cdpSwipe(cdp, page, { x: 378, y: 360 }, { x: 150, y: 360 });
    await expect(activeFilterChip(page)).toContainText('未读');

    // 3. Long-press on a conversation row still opens the action sheet (without swiping or opening chat).
    await mobileHome(page).getByRole('button', { name: '全部', exact: true }).tap();
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    const row = mobileHome(page).locator('.mh-row').filter({ has: page.getByText('未读提醒对话', { exact: true }) });
    await row.scrollIntoViewIfNeeded();
    const box = (await row.boundingBox())!;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(box.x + 120), y: Math.round(box.y + box.height / 2), id: 1 }],
    });
    const sheet = page.getByRole('dialog', { name: '对话操作', exact: true });
    await expect(sheet).toBeVisible();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(mobileHome(page)).toBeVisible();

    // 4. Enter bulk selection mode from action sheet -> swiping directly across the visible checked row preserves bulk selection without unchecking it!
    await sheet.getByRole('button', { name: '多选', exact: true }).tap();
    await expect(mobileHome(page)).toHaveAttribute('data-bulk', 'true');
    const bulkToolbar = mobileHome(page).getByText('已选 1 项', { exact: true });
    await expect(bulkToolbar).toBeVisible();
    await row.scrollIntoViewIfNeeded();
    const bulkRowBox = (await row.boundingBox())!;
    await cdpSwipe(cdp, page, { x: 290, y: Math.round(bulkRowBox.y + bulkRowBox.height / 2) }, { x: 100, y: Math.round(bulkRowBox.y + bulkRowBox.height / 2) });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');
    await expect(bulkToolbar).toBeVisible();
    // Native Back exits bulk mode without switching filter.
    await page.evaluate(() => window.dispatchEvent(new Event('tarocub-native-back', { cancelable: true })));
    await expect(mobileHome(page)).not.toHaveAttribute('data-bulk', 'true');
    await expect(activeFilterChip(page)).toContainText('未读');

    // 5. Search query stays intact across filter swipes, and native Back closes search without changing filter.
    await openMobileSearch(page);
    await mobileHome(page).getByLabel('查找会话或 Bot', { exact: true }).fill('审批');
    await cdpSwipe(cdp, page, { x: 290, y: 420 }, { x: 100, y: 420 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
    await expect(mobileHome(page).locator('.mh-row')).toContainText('待审批工单');
    await expect(mobileHome(page).getByLabel('查找会话或 Bot', { exact: true })).toHaveValue('审批');
    await page.evaluate(() => window.dispatchEvent(new Event('tarocub-native-back', { cancelable: true })));
    await expect(activeFilterChip(page)).toContainText('待处理');
  } finally {
    await cdp.detach();
    await h.close();
  }
});

test('handles scrolled-down commits, rapid consecutive/reverse swipes, multi-touch cancel, and Bot-scoped filtering cleanly', async ({ page }) => {
  const h = await setupPhoneInbox(page, { extraRows: 16 });
  const cdp = await page.context().newCDPSession(page);
  try {
    // 1. Scroll down in All, then swipe left -> Unread settles at scrollTop = 0 with chip synced.
    await mobileHome(page).locator('.mh-body').evaluate(el => { el.scrollTop = 320; el.dispatchEvent(new Event('scroll')); });
    await cdpSwipe(cdp, page, { x: 290, y: 400 }, { x: 100, y: 400 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');
    expect(await mobileHome(page).locator('.mh-body').evaluate(el => el.scrollTop)).toBe(0);

    // 2. Multi-touch mid-swipe cancels cleanly without changing filter.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 280, y: 400, id: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 200, y: 400, id: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: 400, id: 1 }, { x: 120, y: 440, id: 2 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');

    // 3. Rapid consecutive & reverse swipes interrupting mid-transition: Unread -> Pending -> Working -> Pending.
    await cdpSwipe(cdp, page, { x: 290, y: 400 }, { x: 100, y: 400 }, { steps: 4, stepDelayMs: 6 });
    await cdpSwipe(cdp, page, { x: 290, y: 400 }, { x: 100, y: 400 }, { steps: 4, stepDelayMs: 6 });
    await cdpSwipe(cdp, page, { x: 100, y: 400 }, { x: 290, y: 400 }, { steps: 4, stepDelayMs: 6 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
    await expect(pager(page).locator('.mh-filter-pane')).toHaveCount(1);
    await expect(mobileHome(page).locator('.mh-row')).toContainText('待审批工单');

    // 4. Bot scope survives filter swipes (alpha has unread + group, NO pending attention!).
    await mobileHome(page).getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Bot', exact: true }).tap();
    await mobileHome(page).getByRole('button', { name: '查看 研发助手 的全部对话', exact: true }).tap();
    await expect(mobileHome(page).getByRole('heading', { name: '研发助手 的对话', exact: true })).toBeVisible();
    await expect(activeFilterChip(page)).toContainText('全部');

    await cdpSwipe(cdp, page, { x: 290, y: 400 }, { x: 100, y: 400 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');
    await expect(mobileHome(page).getByRole('heading', { name: '研发助手 的对话', exact: true })).toBeVisible();
    await expect(mobileHome(page).locator('.mh-row')).toContainText('未读提醒对话');

    await cdpSwipe(cdp, page, { x: 290, y: 400 }, { x: 100, y: 400 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
    await expect(mobileHome(page).getByText('暂无待处理请求', { exact: true })).toBeVisible();

    await cdpSwipe(cdp, page, { x: 290, y: 400 }, { x: 100, y: 400 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toHaveText('工作中');
    await expect(mobileHome(page).getByText('没有工作中的对话', { exact: true })).toBeVisible();

    await cdpSwipe(cdp, page, { x: 290, y: 400 }, { x: 100, y: 400 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('群组');
    await expect(mobileHome(page).locator('.mh-row')).toContainText('核心研发群');
  } finally {
    await cdp.detach();
    await h.close();
  }
});

test.describe('phone Working filter', () => {
  test.use({ isMobile: true });

  test('updates individual conversations across hosts and keeps all filters tappable at 320px', async ({ page }, info) => {
    const h = await setupPhoneInbox(page, { seedAttention: false, seedWorkingCases: true });
    const remoteRoot = await mkdtemp(path.join(os.tmpdir(), 'mobile-working-remote-'));
    const remote = await HubServer.start({ stateDir: remoteRoot, origins: [h.hub.url] });
    const { hub, readChat, groupChat } = h;
    const { queued, topic } = h.workingCases!;
    const home = mobileHome(page);
    const chip = (name: string) => home.getByRole('group', { name: '筛选会话', exact: true }).getByRole('button', { name, exact: true });
    const rows = home.locator('.mh-filter-pane[data-role="current"] .mh-row');
    const row = (title: string) => rows.filter({ has: page.getByText(title, { exact: true }) });
    const folder = home.locator('.mh-filter-pane[data-role="current"] [data-folder-id="working-folder"]');
    const filedTopic = folder.locator(`[data-conversation-id="${topic.id}"]`);
    const working = chip('工作中');
    const empty = home.getByText('没有工作中的对话', { exact: true });
    const approval = home.getByText('远端审批对话', { exact: true });

    try {
      await expect(home.locator('.mh-chip')).toHaveText(['全部', /未读/, '待处理', '工作中', '群组']);
      await working.tap();
      await expect(working).toHaveAttribute('aria-pressed', 'true');
      await expect(empty).toBeVisible();

      await hub.store.publishBotMessage('alpha', { conversationId: queued.id, blocks: [], status: 'pending' });
      const run = await hub.store.publishBotMessage('alpha', {
        conversationId: readChat.id, status: 'streaming', blocks: [{ type: 'text', text: '正在整理示例报告…' }],
      });
      const question = await hub.store.publishBotMessage('alpha', {
        conversationId: topic.id, blocks: [{ type: 'card', title: '确认报告范围', elements: [
          { type: 'button', text: '提交', actionId: 'askq_submit', value: { cctb_lark: 'ask_user_question', action: 'form_submit', requestId: 'working_question' } },
        ] }],
      });
      await expect(row(readChat.title)).toBeVisible();
      await expect(row(topic.title)).toBeVisible();
      await expect(filedTopic).toBeVisible();
      await expect(folder.locator('.folder-count')).toHaveText('1');
      // The parent group, same-Bot siblings and the queued-only conversation are absent.
      await expect(rows).toHaveCount(2);

      await remote.profile.update({ name: '示例主机 B', revision: (await remote.profile.read()).revision });
      await remote.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','审核助手','fixture')");
      const remoteChat = await remote.store.createConversation('owner', ['alpha'], '远端审批对话', 'remote-approval');
      const remoteApproval = await remote.store.publishBotMessage('alpha', { conversationId: remoteChat.id, blocks: approvalCard('确认导出') });
      await openWorkspacePage(page, '设备与网络');
      await page.getByRole('dialog', { name: '设备与网络', exact: true }).getByRole('button', { name: /^此设备连接另一台主机/ }).click();
      await page.getByLabel('主机名称', { exact: true }).fill('示例主机 B');
      await page.getByLabel('Hub 地址', { exact: true }).fill(remote.url);
      await preparePairing(page, remote);
      await page.getByRole('button', { name: '配对此设备', exact: true }).click();
      await remote.auth.approve(await page.getByLabel('配对码', { exact: true }).innerText(), 'local-owner');
      await page.getByLabel('配对码', { exact: true }).waitFor({ state: 'hidden' });
      await showDisconnectedBots(page);
      await working.tap();
      await expect(approval).toBeVisible();
      await expect(rows).toHaveCount(3);
      await expect(filedTopic).toBeVisible();
      await expect(folder.locator('.host-source-badge')).toHaveText('示例主机 A');
      await expect(working).toHaveAccessibleDescription('3 个对话工作中');
      await setListOption(page, '按主机分组', true);
      await expect(home.getByRole('heading', { name: '示例主机 B', exact: true })).toBeVisible();
      await expect(rows).toHaveCount(3);
      await expect(filedTopic).toBeVisible();
      await setListOption(page, '按主机分组', false);

      const actions = page.getByRole('dialog', { name: /^(对话|群组)操作$/ });
      await filedTopic.press('Shift+F10');
      await actions.getByRole('button', { name: '全局置顶', exact: true }).tap();
      const pinnedTopic = home.locator(`.global-pin-section [data-conversation-id="${topic.id}"]`);
      await expect(pinnedTopic).toBeVisible();
      await expect(folder).toHaveCount(0);
      await expect(working).toHaveAccessibleDescription('3 个对话工作中');
      await pinnedTopic.press('Shift+F10');
      await actions.getByRole('button', { name: '取消全局置顶', exact: true }).tap();
      await expect(filedTopic).toBeVisible();
      await expect(pinnedTopic).toHaveCount(0);

      await openMobileSearch(page);
      const search = home.getByRole('searchbox');
      await search.fill('群内确认');
      await expect(filedTopic).toBeVisible();
      await expect(rows).toHaveCount(1);
      await expect(home.locator('.mh-filter-pane[data-role="current"] [data-folder-id=""]')).toHaveCount(0);
      await search.fill(queued.title);
      await expect(home.getByText('没有匹配的会话', { exact: true })).toBeVisible();
      await home.getByRole('button', { name: '关闭搜索', exact: true }).tap();
      await expect(rows).toHaveCount(3);
      const folders = home.locator('.mh-filter-pane[data-role="current"] .conversation-folder');
      await expect(folders.filter({ has: page.getByText(readChat.title, { exact: true }) }).locator('.folder-heading .host-source-badge')).toHaveText('示例主机 A');
      await expect(folders.filter({ has: page.getByText(remoteChat.title, { exact: true }) }).locator('.folder-heading .host-source-badge')).toHaveText('示例主机 B');
      await page.screenshot({ path: info.outputPath('phone-working-zh.png'), animations: 'disabled' });

      await page.setViewportSize({ width: 320, height: 740 });
      const controls = home.locator('.mh-filter-toolbar button');
      await expect(controls).toHaveCount(6);
      expect(await controls.evaluateAll(buttons => buttons.every(button => {
        const { x, y, width, height, right } = button.getBoundingClientRect();
        const target = document.elementFromPoint(x + width / 2, y + height / 2);
        return width >= 44 && height >= 44 && x >= 0 && right <= innerWidth && button.contains(target);
      }))).toBe(true);
      for (const [name, title] of [
        ['全部', queued.title], ['未读', h.unreadChat!.title], ['待处理', groupChat!.title],
        ['群组', groupChat!.title], ['工作中', topic.title],
      ]) {
        await chip(name).tap();
        await expect(chip(name)).toHaveAttribute('aria-pressed', 'true');
        await expect(row(title)).toBeVisible();
      }
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdpSwipe(cdp, page, { x: 240, y: 390 }, { x: 80, y: 390 });
        await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
        await expect(chip('群组')).toHaveAttribute('aria-pressed', 'true');
        await cdpSwipe(cdp, page, { x: 80, y: 390 }, { x: 240, y: 390 });
        await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
        await expect(working).toHaveAttribute('aria-pressed', 'true');
      } finally {
        await cdp.detach();
      }

      await hub.store.publishBotMessage('alpha', { id: run.id, conversationId: readChat.id, blocks: [{ type: 'text', text: '示例报告完成' }] });
      await expect(row(readChat.title)).toHaveCount(0);
      await hub.store.publishBotMessage('alpha', { id: question.id, conversationId: topic.id, blocks: [{ type: 'text', text: '已回答' }] });
      await remote.store.publishBotMessage('alpha', { id: remoteApproval.id, conversationId: remoteChat.id, blocks: [{ type: 'text', text: '已批准' }] });
      await expect(rows).toHaveCount(0);
      await expect(empty).toBeVisible();
      await expect(working).toHaveText('工作中');
      await expect(working).toHaveAttribute('aria-pressed', 'true');
    } finally {
      await h.close();
      await remote.close();
      await rm(remoteRoot, { recursive: true, force: true });
    }
  });
});

test('remains compatible when :modal is unsupported, blocks swipes under open overlays, abandons stale drags on search close, and preserves empty-list pinch-zoom', async ({ page }) => {
  const h = await setupPhoneInbox(page, { seedAttention: false });
  const cdp = await page.context().newCDPSession(page);
  try {
    // 1. Simulate iOS 15.0–15.5 WebKit where `:modal` throws SyntaxError in querySelectorAll.
    await page.evaluate(() => {
      const origQsa = Document.prototype.querySelectorAll;
      (window as unknown as { __origQsa?: typeof origQsa }).__origQsa = origQsa;
      Document.prototype.querySelectorAll = function patchedQsa(selector: string) {
        if (selector.includes(':modal')) {
          throw new DOMException(`'${selector}' is not a valid selector.`, 'SyntaxError');
        }
        return origQsa.call(this, selector);
      };
    });
    await cdpSwipe(cdp, page, { x: 290, y: 360 }, { x: 100, y: 360 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');

    // Open CreateMenu ([role="menu"]) -> swipe MUST be blocked while overlay is open.
    await mobileHome(page).getByRole('button', { name: '新建', exact: true }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await cdpSwipe(cdp, page, { x: 290, y: 420 }, { x: 100, y: 420 });
    await expect(activeFilterChip(page)).toContainText('未读');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();

    // Open List Options (<dialog open>) -> swipe MUST be blocked while dialog is open.
    await mobileHome(page).getByRole('button', { name: '列表选项', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '列表选项', exact: true })).toBeVisible();
    await cdpSwipe(cdp, page, { x: 290, y: 420 }, { x: 100, y: 420 });
    await expect(activeFilterChip(page)).toContainText('未读');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: '列表选项', exact: true })).toBeHidden();

    // Restore original querySelectorAll.
    await page.evaluate(() => {
      const origQsa = (window as unknown as { __origQsa?: typeof Document.prototype.querySelectorAll }).__origQsa;
      if (origQsa) Document.prototype.querySelectorAll = origQsa;
    });

    // Return to All for mid-drag overlay and stale-drag-on-search-close checks.
    await mobileHome(page).getByRole('button', { name: '全部', exact: true }).click();
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('全部');

    // 1b. Opening an overlay (CreateMenu via Enter) while a horizontal drag is held past commit
    // threshold cancels the drag so releasing the touch NEVER switches filters behind the menu.
    await mobileHome(page).getByRole('button', { name: '新建', exact: true }).focus();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y: 420, id: 1 }] });
    for (const x of [270, 220, 160, 110]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 420, id: 1 }] });
      await page.waitForTimeout(16);
    }
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'dragging');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(activeFilterChip(page)).toContainText('全部');
    // Lift touch without any further movement -> MUST stay on All with menu still open.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('全部');
    expect(await readTrackTranslateX(page)).toBeCloseTo(0, 1);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();

    // 1c. Even if an overlay opens without moving focus (e.g. non-focused open dialog inserted mid-drag),
    // releasing the touch still cancels at pointerup and keeps the current filter.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y: 420, id: 1 }] });
    for (const x of [270, 220, 160, 110]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 420, id: 1 }] });
      await page.waitForTimeout(16);
    }
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'dragging');
    await page.evaluate(() => {
      const el = document.createElement('dialog');
      el.id = 'e2e-mid-drag-overlay';
      el.setAttribute('open', '');
      el.textContent = 'overlay';
      document.body.appendChild(el);
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('全部');
    expect(await readTrackTranslateX(page)).toBeCloseTo(0, 1);
    await page.evaluate(() => { document.getElementById('e2e-mid-drag-overlay')?.remove(); });

    // 2. Search close mid-drag (Esc): stale touch pointer MUST NOT resume dragging or commit filter switch.
    await openMobileSearch(page);
    const searchInput = mobileHome(page).getByLabel('查找会话或 Bot', { exact: true });
    await searchInput.fill('普通');
    await expect(mobileHome(page).locator('.mh-row')).toHaveCount(1);

    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y: 420, id: 1 }] });
    for (const x of [280, 250, 210]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 420, id: 1 }] });
      await page.waitForTimeout(16);
    }
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'dragging');

    // Close search via Escape while touch pointer 1 is still held down.
    await page.keyboard.press('Escape');
    await expect(searchInput).toBeHidden();
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');

    // Continue dragging and release the stale touch pointer -> MUST remain idle on All!
    for (const x of [170, 120, 80]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 420, id: 1 }] });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('全部');
    expect(await readTrackTranslateX(page)).toBeCloseTo(0, 1);

    // Next fresh swipe works immediately after abandoning the stale touch.
    await cdpSwipe(cdp, page, { x: 290, y: 420 }, { x: 100, y: 420 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('未读');

    // 3. Two-finger pinch-zoom on the empty Pending filter preserves native zoom without switching filters.
    await cdpSwipe(cdp, page, { x: 290, y: 420 }, { x: 100, y: 420 });
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
    await expect(mobileHome(page).getByText('暂无待处理请求', { exact: true })).toBeVisible();

    const scaleBefore = await page.evaluate(() => window.visualViewport?.scale ?? 1);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: 170, y: 460, id: 1 }, { x: 220, y: 460, id: 2 }],
    });
    for (let step = 1; step <= 10; step++) {
      const spread = step * 10;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: 170 - spread, y: 460 - Math.round(spread * 0.4), id: 1 },
          { x: 220 + spread, y: 460 + Math.round(spread * 0.4), id: 2 },
        ],
      });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const scaleAfter = await page.evaluate(() => window.visualViewport?.scale ?? 1);
    expect(scaleAfter).toBeGreaterThan(scaleBefore + 0.3);
    await expect(pager(page)).toHaveAttribute('data-swipe-phase', 'idle');
    await expect(activeFilterChip(page)).toContainText('待处理');
  } finally {
    await cdp.detach();
    await h.close();
  }
});
