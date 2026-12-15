import { constants } from "node:fs";
import { access, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { cliVersionSchema } from "../client-protocol/cli-updates.js";
import type { HostEngine } from "../client-protocol/engine-settings.js";
import { lookupEnvCaseInsensitive } from "../host-cli/engine-discovery.js";
import { ENGINE_COMMANDS } from "../runtime/host-engine-settings.js";
import { newerRelease } from "./cli-updates.js";

export type CliInstallPlan = { file: string; args: string[]; kind: string };

const packages: Partial<Record<HostEngine, string>> = {
  codex: "@openai/codex",
  claude: "@anthropic-ai/claude-code",
  kimi: "@moonshot-ai/kimi-code",
  deepseek: "@deepseek-ai/dsh",
  pi: "@earendil-works/pi-coding-agent",
  omp: "@oh-my-pi/pi-coding-agent",
  opencode: "opencode-ai",
};

function localAbsolute(file: string | undefined): file is string {
  return !!file && path.isAbsolute(file) && path.resolve(file) === path.normalize(file)
    && !/^[/\\]{2}/.test(file) && !/[\x00-\x1f\x7f]/.test(file)
    && !file.split(/[\\/]/).includes("..")
    && (process.platform !== "win32" || !file.slice(path.parse(file).root.length).includes(":"));
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function readLocal(file: string, limit: number, prefixOnly = false): Promise<Buffer | undefined> {
  // Bound metadata reads and avoid waiting on a special file in a replaced install.
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0 || (!prefixOnly && info.size > limit)) return;
      const bytes = Buffer.alloc(prefixOnly ? limit : limit + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead && bytesRead <= limit) return bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch { /* Inaccessible or concurrently replaced installs have no plan. */ }
}

async function nativeFile(file: string): Promise<boolean> {
  if (process.platform === "win32") {
    const bytes = await readLocal(file, 4096, true);
    if (!bytes || bytes.length < 64 || bytes.toString("ascii", 0, 2) !== "MZ") return false;
    const header = bytes.readUInt32LE(60);
    return header >= 64 && header + 6 <= bytes.length && bytes.readUInt32LE(header) === 0x4550
      && [0x014c, 0x8664, 0xaa64].includes(bytes.readUInt16LE(header + 4));
  }
  await access(file, constants.X_OK);
  const bytes = await readLocal(file, 4, true);
  return bytes?.length === 4 && [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca,
    0xcafebabf, 0xbfbafeca].includes(bytes.readUInt32BE(0));
}

async function binEntry(root: string, name: string, command: string, version?: string): Promise<{ entry: string; version: string } | undefined> {
  const manifest = path.join(root, "package.json");
  if (!samePath(await realpath(manifest), manifest)) return;
  const raw = await readLocal(manifest, 128 * 1024);
  if (!raw) return;
  const json = JSON.parse(raw.toString("utf8"));
  if (json?.name !== name || !cliVersionSchema.safeParse(json.version).success || (version && json.version !== version)) return;
  const bin = typeof json.bin === "string" && name.split("/").at(-1) === command
    ? json.bin : json.bin?.[command];
  if (typeof bin !== "string") return;
  const relative = bin.replace(/^\.\//, "");
  if (!/^[\w.@-]+(?:\/[\w.@-]+)*$/.test(relative) || relative.split("/").some(part => part === ".." || part === ".")) return;
  const entry = path.join(root, relative);
  if (samePath(await realpath(entry), entry) && await readLocal(entry, 1, true)) return { entry, version: json.version };
}

function shimLines(text: string): string[] {
  // cmd-shim emits different newlines and spacing as its optional args are expanded.
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).map(line => line.trim().replace(/[ \t]+/g, " ")).filter(Boolean);
}

function npmShim(text: string, extension: string, target: string): boolean {
  const cmdHead = ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0"];
  const relative = target.split(path.sep).join("/");
  const batchTarget = '"%dp0%\\' + relative.replaceAll("/", "\\") + '"';
  const psTarget = '"$basedir/' + relative + '"';
  const psHead = [
    "#!/usr/bin/env pwsh", "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
    '$exe=""', 'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
    "# Fix case when both the Windows and Linux builds of Node",
    "# are installed in the same directory", '$exe=".exe"', "}",
  ];
  const cmdNode = [...cmdHead, 'IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ") ELSE (",
    'SET "_prog=node"', "SET PATHEXT=%PATHEXT:;.JS;=;%", ")",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ' + batchTarget + " %*"];
  // npm versions differ on whether the fallback branch repeats this exact comment.
  const psNode = (repeatComment: boolean) => [...psHead, "$ret=0", 'if (Test-Path "$basedir/node$exe") {', "# Support pipeline input",
    "if ($MyInvocation.ExpectingInput) {", '$input | & "$basedir/node$exe" ' + psTarget + " $args",
    "} else {", '& "$basedir/node$exe" ' + psTarget + " $args", "}", "$ret=$LASTEXITCODE", "} else {",
    ...(repeatComment ? ["# Support pipeline input"] : []),
    "if ($MyInvocation.ExpectingInput) {", '$input | & "node$exe" ' + psTarget + " $args",
    "} else {", '& "node$exe" ' + psTarget + " $args", "}", "$ret=$LASTEXITCODE", "}", "exit $ret"];
  const native = /\.exe$/i.test(relative);
  const cmdNative = [...cmdHead, batchTarget + " %*"];
  const psNative = [...psHead, "# Support pipeline input", "if ($MyInvocation.ExpectingInput) {",
    "$input | & " + psTarget + " $args", "} else {", "& " + psTarget + " $args", "}", "exit $LASTEXITCODE"];
  // Compare the entire shim before using it as evidence of the selected installation.
  const source = shimLines(text).join("\n");
  if (extension === ".cmd") return source === (native ? cmdNative : cmdNode).join("\n");
  if (native) return source === psNative.join("\n");
  return source === psNode(true).join("\n") || source === psNode(false).join("\n");
}

function envPath(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const file = lookupEnvCaseInsensitive(env, key);
  return localAbsolute(file) ? path.normalize(file) : undefined;
}

async function npmRuntime(prefix: string, env: NodeJS.ProcessEnv): Promise<{ node: string; npm: string; npmVersion: string } | undefined> {
  const windows = process.platform === "win32";
  const home = envPath(env, windows ? "USERPROFILE" : "HOME");
  const standard = windows
    ? ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"].flatMap(key => {
      const dir = envPath(env, key);
      return dir ? [path.join(dir, "nodejs")] : [];
    })
    : ["/opt/homebrew", "/usr/local"];
  if (windows && home) {
    const localPrograms = envPath(env, "LOCALAPPDATA") ?? path.join(home, "AppData", "Local");
    standard.push(path.join(localPrograms, "Programs", "nodejs"));
  }
  // nvm and fnm place their npm alongside the actual Node installation.
  const nvm = home && path.join(home, ".nvm", "versions", "node");
  const fnm = home && path.join(home, ".local", "share", "fnm", "node-versions");
  if (!windows && ((nvm && path.dirname(prefix) === nvm && /^v\d+\.\d+\.\d+$/.test(path.basename(prefix)))
    || (fnm && path.dirname(path.dirname(prefix)) === fnm && /^v\d+\.\d+\.\d+$/.test(path.basename(path.dirname(prefix)))
      && path.basename(prefix) === "installation"))) standard.unshift(prefix);

  for (const root of [...new Set(standard)].sort((a, b) => Number(samePath(b, prefix)) - Number(samePath(a, prefix)))) {
    try {
      if (!samePath(await realpath(root), root)) continue;
      const node = path.join(root, ...(windows ? ["node.exe"] : ["bin", "node"]));
      const realNode = await realpath(node);
      const cellar = path.relative(path.join(root, "Cellar"), realNode).split(path.sep).join("/");
      if (!samePath(node, realNode) && (windows || !/^node(?:@\d+)?\/[\w.-]+\/bin\/node$/.test(cellar))) continue;
      if (!await nativeFile(realNode)) continue;
      const npm = await binEntry(path.join(root, ...(windows ? [] : ["lib"]), "node_modules", "npm"), "npm", "npm");
      if (npm && path.basename(npm.entry) === "npm-cli.js") return { node, npm: npm.entry, npmVersion: npm.version };
    } catch { /* Try the other standard Node installations. */ }
  }
}

