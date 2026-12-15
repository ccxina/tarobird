import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { installDesktopLifecycle } from '../lifecycle.mjs';

function fixture(options = {}) {
  const app = new EventEmitter(), window = new EventEmitter(), events = [];
  Object.assign(app, { isReady: () => true, getLocale: () => 'en', quit: () => events.push(['quit-request']), relaunch: (...args) => events.push(['relaunch', ...args]), setAsDefaultProtocolClient: () => { throw new Error('development must not register schemes'); } });
  Object.assign(window, { webContents: Object.assign(new EventEmitter(), { send: (...value) => events.push(['send', ...value]) }),
    isDestroyed: () => false, isMinimized: () => false, show: () => events.push(['show']), focus: () => events.push(['focus']), hide: () => events.push(['hide']) });
  let created = 0, initialized = false;
  const { Tray, nativeImage, powerMonitor, ...lifecycleOptions } = options;
  const lifecycle = installDesktopLifecycle({ app, Menu: { buildFromTemplate: value => value, setApplicationMenu: value => events.push(['menu', value]) },
    ...(Tray ? { Tray } : {}), ...(nativeImage ? { nativeImage } : {}), ...(powerMonitor ? { powerMonitor } : {}),
    globalShortcut: { unregisterAll() {
      if (!app.isReady()) throw new Error('globalShortcut cannot be used before the app is ready');
      events.push(['shortcuts-cleared']);
    } }, dialog: { showMessageBoxSync: () => 0, showMessageBox: async () => events.push(['update-blocked']) } },
    { platform: 'darwin', ...lifecycleOptions, addon: { initializeNotifications: () => { initialized = true; }, notificationActivationArgs: () => assert.equal(initialized, true) },
      createWindow: async options => { created++; window.options = options; return window; } });
  return { app, window, events, lifecycle, created: () => created, initialized: () => initialized };
}
test('early quit before ready does not call Electron shortcut APIs or open a window', () => {
  const f = fixture(); f.app.isReady = () => false;
  assert.doesNotThrow(() => f.app.emit('will-quit'));
  assert.equal(f.events.some(event => event[0] === 'shortcuts-cleared'), false);
  assert.equal(f.created(), 0);
});

test('a rejected second instance can finish async quit preparation before ready', async () => {
  let preparations = 0, failure;
  const f = fixture({ prepareQuit: async () => { preparations++; return true; } });
  f.app.isReady = () => false;
  f.app.quit = () => {
    let prevented = false;
    f.app.emit('before-quit', { preventDefault() { prevented = true; } });
    if (!prevented) {
      try { f.app.emit('will-quit'); } catch (error) { failure = error; }
    }
  };
  // main.mjs calls app.quit() when requestSingleInstanceLock() returns false.
  f.app.quit();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failure, undefined);
  assert.equal(preparations, 1);
  assert.equal(f.lifecycle.quitting, true);
  assert.equal(f.created(), 0);
  assert.equal(f.events.some(event => event[0] === 'shortcuts-cleared'), false);
});

test('ready exit still clears global shortcuts after normal startup', async () => {
  const f = fixture(); await f.lifecycle.start();
  f.app.emit('before-quit'); f.app.emit('will-quit');
  assert.equal(f.events.filter(event => event[0] === 'shortcuts-cleared').length, 1);
  assert.equal(f.lifecycle.quitting, true);
});

for (const locale of ['zh-CN', 'en-US']) test(`Windows menus keep native editing and window actions with consistent ${locale} labels`, async () => {
  const f = fixture({ platform: 'win32' }); f.app.getLocale = () => locale;
  await f.lifecycle.start();
  const menu = f.events.find(event => event[0] === 'menu')[1];
  assert.deepEqual(menu.map(item => item.label), locale === 'zh-CN' ? ['文件', '编辑', '视图', '窗口'] : ['File', 'Edit', 'View', 'Window']);
  const actions = menu.flatMap(item => item.submenu).filter(item => item.type !== 'separator');
  assert.equal(actions.some(item => ['zoom', 'front', 'hide'].includes(item.role)), false, 'macOS-only roles must not become dead Windows actions');
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'selectAll', 'close', 'togglefullscreen', 'minimize']) {
    const item = actions.find(item => item.role === role);
    assert.ok(item, `${role} remains a native action with its keyboard shortcut`);
    assert.ok(item.label);
    assert.equal(/[\u4e00-\u9fff]/u.test(item.label), locale === 'zh-CN');
    assert.equal(item.click, undefined, 'native roles must not be replaced with custom renderer actions');
  }
});

