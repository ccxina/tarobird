import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile, cp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isolatedRoot } from '../electron/isolation.mjs';
import { packageDesktop } from './electron-package.mjs';
import { macosArtifacts } from './electron-macos-artifacts.mjs';
import { linuxArtifacts, resolveAppImageTool } from './electron-linux-artifacts.mjs';
import { buildWindowsInstaller, setupNsisPlugins } from './windows-electron-installer.mjs';
import { macosBuildPlan } from './macos-build-plan.mjs';
import { windowsBuildPlan } from './windows-build-plan.mjs';
import { linuxBuildPlan } from './linux-build-plan.mjs';
import { verifyDesktopUpdateArtifact } from './desktop-update-manifest.mjs';
import { preparationEnvironment } from '../../scripts/build-environment.mjs';
import { releaseArtifactNames } from '../../scripts/release-artifact-names.mjs';
import { releaseConfig } from './desktop-release.mjs';
import { normalizeMacAddonIdentity } from './macos-addon-identity.mjs';
import { MAC_RUST_STRIP, stripMacBinary } from './macos-macho-linkedit.mjs';
const client = fileURLToPath(new URL('..', import.meta.url)), repository = path.dirname(client);

async function run(command, args, cwd, env) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, stdio: 'inherit' });
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${path.basename(command)} exited ${code}`)));
  });
}
export const DESKTOP_RUST_CRATES = Object.freeze([
  ['core', 'src-desktop-core', ['--bin', 'tarobot-desktop-core']],
  ['native', 'src-desktop-native', ['--lib']],
  ['updater', 'src-desktop-updater', ['--bins']],
  ['exporter', 'src-tauri', ['--features', 'desktop-migration-exporter', '--bin', 'tarobot-migration-exporter']],
]);
export const DESKTOP_RUST_CRATES_LINUX = Object.freeze(
  DESKTOP_RUST_CRATES.filter(([kind]) => kind === 'core' || kind === 'native'),
);
export function electronBuildPlan(options, env = process.env) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? (platform === 'darwin' ? 'arm64' : 'x64');
  if (!['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64', 'linux-arm64'].includes(`${platform}-${arch}`)) {
    throw new Error('Supported desktop builds are macOS arm64/x64, Windows x64 and Linux x64/arm64');
  }
  const production = options.production === true;
  if (platform === 'linux') {
    if (options.signedUpdates === true) {
      throw new Error('Linux Phase 1 builds use notice-only updates and do not support signed in-app installers');
    }
    for (const name of ['out', 'cache', 'targetDir']) {
      if (!options[name] || !path.isAbsolute(options[name])) throw new Error(`An absolute --${name} path below .noindex is required`);
    }
    const linuxPlan = linuxBuildPlan({
      arch,
      disableUpdateCheck: options.disableUpdateCheck === true,
      skipAppImage: options.skipAppImage === true,
    }, env);
    return {
      platform,
      arch,
      target: linuxPlan.target,
      production,
      crates: DESKTOP_RUST_CRATES_LINUX,
      updateConfig: linuxPlan.updateConfig,
      updateProvider: linuxPlan.updateProvider,
      disableUpdateCheck: linuxPlan.updatesDisabled,
      artifacts: linuxPlan.artifacts,
      desktopEntry: linuxPlan.desktopEntry,
      icons: linuxPlan.icons,
      cargoEnv: {},
      strip: null,
    };
  }
  const target = platform === 'darwin'
    ? (arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin')
    : 'x86_64-pc-windows-msvc';
  const signedUpdates = options.signedUpdates === true || production && platform === 'darwin';
  const publicEndpoint = env.TAROBOT_UPDATE_URL ?? env.TAROCUB_UPDATE_URL;
  if (production && platform === 'darwin' && publicEndpoint) throw new Error('Production Mac releases require the pinned GitHub update channel; unset TAROBOT_UPDATE_URL and TAROCUB_UPDATE_URL');
  if (signedUpdates && !env.TAURI_SIGNING_PRIVATE_KEY?.trim()) throw new Error('TAURI_SIGNING_PRIVATE_KEY is required for signed update artifacts');
  const updateConfig = !signedUpdates ? {} : publicEndpoint ? releaseConfig(publicEndpoint, env.TAROBOT_UPDATE_PUBLIC_KEY ?? env.TAROCUB_UPDATE_PUBLIC_KEY ?? '').plugins
    : (platform === 'darwin' ? macosBuildPlan({ arch }, env) : windowsBuildPlan({ arch, signedUpdates: true }, env)).updateConfig.plugins;
  if (production && platform === 'darwin' && (!env.APPLE_SIGNING_IDENTITY || env.APPLE_SIGNING_IDENTITY === '-' || !env.TAROBOT_APPLE_TEAM_ID || !env.TAROBOT_NOTARY_PROFILE)) throw new Error('Production Mac builds require Developer ID, Team ID and a notarytool keychain profile');
  for (const name of ['out', 'cache', 'targetDir']) if (!options[name] || !path.isAbsolute(options[name])) throw new Error(`An absolute --${name} path below .noindex is required`);
  if (production && !options.sourceCommit) throw new Error('--sourceCommit is required for production');
  // #15: rustc's Apple strip can leave LC_SYMTAB's string table only 4-byte
  // aligned, which some macOS dyld versions refuse to load. Mac crates link
  // unstripped; their packaged copies are stripped with Apple's strip instead.
  const cargoEnv = platform === 'darwin' ? { CARGO_PROFILE_RELEASE_STRIP: 'false' } : { CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS: '-C target-feature=+crt-static' };
  return { platform, arch, target, production, crates: DESKTOP_RUST_CRATES, updateConfig, updateProvider: updateConfig['github-updates'] ? 'github' : updateConfig.updater ? 'default' : 'none',
    cargoEnv, strip: platform === 'darwin' ? MAC_RUST_STRIP : null };
}
export function rustBuildCommand(plan, [kind, directory, args], { targetDir, buildEnv, version, hostPlatform = process.platform }) {
  const target = path.join(targetDir, `${kind}.noindex`);
  return { kind, target, cwd: path.join(client, directory), command: 'cargo',
    args: [...(plan.platform === 'win32' && hostPlatform !== 'win32' ? ['xwin'] : []), 'build', '--release', '--locked', '--target', plan.target, ...args],
    env: { ...buildEnv, CARGO_TARGET_DIR: target, ...plan.cargoEnv,
      ...(kind === 'exporter' ? { TAURI_CONFIG: JSON.stringify({ version, build: { windows: { staticVCRuntime: false } }, bundle: { resources: null } }) } : {}) } };
}
export function assertLinuxPackagingTools(plan, options = {}, env = process.env, { resolveTool = resolveAppImageTool } = {}) {
  if (plan.platform === 'linux' && !options.packageOnly && !options.skipAppImage && !resolveTool(env, { arch: plan.arch })) {
    throw new Error('appimagetool is required to build the Linux AppImage (install appimagetool, set APPIMAGETOOL, or pass --no-appimage to build only the generic tar.gz)');
  }
}
export async function preparePackageOutputDir(out) {
  const packageOut = path.join(out, 'package.noindex');
  await rm(packageOut, { recursive: true, force: true });
  return packageOut;
}
export async function buildElectronDesktop(options, env = process.env) {
  const plan = electronBuildPlan(options, env);
  if (plan.platform === 'darwin' && process.platform !== 'darwin') throw new Error('Mac packaging requires macOS');
  if (plan.platform === 'linux' && process.platform !== 'linux') throw new Error('Linux packaging requires Linux');
  assertLinuxPackagingTools(plan, options, env);
  const out = await isolatedRoot(options.out), cache = await isolatedRoot(options.cache), targetDir = await isolatedRoot(options.targetDir);
  const buildEnv = preparationEnvironment(env);
  const npm = env.npm_execpath;
  if (!npm) throw new Error('Run through npm run desktop:build, desktop:macos, desktop:windows or desktop:linux');
  await run(process.execPath, ['scripts/build-standalone.mjs'], repository, buildEnv);
  await run(process.execPath, [npm, 'run', 'build'], client, buildEnv);
  await run(process.execPath, ['scripts/prepare-desktop-host.mjs', '--platform', plan.platform, '--arch', plan.arch], repository, buildEnv);
  if (plan.crates.some(([kind]) => kind === 'exporter')) {
    await run(process.execPath, ['scripts/build-migration-exporter.mjs'], client, buildEnv);
  }
  const pkg = JSON.parse(await readFile(path.join(client, 'package.json')));
  const binaries = {};
  for (const crate of plan.crates) {
    const command = rustBuildCommand(plan, crate, { targetDir, buildEnv, version: pkg.version });
    await mkdir(command.target, { recursive: true });
    await run(command.command, command.args, command.cwd, command.env);
    binaries[command.kind] = path.join(command.target, plan.target, 'release');
  }
  const suffix = plan.platform === 'win32' ? '.exe' : '';
  const addon = path.join(out, 'tarobot-desktop-native.node');
  const nativeLibrary = plan.platform === 'win32' ? 'tarobot_desktop_native.dll'
    : plan.platform === 'darwin' ? 'libtarobot_desktop_native.dylib'
      : 'libtarobot_desktop_native.so';
  await cp(path.join(binaries.native, nativeLibrary), addon);
  let helper = path.join(binaries.core, `tarobot-desktop-core${suffix}`);
  let updater = binaries.updater ? path.join(binaries.updater, `tarobot-desktop-updater${suffix}`) : undefined;
  let exporter = binaries.exporter ? path.join(binaries.exporter, `tarobot-migration-exporter${suffix}`) : undefined;
  if (plan.strip) {
    // Strip the exact copies that are packaged, before identity and signing.
    [helper, updater, exporter] = await Promise.all([helper, updater, exporter].map(async file => {
      if (!file) return undefined;
      const copy = path.join(out, path.basename(file));
      await cp(file, copy);
      return copy;
    }));
    for (const file of [addon, helper, updater, exporter].filter(Boolean)) stripMacBinary(file, plan.strip);
  }
  if (plan.platform === 'darwin') normalizeMacAddonIdentity(addon);
  const updateConfig = path.join(out, 'update-config.json'); await writeFile(updateConfig, JSON.stringify(plan.updateConfig));
  const packageOut = await preparePackageOutputDir(out);
  const packaged = await packageDesktop({ ...options, platform: plan.platform, arch: plan.arch, production: plan.production,
    disableUpdateCheck: plan.disableUpdateCheck === true,
    out: packageOut, cache, identity: env.APPLE_SIGNING_IDENTITY, keychain: env.TAROBOT_SIGNING_KEYCHAIN,
    helper, addon, updater, exporter,
    host: path.join(client, 'src-tauri/host'), updateConfig });
  let artifacts;
  if (options.packageOnly) artifacts = { packageOnly: true };
  else if (plan.platform === 'darwin') artifacts = await macosArtifacts({ app: path.join(packaged.paths[0], 'TaroBird.app'), out: path.join(out, 'artifacts.noindex'), version: pkg.version, arch: plan.arch,
    production: plan.production, team: env.TAROBOT_APPLE_TEAM_ID, notaryProfile: env.TAROBOT_NOTARY_PROFILE, publicKey: env.TAROBOT_UPDATE_PUBLIC_KEY ?? env.TAROCUB_UPDATE_PUBLIC_KEY, env });
  else if (plan.platform === 'linux') artifacts = await linuxArtifacts({
    appDir: packaged.paths[0],
    out: path.join(out, 'artifacts.noindex'),
    version: pkg.version,
    arch: plan.arch,
    skipAppImage: options.skipAppImage === true,
    env,
  });
  else {
    const installer = path.join(out, releaseArtifactNames(pkg.version).windows);
    await setupNsisPlugins(env.TAROBOT_NSIS_PLUGINS ? { pluginsDir: env.TAROBOT_NSIS_PLUGINS } : {});
    artifacts = await buildWindowsInstaller({ appDir: packaged.paths[0], helper: path.join(binaries.updater, 'tarobot-installer-helper.exe'), version: pkg.version, outFile: installer,
      ...(env.TAROBOT_NSIS_PLUGINS ? { pluginsDir: env.TAROBOT_NSIS_PLUGINS } : {}), installerIcon: path.join(client, 'src-tauri/icons/icon.ico') }, { workDir: path.join(out, 'nsis.noindex') });
    if (options.signedUpdates) {
      await run(process.execPath, [path.join(client, 'node_modules/@tauri-apps/cli/tauri.js'), 'signer', 'sign', '--app-version', pkg.version, installer], client, env);
      await verifyDesktopUpdateArtifact({ platform: 'windows', installer, publicKey: env.TAROBOT_UPDATE_PUBLIC_KEY ?? env.TAROCUB_UPDATE_PUBLIC_KEY, version: pkg.version });
    }
  }
  const result = { sourceCommit: packaged.sourceCommit, production: plan.production, platform: plan.platform, arch: plan.arch, version: pkg.version, updateProvider: plan.updateProvider, packaged, artifacts };
  await writeFile(path.join(out, 'desktop-build.json'), JSON.stringify(result, null, 2));
  return result;
}
export function resolveElectronBuildCLIOptions(args = process.argv.slice(2), defaults = {}, env = process.env, { hostPlatform = process.platform, hostArch = process.arch } = {}) {
  const { values } = parseArgs({ args, options: {
    platform: { type: 'string' }, arch: { type: 'string' }, production: { type: 'boolean' }, development: { type: 'boolean' },
    'unsigned-development': { type: 'boolean' }, 'signed-updates': { type: 'boolean' },
    'disable-update-check': { type: 'boolean' }, 'no-appimage': { type: 'boolean' },
    out: { type: 'string' }, cache: { type: 'string' },
    targetDir: { type: 'string' }, sourceCommit: { type: 'string' }, 'package-only': { type: 'boolean' }, 'signed-acceptance': { type: 'boolean' },
  } });
  const platform = values.platform ?? defaults.platform ?? hostPlatform;
  const arch = values.arch ?? defaults.arch ?? (platform === 'darwin' ? 'arm64' : platform === 'linux' && hostPlatform === 'linux' && hostArch === 'arm64' ? 'arm64' : 'x64');
  const isDevFlag = Boolean(values.development || values['unsigned-development']);
  const linuxDefaultBase = platform === 'linux' ? path.join(repository, '.desktop-build.noindex', `linux-${arch}`) : undefined;
  return {
    ...defaults,
    ...values,
    platform,
    arch,
    production: values.production ?? (!isDevFlag && (defaults.production === true || platform === 'linux')),
    signedUpdates: values['signed-updates'] === true,
    disableUpdateCheck: values['disable-update-check'] === true || defaults.disableUpdateCheck === true,
    skipAppImage: values['no-appimage'] === true || defaults.skipAppImage === true,
    packageOnly: values['package-only'] ?? defaults.packageOnly,
    signedAcceptance: values['signed-acceptance'] === true,
    out: values.out ?? env.TAROBOT_DESKTOP_OUTPUT ?? (linuxDefaultBase ? path.join(linuxDefaultBase, 'out') : undefined),
    cache: values.cache ?? env.TAROBOT_ELECTRON_CACHE ?? (linuxDefaultBase ? path.join(repository, '.desktop-build.noindex', 'cache') : undefined),
    targetDir: values.targetDir ?? env.TAROBOT_DESKTOP_TARGET ?? (linuxDefaultBase ? path.join(linuxDefaultBase, 'target') : undefined),
    sourceCommit: values.sourceCommit ?? env.TAROBOT_SOURCE_COMMIT,
  };
}
export async function electronBuildCLI(args = process.argv.slice(2), defaults = {}) {
  const options = resolveElectronBuildCLIOptions(args, defaults);
  const result = await buildElectronDesktop(options); console.log(JSON.stringify({ sourceCommit: result.sourceCommit, production: result.production, platform: result.platform, arch: result.arch, out: options.out }));
  return result;
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) electronBuildCLI().catch(error => { console.error(error.message); process.exitCode = 1; });