async function npmPlan(engine: HostEngine, executable: string, current: string, latest: string, env: NodeJS.ProcessEnv) {
  const windows = process.platform === "win32";
  const name = engine === "opencode" && !current.startsWith("1.") ? "@opencode/cli" : packages[engine];
  if (!name) return;
  const command = ENGINE_COMMANDS[engine];
  const dir = await realpath(path.dirname(executable));
  if (!localAbsolute(dir) || (!windows && path.basename(dir) !== "bin")) return;
  const prefix = windows ? dir : path.dirname(dir);
  if (prefix === path.parse(prefix).root) return;
  const root = path.join(prefix, ...(windows ? [] : ["lib"]), "node_modules", ...name.split("/"));
  const entry = (await binEntry(root, name, command, current))?.entry;
  if (!entry) return;
  if (windows) {
    if (!samePath(await realpath(executable), path.join(dir, path.basename(executable)))) return;
    const body = await readLocal(executable, 16 * 1024);
    if (!body || !npmShim(body.toString("utf8"), path.extname(executable).toLowerCase(), path.relative(dir, entry))) return;
  } else if (!samePath(await realpath(executable), entry)) return;
  const runtime = await npmRuntime(prefix, env);
  if (!runtime) return;
  // These official packages ship a postinstall step. Claude and OpenCode use it
  // to replace a stub with their platform binary.
  // npm 12 blocks postinstall by default. Permit just this publisher package,
  // without changing the user's policy or authorizing dependency scripts.
  const needsScripts = engine === "claude" || engine === "kimi" || engine === "opencode";
  const scripts = !needsScripts ? ["--ignore-scripts"]
    : Number(runtime.npmVersion.split(".")[0]) >= 12 ? ["--allow-scripts=" + name + "@" + latest] : [];
  // npm resolves these against the updater's fresh temporary working directory.
  return { file: runtime.node, kind: "npm", args: [
    runtime.npm, "install", "--global", "--prefix", prefix, "--registry", "https://registry.npmjs.org/",
    "--userconfig", ".tarobird-user-npmrc", "--globalconfig", ".tarobird-global-npmrc", "--strict-ssl", "--no-force",
    "--no-audit", "--no-fund", ...scripts, name + "@" + latest,
  ] };
}

