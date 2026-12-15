import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { desktopHostTargetPlan } from '../../../scripts/prepare-desktop-host.mjs';
import { assertLinuxArch, assertLinuxArm64, assertLinuxX64, prepareDesktopPty } from '../../../scripts/prepare-desktop-pty.mjs';
import { releaseArtifactNames } from '../../../scripts/release-artifact-names.mjs';
import { desktopHostDirectory } from '../../../src/host-cli/paths.ts';
import { linuxArtifacts, renderAppRunScript, renderLinuxDesktopEntry, resolveAppImageTool } from '../../scripts/electron-linux-artifacts.mjs';
import { DesktopAutostart, desktopExecArgument } from '../autostart.mjs';
import { DesktopCloudAccount, LINUX_SECRET_SERVICE_REQUIRED, secureVaultStatus } from '../cloud-account.mjs';
import { installDesktopLifecycle, probeLinuxStatusNotifierHost } from '../lifecycle.mjs';
import { DesktopMigration, legacyDesktopPresent } from '../migration-service.mjs';
import { DesktopNotifications } from '../notifications.mjs';
import { captureScreenshot } from '../screenshot.mjs';
import { validProductionLaunch } from '../startup-arguments.mjs';
import { productionPaths } from '../startup-paths.mjs';
import { compareStableVersions, DesktopUpdates, isUpdateCheckDisabled, LinuxNoticeUpdater } from '../updater.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('prepare-desktop-host pins verified Node 24 and sqlite3 checksums for linux-x64 and linux-arm64', () => {
  const x64 = desktopHostTargetPlan('linux', 'x64');
  assert.equal(x64.target, 'linux-x64');
  assert.equal(x64.linux, true);
  assert.equal(x64.windows, false);
  assert.equal(x64.nodeVersion, 'v24.24.0');
  assert.equal(x64.archive, 'node-v24.24.0-linux-x64.tar.gz');
  assert.equal(x64.sha256, 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937');
  assert.equal(x64.outputNodeName, 'node');
  assert.equal(x64.buildHostLauncher, false);
  assert.deepEqual(x64.npmCiArgs, ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--os=linux', '--cpu=x64']);
  assert.deepEqual(x64.sqlite, {
    version: '6.0.1',
    archive: 'sqlite3-v6.0.1-napi-v6-linux-x64.tar.gz',
    sha256: '3b2aba05ec737aeed4d686b7309df57b1c93a217c8d7f3a09aa952a87db071b6',
    url: 'https://github.com/TryGhost/node-sqlite3/releases/download/v6.0.1/sqlite3-v6.0.1-napi-v6-linux-x64.tar.gz',
  });

  const arm64 = desktopHostTargetPlan('linux', 'arm64');
  assert.equal(arm64.target, 'linux-arm64');
  assert.equal(arm64.linux, true);
  assert.equal(arm64.windows, false);
  assert.equal(arm64.nodeVersion, 'v24.24.0');
  assert.equal(arm64.archive, 'node-v24.24.0-linux-arm64.tar.gz');
  assert.equal(arm64.sha256, 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8');
  assert.equal(arm64.outputNodeName, 'node');
  assert.equal(arm64.buildHostLauncher, false);
  assert.deepEqual(arm64.npmCiArgs, ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--os=linux', '--cpu=arm64']);
  assert.deepEqual(arm64.sqlite, {
    version: '6.0.1',
    archive: 'sqlite3-v6.0.1-napi-v6-linux-arm64.tar.gz',
    sha256: '57b036cc4fd1664be6995d8c3d0ed740a89d8eedfa7c07b7198d1551327f6bb9',
    url: 'https://github.com/TryGhost/node-sqlite3/releases/download/v6.0.1/sqlite3-v6.0.1-napi-v6-linux-arm64.tar.gz',
  });

  assert.throws(() => desktopHostTargetPlan('linux', 'riscv64'), /Verified host targets/);
});

test('prepare-desktop-pty verifies Linux x64 and arm64 ELF prebuilds and prunes foreign targets', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tarobird-linux-pty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const realLinuxX64Pty = path.join(repoRoot, 'node_modules/node-pty/prebuilds/linux-x64/pty.node');
  const realLinuxArm64Pty = path.join(repoRoot, 'node_modules/node-pty/prebuilds/linux-arm64/pty.node');
  await assertLinuxX64(realLinuxX64Pty);
  await assertLinuxArch(realLinuxX64Pty, 'x64');
  await assertLinuxArm64(realLinuxArm64Pty);
  await assertLinuxArch(realLinuxArm64Pty, 'arm64');

  // Cross-architecture ELF binaries fail closed.
  await assert.rejects(assertLinuxX64(realLinuxArm64Pty), /Wrong Linux x64 ELF binary/);
  await assert.rejects(assertLinuxArm64(realLinuxX64Pty), /Wrong Linux arm64 ELF binary/);
  await assert.rejects(assertLinuxArch(realLinuxX64Pty, 'riscv64'), /Unsupported Linux ELF architecture/);

  // Reject wrong binary formats (Mach-O, PE, ELF arm64) for x64.
  const badElf = path.join(root, 'arm64.node');
  const arm64Header = Buffer.alloc(24);
  arm64Header.writeUInt32BE(0x7f454c46, 0);
  arm64Header[4] = 2; arm64Header[5] = 1; arm64Header.writeUInt16LE(0x00b7, 18); // EM_AARCH64
  await writeFile(badElf, arm64Header);
  await assert.rejects(assertLinuxX64(badElf), /Wrong Linux x64 ELF binary/);
  await assertLinuxArm64(badElf);

  for (const [arch, sourceFile] of [['x64', realLinuxX64Pty], ['arm64', realLinuxArm64Pty]]) {
    const staged = path.join(root, `host-${arch}`);
    const ptyRoot = path.join(staged, 'node_modules/node-pty');
    await mkdir(path.join(ptyRoot, `prebuilds/linux-${arch}`), { recursive: true });
    await mkdir(path.join(ptyRoot, 'prebuilds/darwin-arm64'), { recursive: true });
    await mkdir(path.join(ptyRoot, 'build/Release'), { recursive: true });
    await writeFile(path.join(ptyRoot, 'LICENSE'), 'MIT');
    await writeFile(path.join(ptyRoot, `prebuilds/linux-${arch}/pty.node`), await readFile(sourceFile));
    await writeFile(path.join(ptyRoot, 'prebuilds/darwin-arm64/pty.node'), 'foreign');
    await writeFile(path.join(ptyRoot, 'build/Release/pty.node'), 'builder-host');

    await prepareDesktopPty(staged, 'linux', arch);
    assert.deepEqual(await readdir(path.join(ptyRoot, 'prebuilds')), [`linux-${arch}`]);
    await assert.rejects(lstat(path.join(ptyRoot, 'build')), { code: 'ENOENT' });
  }
});

test('Linux artifacts produce generic tar.gz + AppImage with .desktop entry, hicolor icons and SHA256SUMS', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tarobird-linux-artifacts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appDir = path.join(root, 'TaroBird-linux-x64');
  await mkdir(path.join(appDir, 'resources/native'), { recursive: true });
  await writeFile(path.join(appDir, 'tarocub-client'), '#!/bin/sh\necho ok\n');
  await chmod(path.join(appDir, 'tarocub-client'), 0o755);
  await writeFile(path.join(appDir, 'resources/native/update-config.json'), '{"linux-updates":{"mode":"notice-only"}}');

  const out = path.join(root, 'out.noindex');
  const appImageCalls = [];
  let appImageDesktopContent = '';
  const stubRun = (command, args, options) => {
    if (command === 'fake-appimagetool') {
      appImageCalls.push({ args, arch: options.env.ARCH });
      const [flag, appDirStage, outFile] = args;
      assert.equal(flag, '--no-appstream');
      assert.equal(options.env.ARCH, 'x86_64');
      // Verify the staged AppDir contains AppRun, desktop entry, icon and binary before emitting output.
      const entries = execFileSync('ls', ['-la', appDirStage], { encoding: 'utf8' });
      assert.match(entries, /AppRun/);
      assert.match(entries, /tarobird\.desktop/);
      assert.match(entries, /tarobird\.png/);
      assert.match(entries, /\.DirIcon/);
      appImageDesktopContent = execFileSync('cat', [path.join(appDirStage, 'tarobird.desktop')], { encoding: 'utf8' });
      return execFileSync(process.execPath, ['-e', `require('node:fs').writeFileSync(process.argv[1], 'APPIMAGE-STUB')`, outFile]);
    }
    return execFileSync(command, args, { encoding: 'utf8', ...options });
  };

  const result = await linuxArtifacts({
    appDir,
    out,
    version: '1.9.0',
    appImageTool: 'fake-appimagetool',
    runCommand: stubRun,
  });

  const names = releaseArtifactNames('1.9.0');
  assert.equal(path.basename(result.tarball), names.linuxTarball);
  assert.equal(path.basename(result.appImage), names.linuxAppImage);
  assert.equal(appImageCalls.length, 1);

  const tarEntries = execFileSync('tar', ['-tzf', result.tarball], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(tarEntries.includes('TaroBird-1.9.0-linux-x64/tarocub-client'));
  assert.ok(tarEntries.includes('TaroBird-1.9.0-linux-x64/tarobird'));
  assert.ok(tarEntries.includes('TaroBird-1.9.0-linux-x64/share/applications/tarobird.desktop'));
  for (const size of ['32x32', '64x64', '128x128', '256x256', '512x512']) {
    assert.ok(tarEntries.includes(`TaroBird-1.9.0-linux-x64/share/icons/hicolor/${size}/apps/tarobird.png`), size);
  }
  const desktopContent = execFileSync('tar', ['-xOzf', result.tarball, 'TaroBird-1.9.0-linux-x64/share/applications/tarobird.desktop'], { encoding: 'utf8' });
  assert.match(desktopContent, /MimeType=x-scheme-handler\/tarobird;x-scheme-handler\/tarocub;/);
  assert.match(desktopContent, /Exec=tarocub-client %U/);
  assert.doesNotMatch(desktopContent, /^TryExec=/m, 'generic tarball .desktop must omit TryExec so desktop menus do not hide unpacked installs');
  assert.doesNotMatch(appImageDesktopContent, /^TryExec=/m, 'AppImage root .desktop must omit TryExec so desktop menus do not hide AppImage installs');
  assert.match(renderLinuxDesktopEntry(desktopContent, { tryExec: '/usr/bin/tarocub-client' }), /^TryExec=\/usr\/bin\/tarocub-client$/m);

  // Back-to-back builds on the same output directory succeed and leave zero orphaned staging directories.
  const secondResult = await linuxArtifacts({
    appDir,
    out,
    version: '1.9.0',
    appImageTool: 'fake-appimagetool',
    runCommand: stubRun,
  });
  assert.equal(secondResult.appImage, result.appImage);
  const outEntries = (await readdir(out)).sort();
  assert.deepEqual(outEntries, [names.linuxAppImage, names.linuxTarball, 'SHA256SUMS', 'linux-artifacts.json'].sort());

  // Failed appimagetool invocation also cleans up staging directories in finally.
  const failOut = path.join(root, 'out-fail.noindex');
  await assert.rejects(
    linuxArtifacts({
      appDir,
      out: failOut,
      version: '1.9.0',
      appImageTool: 'failing-appimagetool',
      runCommand: (command, args, options) => {
        if (command === 'failing-appimagetool') throw new Error('appimagetool crashed');
        return execFileSync(command, args, { encoding: 'utf8', ...options });
      },
    }),
    /appimagetool crashed/,
  );
  assert.equal((await readdir(failOut)).some(name => name.startsWith('tar-stage-') || name.includes('.AppDir.noindex')), false);

  const sums = await readFile(path.join(out, 'SHA256SUMS'), 'utf8');
  assert.match(sums, new RegExp(names.linuxTarball));
  assert.match(sums, new RegExp(names.linuxAppImage));

  // --no-appimage produces only tar.gz; missing appimagetool fails closed when AppImage is requested.
  const outTarOnly = path.join(root, 'out-tar-only.noindex');
  const tarOnly = await linuxArtifacts({ appDir, out: outTarOnly, version: '1.9.0', skipAppImage: true });
  assert.equal(tarOnly.appImageSkipped, true);
  assert.equal(tarOnly.artifacts.length, 1);
  assert.deepEqual((await readdir(outTarOnly)).sort(), [names.linuxTarball, 'SHA256SUMS', 'linux-artifacts.json'].sort());

  assert.equal(resolveAppImageTool({}, { probe: () => ({ error: new Error('ENOENT'), status: null }) }), undefined);
  await assert.rejects(
    linuxArtifacts({ appDir, out: path.join(root, 'out-missing-tool.noindex'), version: '1.9.0', appImageTool: null }),
    /appimagetool is required.*--no-appimage/,
  );

  // Linux arm64 emits distinct arm64 tarball/AppImage filenames, root folder, and ARCH=aarch64.
  const probedArm64 = [];
  assert.equal(
    resolveAppImageTool({}, {
      arch: 'arm64',
      hostArch: 'arm64',
      probe: cmd => {
        probedArm64.push(cmd);
        return cmd === 'appimagetool-aarch64.AppImage' ? { status: 0 } : { error: new Error('ENOENT'), status: null };
      },
    }),
    'appimagetool-aarch64.AppImage',
  );
  assert.deepEqual(probedArm64, ['appimagetool', 'appimagetool-aarch64.AppImage']);

  const probedCross = [];
  assert.equal(
    resolveAppImageTool({}, {
      arch: 'arm64',
      hostArch: 'x64',
      probe: cmd => {
        probedCross.push(cmd);
        return cmd === 'appimagetool-x86_64.AppImage' ? { status: 0 } : { error: new Error('ENOENT'), status: null };
      },
    }),
    'appimagetool-x86_64.AppImage',
  );
  assert.deepEqual(probedCross, ['appimagetool', 'appimagetool-x86_64.AppImage']);

  const arm64Out = path.join(root, 'out-arm64.noindex');
  const arm64Calls = [];
  const arm64Result = await linuxArtifacts({
    appDir,
    out: arm64Out,
    version: '1.9.0',
    arch: 'arm64',
    appImageTool: 'fake-appimagetool-aarch64',
    runCommand: (command, args, options) => {
      if (command === 'fake-appimagetool-aarch64') {
        arm64Calls.push({ args, arch: options.env.ARCH });
        return execFileSync(process.execPath, ['-e', `require('node:fs').writeFileSync(process.argv[1], 'APPIMAGE-ARM64-STUB')`, args[2]]);
      }
      return execFileSync(command, args, { encoding: 'utf8', ...options });
    },
  });
  const arm64Names = releaseArtifactNames('1.9.0', { linuxArch: 'arm64' });
  assert.equal(arm64Result.arch, 'arm64');
  assert.equal(path.basename(arm64Result.tarball), arm64Names.linuxTarball);
  assert.equal(path.basename(arm64Result.appImage), arm64Names.linuxAppImage);
  assert.equal(arm64Names.linuxTarball, 'TaroBird_1.9.0_linux_arm64.tar.gz');
  assert.equal(arm64Names.linuxAppImage, 'TaroBird_1.9.0_arm64.AppImage');
  assert.deepEqual(arm64Calls.map(call => call.arch), ['aarch64']);
  const arm64Entries = execFileSync('tar', ['-tzf', arm64Result.tarball], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(arm64Entries.includes('TaroBird-1.9.0-linux-arm64/tarocub-client'));
  assert.ok(arm64Entries.includes('TaroBird-1.9.0-linux-arm64/share/applications/tarobird.desktop'));
  const arm64Sums = await readFile(path.join(arm64Out, 'SHA256SUMS'), 'utf8');
  assert.match(arm64Sums, /TaroBird_1\.9\.0_linux_arm64\.tar\.gz/);
  assert.match(arm64Sums, /TaroBird_1\.9\.0_arm64\.AppImage/);
  await assert.rejects(linuxArtifacts({ appDir, out: path.join(root, 'out-bad-arch.noindex'), version: '1.9.0', arch: 'riscv64', skipAppImage: true }), /Unsupported Linux architecture/);
});

test('AppImage AppRun explains a missing user-namespace sandbox instead of letting Electron abort, and never adds --no-sandbox', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tarobird-apprun-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), appDir = path.join(root, 'AppDir'), dialog = path.join(root, 'dialog.txt');
  await mkdir(bin, { recursive: true }); await mkdir(path.join(appDir, 'usr/lib/tarobird'), { recursive: true });
  await writeFile(path.join(appDir, 'AppRun'), renderAppRunScript(), { mode: 0o755 });
  await writeFile(path.join(appDir, 'usr/lib/tarobird/tarocub-client'), '#!/bin/sh\necho "client:$*"\n', { mode: 0o755 });
  await writeFile(path.join(bin, 'unshare'), '#!/bin/sh\n[ "$*" = "-Ur true" ] || exit 2\nexit "${FAKE_UNSHARE_STATUS:-0}"\n', { mode: 0o755 });
  await writeFile(path.join(bin, 'zenity'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dialog}'\n`, { mode: 0o755 });
  assert.doesNotMatch(renderAppRunScript(), /exec .*--no-sandbox/);
  const run = (args, status, lang = 'en_US.UTF-8') => {
    try {
      return { code: 0, stdout: execFileSync('sh', [path.join(appDir, 'AppRun'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: `${bin}:/usr/bin:/bin`, LANG: lang, DISPLAY: ':0', FAKE_UNSHARE_STATUS: String(status) } }) };
    } catch (error) { return { code: error.status, stdout: error.stdout, stderr: error.stderr }; }
  };
  const blocked = run(['tarobird://pair?data=x'], 1);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /user namespaces[\s\S]*chmod 4755 chrome-sandbox/);
  assert.doesNotMatch(blocked.stdout, /client:/, 'Electron is not started without a sandbox');
  assert.match(await readFile(dialog, 'utf8'), /--error[\s\S]*AppImage/);
  assert.match(run([], 1, 'zh_CN.UTF-8').stderr, /非特权用户命名空间/);
  assert.match(run([], 1, 'ja_JP.UTF-8').stderr, /非特権ユーザー名前空間/);
  // The person's own explicit choice is respected; nothing else adds the flag.
  assert.equal(run(['--no-sandbox'], 1).stdout.trim(), 'client:--no-sandbox');
  const procBlocks = ['/proc/sys/kernel/unprivileged_userns_clone', '/proc/sys/user/max_user_namespaces']
    .some(file => { try { return execFileSync('cat', [file], { encoding: 'utf8' }).trim() === '0'; } catch { return false; } });
  if (!procBlocks) assert.equal(run(['--flag'], 0).stdout.trim(), 'client:--flag');
});

