import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { InstanceEngine } from "../state/instance-config.js";
import { deepseekDesktopLauncher, npmShimEntrypoint, resolveEngineExecutable } from "./engine-process.js";
import { resolveDeepSeekExecutable } from "./deepseek-executable.js";
import { resolveOmpExecutable, resolveOmpLaunchCommand } from "./omp-executable.js";
import { resolveOpenCodeExecutable, resolveOpenCodeLaunchCommand } from "./opencode-executable.js";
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
  if (engine === "opencode") return resolveOpenCodeExecutable(env, platform);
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
  if (engine === "opencode") {
    const launch = resolveOpenCodeLaunchCommand(command, env, platform);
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

interface ShellWordPart {
  kind: "literal" | "cmdsub" | "var";
  text: string;
  quoted: boolean;
}

/** Parses one simple POSIX shell command line into words while honoring single
 * quotes, double quotes, backslash escapes, and nested `$(...)` command
 * substitutions. Returns `undefined` on syntax/unclosed quotes or unsupported
 * dynamic expansions (`\`` or unparseable syntax). */
function parsePosixShellWords(line: string): ShellWordPart[][] | undefined {
  const words: ShellWordPart[][] = [];
  let i = 0;
  const n = line.length;

  const consumeCmdSub = (start: number): { text: string; end: number } | undefined => {
    // `start` points at `$` of `$(` — each nested `$(...)` opens its own quoting context.
    let pos = start + 2;
    const quoteStack: Array<"'" | '"' | null> = [null];
    while (pos < n && quoteStack.length > 0) {
      const ch = line[pos]!;
      const quote = quoteStack[quoteStack.length - 1]!;
      if (quote === "'") {
        if (ch === "'") quoteStack[quoteStack.length - 1] = null;
        pos++;
        continue;
      }
      if (quote === '"') {
        if (ch === "\\" && pos + 1 < n) { pos += 2; continue; }
        if (ch === '"') { quoteStack[quoteStack.length - 1] = null; pos++; continue; }
        if (ch === "$" && line[pos + 1] === "(") { quoteStack.push(null); pos += 2; continue; }
        pos++;
        continue;
      }
      if (ch === "\\" && pos + 1 < n) { pos += 2; continue; }
      if (ch === "'" || ch === '"') { quoteStack[quoteStack.length - 1] = ch; pos++; continue; }
      if (ch === "$" && line[pos + 1] === "(") { quoteStack.push(null); pos += 2; continue; }
      if (ch === "(") { quoteStack.push(null); pos++; continue; }
      if (ch === ")") { quoteStack.pop(); pos++; continue; }
      pos++;
    }
    if (quoteStack.length !== 0) return undefined;
    return { text: line.slice(start, pos), end: pos };
  };

  while (i < n) {
    while (i < n && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= n || line[i] === "#") break;
    // Stop at shell command separators/redirections.
    if (";&|<>".includes(line[i]!)) break;

    const parts: ShellWordPart[] = [];
    const pushLiteral = (text: string, quoted: boolean) => {
      if (!text) return;
      const last = parts.at(-1);
      if (last && last.kind === "literal" && last.quoted === quoted) last.text += text;
      else parts.push({ kind: "literal", text, quoted });
    };

    while (i < n) {
      const ch = line[i]!;
      if (ch === " " || ch === "\t" || ";&|<>".includes(ch)) break;
      if (ch === "'") {
        const close = line.indexOf("'", i + 1);
        if (close === -1) return undefined;
        pushLiteral(line.slice(i + 1, close), true);
        i = close + 1;
        continue;
      }
      if (ch === '"') {
        i++;
        let closed = false;
        while (i < n) {
          const dch = line[i]!;
          if (dch === '"') { i++; closed = true; break; }
          if (dch === "\\" && i + 1 < n) {
            const next = line[i + 1]!;
            if ('"$`\\'.includes(next)) { pushLiteral(next, true); i += 2; continue; }
            pushLiteral("\\" + next, true);
            i += 2;
            continue;
          }
          if (dch === "`") return undefined;
          if (dch === "$") {
            if (line[i + 1] === "(") {
              const sub = consumeCmdSub(i);
              if (!sub) return undefined;
              parts.push({ kind: "cmdsub", text: sub.text, quoted: true });
              i = sub.end;
              continue;
            }
            const varMatch = line.slice(i).match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/);
            if (varMatch) {
              parts.push({ kind: "var", text: varMatch[1] ?? varMatch[2]!, quoted: true });
              i += varMatch[0].length;
              continue;
            }
            // Any other `$` expansion (e.g. `$@`, `$1`, `${VAR:-default}`): mark as unresolvable var.
            parts.push({ kind: "var", text: "", quoted: true });
            i++;
            continue;
          }
          pushLiteral(dch, true);
          i++;
        }
        if (!closed) return undefined;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= n) return undefined;
        pushLiteral(line[i + 1]!, false);
        i += 2;
        continue;
      }
      if (ch === "`") return undefined;
      if (ch === "$") {
        if (line[i + 1] === "(") {
          const sub = consumeCmdSub(i);
          if (!sub) return undefined;
          parts.push({ kind: "cmdsub", text: sub.text, quoted: false });
          i = sub.end;
          continue;
        }
        const varMatch = line.slice(i).match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/);
        if (varMatch) {
          parts.push({ kind: "var", text: varMatch[1] ?? varMatch[2]!, quoted: false });
          i += varMatch[0].length;
          continue;
        }
        parts.push({ kind: "var", text: "", quoted: false });
        i++;
        continue;
      }
      pushLiteral(ch, false);
      i++;
    }

    words.push(parts);
  }
  return words;
}

