import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { InstanceEngine } from "../state/instance-config.js";
import { deepseekDesktopLauncher, npmShimEntrypoint, resolveEngineExecutable } from "./engine-process.js";
import { resolveDeepSeekExecutable } from "./deepseek-executable.js";
import { resolveOmpExecutable, resolveOmpLaunchCommand } from "./omp-executable.js";
import { resolvePiExecutable, resolvePiLaunchCommand } from "./pi-executable.js";

const MAX_SYMLINK_HOPS = 16;
const MAX_WRAPPER_BYTES = 16_384;
const MAX_SMALL_SCRIPT_HASH_BYTES = 65_536;

export interface EngineCliSnapshot {
  engine: InstanceEngine;
  command: string;
  resolvedPath?: string;
  realPath?: string;
  /** Canonical identifier of this concrete installation (null when missing). */
  installationId: string | null;
  /** Deterministic digest covering symlink hops and nanosecond file stats (null when missing). */
  fingerprint: string | null;
  /** Existing parent directories relevant to watching this installation. */
  watchDirs: string[];
}

interface StatRecord {
  path: string;
  kind: "link" | "file";
  linkTarget?: string;
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  contentHash?: string;
}

const CODEX_TARGET_INFO: Record<string, { pkg: string; triple: string }> = {
  "darwin:arm64": { pkg: "@openai/codex-darwin-arm64", triple: "aarch64-apple-darwin" },
  "darwin:x64": { pkg: "@openai/codex-darwin-x64", triple: "x86_64-apple-darwin" },
  "linux:arm64": { pkg: "@openai/codex-linux-arm64", triple: "aarch64-unknown-linux-musl" },
  "linux:x64": { pkg: "@openai/codex-linux-x64", triple: "x86_64-unknown-linux-musl" },
  "win32:arm64": { pkg: "@openai/codex-win32-arm64", triple: "aarch64-pc-windows-msvc" },
  "win32:x64": { pkg: "@openai/codex-win32-x64", triple: "x86_64-pc-windows-msvc" },
};

function envValue(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (env[key] !== undefined) return env[key];
  if (platform !== "win32") return undefined;
  const upper = key.toUpperCase();
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper && value !== undefined) return value;
  }
  return undefined;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function resolveHomeDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  return platform === "win32"
    ? envValue(env, "USERPROFILE", platform) ?? envValue(env, "HOME", platform)
    : envValue(env, "HOME", platform) ?? envValue(env, "USERPROFILE", platform);
}

/** Resolves the exact CLI command string a worker for `engine` will spawn under `env`,
 * matching `src/config.ts`, `src/core/engine-factory.ts`, and `src/runtime/*-executable.ts`. */
export function resolveEngineLaunchCommand(
  engine: InstanceEngine,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  if (engine === "deepseek") return resolveDeepSeekExecutable(env, platform);
  if (engine === "pi") return resolvePiExecutable(env, platform);
  if (engine === "omp") return resolveOmpExecutable(env, platform);
  if (engine === "kimi") {
    const explicit = envValue(env, "KIMI_EXECUTABLE", platform);
    if (explicit) return unquote(explicit);
    const home = resolveHomeDir(env, platform);
    if (home) {
      const candidate = p.join(home, ".kimi-code", "bin", platform === "win32" ? "kimi.exe" : "kimi");
      if (existsSync(candidate)) return candidate;
    }
    return "kimi";
  }
  if (engine === "claude") {
    const explicit = envValue(env, "CLAUDE_EXECUTABLE", platform);
    if (explicit) return unquote(explicit);
    if (platform === "win32") {
      const appData = envValue(env, "APPDATA", platform) ?? (resolveHomeDir(env, platform) ? p.join(resolveHomeDir(env, platform)!, "AppData", "Roaming") : undefined);
      if (appData) {
        const cmd = p.join(appData, "npm", "claude.cmd");
        if (existsSync(cmd)) return cmd;
        const ps1 = p.join(appData, "npm", "claude.ps1");
        if (existsSync(ps1)) return ps1;
      }
    }
    return "claude";
  }
  if (engine === "antigravity") {
    const explicit = envValue(env, "ANTIGRAVITY_EXECUTABLE", platform);
    if (explicit) return unquote(explicit);
    if (platform === "win32") {
      const appData = envValue(env, "APPDATA", platform) ?? (resolveHomeDir(env, platform) ? p.join(resolveHomeDir(env, platform)!, "AppData", "Roaming") : undefined);
      if (appData) {
        const cmd = p.join(appData, "npm", "agy.cmd");
        if (existsSync(cmd)) return cmd;
        const ps1 = p.join(appData, "npm", "agy.ps1");
        if (existsSync(ps1)) return ps1;
      }
    }
    return "agy";
  }
  const explicit = envValue(env, "CODEX_EXECUTABLE", platform);
  if (explicit) return unquote(explicit);
  if (platform === "win32") {
    const appData = envValue(env, "APPDATA", platform) ?? (resolveHomeDir(env, platform) ? p.join(resolveHomeDir(env, platform)!, "AppData", "Roaming") : undefined);
    if (appData) {
      const cmd = p.join(appData, "npm", "codex.cmd");
      if (existsSync(cmd)) return cmd;
      const ps1 = p.join(appData, "npm", "codex.ps1");
      if (existsSync(ps1)) return ps1;
    }
  }
  return "codex";
}

