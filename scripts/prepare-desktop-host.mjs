import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import AdmZip from 'adm-zip';
import { preparationEnvironment } from './build-environment.mjs';
import { assertDarwinArch, assertLinuxArch, assertWindowsX64, prepareDesktopPty } from './prepare-desktop-pty.mjs';

export const BUNDLED_NODE_VERSION = 'v24.24.0';
export const BUNDLED_SQLITE3_VERSION = '6.0.1';

// Pinned from https://nodejs.org/dist/v24.24.0/SHASUMS256.txt. A compromised
// download endpoint must not be able to replace both archive and checksum.
export const PINNED_NODE_ARCHIVES = Object.freeze({
  'darwin-arm64': Object.freeze({
    basename: `node-${BUNDLED_NODE_VERSION}-darwin-arm64`,
    archive: `node-${BUNDLED_NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
  }),
  'darwin-x64': Object.freeze({
    basename: `node-${BUNDLED_NODE_VERSION}-darwin-x64`,
    archive: `node-${BUNDLED_NODE_VERSION}-darwin-x64.tar.gz`,
    sha256: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
  }),
  'win32-x64': Object.freeze({
    basename: `node-${BUNDLED_NODE_VERSION}-win-x64`,
    archive: `node-${BUNDLED_NODE_VERSION}-win-x64.zip`,
    sha256: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
  }),
  'linux-x64': Object.freeze({
    basename: `node-${BUNDLED_NODE_VERSION}-linux-x64`,
    archive: `node-${BUNDLED_NODE_VERSION}-linux-x64.tar.gz`,
    sha256: 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
  }),
  'linux-arm64': Object.freeze({
    basename: `node-${BUNDLED_NODE_VERSION}-linux-arm64`,
    archive: `node-${BUNDLED_NODE_VERSION}-linux-arm64.tar.gz`,
    sha256: 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8',
  }),
});

// N-API v6 binaries published by TryGhost/node-sqlite3 v6.0.1. Fail closed on a
// changed upstream asset; never silently fall back to compiling for the builder host.
export const PINNED_SQLITE3_PREBUILDS = Object.freeze({
  'darwin-x64': Object.freeze({
    archive: `sqlite3-v${BUNDLED_SQLITE3_VERSION}-napi-v6-darwin-x64.tar.gz`,
    sha256: '04c9e612a9fce5f62f1a779b44cb75f4d944c02dde615dbd8a1dff51569a2570',
  }),
  'win32-x64': Object.freeze({
    archive: `sqlite3-v${BUNDLED_SQLITE3_VERSION}-napi-v6-win32-x64.tar.gz`,
    sha256: 'e0bbbb6e43b45378e6d6e2c5cc096e61e4c8932dbc2d2c9c08b8e3aaa80c9adf',
  }),
  'linux-x64': Object.freeze({
    archive: `sqlite3-v${BUNDLED_SQLITE3_VERSION}-napi-v6-linux-x64.tar.gz`,
    sha256: '3b2aba05ec737aeed4d686b7309df57b1c93a217c8d7f3a09aa952a87db071b6',
  }),
  'linux-arm64': Object.freeze({
    archive: `sqlite3-v${BUNDLED_SQLITE3_VERSION}-napi-v6-linux-arm64.tar.gz`,
    sha256: '57b036cc4fd1664be6995d8c3d0ed740a89d8eedfa7c07b7198d1551327f6bb9',
  }),
});

export function desktopHostTargetPlan(platform, arch) {
  const target = `${platform}-${arch}`;
  const runtime = PINNED_NODE_ARCHIVES[target];
  if (!runtime) {
    throw new Error('Verified host targets: darwin-arm64, darwin-x64, win32-x64 (also usable under Windows ARM64 x64 emulation), linux-x64, linux-arm64');
  }
  if (!/^[a-f0-9]{64}$/.test(runtime.sha256)) throw new Error('Node archive checksum unavailable');
  const windows = platform === 'win32';
  const linux = platform === 'linux';
  const darwin = platform === 'darwin';
  const sqlite = PINNED_SQLITE3_PREBUILDS[target] ?? null;
  const npmCiArgs = ['ci', '--omit=dev', '--no-audit', '--no-fund',
    ...(sqlite ? ['--ignore-scripts', `--os=${platform}`, `--cpu=${arch}`] : [])];
  return {
    platform,
    arch,
    target,
    windows,
    linux,
    darwin,
    nodeVersion: BUNDLED_NODE_VERSION,
    basename: runtime.basename,
    archive: runtime.archive,
    sha256: runtime.sha256,
    nodeUrl: `https://nodejs.org/dist/${BUNDLED_NODE_VERSION}/${runtime.archive}`,
    nodeRelativePath: windows ? 'node.exe' : 'bin/node',
    outputNodeName: windows ? 'node.exe' : 'node',
    npmRelativePath: windows ? 'node_modules/npm/bin/npm-cli.js' : 'lib/node_modules/npm/bin/npm-cli.js',
    npmCiArgs,
    sqlite: sqlite ? {
      version: BUNDLED_SQLITE3_VERSION,
      archive: sqlite.archive,
      sha256: sqlite.sha256,
      url: `https://github.com/TryGhost/node-sqlite3/releases/download/v${BUNDLED_SQLITE3_VERSION}/${sqlite.archive}`,
    } : null,
    buildHostLauncher: windows,
  };
}

async function download(url, file, expected) {
  let bytes = await readFile(file).catch(() => undefined);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== expected) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Runtime download failed: ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Runtime archive integrity failed');
    await writeFile(file, bytes);
  }
  return bytes;
}

