import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { canvasNetworkRequest } from './canvas-network.mjs';
import { z } from 'zod';
import { WINDOWS_CAPTION_HEIGHT } from './window-options.mjs';
import { DESKTOP_EVENT, DESKTOP_MEMORY_PRESSURE } from './contract.mjs';
import { DesktopFiles, FILE_COMMANDS } from './files.mjs';
import { DesktopNotifications, NOTIFICATION_COMMANDS } from './notifications.mjs';
import { MIGRATION_COMMANDS } from './migration-service.mjs';
import { captureScreenshot } from './screenshot.mjs';
import { DesktopUpdates, UPDATE_COMMANDS } from './updater.mjs';
import { BROWSER_COMMANDS, BROWSER_EVENT, WorkbenchBrowser } from './browser.mjs';
import { prepareDesignQuit, cancelDesignQuit } from './design-quit.mjs';
import { resolveElectronLocale, pickElectronCopy } from './locale.mjs';
import { windowsUnreadBadge } from './windows-unread-badge.mjs';
import { readClipboardImage } from './clipboard-image.mjs';
import { DesktopCloudAccount } from './cloud-account.mjs';
import { DesktopHostWake, HOST_WAKE_COMMAND } from './host-wake.mjs';
import { QUIT_HOST_COMMANDS } from './quit-host.mjs';

