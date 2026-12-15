import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMemoryPressureProbe, DesktopServices, externalURL } from '../desktop-services.mjs';
import { DESKTOP_MEMORY_PRESSURE, validateViewRequest } from '../contract.mjs';

test('memory pressure requires the desktop controller and rejects caller-supplied parameters', async () => {
  const request = { command: DESKTOP_MEMORY_PRESSURE, args: {} };
  assert.throws(() => validateViewRequest(request), /native_controller_required/);
  assert.doesNotThrow(() => validateViewRequest(request, { controller: true }));
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: { send() {} } });
  const service = new DesktopServices(window, {});
  try {
    await assert.rejects(service.request(request.command, { raw: true }, () => true), /invalid_desktop_args/);
    await assert.rejects(service.request(request.command, request.args, () => false), /native_document_retired/);
  } finally { service.dispose(); }
});

test('Linux and Windows report pressure only with little available RAM', async () => {
  const total = 16 * 1024 * 1024;
  let memory = { total, free: 32 * 1024, available: 2 * 1024 * 1024 };
  const readMemory = () => memory;
  const linux = createMemoryPressureProbe({ platform: 'linux', readMemory });
  const windows = createMemoryPressureProbe({ platform: 'win32', readMemory });
  assert.equal(await linux(), false, 'Linux MemFree excludes reclaimable cache');
  assert.equal(await windows(), true, 'Windows reports standby memory as available');
  memory = { total, available: 256 * 1024, free: 768 * 1024 };
  assert.equal(await linux(), true);
  assert.equal(await windows(), false, '768 MiB remains despite the low fraction');
  memory = { total: 2 * 1024 * 1024, free: 256 * 1024 };
  assert.equal(await linux(), false, 'missing MemAvailable fails closed');
  assert.equal(await windows(), false, 'the fraction remaining is still healthy');
  memory = { total: 0, free: 0, available: 0 };
  assert.equal(await linux(), false, 'invalid system totals fail closed');
  assert.equal(await createMemoryPressureProbe({ platform: 'freebsd', readMemory })(), false);
  const unavailable = createMemoryPressureProbe({ platform: 'win32', readMemory: () => { throw new Error('sample failed'); } });
  assert.equal(await unavailable(), false);
});

test('macOS coalesces fixed sysctl reads and recognizes only kernel warning or critical', async () => {
  let time = 0, reads = 0, release;
  const probe = createMemoryPressureProbe({
    platform: 'darwin',
    now: () => time,
    runSysctl: (executable, args, options) => {
      assert.equal(executable, '/usr/sbin/sysctl');
      assert.deepEqual(args, ['-n', 'kern.memorystatus_vm_pressure_level']);
      assert.deepEqual(options, { timeout: 500, maxBuffer: 1024, env: {} });
      reads++;
      return new Promise((resolve, reject) => {
        release = output => output instanceof Error ? reject(output) : resolve({ stdout: output });
      });
    },
  });
  const first = probe(), concurrent = probe();
  assert.equal(reads, 1);
  release('2\n');
  assert.deepEqual(await Promise.all([first, concurrent]), [true, true]);
  assert.equal(await probe(), true);
  assert.equal(reads, 1);
  for (const [output, pressured] of [['4\n', true], ['1\n', false], ['unknown', false], [new Error('sysctl failed'), false]]) {
    time += 1000;
    const sampled = probe();
    release(output);
    assert.equal(await sampled, pressured);
  }
  assert.equal(reads, 5);
});