export function resolveEngineLaunchPath(
  engine: InstanceEngine,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { command: string; resolvedPath?: string } {
  const command = resolveEngineLaunchCommand(engine, env, platform);
  if (engine === "pi") {
    const launch = resolvePiLaunchCommand(command, env, platform);
    return { command, resolvedPath: launch ? resolveEngineExecutable(launch, env, platform) : undefined };
  }
  if (engine === "omp") {
    const launch = resolveOmpLaunchCommand(command, env, platform);
    return { command, resolvedPath: launch ? resolveEngineExecutable(launch, env, platform) : undefined };
  }
  return { command, resolvedPath: resolveEngineExecutable(command, env, platform) };
}

function statFileRecord(filePath: string, includeSmallHash: boolean): StatRecord | undefined {
  try {
    const info = statSync(filePath, { bigint: true });
    if (!info.isFile()) return undefined;
    let contentHash: string | undefined;
    if (includeSmallHash && info.size <= BigInt(MAX_SMALL_SCRIPT_HASH_BYTES)) {
      try {
        contentHash = createHash("sha256").update(readFileSync(filePath)).digest("hex");
      } catch {
        // Non-readable or transient error: rely on file stats.
      }
    }
    return {
      path: filePath,
      kind: "file",
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      size: info.size.toString(),
      mtimeNs: info.mtimeNs.toString(),
      ctimeNs: info.ctimeNs.toString(),
      ...(contentHash ? { contentHash } : {}),
    };
  } catch {
    return undefined;
  }
}

function traceSymlinkChain(startPath: string, records: StatRecord[], watchDirs: Set<string>, platform: NodeJS.Platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  let current = startPath;
  const visited = new Set<string>();
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const visitKey = platform === "win32" ? current.toLowerCase() : current;
    if (visited.has(visitKey)) break;
    visited.add(visitKey);
    watchDirs.add(p.dirname(current));
    let info;
    try {
      info = lstatSync(current, { bigint: true });
    } catch {
      break;
    }
    if (!info.isSymbolicLink()) break;
    let target: string;
    try {
      target = readlinkSync(current);
    } catch {
      break;
    }
    records.push({
      path: current,
      kind: "link",
      linkTarget: target,
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      size: info.size.toString(),
      mtimeNs: info.mtimeNs.toString(),
      ctimeNs: info.ctimeNs.toString(),
    });
    current = p.isAbsolute(target) ? target : p.resolve(p.dirname(current), target);
  }
  try {
    const real = realpathSync(startPath);
    watchDirs.add(p.dirname(real));
    return real;
  } catch {
    return current;
  }
}

/** Recognizes simple POSIX shell wrapper scripts (`exec "/abs/path"` or `exec "$(dirname "$0")/..."`)
 * so updating either the wrapper or its delegated target binary invalidates the fingerprint,
 * and a temporarily missing delegated target is treated as an incomplete installation. */