async function brewClaude(executable: string, resolved: string, current: string): Promise<CliInstallPlan | undefined> {
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    if (executable !== path.join(prefix, "bin", "claude")) continue;
    const [cask, version, bin, extra] = path.relative(path.join(prefix, "Caskroom"), resolved).split(path.sep);
    if ((cask !== "claude-code" && cask !== "claude-code@latest") || version !== current || bin !== "claude" || extra) return;
    const brew = path.join(prefix, "bin", "brew");
    const actual = await realpath(brew);
    if (actual !== brew && actual !== path.join(prefix, "Homebrew", "bin", "brew")) return;
    await access(actual, constants.X_OK);
    if (!await readLocal(actual, 1, true)) return;
    return { file: brew, args: ["upgrade", "--cask", cask], kind: "homebrew" };
  }
}

// A self-updater must manage the same installation the Host actually launches.
// Do not infer ownership merely from a binary's name or the presence of a link.
async function linksTo(file: string, expected: string) {
  return path.resolve(path.dirname(file), await readlink(file)) === expected;
}

async function standaloneCodex(home: string, launcher: string, real: string, current: string) {
  if (newerRelease("0.126.0", current) || current.includes("-")) return false;
  const root = path.join(home, ".codex", "packages", "standalone");
  // A translated Host and the selected package may have different architectures.
  const target = ["aarch64-apple-darwin", "x86_64-apple-darwin"].find(arch =>
    real === path.join(root, "releases", current + "-" + arch, "bin", "codex"));
  if (!target) return false;
  const active = path.join(root, "current");
  const release = path.join(root, "releases", current + "-" + target);
  if (!await linksTo(launcher, path.join(active, "bin", "codex")) || !await linksTo(active, release)) return false;
  const manifest = path.join(release, "codex-package.json");
  if (await realpath(manifest) !== manifest) return false;
  const raw = await readLocal(manifest, 16 * 1024);
  if (!raw) return false;
  const pkg = JSON.parse(raw.toString("utf8"));
  return pkg?.layoutVersion === 1 && pkg.variant === "codex" && pkg.version === current
    && pkg.target === target && pkg.entrypoint === "bin/codex";
}

