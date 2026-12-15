import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseArtifactNames } from '../../scripts/release-artifact-names.mjs';
import { isolatedRoot } from '../electron/isolation.mjs';
import { LINUX_DESKTOP_ENTRY_SOURCE, LINUX_ICON_SOURCES } from './linux-build-plan.mjs';

const client = fileURLToPath(new URL('..', import.meta.url));
const repository = path.dirname(client);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 300000, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${path.basename(command)} failed (${result.status ?? 'spawn'}): ${(result.stderr ?? result.error?.message ?? '').slice(-1000)}`);
  }
  return result.stdout;
}

export function renderLinuxDesktopEntry(template, { exec = 'tarocub-client %U', tryExec, icon = 'tarobird' } = {}) {
  let rendered = template
    .replace(/^Exec=.*$/m, `Exec=${exec}`)
    .replace(/^Icon=.*$/m, `Icon=${icon}`);
  if (tryExec) {
    rendered = /^TryExec=.*$/m.test(rendered)
      ? rendered.replace(/^TryExec=.*$/m, `TryExec=${tryExec}`)
      : rendered.replace(/^Exec=.*$/m, match => `${match}\nTryExec=${tryExec}`);
  } else {
    rendered = rendered.replace(/^TryExec=.*\r?\n?/gm, '');
  }
  return rendered;
}

// An AppImage cannot carry a root-owned SUID chrome-sandbox, so Chromium needs
// unprivileged user namespaces (blocked by default on Ubuntu 23.10+ AppArmor,
// or by sysctl). Without them Electron aborts before any window can explain
// why, so AppRun checks first and says what to do. It never adds --no-sandbox.
const SANDBOX_MESSAGE = {
  en: 'TaroBird cannot start: this system blocks the unprivileged user namespaces that the AppImage needs for its Chromium sandbox. Allow them for TaroBird (for example with an AppArmor profile for this AppImage on Ubuntu 23.10+), or use the tar.gz build and set up its chrome-sandbox helper: sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox',
  zh: 'TaroBird 无法启动：本系统禁止了非特权用户命名空间，而 AppImage 需要它来运行 Chromium 沙盒。请为 TaroBird 放行（例如在 Ubuntu 23.10+ 上为此 AppImage 添加 AppArmor 配置），或改用 tar.gz 版本并设置其中的 chrome-sandbox：sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox',
  ja: 'TaroBird を起動できません：このシステムでは、AppImage が Chromium サンドボックスに必要とする非特権ユーザー名前空間が禁止されています。TaroBird に許可する（例：Ubuntu 23.10 以降ではこの AppImage 用の AppArmor プロファイルを追加）か、tar.gz 版を使って chrome-sandbox を設定してください：sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox',
};
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

export function renderAppRunScript() {
  return [
    '#!/bin/sh',
    'set -eu',
    'HERE="$(dirname "$(readlink -f "$0")")"',
    'export APPIMAGE_TAROBIRD=1',
    'userns_available() {',
    '  [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" != 0 ] || return 1',
    '  [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 1)" != 0 ] || return 1',
    '  if command -v unshare >/dev/null 2>&1; then unshare -Ur true >/dev/null 2>&1 || return 1',
    '  else [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" != 1 ] || return 1; fi',
    '}',
    'explicit=0',
    'for arg in "$@"; do case "$arg" in --no-sandbox) explicit=1 ;; esac; done',
    'if [ "$explicit" = 0 ] && ! userns_available; then',
    '  case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in',
    `    zh*) message=${shellQuote(SANDBOX_MESSAGE.zh)} ;;`,
    `    ja*) message=${shellQuote(SANDBOX_MESSAGE.ja)} ;;`,
    `    *) message=${shellQuote(SANDBOX_MESSAGE.en)} ;;`,
    '  esac',
    '  printf \'%s\\n\' "$message" >&2',
    '  if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then',
    '    if command -v zenity >/dev/null 2>&1; then zenity --error --title=TaroBird --text="$message" >/dev/null 2>&1 || true',
    '    elif command -v kdialog >/dev/null 2>&1; then kdialog --title TaroBird --error "$message" >/dev/null 2>&1 || true',
    '    elif command -v notify-send >/dev/null 2>&1; then notify-send TaroBird "$message" >/dev/null 2>&1 || true; fi',
    '  fi',
    '  exit 1',
    'fi',
    'exec "$HERE/usr/lib/tarobird/tarocub-client" "$@"',
    '',
  ].join('\n');
}

const LINUX_APPIMAGE_ARCH = Object.freeze({
  x64: Object.freeze({ appImageArch: 'x86_64', appImageTool: 'appimagetool-x86_64.AppImage' }),
  arm64: Object.freeze({ appImageArch: 'aarch64', appImageTool: 'appimagetool-aarch64.AppImage' }),
});

export function resolveAppImageTool(env = process.env, {
  arch = 'x64',
  hostArch = process.platform === 'linux' ? process.arch : arch,
  probe = cmd => spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 5000 }),
} = {}) {
  if (!LINUX_APPIMAGE_ARCH[arch]) throw new Error(`Unsupported Linux architecture: ${arch}`);
  const explicit = env.APPIMAGETOOL?.trim();
  if (explicit) return explicit;
  const hostTool = (LINUX_APPIMAGE_ARCH[hostArch] ?? LINUX_APPIMAGE_ARCH[arch]).appImageTool;
  for (const candidate of ['appimagetool', hostTool]) {
    const result = probe(candidate);
    if (!result.error && result.status === 0) return candidate;
  }
  return undefined;
}

export function createLinuxTarball({ stage, rootName, archive, env = process.env, runCommand = run }) {
  const isGnuTar = !spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('bsdtar');
  const ownershipArgs = isGnuTar
    ? ['--owner=0', '--group=0', '--numeric-owner']
    : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root', '--no-mac-metadata', '--no-xattrs'];
  runCommand('tar', [...ownershipArgs, '-czf', archive, '-C', stage, rootName], {
    env: { ...env, COPYFILE_DISABLE: '1' },
  });
}

export async function stageLinuxDesktopIntegration({ targetShareDir, desktopEntryOptions, repoRoot = repository }) {
  const appsDir = path.join(targetShareDir, 'applications');
  await mkdir(appsDir, { recursive: true });
  const template = await readFile(path.join(repoRoot, LINUX_DESKTOP_ENTRY_SOURCE), 'utf8');
  const rendered = renderLinuxDesktopEntry(template, desktopEntryOptions);
  const desktopFile = path.join(appsDir, 'tarobird.desktop');
  await writeFile(desktopFile, rendered, { mode: 0o644 });
  const icons = {};
  for (const [size, relSource] of Object.entries(LINUX_ICON_SOURCES)) {
    const iconDir = path.join(targetShareDir, 'icons', 'hicolor', size, 'apps');
    await mkdir(iconDir, { recursive: true });
    const destination = path.join(iconDir, 'tarobird.png');
    await cp(path.join(repoRoot, relSource), destination);
    icons[size] = destination;
  }
  return { desktopFile, icons, desktopEntryContent: rendered };
}

export async function stageLinuxAppDir({ appDir, stageDir, repoRoot = repository }) {
  const appLibDir = path.join(stageDir, 'usr', 'lib', 'tarobird');
  const appBinDir = path.join(stageDir, 'usr', 'bin');
  const shareDir = path.join(stageDir, 'usr', 'share');
  await mkdir(appLibDir, { recursive: true });
  await mkdir(appBinDir, { recursive: true });
  await cp(appDir, appLibDir, { recursive: true, dereference: false, verbatimSymlinks: true });
  await symlink('../lib/tarobird/tarocub-client', path.join(appBinDir, 'tarocub-client'));
  await symlink('../lib/tarobird/tarocub-client', path.join(appBinDir, 'tarobird'));
  const integration = await stageLinuxDesktopIntegration({
    targetShareDir: shareDir,
    desktopEntryOptions: { exec: 'tarocub-client %U', icon: 'tarobird' },
    repoRoot,
  });
  const appRun = path.join(stageDir, 'AppRun');
  await writeFile(appRun, renderAppRunScript(), { mode: 0o755 });
  await chmod(appRun, 0o755);
  // AppImage Type 2 expects a .desktop file, matching icon, and .DirIcon at the AppDir root.
  await writeFile(path.join(stageDir, 'tarobird.desktop'), integration.desktopEntryContent, { mode: 0o644 });
  await cp(path.join(repoRoot, LINUX_ICON_SOURCES['256x256']), path.join(stageDir, 'tarobird.png'));
  await symlink('tarobird.png', path.join(stageDir, '.DirIcon'));
  return { appDirRoot: stageDir, appRun, desktopFile: path.join(stageDir, 'tarobird.desktop'), iconFile: path.join(stageDir, 'tarobird.png') };
}

/** Package a generic Linux tar.gz directory and (unless skipped) an AppImage
 * for x64 or arm64. Unsigned source builds require no signing keys. */
export async function linuxArtifacts({
  appDir,
  out,
  version,
  arch = 'x64',
  skipAppImage = false,
  env = process.env,
  repoRoot = repository,
  appImageTool,
  runCommand = run,
}) {
  const archConfig = LINUX_APPIMAGE_ARCH[arch];
  if (!archConfig) throw new Error(`Unsupported Linux architecture: ${arch}`);
  const root = await isolatedRoot(out);
  if (!(await lstat(appDir)).isDirectory()) throw new Error('A packaged Linux application directory is required');
  let tool;
  if (!skipAppImage) {
    tool = appImageTool === undefined ? resolveAppImageTool(env, { arch }) : appImageTool;
    if (!tool) {
      throw new Error('appimagetool is required to build the Linux AppImage (install appimagetool, set APPIMAGETOOL, or pass --no-appimage to build only the generic tar.gz)');
    }
  }
  const names = releaseArtifactNames(version, { linuxArch: arch });
  const rootName = `TaroBird-${version}-linux-${arch}`;
  const tarStage = path.join(root, `tar-stage-${randomUUID()}.noindex`);
  let appDirStage;
  try {
    const unpackedDir = path.join(tarStage, rootName);
    await mkdir(unpackedDir, { recursive: true });
    await cp(appDir, unpackedDir, { recursive: true, dereference: false, verbatimSymlinks: true });
    await symlink('tarocub-client', path.join(unpackedDir, 'tarobird'));
    const tarIntegration = await stageLinuxDesktopIntegration({
      targetShareDir: path.join(unpackedDir, 'share'),
      repoRoot,
    });

    const tarball = path.join(root, names.linuxTarball);
    await rm(tarball, { force: true });
    createLinuxTarball({ stage: tarStage, rootName, archive: tarball, env, runCommand });

    const artifactFiles = [tarball];
    let appImage;
    if (!skipAppImage) {
      appDirStage = path.join(root, `TaroBird-${randomUUID()}.AppDir.noindex`);
      await stageLinuxAppDir({ appDir, stageDir: appDirStage, repoRoot });
      appImage = path.join(root, names.linuxAppImage);
      await rm(appImage, { force: true });
      runCommand(tool, ['--no-appstream', appDirStage, appImage], {
        env: { ...env, ARCH: archConfig.appImageArch },
      });
      await chmod(appImage, 0o755);
      artifactFiles.push(appImage);
    }

    const artifacts = await Promise.all(artifactFiles.map(async file => ({
      file,
      name: path.basename(file),
      sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
    })));
    const result = {
      version,
      platform: 'linux',
      arch,
      tarball,
      ...(appImage ? { appImage } : { appImageSkipped: true }),
      desktopEntry: path.relative(unpackedDir, tarIntegration.desktopFile),
      icons: Object.fromEntries(Object.entries(tarIntegration.icons).map(([size, file]) => [size, path.relative(unpackedDir, file)])),
      artifacts,
    };
    await writeFile(path.join(root, 'linux-artifacts.json'), JSON.stringify(result, null, 2) + '\n');
    await writeFile(path.join(root, 'SHA256SUMS'), artifacts.map(item => `${item.sha256}  ${item.name}\n`).join(''));
    return result;
  } finally {
    await rm(tarStage, { recursive: true, force: true });
    if (appDirStage) await rm(appDirStage, { recursive: true, force: true });
  }
}