function posixWrapperTarget(scriptPath: string): string | undefined {
  try {
    const info = statSync(scriptPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_WRAPPER_BYTES) return undefined;
    const text = readFileSync(scriptPath, "utf8");
    if (!text.startsWith("#!") || text.includes("\0")) return undefined;
    const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
    if (!/\b(?:sh|bash|zsh|dash)\b/i.test(firstLine)) return undefined;
    const dir = path.dirname(scriptPath);
    // Match the last explicit `exec` target (either absolute or relative to $0's directory).
    let matchTarget: string | undefined;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const absMatch = line.match(/^exec\s+(?:--?\S+\s+)*(?:(?:node|bun|deno|python3?)\s+)?["']?(\/[^"'\s]+)["']?/);
      if (absMatch?.[1]) {
        matchTarget = absMatch[1];
        continue;
      }
      const relMatch = line.match(/^exec\s+(?:--?\S+\s+)*(?:(?:node|bun|deno|python3?)\s+)?["'](?:\$\(dirname\s+["']?\$0["']?\)|\$[{]?(?:DIR|SCRIPT_DIR|BASEDIR|HERE)[}]?)\/([^"'\s]+)["']/);
      if (relMatch?.[1]) {
        matchTarget = path.resolve(dir, relMatch[1]);
      }
    }
    if (matchTarget && matchTarget !== scriptPath && !/[$`]/.test(matchTarget)) {
      return matchTarget;
    }
  } catch {
    // Non-shell or unreadable wrapper; ignore safely.
  }
  return undefined;
}

/** Extracts required delegated file paths from Windows `.cmd` shims even if a
 * target is temporarily missing mid-reinstall. */
function declaredCmdTargets(shimPath: string, platform: NodeJS.Platform): string[] {
  const p = platform === "win32" ? path.win32 : path.posix;
  const targets: string[] = [];
  try {
    const info = statSync(shimPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_WRAPPER_BYTES) return targets;
    const body = readFileSync(shimPath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
    if (p.basename(shimPath).toLowerCase() === "dsh.cmd") {
      const expected = [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
        "exit /b %errorlevel%",
      ].join("\n");
      if (body === expected) {
        targets.push(
          p.resolve(p.dirname(shimPath), "../../../..", "DeepSeek Harness.exe"),
          p.resolve(p.dirname(shimPath), "../../..", "app.asar"),
        );
        return targets;
      }
    }
    const match = body.match(/"%~?dp0%?[\\/]([^"\r\n]+\.(?:js|mjs|cjs))"/i);
    if (match?.[1] && !/[%$`]/.test(match[1])) {
      targets.push(p.resolve(p.dirname(shimPath), ...match[1].split(/[\\/]/)));
    }
  } catch {
    // Unreadable shim; ignore safely.
  }
  return targets;
}

