import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { installDesktopLifecycle } from '../lifecycle.mjs';
import { DesktopServices } from '../desktop-services.mjs';
import { NativeOwner } from '../native-owner.mjs';
import { APP_ENTRY, APP_ORIGIN, DESKTOP_EVENT, validateViewRequest } from '../contract.mjs';

const registrationId = '00000000-0000-4000-8000-000000000001';
const hostA = 'hub_' + 'a'.repeat(64);
const hostB = 'hub_' + 'b'.repeat(64);
const row = (changes = {}) => ({
  hostId: hostA, registrationId, conversationId: 'chat', hostName: 'Host A', botName: 'A & B',
  kind: 'direct', number: 1, state: 'running', ...changes,
});
const snapshot = (...rows) => ({ rows, more: 0 });
const settle = () => new Promise(resolve => setImmediate(resolve));

async function fixture(platform = 'win32') {
  const menus = [], tips = [], calls = [], powerMonitor = new EventEmitter();
  let tray, service, owner;
  class Tray extends EventEmitter {
    constructor() { super(); tray = this; }
    setContextMenu(menu) { menus.push(menu); }
    setToolTip(label) { tips.push(label); }
    destroy() {}
  }
  const app = Object.assign(new EventEmitter(), { getLocale: () => 'en', isReady: () => true });
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: APP_ENTRY, origin: APP_ORIGIN }, isDestroyed: () => false,
    send: (...args) => calls.push(args),
  });
  const window = Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, isMinimized: () => true,
    restore: () => calls.push(['restore']), show: () => calls.push(['show']),
    focus: () => calls.push(['focus']), hide: () => calls.push(['hide']),
  });
  const electron = {
    app, Tray, powerMonitor, Menu: { buildFromTemplate: value => value, setApplicationMenu() {} },
    nativeImage: { createFromPath: () => ({ resize: () => ({ isEmpty: () => false, setTemplateImage() {} }) }) },
    globalShortcut: { register: () => true, unregister() {}, unregisterAll() {} },
  };
  const lifecycle = installDesktopLifecycle(electron, {
    icon: 'icon.png', platform, probeLinuxTrayHost: async () => true, stopSharing: () => calls.push(['stop-sharing']),
    createWindow: async options => {
      service = new DesktopServices(window, electron, { ...options, platform });
      owner = new NativeOwner(webContents, {}, { services: service, controller: true });
      webContents.emit('did-navigate');
      return window;
    },
  });
  await lifecycle.start();
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const command = 'desktop_tray_activity';
  const call = (args, token = owner.bootstrap(event), source = event) => owner.request(source, { command, args, token });
  return { app, tray, window, menus, tips, calls, lifecycle, service, owner, event, webContents, command, call, powerMonitor };
}

const idleMenu = ['Open TaroBird', 'separator', 'Quit'];
const menuLabels = menu => menu.map(item => item.label ?? item.type);

