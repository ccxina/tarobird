import { validateGithubRepository } from './desktop-update-manifest.mjs';

export const LINUX_DESKTOP_ENTRY_SOURCE = 'client/linux/tarobird.desktop';
export const LINUX_ICON_SOURCES = Object.freeze({
  '32x32': 'client/src-tauri/icons/32x32.png',
  '64x64': 'client/src-tauri/icons/64x64.png',
  '128x128': 'client/src-tauri/icons/128x128.png',
  '256x256': 'client/src-tauri/icons/128x128@2x.png',
  '512x512': 'client/src-tauri/icons/icon.png',
});

export function isUpdateCheckDisabledEnv(env = process.env) {
  for (const key of ['TAROBIRD_DISABLE_UPDATE_CHECK', 'TAROBOT_DISABLE_UPDATE_CHECK']) {
    const raw = env?.[key];
    if (typeof raw === 'string' && /^(1|true|yes|on)$/i.test(raw.trim())) return true;
  }
  return false;
}

export const LINUX_RUST_TARGETS = Object.freeze({
  x64: 'x86_64-unknown-linux-gnu',
  arm64: 'aarch64-unknown-linux-gnu',
});

/** Linux desktop build plan (x64 and arm64): unsigned generic tar.gz + AppImage
 * with notice-only release checks (or disabled for distro packages). Release
 * checks need an explicit TAROBOT_GITHUB_REPOSITORY; without one the App
 * reports that no release repository was set and never sends a request. */
export function linuxBuildPlan({ arch = 'x64', disableUpdateCheck = false, skipAppImage = false } = {}, env = process.env) {
  const target = LINUX_RUST_TARGETS[arch];
  if (!target) throw new Error('Supported desktop builds are macOS arm64/x64, Windows x64 and Linux x64/arm64');
  const updatesDisabled = disableUpdateCheck === true || isUpdateCheckDisabledEnv(env);
  const repository = updatesDisabled || !env?.TAROBOT_GITHUB_REPOSITORY ? undefined : validateGithubRepository(env.TAROBOT_GITHUB_REPOSITORY);
  const updateConfig = updatesDisabled
    ? { 'linux-updates': { mode: 'disabled', disabled: true } }
    : !repository ? { 'linux-updates': { mode: 'unconfigured' } }
    : {
      'linux-updates': {
        mode: 'notice-only',
        disabled: false,
        repository,
        releasesUrl: `https://github.com/${repository}/releases/latest`,
      },
    };
  return {
    platform: 'linux',
    arch,
    target,
    signingRequired: false,
    updatesDisabled,
    updateProvider: updatesDisabled ? 'disabled' : repository ? 'linux-notice' : 'none',
    updateConfig,
    artifacts: ['tar.gz', ...(skipAppImage ? [] : ['AppImage'])],
    desktopEntry: LINUX_DESKTOP_ENTRY_SOURCE,
    icons: LINUX_ICON_SOURCES,
  };
}
