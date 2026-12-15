import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { ScreenViewers } from '../screen-viewer.mjs';
import { DesktopServices } from '../desktop-services.mjs';
import { validateViewRequest } from '../contract.mjs';

class Port extends EventEmitter {
  constructor() { super(); this.posted = []; }
  start() {}
  close() { this.emit('close'); }
  postMessage(value) { this.posted.push(value); }
}
class Channel { constructor() { this.port1 = new Port(); this.port2 = new Port(); } }

function createFakeAddon({ startError } = {}) {
  let generation = 0;
  let running = false;
  let failed = false;
  let pendingResolve = null;
  const starts = [];
  let stops = 0;
  const queue = [];

  const addon = {
    screenShortcutCaptureStart(handle) {
      starts.push(handle);
      if (startError) throw new Error(startError);
      generation += 1;
      running = true;
      failed = false;
      return generation;
    },
    screenShortcutCaptureStatus() {
      return { supported: true, active: running, failed, accessibility: true, inputMonitoring: true };
    },
    screenShortcutCaptureNext(gen) {
      if (!running || gen !== generation) return Promise.resolve([]);
      if (queue.length) return Promise.resolve(queue.splice(0));
      return new Promise(resolve => {
        pendingResolve = batch => {
          pendingResolve = null;
          resolve(batch);
        };
      });
    },
    screenShortcutCaptureStop() {
      stops += 1;
      running = false;
      if (pendingResolve) pendingResolve([]);
    },
    push(batch) {
      if (pendingResolve) pendingResolve(batch);
      else queue.push(...batch);
    },
    failAsync({ markFailed = true } = {}) {
      running = false;
      failed = markFailed;
      if (pendingResolve) pendingResolve([]);
    },
    get starts() { return starts; },
    get stops() { return stops; },
    get running() { return running; },
  };
  return addon;
}

async function viewerHarness({ platform = 'win32', focused = true, fullscreen = true, visible = true, minimized = false, startError } = {}) {
  const received = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  let controlSocket;
  server.on('connection', (ws, req) => ws.on('message', raw => {
    const value = JSON.parse(String(raw));
    if (value.type === 'hello') {
      if (req.url?.endsWith('control')) controlSocket = ws;
      ws.send(JSON.stringify({ type: 'attached', sessionId: 'screen_shortcuts' }));
      return;
    }
    received.push(value);
  }));
  const state = { focused, fullscreen, visible, minimized };
  const handleBuf = Buffer.alloc(8);
  handleBuf.writeBigUInt64LE(0x12345678n, 0);
  const window = {
    isDestroyed: () => false,
    isFocused: () => state.focused,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    isFullScreen: () => state.fullscreen,
    getNativeWindowHandle: () => handleBuf,
    webContents: { postMessage: () => {}, setIgnoreMenuShortcuts: () => {} },
  };
  const addon = createFakeAddon({ startError });
  const viewers = new ScreenViewers(window, { MessageChannelMain: Channel }, { addon, platform });
  const display = { id: 'display', nativeId: '1', name: 'Display', revision: 1, x: 0, y: 0, width: 640, height: 360, scale: 1, rotation: 0 };
  const session = { id: 'screen_shortcuts', desktopId: 'desktop', deviceId: 'viewer', deviceName: 'Viewer', generation: 'gen_1', display, controlAllowed: true, state: 'viewing', createdAt: Date.now() };
  const join = { session, controlTicket: 'c'.repeat(43), mediaTicket: 'm'.repeat(43), expiresAt: Date.now() + 30000, serverTime: Date.now() };
  await viewers.open({ channelId: randomUUID(), join, network: { url: `http://127.0.0.1:${server.address().port}`, publicKey: 'a'.repeat(59) + '=' } }, () => true);
  const main = viewers.viewers.get('screen_shortcuts').port;
  const fromPage = data => main.emit('message', { data });
  const until = async check => { for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 10)); return check(); };
  await until(() => viewers.viewers.get('screen_shortcuts')?.controlReady);
  const grantLease = async () => {
    controlSocket.send(JSON.stringify({
      type: 'state',
      session: { ...session, state: 'controlling' },
      streamGeneration: 2,
      serverTime: Date.now(),
      lease: { id: 'l'.repeat(43), expiresAt: Date.now() + 6000, challenge: 'c'.repeat(43), challengeExpiresAt: Date.now() + 3000 },
    }));
    await until(() => viewers.viewers.get('screen_shortcuts')?.canControl);
  };
  const revokeLease = async () => {
    controlSocket.send(JSON.stringify({
      type: 'state',
      session: { ...session, state: 'viewing' },
      streamGeneration: 2,
      serverTime: Date.now(),
    }));
    await until(() => !viewers.viewers.get('screen_shortcuts')?.canControl);
  };
  return { viewers, addon, state, main, received, fromPage, grantLease, revokeLease, until, close: () => { viewers.retire(); server.close(); } };
}