test('Linux productionPaths shares the exact XDG Host directory with tarobot CLI', () => {
  const defaultPaths = productionPaths({
    platform: 'linux',
    appData: '/home/alice/.config',
    home: '/home/alice',
    resources: '/opt/tarobird/resources',
  });
  assert.equal(defaultPaths.hostStateDir, '/home/alice/.local/share/com.tarobot.client');
  assert.equal(defaultPaths.stateDir, '/home/alice/.local/share/com.tarobot.client');
  assert.deepEqual(defaultPaths.legacyWebviewDirs, []);
  assert.equal(path.posix.join(defaultPaths.hostStateDir, 'host'), desktopHostDirectory('linux', '/home/alice', {}));

  const customXdg = productionPaths({
    platform: 'linux',
    appData: '/home/alice/.config',
    home: '/home/alice',
    xdgDataHome: '/srv/data/alice',
    resources: '/opt/tarobird/resources',
  });
  assert.equal(customXdg.hostStateDir, '/srv/data/alice/com.tarobot.client');
  assert.equal(
    path.posix.join(customXdg.hostStateDir, 'host'),
    desktopHostDirectory('linux', '/home/alice', { XDG_DATA_HOME: '/srv/data/alice' }),
  );

  // Relative XDG_DATA_HOME falls back to $HOME/.local/share just like the CLI.
  const relativeXdg = productionPaths({
    platform: 'linux',
    home: '/home/alice',
    xdgDataHome: 'relative/share',
    resources: '/opt/tarobird/resources',
  });
  assert.equal(relativeXdg.hostStateDir, '/home/alice/.local/share/com.tarobot.client');
  assert.throws(() => productionPaths({ platform: 'linux', resources: '/opt/tarobird/resources' }), /desktop_paths_unavailable/);
});

