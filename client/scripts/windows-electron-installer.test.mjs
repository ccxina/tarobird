// Fixture checks for the Windows Electron installer. Compiling with makensis
// and listing the payload proves structure only; installing, upgrading a Tauri
// install and uninstalling need real Windows acceptance.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildWindowsInstaller, DEFAULT_PLUGINS_DIR, defaultPluginsDir, findMakensis, HELPER_BINARY, MAIN_BINARY, NSIS_TAURI_UTILS, planWindowsInstaller, setupNsisPlugins, TEMPLATE_DIR } from './windows-electron-installer.mjs';

const client = fileURLToPath(new URL('..', import.meta.url));
const tool = name => ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].map(dir => path.join(dir, name)).find(existsSync);
const makensis = tool('makensis'), sevenZip = tool('7zz') ?? tool('7z');
const pluginsDir = process.env.TAROBOT_NSIS_PLUGINS_DIR ?? DEFAULT_PLUGINS_DIR;
let root, helper;

async function packaged(name, { host = 'resources/host', extra = {} } = {}) {
  const dir = path.join(root, name, 'TaroBird-win32-x64');
  const files = {
    [MAIN_BINARY]: 'MZ electron', 'ffmpeg.dll': 'MZ', 'resources.pak': 'pak', 'locales/zh-CN.pak': 'pak',
    'resources/app.asar': 'asar', 'resources/native/tarobot-desktop-updater.exe': 'MZ', 'resources/native/update-config.json': '{}',
    'resources/native/tarobot-desktop-native.node': 'MZ', 'resources/native/tarobot-migration-exporter.exe': 'MZ', [`${host}/node.exe`]: 'MZ node', [`${host}/dist/src/index.js`]: '// host',
    'resources/app.asar.unpacked/a file.txt': 'x', ...extra,
  };
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), body);
  }
  return dir;
}

before(async () => {
  const base = process.env.TAROBOT_UPDATER_LAB_ROOT;
  assert.ok(base?.includes('.noindex'), 'TAROBOT_UPDATER_LAB_ROOT must point inside a .noindex lab directory');
  await mkdir(base, { recursive: true });
  root = await mkdtemp(path.join(base, 'nsis-'));
  helper = process.env.TAROBOT_WINDOWS_HELPER;
  if (!helper) { helper = path.join(root, 'helper.exe'); await writeFile(helper, 'MZ fixture helper'); }
});
after(async () => { if (root && !process.env.TAROBOT_UPDATER_LAB_KEEP) await rm(root, { recursive: true, force: true }); });

