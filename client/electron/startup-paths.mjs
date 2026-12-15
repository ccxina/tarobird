import path from 'node:path';
import { mkdir } from 'node:fs/promises';

/** Preserve Tauri's app_data_dir/app_local_data_dir split on macOS/Windows, and
 * share the exact XDG data directory ($XDG_DATA_HOME/com.tarobot.client,
 * default ~/.local/share/com.tarobot.client) with the Linux tarobot CLI so both
 * operate on the same Host directory. Chromium's default product-name directory
 * must never become the Host or credential namespace. */
export function productionPaths({ platform, appData, localAppData, home, xdgDataHome, resources }) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!['darwin', 'win32', 'linux'].includes(platform) || !p.isAbsolute(resources ?? '')) {
    throw new Error('desktop_paths_unavailable');
  }
  if (platform === 'linux') {
    const xdgBase = xdgDataHome && p.isAbsolute(xdgDataHome)
      ? xdgDataHome
      : home && p.isAbsolute(home)
        ? p.join(home, '.local', 'share')
        : undefined;
    if (!xdgBase) throw new Error('desktop_paths_unavailable');
    const hostStateDir = p.join(xdgBase, 'com.tarobot.client');
    const stateDir = hostStateDir;
    return {
      stateDir,
      hostStateDir,
      profile: p.join(stateDir, 'electron-profile'),
      cache: p.join(stateDir, 'electron-profile', 'browser-data'),
      resourcesDir: p.join(resources, 'host'),
      legacyWebviewDirs: [],
    };
  }
  if (!p.isAbsolute(appData ?? '') || platform === 'win32' && !p.isAbsolute(localAppData ?? '')) {
    throw new Error('desktop_paths_unavailable');
  }
  const hostStateDir = p.join(appData, 'com.tarobot.client');
  const stateDir = platform === 'win32' ? p.join(localAppData, 'com.tarobot.client') : hostStateDir;
  // sessionData contains IndexedDB/localStorage as well as Chromium caches.
  // Keep it inside the persistent profile, never in an expendable cache folder.
  return { stateDir, hostStateDir, profile: p.join(stateDir, 'electron-profile'), cache: p.join(stateDir, 'electron-profile', 'browser-data'), resourcesDir: p.join(resources, 'host'),
    legacyWebviewDirs: platform === 'darwin' ? [p.join(p.dirname(appData), 'WebKit', 'com.tarobot.client')] : [p.join(stateDir, 'EBWebView')] };
}
export async function preparePaths(paths) {
  for (const key of ['stateDir', 'hostStateDir', 'profile', 'cache']) await mkdir(paths[key], { recursive: true, mode: 0o700 });
}