test('LinuxNoticeUpdater notifies with release link, never self-replaces, and respects disable switches', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tarobird-linux-updater-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configFile = path.join(root, 'update-config.json');
  await writeFile(configFile, JSON.stringify({
    'linux-updates': {
      mode: 'notice-only',
      disabled: false,
      repository: 'cloveric/tarobird',
      releasesUrl: 'https://github.com/cloveric/tarobird/releases/latest',
    },
  }));

  assert.equal(compareStableVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareStableVersions('1.9.0', '1.9.0'), 0);
  assert.equal(compareStableVersions('1.8.9', '1.9.0'), -1);

  const requests = [];
  let releasePayload = {
    tag_name: 'v1.10.0',
    html_url: 'https://github.com/cloveric/tarobird/releases/tag/v1.10.0',
    body: 'Linux Phase 1 release notes',
    draft: false,
    prerelease: false,
  };
  const updater = new LinuxNoticeUpdater({ configFile, appVersion: '1.9.0' }, {
    env: {},
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify(releasePayload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  let relaunched = 0, quits = 0, prepared = 0;
  const service = new DesktopUpdates({ isDestroyed: () => false, webContents: { send() {} } }, updater, {
    version: '1.9.0',
    relaunch: () => { relaunched++; },
    quit: () => { quits++; },
    beforeInstall: () => { prepared++; },
  });

  const info = await service.request('github_update_info', {});
  assert.deepEqual(info, {
    configured: true,
    version: '1.9.0',
    provider: 'linux-notice',
    authenticated: false,
    public: true,
    noticeOnly: true,
    releaseUrl: 'https://github.com/cloveric/tarobird/releases/latest',
  });

  const offer = await service.request('github_update_check', {});
  assert.deepEqual(offer, {
    offerId: 'linux-1-10-0',
    version: '1.10.0',
    body: 'Linux Phase 1 release notes',
    noticeOnly: true,
    releaseUrl: 'https://github.com/cloveric/tarobird/releases/tag/v1.10.0',
  });
  assert.equal(requests[0].url, 'https://api.github.com/repos/cloveric/tarobird/releases/latest');
  assert.equal(requests[0].init.redirect, 'error');

  // Never attempts download or in-App self-replace.
  await assert.rejects(service.request('github_update_download', { offerId: 'linux-1-10-0' }), /linux_update_notice_only/);
  await assert.rejects(service.request('github_update_install', { offerId: 'linux-1-10-0' }), /linux_update_notice_only/);
  assert.equal(prepared, 0);
  assert.equal(relaunched, 0);
  assert.equal(quits, 0);

  // Untrusted html_url is clamped to the repository's official releases page.
  releasePayload = { tag_name: 'v1.11.0', html_url: 'https://evil.example/download', draft: false, prerelease: false };
  const clamped = await service.request('github_update_check', {});
  assert.equal(clamped.releaseUrl, 'https://github.com/cloveric/tarobird/releases/latest');

  // Same or older version, draft, or prerelease reports no update.
  for (const ignored of [
    { tag_name: 'v1.9.0', draft: false, prerelease: false },
    { tag_name: 'v2.0.0', draft: true, prerelease: false },
    { tag_name: 'v2.0.0', draft: false, prerelease: true },
  ]) {
    releasePayload = ignored;
    assert.equal(await service.request('github_update_check', {}), null);
  }

  // Disable switch via env, config, or metadata suppresses update checks with zero network requests.
  let disabledFetches = 0;
  for (const [cfg, env] of [
    [{ configFile, appVersion: '1.9.0' }, { TAROBIRD_DISABLE_UPDATE_CHECK: '1' }],
    [{ configFile, appVersion: '1.9.0' }, { TAROBOT_DISABLE_UPDATE_CHECK: 'true' }],
    [{ configFile, appVersion: '1.9.0', metadata: { disableUpdateCheck: true } }, {}],
  ]) {
    const disabledUpdater = new LinuxNoticeUpdater(cfg, { env, fetchImpl: async () => { disabledFetches++; throw new Error('must not fetch'); } });
    const disabledService = new DesktopUpdates({ isDestroyed: () => false, webContents: { send() {} } }, disabledUpdater, { version: '1.9.0' });
    const disabledInfo = await disabledService.request('github_update_info', {});
    assert.equal(disabledInfo.configured, false);
    assert.equal(disabledInfo.disabledByPolicy, true);
    await assert.rejects(disabledService.request('github_update_check', {}), /github_update_configuration/);
  }
  const disabledConfigFile = path.join(root, 'disabled-update-config.json');
  await writeFile(disabledConfigFile, JSON.stringify({ 'linux-updates': { mode: 'disabled', disabled: true } }));
  const configDisabled = new LinuxNoticeUpdater({ configFile: disabledConfigFile, appVersion: '1.9.0' }, { env: {}, fetchImpl: async () => { disabledFetches++; throw new Error('must not fetch'); } });
  assert.equal((await configDisabled.call('info')).disabledByPolicy, true);

  // Without a release repository set at build time, checks stay off with a clear state.
  for (const linuxUpdates of [{ mode: 'unconfigured' }, { mode: 'notice-only', disabled: false }]) {
    const missingFile = path.join(root, 'missing-repository-config.json');
    await writeFile(missingFile, JSON.stringify({ 'linux-updates': linuxUpdates }));
    const missing = new LinuxNoticeUpdater({ configFile: missingFile, appVersion: '1.9.0' }, { env: {}, fetchImpl: async () => { disabledFetches++; throw new Error('must not fetch'); } });
    const missingService = new DesktopUpdates({ isDestroyed: () => false, webContents: { send() {} } }, missing, { version: '1.9.0' });
    assert.deepEqual(await missingService.request('github_update_info', {}), {
      configured: false, version: '1.9.0', provider: 'linux-notice', authenticated: false, noticeOnly: true, releaseRepositoryMissing: true,
    });
    await assert.rejects(missingService.request('github_update_check', {}), /github_update_configuration/);
  }
  assert.equal(disabledFetches, 0);
  assert.equal(isUpdateCheckDisabled({ env: { TAROBIRD_DISABLE_UPDATE_CHECK: '1' } }), true);
});

test('DesktopCloudAccount refuses Linux basic_text safeStorage fallback and accepts GNOME Keyring / KWallet', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'tarobird-linux-secret-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const origin = 'https://cloud.example.test';
  const session = { accessToken: `tb_device_${'A'.repeat(43)}`, expiresAt: new Date(Date.now() + 60_000).toISOString() };

  for (const backend of ['basic_text', 'unknown', undefined]) {
    let encryptedCalls = 0;
    const store = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => backend,
      encryptString: () => { encryptedCalls++; return Buffer.from('plain'); },
      decryptString: () => '{}',
    };
    assert.equal(secureVaultStatus(store, 'linux').secure, false);
    assert.equal(secureVaultStatus(store, 'linux').reason, LINUX_SECRET_SERVICE_REQUIRED);

    const account = new DesktopCloudAccount({ origin, profile, safeStorage: store, platform: 'linux' });
    assert.deepEqual(await account.perform({ action: 'capabilities' }, () => true), {
      available: true,
      vaultUnavailableReason: LINUX_SECRET_SERVICE_REQUIRED,
    });
    await assert.rejects(account.perform({ action: 'saveSession', ...session }, () => true), new RegExp(LINUX_SECRET_SERVICE_REQUIRED));
    await assert.rejects(account.perform({ action: 'loadSession' }, () => true), new RegExp(LINUX_SECRET_SERVICE_REQUIRED));
    assert.equal(encryptedCalls, 0, 'must never invoke encryptString when backend is basic_text');
    assert.deepEqual(await readdir(profile), [], 'must never write credentials to disk in plain text');
  }

  for (const backend of ['gnome_libsecret', 'kwallet6']) {
    const store = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => backend,
      encryptString: raw => Buffer.from(Buffer.from(raw).toString('base64')),
      decryptString: bytes => Buffer.from(bytes.toString(), 'base64').toString(),
    };
    assert.equal(secureVaultStatus(store, 'linux').secure, true);
    const account = new DesktopCloudAccount({ origin, profile, safeStorage: store, platform: 'linux' });
    assert.deepEqual(await account.perform({ action: 'capabilities' }, () => true), { available: true });
    await account.perform({ action: 'saveSession', ...session }, () => true);
    assert.deepEqual(await account.perform({ action: 'loadSession' }, () => true), { session });
    await account.perform({ action: 'clearSession' }, () => true);
  }
});