test('Windows unread counts use a taskbar overlay and remove it when read; other platforms keep native badges', async () => {
  const window = new EventEmitter(), calls = [], badgeCounts = [], tips = [];
  const image = { addRepresentation() {} };
  const atlas = { isEmpty: () => false, getSize: () => ({ width: 640, height: 640 }), crop: () => ({ resize: () => ({ toPNG: () => Buffer.from('fixture') }) }) };
  Object.assign(window, { isDestroyed: () => false, webContents: { send() {} }, setOverlayIcon: (...args) => calls.push(args) });
  const electron = { app: { setBadgeCount: n => badgeCounts.push(n), getLocale: () => 'zh-CN' }, nativeImage: { createFromPath: () => atlas, createEmpty: () => image } };
  const service = new DesktopServices(window, electron, { platform: 'win32', badgeChanged: n => tips.push(n) });
  try {
    await service.request('unread_count', { count: 1 }, () => true);
    assert.equal(calls.length, 1); assert.equal(calls[0][0], image); assert.match(calls[0][1], /1/);
    await service.request('unread_count', { count: 120 }, () => true);
    assert.match(calls[1][1], /120/);
    await service.request('unread_count', { count: 0 }, () => true);
    assert.equal(calls[2][0], null); assert.deepEqual(badgeCounts, []); assert.deepEqual(tips, [1, 120, 0]);
    await assert.rejects(service.request('unread_count', { count: -1 }, () => true), /invalid_desktop_args/);
    await assert.rejects(service.request('unread_count', { count: 2 }, () => false), /native_document_retired/);
    assert.equal(calls.length, 3);
    for (const platform of ['darwin', 'linux']) {
      service.platform = platform;
      await service.request('unread_count', { count: 7 }, () => true);
    }
    assert.deepEqual(badgeCounts, [7, 7]); assert.equal(calls.length, 3);
  } finally { service.dispose(); }
});

test('Windows restores the latest unread overlay after returning from the tray without reviving a cleared count', async () => {
  const window = new EventEmitter(), calls = [], tips = [];
  let destroyed = false, visible = true, fail = false;
  const image = { addRepresentation() {} };
  const atlas = { isEmpty: () => false, getSize: () => ({ width: 640, height: 640 }), crop: () => ({ resize: () => ({ toPNG: () => Buffer.from('fixture') }) }) };
  Object.assign(window, { isDestroyed: () => destroyed, isVisible: () => visible, isMinimized: () => false, webContents: { send() {} },
    setOverlayIcon: (...args) => { if (fail) throw new Error('overlay_failed'); calls.push(args); } });
  const electron = { app: { getLocale: () => 'en-US' }, nativeImage: { createFromPath: () => atlas, createEmpty: () => image } };
  const service = new DesktopServices(window, electron, { platform: 'win32', badgeChanged: n => tips.push(n) });
  try {
    window.emit('show'); window.emit('restore'); assert.deepEqual(calls, []);
    await service.request('unread_count', { count: 3 }, () => true);
    visible = false; window.emit('hide');
    await service.request('unread_count', { count: 5 }, () => true);
    visible = true; window.emit('show'); window.emit('restore');
    assert.deepEqual(calls.map(call => call[1]), ['3 unread messages', '5 unread messages', '5 unread messages', '5 unread messages']);
    assert.deepEqual(tips, [3, 5]);
    fail = true; await assert.rejects(service.request('unread_count', { count: 7 }, () => true), /overlay_failed/); fail = false;
    window.emit('show'); assert.equal(calls.at(-1)[1], '5 unread messages');
    await service.request('unread_count', { count: 0 }, () => true);
    window.emit('show'); window.emit('restore');
    assert.deepEqual(calls.slice(-3), [[null, ''], [null, ''], [null, '']]);
    const before = calls.length;
    destroyed = true; window.emit('show'); window.emit('restore'); assert.equal(calls.length, before);
    destroyed = false; service.dispose(); window.emit('show'); window.emit('restore'); assert.equal(calls.length, before);
    assert.equal(window.listenerCount('show'), 0); assert.equal(window.listenerCount('restore'), 0);
  } finally { service.dispose(); }
});

