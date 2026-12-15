import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { macosBuildEnvironment, physicalPath } from './macos-artifact-paths.mjs';
import { fileURLToPath } from 'node:url';

/** Called only after the numeric release ID and uploaded digests read back.
 * Cleanup failure cannot turn a published release into an invitation to republish. */
export function finalizeMacosArtifacts({ version, outputDir, arch = 'arm64' }, { platform = process.platform, run = execFileSync, environment = process.env } = {}) {
  if (platform !== 'darwin') return { status: 'not-macos' };
  const receipt = path.resolve(outputDir, 'macos-artifact-cleanup.json');
  try {
    if (arch !== 'arm64' && arch !== 'x64') throw new Error(`unsupported_macos_arch:${arch}`);
    const env = macosBuildEnvironment(fileURLToPath(new URL('..', import.meta.url)), environment, 'darwin');
    // Electron packages land in TAROBOT_DESKTOP_OUTPUT. Default roots are scanned
    // first, so an output inside a task keeps that task's hold/activation guards.
    const roots = [...new Set([env.TAROBOT_ARTIFACT_ROOT, env.CARGO_TARGET_DIR, environment.TAROBOT_DESKTOP_OUTPUT].filter(Boolean).map(physicalPath))];
    const extra = roots.length ? ['--root', '/Volumes/gdrive/taro-tmp.noindex', '--root', '/Volumes/gdrive/taro-tmp', '--root', '/Volumes/gdrive/dev-cache/tarobot-release-target.noindex', '--root', '/Volumes/gdrive/dev-cache/tarobot-release-target', '--root', '/Volumes/gdrive/dev-cache/tarocub-macos.noindex', '--root', '/Volumes/gdrive/dev-cache/tarocub-macos', ...roots.flatMap(root => ['--root', root])] : [];
    const result = run('python3', [fileURLToPath(new URL('./cleanup-macos-artifacts.py', import.meta.url)), '--apply', '--keep-version', version, '--keep-arch', arch, '--receipt', receipt, ...extra],
      { encoding:'utf8', timeout:160000, maxBuffer:1024*1024 });
    return { status: 'checked', ...JSON.parse(result.trim()) };
  } catch {
    return { status:'deferred', receipt, reason:'Cleanup could not prove an idle safe artifact set; publication succeeded. Inspect the workspace, do not republish.' };
  }
}