test('Linux desktop integration: tarobird:// protocol, graceful tray degradation, notifications, and XDG autostart', async t => {
  // 1. Production launch validation for tarobird:// and tarocub:// on Linux.
  assert.equal(validProductionLaunch(['/opt/TaroBird/tarocub-client'], true, 'linux'), true);
  assert.equal(validProductionLaunch(['/opt/TaroBird/tarocub-client', 'tarobird://conversation/c1'], true, 'linux'), true);
  assert.equal(validProductionLaunch(['/opt/TaroBird/tarocub-client', 'tarobird://pair?data=%7B%7D'], true, 'linux'), true);
  assert.equal(validProductionLaunch(['/opt/TaroBird/tarocub-client', '--remote-debugging-port=9222'], true, 'linux'), false);
  // Other platforms keep accepting only tarocub:// conversation/notification links.
  for (const platform of ['darwin', 'win32']) {
    assert.equal(validProductionLaunch(['/app', 'tarocub://conversation/c1'], true, platform), true, platform);
    assert.equal(validProductionLaunch(['/app', 'tarobird://conversation/c1'], true, platform), false, platform);
    assert.equal(validProductionLaunch(['/app', 'tarocub://pair?data=%7B%7D'], true, platform), false, platform);
  }

  // 2. Lifecycle: protocol registration + graceful degradation when Tray fails on Linux.
  const schemes = [], events = [];
  const app = new EventEmitter();
  const window = new EventEmitter();
  Object.assign(app, {
    isReady: () => true,
    getLocale: () => 'zh-CN',
    quit: () => { events.push('quit'); app.emit('before-quit', { preventDefault() {} }); },
    relaunch: () => events.push('relaunch'),
    setAsDefaultProtocolClient: scheme => schemes.push(scheme),
  });
  Object.assign(window, {
    webContents: Object.assign(new EventEmitter(), { send: (...args) => events.push(['send', ...args]) }),
    isDestroyed: () => false,
    isMinimized: () => false,
    show: () => events.push('show'),
    focus: () => events.push('focus'),
    hide: () => events.push('hide'),
  });
  const lifecycle = installDesktopLifecycle({
    app,
    Menu: { buildFromTemplate: value => value, setApplicationMenu: value => events.push(['menu', value]) },
    Tray: class BrokenTray { constructor() { throw new Error('libappindicator unavailable'); } },
    nativeImage: { createFromPath: () => ({ resize: () => ({ isEmpty: () => false }) }) },
    globalShortcut: { register: () => true, unregisterAll() {} },
    dialog: { showMessageBoxSync: () => 0, showMessageBox: async () => {} },
  }, {
    platform: 'linux',
    production: true,
    icon: '/opt/TaroBird/icon.png',
    probeLinuxTrayHost: async () => true,
    createWindow: async opts => { window.options = opts; return window; },
  });
  app.emit('second-instance', {}, ['/opt/TaroBird/tarocub-client', 'tarobird://pair?data=abc']);
  const started = await lifecycle.start();
  assert.equal(started.trayAvailable, false);
  assert.deepEqual(schemes, ['tarocub', 'tarobird']);
  assert.deepEqual(window.options.launchLinks(), ['tarobird://pair?data=abc']);

  // Closing the window without a tray must quit cleanly instead of hiding the only window.
  let prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(events.includes('hide'), false);
  assert.equal(events.includes('quit'), true);

  // 3. Linux Freedesktop notifications via Electron.Notification.
  const emitted = [], shown = [];
  class FakeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(opts) { super(); this.opts = opts; this.closed = false; shown.push(this); }
    show() {}
    close() { this.closed = true; this.emit('close'); }
  }
  const notifications = new DesktopNotifications(window, undefined, (name, payload) => emitted.push([name, payload]), {
    platform: 'linux',
    Notification: FakeNotification,
    icon: '/opt/TaroBird/icon.png',
  });
  assert.equal(await notifications.request('desktop_notifications_supported', {}), true);
  assert.equal(await notifications.request('desktop_notification_permission', { request: false }), 'granted');
  const docId = await notifications.request('desktop_notification_context', {});
  const hostId = `hub_${'a'.repeat(64)}`;
  await notifications.request('desktop_notification_show', {
    documentId: docId,
    notice: { id: 'n1', hostId, conversationId: 'conv1', messageId: 'msg1', title: 'TaroCub', body: 'Hello from Linux', kind: 'answer', at: Date.now() },
  });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].opts.title, 'TaroBird');
  shown[0].emit('click');
  const action = await notifications.request('desktop_notification_peek', {});
  assert.equal(action.target.conversationId, 'conv1');
  assert.equal(emitted[0][0], 'tarocub-notification-action');
  await notifications.request('desktop_notification_ack', { id: action.id });
  assert.equal(await notifications.request('desktop_notification_peek', {}), null);
  notifications.dispose();

  // 4. Linux XDG autostart (including $APPIMAGE path retention).
  const homeRoot = await mkdtemp(path.join(tmpdir(), 'tarobird-linux-autostart-'));
  t.after(() => rm(homeRoot, { recursive: true, force: true }));
  const xdgConfigHome = path.join(homeRoot, 'xdg-config');
  const autostart = new DesktopAutostart({ getPath: () => homeRoot }, {
    production: true,
    platform: 'linux',
    home: homeRoot,
    xdgConfigHome,
    executable: '/tmp/.mount_TaroBi123/usr/lib/tarobird/tarocub-client',
    appImage: '/home/alice/Apps/TaroBird_1.9.0_x64.AppImage',
  });
  assert.equal(await autostart.get(), false);
  await autostart.set(true);
  assert.equal(await autostart.get(), true);
  const desktopEntry = await readFile(path.join(xdgConfigHome, 'autostart/tarobird.desktop'), 'utf8');
  assert.match(desktopEntry, /Exec="\/home\/alice\/Apps\/TaroBird_1\.9\.0_x64\.AppImage"/);
  await autostart.set(false);
  assert.equal(await autostart.get(), false);
  await assert.rejects(lstat(path.join(xdgConfigHome, 'autostart/tarobird.desktop')), { code: 'ENOENT' });
  // Exec= follows the Desktop Entry spec: quoted-argument escapes, %% and string-value backslashes.
  const unusual = '/opt/Tool Box/Apps/Ta$ro\\Bird "100%" `x`.AppImage';
  const special = new DesktopAutostart({ getPath: () => homeRoot }, { production: true, platform: 'linux', home: homeRoot, xdgConfigHome, executable: '/tmp/.mount_x/tarocub-client', appImage: unusual });
  await special.set(true);
  const specialEntry = await readFile(path.join(xdgConfigHome, 'autostart/tarobird.desktop'), 'utf8');
  const execValue = /^Exec=(.*)$/m.exec(specialEntry)[1];
  assert.equal(execValue, '"/opt/Tool Box/Apps/Ta\\\\$ro\\\\\\\\Bird \\\\"100%%\\\\" \\\\`x\\\\`.AppImage"');
  // Reader order: string unescape, then %% → %, then the quoted-argument unescape.
  const decoded = execValue.replace(/\\(.)/g, (_, c) => ({ s: ' ', n: '\n', t: '\t', r: '\r' })[c] ?? c).replaceAll('%%', '%').slice(1, -1).replace(/\\(["`$\\])/g, '$1');
  assert.equal(decoded, unusual);
  assert.equal(desktopExecArgument('/opt/TaroBird/tarocub-client'), '"/opt/TaroBird/tarocub-client"');
  assert.equal(await special.get(), true);
  await special.set(false);
  // Ensure readlink import is exercised cleanly via symlink check on foreign entry
  await mkdir(path.join(xdgConfigHome, 'autostart'), { recursive: true });
  await writeFile(path.join(xdgConfigHome, 'autostart/tarobird.desktop'), '[Desktop Entry]\nName=Other\n');
  await assert.rejects(autostart.get(), /autostart_configuration_conflict/);
  assert.equal(typeof readlink, 'function');
});

test('Linux StatusNotifier probe fails closed without an active host and prevents stranding non-throwing Tray windows', async () => {
  // Missing DBUS_SESSION_BUS_ADDRESS fails closed without spawning a subprocess.
  let spawned = 0;
  assert.equal(await probeLinuxStatusNotifierHost({}, { exec: async () => { spawned++; return { stdout: '(true,)' }; } }), false);
  assert.equal(spawned, 0);

  const busEnv = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
  // Owner absent -> false without querying Properties.Get.
  const calls = [];
  assert.equal(await probeLinuxStatusNotifierHost(busEnv, {
    exec: async (cmd, args) => { calls.push([cmd, args]); return { stdout: '(false,)\n' }; },
  }), false);
  assert.equal(calls.length, 1);

  // Owner present, IsStatusNotifierHostRegistered = false -> false.
  assert.equal(await probeLinuxStatusNotifierHost(busEnv, {
    exec: async (_cmd, args) => ({ stdout: args.includes('org.freedesktop.DBus.NameHasOwner') ? '(true,)\n' : '(<false>,)\n' }),
  }), false);

  // Owner present and host registered via gdbus -> true.
  assert.equal(await probeLinuxStatusNotifierHost(busEnv, {
    exec: async (_cmd, args) => ({ stdout: args.includes('org.freedesktop.DBus.NameHasOwner') ? '(true,)\n' : '(<true>,)\n' }),
  }), true);

  // Falls back to dbus-send when gdbus is missing (ENOENT).
  assert.equal(await probeLinuxStatusNotifierHost(busEnv, {
    exec: async (cmd, args) => {
      if (cmd === 'gdbus') throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      return { stdout: args.includes('org.freedesktop.DBus.NameHasOwner') ? '   boolean true\n' : '   variant       boolean true\n' };
    },
  }), true);

  // Non-throwing Tray (real Electron behavior on vanilla GNOME / WSLg) must NOT hide on close when probe reports unavailable.
  let trayConstructed = 0;
  class SilentTray extends EventEmitter {
    constructor() { super(); trayConstructed++; }
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  }
  const events = [];
  const app = Object.assign(new EventEmitter(), {
    isReady: () => true,
    getLocale: () => 'en',
    quit: () => events.push('quit'),
    relaunch: (...args) => events.push(['relaunch', ...args]),
    setAsDefaultProtocolClient() {},
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send() {} }),
    isDestroyed: () => false,
    isMinimized: () => false,
    show: () => events.push('show'),
    focus: () => events.push('focus'),
    hide: () => events.push('hide'),
  });
  const lifecycle = installDesktopLifecycle({
    app,
    Menu: { buildFromTemplate: v => v, setApplicationMenu() {} },
    Tray: SilentTray,
    nativeImage: { createFromPath: () => ({ resize: () => ({ isEmpty: () => false }) }) },
    globalShortcut: { register: () => true, unregisterAll() {} },
    dialog: { showMessageBoxSync: () => 0, showMessageBox: async () => {} },
  }, {
    platform: 'linux',
    icon: '/opt/TaroBird/icon.png',
    probeLinuxTrayHost: async () => false,
    createWindow: async () => win,
  });
  const started = await lifecycle.start();
  assert.equal(started.trayAvailable, false);
  assert.equal(trayConstructed, 0);
  let prevented = false;
  win.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(events.includes('hide'), false);
  assert.equal(events.includes('quit'), true);
});

