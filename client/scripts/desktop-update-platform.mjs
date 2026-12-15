/** com.tarobot.client channels. Never publish the new identity under legacy
 * <platform>-v tags: old installed updaters cannot migrate a package identity.
 * Each macOS architecture uses its own release tag, manifest and target key so
 * publishing one architecture cannot overwrite or serve another. */
export function desktopUpdatePlatform(platform = 'windows', arch) {
  if (platform === 'windows' && (!arch || arch === 'x64')) {
    return { name: 'Windows', prefix: 'windows-tarobot-v', manifest: 'windows-tarobot-latest.json', target: 'windows-x86_64', extension: '.exe' };
  }
  if (platform === 'macos-arm64' && !arch || platform === 'macos' && (!arch || arch === 'arm64')) {
    return { name: 'macOS', prefix: 'macos-tarobot-v', manifest: 'macos-tarobot-latest.json', target: 'darwin-aarch64', extension: '.app.tar.gz' };
  }
  if (platform === 'macos-x64' && !arch || platform === 'macos' && arch === 'x64') {
    return { name: 'macOS Intel', prefix: 'macos-x64-tarobot-v', manifest: 'macos-x64-tarobot-latest.json', target: 'darwin-x86_64', extension: '.app.tar.gz' };
  }
  throw new Error('Unsupported desktop update platform');
}