const INVOCATION_DIR_CMDSUB_RE = /^\$\(\s*(?:dirname\s+(?:--\s+)?(?:["']?\$0["']?)|cd\s+(?:--\s+)?["']?\$\(\s*dirname\s+(?:--\s+)?["']?\$0["']?\s*\)["']?(?:\s*>\s*\/dev\/null(?:\s+2>&1)?)?\s*&&\s*pwd(?:\s+-L)?)\s*\)$/;
const INVOCATION_PHYSICAL_DIR_CMDSUB_RE = /^\$\(\s*cd\s+(?:--\s+)?["']?\$\(\s*dirname\s+(?:--\s+)?["']?\$0["']?\s*\)["']?(?:\s*>\s*\/dev\/null(?:\s+2>&1)?)?\s*&&\s*pwd\s+-P\s*\)$/;
const REAL_SCRIPT_DIR_CMDSUB_RE = /^\$\(\s*dirname\s+(?:--\s+)?["']?\$\(\s*(?:realpath|readlink\s+-f)\s+(?:--\s+)?["']?\$0["']?\s*\)["']?\s*\)$/;
const INTERPRETER_BASENAMES = new Set(["node", "bun", "deno", "python", "python3"]);

interface PosixScriptDirs {
  /** Logical directory of POSIX `$0` (the symlink/invocation path). */
  invocationDir: string;
  /** Physical `realpath` of `invocationDir` (for `cd "$(dirname "$0")" && pwd -P`). */
  invocationPhysicalDir: string;
  /** Physical directory of the symlink-resolved script file (for `realpath "$0"` / `readlink -f "$0"`). */
  realScriptDir: string;
}

function resolveStaticShellWord(
  parts: ShellWordPart[],
  dirs: PosixScriptDirs,
  staticVars: Map<string, string>,
): string | undefined {
  if (parts.length === 0) return undefined;
  let resolved = "";
  for (const part of parts) {
    if (part.kind === "literal") {
      // Unquoted glob wildcards are dynamic expansions, not a static file path.
      if (!part.quoted && /[*?[\]]/.test(part.text)) return undefined;
      resolved += part.text;
    } else if (part.kind === "cmdsub") {
      if (INVOCATION_DIR_CMDSUB_RE.test(part.text)) resolved += dirs.invocationDir;
      else if (INVOCATION_PHYSICAL_DIR_CMDSUB_RE.test(part.text)) resolved += dirs.invocationPhysicalDir;
      else if (REAL_SCRIPT_DIR_CMDSUB_RE.test(part.text)) resolved += dirs.realScriptDir;
      else return undefined;
    } else {
      if (!part.text || !staticVars.has(part.text)) return undefined;
      resolved += staticVars.get(part.text)!;
    }
  }
  if (!resolved || /[\x00-\x1f\x7f]/.test(resolved)) return undefined;
  return resolved;
}

/** Recognizes POSIX shell wrapper scripts (`exec "/abs/path with spaces"`,
 * `exec "$(dirname "$0")/..."`, `DIR="$(dirname "$0")"; exec "$DIR/..."`,
 * `exec node "/abs/cli.js"`) with full POSIX quoting and exact `$0` semantics
 * so updating either the wrapper or its actual delegated target invalidates the
 * fingerprint, unused bystander files are ignored, and a temporarily missing
 * target is treated as an incomplete installation. */
function posixWrapperTargets(scriptPath: string, invocationPath?: string): string[] {
  try {
    const info = statSync(scriptPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_WRAPPER_BYTES) return [];
    const text = readFileSync(scriptPath, "utf8");
    if (!text.startsWith("#!") || text.includes("\0")) return [];
    const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
    if (!/\b(?:sh|bash|zsh|dash)\b/i.test(firstLine)) return [];

    const invocationDir = path.dirname(invocationPath ?? scriptPath);
    let invocationPhysicalDir = invocationDir;
    try { invocationPhysicalDir = realpathSync(invocationDir); } catch { /* keep logical dir */ }
    const dirs: PosixScriptDirs = {
      invocationDir,
      invocationPhysicalDir,
      realScriptDir: path.dirname(scriptPath),
    };
    const targets: string[] = [];
    const seen = new Set<string>();
    const staticVars = new Map<string, string>();

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      // Track simple static variable assignments such as `DIR="$(cd "$(dirname "$0")" && pwd)"`
      // or `BIN="/path/with spaces/bin"`.
      const assignMatch = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.+)$/);
      if (assignMatch) {
        const name = assignMatch[1]!;
        const rhsWords = parsePosixShellWords(assignMatch[2]!);
        const value = rhsWords?.length === 1 ? resolveStaticShellWord(rhsWords[0]!, dirs, staticVars) : undefined;
        if (value && path.isAbsolute(value)) staticVars.set(name, path.resolve(value));
        else staticVars.delete(name);
        continue;
      }

      if (!/^exec(?:\s|$)/.test(line)) continue;
      const words = parsePosixShellWords(line);
      if (!words || words.length < 2) continue;

      // Skip `exec` flags (`-c`, `-l`, `-a <argv0>`, `--`).
      let idx = 1;
      while (idx < words.length) {
        const flag = resolveStaticShellWord(words[idx]!, dirs, staticVars);
        if (flag === "--") { idx++; break; }
        if (flag === "-a") { idx += 2; continue; }
        if (flag && /^-[cl]+$/.test(flag)) { idx++; continue; }
        break;
      }
      if (idx >= words.length) continue;

      let cmd = resolveStaticShellWord(words[idx]!, dirs, staticVars);
      if (!cmd) continue;

      // Unwrap optional `env` / `/usr/bin/env` before interpreter.
      if (cmd === "env" || cmd === "/usr/bin/env") {
        idx++;
        while (idx < words.length) {
          const next = resolveStaticShellWord(words[idx]!, dirs, staticVars);
          if (next && (next.startsWith("-") || next.includes("="))) { idx++; continue; }
          break;
        }
        if (idx >= words.length) continue;
        cmd = resolveStaticShellWord(words[idx]!, dirs, staticVars);
        if (!cmd) continue;
      }

      // If `exec` invokes a JS/Python interpreter, inspect its script argument instead.
      const base = path.basename(cmd);
      let candidatePath: string | undefined;
      if (INTERPRETER_BASENAMES.has(base)) {
        idx++;
        while (idx < words.length) {
          const arg = resolveStaticShellWord(words[idx]!, dirs, staticVars);
          if (!arg) { candidatePath = undefined; break; }
          if (arg === "--") { idx++; continue; }
          if (arg.startsWith("-")) { idx++; continue; }
          candidatePath = arg;
          break;
        }
      } else {
        candidatePath = cmd;
      }

      if (!candidatePath || !path.isAbsolute(candidatePath)) continue;
      const normalized = path.resolve(candidatePath);
      if (normalized === scriptPath || normalized === invocationPath || seen.has(normalized)) continue;
      seen.add(normalized);
      targets.push(normalized);
    }
    return targets;
  } catch {
    // Non-shell or unreadable wrapper; ignore safely.
  }
  return [];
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
  resolvedPath: string,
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
    const shellTargets = posixWrapperTargets(realPath, resolvedPath);
    if (shellTargets.length === 1) {
      companions.push({ path: shellTargets[0]!, required: true });
    } else if (shellTargets.length > 1) {
      requiredAnyOf.push({
        candidates: shellTargets,
        watchHintDirs: shellTargets.map(target => p.dirname(target)),
      });
    }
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
  const plan = collectCompanionFiles(engine, realPath, resolvedPath, platform, arch);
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
    "OPENCODE_EXECUTABLE",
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