test('Linux AppImage restart relaunches $APPIMAGE instead of the ephemeral mount binary', async () => {
  const runRestart = async env => {
    const relaunches = [];
    const app = Object.assign(new EventEmitter(), {
      isReady: () => true,
      getLocale: () => 'en',
      quit() {},
      relaunch: (...args) => relaunches.push(args),
      setAsDefaultProtocolClient() {},
    });
    const win = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { send() {} }),
      isDestroyed: () => false,
      isMinimized: () => false,
      show() {},
      focus() {},
      hide() {},
    });
    const lifecycle = installDesktopLifecycle({
      app,
      Menu: { buildFromTemplate: v => v, setApplicationMenu() {} },
      globalShortcut: { register: () => true, unregisterAll() {} },
      dialog: { showMessageBoxSync: () => 0, showMessageBox: async () => {} },
    }, { platform: 'linux', env, createWindow: async () => win });
    await lifecycle.start();
    lifecycle.restart();
    app.emit('before-quit', { preventDefault() {} });
    app.emit('will-quit');
    return relaunches;
  };

  assert.deepEqual(
    await runRestart({ APPIMAGE: '/home/alice/Apps/TaroBird_1.9.0_x64.AppImage' }),
    [[{ execPath: '/home/alice/Apps/TaroBird_1.9.0_x64.AppImage', args: [] }]],
  );
  assert.deepEqual(await runRestart({}), [[]]);
  assert.deepEqual(await runRestart({ APPIMAGE: 'relative/TaroBird.AppImage' }), [[]]);
  assert.deepEqual(await runRestart({ APPIMAGE: '/home/alice/bad\nAppImage' }), [[]]);
});

