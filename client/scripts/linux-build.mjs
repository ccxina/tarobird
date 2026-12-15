import { electronBuildCLI } from './electron-build.mjs';
const defaultArch = process.platform === 'linux' && process.arch === 'arm64' ? 'arm64' : 'x64';
await electronBuildCLI(process.argv.slice(2), { platform: 'linux', arch: defaultArch, production: true });
