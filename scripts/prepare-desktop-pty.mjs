import { constants } from 'node:fs';
import { access, copyFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

export async function assertWindowsX64(file) {
  const data = await readFile(file);
  const pe = data.length > 64 && data.readUInt16LE(0) === 0x5a4d ? data.readUInt32LE(60) : 0;
  if (!pe || pe + 6 > data.length || data.toString('ascii', pe, pe + 4) !== 'PE\0\0' || data.readUInt16LE(pe + 4) !== 0x8664) {
    throw new Error(`Wrong Windows x64 binary: ${file}`);
  }
}

export async function assertLinuxX64(file) {
  const data = await readFile(file);
  // ELF magic (\x7fELF), 64-bit (EI_CLASS=2), little-endian (EI_DATA=1), x86-64 (e_machine=0x3e).
  if (data.length < 20 || data.readUInt32BE(0) !== 0x7f454c46 || data[4] !== 2 || data[5] !== 1 || data.readUInt16LE(18) !== 0x003e) {
    throw new Error(`Wrong Linux x64 ELF binary: ${file}`);
  }
}

export async function assertDarwinArch(file, arch) {
  const expectedCpu = arch === 'arm64' ? 0x0100000c : arch === 'x64' ? 0x01000007 : 0;
  if (!expectedCpu) throw new Error(`Unsupported macOS architecture: ${arch}`);
  const data = await readFile(file);
  if (data.length >= 8 && data.readUInt32LE(0) === 0xfeedfacf && data.readUInt32LE(4) === expectedCpu) return;
  if (data.length >= 8) {
    const magic = data.readUInt32BE(0);
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      const count = data.readUInt32BE(4);
      const entrySize = magic === 0xcafebabf ? 32 : 20;
      if (count > 0 && count <= 32 && 8 + count * entrySize <= data.length) {
        for (let i = 0; i < count; i++) {
          if (data.readUInt32BE(8 + i * entrySize) === expectedCpu) return;
        }
      }
    }
  }
  throw new Error(`Wrong macOS ${arch} Mach-O binary: ${file}`);
}

export async function assertLinuxArm64(file) {
  const data = await readFile(file);
  // ELF magic (\x7fELF), 64-bit (EI_CLASS=2), little-endian (EI_DATA=1), AArch64 (e_machine=0xb7).
  if (data.length < 20 || data.readUInt32BE(0) !== 0x7f454c46 || data[4] !== 2 || data[5] !== 1 || data.readUInt16LE(18) !== 0x00b7) {
    throw new Error(`Wrong Linux arm64 ELF binary: ${file}`);
  }
}

export async function assertLinuxArch(file, arch) {
  if (arch === 'x64') return assertLinuxX64(file);
  if (arch === 'arm64') return assertLinuxArm64(file);
  throw new Error(`Unsupported Linux ELF architecture: ${arch}`);
}

export async function prepareDesktopPty(output, platform, arch) {
  const target = `${platform}-${arch}`;
  if (!['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64', 'linux-arm64'].includes(target)) throw new Error(`Unsupported desktop PTY target: ${target}`);
  const packageRoot = path.join(output, 'node_modules', 'node-pty');
  const prebuilds = path.join(packageRoot, 'prebuilds');
  const selected = path.join(prebuilds, target);
  const files = platform === 'win32'
    ? ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe', 'pty.node', 'winpty-agent.exe', 'winpty.dll']
    : platform === 'linux'
      ? ['pty.node']
      : ['pty.node', 'spawn-helper'];

  await access(path.join(packageRoot, 'LICENSE'));
  if (platform === 'win32') {
    await access(path.join(packageRoot, 'deps', 'winpty', 'LICENSE'));
    await copyFile(new URL('../third-party/licenses/microsoft-conpty-mit.txt', import.meta.url), path.join(selected, 'conpty', 'LICENSE'));
  }
  for (const name of files) {
    const file = path.join(selected, name);
    if (platform === 'win32') {
      await assertWindowsX64(file);
    } else if (platform === 'linux') {
      await assertLinuxArch(file, arch);
    } else {
      await assertDarwinArch(file, arch);
    }
  }
  // The standalone npm installation uses this same upstream prebuild as-is.
  if (platform === 'darwin') await access(path.join(selected, 'spawn-helper'), constants.X_OK);
  for (const name of await readdir(prebuilds)) {
    if (name !== target) await rm(path.join(prebuilds, name), { recursive: true, force: true });
  }
  for (const name of await readdir(selected)) {
    if (name.endsWith('.pdb')) await rm(path.join(selected, name));
  }
  // node-pty loads build/Release before prebuilds. The desktop resource must
  // use the verified target artifacts even when the build host differs.
  await rm(path.join(packageRoot, 'build'), { recursive: true, force: true });
  await rm(path.join(packageRoot, 'third_party', 'conpty'), { recursive: true, force: true });
}
