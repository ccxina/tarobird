import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from '../../../node_modules/esbuild/lib/main.js';
import { desktopWindowOptions } from '../window-options.mjs';

test('desktopWindowOptions never sets acceptFirstMouse and preserves platform/security defaults', () => {
  const fakeSession = { id: 'sess' };
  const mac = desktopWindowOptions({ preload: '/preload.cjs', session: fakeSession, production: true, platform: 'darwin' });
  // macOS keeps the activating click with AppKit, so it never reaches the page.
  assert.equal('acceptFirstMouse' in mac, false);
  assert.equal(mac.titleBarStyle, 'hiddenInset');
  assert.deepEqual(mac.trafficLightPosition, { x: 18, y: 17 });
  assert.equal(mac.autoHideMenuBar, false);
  assert.equal(mac.webPreferences.contextIsolation, true);
  assert.equal(mac.webPreferences.sandbox, true);
  assert.equal(mac.webPreferences.nodeIntegration, false);
  assert.equal(mac.webPreferences.devTools, false);
  assert.equal(mac.webPreferences.backgroundThrottling, false);

  for (const platform of ['win32', 'linux']) {
    const opts = desktopWindowOptions({ preload: '/preload.cjs', session: fakeSession, production: false, platform });
    assert.equal('acceptFirstMouse' in opts, false, `${platform} must not set acceptFirstMouse`);
    assert.equal(opts.titleBarStyle, platform === 'win32' ? 'hidden' : undefined);
    assert.notEqual(opts.frame, false);
    assert.deepEqual(opts.titleBarOverlay, platform === 'win32'
      ? { height: 48, color: '#00000000', symbolColor: '#252525' } : undefined);
    assert.equal(opts.autoHideMenuBar, platform === 'win32' || platform === 'linux');
    assert.equal(opts.webPreferences.devTools, true);
  }

  // The window icon is a Linux-only option (#790); macOS and Windows keep their bundle icons.
  for (const platform of ['darwin', 'win32', 'linux']) {
    const opts = desktopWindowOptions({ preload: '/preload.cjs', session: fakeSession, platform, icon: '/opt/TaroBird/icon.png' });
    assert.equal(opts.icon, platform === 'linux' ? '/opt/TaroBird/icon.png' : undefined, platform);
    assert.equal('icon' in opts, platform === 'linux', platform);
  }
  assert.equal('icon' in desktopWindowOptions({ preload: '/preload.cjs', session: fakeSession, platform: 'linux' }), false);
});

test('createDesktopWindow never passes acceptFirstMouse to BrowserWindow on darwin or win32', async () => {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('../window.mjs', import.meta.url))],
    write: false,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    external: ['electron'],
    define: { 'import.meta.url': JSON.stringify(new URL('../window.mjs', import.meta.url).href) },
  });

  async function runCreate(platform, icon) {
    const constructedOptions = [];
    const fakeSession = {
      protocol: {
        isProtocolHandled: async () => false,
        unhandle: () => {},
        handle: () => {},
      },
      setPermissionCheckHandler: () => {},
      setPermissionRequestHandler: () => {},
      setDevicePermissionHandler: () => {},
      on: () => {},
      webRequest: {
        onBeforeRequest: () => {},
        onBeforeSendHeaders: () => {},
        onHeadersReceived: () => {},
      },
    };
    class FakeBrowserWindow extends EventEmitter {
      constructor(options) {
        super();
        constructedOptions.push(options);
        this.webContents = Object.assign(new EventEmitter(), {
          id: 42,
          isDestroyed: () => false,
          setWindowOpenHandler: () => {},
          send: () => {},
        });
      }
      isFullScreen() { return false; }
      isDestroyed() { return false; }
      setTitle() {}
      async loadURL() {}
      show() {}
      destroy() {}
    }
    const fakeElectron = {
      BrowserWindow: FakeBrowserWindow,
      net: { fetch: async () => new Response('') },
      session: { fromPartition: () => fakeSession },
      app: { getPath: () => { throw new Error('no_path'); }, getLocale: () => 'en' },
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      safeStorage: {},
      shell: {},
      systemPreferences: {},
    };
    const mod = { exports: {} };
    const fakeProcess = Object.create(process);
    Object.defineProperty(fakeProcess, 'platform', { value: platform, configurable: true });
    const ctx = vm.createContext({
      module: mod,
      exports: mod.exports,
      process: fakeProcess,
      Buffer,
      URL,
      Response,
      AbortController,
      fetch,
      TextEncoder,
      TextDecoder,
      crypto,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console,
      require: name => (name === 'electron' ? fakeElectron : undefined),
    });
    // Allow node: built-ins bundled as external requires in CJS format.
    const nodeRequire = (await import('node:module')).createRequire(import.meta.url);
    ctx.require = name => (name === 'electron' ? fakeElectron : nodeRequire(name));
    vm.runInContext(bundled.outputFiles[0].text, ctx);

    const owners = new Map();
    const win = await mod.exports.createDesktopWindow({
      assets: '/tmp/assets',
      preload: '/tmp/preload.cjs',
      nativeConfig: {},
      partition: 'persist:test',
      owners,
      visible: false,
      production: true,
      icon,
    });
    owners.get(win.webContents.id)?.dispose();
    return constructedOptions;
  }

  const macOptions = await runCreate('darwin');
  assert.equal(macOptions.length, 1);
  assert.equal('acceptFirstMouse' in macOptions[0], false);
  assert.equal(macOptions[0].titleBarStyle, 'hiddenInset');

  const winOptions = await runCreate('win32');
  assert.equal(winOptions.length, 1);
  assert.equal('acceptFirstMouse' in winOptions[0], false);
  assert.equal(winOptions[0].autoHideMenuBar, true);
  assert.equal(winOptions[0].titleBarStyle, 'hidden');
  assert.equal(winOptions[0].titleBarOverlay.height, 48);
  assert.equal(macOptions[0].titleBarOverlay, undefined);

  const iconPath = '/opt/TaroBird/icon.png';
  assert.equal('icon' in (await runCreate('darwin', iconPath))[0], false);
  assert.equal('icon' in (await runCreate('win32', iconPath))[0], false);
  const linuxOptions = await runCreate('linux', iconPath);
  assert.equal(linuxOptions.length, 1);
  assert.equal(linuxOptions[0].autoHideMenuBar, true);
  assert.equal(linuxOptions[0].icon, iconPath);
  assert.equal(linuxOptions[0].titleBarStyle, undefined);
});