test('fixed identity equals the Tauri installer that existing users have', async () => {
  const nsi = await readFile(path.join(TEMPLATE_DIR, 'installer.nsi'), 'utf8');
  const tauri = JSON.parse(await readFile(path.join(client, 'src-tauri/tauri.conf.json'), 'utf8'));
  const windows = JSON.parse(await readFile(path.join(client, 'src-tauri/tauri.windows.conf.json'), 'utf8'));
  const cargo = await readFile(path.join(client, 'src-tauri/Cargo.toml'), 'utf8');
  const define = name => nsi.match(new RegExp(`^!define ${name} "([^"]*)"`, 'm'))?.[1];
  assert.equal(define('PRODUCTNAME'), 'TaroBot', 'installation namespace remains compatible');
  assert.equal(define('DISPLAYNAME'), tauri.productName);
  assert.match(nsi, /StrCpy \$INSTDIR "\$LOCALAPPDATA\\\$\{DISPLAYNAME\}"/);
  assert.doesNotMatch(nsi, /StrCpy \$INSTDIR "\$(?:LOCALAPPDATA|PROGRAMFILES64?)\\\$\{PRODUCTNAME\}"/);
  assert.match(nsi, /CreateShortcut "\$DESKTOP\\\$\{DISPLAYNAME\}\.lnk"/);
  assert.match(nsi, /!macro TaroBirdUpdateLegacyShortcut DIRECTORY[\s\S]*?IsShortcutTarget[\s\S]*?SetShortcutTarget/);
  assert.equal(define('MANUFACTURER'), tauri.bundle.publisher);
  assert.equal(define('BUNDLEID'), tauri.identifier);
  assert.equal(define('MAINBINARYNAME'), cargo.match(/^name = "([^"]+)"/m)[1]);
  assert.equal(`${define('MAINBINARYNAME')}.exe`, MAIN_BINARY);
  assert.equal(define('INSTALLMODE'), windows.bundle.windows.nsis.installMode);
  assert.equal(define('UNINSTKEY'), 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCTNAME}');
  assert.equal(define('MANUPRODUCTKEY'), '${MANUKEY}\\${PRODUCTNAME}');
  assert.equal(define('INSTALLWEBVIEW2MODE'), 'skip');
  assert.deepEqual(tauri.plugins['deep-link'].desktop.schemes, ['tarocub']);
  assert.match(nsi, /WriteRegStr SHCTX "Software\\Classes\\tarocub\\shell\\open\\command"/);
  // Only the runtime placeholders of the "app running" messages remain.
  const code = nsi.split('\n').filter(line => !line.trim().startsWith(';')).join('\n');
  assert.doesNotMatch(code.replaceAll('"{{product_name}}"', ''), /\{\{/);
  for (const language of tauri.bundle.windows.nsis.languages) assert.match(nsi, new RegExp(`MUI_LANGUAGE "${language}"`));
  const hooks = await readFile(path.join(TEMPLATE_DIR, 'installer-hooks.nsh'), 'utf8');
  const original = await readFile(path.join(client, 'src-tauri/windows/installer-hooks.nsh'), 'utf8');
  for (const keep of ['!macro NSIS_HOOK_PREINSTALL', '!macro NSIS_HOOK_POSTINSTALL', '!macro NSIS_HOOK_PREUNINSTALL', '!macro NSIS_HOOK_POSTUNINSTALL',
    '--register-notification-shortcut', '--clear-notification-history', '--confirm-host-stopped', '--prepare-fresh-install', 'TaroBotRememberInstallation']) {
    assert.ok(original.includes(keep) && hooks.includes(keep), keep);
  }
});

test('plan installs every packaged file once, removes exactly those, and adds the helper', async () => {
  const appDir = await packaged('plan');
  const plan = await planWindowsInstaller({ appDir, helper, version: '1.2.3', outFile: path.join(root, 'plan.exe'), pluginsDir });
  assert.equal(plan.host, 'resources\\host');
  const targets = plan.resources.map(item => item.target);
  assert.ok(!targets.includes(MAIN_BINARY), 'the main binary comes from MAINBINARYSRCPATH');
  assert.ok(targets.includes(HELPER_BINARY) && targets.includes('resources\\native\\tarobot-desktop-updater.exe'));
  assert.equal(new Set(targets).size, targets.length);
  const installs = plan.includes.install.split('\n').filter(line => line.includes('File /a'));
  const deletes = plan.includes.uninstall.split('\n').filter(line => line.includes('Delete'));
  assert.equal(installs.length, targets.length); assert.equal(deletes.length, targets.length);
  assert.ok(plan.includes.install.includes('"/oname=resources\\app.asar.unpacked\\a file.txt"'));
  const removals = plan.includes.ancestors.split('\n').filter(Boolean).map(line => line.match(/\$INSTDIR\\(.*)"/)[1]);
  assert.ok(removals.indexOf('resources\\native') < removals.indexOf('resources'), 'children before parents');
  assert.equal(plan.defines.TB_VERSION, '1.2.3');
  assert.ok(Number(plan.defines.TB_ESTIMATED_SIZE) >= 1);
});

test('plan refuses packages the Tauri upgrade path could not own', async () => {
  const outFile = path.join(root, 'refused.exe');
  const refuse = async (name, options, pattern) => {
    const appDir = await packaged(name, options);
    await assert.rejects(planWindowsInstaller({ appDir, helper, version: '1.2.3', outFile, pluginsDir }), pattern);
    return appDir;
  };
  await refuse('both-hosts', { extra: { 'host/node.exe': 'MZ node', 'host/dist/src/index.js': '// old host' } }, /must not ship a top-level host/);
  const renamed = await packaged('renamed');
  await rm(path.join(renamed, MAIN_BINARY));
  await writeFile(path.join(renamed, 'TaroBot.exe'), 'MZ');
  await assert.rejects(planWindowsInstaller({ appDir: renamed, helper, version: '1.2.3', outFile, pluginsDir }), /tarocub-client\.exe/);
  await refuse('owned-name', { extra: { [HELPER_BINARY]: 'MZ' } }, /installer-owned/);
  await refuse('receipt', { extra: { 'tarocub-notification-shortcut.json': '{}' } }, /installer-owned/);
  await refuse('reserved', { extra: { 'resources/aux.txt': 'x' } }, /not valid on Windows/);
  await refuse('dollar', { extra: { 'resources/a $x.txt': 'x' } }, /not valid on Windows or in NSIS/);
  // Case-insensitive volumes (default APFS) cannot even hold the colliding pair.
  const probe = path.join(root, 'case-probe');
  await mkdir(probe, { recursive: true }); await writeFile(path.join(probe, 'A'), 'a'); await writeFile(path.join(probe, 'a'), 'b');
  if ((await readdir(probe)).length === 2) await refuse('case', { extra: { 'resources/A.txt': 'a', 'resources/a.TXT': 'b' } }, /collision/);
  const linked = await packaged('link');
  await symlink('/etc/hosts', path.join(linked, 'resources/link'));
  await assert.rejects(planWindowsInstaller({ appDir: linked, helper, version: '1.2.3', outFile, pluginsDir }), /Symbolic links/);
  const noexporter = await packaged('noexporter');
  await rm(path.join(noexporter, 'resources/native/tarobot-migration-exporter.exe'));
  await assert.rejects(planWindowsInstaller({ appDir: noexporter, helper, version: '1.2.3', outFile, pluginsDir }), /tarobot-migration-exporter/);
  const nohost = await packaged('nohost');
  await rm(path.join(nohost, 'resources/host'), { recursive: true });
  await assert.rejects(planWindowsInstaller({ appDir: nohost, helper, version: '1.2.3', outFile, pluginsDir }), /Host runtime/);
  for (const version of ['1.2', '1.2.3-beta', '100000.0.0']) {
    await assert.rejects(planWindowsInstaller({ appDir: renamed.replace('renamed', 'plan'), helper, version, outFile, pluginsDir }), /stable/);
  }
});

test('makensis compiles the installer; the payload holds the App, helper and recovery copy', { skip: !makensis && 'makensis not installed' }, async () => {
  const appDir = await packaged('build', { host: 'host' });
  const outFile = path.join(root, 'out', 'TaroBird_1.2.3_x64-setup.exe');
  const result = await buildWindowsInstaller({ appDir, helper, version: '1.2.3', outFile, pluginsDir }, { makensis, workDir: path.join(root, 'nsis-work') });
  assert.equal(result.host, 'host');
  assert.equal((await readFile(outFile)).subarray(0, 2).toString(), 'MZ');
  for (const forbidden of [/installer-diagnostics\.nsh/i, /installer-notes\.nsh/i, /installer-language\.nsh/i, /installer-hooks\.nsh/i, /utils\.nsh/i, /English\.nsh/i, /SimpChinese\.nsh/i, /Japanese\.nsh/i, /LangString/i, /function .* not referenced/i, /unknown variable\/constant/i, /warning 6000\b/i]) {
    assert.doesNotMatch(result.log, forbidden, `makensis emitted unexpected warning matching ${forbidden}:\n${result.log}`);
  }
  if (!sevenZip) return;
  const listing = execFileSync(sevenZip, ['l', '-ba', outFile]).toString();
  for (const entry of [MAIN_BINARY, HELPER_BINARY, 'resources\\app.asar', 'resources\\native\\tarobot-desktop-updater.exe', 'host\\node.exe', 'host\\dist\\src\\index.js', 'uninstall.exe']) {
    assert.ok(listing.replaceAll('/', '\\').includes(entry), `${entry} in payload`);
  }
  assert.match(listing, /tarobot-recovery\.exe/, 'the helper is also staged for recovery');
});

test('plugin directory and makensis resolve per platform', () => {
  assert.equal(defaultPluginsDir({ platform: 'darwin', env: {}, home: '/Users/a' }), '/Users/a/Library/Caches/tauri/NSIS/Plugins/x86-unicode/additional');
  assert.equal(defaultPluginsDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, home: 'C:\\Users\\a' }),
    'C:\\Users\\a\\AppData\\Local\\tauri\\NSIS\\Plugins\\x86-unicode\\additional');
  assert.equal(defaultPluginsDir({ platform: 'linux', env: {}, home: '/home/a' }), '/home/a/.cache/tauri/NSIS/Plugins/x86-unicode/additional');
  assert.equal(defaultPluginsDir({ platform: 'win32', env: { TAROBOT_NSIS_PLUGINS_DIR: 'D:\\nsis' } }), 'D:\\nsis');
  const programFiles = 'C:\\Program Files (x86)';
  assert.equal(findMakensis({ platform: 'win32', env: { 'ProgramFiles(x86)': programFiles }, exists: file => file === `${programFiles}\\NSIS\\makensis.exe` }), `${programFiles}\\NSIS\\makensis.exe`);
  assert.equal(findMakensis({ platform: 'win32', env: {}, exists: () => false }), 'makensis');
  assert.equal(findMakensis({ platform: 'darwin', env: { MAKENSIS: '/opt/nsis/makensis' } }), '/opt/nsis/makensis');
});

test('setup-nsis installs only the pinned plugin and never a mismatched or oversized download', async () => {
  const response = (bytes, length = bytes.length) => ({ ok: true, status: 200, headers: new Headers({ 'content-length': String(length) }), body: (async function* () { yield bytes; })() });
  const dir = path.join(root, 'plugins');
  let calls = 0;
  await assert.rejects(setupNsisPlugins({ pluginsDir: dir, fetchImpl: async () => { calls++; return response(Buffer.alloc(NSIS_TAURI_UTILS.size, 1)); } }), /does not match/);
  await assert.rejects(setupNsisPlugins({ pluginsDir: dir, fetchImpl: async () => response(Buffer.alloc(8), NSIS_TAURI_UTILS.size + 1) }), /larger than pinned/);
  await assert.rejects(setupNsisPlugins({ pluginsDir: dir, fetchImpl: async () => ({ ok: false, status: 404 }) }), /HTTP 404/);
  assert.ok(!existsSync(path.join(dir, 'nsis_tauri_utils.dll')));
  assert.equal(calls, 1);
  const source = path.join(pluginsDir, 'nsis_tauri_utils.dll');
  if (!existsSync(source)) return;
  const bytes = await readFile(source);
  const fetched = await setupNsisPlugins({ pluginsDir: dir, fetchImpl: async url => { assert.equal(url, NSIS_TAURI_UTILS.url); return response(bytes); } });
  assert.deepEqual(fetched, { path: path.join(dir, 'nsis_tauri_utils.dll'), downloaded: true });
  assert.deepEqual(await setupNsisPlugins({ pluginsDir: dir, fetchImpl: () => assert.fail('already verified') }), { path: fetched.path, downloaded: false });
  assert.deepEqual((await readdir(dir)).sort(), ['nsis_tauri_utils.dll']);
});

test('uninstall removes the login item only when it starts this installation', async () => {
  const nsi = await readFile(path.join(TEMPLATE_DIR, 'installer.nsi'), 'utf8');
  const uninstall = nsi.slice(nsi.indexOf('Section Uninstall'), nsi.indexOf('SectionEnd', nsi.indexOf('Section Uninstall')));
  const block = /\$\{If\} \$UpdateMode <> 1\n\s+Push \$R0\n\s+ReadRegStr \$R0 HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "\$\{PRODUCTNAME\}"\n((?:\s+\$\{(?:If|OrIf)\} \$R0 == .+\n)+)((?:\s+DeleteRegValue .+\n)+)\s+\$\{EndIf\}\n\s+Pop \$R0\n\s+\$\{EndIf\}/.exec(uninstall);
  assert.ok(block, 'the Run value is read and compared inside a non-update guard');
  // Every Run / StartupApproved deletion in the uninstaller is this guarded one.
  const deletions = uninstall.match(/DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\(?:Explorer\\StartupApproved\\)?Run"[^\n]*/g);
  assert.deepEqual(deletions, block[2].trim().split(/\n\s*/));
  assert.equal(deletions.length, 2);
  const nsisString = literal => literal.startsWith("'") || literal.startsWith('"') ? literal.slice(1, -1) : literal;
  const accepted = [...block[1].matchAll(/== (".*"|'.*')$/gm)].map(match => nsisString(match[1]));
  const INSTDIR = 'C:\\Users\\Lab\\AppData\\Local\\TaroBot', exe = `${INSTDIR}\\tarocub-client.exe`;
  // NSIS StrCmp (LogicLib ==) compares case-insensitively.
  const removes = value => accepted.some(pattern => pattern.replaceAll('$INSTDIR', INSTDIR).replaceAll('${MAINBINARYNAME}', 'tarocub-client').toLowerCase() === value.toLowerCase());
  for (const own of [`${exe} `, exe, `"${exe}"`, `${exe.toUpperCase()} `]) assert.ok(removes(own), `removes ${own}`);
  for (const other of ['D:\\Apps\\TaroBot\\tarocub-client.exe ', `${INSTDIR}2\\tarocub-client.exe `, `${exe} --minimized`, `${INSTDIR}\\other.exe `, '', ' ', `"${exe}" `]) {
    assert.ok(!removes(other), `keeps ${JSON.stringify(other)}`);
  }
});

test('after a Tauri upgrade the installer asks the helper, by fixed flag only, to drop the old host folder', async () => {
  const hooks = await readFile(path.join(TEMPLATE_DIR, 'installer-hooks.nsh'), 'utf8');
  const post = hooks.slice(hooks.indexOf('!macro NSIS_HOOK_POSTINSTALL'), hooks.indexOf('!macroend', hooks.indexOf('!macro NSIS_HOOK_POSTINSTALL')));
  const calls = [...hooks.matchAll(/--remove-legacy-host-runtime[^\n]*/g)].map(match => match[0]);
  assert.deepEqual(calls, ["--remove-legacy-host-runtime' $R0"], 'exactly one call, without any path argument');
  const call = post.indexOf('--remove-legacy-host-runtime');
  assert.ok(call > post.lastIndexOf('TaroBotRegisterNotificationShortcut'), 'after the new files and shortcut registration');
  assert.match(post, /\$\{If\} \$\{FileExists\} "\$INSTDIR\\host\\\*\.\*"\n\s+ClearErrors\n\s+ExecWait '"\$INSTDIR\\\$\{TAROBOTHELPER\}" --remove-legacy-host-runtime' \$R0/);
  // A refusal is reported, never an aborted installation.
  assert.doesNotMatch(post.slice(call), /Abort|MessageBox/);
  // No other hook deletes inside the installation directory recursively.
  assert.doesNotMatch(hooks, /RMDir \/r|RmDir \/r/i);
});

test('backup exit codes have localized, path-free diagnostics in both NSIS programs', async () => {
  const read = file => readFile(path.join(TEMPLATE_DIR, file), 'utf8');
  const [rust, dialog, hooks, utils, en, zh, ja] = await Promise.all([
    readFile(path.join(client, 'src-tauri/src/fresh_install.rs'), 'utf8'),
    ...['installer-diagnostics.nsh', 'installer-hooks.nsh', 'utils.nsh', 'English.nsh', 'SimpChinese.nsh', 'Japanese.nsh'].map(read),
  ]);
  const reasons = rust.match(/pub enum Reason \{([^}]+)\}/)[1];
  const exitCodes = [...reasons.matchAll(/= (\d+),/g)].map(match => Number(match[1]));
  const handled = [...dialog.matchAll(/\$\{Case\} (\d+)/g)].map(match => Number(match[1]));
  assert.deepEqual([...handled, 60], exitCodes, '60 is handled separately as incomplete finalization');
  const required = new Set([...(dialog + hooks + utils).matchAll(/\$\((bird\w+)\)/g)].map(match => match[1]));
  for (const language of [en, zh, ja]) {
    const strings = new Map([...language.matchAll(/^LangString (bird\w+) \S+ "(.+)"$/gm)].map(match => [match[1], match[2]]));
    for (const key of required) {
      assert.ok(strings.has(key), key);
      assert.doesNotMatch(strings.get(key).replaceAll('$\\r$\\n', ''), /\$|[\\/]/, key);
    }
    assert.notEqual(strings.get('birdInstallBackup'), strings.get('birdUninstallBackup'));
    assert.match(strings.get('birdCopy'), /Ctrl\+C/);
  }
  assert.doesNotMatch(dialog, /\$INSTDIR|\$APPDATA|\$PROFILE|\$TEMP|\$CMDLINE|ReadReg|FileRead|ExecWait/);
});

test('reset requires consent and safe backup states; later retries stay in their own stage', async () => {
  const hooks = await readFile(path.join(TEMPLATE_DIR, 'installer-hooks.nsh'), 'utf8');
  const macro = name => hooks.split('!macro ' + name)[1].split('!macroend')[0];
  const inOrder = (source, ...fragments) => {
    let start = 0;
    for (const fragment of fragments) {
      const index = source.indexOf(fragment, start);
      assert.ok(index >= start, 'missing or out of order: ' + fragment);
      start = index + fragment.length;
    }
  };
  const install = macro('NSIS_HOOK_PREINSTALL');
  const uninstall = macro('NSIS_HOOK_PREUNINSTALL');
  const backup = macro('BirdBackup');
  const stopHost = macro('TaroBotStopLocalHost');
  const registerShortcut = macro('TaroBotRegisterNotificationShortcut');
  inOrder(stopHost, 'bird_stop_retry_${_TB_STOP_ID}:', '!insertmacro CheckIfAppIsRunning "$INSTDIR\\${MAINBINARYNAME}.exe" "${DISPLAYNAME}"',
    'StrCpy $TaroBotHostStopper ""', '--stop-desktop-host');
  inOrder(install, '${IfNot} ${Silent}', '$PassiveMode <> 1', '$UpdateMode <> 1',
    '$TaroBotHadInstallation == ""', 'IDYES tarobot_fresh_install', 'tarobot_fresh_install:',
    'StrCpy $BirdBackupState "$(birdNotStarted)"', '!insertmacro TaroBotStopLocalHost 1', '!insertmacro BirdBackup');
  inOrder(uninstall, '!insertmacro TaroBotStopLocalHost 0', '${IfNot} ${Silent}', '$PassiveMode <> 1', '$UpdateMode <> 1',
    '$DeleteAppDataCheckboxState = 1', 'IDYES tarobot_uninstall_fresh', 'Abort', 'tarobot_uninstall_fresh:', '!insertmacro BirdBackup', 'StrCpy $DeleteAppDataCheckboxState 0');
  inOrder(backup, 'bird_backup_retry:', 'StrCpy $BirdBackupState "$(birdNotStarted)"', '!insertmacro CheckIfAppIsRunning', '--prepare-fresh-install-v2');
  inOrder(backup, '$R0 = 0', 'StrCpy $BirdBackupState "$(birdCompleted)"', '$R0 = 10', 'StrCpy $BirdBackupState "$(birdNoData)"');
  for (const code of ['B60', 'B-UNKNOWN', 'B$R0']) {
    assert.ok(backup.includes('"$(birdPreserve)" "' + code + '" ""'), code + ' must stop without retry');
  }
  const template = await readFile(path.join(TEMPLATE_DIR, 'installer.nsi'), 'utf8');
  assert.doesNotMatch(template, /RMDir\s+\/r\s+"\$(?:LOCAL)?APPDATA/i);
  const notificationRetry = uninstall.split('bird_notice_retry:')[1].split('; Back up only after')[0];
  inOrder(notificationRetry, 'ReadRegStr', 'CheckIfAppIsRunning', '--clear-notification-history', '"NOTICE-CLEAR-LAUNCH"', '"NOTICE-CLEAR-1"', '"NOTICE-CLEAR-2"', '"NOTICE-CLEAR-OTHER"', '"$BirdCode" bird_notice_retry');
  assert.doesNotMatch(notificationRetry, /BirdBackup|prepare-fresh-install|RmDir/);
  assert.ok(registerShortcut.includes('!insertmacro BirdProblem') && registerShortcut.includes('"NOTICE-REGISTER"'), 'notification registration uses passive/silent-safe BirdProblem with retry');
});

test('running-app shutdown targets only this exe via Restart Manager, guides Task Manager recovery, and never blocks /S or /P', async () => {
  const read = file => readFile(path.join(TEMPLATE_DIR, file), 'utf8');
  const [nsi, hooks, diag, utils, en, zh, ja] = await Promise.all(
    ['installer.nsi', 'installer-hooks.nsh', 'installer-diagnostics.nsh', 'utils.nsh', 'English.nsh', 'SimpChinese.nsh', 'Japanese.nsh'].map(read),
  );

  // Never kill processes by name anywhere in the installer templates.
  for (const [name, src] of [['installer.nsi', nsi], ['installer-hooks.nsh', hooks], ['installer-diagnostics.nsh', diag], ['utils.nsh', utils]]) {
    assert.doesNotMatch(src, /taskkill|Stop-Process|tskill/i, `${name} must not kill processes by name`);
  }

  // Community report (#50): a background App held data files open and could
  // respawn the Host. Close this installation's App before stopping the Host,
  // and before any backup move, on every path that stops the Host.
  const stopMacro = hooks.slice(hooks.indexOf('!macro TaroBotStopLocalHost'), hooks.indexOf('!macroend', hooks.indexOf('!macro TaroBotStopLocalHost')));
  assert.ok(stopMacro.includes('CheckIfAppIsRunning'), 'TaroBotStopLocalHost closes the App');
  assert.ok(stopMacro.indexOf('CheckIfAppIsRunning') < stopMacro.indexOf('--stop-desktop-host'), 'the App closes before the Host stop request');
  const backupMacro = hooks.slice(hooks.indexOf('!macro BirdBackup'), hooks.indexOf('!macroend', hooks.indexOf('!macro BirdBackup')));
  assert.ok(backupMacro.indexOf('CheckIfAppIsRunning') >= 0 && backupMacro.indexOf('CheckIfAppIsRunning') < backupMacro.indexOf('--prepare-fresh-install'), 'the App closes before data moves');
  const preUninstall = hooks.slice(hooks.indexOf('!macro NSIS_HOOK_PREUNINSTALL'));
  assert.ok(preUninstall.indexOf('!insertmacro TaroBotStopLocalHost') >= 0 && preUninstall.indexOf('!insertmacro TaroBotStopLocalHost') < preUninstall.indexOf('!insertmacro BirdBackup'), 'uninstall stops the Host (after closing the App) before backing up');

  // CheckIfAppIsRunning targets only executablePath via Restart Manager, skips prompts in /S and /P, uses monotonic labels, and retries on failure.
  assert.match(utils, /!define UniqueID \$\{__COUNTER__\}/);
  assert.match(utils, /!insertmacro RestartManager_RegisterFile \$R0 "\$\{executablePath\}"/);
  assert.match(utils, /IfSilent kill_\$\{UniqueID\} 0\n\s+\$\{IfThen\} \$PassiveMode != 1 \$\{\|\} MessageBox MB_OKCANCEL \$R2 IDOK kill_\$\{UniqueID\} IDCANCEL cancel_\$\{UniqueID\} \$\{\|\}/);
  assert.match(utils, /!insertmacro BirdProblem "\$\(birdAppStage\)" "\$\(birdAppCloseFailed\)" "\$\(birdCloseApp\)" "APP-CLOSE" app_check_retry_\$\{UniqueID\}/);

  // App-close failure copy explains background execution and Task Manager recovery in both languages, with matching LangString key sets and safe length.
  const parse = (src, lang) => new Map([...src.replace(/^\uFEFF/, '').matchAll(new RegExp(`^LangString (\\S+) \\$\\{${lang}\\} "([^"]*)"$`, 'gm'))].map(m => [m[1], m[2]]));
  const enMap = parse(en, 'LANG_ENGLISH');
  const zhMap = parse(zh, 'LANG_SIMPCHINESE');
  const jaMap = parse(ja, 'LANG_JAPANESE');
  assert.deepEqual([...enMap.keys()].sort(), [...zhMap.keys()].sort(), 'English.nsh and SimpChinese.nsh have identical LangString keys');
  assert.deepEqual([...jaMap.keys()].sort(), [...enMap.keys()].sort(), 'Japanese.nsh has the same LangString keys as English.nsh');
  // Every LangString line of Japanese.nsh parsed (no stray quote cut a value short).
  assert.equal(jaMap.size, ja.replace(/^\uFEFF/, '').split('\n').filter(line => line.startsWith('LangString ')).length);
  assert.match(jaMap.get('birdCloseApp'), /タスク マネージャー/);
  assert.match(jaMap.get('birdCloseApp'), /再試行/);
  assert.match(enMap.get('birdAppCloseFailed'), /background/i);
  assert.match(enMap.get('birdCloseApp'), /Task Manager/i);
  assert.match(enMap.get('birdCloseApp'), /Retry/i);
  assert.match(zhMap.get('birdAppCloseFailed'), /后台/);
  assert.match(zhMap.get('birdCloseApp'), /任务管理器/);
  assert.match(zhMap.get('birdCloseApp'), /重试/);

  // Every BirdProblem, BirdNoticeProblem and consent MessageBox carries /SD and is gated against Silent + Passive mode.
  assert.match(diag, /MessageBox MB_ICONSTOP\|MB_OK "\$BirdMessage" \/SD IDOK/);
  assert.match(diag, /MessageBox MB_ICONEXCLAMATION\|MB_RETRYCANCEL\|MB_DEFBUTTON2 "\$BirdMessage" \/SD IDCANCEL IDRETRY \$\{RETRY\}/);
  assert.match(diag, /MessageBox MB_ICONEXCLAMATION\|MB_YESNO\|MB_DEFBUTTON2 "\$BirdMessage" \/SD IDYES IDYES bird_notice_cont_\$\{_TB_NOTICE_ID\}/);
  assert.match(diag, /MessageBox MB_ICONEXCLAMATION\|MB_ABORTRETRYIGNORE\|MB_DEFBUTTON2 "\$BirdMessage" \/SD IDIGNORE IDRETRY \$\{RETRY\} IDIGNORE bird_notice_cont_\$\{_TB_NOTICE_ID\}/);
  assert.match(hooks, /MessageBox MB_ICONQUESTION\|MB_YESNOCANCEL\|MB_DEFBUTTON2 "\$\(birdInstallConsent\)" \/SD IDCANCEL/);
  assert.match(hooks, /MessageBox MB_ICONQUESTION\|MB_YESNO\|MB_DEFBUTTON2 "\$\(birdUninstallConsent\)" \/SD IDNO/);
  assert.match(nsi, /\$\{IfNot\} \$\{Silent\}\n\s+\$\{AndIf\} \$PassiveMode != 1\n\s+MessageBox MB_ICONEXCLAMATION "\$\(unableToUninstall\)" \/SD IDOK/);

  // Worst-case assembled BirdMessage stays comfortably below NSIS_MAX_STRLEN (1024) in both languages.
  for (const [label, map] of [['EN', enMap], ['ZH', zhMap], ['JA', jaMap]]) {
    const maxLen = keys => Math.max(...keys.map(k => map.get(k).length));
    const dialogKeys = [...map.keys()].filter(k => k.startsWith('bird') && !k.endsWith('Consent') && !k.startsWith('birdNote'));
    const worstNotice = maxLen(['birdNoticeCleared', 'birdNoticeClearedEarlier', 'birdNoticeNone', 'birdNoticeNoneEarlier', 'birdNoticeNotCleared', 'birdNoticeSkipped']);
    const worst = maxLen(['birdInstall', 'birdUninstall']) + 3
      + maxLen(['birdHostStage', 'birdAppStage', 'birdInstallBackup', 'birdUninstallBackup', 'birdNoticeStage', 'birdNoticeRegStage', 'birdFilesStage']) + 2
      + maxLen(dialogKeys) * 3 + worstNotice + 14 + 'TaroBird 99.99.99 · TB-NOTICE-CLEAR-LAUNCH · '.length + map.get('birdCopy').length
      + 2 + map.get('birdNoteKept').length;
    assert.ok(worst < 900, `${label} worst-case BirdMessage length (${worst}) must stay below NSIS_MAX_STRLEN (1024)`);
  }
});


test('unconfirmed Restart Manager start, registration or query cannot authorize data moves', async () => {
  const utils = await readFile(path.join(TEMPLATE_DIR, 'utils.nsh'), 'utf8');
  const check = utils.split('!macro CheckIfAppIsRunning')[1].split('!macroend')[0];
  // Only a successful empty list or completed owned shutdown may exit the check.
  assert.match(check, /RestartManager_StartSession \$R0[\s\S]*?\$\{If\} \$R0 == ""[\s\S]*?Goto app_check_failed_\$\{UniqueID\}/);
  assert.match(check, /RestartManager_RegisterFile[\s\S]*?\$\{If\} \$0 != 0[\s\S]*?Goto app_check_failed_\$\{UniqueID\}/);
  assert.match(check, /\$\{If\} \$0 != 0[\s\S]*?\$\{AndIf\} \$0 != \$\{ERROR_MORE_DATA\}[\s\S]*?Goto app_check_failed_\$\{UniqueID\}/);
  assert.match(check, /app_check_failed_\$\{UniqueID\}:[\s\S]*?BirdProblem/);
});


test('uninstall file failures keep the uninstaller and registration available', async () => {
  const appDir = await packaged('delete-errors');
  const plan = await planWindowsInstaller({ appDir, helper, version: '1.2.3', outFile: path.join(root, 'delete-errors.exe'), pluginsDir });
  for (const resource of plan.resources) assert.ok(plan.includes.uninstall.includes(`!insertmacro BirdDeleteOwnedFile "$INSTDIR\\${resource.target}"`), resource.target);
  const [nsi, diagnostics] = await Promise.all(['installer.nsi', 'installer-diagnostics.nsh'].map(file => readFile(path.join(TEMPLATE_DIR, file), 'utf8')));
  const section = nsi.split('Section Uninstall')[1];
  assert.match(section, /!insertmacro BirdDeleteOwnedFile "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe"/);
  assert.match(section, /!insertmacro BirdDeleteOwnedFile "\$INSTDIR\\uninstall\.exe"/);
  assert.ok(section.indexOf('TB_RESOURCES_UNINSTALL') < section.indexOf('uninstall.exe'));
  assert.ok(section.indexOf('uninstall.exe') < section.indexOf('DeleteRegKey'), 'all owned file removal must finish before any registry removal');
  assert.ok(section.indexOf('uninstall.exe') < section.indexOf('DeleteRegKey SHCTX "${UNINSTKEY}"'));
  const remove = diagnostics.split('!macro BirdDeleteOwnedFile')[1]?.split('!macroend')[0] ?? '';
  assert.match(remove, /ClearErrors[\s\S]*?Delete "\$\{FILE\}"[\s\S]*?\$\{If\} \$\{Errors\}[\s\S]*?BirdProblem/);
  assert.doesNotMatch(remove, /REBOOTOK|DeleteReg|RMDir/);
});

test('notification cleanup failure cannot follow an irreversible backup finalization', async () => {
  const hooks = await readFile(path.join(TEMPLATE_DIR, 'installer-hooks.nsh'), 'utf8');
  const uninstall = hooks.split('!macro NSIS_HOOK_PREUNINSTALL')[1].split('!macroend')[0];
  assert.ok(uninstall.indexOf('birdUninstallConsent') < uninstall.indexOf('--clear-notification-history'));
  assert.ok(uninstall.indexOf('--clear-notification-history') < uninstall.indexOf('!insertmacro BirdBackup'), 'NOTICE-CLEAR rejection must occur before data moves or installation-key cleanup');
});


test('a backup refusal after notification cleanup reports the completed cleanup without clearing settings', async () => {
  const [hooks, diagnostics, en, zh] = await Promise.all(['installer-hooks.nsh', 'installer-diagnostics.nsh', 'English.nsh', 'SimpChinese.nsh'].map(file => readFile(path.join(TEMPLATE_DIR, file), 'utf8')));
  const uninstall = hooks.split('!macro NSIS_HOOK_PREUNINSTALL')[1].split('!macroend')[0];
  const notice = uninstall.indexOf('--clear-notification-history');
  const noticeReceipt = uninstall.indexOf('StrCpy $BirdNoticeState "$(birdNoticeCleared)"');
  const noticeProblem = uninstall.indexOf('!insertmacro BirdNoticeProblem "$(birdNoticeStage)" "$BirdReason" "$(birdNoticeStep)" "$BirdCode" bird_notice_retry bird_notice_skipped');
  const backup = uninstall.indexOf('!insertmacro BirdBackup');
  const clearSettings = uninstall.indexOf('StrCpy $TaroBotClearSettings 1');
  assert.ok(notice < noticeReceipt && noticeReceipt < noticeProblem && noticeProblem < backup && backup < clearSettings);
  const backupMacro = hooks.split('!macro BirdBackup')[1].split('!macroend')[0];
  assert.match(backupMacro, /BirdProblem/);
  assert.match(diagnostics, /StrCpy \$BirdMessage .*\$BirdNoticeState/);
  assert.match(diagnostics, /Abort "\$BirdOperation/);
  assert.match(en, /Notification history was cleared/); assert.match(zh, /通知历史已清理/);
  assert.match(en, /Keep any earlier TaroBot-backup folders/); assert.match(zh, /保留此前已有的 TaroBot-backup/);
  // Install still requests backup before POSTINSTALL notification registration.
  const install = hooks.split('!macro NSIS_HOOK_PREINSTALL')[1].split('!macroend')[0];
  assert.match(install, /StrCpy \$BirdOperation "\$\(birdInstall\)"/);
  assert.match(install, /BirdBackup/); assert.doesNotMatch(install, /clear-notification-history/);
});

// #50 follow-up. Installer-run, partial and helper-less uninstalls on Windows
// need real acceptance; these checks pin the decisions the scripts encode.
const templates = async (...files) => Promise.all(files.map(file => readFile(path.join(TEMPLATE_DIR, file), 'utf8')));
const between = (source, start, end) => { const from = source.indexOf(start); assert.ok(from >= 0, 'missing ' + start); const to = source.indexOf(end, from + start.length); assert.ok(to > from, 'missing ' + end); return source.slice(from, to); };
const ordered = (source, ...fragments) => {
  let start = 0;
  for (const fragment of fragments) {
    const index = source.indexOf(fragment, start);
    assert.ok(index >= start, 'missing or out of order: ' + fragment);
    start = index + fragment.length;
  }
};

test('an uninstaller the installer runs in place keeps only its own running image', async () => {
  const [nsi] = await templates('installer.nsi');
  // The reinstall page runs the installed uninstaller with `_?=` (no temporary copy, NSIS 3.2.2).
  assert.match(between(nsi, 'reinst_uninstall:', 'reinst_done:'), /StrCpy \$R1 "\$R1 _\?=\$4"[\s\S]*ExecWait '\$R1' \$0/);
  const section = nsi.split('Section Uninstall')[1];
  ordered(section, '!include "${TB_RESOURCES_UNINSTALL}"', '${If} $EXEPATH != "$INSTDIR\\uninstall.exe"',
    '!insertmacro BirdDeleteOwnedFile "$INSTDIR\\uninstall.exe"', '${Else}', '$(birdSelfKept)', '${EndIf}', 'DeleteRegKey SHCTX "Software\\Classes\\tarocub"');
  // Only the running image is exempt; every other owned file keeps its guarded removal.
  assert.equal(section.split('$EXEPATH').length - 1, 1);
  assert.match(between(section, 'CheckIfAppIsRunning', '!include "${TB_RESOURCES_UNINSTALL}"'), /^(?![\s\S]*\$EXEPATH)/);
});

test('a rerun after a partial uninstall skips only notification cleanup an earlier attempt settled', async () => {
  const [hooks, nsi] = await templates('installer-hooks.nsh', 'installer.nsi');
  const uninstall = hooks.split('!macro NSIS_HOOK_PREUNINSTALL')[1].split('!macroend')[0];
  ordered(uninstall, 'StrCpy $TaroBotNoticesCleared ""', 'bird_notice_retry:');
  const notice = between(uninstall, 'bird_notice_retry:', '; Back up only after');
  ordered(notice, 'ReadRegStr $R0 SHCTX "Software\\Classes\\tarocub\\shell\\open\\command"',
    '${AndIf} ${FileExists} "$INSTDIR\\${MAINBINARYNAME}.exe"', '--clear-notification-history',
    'StrCpy $BirdCode "NOTICE-CLEAR-LAUNCH"',
    '${ElseIf} $R0 = 0', 'StrCpy $BirdNoticeState "$(birdNoticeCleared)"', 'StrCpy $TaroBotNoticesCleared "1"',
    '${ElseIf} $R0 = 10', 'StrCpy $BirdNoticeState "$(birdNoticeNone)"', 'StrCpy $TaroBotNoticesCleared "none"',
    '${ElseIf} $R0 = 1', 'StrCpy $BirdCode "NOTICE-CLEAR-1"',
    '${ElseIf} $R0 = 2', 'StrCpy $BirdCode "NOTICE-CLEAR-2"',
    '${Else}', 'StrCpy $BirdCode "NOTICE-CLEAR-OTHER"',
    '"$BirdCode" bird_notice_retry bird_notice_skipped',
    '${ElseIf} $R0 ==', 'ReadRegStr $R0 SHCTX "${UNINSTKEY}" "${TAROBOTNOTICESCLEARED}"',
    '${If} $R0 == "1"', '$(birdNoticeClearedEarlier)', 'StrCpy $TaroBotNoticesCleared "1"',
    '${ElseIf} $R0 == "none"', '$(birdNoticeNoneEarlier)', 'StrCpy $TaroBotNoticesCleared "none"',
    '${Else}', '"NOTICE-MISSING" "" bird_notice_skipped',
    'bird_notice_skipped:', 'StrCpy $TaroBotNoticesCleared ""');
  // A missing program is never executed, and NOTICE-MISSING never offers a futile retry.
  assert.doesNotMatch(notice.slice(notice.indexOf('${ElseIf} $R0 ==')), /ExecWait|bird_notice_retry/);
  const section = nsi.split('Section Uninstall')[1];
  // The program is the first file removed, and the marker is written only once it is gone (review N1):
  // a cancelled removal leaves a runnable App and no marker; a skipped cleanup drops any stale marker;
  // exit 0 writes "1" and exit 10 writes "none" so reruns never misreport "none" as "cleared earlier".
  ordered(section, '!insertmacro NSIS_HOOK_PREUNINSTALL', 'CheckIfAppIsRunning', '!insertmacro BirdDeleteOwnedFile "$INSTDIR\\${MAINBINARYNAME}.exe"',
    '${If} $TaroBotNoticesCleared == "1"', '${OrIf} $TaroBotNoticesCleared == "none"',
    'WriteRegStr SHCTX "${UNINSTKEY}" "${TAROBOTNOTICESCLEARED}" "$TaroBotNoticesCleared"',
    '${Else}', 'DeleteRegValue SHCTX "${UNINSTKEY}" "${TAROBOTNOTICESCLEARED}"', 'ClearErrors', '${EndIf}', '!include "${TB_RESOURCES_UNINSTALL}"');
  assert.ok(section.indexOf('!insertmacro BirdDeleteOwnedFile "$INSTDIR\\${MAINBINARYNAME}.exe"') === section.indexOf('!insertmacro BirdDeleteOwnedFile'));
  assert.equal(nsisCode(section).match(/WriteRegStr SHCTX "\$\{UNINSTKEY\}" "\$\{TAROBOTNOTICESCLEARED\}"/g).length, 1, 'one place writes the marker');
  // Any install or repair makes the App runnable again and drops the marker.
  const install = nsi.split('Section Uninstall')[0];
  ordered(install, 'WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString"', 'DeleteRegValue SHCTX "${UNINSTKEY}" "${TAROBOTNOTICESCLEARED}"');
  assert.match(hooks, /!define TAROBOTNOTICESCLEARED "TaroBirdNoticesCleared"/);
});

test('a Host runtime without its stopper is never treated as stopped', async () => {
  const [hooks] = await templates('installer-hooks.nsh');
  const stop = hooks.split('!macro TaroBotStopLocalHost')[1].split('!macroend')[0];
  ordered(stop, 'StrCpy $TaroBotHostStopper ""', 'StrCpy $R0 0', '${If} $TaroBotHostStopper == ""', '${AndIf} ${FileExists} "$INSTDIR\\resources\\host\\node.exe"', 'StrCpy $R0 1',
    '${ElseIf} $TaroBotHostStopper == ""', '${AndIf} ${FileExists} "$INSTDIR\\host\\node.exe"', 'StrCpy $R0 1');
  // The uninstaller has no helper of its own: it stops before any change, without a futile retry.
  ordered(stop, '${If} $R0 = 1', '!if "${INSTALLER}" != "1"', '"HOST-NO-STOPPER" ""', '!endif');
  // The installer reaches its read-only recovery confirmation even without an installed stopper.
  ordered(stop, '${If} $TaroBotHostStopper != ""', '${OrIf} $R0 = 1', '!if "${INSTALLER}" == "1"', '--confirm-host-stopped-v2', '${If} $R0 != 0', 'BirdProblem');
  assert.doesNotMatch(stop, /taskkill|KillProcess|nsProcess/i);
});

test('new #50 diagnostics are localized and path-free in every language', async () => {
  const [nsi, hooks, en, zh, ja] = await templates('installer.nsi', 'installer-hooks.nsh', 'English.nsh', 'SimpChinese.nsh', 'Japanese.nsh');
  const keys = ['birdNoticeClearedEarlier', 'birdNoticeMissing', 'birdNoStopper', 'birdRepairThenUninstall', 'birdSelfKept'];
  for (const key of keys) assert.ok((nsi + hooks).includes(`$(${key})`), key + ' is used');
  for (const language of [en, zh, ja]) {
    const strings = new Map([...language.matchAll(/^LangString (bird\w+) \S+ "(.+)"$/gm)].map(match => [match[1], match[2]]));
    for (const key of keys) { assert.ok(strings.has(key), key); assert.doesNotMatch(strings.get(key), /\$|[\\/]/, key); }
  }
});

// #50: the Details list shows one row per DetailPrint and drops line breaks,
// and a /P run has no dialog. How the rows look on Windows needs real acceptance.
test('a stopped step lists stage, reason, next step and code in Details one row each; the dialog text is unchanged', async () => {
  const [diagnostics] = await templates('installer-diagnostics.nsh');
  const problem = between(diagnostics, '!macro BirdProblem', '!macroend');
  // The dialog keeps the full multi-line text.
  assert.ok(problem.includes('StrCpy $BirdMessage "$BirdOperation — ${PHASE}$\\r$\\n${REASON}$\\r$\\n$BirdBackupState$\\r$\\n$BirdNoticeState$\\r$\\n$\\r$\\n${ACTION}$\\r$\\n$\\r$\\nTaroBird ${VERSION} · TB-${CODE} · $(birdCopy)"'));
  assert.ok(problem.includes('StrCpy $BirdMessage "$BirdMessage$\\r$\\n$(birdNoteKept)"'));
  assert.equal(problem.match(/MessageBox [^\n]*"\$BirdMessage"/g).length, 2);
  // Details: the dialog's lines in the dialog's order, one row each, without the joined text, a line break or the dialog-only Ctrl+C hint.
  const rows = [...problem.matchAll(/^\s*DetailPrint "(.*)"$/gm)].map(match => match[1]);
  assert.deepEqual(rows, ['$BirdOperation — ${PHASE}', '${REASON}', '$BirdBackupState', '$BirdNoticeState', '${ACTION}', 'TaroBird ${VERSION} · TB-${CODE}', '$(birdNoteKept)']);
  for (const row of rows) assert.doesNotMatch(row, /\$BirdMessage|\$\\[rn]|birdCopy/, row);
  assert.equal(problem.match(/^\s*DetailPrint\b/gm).length, rows.length);
  // Empty lines get no row; every row is printed before the dialog and the abort.
  ordered(problem, '${If} $BirdBackupState != ""\n    DetailPrint "$BirdBackupState"', '${If} $BirdNoticeState != ""\n    DetailPrint "$BirdNoticeState"',
    '${If} "${ACTION}" != ""\n    DetailPrint "${ACTION}"', 'DetailPrint "TaroBird ${VERSION} · TB-${CODE}"', '${If} $BirdNoteKept = 1\n    DetailPrint "$(birdNoteKept)"',
    '${IfNot} ${Silent}', 'MessageBox', 'Abort');
});

// #50: the only record left after setup closes. Real writes, the limit and
// concurrent writers need Windows (acceptance probe); these pin the script.
test('local setup notes hold only allowlisted stage text, stay bounded and never block setup', async () => {
  const [notes, diagnostics, nsi, hooks, en, zh, ja] = await templates('installer-notes.nsh', 'installer-diagnostics.nsh', 'installer.nsi', 'installer-hooks.nsh', 'English.nsh', 'SimpChinese.nsh', 'Japanese.nsh');
  const code = notes.split('\n').filter(line => !line.trim().startsWith(';')).join('\n');
  const define = name => code.match(new RegExp(`^!define ${name} "?([^"\\n]*)"?$`, 'm'))?.[1];
  // Where: this Windows user's Local AppData, apart from the install and the data the backup moves.
  assert.equal(define('BIRDNOTESDIR'), 'TaroBird Setup Notes');
  assert.match(code, /StrCpy \$8 "\$LOCALAPPDATA\\\$\{BIRDNOTESDIR\}"/);
  assert.equal(code.match(/\$LOCALAPPDATA|\$APPDATA|\$PROFILE|\$TEMP|\$DESKTOP|\$DOCUMENTS|\$EXEDIR|\$PLUGINSDIR/g).filter(token => token !== '$LOCALAPPDATA').length, 0);
  assert.doesNotMatch(code, /com\.taro(?:bot|cub)\.client|TaroBot-backup/);
  assert.notEqual(define('BIRDNOTESDIR'), nsi.match(/^!define DISPLAYNAME "([^"]*)"/m)[1], 'never the default install folder');
  assert.match(code, /\$\{OrIf\} \$8 == \$INSTDIR\n\s+Goto bird_note_end/);
  assert.equal(code.match(/\$INSTDIR/g).length, 1, 'the install folder is only compared, never written');
  // The next installer's fresh-start offer only looks at the data folders, never at the notes.
  const residual = between(hooks, '!macro NSIS_HOOK_PREINSTALL', '!macroend');
  for (const folder of residual.matchAll(/\$\{(?:If|OrIf)\} \$\{FileExists\} "([^"]+)"/g)) assert.match(folder[1], /^\$(?:LOCAL)?APPDATA\\com\.taro(?:bot|cub)\.client$/);
  // What: one line built only from the time, fixed localized strings, the allowlisted code and the version.
  assert.equal(code.match(/FileWriteUTF16LE/g).length, 1);
  assert.match(code, /FileWriteUTF16LE \/BOM \$4 "\$3"/);
  const line = between(code, '${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6', 'ClearErrors\n  FileOpen $4');
  const pieces = new Set([...line.matchAll(/\$\{\w+\}|\$\([\w]+\)|\$\w+/g)].map(match => match[0]).filter(token => !/^\$\{(?:If|Else|EndIf|GetTime)\}$/.test(token)));
  const allowed = new Set(['$0', '$1', '$2', '$3', '$4', '$5', '$6', '$BirdOperation', '$BirdNotePhase', '$BirdNoteCode', '$BirdBackupState', '$BirdNoticeState', '$(birdNoteDone)', '${VERSION}']);
  for (const piece of pieces) assert.ok(allowed.has(piece), `note line uses ${piece}`);
  assert.doesNotMatch(code, /ReadReg|EnumReg|ExecWait|Exec |ExecShell|\$CMDLINE|nsExec|FindFirst|GetFullPathName|UserName|ComputerName/i);
  // Bounded: count to the limit, rotate into one previous file, and skip rather than grow.
  assert.equal(Number(define('BIRDNOTESMAX')), 20);
  ordered(code, 'FileReadUTF16LE $4 $3', '${LoopUntil} $5 >= ${BIRDNOTESMAX}', '${If} $5 >= ${BIRDNOTESMAX}', 'Delete "$8\\${BIRDNOTESPREVIOUS}"',
    'Rename "$8\\${BIRDNOTESFILE}" "$8\\${BIRDNOTESPREVIOUS}"', '${If} ${FileExists} "$8\\${BIRDNOTESFILE}"', 'Goto bird_note_release');
  assert.equal(code.match(/^\s*(?:Delete|Rename|CreateDirectory|RMDir)\b/gm).length, 3, 'only the notes folder and its previous file are changed');
  // One writer at a time: a named per-session mutex, waited on briefly, always released and closed.
  ordered(code, 'kernel32::CreateMutexW(p 0, i 0, w "Local\\TaroBirdSetupNotes") p .r7', 'kernel32::WaitForSingleObject(p r7, i ${BIRDNOTESWAIT}) i .r6',
    '${If} $6 <> 0', '${AndIf} $6 <> 0x80', 'Goto bird_note_close', 'bird_note_release:', 'kernel32::ReleaseMutex(p r7)', 'bird_note_close:', 'kernel32::CloseHandle(p r7)', 'bird_note_end:');
  assert.ok(Number(define('BIRDNOTESWAIT')) <= 5000);
  // Never through a link or junction.
  assert.equal(code.match(/GetFileAttributesW/g).length, 3);
  assert.equal(code.match(/IntOp \$5 \$6 & 0x410/g).length, 3);
  // Never blocks: no prompt, abort or exit code; Details stay silent; registers and the error flag are restored.
  assert.doesNotMatch(code, /MessageBox|Abort|Quit|SetErrorLevel|DetailPrint|BirdProblem/);
  ordered(code, 'SetDetailsPrint none', 'CreateDirectory', 'Delete', 'Rename', 'SetDetailsPrint lastused');
  const pushes = [...code.matchAll(/^\s*Push (\$\d)$/gm)].map(match => match[1]), pops = [...code.matchAll(/^\s*Pop (\$\d)$/gm)].map(match => match[1]);
  assert.deepEqual(pops, [...pushes].reverse());
  ordered(code, '${If} ${Errors}\n    StrCpy $9 1', 'bird_note_end:', 'ClearErrors\n  ${If} $9 = 1\n    SetErrors');
  // Installer and uninstaller each get their own copy; both programs call it.
  assert.match(code, /!insertmacro BirdNoteFunction ""\n!insertmacro BirdNoteFunction "un\."/);
  assert.match(code, /!ifdef __UNINSTALL__\n\s+Call un\.BirdNote\n\s+!else\n\s+Call BirdNote/);
  // Every diagnosed stop records its stage and code before the dialog; the hint appears only for a written line.
  const problem = between(diagnostics, '!macro BirdProblem', '!macroend');
  ordered(problem, 'StrCpy $BirdNotePhase "${PHASE}"', 'StrCpy $BirdNoteCode "${CODE}"', '!insertmacro BirdNoteCall', 'StrCpy $BirdMessage',
    '${If} $BirdNoteKept = 1', '$(birdNoteKept)', 'DetailPrint', 'Abort');
  assert.match(diagnostics, /^!include "installer-notes\.nsh"$/m);
  // A finished install or uninstall records that it finished.
  assert.match(between(nsi, 'Function .onInstSuccess', 'FunctionEnd'), /!insertmacro BirdNoteDone/);
  assert.match(between(nsi, 'Function un.onUninstSuccess', 'FunctionEnd'), /!insertmacro BirdNoteDone/);
  // Copy: how to find the notes, in both languages, without a literal path.
  for (const [language, keyword] of [[en, /Win\+R/], [zh, /Win\+R/], [ja, /Win\+R/]]) {
    const strings = new Map([...language.matchAll(/^LangString (bird\w+) \S+ "(.+)"$/gm)].map(match => [match[1], match[2]]));
    for (const key of ['birdNoteKept', 'birdNoteDone']) assert.doesNotMatch(strings.get(key), /\$|[\\/]|[A-Za-z]:/, key);
    assert.match(strings.get('birdNoteKept'), keyword);
    assert.ok(strings.get('birdNoteKept').includes('%LOCALAPPDATA%') && strings.get('birdNoteKept').includes(define('BIRDNOTESDIR')));
  }
});

// Windows run 44827642188: a /S install saves no language (MUI saves it only
// when a shown files page closes), and the next same-version `setup /P` stopped
// at "Installer Language" for 301 s. The updater's `/P /UPDATE /R` and the
// uninstaller a passive reinstall starts with /P take the same path. The
// Windows behaviour itself is checked by a small real-Windows probe.
const nsisCode = source => source.split('\n').filter(line => !line.trim().startsWith(';')).join('\n');
function checkPassiveLanguage(nsi, language) {
  const lang = nsisCode(language), code = nsisCode(nsi);
  // Only an interactive run reaches MUI's dialog macros; a /P run picks without them.
  const choose = between(lang, '!macro BirdChooseLanguage', '!macroend');
  ordered(choose, '${If} $PassiveMode = 1', '!insertmacro BirdPassiveLanguage\n', '${Else}', '!ifdef __UNINSTALL__', '!insertmacro MUI_UNGETLANGUAGE', '!else', '!insertmacro MUI_LANGDLL_DISPLAY', '!endif', '${EndIf}');
  const passive = between(lang, '!macro BirdPassiveLanguage\n', '!macroend');
  assert.doesNotMatch(passive, /LangDLL|LANGDLL_DISPLAY|UNGETLANGUAGE|MessageBox|nsDialogs|Abort|Quit/, 'a /P run never shows a dialog or stops');
  // It reads the value MUI saves and the real Windows display language, picks, and keeps $0/$1.
  ordered(passive, 'Push $0', 'Push $1', 'ClearErrors', 'ReadRegStr $1 ${MUI_LANGDLL_REGISTRY_ROOT} "${MUI_LANGDLL_REGISTRY_KEY}" "${MUI_LANGDLL_REGISTRY_VALUENAME}"',
    '${If} ${Errors}', 'StrCpy $BirdLanguageFound 0', '${Else}', 'StrCpy $BirdLanguageFound 1', 'StrCpy $BirdLanguageValue $1',
    "System::Call 'kernel32::GetUserDefaultUILanguage() i .r0'", '!insertmacro BirdPassiveLanguagePick', '${If} $0 != $1', 'StrCpy $BirdLanguageRestore 1', '${EndIf}', 'StrCpy $LANGUAGE $0', 'Pop $1', 'Pop $0');
  assert.equal(passive.match(/StrCpy \$LANGUAGE/g).length, 1);
  // A saved language of this setup wins; else Chinese (primary language 0x04) -> Simplified Chinese, Japanese (0x11) -> Japanese, anything else -> English.
  const pick = between(lang, '!macro BirdPassiveLanguagePick', '!macroend');
  const accepted = [...pick.matchAll(/\$\{(?:If|OrIf)\} \$1 == \$\{LANG_(\w+)\}/g)].map(match => match[1]).sort();
  const compiled = [...code.matchAll(/^!insertmacro MUI_LANGUAGE "(\w+)"$/gm)].map(match => match[1].toUpperCase()).sort();
  assert.deepEqual(accepted, compiled, 'a saved language is used only when this setup has it');
  ordered(pick, '${If} $1 == ${LANG_', 'StrCpy $0 $1', '${Else}', 'IntOp $0 $0 & 0x3FF', '${If} $0 = 4', 'StrCpy $0 ${LANG_SIMPCHINESE}', '${ElseIf} $0 = 0x11', 'StrCpy $0 ${LANG_JAPANESE}', '${Else}', 'StrCpy $0 ${LANG_ENGLISH}', '${EndIf}', '${EndIf}');
  assert.equal(pick.match(/StrCpy \$0 /g).length, 4);
  assert.doesNotMatch(pick, /\$LANGUAGE|ReadReg|WriteReg|System::/, 'the pick only maps its two inputs, so a probe can drive it');
  // A /P run leaves the saved language as it found it: it never saves a language nobody chose.
  const keep = between(lang, '!macro BirdKeepSavedLanguage', '!macroend');
  ordered(keep, '${If} $BirdLanguageRestore = 1', '${If} $BirdLanguageFound = 1',
    'WriteRegStr ${MUI_LANGDLL_REGISTRY_ROOT} "${MUI_LANGDLL_REGISTRY_KEY}" "${MUI_LANGDLL_REGISTRY_VALUENAME}" $BirdLanguageValue', '${Else}',
    'DeleteRegValue ${MUI_LANGDLL_REGISTRY_ROOT} "${MUI_LANGDLL_REGISTRY_KEY}" "${MUI_LANGDLL_REGISTRY_VALUENAME}"', '${EndIf}', '${EndIf}');
  assert.match(between(code, 'Function .onInstSuccess', 'FunctionEnd'), /^\s*!insertmacro BirdKeepSavedLanguage$/m, 'after MUI saved the language');
  assert.equal(code.match(/BirdKeepSavedLanguage/g).length, 1);
  assert.match(code, /^!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"$/m);
  // Macros are defined before their first use (the reinstall page); they expand after MUI_LANGUAGE.
  ordered(code, '!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"', '!include "installer-language.nsh"', 'Function PageLeaveReinstall', '!insertmacro MUI_LANGUAGE "English"', 'Function .onInit');
  // Each program reads /P (and /UPDATE) before choosing, and has no other language dialog.
  for (const name of ['Function .onInit\n', 'Function un.onInit\n']) {
    const body = between(code, name, 'FunctionEnd');
    ordered(body, '${GetOptions} $CMDLINE "/P" $PassiveMode', 'StrCpy $PassiveMode 1', '${GetOptions} $CMDLINE "/UPDATE" $UpdateMode', '!insertmacro BirdChooseLanguage');
    assert.equal(body.match(/!insertmacro BirdChooseLanguage/g).length, 1, name);
    assert.doesNotMatch(body, /MUI_LANGDLL_DISPLAY|MUI_UNGETLANGUAGE|LangDLL/, `${name.trim()} has no language dialog outside BirdChooseLanguage`);
  }
  assert.equal(code.match(/MUI_LANGDLL_DISPLAY|MUI_UNGETLANGUAGE|LangDLL::/g), null, 'no other language dialog in installer.nsi');
}

test('a /P run never stops at the language dialog, never saves a language nobody chose; interactive runs keep MUI', async () => {
  const [nsi, language] = await templates('installer.nsi', 'installer-language.nsh');
  checkPassiveLanguage(nsi, language);
  // Negative: the cfbf8f0 and 8a86382 shapes, and nearby regressions, are rejected.
  const onInit = between(nsi, 'Function .onInit\n', 'FunctionEnd'), unInit = between(nsi, 'Function un.onInit\n', 'FunctionEnd');
  const swap = (body, edit) => nsi.replace(body, edit(body));
  const baselineUnInit = body => body.replace('  !insertmacro BirdChooseLanguage\n', '').replace('  ${GetOptions} $CMDLINE "/P"', '  !insertmacro MUI_UNGETLANGUAGE\n\n  ${GetOptions} $CMDLINE "/P"');
  const pick = between(language, '!macro BirdPassiveLanguagePick', '!macroend');
  const broken = {
    'installer always shows the dialog (cfbf8f0)': [swap(onInit, body => body.replace('!insertmacro BirdChooseLanguage', '!insertmacro MUI_LANGDLL_DISPLAY')), language],
    'uninstaller reads the language before /P (cfbf8f0)': [swap(unInit, baselineUnInit), language],
    'uninstaller chooses before /P': [swap(unInit, body => body.replace('  !insertmacro BirdChooseLanguage\n', '').replace('  ${GetOptions} $CMDLINE "/P"', '  !insertmacro BirdChooseLanguage\n  ${GetOptions} $CMDLINE "/P"')), language],
    'passive branch shows the dialog': [nsi, language.replace('    !insertmacro BirdPassiveLanguage\n', '    !insertmacro MUI_LANGDLL_DISPLAY\n')],
    'any saved value is trusted': [nsi, language.replace(pick, pick.replace(/\$\{If\} \$1 == [\s\S]*/, 'StrCpy $0 $1\n'))],
    'a compiled language is not accepted': [nsi, language.replace('  ${OrIf} $1 == ${LANG_ENGLISH}\n', '')],
    'no valid saved language falls back to the first language (8a86382)': [nsi, language.replace("  System::Call 'kernel32::GetUserDefaultUILanguage() i .r0'\n  !insertmacro BirdPassiveLanguagePick\n", '')],
    'every other language falls back to Simplified Chinese': [nsi, language.replace(pick, pick.replace('StrCpy $0 ${LANG_ENGLISH}', 'StrCpy $0 ${LANG_SIMPCHINESE}'))],
    'Japanese Windows falls back to English': [nsi, language.replace(pick, pick.replace('    ${ElseIf} $0 = 0x11\n      StrCpy $0 ${LANG_JAPANESE}\n', ''))],
    'a saved Japanese choice is not accepted': [nsi, language.replace('  ${OrIf} $1 == ${LANG_JAPANESE}\n', '')],
    'the primary language is not used': [nsi, language.replace('IntOp $0 $0 & 0x3FF', 'IntOp $0 $0 + 0')],
    'an unchosen language is saved (8a86382)': [nsi.replace(/^\s*!insertmacro BirdKeepSavedLanguage\n/m, ''), language],
    'an unknown saved value is overwritten': [nsi, language.replace(/    WriteRegStr \$\{MUI_LANGDLL_REGISTRY_ROOT\}[^\n]*\n/, '')],
  };
  for (const [label, [candidate, candidateLanguage]] of Object.entries(broken)) {
    assert.notEqual(candidate + candidateLanguage, nsi + language, `${label}: mutation applied`);
    assert.throws(() => checkPassiveLanguage(candidate, candidateLanguage), assert.AssertionError, label);
  }
});

// 47450f7: installer.nsi included the hooks (and through them the setup
// notes) before it defined VERSION, so every note line ended with the literal
// "${VERSION}" (makensis warning 6000, reported for the macro, not the file).
test('every define a setup function uses exists where makensis compiles that function', async () => {
  const [nsi, hooks, diagnostics, notes] = await templates('installer.nsi', 'installer-hooks.nsh', 'installer-diagnostics.nsh', 'installer-notes.nsh');
  const upTo = (source, line) => { const at = source.indexOf(line); assert.ok(at >= 0, 'missing ' + line); return source.slice(0, at); };
  const intoHooks = upTo(nsi, '!include "installer-hooks.nsh"');
  const intoNotes = intoHooks + upTo(hooks, '!include "installer-diagnostics.nsh"') + upTo(diagnostics, '!include "installer-notes.nsh"');
  // Functions are compiled where they are instantiated; macros used inside Sections expand later.
  const compiled = [
    ['BirdNoteFunction', intoNotes + upTo(notes, '!insertmacro BirdNoteFunction ""'), between(notes, '!macro BirdNoteFunction', '!macroend')],
    ['BirdReasonFunction', intoNotes + notes + upTo(diagnostics, '!insertmacro BirdReasonFunction ""'), between(diagnostics, '!macro BirdReasonFunction', '!macroend')],
    ['TaroBotRememberInstallation', intoHooks + upTo(hooks, 'Function TaroBotRememberInstallation'), between(hooks, 'Function TaroBotRememberInstallation', 'FunctionEnd')],
  ];
  const defineLine = name => new RegExp(`^\\s*!define (?:/\\w+ )*${name}\\b`, 'm');
  const ours = nsisCode([nsi, hooks, diagnostics, notes].join('\n'));
  let checked = 0;
  for (const [name, before, body] of compiled) {
    for (const constant of new Set([...nsisCode(body).matchAll(/\$\{(\w+)\}/g)].map(match => match[1]))) {
      if (!defineLine(constant).test(ours)) continue; // LogicLib words and macro parameters
      checked++;
      assert.match(nsisCode(before), defineLine(constant), `${name} uses \${${constant}} before installer.nsi defines it`);
    }
  }
  assert.ok(nsisCode(between(notes, '!macro BirdNoteFunction', '!macroend')).includes('${VERSION}') && checked > 1, 'the note line still carries the version');
  // The product identity is defined before any TaroBot include.
  ordered(nsisCode(nsi), '!define VERSION "${TB_VERSION}"', '!define STARTMENUFOLDER ""', '!include "installer-hooks.nsh"', 'Var PassiveMode');
});

// Review S2: with the helper missing, a leftover Tauri host\ folder made the
// uninstaller use the Electron program as stopper. It refuses
// --stop-desktop-host (exit 64), so the user got TB-HOST-UNCONFIRMED and a
// Retry that could never succeed, instead of TB-HOST-NO-STOPPER.
test('only a Tauri layout uses the main program as Host stopper', async () => {
  const [hooks] = await templates('installer-hooks.nsh');
  const stop = nsisCode(between(hooks, '!macro TaroBotStopLocalHost', '!macroend'));
  const choice = between(stop, 'StrCpy $TaroBotHostStopper ""', '${EndIf}');
  ordered(choice, '${If} ${FileExists} "$INSTDIR\\${TAROBOTHELPER}"', 'StrCpy $TaroBotHostStopper "$INSTDIR\\${TAROBOTHELPER}"',
    '${ElseIf} ${FileExists} "$INSTDIR\\host\\node.exe"', '${AndIf} ${FileExists} "$INSTDIR\\${MAINBINARYNAME}.exe"',
    '${AndIfNot} ${FileExists} "$INSTDIR\\resources\\app.asar"', '${AndIfNot} ${FileExists} "$INSTDIR\\resources\\host\\node.exe"',
    'StrCpy $TaroBotHostStopper "$INSTDIR\\${MAINBINARYNAME}.exe"');
  assert.equal(choice.match(/StrCpy \$TaroBotHostStopper "\$INSTDIR/g).length, 2, 'helper or Tauri program, nothing else');
  // Without a stopper, either runtime is never treated as stopped: the uninstaller asks for
  // repair before any change; the installer confirms with its own helper, read-only.
  const after = stop.slice(stop.indexOf(choice) + choice.length);
  ordered(after, '${If} $TaroBotHostStopper == ""', '${AndIf} ${FileExists} "$INSTDIR\\resources\\host\\node.exe"', 'StrCpy $R0 1',
    '${ElseIf} $TaroBotHostStopper == ""', '${AndIf} ${FileExists} "$INSTDIR\\host\\node.exe"', 'StrCpy $R0 1',
    '!if "${INSTALLER}" != "1"', '"HOST-NO-STOPPER" ""', '!if "${INSTALLER}" == "1"', '--confirm-host-stopped-v2');
  // The Electron package really has both markers, and a Tauri package neither.
  const tauri = JSON.parse(await readFile(path.join(client, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.deepEqual(Object.values(tauri.bundle.resources), ['host/'], 'Tauri resources land in $INSTDIR\\host');
  const plan = await planWindowsInstaller({ appDir: await packaged('stopper-layout'), helper, version: '1.2.3', outFile: path.join(root, 'out', 'stopper.exe'), pluginsDir });
  const targets = plan.resources.map(item => item.target);
  for (const marker of ['resources\\app.asar', 'resources\\host\\node.exe']) assert.ok(targets.includes(marker), `Electron installs ${marker}`);
});

// Review F2 (47450f7): the notes test above passed with six behaviour-breaking
// edits. Each property is now an exact run of code lines, and every edit below
// must fail on the property it breaks.
function checkSetupNotes(notes) {
  const lines = nsisCode(notes).split('\n').map(line => line.trim()).filter(Boolean);
  const run = (property, ...expected) => {
    const found = lines.some((line, index) => line === expected[0] && expected.every((want, offset) => lines[index + offset] === want));
    assert.ok(found, `${property}: expected consecutive lines\n  ${expected.join('\n  ')}`);
  };
  run('folder is a plain directory', 'CreateDirectory "$8"', "System::Call 'kernel32::GetFileAttributesW(w r8) i .r6'", 'IntOp $5 $6 & 0x410',
    '${If} $6 = -1', '${OrIf} $5 <> 0x10', 'Goto bird_note_release', '${EndIf}');
  for (const file of ['BIRDNOTESFILE', 'BIRDNOTESPREVIOUS']) {
    run(`${file} is a plain file or absent`, `StrCpy $5 "$8\\\${${file}}"`, "System::Call 'kernel32::GetFileAttributesW(w r5) i .r6'", 'IntOp $5 $6 & 0x410',
      '${If} $6 <> -1', '${AndIf} $5 <> 0', 'Goto bird_note_release', '${EndIf}');
  }
  run('a full file rotates', 'StrCpy $5 0', 'ClearErrors', 'FileOpen $4 "$8\\${BIRDNOTESFILE}" r', '${IfNot} ${Errors}', '${Do}', 'ClearErrors', 'FileReadUTF16LE $4 $3',
    '${If} ${Errors}', '${ExitDo}', '${EndIf}', 'IntOp $5 $5 + 1', '${LoopUntil} $5 >= ${BIRDNOTESMAX}', 'FileClose $4', '${EndIf}',
    '${If} $5 >= ${BIRDNOTESMAX}', 'Delete "$8\\${BIRDNOTESPREVIOUS}"', 'Rename "$8\\${BIRDNOTESFILE}" "$8\\${BIRDNOTESPREVIOUS}"');
  run('a line is appended at the end and the file closed', 'ClearErrors', 'FileOpen $4 "$8\\${BIRDNOTESFILE}" a', '${IfNot} ${Errors}', 'FileSeek $4 0 END', 'ClearErrors',
    'FileWriteUTF16LE /BOM $4 "$3"', '${IfNot} ${Errors}', 'StrCpy $BirdNoteKept 1', '${EndIf}', 'FileClose $4', '${EndIf}');
  assert.equal(lines.filter(line => line.startsWith('FileOpen ')).length, 2, 'every open file is closed: two opens');
  assert.equal(lines.filter(line => line === 'FileClose $4').length, 2, 'every open file is closed: two closes');
  run('a finished run records no stop code', '!macro BirdNoteDone', 'StrCpy $BirdNoteCode ""', '!insertmacro BirdNoteCall', '!macroend');
  run('a finished run writes the done text', '${If} $BirdNoteCode == ""', 'StrCpy $3 "$3$(birdNoteDone)"', '${Else}', 'StrCpy $3 "$3$BirdNotePhase · TB-$BirdNoteCode"', '${EndIf}');
}

test('setup notes append, rotate, refuse links, close their files and record finished runs', async () => {
  const [notes] = await templates('installer-notes.nsh');
  checkSetupNotes(notes);
  const edit = (from, to, nth = 0) => {
    let at = -1;
    for (let i = 0; i <= nth; i++) { at = notes.indexOf(from, at + 1); assert.ok(at >= 0, `mutation source missing: ${from}`); }
    return notes.slice(0, at) + to + notes.slice(at + from.length);
  };
  // The six edits the review found passing, plus the neighbouring ones.
  const broken = [
    ['FileSeek END removed: mode a writes at offset 0', edit('    FileSeek $4 0 END\n', ''), 'appended at the end'],
    ['note file link check never true', edit('  ${AndIf} $5 <> 0\n', '  ${AndIf} $5 = 0x7FFF\n'), 'BIRDNOTESFILE is a plain file'],
    ['previous file link check never true', edit('  ${AndIf} $5 <> 0\n', '  ${AndIf} $5 = 0x7FFF\n', 1), 'BIRDNOTESPREVIOUS is a plain file'],
    ['folder junction check never true', edit('  ${OrIf} $5 <> 0x10\n', '  ${OrIf} $5 = 0x7FFF\n'), 'folder is a plain directory'],
    ['count never grows: never rotates', edit('      IntOp $5 $5 + 1\n', '      IntOp $5 $5 + 0\n'), 'a full file rotates'],
    ['count loop stops at once', edit('    ${LoopUntil} $5 >= ${BIRDNOTESMAX}\n', '    ${LoopUntil} $5 >= 0\n'), 'a full file rotates'],
    ['rotation threshold unreachable', edit('  ${If} $5 >= ${BIRDNOTESMAX}\n', '  ${If} $5 > 100000\n'), 'a full file rotates'],
    ['finished run keeps the last stop code', edit('  StrCpy $BirdNoteCode ""\n', ''), 'a finished run records no stop code'],
    ['note file left open after writing', edit('    FileClose $4\n  ${EndIf}\n  bird_note_release:', '  ${EndIf}\n  bird_note_release:'), 'appended at the end and the file closed'],
    ['note file left open after counting', edit('    FileClose $4\n  ${EndIf}\n  ${If} $5 >= ${BIRDNOTESMAX}', '  ${EndIf}\n  ${If} $5 >= ${BIRDNOTESMAX}'), 'a full file rotates'],
  ];
  for (const [label, source, property] of broken) {
    assert.notEqual(source, notes, `${label}: mutation applied`);
    assert.throws(() => checkSetupNotes(source), error => error instanceof assert.AssertionError && error.message.includes(property), label);
  }
});

// Review F4: the notes folder stays after uninstall by design; the user doc
// says where it is, what it holds, its limit, that it stays and may be deleted,
// and quotes the dialog hint exactly.
test('the setup notes folder is documented as setup writes it', async () => {
  const [notes, en, zh, acceptance] = await templates('installer-notes.nsh', 'English.nsh', 'SimpChinese.nsh', 'ACCEPTANCE.md');
  const doc = await readFile(path.join(client, '..', 'docs/client/windows-fresh-install-2026-10-16.md'), 'utf8');
  const define = name => notes.match(new RegExp(`^!define ${name} "?([^"\\n]*)"?$`, 'm'))[1];
  const section = between(doc, '### Setup notes (`%LOCALAPPDATA%\\', '\n## ');
  assert.ok(section.includes(`\`%LOCALAPPDATA%\\${define('BIRDNOTESDIR')}\\${define('BIRDNOTESFILE')}\``), 'location');
  assert.ok(section.includes(`\`${define('BIRDNOTESPREVIOUS')}\``), 'previous file');
  assert.ok(section.includes(`at most ${define('BIRDNOTESMAX')} lines per file`) && section.includes(`never more than ${2 * Number(define('BIRDNOTESMAX'))} lines in all`), 'limit');
  assert.ok(section.includes(`within ${Number(define('BIRDNOTESWAIT')) / 1000} seconds`), 'wait');
  for (const words of ['**After uninstall:** the folder stays', '"back up and reset local data"', '**Removing it:** you can delete the folder', 'Nothing uploads it', 'never holds a path']) assert.ok(section.includes(words), words);
  // The dialog hint, both languages, exactly as setup shows it.
  for (const [language, lang] of [[en, 'LANG_ENGLISH'], [zh, 'LANG_SIMPCHINESE']]) {
    const hint = language.match(new RegExp(`^LangString birdNoteKept \\$\\{${lang}\\} "(.+)"$`, 'm'))[1];
    assert.ok(section.replace(/\n\s*/g, ' ').includes(`"${hint}"`), `the ${lang} dialog hint is quoted as shown`);
  }
  assert.match(acceptance, /^## Setup notes left by design$/m);
  assert.ok(acceptance.includes('docs/client/windows-fresh-install-2026-10-16.md#setup-notes-localappdatatarobird-setup-notes'));
  // Kept by design: setup never removes the folder or its files.
  assert.doesNotMatch(nsisCode(notes), /RMDir|Delete "\$8\\\$\{BIRDNOTESFILE\}"/);
});

// Evaluates the stopper choice of installer-hooks.nsh (LogicLib If/ElseIf with
// AndIf/AndIfNot/OrIf folded left to right, as LogicLib does) against a file
// layout. Only the statements that block uses are understood; anything else
// fails, so a changed block cannot be judged silently.
function stopperFor(hooks, files) {
  const stop = nsisCode(between(hooks, '!macro TaroBotStopLocalHost', '!macroend'));
  const block = between(stop, 'StrCpy $TaroBotHostStopper ""', '${If} $R0 = 1').split('\n').map(line => line.trim()).filter(Boolean);
  const defines = { TAROBOTHELPER: hooks.match(/^!define TAROBOTHELPER "([^"]+)"$/m)[1], MAINBINARYNAME: 'tarocub-client' };
  const expand = text => text.replace(/\$\{(\w+)\}/g, (_, name) => { assert.ok(name in defines, `unknown define ${name}`); return defines[name]; });
  const present = new Set(files.map(file => file.toLowerCase()));
  const state = { stopper: '', r0: 0 };
  const test = condition => {
    let match;
    if ((match = condition.match(/^\$\{FileExists\} "\$INSTDIR\\(.+)"$/))) return present.has(expand(match[1]).toLowerCase());
    if (condition === '$TaroBotHostStopper == ""') return state.stopper === '';
    if (condition === '$TaroBotHostStopper != ""') return state.stopper !== '';
    assert.fail(`stopper evaluator does not know the condition: ${condition}`);
  };
  let open = false, taken = false, value = false;
  for (const line of block) {
    let match;
    if ((match = line.match(/^\$\{(If|ElseIf)\} (.+)$/))) {
      if (match[1] === 'If') { assert.ok(!open, 'nested If'); open = true; taken = false; } else assert.ok(open, 'ElseIf outside If');
      value = !taken && test(match[2]);
    } else if ((match = line.match(/^\$\{(AndIf|AndIfNot|OrIf)\} (.+)$/))) {
      const result = test(match[2]);
      value = match[1] === 'OrIf' ? value || (!taken && result) : value && (match[1] === 'AndIfNot' ? !result : result);
    } else if (line === '${EndIf}') { assert.ok(open, 'EndIf outside If'); open = false; }
    else if ((match = line.match(/^StrCpy \$TaroBotHostStopper "(.*)"$/))) { if (!open || value) { state.stopper = expand(match[1]).replace('$INSTDIR\\', ''); if (open) taken = true; } }
    else if ((match = line.match(/^StrCpy \$R0 (\d+)$/))) { if (!open || value) { state.r0 = Number(match[1]); if (open) taken = true; } }
    else assert.fail(`stopper evaluator does not know the statement: ${line}`);
  }
  assert.ok(!open, 'unterminated If');
  // r0 = 1: a Host runtime without its stopper; the uninstaller refuses (TB-HOST-NO-STOPPER), the installer confirms read-only.
  return state;
}

// Both shapes of a Tauri host\ left behind by the upgrade: with node.exe (the
// review's case) and with only node-runtime.exe (read on a real Win11 machine
// upgraded from Tauri to Electron 1.5.1, beside the helper and resources\).
test('the Host stopper for each install layout, including both left-over Tauri host\\ shapes', async () => {
  const [hooks] = await templates('installer-hooks.nsh');
  const electron = ['tarocub-client.exe', 'resources\\app.asar', 'resources\\host\\node.exe', 'resources\\host\\dist\\src\\index.js'];
  const helper = 'tarobot-installer-helper.exe';
  const layouts = [
    ['Tauri install', ['tarocub-client.exe', 'host\\node.exe', 'host\\dist\\src\\index.js'], { stopper: 'tarocub-client.exe', r0: 0 }],
    ['Tauri runtime without its program', ['host\\node.exe'], { stopper: '', r0: 1 }],
    ['Electron install', [...electron, helper], { stopper: helper, r0: 0 }],
    ['Electron install, helper missing', electron, { stopper: '', r0: 1 }],
    ['Electron, helper missing, Tauri host\\ with node.exe left (review S2)', [...electron, 'host\\node.exe', 'host\\dist\\src\\index.js'], { stopper: '', r0: 1 }],
    ['Electron, helper missing, Tauri host\\ with only node-runtime.exe left', [...electron, 'host\\node-runtime.exe'], { stopper: '', r0: 1 }],
    ['real upgraded machine: Electron with helper, host\\ with only node-runtime.exe', [...electron, helper, 'host\\node-runtime.exe'], { stopper: helper, r0: 0 }],
    ['Electron with helper, Tauri host\\ with node.exe left', [...electron, helper, 'host\\node.exe'], { stopper: helper, r0: 0 }],
    ['companion install without a runtime', ['tarocub-client.exe'], { stopper: '', r0: 0 }],
  ];
  for (const [label, files, expected] of layouts) assert.deepEqual(stopperFor(hooks, files), expected, label);
});

// Extension run 44853329237 (B-2a, B-3): the reinstall page runs the installed
// uninstaller in place. Released 1.5.0 and 1.5.1 uninstallers read the saved
// language before /P and asked when there was none: a /P upgrade stopped, and
// an interactive one asked a second time. The installer now lends the language
// it uses for exactly the time that uninstaller runs.
const KEY = '${MUI_LANGDLL_REGISTRY_ROOT} "${MUI_LANGDLL_REGISTRY_KEY}" "${MUI_LANGDLL_REGISTRY_VALUENAME}"';
function checkLentLanguage(nsi, language) {
  const lang = nsisCode(language), code = nsisCode(nsi);
  // Trailing `; comment` text is not code (none of these lines holds a quoted semicolon).
  const lines = text => text.split('\n').map(line => line.replace(/\s+;\s.*$/, '').trim()).filter(Boolean);
  const consecutive = (text, property, ...expected) => {
    const all = lines(text);
    assert.ok(all.some((line, index) => expected.every((want, offset) => all[index + offset] === want)), `${property}: expected consecutive lines\n  ${expected.join('\n  ')}`);
  };
  const keepsErrors = ['StrCpy $BirdLentErrors 0', '${If} ${Errors}', 'StrCpy $BirdLentErrors 1', '${EndIf}'];
  const restoresErrors = ['ClearErrors', '${If} $BirdLentErrors = 1', 'SetErrors', '${EndIf}'];
  // Lend: only when the saved value is not already this run's language; remember what was there.
  const lend = between(lang, '!macro BirdLendLanguage', '!macroend');
  consecutive(lend, 'lend keeps the error flag', '!macro BirdLendLanguage', ...keepsErrors, 'Push $1', 'StrCpy $BirdLanguageLent 0', 'ClearErrors', `ReadRegStr $1 ${KEY}`,
    '${If} ${Errors}', 'StrCpy $BirdLentFound 0', '${Else}', 'StrCpy $BirdLentFound 1', '${EndIf}',
    '${If} $1 != $LANGUAGE', 'StrCpy $BirdLentValue $1', 'ClearErrors', `WriteRegStr ${KEY} $LANGUAGE`, '${IfNot} ${Errors}', 'StrCpy $BirdLanguageLent 1', '${EndIf}', '${EndIf}',
    'Pop $1', ...restoresErrors);
  // Return: only a value still the lent one is put back as found; a value the uninstaller changed or removed stays.
  const back = between(lang, '!macro BirdReturnLanguage', '!macroend');
  consecutive(back, 'return puts back only its own write', '!macro BirdReturnLanguage', ...keepsErrors, '${If} $BirdLanguageLent = 1', 'Push $1', 'ClearErrors', `ReadRegStr $1 ${KEY}`,
    '${IfNot} ${Errors}', '${AndIf} $1 == $LANGUAGE', '${If} $BirdLentFound = 1', `WriteRegStr ${KEY} $BirdLentValue`, '${Else}', `DeleteRegValue ${KEY}`, '${EndIf}', '${EndIf}',
    'Pop $1', 'StrCpy $BirdLanguageLent 0', '${EndIf}', ...restoresErrors);
  // The installer lends right before it runs the installed uninstaller and takes it back right after,
  // before it judges the exit code, so every outcome (success, failure, cancel, launch error) is covered.
  const leave = between(code, 'Function PageLeaveReinstall', 'FunctionEnd');
  consecutive(leave, 'lent around the in-place uninstaller', 'StrCpy $R1 "$R1 _?=$4"', '!insertmacro BirdLendLanguage', "ExecWait '$R1' $0", '!insertmacro BirdReturnLanguage', '${EndIf}', 'BringToFront', '${IfThen} ${Errors} ${|} StrCpy $0 2 ${|}');
  ordered(leave, 'reinst_uninstall:', '${If} $WixMode = 1', 'ReadRegStr $R1 HKLM "$R6" "UninstallString"', "ExecWait '$R1' $0", '${Else}', '!insertmacro BirdLendLanguage', 'reinst_done:');
  assert.equal(code.match(/!insertmacro BirdLendLanguage/g)?.length, 1, 'one lend (not for an MSI uninstaller)');
  assert.equal(code.match(/!insertmacro BirdReturnLanguage/g)?.length, 1, 'one return');
  ordered(code, '!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"', '!include "installer-language.nsh"', 'Function PageLeaveReinstall');
}

test('an installed uninstaller the installer runs in place finds the language already saved, only while it runs', async () => {
  const [nsi, language] = await templates('installer.nsi', 'installer-language.nsh');
  checkLentLanguage(nsi, language);
  const lend = between(language, '!macro BirdLendLanguage', '!macroend'), back = between(language, '!macro BirdReturnLanguage', '!macroend');
  const swap = (source, from, to) => { assert.ok(source.includes(from), `mutation source missing: ${from}`); return source.replace(from, to); };
  const broken = [
    ['lent only after the uninstaller ran', swap(nsi, "      !insertmacro BirdLendLanguage\n      ExecWait '$R1' $0\n", "      ExecWait '$R1' $0\n      !insertmacro BirdLendLanguage\n"), language, 'lent around'],
    ['never given back', swap(nsi, "      !insertmacro BirdReturnLanguage\n", ''), language, 'lent around'],
    ['given back only after the exit code was judged', swap(swap(nsi, "      !insertmacro BirdReturnLanguage\n", ''), '  reinst_done:', '    !insertmacro BirdReturnLanguage\n  reinst_done:'), language, 'lent around'],
    ['lent to the MSI uninstaller too', swap(nsi, "      ReadRegStr $R1 HKLM \"$R6\" \"UninstallString\"\n", "      ReadRegStr $R1 HKLM \"$R6\" \"UninstallString\"\n      !insertmacro BirdLendLanguage\n"), language, 'one lend'],
    ['lend leaks the error flag (a missing value would read as a failed uninstall)', nsi, swap(language, lend, lend.replace('  ClearErrors\n  ${If} $BirdLentErrors = 1\n    SetErrors\n  ${EndIf}\n', '')), 'lend keeps the error flag'],
    ['lend rewrites a saved language that already matches', nsi, swap(language, lend, lend.replace('  ${If} $1 != $LANGUAGE\n', '  ${If} 1 = 1\n')), 'lend keeps the error flag'],
    ['return overrides what the uninstaller changed', nsi, swap(language, back, back.replace('    ${AndIf} $1 == $LANGUAGE\n', '')), 'return puts back only its own write'],
    ['return keeps the lent value', nsi, swap(language, back, back.replace(/      \$\{If\} \$BirdLentFound = 1\n[\s\S]*?      \$\{EndIf\}\n/, '')), 'return puts back only its own write'],
    ['return leaks the error flag (a successful uninstall would read as failed)', nsi, swap(language, back, back.replace('  ClearErrors\n  ${If} $BirdLentErrors = 1\n    SetErrors\n  ${EndIf}\n', '')), 'return puts back only its own write'],
  ];
  for (const [label, candidate, candidateLanguage, property] of broken) {
    assert.notEqual(candidate + candidateLanguage, nsi + language, `${label}: mutation applied`);
    assert.throws(() => checkLentLanguage(candidate, candidateLanguage), error => error instanceof assert.AssertionError && error.message.includes(property), label);
  }
});

// Issue #345: Windows notification history cleanup failure must be recoverable
// without blurring Host shutdown or backup failures, must report whether
// notifications were cleared accurately, and interactive upgrades over older
// released versions (such as 1.6.0) must pass /UPDATE to the old uninstaller.
test('#345: notification cleanup failure is recoverable, reports state accurately, keeps Host/backup stops distinct, and upgrades pass /UPDATE to older uninstallers', async () => {
  const [nsi, hooks, diag, en, zh] = await templates('installer.nsi', 'installer-hooks.nsh', 'installer-diagnostics.nsh', 'English.nsh', 'SimpChinese.nsh');

  // 1. BirdNoticeProblem sets a non-empty notification state BEFORE writing setup notes,
  //    prints Details one row each (no birdCopy), offers Retry/Ignore/Abort (NOTICE-CLEAR-*)
  //    or Yes/No (NOTICE-MISSING) interactively, persists the skip decision immediately when
  //    Ignore/Yes is chosen, and continues in /S and /P mode with one skip-outcome note.
  const noticeProblem = between(diag, '!macro BirdNoticeProblem', '!macroend');
  ordered(noticeProblem,
    '!define _TB_NOTICE_ID ${__COUNTER__}',
    'StrCpy $BirdNotePhase "${PHASE}"', 'StrCpy $BirdNoteCode "${CODE}"',
    '${IfNot} ${Silent}', '${AndIf} $PassiveMode != 1', 'StrCpy $BirdNoticeState "$(birdNoticeNotCleared)"',
    '${Else}', 'StrCpy $BirdNoticeState "$(birdNoticeSkipped)"', '${EndIf}',
    '!insertmacro BirdNoteCall',
    'StrCpy $BirdMessage "$BirdOperation — ${PHASE}$\\r$\\n${REASON}$\\r$\\n$BirdBackupState$\\r$\\n$BirdNoticeState$\\r$\\n$\\r$\\n${ACTION}$\\r$\\n$\\r$\\nTaroBird ${VERSION} · TB-${CODE} · $(birdCopy)"',
    '${IfNot} ${Silent}', '${AndIf} $PassiveMode != 1',
    'MessageBox MB_ICONEXCLAMATION|MB_YESNO|MB_DEFBUTTON2 "$BirdMessage" /SD IDYES IDYES bird_notice_cont_${_TB_NOTICE_ID}',
    'Abort "$BirdOperation — ${PHASE} (TB-${CODE})"',
    'MessageBox MB_ICONEXCLAMATION|MB_ABORTRETRYIGNORE|MB_DEFBUTTON2 "$BirdMessage" /SD IDIGNORE IDRETRY ${RETRY} IDIGNORE bird_notice_cont_${_TB_NOTICE_ID}',
    'Abort "$BirdOperation — ${PHASE} (TB-${CODE})"',
    'bird_notice_cont_${_TB_NOTICE_ID}:',
    'StrCpy $BirdNoticeState "$(birdNoticeSkipped)"',
    '!insertmacro BirdNoteCall',
    'DetailPrint "$BirdOperation — ${PHASE} — $BirdNoticeState"',
    'Goto ${CONTINUE}',
    '!undef _TB_NOTICE_ID');
  const noticeRows = [...noticeProblem.matchAll(/^\s*DetailPrint "(.*)"$/gm)].map(m => m[1]);
  assert.deepEqual(noticeRows, [
    '$BirdOperation — ${PHASE}', '${REASON}', '$BirdBackupState', '$BirdNoticeState', '${ACTION}',
    'TaroBird ${VERSION} · TB-${CODE}', '$(birdNoteKept)', '$BirdOperation — ${PHASE} — $BirdNoticeState',
  ]);
  for (const row of noticeRows) assert.doesNotMatch(row, /\$BirdMessage|\$\\[rn]|birdCopy/, row);

  // 2. PREUNINSTALL classifies launch failure, exit 0, exit 10, exit 1, exit 2 and other exits
  //    into finite allowlisted TB codes (never raw $R0); preserves exit 0 ("1") vs exit 10 ("none")
  //    separately in the uninstall marker so interrupted retries never misreport "none" as cleared;
  //    and leaves $TaroBotNoticesCleared empty on skip so Section Uninstall removes any stale marker.
  const uninstall = between(hooks, '!macro NSIS_HOOK_PREUNINSTALL', '!macroend');
  const noticeBlock = between(uninstall, 'bird_notice_retry:', '; Back up only after');
  ordered(noticeBlock,
    'StrCpy $BirdNoticeState ""', 'StrCpy $TaroBotNoticesCleared ""',
    'ExecWait \'"$INSTDIR\\${MAINBINARYNAME}.exe" --clear-notification-history\' $R0',
    '${If} ${Errors}', 'ClearErrors', 'StrCpy $BirdReason "$(birdNoticeLaunch)"', 'StrCpy $BirdCode "NOTICE-CLEAR-LAUNCH"',
    '${ElseIf} $R0 = 0', 'StrCpy $BirdNoticeState "$(birdNoticeCleared)"', 'StrCpy $TaroBotNoticesCleared "1"', 'Goto bird_notice_done',
    '${ElseIf} $R0 = 10', 'StrCpy $BirdNoticeState "$(birdNoticeNone)"', 'StrCpy $TaroBotNoticesCleared "none"', 'Goto bird_notice_done',
    '${ElseIf} $R0 = 1', 'StrCpy $BirdReason "$(birdNotice)"', 'StrCpy $BirdCode "NOTICE-CLEAR-1"',
    '${ElseIf} $R0 = 2', 'StrCpy $BirdReason "$(birdNoticeUnavailable)"', 'StrCpy $BirdCode "NOTICE-CLEAR-2"',
    '${Else}', 'StrCpy $BirdReason "$(birdNotice)"', 'StrCpy $BirdCode "NOTICE-CLEAR-OTHER"',
    '!insertmacro BirdNoticeProblem "$(birdNoticeStage)" "$BirdReason" "$(birdNoticeStep)" "$BirdCode" bird_notice_retry bird_notice_skipped',
    '${ElseIf} $R0 ==', 'ReadRegStr $R0 SHCTX "${UNINSTKEY}" "${TAROBOTNOTICESCLEARED}"',
    '${If} $R0 == "1"', 'StrCpy $BirdNoticeState "$(birdNoticeClearedEarlier)"', 'StrCpy $TaroBotNoticesCleared "1"',
    '${ElseIf} $R0 == "none"', 'StrCpy $BirdNoticeState "$(birdNoticeNoneEarlier)"', 'StrCpy $TaroBotNoticesCleared "none"',
    '${Else}', '!insertmacro BirdNoticeProblem "$(birdNoticeStage)" "$(birdNoticeMissing)" "$(birdNoticeMissingStep)" "NOTICE-MISSING" "" bird_notice_skipped',
    'bird_notice_skipped:', 'ClearErrors', 'StrCpy $TaroBotNoticesCleared ""', 'bird_notice_done:');
  assert.doesNotMatch(noticeBlock, /TB-\$R0|NOTICE-CLEAR-\$R0/, 'only finite allowlisted notice codes enter diagnostics and setup notes');
  // Selected data backup option ($TaroBotBackupRequested) is untouched by bird_notice_skipped
  // and still runs immediately after bird_notice_done.
  assert.doesNotMatch(noticeBlock, /TaroBotBackupRequested|DeleteAppDataCheckboxState|BirdBackup/);
  ordered(uninstall, 'bird_notice_done:', '${If} $TaroBotBackupRequested = 1', '!insertmacro BirdBackup');

  // 3. Genuine Host shutdown, App close, Backup and File removal remain fail-closed BirdProblem.
  for (const [label, macroSrc] of [
    ['TaroBotStopLocalHost', between(hooks, '!macro TaroBotStopLocalHost', '!macroend')],
    ['BirdBackup', between(hooks, '!macro BirdBackup', '!macroend')],
    ['BirdDeleteOwnedFile', between(diag, '!macro BirdDeleteOwnedFile', '!macroend')],
  ]) {
    assert.ok(macroSrc.includes('!insertmacro BirdProblem'), `${label} keeps BirdProblem`);
    assert.ok(!macroSrc.includes('BirdNoticeProblem'), `${label} must never use recoverable BirdNoticeProblem`);
  }

  // 4. Interactive upgrade ($R0 = 1) appends /UPDATE when invoking an existing NSIS uninstaller
  //    so released 1.6.0 uninstallers skip TB-NOTICE-CLEAR and keep user data, shortcuts and Run key.
  const leave = nsisCode(between(nsi, 'Function PageLeaveReinstall', 'FunctionEnd'));
  const reinst = between(leave, 'reinst_uninstall:', 'reinst_done:');
  ordered(reinst, 'ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"', '${If} $UpdateMode = 1', '${OrIf} $R0 = 1', 'StrCpy $R1 "$R1 /UPDATE"', '${EndIf}', 'StrCpy $R1 "$R1 _?=$4"');

  // 5. New #345 strings exist, are path-free, and describe failure classes, earlier states, and skip outcomes in both languages.
  const newKeys = [
    'birdNoticeStep', 'birdNoticeMissingStep', 'birdNoticeNone', 'birdNoticeNoneEarlier',
    'birdNoticeLaunch', 'birdNoticeUnavailable', 'birdNoticeNotCleared', 'birdNoticeSkipped',
  ];
  for (const [lang, src] of [['EN', en], ['ZH', zh]]) {
    const strings = new Map([...src.matchAll(/^LangString (bird\w+) \S+ "(.+)"$/gm)].map(m => [m[1], m[2]]));
    for (const key of newKeys) {
      assert.ok(strings.has(key), `${lang} has ${key}`);
      assert.doesNotMatch(strings.get(key), /\$|[\\/]|[A-Za-z]:/, `${lang} ${key} is path-free`);
    }
  }
  assert.match(en, /Ignore.*continue uninstalling without clearing notifications/i);
  assert.match(zh, /忽略.*跳过通知清理并继续卸载/);
  const doc = await readFile(path.join(client, '..', 'docs/client/windows-fresh-install-2026-10-16.md'), 'utf8');
  assert.ok(doc.includes('Recovering existing Windows 1.6.0 installations') && doc.includes('TB-NOTICE-CLEAR'));
  assert.ok(doc.includes('source-confirmed only') && doc.includes('exact failure cause on 1.6.0 remains unknown'));
  assert.ok(doc.includes('Do not uninstall') && doc.includes('In-app update'));
  for (const code of ['TB-NOTICE-CLEAR-LAUNCH', 'TB-NOTICE-CLEAR-1', 'TB-NOTICE-CLEAR-2', 'TB-NOTICE-CLEAR-OTHER', 'TB-NOTICE-MISSING']) {
    assert.ok(doc.includes(code), `doc describes ${code}`);
  }
  const acceptance = await readFile(path.join(TEMPLATE_DIR, 'ACCEPTANCE.md'), 'utf8');
  assert.ok(acceptance.includes('TB-NOTICE-CLEAR-LAUNCH') && acceptance.includes('in-app') && acceptance.includes('source-confirmed only'));
});

// Evaluates the actual NSIS notification-cleanup block (installer-hooks.nsh),
// BirdNoticeProblem macro (installer-diagnostics.nsh) and post-exe marker write
// (installer.nsi) so every branch, setup-notes entry, retry recovery and rerun
// registry transition is verified against the real script source.
function traceNoticeCleanup({ hooks, diag, nsi, en }, scenario) {
  const strings = new Map([...en.replace(/^\uFEFF/, '').matchAll(/^LangString (\S+) \$\{LANG_ENGLISH\} "([^"]*)"$/gm)].map(m => [m[1], m[2]]));
  const macroBody = nsisCode(between(diag, '!macro BirdNoticeProblem PHASE REASON ACTION CODE RETRY CONTINUE', '!macroend'));
  const noticeSrc = nsisCode(between(between(hooks, '!macro NSIS_HOOK_PREUNINSTALL', '!macroend'), 'bird_notice_retry:', 'Pop $R0'));
  const markerSrc = nsisCode(between(nsi.split('Section Uninstall')[1], '!insertmacro BirdDeleteOwnedFile "$INSTDIR\\${MAINBINARYNAME}.exe"', '!include "${TB_RESOURCES_UNINSTALL}"'));

  let macroId = 1;
  const expandMacros = src => src.split('\n').flatMap(raw => {
    const line = raw.trim();
    const call = line.match(/^!insertmacro BirdNoticeProblem "([^"]*)" "([^"]*)" "([^"]*)" "([^"]*)" (\S+) (\S+)$/);
    if (!call) return line ? [line] : [];
    const [, PHASE, REASON, ACTION, CODE, RETRY_RAW, CONTINUE] = call;
    const RETRY = RETRY_RAW === '""' ? '' : RETRY_RAW;
    const id = macroId++;
    const expanded = [];
    let branch = null;
    for (const mRaw of macroBody.split('\n')) {
      const m = mRaw.trim();
      if (!m || m.startsWith('!macro ') || m.startsWith('!define _TB_NOTICE_ID') || m.startsWith('!undef _TB_NOTICE_ID')) continue;
      if (m === '!if "${RETRY}" == ""') { branch = RETRY === ''; continue; }
      if (m === '!else') { branch = !branch; continue; }
      if (m === '!endif') { branch = null; continue; }
      if (branch === false) continue;
      expanded.push(m
        .replaceAll('${PHASE}', PHASE).replaceAll('${REASON}', REASON).replaceAll('${ACTION}', ACTION)
        .replaceAll('${CODE}', CODE).replaceAll('${RETRY}', RETRY).replaceAll('${CONTINUE}', CONTINUE)
        .replaceAll('${_TB_NOTICE_ID}', String(id)));
    }
    return expanded;
  });

  const program = [...expandMacros(noticeSrc), ...markerSrc.split('\n').map(l => l.trim()).filter(Boolean)];
  const labels = new Map();
  program.forEach((line, index) => { if (/^[A-Za-z0-9_]+:$/.test(line)) labels.set(line.slice(0, -1), index); });

  const vars = {
    INSTDIR: 'C:\\Apps\\TaroBird', MAINBINARYNAME: 'tarocub-client', VERSION: '1.6.1',
    BirdOperation: strings.get('birdUninstall'), BirdBackupState: strings.get('birdNotRequested'),
    BirdNoticeState: '', BirdNotePhase: '', BirdNoteCode: '', BirdNoteKept: '0',
    BirdCode: '', BirdReason: '', BirdMessage: '', TaroBotNoticesCleared: '',
    PassiveMode: scenario.passive ? '1' : '0', R0: '',
  };
  const silent = Boolean(scenario.silent);
  let errors = false;
  const reg = {
    deepLink: scenario.deepLink ?? `"${vars.INSTDIR}\\${vars.MAINBINARYNAME}.exe" "%1"`,
    marker: scenario.marker ?? null,
  };
  const execQueue = [...(scenario.execs ?? [])];
  const dialogQueue = [...(scenario.choices ?? [])];
  const notes = [];
  const details = [];
  const dialogs = [];
  let aborted = null;
  let exeDeleted = false;

  const evalText = text => text
    .replace(/\$\{(\w+)\}/g, (_, k) => vars[k] ?? assert.fail(`unknown define ${k}`))
    .replace(/\$\((\w+)\)/g, (_, k) => strings.get(k) ?? assert.fail(`unknown LangString ${k}`))
    .replace(/\$([A-Za-z0-9_]+)/g, (_, k) => (k in vars ? vars[k] : assert.fail(`unknown var $${k}`)))
    .replaceAll('$\\"', '"').replaceAll('$\\r', '\r').replaceAll('$\\n', '\n');
  const unquote = raw => ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")) ? raw.slice(1, -1) : raw);
  const evalCond = cond => {
    if (cond === '${Errors}') return errors;
    if (cond === '${Silent}') return silent;
    if (cond === '${FileExists} "$INSTDIR\\${MAINBINARYNAME}.exe"') return Boolean(scenario.exeExists) && !exeDeleted;
    let m;
    if ((m = cond.match(/^(\S+|"[^"]*"|'[^']*') == (.+)$/))) return evalText(unquote(m[1])).toLowerCase() === evalText(unquote(m[2])).toLowerCase();
    if ((m = cond.match(/^(\S+|"[^"]*"|'[^']*') != (.+)$/))) return evalText(unquote(m[1])) !== evalText(unquote(m[2]));
    if ((m = cond.match(/^\$(\w+) = (\d+)$/))) return Number(vars[m[1]]) === Number(m[2]);
    assert.fail(`unhandled condition: ${cond}`);
  };
  const findMatching = (start, targets) => {
    let depth = 0;
    for (let i = start + 1; i < program.length; i++) {
      const l = program[i];
      if (l.startsWith('${If}') || l.startsWith('${IfNot}')) depth++;
      else if (l === '${EndIf}') { if (depth === 0) return i; depth--; }
      else if (depth === 0 && targets.some(t => l.startsWith(t))) return i;
    }
    assert.fail(`unterminated If from ${program[start]}`);
  };

  let pc = 0, steps = 0;
  const ifStack = [];
  while (pc < program.length) {
    assert.ok(++steps < 500, 'trace loop limit exceeded');
    const line = program[pc];
    if (/^[A-Za-z0-9_]+:$/.test(line) || line.startsWith('SetDetailsPrint ') || line.startsWith('!insertmacro CheckIfAppIsRunning ')) { pc++; continue; }
    if (line === '!insertmacro BirdDeleteOwnedFile "$INSTDIR\\${MAINBINARYNAME}.exe"') { exeDeleted = true; pc++; continue; }
    if (line === 'ClearErrors') { errors = false; pc++; continue; }
    if (line.startsWith('Goto ')) { const target = line.slice(5); assert.ok(labels.has(target), `unknown label ${target}`); ifStack.length = 0; pc = labels.get(target); continue; }
    if (line.startsWith('StrCpy $')) {
      const m = line.match(/^StrCpy \$(\w+) (.*)$/);
      vars[m[1]] = evalText(unquote(m[2]));
      pc++; continue;
    }
    if (line.startsWith('ReadRegStr $R0 ')) {
      if (line.includes('Software\\Classes\\tarocub')) { vars.R0 = reg.deepLink ?? ''; errors = reg.deepLink == null; }
      else if (line.includes('TAROBOTNOTICESCLEARED')) { vars.R0 = reg.marker ?? ''; errors = reg.marker == null; }
      else assert.fail(`unhandled ReadRegStr: ${line}`);
      pc++; continue;
    }
    if (line.startsWith('WriteRegStr SHCTX "${UNINSTKEY}" "${TAROBOTNOTICESCLEARED}" ')) {
      reg.marker = evalText(unquote(line.split('"${TAROBOTNOTICESCLEARED}" ')[1]));
      pc++; continue;
    }
    if (line === 'DeleteRegValue SHCTX "${UNINSTKEY}" "${TAROBOTNOTICESCLEARED}"') {
      errors = reg.marker == null;
      reg.marker = null;
      pc++; continue;
    }
    if (line.startsWith('ExecWait ')) {
      const next = execQueue.shift();
      assert.ok(next, 'unexpected ExecWait');
      if (next.launchError) { errors = true; vars.R0 = ''; }
      else { errors = false; vars.R0 = String(next.exitCode); }
      pc++; continue;
    }
    if (line === '!insertmacro BirdNoteCall') {
      vars.BirdNoteKept = '1';
      notes.push({
        phase: vars.BirdNotePhase,
        code: vars.BirdNoteCode,
        backup: vars.BirdBackupState,
        notice: vars.BirdNoticeState,
        line: `${vars.BirdOperation} — ${vars.BirdNotePhase} · TB-${vars.BirdNoteCode} · ${vars.BirdBackupState}${vars.BirdNoticeState ? ` · ${vars.BirdNoticeState}` : ''} · TaroBird ${vars.VERSION}`,
      });
      pc++; continue;
    }
    if (line.startsWith('DetailPrint ')) { details.push(evalText(unquote(line.slice(12)))); pc++; continue; }
    if (line.startsWith('MessageBox ')) {
      assert.ok(!silent && vars.PassiveMode !== '1', 'MessageBox shown in silent/passive mode');
      dialogs.push(vars.BirdMessage);
      const choice = dialogQueue.shift();
      assert.ok(choice, 'missing interactive dialog choice');
      const afterSd = line.split(/\/SD \S+ /)[1] ?? line;
      const retry = afterSd.match(/IDRETRY (\S+)/)?.[1];
      const cont = afterSd.match(/(?:IDIGNORE|IDYES) (\S+)/)?.[1];
      if (choice === 'retry') { assert.ok(retry && labels.has(retry), `retry label missing: ${retry}`); ifStack.length = 0; pc = labels.get(retry); continue; }
      if (choice === 'continue') { assert.ok(cont && labels.has(cont), `continue label missing: ${cont}`); pc = labels.get(cont); continue; }
      if (choice === 'abort') { pc++; continue; }
      assert.fail(`unknown choice ${choice}`);
    }
    if (line.startsWith('Abort ')) { aborted = evalText(unquote(line.slice(6))); break; }
    if (line.startsWith('${If}') || line.startsWith('${IfNot}')) {
      const negate = line.startsWith('${IfNot}');
      let val = evalCond(line.replace(/^\$\{If(?:Not)?\} /, ''));
      if (negate) val = !val;
      let next = pc + 1;
      while (program[next]?.startsWith('${AndIf}') || program[next]?.startsWith('${OrIf}')) {
        const sub = program[next];
        if (sub.startsWith('${AndIf} ')) val = val && evalCond(sub.slice(9));
        else val = val || evalCond(sub.slice(8));
        next++;
      }
      if (val) { ifStack.push({ taken: true }); pc = next; }
      else { ifStack.push({ taken: false }); pc = findMatching(pc, ['${ElseIf}', '${Else}']); }
      continue;
    }
    if (line.startsWith('${ElseIf} ')) {
      const top = ifStack[ifStack.length - 1];
      if (top.taken) { pc = findMatching(pc, []); continue; }
      let val = evalCond(line.slice(10));
      let next = pc + 1;
      while (program[next]?.startsWith('${AndIf}') || program[next]?.startsWith('${OrIf}')) {
        const sub = program[next];
        if (sub.startsWith('${AndIf} ')) val = val && evalCond(sub.slice(9));
        else val = val || evalCond(sub.slice(8));
        next++;
      }
      if (val) { top.taken = true; pc = next; }
      else { pc = findMatching(pc, ['${ElseIf}', '${Else}']); }
      continue;
    }
    if (line === '${Else}') {
      const top = ifStack[ifStack.length - 1];
      if (top.taken) { pc = findMatching(pc, []); continue; }
      top.taken = true; pc++; continue;
    }
    if (line === '${EndIf}') { ifStack.pop(); pc++; continue; }
    if (line.startsWith(';')) { pc++; continue; }
    assert.fail(`unhandled NSIS line: ${line}`);
  }
  if (!aborted) exeDeleted = true;
  return { aborted, noticeState: vars.BirdNoticeState, clearedVar: vars.TaroBotNoticesCleared, marker: reg.marker, notes, details, dialogs, errors };
}

test('#345: NSIS notice cleanup state-machine trace distinguishes cleared/none/legacy on reruns, classifies failures, and records skip decisions immediately', async () => {
  const [hooks, diag, nsi, en] = await templates('installer-hooks.nsh', 'installer-diagnostics.nsh', 'installer.nsi', 'English.nsh');
  const src = { hooks, diag, nsi, en };

  // 1. Exit 0 (cleared) writes "1"; rerun after interrupted file removal reports cleared earlier.
  const exit0 = traceNoticeCleanup(src, { exeExists: true, execs: [{ exitCode: 0 }] });
  assert.equal(exit0.aborted, null);
  assert.equal(exit0.noticeState, 'Notification history was cleared.');
  assert.equal(exit0.marker, '1');
  assert.equal(exit0.notes.length, 0);
  const rerunCleared = traceNoticeCleanup(src, { exeExists: false, marker: exit0.marker });
  assert.equal(rerunCleared.aborted, null);
  assert.equal(rerunCleared.noticeState, 'Notification history was cleared by the earlier uninstall attempt.');
  assert.equal(rerunCleared.marker, '1');
  assert.equal(rerunCleared.dialogs.length, 0);

  // 2. Exit 10 (ERROR_NOT_FOUND) writes "none"; rerun reports none earlier (NOT cleared earlier, NOT NOTICE-MISSING).
  const exit10 = traceNoticeCleanup(src, { exeExists: true, execs: [{ exitCode: 10 }] });
  assert.equal(exit10.aborted, null);
  assert.equal(exit10.noticeState, 'No Windows notification history was registered to clear.');
  assert.equal(exit10.marker, 'none');
  assert.equal(exit10.notes.length, 0);
  const rerunNone = traceNoticeCleanup(src, { exeExists: false, marker: exit10.marker });
  assert.equal(rerunNone.aborted, null);
  assert.equal(rerunNone.noticeState, 'No notification history was found by the earlier uninstall.');
  assert.equal(rerunNone.marker, 'none');
  assert.equal(rerunNone.dialogs.length, 0);
  assert.equal(rerunNone.notes.length, 0);

  // 3. Finite failure classifications (launch error, exit 1, exit 2, unexpected exit 64) are distinct and never leak raw exit codes.
  for (const [label, exec, expectedCode] of [
    ['launch failure', { launchError: true }, 'NOTICE-CLEAR-LAUNCH'],
    ['exit 1', { exitCode: 1 }, 'NOTICE-CLEAR-1'],
    ['exit 2 (platform unavailable)', { exitCode: 2 }, 'NOTICE-CLEAR-2'],
    ['unexpected exit 64', { exitCode: 64 }, 'NOTICE-CLEAR-OTHER'],
  ]) {
    const aborted = traceNoticeCleanup(src, { exeExists: true, execs: [exec], choices: ['abort'] });
    assert.match(aborted.aborted, new RegExp(`TB-${expectedCode}`), label);
    assert.equal(aborted.notes.length, 1, label);
    assert.equal(aborted.notes[0].code, expectedCode, label);
    assert.equal(aborted.notes[0].notice, 'Windows notification history was not cleared.', label);
    assert.equal(aborted.marker, null, label);
  }

  // 4. Interactive Ignore writes the skip decision immediately (before any later interruption), drops any stale marker, and sets skipped state.
  const ignored = traceNoticeCleanup(src, { exeExists: true, marker: '1', execs: [{ exitCode: 2 }], choices: ['continue'] });
  assert.equal(ignored.aborted, null);
  assert.equal(ignored.marker, null, 'skip must clear any stale marker once exe is removed');
  assert.equal(ignored.noticeState, 'Notification history was not cleared; skipped to continue.');
  assert.equal(ignored.notes.length, 2);
  assert.equal(ignored.notes[0].code, 'NOTICE-CLEAR-2');
  assert.equal(ignored.notes[0].notice, 'Windows notification history was not cleared.');
  assert.equal(ignored.notes[1].code, 'NOTICE-CLEAR-2');
  assert.equal(ignored.notes[1].notice, 'Notification history was not cleared; skipped to continue.');
  // A rerun after interrupted removal following a skip sees no marker and enters NOTICE-MISSING (not cleared/none earlier).
  const rerunAfterSkip = traceNoticeCleanup(src, { exeExists: false, marker: ignored.marker, choices: ['continue'] });
  assert.equal(rerunAfterSkip.aborted, null);
  assert.equal(rerunAfterSkip.notes.at(-1).code, 'NOTICE-MISSING');
  assert.equal(rerunAfterSkip.notes.at(-1).notice, 'Notification history was not cleared; skipped to continue.');

  // 5. /S and /P write one skip-decision note with the exact failure code and show no dialog.
  for (const mode of [{ silent: true }, { passive: true }]) {
    const res = traceNoticeCleanup(src, { exeExists: true, ...mode, execs: [{ launchError: true }] });
    assert.equal(res.aborted, null);
    assert.equal(res.dialogs.length, 0);
    assert.equal(res.notes.length, 1);
    assert.equal(res.notes[0].code, 'NOTICE-CLEAR-LAUNCH');
    assert.equal(res.notes[0].notice, 'Notification history was not cleared; skipped to continue.');
    assert.equal(res.marker, null);
  }

  // 6. Interactive Retry recovering to exit 0 or exit 10 preserves the final succeeded state and marker.
  const retried0 = traceNoticeCleanup(src, { exeExists: true, execs: [{ exitCode: 1 }, { exitCode: 0 }], choices: ['retry'] });
  assert.equal(retried0.aborted, null);
  assert.equal(retried0.notes.length, 1);
  assert.equal(retried0.notes[0].code, 'NOTICE-CLEAR-1');
  assert.equal(retried0.noticeState, 'Notification history was cleared.');
  assert.equal(retried0.marker, '1');

  const retried10 = traceNoticeCleanup(src, { exeExists: true, execs: [{ exitCode: 2 }, { exitCode: 10 }], choices: ['retry'] });
  assert.equal(retried10.aborted, null);
  assert.equal(retried10.notes.length, 1);
  assert.equal(retried10.notes[0].code, 'NOTICE-CLEAR-2');
  assert.equal(retried10.noticeState, 'No Windows notification history was registered to clear.');
  assert.equal(retried10.marker, 'none');
});