async function managedClaude(home: string, launcher: string, real: string, current: string) {
  const versions = path.join(home, ".local", "share", "claude", "versions");
  const pinned = path.join(versions, current);
  if (real === pinned) return true;
  // Recent installs keep the version link but point it into a versioned app bundle.
  const bundles = path.join(versions, "bundles");
  const bundle = path.relative(bundles, real).split(path.sep)[0]!;
  return bundle.startsWith(current + "@") && /^[a-f0-9]{12}\.[a-f0-9]{8}$/.test(bundle.slice(current.length + 1))
    && real === path.join(bundles, bundle, "claude.app", "Contents", "MacOS", "claude")
    && await linksTo(launcher, pinned) && await linksTo(pinned, real);
}

async function nativePlan(engine: HostEngine, executable: string, current: string, latest: string, env: NodeJS.ProcessEnv): Promise<CliInstallPlan | undefined> {
  const windows = process.platform === "win32";
  const real = await realpath(executable);
  if (!await nativeFile(real)) return;
  if (!windows && engine === "claude") {
    const cask = await brewClaude(executable, real, current);
    if (cask) return cask;
  }
  const home = envPath(env, windows ? "USERPROFILE" : "HOME");
  if (!home) return;
  const local = envPath(env, "LOCALAPPDATA") ?? path.join(home, "AppData", "Local");
  const command = ENGINE_COMMANDS[engine] + (windows ? ".exe" : "");
  let bin: string;
  let args: string[];
  switch (engine) {
    case "codex":
      if (windows) return;
      // Only the official macOS standalone layout supports this update route.
      bin = path.join(home, ".local", "bin");
      args = ["update"];
      break;
    case "claude":
      bin = path.join(home, ".local", "bin");
      args = ["update"];
      break;
    case "antigravity":
      bin = windows ? path.join(local, "agy", "bin") : path.join(home, ".local", "bin");
      args = ["update"];
      break;
    case "kimi":
      bin = path.join(home, ".kimi-code", "bin");
      args = ["upgrade", "--yes"];
      break;
    case "omp":
      bin = windows ? path.join(local, "omp") : path.join(home, ".local", "bin");
      args = ["update"];
      break;
    case "opencode":
      if (windows || current.split(".")[0] !== latest.split(".")[0]) return;
      bin = path.join(home, ".opencode", "bin");
      args = ["upgrade", latest, "--method", "curl"];
      break;
    default:
      return;
  }
  const launcher = path.join(bin, command);
  if (bin.includes(windows ? ";" : ":") || !samePath(executable, launcher) || !samePath(await realpath(bin), bin)) return;
  const managed = engine === "codex" ? await standaloneCodex(home, launcher, real, current)
    : engine === "claude" && !windows ? await managedClaude(home, launcher, real, current)
    : samePath(real, launcher);
  if (managed) return { file: launcher, args, kind: "native" };
}

/** Plan only from the Host-selected executable and normalized publisher versions. */
export async function cliInstallPlan(engine: HostEngine, executable: string, current: string, latest: string, env: NodeJS.ProcessEnv): Promise<CliInstallPlan | undefined> {
  const windows = process.platform === "win32";
  if ((!windows && process.platform !== "darwin") || !localAbsolute(executable)
    || !cliVersionSchema.safeParse(current).success || !cliVersionSchema.safeParse(latest).success
    || !newerRelease(latest, current) || (engine === "kimi" && Number(current.split(".")[0]) < 2)) return;
  executable = path.normalize(executable);
  const name = path.basename(executable).toLowerCase();
  const command = ENGINE_COMMANDS[engine];
  if (!windows && name !== command) return;
  if (!windows || name === command + ".cmd" || name === command + ".ps1") {
    const plan = await npmPlan(engine, executable, current, latest, env).catch(() => undefined);
    if (plan) return plan;
  }
  if (windows && name !== command + ".exe") return;
  return nativePlan(engine, executable, current, latest, env).catch(() => undefined);
}