test('show and restore do not introduce taskbar overlay calls on macOS or Linux', async () => {
  for (const platform of ['darwin', 'linux']) {
    const window = new EventEmitter(), counts = [];
    Object.assign(window, { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, webContents: { send() {} },
      setOverlayIcon() { assert.fail('taskbar overlays are Windows-only'); } });
    const service = new DesktopServices(window, { app: { setBadgeCount: n => counts.push(n) } }, { platform });
    try {
      await service.request('unread_count', { count: 3 }, () => true);
      window.emit('show'); window.emit('restore');
      assert.deepEqual(counts, [3]);
    } finally { service.dispose(); }
  }
});

test('screen management IPC preserves status and permission receipts, and retry cannot request a grant', async () => {
  const window = new EventEmitter(), calls = [];
  Object.assign(window, { isDestroyed: () => false, webContents: { send() {} } });
  const status = { supported: true, phase: 'retrying', registered: false, retryAt: 1234, error: 'screen_host_unavailable',
    permissions: { capture: 'denied', accessibility: false, inputMonitoring: false }, desktop: null, sessions: [] };
  const screenService = { status: () => status, retry: async () => { calls.push('retry'); return status; },
    permission: async kind => { calls.push(kind); return { ...status, requested: true, opened: true }; } };
  const service = new DesktopServices(window, {}, { screenService });
  try {
    assert.deepEqual(await service.request('screen_service_status', {}, () => true), status);
    assert.deepEqual(calls, []);
    assert.doesNotThrow(() => validateViewRequest({ command: 'screen_service_retry', args: {} }, { controller: true }));
    assert.throws(() => validateViewRequest({ command: 'screen_service_retry', args: {} }), /native_controller_required/);
    await assert.rejects(service.request('screen_service_retry', { kind: 'capture' }, () => true));
    await assert.rejects(service.request('screen_service_retry', {}, () => false), /native_document_retired/);
    assert.deepEqual(calls, []);
    assert.deepEqual(await service.request('screen_service_retry', {}, () => true), status);
    assert.deepEqual(calls, ['retry']);
    for (const kind of ['capture', 'accessibility', 'input-monitoring']) {
      assert.deepEqual(await service.request('screen_service_permission', { kind }, () => true), { ...status, requested: true, opened: true });
    }
    await assert.rejects(service.request('screen_service_permission', { kind: 'all' }, () => true));
    service.migration = { ready: false, retire() {} };
    await assert.rejects(service.request('screen_service_retry', {}, () => true), /migration_not_complete/);
    assert.deepEqual(calls, ['retry', 'capture', 'accessibility', 'input-monitoring']);
    service.migration = undefined; service.screenService = undefined;
    await assert.rejects(service.request('screen_service_retry', {}, () => true), /screen_service_unavailable/);
  } finally { service.dispose(); }
});