test('Windows tray keeps exact routes and sharing controls while the main window is minimized', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(menuLabels(f.menus.at(-1)), idleMenu);
    const active = snapshot(row(), row({ hostId: hostB, hostName: 'Host B', kind: 'topic', state: 'question' }));
    await f.call(active);
    assert.deepEqual(menuLabels(f.menus.at(-1)), [
      'Working', 'A && B · Host A · Chat 1 · Running', 'A && B · Host B · Topic 1 · Waiting for an answer', 'separator', ...idleMenu,
    ]);
    const built = f.menus.length;
    await f.call(active);
    assert.equal(f.menus.length, built, 'the same activity does not rebuild the native menu');
    f.lifecycle.setSharing([{ deviceName: 'screen viewer', audio: true, controlling: false }]);
    assert.deepEqual(menuLabels(f.menus.at(-1)).slice(0, 4), ['Sharing screen & sound with screen viewer (viewing)', 'Stop screen sharing', 'separator', 'Working']);
    const before = f.tips.length;
    const current = f.menus.at(-1);
    current[1].click();
    current[5].click(); await settle();
    assert.deepEqual(f.calls.slice(-5), [
      ['stop-sharing'], ['restore'], ['show'], ['focus'],
      [DESKTOP_EVENT, { name: 'tray-conversation', payload: { hostId: hostB, registrationId, conversationId: 'chat' } }],
    ]);
    await f.call(snapshot(row({ state: 'approval' })));
    assert.ok(menuLabels(f.menus.at(-1)).includes('A && B · Host A · Chat 1 · Waiting for approval'));
    assert.equal(f.tips.length, before, 'activity updates leave the sharing tooltip alone');
    current[5].click(); await settle();
    assert.equal(f.calls.filter(call => call[0] === DESKTOP_EVENT).length, 1, 'a retained native menu item cannot open removed activity');
    await f.call(snapshot());
    assert.deepEqual(menuLabels(f.menus.at(-1)), ['Sharing screen & sound with screen viewer (viewing)', 'Stop screen sharing', 'separator', ...idleMenu]);
    f.lifecycle.setSharing([]);
    assert.deepEqual(menuLabels(f.menus.at(-1)), idleMenu);
    f.tray.emit('click'); assert.equal(f.calls.at(-1)[0], 'focus');
  } finally { f.owner.dispose(); }
});

test('tray activity accepts only the current controller, bounded display metadata and an unlocked Windows session', async () => {
  const f = await fixture();
  try {
    const token = f.owner.bootstrap(f.event);
    const active = snapshot(row());
    assert.throws(() => validateViewRequest({ command: f.command, args: active }), /native_controller_required/);
    await assert.rejects(f.call(active, token, { ...f.event, senderFrame: { ...f.event.senderFrame } }), /untrusted_native_sender/);
    for (const value of [
      snapshot(row({ conversationId: 'file:///path' })), snapshot(row({ title: 'private' })),
      snapshot(row({ botName: '/private/path' })), snapshot(row({ hostName: 'host\nsecond row' })),
      snapshot(row(), row()), snapshot(...Array.from({ length: 65 }, (_, i) => row({ conversationId: `chat_${i}` }))),
      { ...active, more: 1 },
    ]) await assert.rejects(f.call(value), /invalid_desktop_args/);
    assert.deepEqual(menuLabels(f.menus.at(-1)), idleMenu);
    await f.call(active);
    const working = f.menus.at(-1);
    const before = f.calls.length;
    f.powerMonitor.emit('lock-screen');
    assert.deepEqual(menuLabels(f.menus.at(-1)), idleMenu);
    working[1].click(); await settle();
    assert.equal(f.calls.length, before);
    f.powerMonitor.emit('unlock-screen');
    assert.deepEqual(menuLabels(f.menus.at(-1)), menuLabels(working));
    f.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    working[1].click(); await settle();
    assert.equal(f.calls.length, before, 'a pending replacement document cannot receive an old navigation');
    await assert.rejects(f.call(active, token), /native_document_retired/);
    f.webContents.emit('did-navigate');
    assert.deepEqual(menuLabels(f.menus.at(-1)), idleMenu);
    await assert.rejects(f.call(active, token), /native_document_retired/);
    await f.call(active);
    f.webContents.emit('render-process-gone');
    assert.deepEqual(menuLabels(f.menus.at(-1)), idleMenu);
  } finally { f.owner.dispose(); }
});

for (const platform of ['darwin', 'linux']) test(`the ${platform} tray retains its original actions`, async () => {
  const f = await fixture(platform);
  try {
    assert.deepEqual(menuLabels(f.menus.at(-1)), idleMenu);
    await assert.rejects(f.call(snapshot(row())), /desktop_tray_activity_unavailable/);
    assert.equal(f.menus.length, 1);
    f.lifecycle.setSharing([{ deviceName: 'screen viewer', audio: false, controlling: true }]);
    assert.deepEqual(menuLabels(f.menus.at(-1)), ['Sharing screen with screen viewer (controlling)', 'Stop screen sharing', 'separator', ...idleMenu]);
    assert.equal(f.powerMonitor.listenerCount('lock-screen'), 0);
  } finally { f.owner.dispose(); }
});
