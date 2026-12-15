import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createMacUpdateArchive } from '../../scripts/electron-macos-artifacts.mjs';
import { releaseArtifactNames, stageNamedReleaseArtifact } from '../../../scripts/release-artifact-names.mjs';

test('update archive contains the TaroBird bundle without renaming its contents', { skip: process.platform !== 'darwin' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tarobird-artifacts-'));
  const stage = path.join(root, 'stage.noindex'), app = path.join(stage, 'TaroBird.app');
  try {
    await mkdir(path.join(app, 'Contents'), { recursive: true });
    await writeFile(path.join(app, 'Contents', 'fixture.txt'), 'retained app content');
    const archive = path.join(root, 'TaroBird.app.tar.gz');
    createMacUpdateArchive({ stage, archive });
    const entries = execFileSync('/usr/bin/tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
    assert.ok(entries.length > 0 && entries.every(name => name.startsWith('TaroBird.app/')));
    assert.equal(execFileSync('/usr/bin/tar', ['-xOzf', archive, 'TaroBird.app/Contents/fixture.txt'], { encoding: 'utf8' }), 'retained app content');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('exported mobile and CLI artifacts get the current brand without changing bytes or overwriting files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tarobird-release-files-'));
  try {
    const names = releaseArtifactNames('1.2.3');
    assert.equal(names.macos, 'TaroBird_1.2.3_aarch64.dmg');
    assert.equal(names.macosUpdate, 'TaroBird.app.tar.gz');
    assert.equal(names.macosX64, 'TaroBird_1.2.3_x64.dmg');
    assert.equal(names.macosUpdateX64, 'TaroBird_x64.app.tar.gz');
    const intelNames = releaseArtifactNames('1.2.3', { macosArch: 'x64' });
    assert.equal(intelNames.macos, 'TaroBird_1.2.3_x64.dmg');
    assert.equal(intelNames.macosUpdate, 'TaroBird_x64.app.tar.gz');
    assert.throws(() => releaseArtifactNames('1.2.3', { macosArch: 'ia32' }), /arm64 and x64/);
    assert.equal(names.windows, 'TaroBird_1.2.3_x64-setup.exe');
    assert.equal(names.linuxTarball, 'TaroBird_1.2.3_linux_x64.tar.gz');
    assert.equal(names.linuxAppImage, 'TaroBird_1.2.3_x64.AppImage');
    assert.equal(names.linuxTarballArm64, 'TaroBird_1.2.3_linux_arm64.tar.gz');
    assert.equal(names.linuxAppImageArm64, 'TaroBird_1.2.3_arm64.AppImage');
    const arm64Names = releaseArtifactNames('1.2.3', { linuxArch: 'arm64' });
    assert.equal(arm64Names.linuxTarball, 'TaroBird_1.2.3_linux_arm64.tar.gz');
    assert.equal(arm64Names.linuxAppImage, 'TaroBird_1.2.3_arm64.AppImage');
    assert.throws(() => releaseArtifactNames('1.2.3', { linuxArch: 'riscv64' }), /Unsupported Linux architecture/);
    for (const kind of ['android', 'ios', 'cli']) {
      const source = path.join(root, 'exported' + path.extname(names[kind]));
      await writeFile(source, 'signed bytes stay identical');
      const result = await stageNamedReleaseArtifact({ kind, source, version: '1.2.3', output: path.join(root, 'release') });
      assert.equal(path.basename(result.file), names[kind]);
      assert.equal(result.bytes, 27);
      await assert.rejects(stageNamedReleaseArtifact({ kind, source, version: '1.2.3', output: path.join(root, 'release') }), { code: 'EEXIST' });
    }
    assert.throws(() => releaseArtifactNames('../other'), /stable/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
