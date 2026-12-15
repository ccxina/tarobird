import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveElectronLocale, pickElectronCopy } from './locale.mjs';
import { DESKTOP_EVENT } from './contract.mjs';

const trayKinds = {
  direct: { zh: '对话', en: 'Chat', ja: '会話' },
  group: { zh: '群组', en: 'Group', ja: 'グループ' },
  topic: { zh: '话题', en: 'Topic', ja: 'トピック' },
};
const trayStates = {
  running: { zh: '运行中', en: 'Running', ja: '実行中' },
  question: { zh: '待回答', en: 'Waiting for an answer', ja: '回答待ち' },
  approval: { zh: '待批准', en: 'Waiting for approval', ja: '承認待ち' },
};
const trayTarget = ({ hostId, registrationId, conversationId }) => ({ hostId, registrationId, conversationId });

function validLinuxAppImagePath(value) {
  return typeof value === 'string' && path.posix.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value);
}

/** Probe session D-Bus for an active StatusNotifierWatcher host on Linux.
 * Electron's `new Tray()` uses Chromium's async StatusNotifier bridge and does
 * not throw when no tray host is running (vanilla GNOME, WSLg, Sway/Hyprland
 * without a bar). Fail closed whenever DBUS_SESSION_BUS_ADDRESS is unset or
 * the probe cannot confirm both a watcher owner and a registered host. */
export async function probeLinuxStatusNotifierHost(env = process.env, { exec = promisify(execFile), timeoutMs = 1500 } = {}) {
  if (typeof env?.DBUS_SESSION_BUS_ADDRESS !== 'string' || !env.DBUS_SESSION_BUS_ADDRESS.trim()) return false;
  const opts = { env, timeout: timeoutMs, maxBuffer: 16384 };
  const runProbe = async (cmd, args) => {
    try {
      const result = await exec(cmd, args, opts);
      return { ok: true, stdout: String(result?.stdout ?? '') };
    } catch (error) {
      return { ok: false, missing: error?.code === 'ENOENT' };
    }
  };
  const ownerGdbus = await runProbe('gdbus', [
    'call', '--session',
    '--dest', 'org.freedesktop.DBus',
    '--object-path', '/org/freedesktop/DBus',
    '--method', 'org.freedesktop.DBus.NameHasOwner',
    'org.kde.StatusNotifierWatcher',
  ]);
  if (ownerGdbus.ok) {
    if (!/^\(\s*true\s*,?\s*\)$/.test(ownerGdbus.stdout.trim())) return false;
    const hostGdbus = await runProbe('gdbus', [
      'call', '--session',
      '--dest', 'org.kde.StatusNotifierWatcher',
      '--object-path', '/StatusNotifierWatcher',
      '--method', 'org.freedesktop.DBus.Properties.Get',
      'org.kde.StatusNotifierWatcher',
      'IsStatusNotifierHostRegistered',
    ]);
    return hostGdbus.ok && /^\(\s*<\s*true\s*>\s*,?\s*\)$/.test(hostGdbus.stdout.trim());
  }
  if (!ownerGdbus.missing) return false;
  const ownerDbusSend = await runProbe('dbus-send', [
    '--session', '--print-reply=literal',
    '--dest=org.freedesktop.DBus',
    '/org/freedesktop/DBus',
    'org.freedesktop.DBus.NameHasOwner',
    'string:org.kde.StatusNotifierWatcher',
  ]);
  if (!ownerDbusSend.ok || !/\bboolean\s+true\b/.test(ownerDbusSend.stdout)) return false;
  const hostDbusSend = await runProbe('dbus-send', [
    '--session', '--print-reply=literal',
    '--dest=org.kde.StatusNotifierWatcher',
    '/StatusNotifierWatcher',
    'org.freedesktop.DBus.Properties.Get',
    'string:org.kde.StatusNotifierWatcher',
    'string:IsStatusNotifierHostRegistered',
  ]);
  return hostDbusSend.ok && /\bboolean\s+true\b/.test(hostDbusSend.stdout);
}

/** Application lifetime is independent of its visible window and the Host.
 * Closing hides the main window; quitting retires the desktop bridge while the
 * canonical detached Host follows its existing service lifecycle. */