test('native shortcut hook starts ONLY when fullscreen + control + focused + enabled all hold, and stops immediately on any loss', async () => {
  const h = await viewerHarness({ platform: 'win32', fullscreen: false });
  try {
    // Setting enabled without control or fullscreen -> hook stays off.
    h.fromPage({ type: 'fullscreen-shortcuts', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.addon.starts.length, 0);

    // Control granted + input focus, still NOT fullscreen -> hook stays off.
    await h.grantLease();
    h.fromPage({ type: 'input-focus', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.addon.starts.length, 0);

    // Now fullscreen turns on -> hook starts with the Windows HWND!
    h.state.fullscreen = true;
    h.viewers.fullscreenChanged(true);
    assert.equal(h.addon.starts.length, 1);
    assert.equal(h.addon.starts[0], '0x12345678');
    assert.equal(h.addon.running, true);

    // Captured keys flow cleanly to the renderer over the session port.
    h.addon.push([
      { code: 'AltLeft', down: true, repeat: false, modifiers: 2, escapeHatch: false },
      { code: 'Tab', down: true, repeat: false, modifiers: 2, escapeHatch: false },
    ]);
    assert.equal(await h.until(() => h.main.posted.filter(m => m?.type === 'shortcut-key').length === 2), true);
    assert.deepEqual(
      h.main.posted.filter(m => m?.type === 'shortcut-key').map(m => [m.code, m.down, m.modifiers]),
      [['AltLeft', true, 2], ['Tab', true, 2]],
    );

    // Fullscreen exit immediately unhooks.
    h.state.fullscreen = false;
    h.viewers.fullscreenChanged(false);
    assert.equal(h.addon.running, false);
    assert.equal(h.addon.stops, 1);

    // Re-enter fullscreen + re-enable -> starts again.
    h.state.fullscreen = true;
    h.fromPage({ type: 'fullscreen-shortcuts', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.addon.running, true);

    // Focus blur (releaseAll) immediately unhooks.
    h.viewers.releaseAll();
    assert.equal(h.addon.running, false);

    // Re-grant lease + focus + enable -> starts again; Hub revoking lease unhooks.
    await h.grantLease();
    h.fromPage({ type: 'input-focus', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    h.fromPage({ type: 'fullscreen-shortcuts', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.addon.running, true);
    await h.revokeLease();
    assert.equal(h.addon.running, false);

    // Re-grant + focus + enable -> window hide/minimize immediately unhooks.
    await h.grantLease();
    h.fromPage({ type: 'input-focus', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    h.fromPage({ type: 'fullscreen-shortcuts', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.addon.running, true);
    h.viewers.windowVisibility(false);
    assert.equal(h.addon.running, false);
  } finally {
    h.close();
  }
});

test('native escape hatch (Ctrl+Alt+Shift+Esc) notifies renderer, releases Hub lease, and unhooks immediately', async () => {
  const h = await viewerHarness({ platform: 'win32', fullscreen: true });
  try {
    await h.grantLease();
    h.fromPage({ type: 'input-focus', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    h.fromPage({ type: 'fullscreen-shortcuts', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.addon.running, true);

    h.addon.push([{ code: 'Escape', down: true, repeat: false, modifiers: 7, escapeHatch: true }]);
    assert.equal(await h.until(() => h.main.posted.some(m => m?.type === 'shortcut-escape')), true);
    assert.equal(h.addon.running, false);
    assert.equal(await h.until(() => h.received.some(m => m.type === 'release')), true);
    assert.equal(h.main.posted.some(m => m?.type === 'shortcut-key' && m.code === 'Escape'), false);
  } finally {
    h.close();
  }
});

test('window blur keeps the control lease (#777) but stops the native shortcut hook until input focus returns', async () => {
  const h = await viewerHarness({ platform: 'win32', fullscreen: true });
  try {
    await h.grantLease();
    h.fromPage({ type: 'input-focus', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    h.fromPage({ type: 'fullscreen-shortcuts', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.addon.running, true);

    h.state.focused = false;
    h.viewers.windowBlur();
    assert.equal(h.addon.running, false);
    assert.equal(h.addon.stops, 1);
    assert.ok(h.main.posted.some(m => m?.type === 'shortcut-capture-state' && m.active === false));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(h.viewers.viewers.get('screen_shortcuts')?.canControl, true);
    assert.equal(h.received.some(m => m.type === 'release'), false);

    // Focus back + renderer re-reports input focus -> hook restarts on the same lease.
    h.state.focused = true;
    h.fromPage({ type: 'input-focus', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.addon.running, true);
    assert.equal(h.addon.starts.length, 2);
  } finally {
    h.close();
  }
});

test('missing macOS permission is reported cleanly to the renderer without closing the viewer', async () => {
  const h = await viewerHarness({ platform: 'darwin', fullscreen: true, startError: 'screen_shortcut_permission_required' });
  try {
    await h.grantLease();
    h.fromPage({ type: 'input-focus', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    h.fromPage({ type: 'fullscreen-shortcuts', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.ok(h.main.posted.some(m => m?.type === 'shortcut-capture-state' && m.active === false && m.reason === 'screen_shortcut_permission_required'));
    assert.equal(h.viewers.viewers.size, 1);
  } finally {
    h.close();
  }
});

test('unexpected native EOF clears shortcutActive, notifies renderer of failure, and allows retry', async () => {
  const h = await viewerHarness({ platform: 'win32', fullscreen: true });
  try {
    await h.grantLease();
    h.fromPage({ type: 'input-focus', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    h.fromPage({ type: 'fullscreen-shortcuts', enabled: true, sessionId: 'screen_shortcuts', generation: 'gen_1' });
    assert.equal(h.viewers.shortcutActive, true);
    assert.equal(h.addon.starts.length, 1);

    // Worker thread fails asynchronously (e.g. SetWindowsHookExW returns NULL) and closes channel -> [].
    h.addon.failAsync({ markFailed: true });
    assert.equal(
      await h.until(() => h.main.posted.some(m => m?.type === 'shortcut-capture-state' && m.active === false && m.reason === 'screen_shortcut_failed')),
      true,
    );
    assert.equal(h.viewers.shortcutActive, false);
    assert.equal(h.viewers.shortcutGeneration, 0);
    assert.equal(h.viewers.shortcutViewerId, null);

    // Subsequent syncShortcutCapture() MUST retry instead of short-circuiting.
    h.viewers.syncShortcutCapture();
    assert.equal(h.addon.starts.length, 2);
    assert.equal(h.viewers.shortcutActive, true);

    // Unexpected EOF without failed=true reports screen_shortcut_unavailable and still clears shortcutActive.
    h.addon.failAsync({ markFailed: false });
    assert.equal(
      await h.until(() => h.main.posted.some(m => m?.type === 'shortcut-capture-state' && m.active === false && m.reason === 'screen_shortcut_unavailable')),
      true,
    );
    assert.equal(h.viewers.shortcutActive, false);
  } finally {
    h.close();
  }
});

test('DesktopServices shortcut status preflights without prompting and permission opens macOS System Settings panes', async () => {
  assert.doesNotThrow(() => validateViewRequest({ command: 'screen_viewer_shortcut_status', args: {} }, { controller: true }));
  assert.throws(() => validateViewRequest({ command: 'screen_viewer_shortcut_status', args: {} }), /native_controller_required/);
  assert.doesNotThrow(() => validateViewRequest({ command: 'screen_viewer_shortcut_permission', args: { kind: 'accessibility' } }, { controller: true }));

  const window = new EventEmitter();
  Object.assign(window, { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, webContents: { send() {}, on() {}, removeListener() {} } });
  const prompts = [], opened = [];
  let ax = false, listen = false, nativeActive = false;
  const addon = {
    initializeNotifications() {},
    notificationActivity: () => false,
    retireNotifications() {},
    screenShortcutCaptureStart() { return 1; },
    screenShortcutCaptureNext() { return Promise.resolve([]); },
    screenShortcutCaptureStatus() { return { supported: true, active: nativeActive, failed: false, accessibility: ax, inputMonitoring: listen }; },
    screenMonitorAccess(request) { if (request) prompts.push('input-monitoring'); return listen; },
  };
  const electron = {
    systemPreferences: { isTrustedAccessibilityClient(prompt) { if (prompt) prompts.push('accessibility'); return ax; } },
    shell: { openExternal: async url => { opened.push(url); } },
  };
  const service = new DesktopServices(window, electron, { platform: 'darwin', addon });
  try {
    const status = await service.request('screen_viewer_shortcut_status', {}, () => true);
    assert.deepEqual(status, { supported: true, platform: 'darwin', permission: 'missing', accessibility: false, inputMonitoring: false, active: false });
    assert.deepEqual(prompts, [], 'status preflight must never prompt');

    const resAx = await service.request('screen_viewer_shortcut_permission', { kind: 'accessibility' }, () => true);
    assert.equal(resAx.requested, true);
    assert.equal(resAx.opened, true);
    assert.deepEqual(prompts, ['accessibility']);
    assert.deepEqual(opened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']);

    const resListen = await service.request('screen_viewer_shortcut_permission', { kind: 'input-monitoring' }, () => true);
    assert.equal(resListen.requested, true);
    assert.equal(resListen.opened, true);
    assert.deepEqual(prompts, ['accessibility', 'input-monitoring']);
    assert.equal(opened[1], 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent');

    ax = true; listen = true; nativeActive = true;
    const granted = await service.request('screen_viewer_shortcut_status', {}, () => true);
    assert.equal(granted.permission, 'granted');
    assert.equal(granted.active, true);

    // Native status active=false overrides stale viewer flag.
    nativeActive = false;
    const failedStatus = await service.request('screen_viewer_shortcut_status', {}, () => true);
    assert.equal(failedStatus.active, false);

    // Non-macOS rejects shortcut permission requests and reports not-required on Windows.
    service.platform = 'win32';
    const winStatus = await service.request('screen_viewer_shortcut_status', {}, () => true);
    assert.equal(winStatus.permission, 'not-required');
    await assert.rejects(service.request('screen_viewer_shortcut_permission', { kind: 'accessibility' }, () => true), /screen_permission_invalid/);
  } finally {
    service.dispose();
  }
});