test('external navigation rejects file, script, custom protocols and embedded credentials', () => {
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'tarobot://app/index.html', 'https://user:password@example.org']) assert.throws(() => externalURL(url));
  assert.equal(externalURL('https://example.org/path'), 'https://example.org/path');
});
test('window geometry translates content size and position consistently on a scaled left display', async () => {
  const window = new EventEmitter(), calls = [];
  Object.assign(window, { isDestroyed: () => false, webContents: { send() {} },
    getBounds: () => ({ x: -1400, y: 20, width: 900, height: 700 }), getContentBounds: () => ({ width: 880, height: 660 }),
    isMaximized: () => false, isFullScreen: () => false, isFocused: () => true, isResizable: () => true, isVisible: () => true, isMinimized: () => false,
    setContentSize: (...value) => calls.push(['size', ...value]), setPosition: (...value) => calls.push(['position', ...value]) });
  const service = new DesktopServices(window, { screen: { getDisplayMatching: () => ({ scaleFactor: 2, workArea: { x: -1600, y: 0, width: 1600, height: 1000 } }) } });
  const frame = await service.request('desktop_window_read', {}, () => true);
  assert.equal(frame.width, 1760); assert.equal(frame.x, -2800); assert.equal(frame.work.x, -3200);
  assert.equal(frame.visible, true); assert.equal(frame.minimized, false);
  await service.request('desktop_window_size', { width: 2200, height: 1320 }, () => true);
  await service.request('desktop_window_position', { x: -3000, y: 40 }, () => true);
  assert.deepEqual(calls, [['size', 1100, 660], ['position', -1500, 20]]);
  await assert.rejects(service.request('desktop_window_size', { width: NaN, height: 1000 }, () => true), /invalid_desktop_args/);
  await assert.rejects(service.request('desktop_window_position', { x: 0, y: 0 }, () => false), /native_document_retired/);
  service.dispose(); assert.equal(window.listenerCount('focus'), 0);
});
test('native show, hide and minimize events report visibility separately from geometry', () => {
  const window = new EventEmitter(), events = []; let visible = false, minimized = false;
  Object.assign(window, { isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized,
    webContents: { send(_channel, event) { events.push(event); } } });
  const service = new DesktopServices(window, {});
  try {
    window.emit('hide'); visible = true; window.emit('show'); minimized = true; window.emit('minimize');
    minimized = false; window.emit('restore'); window.emit('move');
    assert.deepEqual(events.filter(event => event.name === 'window-state').map(event => event.payload), [
      { visible: false, minimized: false }, { visible: true, minimized: false },
      { visible: true, minimized: true }, { visible: true, minimized: false }, null,
    ]);
  } finally { service.dispose(); }
  assert.equal(window.listenerCount('hide'), 0);
});
test('macOS fullscreen state distinguishes a requested transition from its completed native event',async()=>{
  const window=new EventEmitter();let fullscreen=false;
  Object.assign(window,{isDestroyed:()=>false,webContents:{send(){}},
    getBounds:()=>({x:0,y:0,width:1100,height:760}),getContentBounds:()=>({width:1100,height:760}),
    isMaximized:()=>false,isFullScreen:()=>fullscreen,isFocused:()=>true,isResizable:()=>true,isVisible:()=>true,isMinimized:()=>false});
  const service=new DesktopServices(window,{screen:{getDisplayMatching:()=>({scaleFactor:1,workArea:{x:0,y:0,width:2560,height:1440}})}},{platform:'darwin'});
  const read=()=>service.request('desktop_window_read',{},()=>true);
  try{
    assert.equal((await read()).fullscreenTransitioning,false);
    fullscreen=true;assert.equal((await read()).fullscreenTransitioning,true);
    window.emit('enter-full-screen');assert.equal((await read()).fullscreenTransitioning,false);
    fullscreen=false;assert.equal((await read()).fullscreenTransitioning,true);
    window.emit('leave-full-screen');assert.equal((await read()).fullscreenTransitioning,false);
    service.platform='win32';fullscreen=true;assert.equal((await read()).fullscreenTransitioning,false);
  }finally{service.dispose();}
  assert.equal(window.listenerCount('enter-full-screen'),0);assert.equal(window.listenerCount('leave-full-screen'),0);
});
test('an unfinished migration blocks replacement and restart even if invoked without UI', async () => {
  const window = new EventEmitter();
  Object.assign(window, { isDestroyed: () => false, webContents: { send() {} } });
  const service = new DesktopServices(window, {}, { migration: { ready: false, retire() {} } });
  for (const command of ['github_update_install', 'restart_client']) await assert.rejects(service.request(command, {}, () => true), /migration_not_complete/);
  service.dispose();
});

