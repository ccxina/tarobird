import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { desktopSource } from '../screen-capture-host.mjs';
import { ScreenGeometry } from '../screen-geometry.mjs';
import { ScreenService } from '../screen-service.mjs';

test('desktopSource on Linux X11 allows empty display_id fallback only for a single display and never guesses across multiple displays', async () => {
  const singleEmpty = { getSources: async () => [{ id: 'screen:0:0', display_id: '' }] };
  assert.equal((await desktopSource(singleEmpty, { nativeId: '42' }, { platform: 'linux', displayCount: 1 }))?.id, 'screen:0:0');
  // Never guess when multiple displays exist.
  assert.equal(await desktopSource(singleEmpty, { nativeId: '42' }, { platform: 'linux', displayCount: 2 }), undefined);
  // Exact match always wins on multi-monitor X11.
  const multi = { getSources: async () => [{ id: 'screen:1:0', display_id: '101' }, { id: 'screen:2:0', display_id: '202' }] };
  assert.equal((await desktopSource(multi, { nativeId: '202' }, { platform: 'linux', displayCount: 2 }))?.id, 'screen:2:0');
  // Non-Linux platforms never use the empty display_id fallback.
  assert.equal(await desktopSource(singleEmpty, { nativeId: '42' }, { platform: 'darwin', displayCount: 1 }), undefined);
});

test('ScreenGeometry on Linux X11 matches displays to physical RandR monitor bounds and drops unmatched displays fail-closed', () => {
  const screen = {
    getAllDisplays: () => [
      { id: 10, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 2, rotation: 0, label: 'eDP-1' },
      { id: 20, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, rotation: 0, label: 'HDMI-1' },
    ],
    dipToScreenPoint: ({ x, y }) => ({ x: x === 0 ? 0 : 2560, y }),
  };
  const geometry = new ScreenGeometry({
    screen,
    platform: 'linux',
    monitors: () => [
      { x: 0, y: 0, width: 2560, height: 1440 },
      { x: 2560, y: 0, width: 1920, height: 1080 },
    ],
  });
  const displays = geometry.displays();
  assert.deepEqual(displays.map(d => d.id), ['x11-10', 'x11-20']);
  assert.deepEqual(geometry.physical('x11-10'), { x: 0, y: 0, width: 2560, height: 1440 });
  assert.deepEqual(geometry.physical('x11-20'), { x: 2560, y: 0, width: 1920, height: 1080 });

  // Unmatched monitor is omitted so input coordinates cannot mis-map.
  const partial = new ScreenGeometry({
    screen,
    platform: 'linux',
    monitors: () => [{ x: 0, y: 0, width: 2560, height: 1440 }],
  });
  assert.deepEqual(partial.displays().map(d => d.id), ['x11-10']);
});

test('ScreenService on Linux distinguishes Wayland, missing X11 runtime, older Hosts without screen-linux-v1, and crash-recovery candidate lifting', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tarobird-screen-linux-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const electron = {
    screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [], dipToScreenPoint: () => ({ x: 0, y: 0 }) }),
    powerMonitor: new EventEmitter(),
    systemPreferences: { getMediaAccessStatus: () => 'denied', isTrustedAccessibilityClient: () => false },
    shell: { openExternal: async () => {} },
  };

  // 1. Wayland reports explicit reason without touching Host or macOS APIs.
  const wayland = new ScreenService({
    electron,
    addon: { screenTargetPlatform: () => null, screenUnsupportedReason: () => 'screen_linux_wayland_unsupported' },
    stateDir: dir,
    platform: 'linux',
    hostControl: { ticket: async () => { throw new Error('must not connect'); } },
  });
  t.after(() => wayland.dispose());
  assert.deepEqual(wayland.status(), { supported: false, reason: 'screen_linux_wayland_unsupported' });

  // 2. X11 missing runtime libraries (libXtst/libXi) reports screen_linux_libs_missing.
  const missingX11 = new ScreenService({
    electron,
    addon: { screenTargetPlatform: () => null, screenUnsupportedReason: () => 'screen_linux_libs_missing' },
    stateDir: dir,
    platform: 'linux',
    hostControl: { ticket: async () => { throw new Error('must not connect'); } },
  });
  t.after(() => missingX11.dispose());
  assert.deepEqual(missingX11.status(), { supported: false, reason: 'screen_linux_libs_missing' });

  // 3. X11 target refuses a Host that does not advertise screen-linux-v1 and lifts stale candidates from the same X11 session on startup.
  const recovered = [];
  await writeFile(path.join(dir, 'screen-control.active'), '1700000000000 x11-1000-42-_0');
  await writeFile(path.join(dir, 'screen-control.held.log'), 'tarobot-screen-held 1 x11-1000-42-_0\n+key 37\n+button left\n');
  const x11OldHost = new ScreenService({
    electron,
    addon: {
      screenTargetPlatform: () => 'linux',
      screenUnsupportedReason: () => null,
      screenSession: () => ({ available: true, onConsole: true, locked: false, unique: '1000-42-_0' }),
      screenMonitors: () => [],
      screenReleasePending: () => 0,
      screenReleaseCandidates: (keys, buttons) => { recovered.push({ keys, buttons }); return keys.length + buttons.length; },
      screenReleaseAll: () => 0,
      screenMonitorStop: () => {},
    },
    stateDir: dir,
    platform: 'linux',
    hostControl: { ticket: async () => ({ ticket: 'a'.repeat(43), instancePort: 12345, capabilities: ['screen-service-ticket', 'screen-windows-v1'] }) },
  });
  t.after(() => x11OldHost.dispose());
  await x11OldHost.start();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(recovered, [{ keys: [37], buttons: ['left'] }]);
  assert.equal(x11OldHost.status().error, 'screen_host_update_required');
  assert.equal(x11OldHost.status().registered, false);
});