function findNearestPackageRoot(entryFile: string, platform: NodeJS.Platform): string | undefined {
  const p = platform === "win32" ? path.win32 : path.posix;
  let dir = p.dirname(entryFile);
  for (let depth = 0; depth < 3; depth++) {
    const pkgJson = p.join(dir, "package.json");
    if (existsSync(pkgJson)) return dir;
    const parent = p.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

interface CompanionPlan {
  companions: Array<{ path: string; required: boolean }>;
  requiredAnyOf: Array<{ candidates: string[]; watchHintDirs: string[] }>;
}

function codexPackageRequiresPlatformBinary(pkgRoot: string, targetPkg: string, platform: NodeJS.Platform): boolean {
  const p = platform === "win32" ? path.win32 : path.posix;
  try {
    const pkg = JSON.parse(readFileSync(p.join(pkgRoot, "package.json"), "utf8")) as {
      name?: unknown;
      optionalDependencies?: Record<string, unknown>;
      dependencies?: Record<string, unknown>;
    };
    if (pkg.name !== "@openai/codex") return false;
    return Boolean(pkg.optionalDependencies?.[targetPkg] || pkg.dependencies?.[targetPkg]);
  } catch {
    return false;
  }
}

function collectCompanionFiles(
  engine: InstanceEngine,
  realPath: string,
  platform: NodeJS.Platform,
  arch: string,
): CompanionPlan {
  const p = platform === "win32" ? path.win32 : path.posix;
  const companions: Array<{ path: string; required: boolean }> = [];
  const requiredAnyOf: Array<{ candidates: string[]; watchHintDirs: string[] }> = [];

  if (/\.cmd$/i.test(realPath)) {
    const declared = declaredCmdTargets(realPath, platform);
    for (const target of declared) companions.push({ path: target, required: true });
    const desktop = deepseekDesktopLauncher(realPath);
    if (desktop) {
      companions.push({ path: desktop.executable, required: true });
      const asar = p.resolve(p.dirname(realPath), "../../..", "app.asar");
      companions.push({ path: asar, required: true });
    }
    const npmEntry = npmShimEntrypoint(realPath);
    if (npmEntry) companions.push({ path: npmEntry, required: true });
  }

  if (platform !== "win32") {
    const shellTarget = posixWrapperTarget(realPath);
    if (shellTarget) companions.push({ path: shellTarget, required: true });
  }

  const jsEntry = /\.(?:[cm]?js)$/i.test(realPath)
    ? realPath
    : companions.find(file => /\.(?:[cm]?js)$/i.test(file.path))?.path;

  if (jsEntry && existsSync(jsEntry)) {
    let resolvedJs = jsEntry;
    try { resolvedJs = realpathSync(jsEntry); } catch { /* keep jsEntry */ }
    if (resolvedJs !== realPath) companions.push({ path: resolvedJs, required: true });
    const pkgRoot = findNearestPackageRoot(resolvedJs, platform);
    if (pkgRoot) {
      companions.push({ path: p.join(pkgRoot, "package.json"), required: false });
      if (engine === "codex") {
        const target = CODEX_TARGET_INFO[`${platform}:${arch}`];
        if (target) {
          const binName = platform === "win32" ? "codex.exe" : "codex";
          const codeModeHostName = platform === "win32" ? "codex-code-mode-host.exe" : "codex-code-mode-host";
          const pkgSegments = target.pkg.split("/");
          const vendorRoots = [
            p.join(pkgRoot, "node_modules", ...pkgSegments),
            p.resolve(pkgRoot, "..", "..", ...pkgSegments),
            pkgRoot,
          ];
          const primaryBinCandidates = vendorRoots.map(root => p.join(root, "vendor", target.triple, "bin", binName));
          if (codexPackageRequiresPlatformBinary(pkgRoot, target.pkg, platform)) {
            requiredAnyOf.push({
              candidates: primaryBinCandidates,
              watchHintDirs: [
                pkgRoot,
                ...vendorRoots.map(root => p.join(root, "vendor", target.triple, "bin")),
              ],
            });
          } else {
            for (const candidate of primaryBinCandidates) {
              if (existsSync(candidate)) companions.push({ path: candidate, required: false });
            }
          }
          for (const vendorRoot of vendorRoots) {
            const optionalCandidates = [
              p.join(vendorRoot, "package.json"),
              p.join(vendorRoot, "vendor", target.triple, "bin", codeModeHostName),
            ];
            for (const candidate of optionalCandidates) {
              if (existsSync(candidate)) companions.push({ path: candidate, required: false });
            }
          }
        }
      }
    }
    if (engine === "pi") {
      const sibling = p.join(p.dirname(resolvedJs), "cli-runtime.js");
      if (existsSync(sibling)) companions.push({ path: sibling, required: false });
    }
  }

  return { companions, requiredAnyOf };
}

function addNearestExistingWatchDir(targetPath: string, watchDirs: Set<string>, platform: NodeJS.Platform): void {
  const p = platform === "win32" ? path.win32 : path.posix;
  let dir = p.dirname(targetPath);
  for (let depth = 0; depth < 4; depth++) {
    if (existsSync(dir)) {
      watchDirs.add(dir);
      return;
    }
    const parent = p.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

/** Captures the concrete on-disk CLI installation fingerprint for `engine` under `env`.
 * Uses fast synchronous filesystem metadata only (never spawns subprocesses). */
export function inspectEngineCli(
  engine: InstanceEngine,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): EngineCliSnapshot {
  const { command, resolvedPath } = resolveEngineLaunchPath(engine, env, platform);
  const p = platform === "win32" ? path.win32 : path.posix;
  if (!resolvedPath) {
    const watchDirs: string[] = [];
    if (p.isAbsolute(command)) {
      const dir = p.dirname(command);
      if (existsSync(dir)) watchDirs.push(dir);
    }
    return { engine, command, installationId: null, fingerprint: null, watchDirs };
  }

  const records: StatRecord[] = [];
  const watchDirs = new Set<string>();
  const realPath = traceSymlinkChain(resolvedPath, records, watchDirs, platform);
  const primary = statFileRecord(realPath, true);
  if (!primary) {
    return {
      engine,
      command,
      resolvedPath,
      realPath,
      installationId: null,
      fingerprint: null,
      watchDirs: [...watchDirs].filter(dir => existsSync(dir)),
    };
  }
  records.push(primary);

  const seenFiles = new Set<string>([platform === "win32" ? realPath.toLowerCase() : realPath]);
  const plan = collectCompanionFiles(engine, realPath, platform, arch);
  let missingRequired = false;

  const inspectCompanion = (companionPath: string): boolean => {
    const key = platform === "win32" ? companionPath.toLowerCase() : companionPath;
    if (seenFiles.has(key)) return existsSync(companionPath);
    seenFiles.add(key);
    addNearestExistingWatchDir(companionPath, watchDirs, platform);
    const compReal = traceSymlinkChain(companionPath, records, watchDirs, platform);
    const compKey = platform === "win32" ? compReal.toLowerCase() : compReal;
    seenFiles.add(compKey);
    const stat = statFileRecord(compReal, compReal.endsWith("package.json") || /\.(?:[cm]?js|sh|cmd|ps1)$/i.test(compReal));
    if (stat) {
      records.push(stat);
      return true;
    }
    addNearestExistingWatchDir(compReal, watchDirs, platform);
    return false;
  };

  for (const companion of plan.companions) {
    const ok = inspectCompanion(companion.path);
    if (!ok && companion.required) missingRequired = true;
  }

  for (const group of plan.requiredAnyOf) {
    let matched = 0;
    for (const candidate of group.candidates) {
      if (existsSync(candidate) && inspectCompanion(candidate)) matched++;
    }
    if (matched === 0) {
      missingRequired = true;
      for (const dir of group.watchHintDirs) {
        if (existsSync(dir)) watchDirs.add(dir);
        else addNearestExistingWatchDir(dir, watchDirs, platform);
      }
    }
  }

  if (missingRequired) {
    return {
      engine,
      command,
      resolvedPath,
      realPath,
      installationId: null,
      fingerprint: null,
      watchDirs: [...watchDirs].filter(dir => existsSync(dir)),
    };
  }

  const normalizedReal = platform === "win32" ? realPath.toLowerCase() : realPath;
  const normalizedResolved = platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
  const installationId = `${engine}:${normalizedReal}`;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ engine, resolvedPath: normalizedResolved, realPath: normalizedReal, records }))
    .digest("hex");

  return {
    engine,
    command,
    resolvedPath,
    realPath,
    installationId,
    fingerprint,
    watchDirs: [...watchDirs].filter(dir => existsSync(dir)),
  };
}

/** Extracts only the minimal launch environment keys needed to re-resolve an engine CLI. */
export function pickEngineLaunchEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const keys = new Set([
    "PATH",
    "PATHEXT",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "BUN_INSTALL",
    "PI_CODING_AGENT_DIR",
    "CODEX_EXECUTABLE",
    "CLAUDE_EXECUTABLE",
    "ANTIGRAVITY_EXECUTABLE",
    "KIMI_EXECUTABLE",
    "DSH_EXECUTABLE",
    "PI_EXECUTABLE",
    "OMP_EXECUTABLE",
  ]);
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (keys.has(platform === "win32" ? key.toUpperCase() : key)) {
      out[key] = value;
    }
  }
  return out;
}
