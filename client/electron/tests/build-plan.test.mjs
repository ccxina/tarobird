import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLinuxPackagingTools, DESKTOP_RUST_CRATES, DESKTOP_RUST_CRATES_LINUX, electronBuildPlan, preparePackageOutputDir, resolveElectronBuildCLIOptions, rustBuildCommand } from '../../scripts/electron-build.mjs';
const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const base = { out: '/test.noindex/build', cache: '/cache.noindex', targetDir: '/target.noindex' };
test('shipping migration supports macOS and Linux arm64/x64, Windows x64 and rejects unsupported architectures', () => {
  assert.equal(electronBuildPlan({ ...base, platform: 'darwin' }, {}).target, 'aarch64-apple-darwin');
  assert.equal(electronBuildPlan({ ...base, platform: 'darwin', arch: 'x64' }, {}).target, 'x86_64-apple-darwin');
  assert.equal(electronBuildPlan({ ...base, platform: 'darwin', arch: 'x64' }, {}).arch, 'x64');
  assert.equal(electronBuildPlan({ ...base, platform: 'win32' }, {}).target, 'x86_64-pc-windows-msvc');
  assert.equal(electronBuildPlan({ ...base, platform: 'linux', arch: 'x64' }, {}).target, 'x86_64-unknown-linux-gnu');
  assert.equal(electronBuildPlan({ ...base, platform: 'linux', arch: 'arm64' }, {}).target, 'aarch64-unknown-linux-gnu');
  assert.equal(electronBuildPlan({ ...base, platform: 'linux' }, {}).arch, 'x64');
  for (const [platform, arch] of [['linux', 'ia32'], ['linux', 'riscv64'], ['darwin', 'ia32'], ['win32', 'arm64'], ['freebsd', 'x64']]) {
    assert.throws(() => electronBuildPlan({ ...base, platform, arch }, {}), /Supported desktop/);
  }
});
test('Linux x64 build plan produces generic tar.gz + AppImage with no signing keys and optional update-check disable switch', () => {
  const plan = electronBuildPlan({ ...base, platform: 'linux', arch: 'x64', production: true }, { TAROBOT_GITHUB_REPOSITORY: 'example-org/tarobird' });
  assert.equal(plan.target, 'x86_64-unknown-linux-gnu');
  assert.equal(plan.production, true);
  assert.equal(plan.strip, null);
  assert.deepEqual(plan.cargoEnv, {});
  assert.deepEqual(plan.artifacts, ['tar.gz', 'AppImage']);
  assert.deepEqual(plan.crates, DESKTOP_RUST_CRATES_LINUX);
  assert.deepEqual(plan.crates.map(([kind]) => kind), ['core', 'native']);
  assert.equal(plan.updateProvider, 'linux-notice');
  assert.deepEqual(plan.updateConfig, {
    'linux-updates': {
      mode: 'notice-only',
      disabled: false,
      repository: 'example-org/tarobird',
      releasesUrl: 'https://github.com/example-org/tarobird/releases/latest',
    },
  });
  // No built-in release repository: without an explicit one, checks stay off.
  const unset = electronBuildPlan({ ...base, platform: 'linux', arch: 'x64', production: true }, {});
  assert.equal(unset.updateProvider, 'none');
  assert.equal(unset.disableUpdateCheck, false);
  assert.deepEqual(unset.updateConfig, { 'linux-updates': { mode: 'unconfigured' } });
  assert.throws(() => electronBuildPlan({ ...base, platform: 'linux', arch: 'x64' }, { TAROBOT_GITHUB_REPOSITORY: 'not a repo' }), /owner\/repo/);
  assert.equal(existsSync(path.join(repoRoot, plan.desktopEntry)), true, `missing ${plan.desktopEntry}`);
  for (const iconPath of Object.values(plan.icons)) {
    assert.equal(existsSync(path.join(repoRoot, iconPath)), true, `missing ${iconPath}`);
  }
  assert.throws(() => electronBuildPlan({ ...base, platform: 'linux', arch: 'x64', signedUpdates: true }, {}), /notice-only/);

  // Build-time flag and env switches disable in-App update checks for distro packages.
  for (const [opts, env] of [
    [{ disableUpdateCheck: true }, {}],
    [{}, { TAROBIRD_DISABLE_UPDATE_CHECK: '1' }],
    [{}, { TAROBOT_DISABLE_UPDATE_CHECK: 'true' }],
  ]) {
    const disabled = electronBuildPlan({ ...base, platform: 'linux', arch: 'x64', production: true, ...opts }, env);
    assert.equal(disabled.disableUpdateCheck, true);
    assert.equal(disabled.updateProvider, 'disabled');
    assert.deepEqual(disabled.updateConfig, { 'linux-updates': { mode: 'disabled', disabled: true } });
  }

  const tarOnly = electronBuildPlan({ ...base, platform: 'linux', arch: 'x64', skipAppImage: true }, {});
  assert.deepEqual(tarOnly.artifacts, ['tar.gz']);

  // One-command CLI defaults to isolated .noindex paths and unsigned production mode on Linux.
  const cli = resolveElectronBuildCLIOptions(['--platform', 'linux', '--arch', 'x64'], {}, {});
  assert.equal(cli.platform, 'linux');
  assert.equal(cli.arch, 'x64');
  assert.equal(cli.production, true);
  assert.equal(cli.disableUpdateCheck, false);
  assert.equal(cli.skipAppImage, false);
  for (const key of ['out', 'cache', 'targetDir']) {
    assert.ok(path.isAbsolute(cli[key]) && cli[key].includes('.noindex'), `${key} must default to an isolated .noindex path`);
  }
  const cliDistro = resolveElectronBuildCLIOptions(['--platform', 'linux', '--arch', 'x64', '--disable-update-check', '--no-appimage'], {}, {});
  assert.equal(cliDistro.disableUpdateCheck, true);
  assert.equal(cliDistro.skipAppImage, true);
  const cliDev = resolveElectronBuildCLIOptions(['--platform', 'linux', '--arch', 'x64', '--development'], {}, {});
  assert.equal(cliDev.production, false);

  for (const crate of plan.crates) {
    const command = rustBuildCommand(plan, crate, { targetDir: '/target.noindex', buildEnv: { PATH: '/usr/bin' }, version: '1.9.0', hostPlatform: 'linux' });
    assert.deepEqual(command.args, ['build', '--release', '--locked', '--target', 'x86_64-unknown-linux-gnu', ...crate[2]]);
  }
});
test('Linux arm64 build plan targets aarch64-unknown-linux-gnu and isolates default .noindex paths', () => {
  const plan = electronBuildPlan({ ...base, platform: 'linux', arch: 'arm64', production: true }, { TAROBOT_GITHUB_REPOSITORY: 'example-org/tarobird' });
  assert.equal(plan.platform, 'linux');
  assert.equal(plan.arch, 'arm64');
  assert.equal(plan.target, 'aarch64-unknown-linux-gnu');
  assert.equal(plan.production, true);
  assert.deepEqual(plan.artifacts, ['tar.gz', 'AppImage']);
  assert.deepEqual(plan.crates, DESKTOP_RUST_CRATES_LINUX);
  assert.equal(plan.updateProvider, 'linux-notice');

  for (const crate of plan.crates) {
    const command = rustBuildCommand(plan, crate, { targetDir: '/target.noindex', buildEnv: { PATH: '/usr/bin' }, version: '1.9.0', hostPlatform: 'linux' });
    assert.deepEqual(command.args, ['build', '--release', '--locked', '--target', 'aarch64-unknown-linux-gnu', ...crate[2]]);
  }

  const cliExplicit = resolveElectronBuildCLIOptions(['--platform', 'linux', '--arch', 'arm64'], {}, {});
  assert.equal(cliExplicit.platform, 'linux');
  assert.equal(cliExplicit.arch, 'arm64');
  assert.equal(cliExplicit.production, true);
  assert.match(cliExplicit.out, /linux-arm64[/\\]out$/);
  assert.match(cliExplicit.targetDir, /linux-arm64[/\\]target$/);

  const cliNativeArm64 = resolveElectronBuildCLIOptions([], {}, {}, { hostPlatform: 'linux', hostArch: 'arm64' });
  assert.equal(cliNativeArm64.platform, 'linux');
  assert.equal(cliNativeArm64.arch, 'arm64');

  const seenToolOptions = [];
  assertLinuxPackagingTools(plan, {}, {}, {
    resolveTool: (_env, opts) => { seenToolOptions.push(opts); return 'appimagetool-aarch64.AppImage'; },
  });
  assert.deepEqual(seenToolOptions, [{ arch: 'arm64' }]);
});
test('Linux build preflight fails fast when appimagetool is absent and cleans stale package.noindex before packaging', async t => {
  const plan = electronBuildPlan({ ...base, platform: 'linux', arch: 'x64', production: true }, {});
  assert.throws(
    () => assertLinuxPackagingTools(plan, { skipAppImage: false, packageOnly: false }, {}, { resolveTool: () => undefined }),
    /appimagetool is required.*--no-appimage/,
  );
  assert.doesNotThrow(() => assertLinuxPackagingTools(plan, { skipAppImage: true }, {}, { resolveTool: () => undefined }));
  assert.doesNotThrow(() => assertLinuxPackagingTools(plan, { packageOnly: true }, {}, { resolveTool: () => undefined }));
  assert.doesNotThrow(() => assertLinuxPackagingTools(plan, {}, { APPIMAGETOOL: '/usr/bin/appimagetool' }));

  const out = await mkdtemp(path.join(tmpdir(), 'tarobird-build-out.noindex-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const stale = path.join(out, 'package.noindex', 'application');
  await mkdir(stale, { recursive: true });
  await writeFile(path.join(stale, 'old.txt'), 'stale');
  const prepared = await preparePackageOutputDir(out);
  assert.equal(prepared, path.join(out, 'package.noindex'));
  assert.equal(existsSync(stale), false);
});
test('build setup fails before compilation for missing output or production credentials', () => {
  assert.throws(() => electronBuildPlan({ platform: 'darwin' }, {}), /absolute --out/);
  assert.throws(() => electronBuildPlan({ ...base, platform: 'darwin', production: true }, {}));
});
test('production Mac cannot inherit a different updater provider from the shell', () => {
  for (const key of ['TAROBOT_UPDATE_URL', 'TAROCUB_UPDATE_URL']) {
    assert.throws(() => electronBuildPlan({ ...base, platform: 'darwin', production: true }, { [key]: 'https://example.invalid/latest.json' }), /pinned GitHub update channel/);
  }
  assert.equal(electronBuildPlan({ ...base, platform: 'darwin' }, {}).updateProvider, 'none');
});
test('Mac Rust crates link unstripped and are stripped by Apple strip -x (#15)', () => {
  for (const [arch, expectedTarget] of [['arm64', 'aarch64-apple-darwin'], ['x64', 'x86_64-apple-darwin']]) {
    const plan = electronBuildPlan({ ...base, platform: 'darwin', arch }, {});
    assert.deepEqual(plan.strip, { command: '/usr/bin/strip', args: ['-x'] });
    assert.deepEqual(DESKTOP_RUST_CRATES.map(([kind]) => kind), ['core', 'native', 'updater', 'exporter']);
    // An inherited strip setting cannot re-enable rustc's stripping on Mac.
    for (const buildEnv of [{ PATH: '/usr/bin' }, { PATH: '/usr/bin', CARGO_PROFILE_RELEASE_STRIP: 'true' }]) {
      for (const crate of DESKTOP_RUST_CRATES) {
        const command = rustBuildCommand(plan, crate, { targetDir: '/target.noindex', buildEnv, version: '9.9.9', hostPlatform: 'darwin' });
        assert.deepEqual(command.args, ['build', '--release', '--locked', '--target', expectedTarget, ...crate[2]]);
        assert.equal(command.env.CARGO_PROFILE_RELEASE_STRIP, 'false');
        assert.equal(command.env.CARGO_TARGET_DIR, `/target.noindex/${crate[0]}.noindex`);
        assert.equal(command.env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS, undefined);
      }
    }
  }
});
test('Windows Rust builds keep their previous command, environment and Cargo strip profile', () => {
  const plan = electronBuildPlan({ ...base, platform: 'win32' }, {});
  assert.equal(plan.strip, null);
  const buildEnv = { PATH: '/usr/bin' };
  for (const crate of DESKTOP_RUST_CRATES) {
    for (const hostPlatform of ['darwin', 'win32']) {
      const command = rustBuildCommand(plan, crate, { targetDir: '/target.noindex', buildEnv, version: '9.9.9', hostPlatform });
      assert.deepEqual(command.args, [...(hostPlatform === 'win32' ? [] : ['xwin']), 'build', '--release', '--locked', '--target', 'x86_64-pc-windows-msvc', ...crate[2]]);
      assert.deepEqual(command.env, { PATH: '/usr/bin', CARGO_TARGET_DIR: `/target.noindex/${crate[0]}.noindex`, CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS: '-C target-feature=+crt-static',
        ...(crate[0] === 'exporter' ? { TAURI_CONFIG: JSON.stringify({ version: '9.9.9', build: { windows: { staticVCRuntime: false } }, bundle: { resources: null } }) } : {}) });
    }
  }
  // Windows does not override an inherited strip profile either way.
  assert.equal(rustBuildCommand(plan, DESKTOP_RUST_CRATES[1], { targetDir: '/target.noindex', buildEnv: { CARGO_PROFILE_RELEASE_STRIP: 'true' }, version: '9.9.9' }).env.CARGO_PROFILE_RELEASE_STRIP, 'true');
});