export async function prepareDesktopHost({ platform = process.platform, arch = process.arch } = {}) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  process.chdir(root);
  const plan = desktopHostTargetPlan(platform, arch);
  const cache = process.env.TAROBOT_NODE_CACHE || path.join(root, '.desktop-runtime-cache');
  await mkdir(cache, { recursive: true });
  const archiveFile = path.join(cache, plan.archive);
  const bytes = await download(plan.nodeUrl, archiveFile, plan.sha256);
  if (plan.windows) new AdmZip(bytes).extractAllTo(cache, true);
  else execFileSync('tar', ['-xzf', archiveFile, '-C', cache]);
  const extracted = path.join(cache, plan.basename), node = path.join(extracted, plan.nodeRelativePath);
  execFileSync(process.execPath, ['scripts/package-standalone.mjs'], { stdio: 'inherit' });
  const output = path.join(root, 'client/src-tauri/host');
  await rm(output, { recursive: true, force: true });
  await cp('dist/standalone-package', output, { recursive: true });
  // Use npm's JS entrypoint, including on Windows/Linux: no shell interpolation and
  // no builder-host install scripts allowed to produce the wrong native addon.
  const npm = path.join(extracted, plan.npmRelativePath);
  const env = { ...preparationEnvironment(), PATH: path.dirname(node) + path.delimiter + process.env.PATH };
  execFileSync(process.execPath, [npm, ...plan.npmCiArgs], { cwd: output, stdio: 'inherit', env });
  await prepareDesktopPty(output, platform, arch);
  if (plan.sqlite) {
    const sqlite = path.join(output, 'node_modules/sqlite3');
    if (JSON.parse(await readFile(path.join(sqlite, 'package.json'), 'utf8')).version !== plan.sqlite.version) {
      throw new Error('Update the verified SQLite binary with its dependency');
    }
    await download(plan.sqlite.url, path.join(cache, plan.sqlite.archive), plan.sqlite.sha256);
    execFileSync('tar', ['-xzf', path.join(cache, plan.sqlite.archive), '-C', sqlite]);
    async function checkNative(dir) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) await checkNative(file);
        else if (plan.windows && (entry.name.endsWith('.node') || entry.name.endsWith('.dll'))) {
          await assertWindowsX64(file);
        } else if (plan.linux && entry.name.endsWith('.node')) {
          await assertLinuxArch(file, arch);
        } else if (plan.darwin && (entry.name.endsWith('.node') || entry.name.endsWith('.dylib'))) {
          await assertDarwinArch(file, arch);
        }
      }
    }
    await checkNative(path.join(output, 'node_modules'));
  }
  if (plan.darwin) await assertDarwinArch(node, arch);
  await cp(node, path.join(output, plan.outputNodeName));
  if (!plan.windows) await chmod(path.join(output, plan.outputNodeName), 0o755);
  if (plan.linux) await assertLinuxArch(path.join(output, plan.outputNodeName), arch);
  let hostLauncher;
  if (plan.buildHostLauncher) {
    execFileSync(process.execPath, ['scripts/build-host-launcher.mjs', '--output', path.join(output, 'bin')], { cwd: root, stdio: 'inherit' });
    hostLauncher = { file: 'bin/tarobot-host-launcher.exe', sha256: createHash('sha256').update(await readFile(path.join(output, 'bin/tarobot-host-launcher.exe'))).digest('hex'), platform, arch };
  }
  await cp(path.join(extracted, 'LICENSE'), path.join(output, 'NODE-LICENSE'));
  if (platform === process.platform && arch === process.arch) {
    execFileSync(node, ['--input-type=module', '-e', 'await import("sqlite3"); await import("./dist/src/hub/desktop.js"); console.log("Bundled host dependencies load successfully")'], { cwd: output, stdio: 'inherit', env });
    execFileSync(node, ['scripts/verify-standalone-pty.mjs'], { cwd: output, stdio: 'inherit', env, timeout: 10_000 });
  } else console.log('Cross-built host: native execution is required on the target OS.');
  await writeFile(path.join(output, 'runtime-receipt.json'), JSON.stringify({ node: plan.nodeVersion, archive: plan.archive, sha256: plan.sha256, platform, arch, sdk: 'standalone-no-feishu', ...(hostLauncher ? { hostLauncher } : {}) }, null, 2));
  console.log(`Desktop host resource bundle ready (${platform}-${arch}).`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { platform: { type: 'string', default: process.platform }, arch: { type: 'string', default: process.arch } } });
  await prepareDesktopHost({ platform: values.platform, arch: values.arch });
}