test('side width minimum is scaled, monitor bounded, and restored on close or document retirement',async()=>{
  const window=new EventEmitter();let minimum=[600,480];const calls=[];
  Object.assign(window,{isDestroyed:()=>false,webContents:{send(){}},getMinimumSize:()=>[...minimum],setMinimumSize:(...size)=>{minimum=size;calls.push(size);},
    getBounds:()=>({x:-1400,y:20,width:900,height:700}),getContentBounds:()=>({width:880,height:660})});
  const service=new DesktopServices(window,{screen:{getDisplayMatching:()=>({scaleFactor:2,workArea:{x:-1600,y:0,width:1600,height:1000}})}});
  assert.doesNotThrow(()=>validateViewRequest({command:'desktop_window_side_minimum',args:{width:2400}},{controller:true}));
  assert.throws(()=>validateViewRequest({command:'desktop_window_side_minimum',args:{width:2400}}),/native_controller_required/);
  await service.request('desktop_window_side_minimum',{width:2400},()=>true);assert.deepEqual(minimum,[1220,480]);
  await service.request('desktop_window_side_minimum',{width:10000},()=>true);assert.deepEqual(minimum,[1600,480]);
  await assert.rejects(service.request('desktop_window_side_minimum',{width:NaN},()=>true),/invalid_desktop_args/);
  await assert.rejects(service.request('desktop_window_side_minimum',{width:2400},()=>false),/native_document_retired/);
  await service.request('desktop_window_side_minimum',{width:null},()=>true);assert.deepEqual(minimum,[600,480]);
  await service.request('desktop_window_side_minimum',{width:2400},()=>true);service.retire();assert.deepEqual(minimum,[600,480]);
  service.dispose();assert.equal(calls.length,5);
});

test('desktop_network_settings opens the allowlisted Windows network status URI only on win32', async () => {
  const window = new EventEmitter(), opened = [];
  Object.assign(window, { isDestroyed: () => false, webContents: { send() {} } });
  const electron = { shell: { openExternal: async url => { opened.push(url); } } };
  assert.doesNotThrow(() => validateViewRequest({ command: 'desktop_network_settings', args: {} }, { controller: true }));
  assert.throws(() => validateViewRequest({ command: 'desktop_network_settings', args: {} }), /native_controller_required/);
  const service = new DesktopServices(window, electron, { platform: 'win32' });
  try {
    assert.equal(await service.request('desktop_network_settings', {}, () => true), null);
    assert.deepEqual(opened, ['ms-settings:network-status']);
    await assert.rejects(service.request('desktop_network_settings', { url: 'ms-settings:network-status' }, () => true), /invalid_desktop_args/);
    await assert.rejects(service.request('desktop_network_settings', {}, () => false), /native_document_retired/);
    for (const platform of ['darwin', 'linux']) {
      service.platform = platform;
      await assert.rejects(service.request('desktop_network_settings', {}, () => true), /network_settings_unavailable/);
    }
    assert.deepEqual(opened, ['ms-settings:network-status']);
  } finally { service.dispose(); }
});

test('Windows screenshot capture forwards normalized locale including Japanese and stays compatible with english-only calls', async () => {
  const window = new EventEmitter();
  Object.assign(window, { isDestroyed: () => false, isVisible: () => true, isFocused: () => true, hide() {}, show() {}, focus() {}, webContents: { send() {} } });
  const calls = [];
  const addon = { initializeNotifications() {}, notificationActivity: () => false, retireNotifications() {}, screenCaptureAccess: () => true, captureWindows: async (english, locale) => { calls.push([english, locale]); return null; } };
  const service = new DesktopServices(window, {}, { addon, platform: 'win32' });
  try {
    assert.equal(await service.request('capture_screenshot', { english: true, locale: 'ja' }, () => true), null);
    assert.equal(await service.request('capture_screenshot', { english: true, locale: 'ja-JP' }, () => true), null);
    assert.equal(await service.request('capture_screenshot', { english: false, locale: 'zh-CN' }, () => true), null);
    assert.equal(await service.request('capture_screenshot', { english: true }, () => true), null);
    assert.equal(await service.request('capture_screenshot', { english: false }, () => true), null);
    assert.deepEqual(calls, [
      [true, 'ja'],
      [true, 'ja'],
      [false, 'zh'],
      [true, 'en'],
      [false, 'zh'],
    ]);
    await assert.rejects(service.request('capture_screenshot', { english: true, locale: 42 }, () => true), /invalid_screenshot_args/);
    await assert.rejects(service.request('capture_screenshot', { english: true, extra: true }, () => true), /invalid_screenshot_args/);
  } finally { service.dispose(); }
});