test('Linux startup skips legacy Tauri migration even when tarobot-client-installation-v1 exists without electron-profile', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tarobird-linux-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'com.tarobot.client');
  const profile = path.join(stateDir, 'electron-profile');
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, 'tarobot-client-installation-v1'), Buffer.alloc(32, 7));

  assert.equal(await legacyDesktopPresent(stateDir, [], 'linux'), false);
  const migration = new DesktopMigration({
    stateDir,
    profile,
    legacyRequired: await legacyDesktopPresent(stateDir, [], 'linux'),
    reader: undefined,
  });
  assert.deepEqual(await migration.request('desktop_migration_inspect', {}), { state: 'fresh' });
  await migration.request('desktop_migration_complete', {});
  assert.equal(migration.ready, true);
});

test('Linux captureScreenshot rejects immediately before screenCaptureAccess or hiding the window', async () => {
  let accessChecked = 0, hidden = 0;
  const win = {
    isVisible: () => true,
    isFocused: () => true,
    isDestroyed: () => false,
    hide: () => { hidden++; },
    show() {},
    focus() {},
  };
  const addon = {
    screenCaptureAccess: () => { accessChecked++; return true; },
  };
  await assert.rejects(
    captureScreenshot(win, addon, { english: true }, () => true, 'linux'),
    /screenshot_unavailable/,
  );
  assert.equal(accessChecked, 0);
  assert.equal(hidden, 0);
});