const empty = z.object({}).strict();
const point = z.object({ x: z.number().finite().min(-100000).max(100000), y: z.number().finite().min(-100000).max(100000) }).strict();
const enabled = z.object({ enabled: z.boolean() }).strict();
const menus = { Undo: 'undo', Redo: 'redo', Cut: 'cut', Copy: 'copy', Paste: 'paste', SelectAll: 'selectAll' };
const trayName = limit => z.string().max(limit).regex(/^[^/\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u);
const trayRow = z.object({
  hostId: z.string().regex(/^hub_[a-f0-9]{64}$/),
  registrationId: z.uuid(),
  conversationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  hostName: trayName(108).min(1), botName: trayName(96),
  kind: z.enum(['direct', 'group', 'topic']), number: z.number().int().positive(),
  state: z.enum(['running', 'question', 'approval']),
}).strict();
const schemas = {
  [DESKTOP_MEMORY_PRESSURE]: empty,
  desktop_window_read: empty, desktop_window_size: z.object({ width: z.number().finite().min(100).max(20000), height: z.number().finite().min(100).max(20000) }).strict(),
  desktop_window_caption: z.object({ dark: z.boolean(), compact: z.boolean() }).strict(),
  desktop_window_side_minimum: z.object({ width: z.number().finite().min(100).max(20000).nullable() }).strict(),
  desktop_window_position: point, desktop_window_fullscreen: enabled, desktop_window_focus: empty,
  desktop_context_menu: z.object({ items: z.array(z.object({ item: z.enum([...Object.keys(menus), 'Separator']), text: z.string().max(80).optional() }).strict()).min(1).max(12), point }).strict(),
  desktop_open_url: z.object({ url: z.string().max(8192) }).strict(),
  desktop_launch_links: empty, desktop_autostart_get: empty, desktop_autostart_set: enabled,
  desktop_set_global_shortcut: z.object({ action: z.enum(['show_app']), accelerator: z.string().min(1).max(80) }).strict(),
  desktop_tray_activity: z.object({ rows: z.array(trayRow).max(64), more: z.number().int().nonnegative() }).strict(),
  unread_count: z.object({ count: z.number().int().min(0).max(1000000) }).strict(), desktop_notification_settings: empty, desktop_network_settings: empty,
};

export function externalURL(raw) {
  const url = new URL(raw);
  if (!['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid_external_url');
  return url.href;
}

const execFileAsync = promisify(execFile);

export function createMemoryPressureProbe({
  platform = process.platform,
  readMemory = () => process.getSystemMemoryInfo(),
  runSysctl = execFileAsync,
  now = () => performance.now(),
} = {}) {
  let macSample;
  let refreshAfter = -Infinity;
  return async () => {
    try {
      if (platform === 'darwin') {
        if (!macSample || now() >= refreshAfter) {
          // Use the kernel pressure level Chromium reads on macOS. Share one
          // bounded sample across windows and coalesce concurrent requests.
          const pending = runSysctl('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], {
            timeout: 500, maxBuffer: 1024, env: {},
          });
          refreshAfter = Infinity;
          macSample = pending.then(({ stdout }) => ['2', '4'].includes(stdout.trim()))
            .finally(() => { refreshAfter = now() + 1000; });
        }
        return await macSample;
      }
      if (platform !== 'linux' && platform !== 'win32') return false;
      const { total, available, free } = readMemory();
      // Linux MemAvailable and Windows ullAvailPhys include reclaimable pages.
      // Only signal when both the remaining fraction and absolute size are low.
      const remaining = platform === 'linux' ? available : free;
      return Number.isFinite(total) && total > 0 && Number.isFinite(remaining)
        && remaining >= 0 && remaining <= Math.min(total * 0.05, 512 * 1024);
    } catch {
      return false;
    }
  };
}

const readMemoryPressure = createMemoryPressureProbe();

/** Main-owned OS operations. No renderer-selected executable, IPC channel,
 * filesystem root, arbitrary shell, or BrowserWindow object crosses the bridge. */
export class DesktopServices {
  constructor(window, electron, { platform = process.platform, launchLinks = () => [], addon, badgeChanged = () => {}, trayActivityChanged, migration, autostart, setGlobalShortcut, updater, restart, reveal, devTools = false, screenService, cloudAccountOrigin, icon, quitHost } = {}) {
    this.window = window; this.electron = electron; this.platform = platform; this.launchLinks = launchLinks; this.quitHost = quitHost;
    this.files = new DesktopFiles(window, electron, { platform, ...(addon ? { mark: file => addon.markSavedFile(file) } : {}) });
    this.addon = addon; this.screenService = screenService; this.screenEpoch = 0;
    this.badgeChanged = badgeChanged; this.migration = migration; this.autostart = autostart; this.setGlobalShortcut = setGlobalShortcut;
    this.trayActivityChanged = trayActivityChanged;
    this.updater = updater; this.installPrepared = false;
    this.updates = updater && new DesktopUpdates(window, updater, {
      beforeInstall: async () => {
        if (!await prepareDesignQuit(this.window.webContents)) throw new Error('design_not_saved');
        this.installPrepared = true; this.screenService?.stop(); this.retireScreen();
      },
      afterInstall: installed => this.finishInstall(installed),
      version: electron.app.getVersion(), quit: () => electron.app.quit(), relaunch: () => { if (!restart) throw new Error('restart_unavailable'); restart(); },
    });
    this.notifications = new DesktopNotifications(window, addon, (name, payload) => this.emit(name, payload), {
      platform,
      shell: electron.shell,
      ...(platform === 'linux' ? { Notification: electron.Notification, icon } : {}),
    });
    // Workbench web partitions: registry of partition→Host for Host removal, and
    // Chromium's Partitions directory to confirm a partition exists before clearing.
    const appPath = name => { try { return electron.app.getPath(name); } catch { return undefined; } }, userData = appPath('userData'), sessionData = appPath('sessionData');
    this.cloudAccount = new DesktopCloudAccount({ origin: cloudAccountOrigin, profile: userData, safeStorage: electron.safeStorage, shell: electron.shell, platform });
    this.hostWake = new DesktopHostWake({ profile: userData, safeStorage: electron.safeStorage, session: electron.session, platform });
    this.browser = new WorkbenchBrowser(window, electron, { emit: payload => this.emit(BROWSER_EVENT, payload), reveal, addon, platform, devTools,
      ...(userData ? { registry: path.join(userData, 'workbench-browser-partitions.json') } : {}), ...(sessionData ? { partitionRoot: path.join(sessionData, 'Partitions') } : {}) });
    this.cleanups = []; this.menu = undefined;
    this.scale = 1;
    // On macOS isFullScreen changes before the Space animation completes.
    // HTML viewers must not issue the opposite transition during that gap.
    this.settledFullscreen = window.isFullScreen?.() ?? false;
    this.watch('enter-full-screen', () => { this.settledFullscreen = true; this.screenViewers?.fullscreenChanged(true); });
    this.watch('leave-full-screen', () => { this.settledFullscreen = false; this.screenViewers?.fullscreenChanged(false); });
    if (typeof window.webContents?.on === 'function') {
      const onLeaveHtmlFullscreen = () => this.screenViewers?.fullscreenChanged(false);
      window.webContents.on('leave-html-full-screen', onLeaveHtmlFullscreen);
      this.cleanups.push(() => { if (!this.window.isDestroyed()) this.window.webContents?.removeListener?.('leave-html-full-screen', onLeaveHtmlFullscreen); });
    }
    for (const name of ['resize', 'move', 'enter-full-screen', 'leave-full-screen', 'maximize', 'unmaximize']) this.watch(name, () => this.emit('window-state', null));
    for (const name of ['show', 'hide', 'minimize', 'restore']) this.watch(name, () => this.emit('window-state', { visible: this.window.isVisible(), minimized: this.window.isMinimized() }));
    this.watch('blur', () => this.screenViewers?.windowBlur());
    for (const name of ['hide', 'minimize']) this.watch(name, () => this.screenViewers?.windowVisibility(false));
    for (const name of ['show', 'restore']) this.watch(name, () => this.screenViewers?.windowVisibility(this.window.isVisible() && !this.window.isMinimized()));
    // Electron does not retain the Windows overlay when a taskbar button is
    // recreated. The renderer deduplicates unchanged counts, so replay the
    // last successful value when the window returns from the tray/minimization.
    for (const name of ['show', 'restore']) this.watch(name, () => {
      if (this.platform === 'win32' && this.unreadOverlay && !this.window.isDestroyed()) this.window.setOverlayIcon(...this.unreadOverlay);
    });
    this.watch('focus', () => this.emit('focus', null));
  }
  watch(name, fn) { this.window.on(name, fn); this.cleanups.push(() => this.window.removeListener(name, fn)); }
  emit(name, payload) { if (!this.window.isDestroyed()) this.window.webContents.send(DESKTOP_EVENT, { name, payload }); }
  async request(command, input, active) {
    if (!active()) throw new Error('native_document_retired');
    if (command === 'desktop_canvas_network') return canvasNetworkRequest(input, active);
    if (command === 'desktop_cloud_account') return this.cloudAccount.perform(input, active);
    if (command === HOST_WAKE_COMMAND) return this.hostWake.perform(input, active);
    if (QUIT_HOST_COMMANDS.includes(command)) {
      if (!this.quitHost) throw new Error('quit_host_unavailable');
      return this.quitHost.request(command, input);
    }
    if (command === 'desktop_clipboard_image') return readClipboardImage(this.window, this.electron.clipboard, input, active);
    if (UPDATE_COMMANDS.includes(command)) {
      if (this.migration && !this.migration.ready && ['github_update_install', 'restart_client'].includes(command)) throw new Error('migration_not_complete');
      if (!this.updates) throw new Error('github_update_configuration');
      return this.updates.request(command, input, active);
    }
    if (MIGRATION_COMMANDS.includes(command)) {
      if (!this.migration) throw new Error('migration_service_unavailable');
      return this.migration.request(command, input, active);
    }
    if (FILE_COMMANDS.includes(command)) return this.files.request(command, input, active);
    if (NOTIFICATION_COMMANDS.includes(command)) return this.notifications.request(command, input);
    if (command === 'capture_screenshot') return captureScreenshot(this.window, this.addon, input, active, this.platform);
    if (BROWSER_COMMANDS.includes(command)) {
      // Workbench pages and their scoped sessions start only after the existing
      // migration gate, so no new store is written before imported data exists.
      if (this.migration && !this.migration.ready) throw new Error('migration_not_complete');
      return this.browser.request(command, input, active);
    }
    if (command.startsWith('screen_')) {
      if (this.migration && !this.migration.ready) throw new Error('migration_not_complete');
      if (command === 'screen_service_status') { empty.parse(input); return this.screenService?.status() ?? { supported: false }; }
      if (command === 'screen_service_retry') { empty.parse(input); if (!this.screenService) throw new Error('screen_service_unavailable'); return this.screenService.retry(); }
      if (command === 'screen_service_permission') { const { kind } = z.object({ kind: z.enum(['capture', 'accessibility', 'input-monitoring']) }).strict().parse(input); if (!this.screenService) throw new Error('screen_service_unavailable'); return this.screenService.permission(kind); }
      if (command === 'screen_service_stop') { const { sessionId } = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional() }).strict().parse(input); if (!this.screenService) throw new Error('screen_service_unavailable'); return this.screenService.stop(sessionId); }
      if (command === 'screen_viewer_open') {
        const epoch = this.screenEpoch;
        const { ScreenViewers } = await import('./screen-viewer.mjs');
        if (!active() || epoch !== this.screenEpoch) throw new Error('native_document_retired');
        this.screenViewers ??= new ScreenViewers(this.window, this.electron, { addon: this.addon, platform: this.platform });
        return this.screenViewers.open(input, () => active() && epoch === this.screenEpoch);
      }
      if (command === 'screen_viewer_close') { const { sessionId } = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }).strict().parse(input); this.screenViewers?.close(sessionId); return null; }
      if (command === 'screen_viewer_visibility') { const { sessionId, visible } = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), visible: z.boolean() }).strict().parse(input); this.screenViewers?.visibility(sessionId, visible); return null; }
      if (command === 'screen_viewer_shortcut_status') {
        empty.parse(input);
        return this.#viewerShortcutStatus();
      }
      if (command === 'screen_viewer_shortcut_permission') {
        const { kind } = z.object({ kind: z.enum(['accessibility', 'input-monitoring']) }).strict().parse(input);
        if (this.platform !== 'darwin') throw new Error('screen_permission_invalid');
        const before = this.#viewerShortcutStatus();
        const granted = kind === 'accessibility' ? before.accessibility : before.inputMonitoring;
        let requested = false, requestError;
        if (!granted) {
          requested = true;
          try {
            if (kind === 'accessibility') this.electron.systemPreferences?.isTrustedAccessibilityClient?.(true);
            else this.addon?.screenMonitorAccess?.(true);
          } catch { requestError = 'screen_permission_request_failed'; }
        }
        const pane = kind === 'accessibility' ? 'Privacy_Accessibility' : 'Privacy_ListenEvent';
        try { await this.electron.shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`); }
        catch { throw new Error('screen_permission_settings_failed'); }
        return { ...this.#viewerShortcutStatus(), requested, opened: true, ...(requestError ? { requestError } : {}) };
      }
    }
    const schema = schemas[command];
    if (!schema) throw new Error('unknown_desktop_command');
    const checked = schema.safeParse(input);
    if (!checked.success) throw new Error('invalid_desktop_args');
    const args = checked.data, w = this.window, { screen, app, shell, Menu } = this.electron;
    switch (command) {
      case DESKTOP_MEMORY_PRESSURE: return readMemoryPressure();
      case 'desktop_window_caption':
        if (this.platform === 'win32') w.setTitleBarOverlay({
          symbolColor: args.dark ? '#f2f2f2' : '#252525', height: args.compact ? 32 : WINDOWS_CAPTION_HEIGHT,
        });
        return null;
      case 'desktop_window_read': {
        const bounds = w.getBounds(), inner = w.getContentBounds(), display = screen.getDisplayMatching(bounds);
        const scale = display.scaleFactor; this.scale = scale;
        const work = display.workArea;
        return { x: bounds.x * scale, y: bounds.y * scale, width: inner.width * scale, height: inner.height * scale,
          outerWidth: bounds.width * scale, outerHeight: bounds.height * scale, scale,
          maximized: w.isMaximized(), fullscreen: w.isFullScreen(), focused: w.isFocused(), resizable: w.isResizable(), visible: w.isVisible(), minimized: w.isMinimized(),
          fullscreenTransitioning: this.platform === 'darwin' && w.isFullScreen() !== this.settledFullscreen,
          work: { x: work.x * scale, y: work.y * scale, width: work.width * scale, height: work.height * scale } };
      }
      case 'desktop_window_side_minimum': {
        if (args.width === null) { this.restoreSideMinimum(); return null; }
        const bounds = w.getBounds(), content = w.getContentBounds(), display = screen.getDisplayMatching(bounds);
        this.sideMinimum ??= w.getMinimumSize();
        const width = Math.min(display.workArea.width, Math.max(this.sideMinimum[0], Math.round(args.width / display.scaleFactor) + bounds.width - content.width));
        w.setMinimumSize(width, this.sideMinimum[1]); return null;
      }
      case 'desktop_window_size': w.setContentSize(Math.round(args.width / this.scale), Math.round(args.height / this.scale)); return null;
      case 'desktop_window_position': w.setPosition(Math.round(args.x / this.scale), Math.round(args.y / this.scale)); return null;
      case 'desktop_window_fullscreen': w.setFullScreen(args.enabled); return null;
      case 'desktop_window_focus': if (w.isFocused()) w.webContents.focus(); return null;
      case 'desktop_context_menu': {
        this.menu?.closePopup(w);
        const menu = Menu.buildFromTemplate(args.items.map(item => item.item === 'Separator' ? { type: 'separator' } : { role: menus[item.item], ...(item.text ? { label: item.text } : {}) }));
        this.menu = menu;
        try { await new Promise(resolve => menu.popup({ window: w, x: Math.round(args.point.x), y: Math.round(args.point.y), callback: resolve })); }
        finally { if (this.menu === menu) this.menu = undefined; }
        return null;
      }
      case 'desktop_open_url': {
        const url = externalURL(args.url);
        try { await shell.openExternal(url); }
        catch {
          if (active() && !w.isDestroyed()) await this.electron.dialog.showMessageBox(w, { type: 'error', title: 'TaroBird',
            message: pickElectronCopy(resolveElectronLocale({ app }), {
              zh: '无法在浏览器中打开链接，请复制链接后重试。',
              en: 'Could not open this link in your browser. Copy the link and try again.',
              ja: 'ブラウザでこのリンクを開けませんでした。リンクをコピーしてもう一度お試しください。',
            }) });
          throw new Error('external_open_failed');
        }
        return null;
      }
      case 'desktop_launch_links': return this.launchLinks();
      case 'desktop_autostart_get': return this.autostart ? this.autostart.get() : false;
      case 'desktop_autostart_set':
        if (!this.autostart) throw new Error('autostart_requires_installed_app');
        await this.autostart.set(args.enabled); return null;
      case 'desktop_set_global_shortcut':
        if (!this.setGlobalShortcut) throw new Error('global_shortcut_unavailable');
        return this.setGlobalShortcut(args.action, args.accelerator);
      case 'desktop_tray_activity': {
        if (this.platform !== 'win32' || !this.trayActivityChanged) throw new Error('desktop_tray_activity_unavailable');
        if (this.migration && !this.migration.ready) throw new Error('migration_not_complete');
        const keys = new Set(args.rows.map(row => `${row.hostId}:${row.conversationId}`));
        if (keys.size !== args.rows.length || args.more && args.rows.length !== 64) throw new Error('invalid_desktop_args');
        this.trayActivityChanged(w, args, active);
        return null;
      }
      case 'unread_count':
        if (this.platform === 'win32') {
          this.unreadBadge ??= windowsUnreadBadge(this.electron.nativeImage);
          const loc = resolveElectronLocale({ app });
          const description = args.count ? pickElectronCopy(loc, {
            zh: `${args.count} 条未读消息`,
            en: `${args.count} unread messages`,
            ja: `${args.count} 件の未読メッセージ`,
          }) : '';
          const overlay = [this.unreadBadge(args.count), description];
          w.setOverlayIcon(...overlay);
          this.unreadOverlay = overlay;
        } else app.setBadgeCount(args.count);
        this.badgeChanged(args.count); return null;
      case 'desktop_notification_settings':
        if (this.platform === 'darwin') {
          if (await shell.openPath('/System/Applications/System Settings.app')) throw new Error('notification_settings_unavailable');
        } else if (this.platform === 'win32') await shell.openExternal('ms-settings:notifications');
        else throw new Error('notification_settings_unavailable');
        return null;
      case 'desktop_network_settings':
        if (this.platform === 'win32') await shell.openExternal('ms-settings:network-status');
        else throw new Error('network_settings_unavailable');
        return null;
      default: throw new Error('unknown_desktop_command');
    }
  }
  #viewerShortcutStatus() {
    const supported = Boolean(this.addon?.screenShortcutCaptureStart && this.addon?.screenShortcutCaptureNext);
    let nativeStatus;
    try { nativeStatus = this.addon?.screenShortcutCaptureStatus?.(); } catch {}
    const active = typeof nativeStatus?.active === 'boolean'
      ? nativeStatus.active
      : Boolean(this.screenViewers?.shortcutActive);
    if (this.platform === 'win32') {
      return { supported, platform: 'win32', permission: supported ? 'not-required' : 'unsupported', accessibility: true, inputMonitoring: true, active };
    }
    if (this.platform === 'darwin') {
      let accessibility = false, inputMonitoring = false;
      try { accessibility = this.electron.systemPreferences?.isTrustedAccessibilityClient?.(false) === true; } catch {}
      try { inputMonitoring = this.addon?.screenMonitorAccess?.(false) === true; } catch {}
      return { supported, platform: 'darwin', permission: !supported ? 'unsupported' : accessibility && inputMonitoring ? 'granted' : 'missing', accessibility, inputMonitoring, active };
    }
    return { supported: false, platform: this.platform, permission: 'unsupported', accessibility: false, inputMonitoring: false, active: false };
  }
  restoreSideMinimum() {
    if (!this.sideMinimum) return;
    if (!this.window.isDestroyed()) this.window.setMinimumSize(...this.sideMinimum);
    this.sideMinimum = undefined;
  }
  retireScreen() { this.screenEpoch++; this.screenViewers?.retire(); }
  retire() { this.trayActivityChanged?.(this.window); this.restoreSideMinimum(); this.retireScreen(); this.menu?.closePopup(this.window); this.menu = undefined; this.files.retire(); this.notifications.retire(); this.migration?.retire(); this.browser.retire(); }
  dispose() { this.retire(); this.browser.dispose(); this.notifications.dispose(); for (const stop of this.cleanups.splice(0)) stop(); }
  finishInstall(installed) {
    // A verified replacement can still report Host restart failure. Retain the
    // preflight in that case: the old bundle must not be used for another save.
    this.installPrepared = this.installPrepared && Boolean(installed || this.updater?.restartRequired || this.updater?.handoff);
    if (!this.installPrepared) this.quitCancelled();
  }
  async prepareQuit() {
    // Check the current renderer on every quit. Only individual editors that
    // remain saved and locked can reuse their pre-install preparation.
    if (!await this.browser.prepareQuit()) return false;
    return await prepareDesignQuit(this.window.webContents);
  }
  quitCancelled() { this.browser.quitCancelled(); cancelDesignQuit(this.window.webContents); }
}