export function installDesktopLifecycle(electron, { createWindow, addon, icon, production = false, platform = process.platform, env = process.env, probeLinuxTrayHost = probeLinuxStatusNotifierHost, updating = () => false, prepareQuit, quitCancelled = () => {}, stopSharing = () => {}, hostQuit }) {
  const { app, Menu, Tray, nativeImage, globalShortcut, dialog, powerMonitor } = electron;
  // Register before ready: cold-start notification activation must not be lost.
  addon?.initializeNotifications();
  let window, creating, tray, linuxTrayHostAvailable = false, quitting = false, registered = false, restarting = false, prepared = false, preparing, sharing = [], emergency = false;
  let trayActivity, sessionLocked = false;
  // Local Host at Quit (#814): asked once per quit attempt, before anything is
  // prepared or torn down; the Host is stopped only after every other step
  // that can still cancel this quit has agreed.
  let hostDecision, deciding, hostStopped = false, stoppingHost, sessionEnding = false, closingWindow = false;
  let approvedWindow, guardedContents;
  // Between the last draft check and native close, the Host may already be
  // stopping. Do not admit a new keystroke or mouse edit during that gap.
  const preventLateInput = event => event.preventDefault();
  const releaseInput = () => {
    if (guardedContents && !guardedContents.isDestroyed?.()) {
      guardedContents.off('before-input-event', preventLateInput);
      guardedContents.off('before-mouse-event', preventLateInput);
    }
    guardedContents = undefined;
  };
  const confirmDiscard = window => {
    const loc = resolveElectronLocale({ app });
    const result = dialog.showMessageBoxSync(window, { type: 'question', title: 'TaroBird',
      message: pickElectronCopy(loc, {
        zh: '仍有内容尚未保存完成。确定退出吗？',
        en: 'Some work is still being saved. Quit anyway?',
        ja: 'まだ保存されていない作業があります。終了しますか？',
      }),
      buttons: pickElectronCopy(loc, {
        zh: ['继续使用', '退出'],
        en: ['Keep open', 'Quit'],
        ja: ['開いたままにする', '終了'],
      }), defaultId: 0, cancelId: 0 });
    return result === 1;
  };
  // Ask the main document before stopping a Host. The actual native unload
  // guard still handles changes made after a clean preflight.
  const allowHostStop = async () => {
    const current = window;
    if (!current || current.isDestroyed() || !current.webContents.executeJavaScript) return true;
    guardedContents = current.webContents;
    guardedContents.on('before-input-event', preventLateInput);
    guardedContents.on('before-mouse-event', preventLateInput);
    let timeout;
    try {
      const clean = await Promise.race([
        current.webContents.executeJavaScript('window.dispatchEvent(new Event("beforeunload", { cancelable: true }))'),
        new Promise(resolve => { timeout = setTimeout(() => resolve(false), 5000); }),
      ]);
      if (current !== window || current.isDestroyed() || updating()) return false;
      if (clean === true) return true;
      if (!confirmDiscard(current)) return false;
      approvedWindow = current;
      return true;
    } finally { clearTimeout(timeout); }
  };
  const cancelQuit = () => { releaseInput(); approvedWindow = undefined; quitting = false; restarting = false; prepared = false; hostDecision = undefined; hostStopped = false; closingWindow = false; quitCancelled(); };
  const STOP_SHORTCUT = 'Control+Alt+Command+Escape';
  let currentShowShortcut = 'CommandOrControl+Shift+T';
  const trayAllowed = platform !== 'linux' || !/^(1|true|yes|on)$/i.test(String(env?.TAROBIRD_NO_TRAY ?? '').trim());
  const canCloseToTray = () => platform !== 'linux' || (trayAllowed && linuxTrayHostAvailable && Boolean(tray));
  const links = [];
  // Phase 1: tarobird:// and pairing links are registered on Linux only.
  const linkSchemes = platform === 'linux' ? ['tarocub:', 'tarobird:'] : ['tarocub:'];
  const linkHosts = platform === 'linux' ? ['conversation', 'notification', 'pair'] : ['conversation', 'notification'];
  const remember = raw => {
    if (typeof raw !== 'string' || raw.length > 8192) return;
    let url; try { url = new URL(raw); } catch { return; }
    if (!linkSchemes.includes(url.protocol) || !linkHosts.includes(url.hostname)) return;
    if (url.hostname !== 'pair' && raw.length > 2048) return;
    if (url.hostname === 'notification') { addon?.notificationActivationArgs([process.execPath, raw]); return; }
    links.push(raw); if (links.length > 16) links.shift();
    if (window && !window.isDestroyed()) window.webContents.send('tarobot:desktop-event:v1', { name: 'deep-link', payload: [raw] });
  };
  const show = async () => {
    if (window?.isDestroyed()) window = undefined;
    if (!window) {
      if (!creating) creating = createWindow({
        launchLinks: () => links.splice(0),
        badgeChanged: count => tray?.setToolTip(count ? `TaroBird · ${count} unread` : 'TaroBird'),
        reveal: () => show(),
        ...(platform === 'win32' ? { trayActivityChanged: setTrayActivity } : {}),
      })
        .then(value => {
          window = value;
          if (trayActivity?.source === value && trayActivity.rows.length) trayMenu();
          window.on('close', event => {
            if (quitting) return;
            if (canCloseToTray()) { event.preventDefault(); window.hide(); return; }
            // On Linux without an available tray/AppIndicator, closing the main
            // window must quit through before-quit rather than stranding a hidden window.
            // It is still a window close: it never asks about the local Host.
            event.preventDefault();
            closingWindow = true;
            app.quit();
          });
          // Windows session end: before-quit is not emitted then, but never
          // let a later quit in this ending session ask about the Host.
          for (const name of ['query-session-end', 'session-end']) window.on(name, () => { sessionEnding = true; });
          window.webContents.on('will-prevent-unload', event => {
            if ((quitting && approvedWindow === value) || confirmDiscard(value)) event.preventDefault();
            else cancelQuit();
          });
          return value;
        }).finally(() => { creating = undefined; });
      await creating;
    }
    if (window.isMinimized()) window.restore(); window.show(); window.focus();
  };
  const openTrayConversation = async (source, active, target) => {
    const current = () => !quitting && !sessionLocked && window === source && !source.isDestroyed() && active()
      && trayActivity?.rows.some(row => row.hostId === target.hostId && row.registrationId === target.registrationId && row.conversationId === target.conversationId);
    if (!current()) return;
    await show();
    if (current()) source.webContents.send(DESKTOP_EVENT, { name: 'tray-conversation', payload: target });
  };
  /** Keep screen-sharing controls first, with activity rows on Windows. */
  const trayMenu = () => {
    if (!tray) return;
    const loc = resolveElectronLocale({ app });
    const shared = sharing.length ? [
      ...sharing.map(item => ({ enabled: false, label: pickElectronCopy(loc, item.audio ? {
        zh: `正在共享屏幕和声音：${item.deviceName}${item.controlling ? '（控制中）' : '（查看中）'}`,
        en: `Sharing screen & sound with ${item.deviceName}${item.controlling ? ' (controlling)' : ' (viewing)'}`,
        ja: `画面と音声を共有中：${item.deviceName}${item.controlling ? '（操作中）' : '（表示中）'}`,
      } : {
        zh: `正在共享屏幕：${item.deviceName}${item.controlling ? '（控制中）' : '（查看中）'}`,
        en: `Sharing screen with ${item.deviceName}${item.controlling ? ' (controlling)' : ' (viewing)'}`,
        ja: `画面を共有中：${item.deviceName}${item.controlling ? '（操作中）' : '（表示中）'}`,
      }) })),
      { label: pickElectronCopy(loc, { zh: '停止共享屏幕', en: 'Stop screen sharing', ja: '画面共有を停止' }), accelerator: STOP_SHORTCUT, click: () => stopSharing() }, { type: 'separator' },
    ] : [];
    const activity = !sessionLocked && trayActivity?.source === window && trayActivity?.active() ? trayActivity : undefined;
    const working = activity?.rows.length ? [
      { enabled: false, label: pickElectronCopy(loc, { zh: '工作中', en: 'Working', ja: '作業中' }) },
      ...activity.rows.map(row => {
        const target = trayTarget(row);
        const label = [
          row.botName || 'Bot', row.hostName, `${pickElectronCopy(loc, trayKinds[row.kind])} ${row.number}`, pickElectronCopy(loc, trayStates[row.state]),
        ].join(' · ').replaceAll('&', '&&');
        return { label, click: () => { void openTrayConversation(activity.source, activity.active, target).catch(() => {}); } };
      }),
      ...(activity.more ? [{ enabled: false, label: pickElectronCopy(loc, { zh: `另有 ${activity.more} 项`, en: `${activity.more} more`, ja: `ほか ${activity.more} 件` }) }] : []),
      { type: 'separator' },
    ] : [];
    tray.setContextMenu(Menu.buildFromTemplate([
      ...shared,
      ...working,
      { label: pickElectronCopy(loc, { zh: '打开 TaroBird', en: 'Open TaroBird', ja: 'TaroBird を開く' }), click: () => void show() },
      { type: 'separator' },
      { role: 'quit', label: pickElectronCopy(loc, { zh: '退出', en: 'Quit', ja: '終了' }) },
    ]));
  };
  const setTrayActivity = (source, snapshot, active) => {
    if (platform !== 'win32' || (window && window !== source)) return;
    const previous = trayActivity;
    const key = snapshot?.rows.length ? JSON.stringify(snapshot) : undefined;
    if (key === previous?.key) return;
    trayActivity = key ? { ...snapshot, source, active, key } : undefined;
    if (window === source && !sessionLocked) trayMenu();
  };
  const setSessionLocked = locked => {
    if (sessionLocked === locked) return;
    sessionLocked = locked;
    if (trayActivity?.rows.length) trayMenu();
  };
  const sharingTooltip = () => {
    const loc = resolveElectronLocale({ app });
    const anyAudio = sharing.some(item => item.audio);
    tray?.setToolTip(sharing.length ? pickElectronCopy(loc, anyAudio ? {
      zh: 'TaroBird · 正在共享屏幕和声音',
      en: 'TaroBird · sharing screen & sound',
      ja: 'TaroBird · 画面と音声を共有中',
    } : {
      zh: 'TaroBird · 正在共享屏幕',
      en: 'TaroBird · sharing screen',
      ja: 'TaroBird · 画面を共有中',
    }) : 'TaroBird');
  };
  /** The emergency stop shortcut exists only while this Mac is being shared. */
  const setSharing = items => {
    sharing = Array.isArray(items) ? items.slice(0, 4) : [];
    if (sharing.length && !emergency) emergency = globalShortcut.register(STOP_SHORTCUT, () => stopSharing());
    else if (!sharing.length && emergency) { globalShortcut.unregister(STOP_SHORTCUT); emergency = false; }
    trayMenu();
    sharingTooltip();
  };
  const handleArgs = args => { for (const arg of args.slice(1)) remember(arg); };
  app.on('open-url', (event, url) => { event.preventDefault(); remember(url); if (app.isReady()) void show(); });
  app.on('second-instance', (_event, argv) => { handleArgs(argv); void show(); });
  app.on('activate', () => { if (app.isReady()) void show(); });
  app.on('before-quit', event => {
    if (updating()) {
      event.preventDefault();
      if (guardedContents) cancelQuit();
      else { quitting = false; restarting = false; hostDecision = undefined; closingWindow = false; }
      void show();
      void dialog.showMessageBox(window, { type: 'info', title: 'TaroBird', message: pickElectronCopy(resolveElectronLocale({ app }), {
        zh: '正在更新 TaroBird。请等待完成；下载或等待任务时，可以在“应用更新”中取消。',
        en: 'An update is in progress. Wait for it to finish, or cancel it in App updates while downloading or waiting for tasks.',
        ja: 'TaroBird をアップデート中です。完了するまでお待ちください。ダウンロード中またはタスク待機中は「アプリのアップデート」からキャンセルできます。',
      }) });
      return;
    }
    // The local Host question comes first: nothing has been prepared or torn
    // down yet, so Cancel leaves everything as it was. Restart/update
    // relaunches, OS session end and a trayless Linux window close never ask.
    if (hostQuit && hostDecision === undefined) {
      if (restarting || sessionEnding || closingWindow || hostQuit.skip?.()) hostDecision = 'app';
      else {
        event.preventDefault();
        deciding ??= Promise.resolve().then(() => hostQuit.decide(window)).catch(() => 'app').then(choice => {
          deciding = undefined;
          if (choice === 'cancel') { cancelQuit(); return; }
          hostDecision = choice === 'stop' ? 'stop' : 'app';
          app.quit();
        });
        return;
      }
    }
    // Workbench pages answer beforeunload before any window closes. A page the
    // person keeps open cancels this quit; nothing else is torn down yet.
    if (prepareQuit && !prepared) {
      event.preventDefault();
      preparing ??= Promise.resolve().then(prepareQuit).catch(() => false).then(ready => {
        preparing = undefined;
        if (ready === true) { prepared = true; app.quit(); } else cancelQuit();
      });
      return;
    }
    // Last step that can still cancel: a failed stop keeps the App open.
    if (hostDecision === 'stop' && !hostStopped) {
      event.preventDefault();
      stoppingHost ??= allowHostStop().then(allowed => allowed && hostQuit.stop(window)).catch(() => false).then(stopped => {
        stoppingHost = undefined;
        if (stopped === true) { hostStopped = true; app.quit(); } else cancelQuit();
      });
      return;
    }
    quitting = true;
  });
  // macOS/Linux logout, restart or shutdown: never hold the session on a
  // Host question (Windows does not emit before-quit then; see session-end).
  if (platform !== 'win32') { try { powerMonitor?.on?.('shutdown', () => { sessionEnding = true; }); } catch { /* unavailable */ } }
  app.on('window-all-closed', () => {
    if (platform === 'linux' && !canCloseToTray()) app.quit();
  });
  app.on('will-quit', () => {
    releaseInput();
    if (restarting) {
      if (platform === 'linux' && validLinuxAppImagePath(env?.APPIMAGE)) {
        app.relaunch({ execPath: env.APPIMAGE, args: [] });
      } else {
        app.relaunch();
      }
    }
    // A rejected second instance can quit before ready, when shortcut APIs throw.
    if (app.isReady()) globalShortcut.unregisterAll();
    tray?.destroy();
  });
  handleArgs(process.argv);
  const start = async () => {
    if (platform === 'win32') {
      powerMonitor?.on('lock-screen', () => setSessionLocked(true));
      powerMonitor?.on('unlock-screen', () => setSessionLocked(false));
    }
    linuxTrayHostAvailable = platform !== 'linux';
    if (icon && Tray && nativeImage && trayAllowed) {
      const hostReady = platform !== 'linux' || await Promise.resolve().then(() => probeLinuxTrayHost(env)).catch(() => false);
      linuxTrayHostAvailable = Boolean(hostReady);
      if (hostReady) {
        try {
          const size = platform === 'darwin' ? 22 : 18;
          const image = nativeImage.createFromPath(icon).resize({ width: size, height: size });
          if (!image.isEmpty()) {
            if (platform === 'darwin') image.setTemplateImage(true);
            tray = new Tray(image); sharingTooltip();
            trayMenu();
            tray.on('click', () => void show());
          }
        } catch {
          try { tray?.destroy?.(); } catch { /* ignore */ }
          tray = undefined;
        }
      }
    }
    const loc = resolveElectronLocale({ app });
    const item = (role, labels) => ({ role, label: pickElectronCopy(loc, labels) });
    // Windows and Linux generated role menus use English labels even when our
    // File and View menus are Chinese or Japanese. Explicit labels retain native shortcuts.
    Menu.setApplicationMenu(Menu.buildFromTemplate(platform === 'win32' || platform === 'linux' ? [
      { label: pickElectronCopy(loc, { zh: '文件', en: 'File', ja: 'ファイル' }), submenu: [
        item('close', { zh: '关闭窗口', en: 'Close window', ja: 'ウィンドウを閉じる' }),
        ...(platform === 'linux' ? [{ type: 'separator' }, item('quit', { zh: '退出', en: 'Quit', ja: '終了' })] : []),
      ] },
      { label: pickElectronCopy(loc, { zh: '编辑', en: 'Edit', ja: '編集' }), submenu: [
        item('undo', { zh: '撤销', en: 'Undo', ja: '元に戻す' }),
        item('redo', { zh: '重做', en: 'Redo', ja: 'やり直す' }),
        { type: 'separator' },
        item('cut', { zh: '剪切', en: 'Cut', ja: '切り取り' }),
        item('copy', { zh: '复制', en: 'Copy', ja: 'コピー' }),
        item('paste', { zh: '粘贴', en: 'Paste', ja: '貼り付け' }),
        item('pasteAndMatchStyle', { zh: '粘贴并匹配样式', en: 'Paste and match style', ja: 'スタイルを合わせて貼り付け' }),
        item('delete', { zh: '删除', en: 'Delete', ja: '削除' }),
        { type: 'separator' },
        item('selectAll', { zh: '全选', en: 'Select all', ja: 'すべて選択' }),
      ] },
      { label: pickElectronCopy(loc, { zh: '视图', en: 'View', ja: '表示' }), submenu: [item('togglefullscreen', { zh: '切换全屏', en: 'Toggle full screen', ja: 'フルスクリーンの切り替え' })] },
      { label: pickElectronCopy(loc, { zh: '窗口', en: 'Window', ja: 'ウィンドウ' }), submenu: [
        item('minimize', { zh: '最小化', en: 'Minimize', ja: '最小化' }),
        item('close', { zh: '关闭窗口', en: 'Close window', ja: 'ウィンドウを閉じる' }),
      ] },
    ] : [
      ...(platform === 'darwin' ? [{ role: 'appMenu' }] : []),
      { label: pickElectronCopy(loc, { zh: '文件', en: 'File', ja: 'ファイル' }), submenu: [{ role: 'close' }] },
      { role: 'editMenu' },
      { label: pickElectronCopy(loc, { zh: '视图', en: 'View', ja: '表示' }), submenu: [{ role: 'togglefullscreen' }] },
      { role: 'windowMenu' },
    ]));
    if (production) {
      if (platform === 'linux') {
        for (const scheme of ['tarocub', 'tarobird']) {
          try { app.setAsDefaultProtocolClient(scheme); } catch { /* minimal Linux environments may lack xdg-settings */ }
        }
      } else app.setAsDefaultProtocolClient('tarocub');
      try { registered = Boolean(globalShortcut.register(currentShowShortcut, () => void show())); } catch { registered = false; }
    }
    await show();
    return { window, shortcutRegistered: registered, trayAvailable: Boolean(tray) && (platform !== 'linux' || linuxTrayHostAvailable) };
  };
  /** Rebind the global show-window shortcut without dropping the previous
   * binding when OS registration fails or the accelerator collides with
   * the screen-sharing emergency stop shortcut. */
  const setGlobalShortcut = (action, accelerator) => {
    if (action !== 'show_app' || typeof accelerator !== 'string' || !accelerator.trim() || accelerator.length > 80) {
      throw new Error('invalid_shortcut');
    }
    const next = accelerator.trim();
    if (next === STOP_SHORTCUT || next === 'CommandOrControl+Control+Alt+Escape') throw new Error('shortcut_reserved');
    if (next === currentShowShortcut && registered) {
      return { ok: true, registered: true, accelerator: currentShowShortcut };
    }
    if (!app.isReady() || !globalShortcut?.register) {
      currentShowShortcut = next;
      return { ok: true, registered: false, accelerator: null };
    }
    let nextOk = false;
    try {
      nextOk = Boolean(globalShortcut.register(next, () => void show()));
    } catch {
      nextOk = false;
    }
    if (!nextOk) {
      return { ok: false, registered, accelerator: registered ? currentShowShortcut : null };
    }
    const previous = currentShowShortcut;
    const wasRegistered = registered;
    currentShowShortcut = next;
    registered = true;
    if (wasRegistered && previous !== next) {
      try { globalShortcut.unregister(previous); } catch {}
    }
    return { ok: true, registered: true, accelerator: currentShowShortcut };
  };
  return { start, show, handleArgs, setSharing, setGlobalShortcut, restart: () => { restarting = true; app.quit(); }, get quitting() { return quitting; }, get window() { return window; } };
}