test('desktop_set_global_shortcut enforces controller gate and strict schema (#191)', async () => {
  assert.doesNotThrow(() => validateViewRequest({ command: 'desktop_set_global_shortcut', args: { action: 'show_app', accelerator: 'CommandOrControl+Shift+U' } }, { controller: true }));
  assert.throws(() => validateViewRequest({ command: 'desktop_set_global_shortcut', args: { action: 'show_app', accelerator: 'CommandOrControl+Shift+U' } }), /native_controller_required/);
  const window = new EventEmitter();
  Object.assign(window, { isDestroyed: () => false, isVisible: () => true, isFocused: () => true, hide() {}, show() {}, focus() {}, webContents: { send() {} } });
  const received = [];
  const service = new DesktopServices(window, {}, {
    setGlobalShortcut: (action, accelerator) => { received.push([action, accelerator]); return { ok: true, registered: true, accelerator }; },
  });
  try {
    const res = await service.request('desktop_set_global_shortcut', { action: 'show_app', accelerator: 'CommandOrControl+Shift+U' }, () => true);
    assert.deepEqual(res, { ok: true, registered: true, accelerator: 'CommandOrControl+Shift+U' });
    assert.deepEqual(received, [['show_app', 'CommandOrControl+Shift+U']]);
    await assert.rejects(service.request('desktop_set_global_shortcut', { action: 'other', accelerator: 'Alt+V' }, () => true), /invalid_desktop_args/);
    await assert.rejects(service.request('desktop_set_global_shortcut', { action: 'show_app', accelerator: '' }, () => true), /invalid_desktop_args/);
    await assert.rejects(service.request('desktop_set_global_shortcut', { action: 'show_app', accelerator: 'Alt+V' }, () => false), /native_document_retired/);
  } finally { service.dispose(); }
});

test('window blur pauses screen viewer input without releasing control, while hide and minimize drop visibility (#766)', () => {
  const window = new EventEmitter();
  let visible = true, minimized = false;
  Object.assign(window, { isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized, webContents: { send() {} } });
  const service = new DesktopServices(window, {});
  const calls = [];
  service.screenViewers = {
    windowBlur: () => calls.push(['windowBlur']),
    releaseAll: () => calls.push(['releaseAll']),
    windowVisibility: value => calls.push(['windowVisibility', value]),
    retire: () => calls.push(['retire']),
  };
  try {
    window.emit('blur');
    assert.deepEqual(calls, [['windowBlur']], 'blur must not call releaseAll');
    minimized = true; window.emit('minimize');
    minimized = false; visible = false; window.emit('hide');
    visible = true; window.emit('show');
    assert.deepEqual(calls, [
      ['windowBlur'],
      ['windowVisibility', false],
      ['windowVisibility', false],
      ['windowVisibility', true],
    ]);
  } finally { service.dispose(); }
});

test('only Windows accepts compact and theme hints for the native caption', async () => {
  const calls = [];
  for (const platform of ['darwin', 'linux', 'win32']) {
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: { send() {} },
      setTitleBarOverlay: value => calls.push(value) });
    const service = new DesktopServices(window, {}, { platform });
    const caption = (args, active = true) => service.request('desktop_window_caption', args, () => active);
    try {
      await caption({ dark: true, compact: true });
      await caption({ dark: false, compact: false });
      await assert.rejects(caption({ dark: true, compact: true, height: 0 }), /invalid_desktop_args/);
      await assert.rejects(caption({ dark: 'system', compact: true }), /invalid_desktop_args/);
      await assert.rejects(caption({ dark: true, compact: false }, false), /native_document_retired/);
    } finally { service.dispose(); }
  }
  assert.deepEqual(calls, [{ symbolColor: '#f2f2f2', height: 32 }, { symbolColor: '#252525', height: 48 }]);
});