test('close hides one persistent window; cold links survive until renderer asks for them', async () => {
  const f = fixture(); assert.equal(f.initialized(), true);
  f.app.emit('open-url', { preventDefault() {} }, 'tarocub://conversation/c1');
  await f.lifecycle.start(); await Promise.all([f.lifecycle.show(), f.lifecycle.show()]);
  assert.equal(f.created(), 1);
  assert.deepEqual(f.window.options.launchLinks(), ['tarocub://conversation/c1']);
  let prevented = false; f.window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.deepEqual(f.events.at(-1), ['hide']);
});
test('outside Linux only tarocub:// is registered and pair or tarobird:// links are ignored', async () => {
  for (const platform of ['darwin', 'win32']) {
    const f = fixture({ platform, production: true }), schemes = [];
    f.app.setAsDefaultProtocolClient = scheme => schemes.push(scheme);
    f.app.emit('open-url', { preventDefault() {} }, 'tarobird://conversation/c1');
    f.app.emit('second-instance', {}, ['/app', 'tarocub://pair?data=%7B%7D', 'tarobird://pair?data=%7B%7D', 'tarocub://conversation/c2']);
    await f.lifecycle.start();
    assert.deepEqual(schemes, ['tarocub'], platform);
    assert.deepEqual(f.window.options.launchLinks(), ['tarocub://conversation/c2'], platform);
  }
});
test('cancelled restart never schedules a later surprise relaunch', async () => {
  const f = fixture(); await f.lifecycle.start(); f.lifecycle.restart(); f.app.emit('before-quit');
  assert.equal(f.events.some(e => e[0] === 'relaunch'), false);
  f.window.webContents.emit('will-prevent-unload', { preventDefault() { throw new Error('dirty document must survive'); } });
  f.app.emit('will-quit'); assert.equal(f.events.some(e => e[0] === 'relaunch'), false);
});
test('active update blocks exit with an explanation and clears pending restart', async () => {
  const f = fixture({ updating: () => true }); await f.lifecycle.start(); f.lifecycle.restart();
  let prevented = false; f.app.emit('before-quit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.ok(f.events.some(e => e[0] === 'update-blocked'));
  f.app.emit('will-quit'); assert.equal(f.events.some(e => e[0] === 'relaunch'), false);
});
test('accepted restart relaunches only when the original process really quits', async () => {
  const f = fixture(); await f.lifecycle.start(); f.lifecycle.restart(); f.app.emit('before-quit');
  assert.equal(f.events.some(e => e[0] === 'relaunch'), false);
  f.app.emit('will-quit'); assert.equal(f.events.filter(e => e[0] === 'relaunch').length, 1);
});
test('cancelling unsaved-work quit restores close-to-tray behavior', async () => {
  const f = fixture(); await f.lifecycle.start(); f.app.emit('before-quit');
  f.window.webContents.emit('will-prevent-unload', { preventDefault() { throw new Error('must retain dirty document'); } });
  let prevented = false; f.window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
});
test('workbench pages answer beforeunload before any window closes; a kept page cancels quit and restart', async () => {
  let answer = false, cancelled = 0;
  const f = fixture({ prepareQuit: async () => answer, quitCancelled: () => { cancelled++; } });
  await f.lifecycle.start(); assert.equal(typeof f.window.options.reveal, 'function');
  f.lifecycle.restart();
  let prevented = false; f.app.emit('before-quit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true); await new Promise(resolve => setImmediate(resolve));
  const requests = () => f.events.filter(e => e[0] === 'quit-request').length;
  assert.equal(cancelled, 1); assert.equal(requests(), 1, 'only the restart request itself');
  let hidden = false; f.window.emit('close', { preventDefault() { hidden = true; } });
  assert.equal(hidden, true, 'a cancelled quit keeps close-to-tray');
  f.app.emit('will-quit'); assert.equal(f.events.some(e => e[0] === 'relaunch'), false, 'cancelled restart never relaunches later');
  answer = true; prevented = false;
  f.app.emit('before-quit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true); await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests(), 2, 'quit resumes after pages agreed');
  prevented = false; f.app.emit('before-quit', { preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'prepared pages are not asked twice');
  let closing = false; f.window.emit('close', { preventDefault() { closing = true; } });
  assert.equal(closing, false);
  f.window.webContents.emit('will-prevent-unload', { preventDefault() { throw new Error('dirty App document must survive'); } });
  assert.equal(cancelled, 2, 'App unsaved-work cancellation also resumes workbench pages');
});

test('a rejected quit preparation never authorizes exit or a deferred restart', async () => {
  let cancelled = 0;
  const f = fixture({ prepareQuit: async () => { throw Error('save failed'); }, quitCancelled: () => { cancelled++; } });
  await f.lifecycle.start(); f.lifecycle.restart();
  f.app.emit('before-quit', { preventDefault() {} }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1); assert.equal(f.events.filter(e => e[0] === 'quit-request').length, 1);
  f.app.emit('will-quit'); assert.equal(f.events.some(e => e[0] === 'relaunch'), false);
});

test('setGlobalShortcut updates show_app live and preserves the previous binding on OS registration failure (#191)', async () => {
  const registered = new Map();
  const app = new EventEmitter(), window = new EventEmitter();
  Object.assign(app, { isReady: () => true, getLocale: () => 'en', quit() {}, relaunch() {}, setAsDefaultProtocolClient() {} });
  Object.assign(window, { webContents: Object.assign(new EventEmitter(), { send() {} }), isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {}, hide() {} });
  const lifecycle = installDesktopLifecycle({
    app,
    Menu: { buildFromTemplate: v => v, setApplicationMenu() {} },
    globalShortcut: {
      register(acc, cb) {
        if (acc === 'CommandOrControl+Shift+Y') return false;
        registered.set(acc, cb);
        return true;
      },
      unregister(acc) { registered.delete(acc); },
      unregisterAll() { registered.clear(); },
    },
    dialog: { showMessageBoxSync: () => 0, showMessageBox: async () => {} },
  }, { production: true, addon: { initializeNotifications() {}, notificationActivationArgs() {} }, createWindow: async () => window });
  await lifecycle.start();
  assert.equal(registered.has('CommandOrControl+Shift+T'), true);

  // OS rejection keeps the old accelerator registered!
  const failed = lifecycle.setGlobalShortcut('show_app', 'CommandOrControl+Shift+Y');
  assert.deepEqual(failed, { ok: false, registered: true, accelerator: 'CommandOrControl+Shift+T' });
  assert.equal(registered.has('CommandOrControl+Shift+T'), true);

  // Valid rebind registers new before unregistering old.
  const updated = lifecycle.setGlobalShortcut('show_app', 'CommandOrControl+Shift+U');
  assert.deepEqual(updated, { ok: true, registered: true, accelerator: 'CommandOrControl+Shift+U' });
  assert.equal(registered.has('CommandOrControl+Shift+U'), true);
  assert.equal(registered.has('CommandOrControl+Shift+T'), false);

  // Emergency screen-sharing stop shortcut is strictly reserved (both canonical and legacy forms).
  assert.throws(() => lifecycle.setGlobalShortcut('show_app', 'Control+Alt+Command+Escape'), /shortcut_reserved/);
  assert.throws(() => lifecycle.setGlobalShortcut('show_app', 'CommandOrControl+Control+Alt+Escape'), /shortcut_reserved/);
});

test('Linux close hides to tray only when a StatusNotifier tray host is confirmed, otherwise quits cleanly', async () => {
  class WorkingTray extends EventEmitter {
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  }
  const nativeImage = { createFromPath: () => ({ resize: () => ({ isEmpty: () => false }) }) };

  const withTray = fixture({
    platform: 'linux',
    icon: '/opt/TaroBird/icon.png',
    Tray: WorkingTray,
    nativeImage,
    probeLinuxTrayHost: async () => true,
  });
  const startedWithTray = await withTray.lifecycle.start();
  assert.equal(startedWithTray.trayAvailable, true);
  let prevented = false;
  withTray.window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(withTray.events.at(-1), ['hide']);

  const withoutTrayHost = fixture({
    platform: 'linux',
    icon: '/opt/TaroBird/icon.png',
    Tray: WorkingTray,
    nativeImage,
    probeLinuxTrayHost: async () => false,
  });
  const startedWithoutTrayHost = await withoutTrayHost.lifecycle.start();
  assert.equal(startedWithoutTrayHost.trayAvailable, false);
  prevented = false;
  withoutTrayHost.window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(withoutTrayHost.events.at(-1), ['quit-request']);
});

// #814: the local Host question at Quit.
const settle = () => new Promise(resolve => setImmediate(resolve));
function quitAttempt(f) { let prevented = false; f.app.emit('before-quit', { preventDefault() { prevented = true; } }); return prevented; }
function hostFixture({ answer = 'app', stopped = true, ...options } = {}) {
  const state = { answer, stopped };
  const f = fixture({
    prepareQuit: async () => { f.events.push(['prepare']); return true; },
    quitCancelled: () => f.events.push(['cancelled']),
    hostQuit: {
      skip: () => state.skip === true,
      decide: async window => { f.events.push(['decide', window === f.window]); return typeof state.answer === 'function' ? state.answer() : state.answer; },
      stop: async window => { f.events.push(['stop', window === f.window]); if (state.stopped instanceof Error) throw state.stopped; return state.stopped; },
    },
    ...options,
  });
  const steps = () => f.events.filter(event => ['decide', 'prepare', 'stop', 'cancelled', 'quit-request'].includes(event[0])).map(event => event[0]);
  return Object.assign(f, { state, steps });
}

test('Quit asks about the local Host before any page is prepared; Cancel tears nothing down', async () => {
  const f = hostFixture({ answer: 'cancel' }); await f.lifecycle.start();
  assert.equal(quitAttempt(f), true); await settle();
  assert.deepEqual(f.steps(), ['decide', 'cancelled'], 'nothing prepared, nothing stopped, no further quit');
  assert.deepEqual(f.events.find(event => event[0] === 'decide'), ['decide', true], 'the question is owned by the App window');
  assert.equal(f.lifecycle.quitting, false);
  let hidden = false; f.window.emit('close', { preventDefault() { hidden = true; } });
  assert.equal(hidden, true, 'a cancelled quit keeps close-to-tray');
});

test('"Quit App only" prepares pages and quits without touching the Host', async () => {
  const f = hostFixture({ answer: 'app' }); await f.lifecycle.start();
  assert.equal(quitAttempt(f), true); await settle();
  assert.equal(quitAttempt(f), true, 'pages are prepared after the answer'); await settle();
  assert.equal(quitAttempt(f), false);
  assert.deepEqual(f.steps(), ['decide', 'quit-request', 'prepare', 'quit-request']);
  assert.equal(f.lifecycle.quitting, true);
});

test('"Quit and stop Host" stops only after pages agreed, then quits; nothing is asked twice', async () => {
  const f = hostFixture({ answer: 'stop' }); await f.lifecycle.start();
  quitAttempt(f); await settle(); quitAttempt(f); await settle();
  assert.equal(quitAttempt(f), true, 'the stop is the last step that can still cancel'); await settle();
  assert.equal(quitAttempt(f), false);
  assert.deepEqual(f.steps(), ['decide', 'quit-request', 'prepare', 'quit-request', 'stop', 'quit-request']);
  assert.equal(f.lifecycle.quitting, true);
});

test('a failed Host stop keeps the App open, resumes pages, and the next Quit asks again', async () => {
  for (const stopped of [false, new Error('desktop_host_operation_failed')]) {
    const f = hostFixture({ answer: 'stop', stopped }); await f.lifecycle.start();
    quitAttempt(f); await settle(); quitAttempt(f); await settle(); quitAttempt(f); await settle();
    assert.deepEqual(f.steps(), ['decide', 'quit-request', 'prepare', 'quit-request', 'stop', 'cancelled']);
    assert.equal(f.lifecycle.quitting, false);
    let hidden = false; f.window.emit('close', { preventDefault() { hidden = true; } });
    assert.equal(hidden, true);
    f.state.answer = 'app';
    assert.equal(quitAttempt(f), true); await settle();
    assert.equal(f.steps().filter(step => step === 'decide').length, 2, 'a new quit attempt asks again');
  }
});

test('the App document keeping unsaved work after the Host answer cancels and forgets that answer', async () => {
  const f = hostFixture({ answer: 'app' }); await f.lifecycle.start();
  quitAttempt(f); await settle(); quitAttempt(f); await settle(); quitAttempt(f);
  f.window.webContents.emit('will-prevent-unload', { preventDefault() { throw new Error('dirty App document must survive'); } });
  assert.equal(f.lifecycle.quitting, false);
  assert.equal(quitAttempt(f), true); await settle();
  assert.equal(f.steps().filter(step => step === 'decide').length, 2);
});

test('a dirty renderer cancels before the local Host is stopped', async () => {
  const f = hostFixture({ answer: 'stop' }); await f.lifecycle.start();
  f.window.webContents.executeJavaScript = async script => {
    assert.match(script, /beforeunload/);
    return false;
  };
  for (let i = 0; i < 3; i++) { quitAttempt(f); await settle(); }
  assert.deepEqual(f.steps(), ['decide', 'quit-request', 'prepare', 'quit-request', 'cancelled']);
  assert.equal(f.lifecycle.quitting, false);
});

test('ordinary keyboard and mouse edits cannot race the last draft check, and recover on stop failure', async () => {
  const f = hostFixture({ answer: 'stop', stopped: false });
  await f.lifecycle.start();
  const contents = f.window.webContents;
  const blocked = [];
  const edit = () => {
    for (const name of ['before-input-event', 'before-mouse-event']) {
      contents.emit(name, { preventDefault() { blocked.push(name); } });
    }
  };
  contents.executeJavaScript = async () => { edit(); return true; };
  for (let i = 0; i < 3; i++) { quitAttempt(f); await settle(); }
  assert.deepEqual(f.steps().slice(-2), ['stop', 'cancelled']);
  edit();
  assert.deepEqual(blocked, ['before-input-event', 'before-mouse-event']);
});

test('repeated Quit presses share one Host question', async () => {
  let answer; const f = hostFixture({ answer: () => new Promise(resolve => { answer = resolve; }) }); await f.lifecycle.start();
  assert.equal(quitAttempt(f), true); assert.equal(quitAttempt(f), true); await settle();
  answer('app'); await settle();
  assert.deepEqual(f.steps(), ['decide', 'quit-request']);
});

test('restart relaunches, installer handoff and a trayless Linux window close never ask about the Host', async () => {
  const restart = hostFixture(); await restart.lifecycle.start();
  restart.lifecycle.restart(); quitAttempt(restart); await settle();
  assert.equal(restart.steps().includes('decide'), false);
  assert.equal(restart.steps().includes('prepare'), true, 'unsaved pages are still asked on restart');

  const handoff = hostFixture(); handoff.state.skip = true; await handoff.lifecycle.start();
  quitAttempt(handoff); await settle();
  assert.equal(handoff.steps().includes('decide'), false);

  const linux = hostFixture({ platform: 'linux', probeLinuxTrayHost: async () => false }); await linux.lifecycle.start();
  linux.window.emit('close', { preventDefault() {} });
  quitAttempt(linux); await settle();
  assert.equal(linux.steps().includes('decide'), false, 'closing the window never prompts');
  assert.equal(linux.steps().includes('stop'), false);
});

test('an update in progress still blocks Quit before any Host question', async () => {
  const f = hostFixture({ updating: () => true }); await f.lifecycle.start();
  assert.equal(quitAttempt(f), true); await settle();
  assert.ok(f.events.some(event => event[0] === 'update-blocked'));
  assert.equal(f.steps().includes('decide'), false);
});

test('OS shutdown or logoff never waits for a Host question (powerMonitor on macOS/Linux, session-end on Windows)', async () => {
  for (const platform of ['darwin', 'linux']) {
    const powerMonitor = new EventEmitter();
    const f = hostFixture({ platform, powerMonitor, probeLinuxTrayHost: async () => true }); await f.lifecycle.start();
    assert.equal(powerMonitor.listenerCount('shutdown'), 1);
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    powerMonitor.emit('shutdown', event);
    assert.equal(event.prevented, false, 'shutdown itself is never delayed');
    quitAttempt(f); await settle();
    assert.equal(f.steps().includes('decide'), false, platform);
  }
  for (const name of ['query-session-end', 'session-end']) {
    const powerMonitor = new EventEmitter();
    const f = hostFixture({ platform: 'win32', powerMonitor }); await f.lifecycle.start();
    assert.equal(powerMonitor.listenerCount('shutdown'), 0, 'Windows uses the window session-end events');
    f.window.emit(name, { reasons: ['logoff'] });
    quitAttempt(f); await settle();
    assert.equal(f.steps().includes('decide'), false, name);
  }
});
