import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error Build helpers are plain Node ESM.
import { macosBuildPlan } from '../client/scripts/macos-build-plan.mjs';
// @ts-expect-error Build helpers are plain Node ESM.
import { desktopHostTargetPlan } from '../scripts/prepare-desktop-host.mjs';
// @ts-expect-error Build helpers are plain Node ESM.
import { assertDarwinArch, prepareDesktopPty } from '../scripts/prepare-desktop-pty.mjs';
const pubkey = Buffer.from(`untrusted comment: disposable test key\n${Buffer.concat([Buffer.from('Ed'), Buffer.alloc(40, 1)]).toString('base64')}\n`).toString('base64');
const signing = { TAROBOT_GITHUB_REPOSITORY: 'example/private-tarobot', TAROBOT_GITHUB_CLIENT_ID: 'Iv1.0123456789abcdef', TAROBOT_UPDATE_PUBLIC_KEY: pubkey, TAURI_SIGNING_PRIVATE_KEY: 'PRIVATE_KEY_NOT_FOR_THE_APP' };
describe('macOS updater build', () => {
  it('requires a pinned signed private update channel by default', () => {
    const plan = macosBuildPlan({}, signing);
    expect(plan.args).not.toContain('--no-sign');
    expect(plan.target).toBe('aarch64-apple-darwin');
    expect(plan.updateConfig).toMatchObject({ bundle: { createUpdaterArtifacts: true, macOS: { signingIdentity: '-' } }, plugins: { updater: { pubkey, requireSignedVersion: true, allowDowngrades: false }, 'github-updates': { repository: signing.TAROBOT_GITHUB_REPOSITORY, clientId: signing.TAROBOT_GITHUB_CLIENT_ID } } });
    expect(JSON.stringify(plan)).not.toContain(signing.TAURI_SIGNING_PRIVATE_KEY);
  });

  it('marks the public release repository so updates need no GitHub sign-in, unless a fork opts out', () => {
    expect(macosBuildPlan({}, signing).updateConfig.plugins['github-updates'].public).toBe(true);
    expect(macosBuildPlan({}, { ...signing, TAROBOT_GITHUB_PRIVATE: 'true' }).updateConfig.plugins['github-updates']).not.toHaveProperty('public');
  });
  it.each(Object.keys(signing))('fails before building without %s', name => {
    expect(() => macosBuildPlan({}, { ...signing, [name]: '' })).toThrow();
  });
  it('supports Intel x64 macOS target alongside Apple Silicon and rejects unknown architectures', () => {
    const intel = macosBuildPlan({ arch: 'x64' }, signing);
    expect(intel.target).toBe('x86_64-apple-darwin');
    expect(intel.args).toContain('x86_64-apple-darwin');
    expect(intel.updateConfig.plugins['github-updates'].public).toBe(true);
    expect(macosBuildPlan({ signedUpdates: false }, {}).args).toContain('--no-sign');
    expect(macosBuildPlan({ arch: 'x64', signedUpdates: false }, {}).target).toBe('x86_64-apple-darwin');
    expect(() => macosBuildPlan({ arch: 'ia32' }, signing)).toThrow();
  });

  it.each([
    ['darwin', 'arm64', 'node-v24.24.0-darwin-arm64.tar.gz', 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14'],
    ['win32', 'x64', 'node-v24.24.0-win-x64.zip', '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'],
  ])('pins the Node archive and checksum for %s-%s', (platform, arch, archive, sha256) => {
    expect(desktopHostTargetPlan(platform, arch)).toMatchObject({
      nodeVersion: 'v24.24.0', archive, sha256, nodeUrl: 'https://nodejs.org/dist/v24.24.0/' + archive,
    });
  });

  it('pins verified Node 24 and sqlite3 prebuilds for darwin-x64 and rejects mismatched Mach-O architectures', async () => {
    const plan = desktopHostTargetPlan('darwin', 'x64');
    expect(plan.archive).toBe('node-v24.24.0-darwin-x64.tar.gz');
    expect(plan.sha256).toBe('584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272');
    expect(plan.sqlite?.archive).toBe('sqlite3-v6.0.1-napi-v6-darwin-x64.tar.gz');
    expect(plan.sqlite?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.npmCiArgs).toContain('--ignore-scripts');
    expect(plan.npmCiArgs).toContain('--os=darwin');
    expect(plan.npmCiArgs).toContain('--cpu=x64');

    const root = await mkdtemp(path.join(os.tmpdir(), 'tarobot-darwin-x64-pty-'));
    try {
      const makeMachO = (cpu: number) => {
        const buf = Buffer.alloc(16);
        buf.writeUInt32LE(0xfeedfacf, 0);
        buf.writeUInt32LE(cpu, 4);
        return buf;
      };
      const x64Header = makeMachO(0x01000007);
      const arm64Header = makeMachO(0x0100000c);
      const ptyRoot = path.join(root, 'node_modules', 'node-pty');
      await mkdir(path.join(ptyRoot, 'prebuilds', 'darwin-x64'), { recursive: true });
      await mkdir(path.join(ptyRoot, 'prebuilds', 'darwin-arm64'), { recursive: true });
      await writeFile(path.join(ptyRoot, 'LICENSE'), 'MIT');
      await writeFile(path.join(ptyRoot, 'prebuilds', 'darwin-x64', 'pty.node'), x64Header);
      await writeFile(path.join(ptyRoot, 'prebuilds', 'darwin-x64', 'spawn-helper'), x64Header);
      await chmod(path.join(ptyRoot, 'prebuilds', 'darwin-x64', 'spawn-helper'), 0o755);
      await writeFile(path.join(ptyRoot, 'prebuilds', 'darwin-arm64', 'pty.node'), arm64Header);

      await assertDarwinArch(path.join(ptyRoot, 'prebuilds', 'darwin-x64', 'pty.node'), 'x64');
      await expect(assertDarwinArch(path.join(ptyRoot, 'prebuilds', 'darwin-arm64', 'pty.node'), 'x64')).rejects.toThrow(/Wrong macOS x64/);
      await expect(assertDarwinArch(path.join(ptyRoot, 'prebuilds', 'darwin-x64', 'pty.node'), 'arm64')).rejects.toThrow(/Wrong macOS arm64/);

      await prepareDesktopPty(root, 'darwin', 'x64');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// The migrated entrypoints must strip signing credentials before all build
// preparation commands. Stop at the last preparation child: no actual build,
// signing, package copy or network request runs in this fixture.
it.each([['macos', true], ['windows', true], ['macos', false], ['windows', false]] as const)('keeps %s preparation free of signing secrets (signed=%s)', (platform, signed) => {
  if (platform === 'macos' && process.platform !== 'darwin') return;
  const script = `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { EventEmitter } from 'node:events';
    import { mkdtemp, rm } from 'node:fs/promises';
    import os from 'node:os';
    import path from 'node:path';
    const root = await mkdtemp(path.join(os.tmpdir(), 'electron-preparation-'));
    const isolated = path.join(root, 'build.noindex');
    const calls = [];
    child.spawn = (_bin, args, options) => {
      const env = options.env;
      calls.push({ args, key: env.TAURI_SIGNING_PRIVATE_KEY, keyPath: env.TAURI_SIGNING_PRIVATE_KEY_PATH, password: env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, apple: env.APPLE_API_KEY });
      if (calls.length === 4) throw new Error('FIXTURE_PREPARATION_COMPLETE');
      const emitter = new EventEmitter(); queueMicrotask(() => emitter.emit('exit', 0)); return emitter;
    };
    syncBuiltinESMExports();
    process.argv = [process.execPath, 'build.mjs', ...${JSON.stringify(signed ? ['--development', '--signed-updates'] : ['--unsigned-development'])}, '--out', path.join(isolated,'out'), '--cache', path.join(isolated,'cache'), '--targetDir', path.join(isolated,'target')];
    try { await import(${JSON.stringify(new URL(`../client/scripts/${platform}-build.mjs`, import.meta.url).href)}); throw new Error('did not reach preparation'); }
    catch (error) { if (error.message !== 'FIXTURE_PREPARATION_COMPLETE') throw error; }
    finally { await rm(root, { recursive: true, force: true }); }
    console.log(JSON.stringify(calls));
  `;
  const calls = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    env: { ...process.env, ...signing, TAROBOT_UPDATE_URL: '', TAROCUB_UPDATE_URL: '', npm_execpath: '/fixture/npm.mjs', TAURI_SIGNING_PRIVATE_KEY: 'fixture-key', TAURI_SIGNING_PRIVATE_KEY_PATH: '/fixture/key', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'fixture-password', APPLE_API_KEY: 'fixture-api-key' }, encoding: 'utf8',
  }));
  expect(calls).toHaveLength(4);
  expect(calls.map((call: { key?: string; keyPath?: string; password?: string; apple?: string }) => [call.key, call.keyPath, call.password, call.apple])).toEqual(Array.from({ length: 4 }, () => [undefined, undefined, undefined, undefined]));
  expect(calls[0].args).toContain('scripts/build-standalone.mjs');
  expect(calls[2].args).toContain('scripts/prepare-desktop-host.mjs');
  expect(calls[3].args).toContain('scripts/build-migration-exporter.mjs');
});
