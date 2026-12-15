import os from "node:os";
import path from "node:path";
import { expandPiPath } from "../codex/pi-session-store.js";
import { executableCandidates, resolveEngineExecutable } from "./engine-process.js";

/**
 * Resolve OpenCode's configuration directory, matching OpenCode v2 XDG paths:
 * - `OPENCODE_CONFIG_DIR` if explicitly set
 * - `$XDG_CONFIG_HOME/opencode` if `XDG_CONFIG_HOME` is set
 * - `~/.config/opencode` otherwise
 */
export function opencodeConfigDir(env: NodeJS.ProcessEnv, homeDir = os.homedir(), cwd?: string): string {
  const resolveDir = (raw: string) => {
    const expanded = expandPiPath(raw, homeDir);
    return cwd ? path.resolve(cwd, expanded) : path.resolve(expanded);
  };
  const explicit = env.OPENCODE_CONFIG_DIR?.trim();
  if (explicit) return resolveDir(explicit);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(resolveDir(xdg), "opencode");
  return path.join(homeDir, ".config", "opencode");
}

/**
 * Resolve the file an `opencode` launch executes. A bare command name is resolved
 * strictly through absolute PATH directories (never relative to the workspace).
 * An explicit absolute path is returned unchanged.
 */
export function resolveOpenCodeLaunchCommand(command: string, env: NodeJS.ProcessEnv, platform = process.platform): string | undefined {
  const windows = platform === "win32";
  const name = command.trim().replace(/^"(.*)"$/, "$1");
  if (!name) return undefined;
  if (windows ? /[\\/]/.test(name) : name.includes("/")) return command;
  const absolute = (file: string) => windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(file) : path.posix.isAbsolute(file);
  for (const file of executableCandidates(name, env, platform)) {
    const found = absolute(file) ? resolveEngineExecutable(file, env, platform) : undefined;
    if (found) return found;
  }
  return undefined;
}

/**
 * Shared by launch, Doctor, Host engine settings, and availability checks.
 * Covers OpenCode's official install paths: explicit OPENCODE_EXECUTABLE override,
 * PATH, ~/.opencode/bin (official installer), ~/.local/bin, bun global installs
 * ($BUN_INSTALL/bin, ~/.bun/bin), Homebrew (/opt/homebrew/bin, /usr/local/bin),
 * and Windows standard install/shim directories.
 */
export function resolveOpenCodeExecutable(env: NodeJS.ProcessEnv, platform = process.platform): string {
  const windows = platform === "win32", p = windows ? path.win32 : path.posix;
  const value = (key: string) => env[key] ?? (windows ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1] : undefined);
  const explicit = value("OPENCODE_EXECUTABLE");
  if (explicit !== undefined && explicit !== "") return explicit.trim().replace(/^"(.*)"$/, "$1");
  if (resolveEngineExecutable("opencode", env, platform)) return "opencode";
  const absolute = (candidate: string | undefined) => candidate && !/[\x00-\x1f\x7f]/.test(candidate)
    && (windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(candidate) : p.isAbsolute(candidate)) ? candidate : undefined;
  const home = absolute(value(windows ? "USERPROFILE" : "HOME"));
  const bunInstall = absolute(value("BUN_INSTALL"));
  const localAppData = absolute(value("LOCALAPPDATA")) ?? (home && p.join(home, "AppData", "Local"));
  const roaming = absolute(value("APPDATA")) ?? (home && p.join(home, "AppData", "Roaming"));
  const binNames = windows ? ["opencode.exe", "opencode.cmd", "opencode.ps1"] : ["opencode"];
  const dirs = [
    ...(home ? [p.join(home, ".opencode", "bin")] : []),
    ...(bunInstall ? [p.join(bunInstall, "bin")] : []),
    ...(home ? [p.join(home, ".bun", "bin"), p.join(home, ".local", "bin")] : []),
    ...(platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : platform === "linux" ? [path.posix.join("/", "home", "linuxbrew", ".linuxbrew", "bin"), "/usr/local/bin", "/snap/bin", "/var/lib/snapd/snap/bin"] : !windows ? ["/usr/local/bin"] : []),
    ...(windows && localAppData ? [p.join(localAppData, "opencode", "bin"), p.join(localAppData, "Programs", "opencode")] : []),
    ...(windows && roaming ? [p.join(roaming, "npm")] : []),
    ...(windows && home ? [p.join(home, "scoop", "shims")] : []),
  ];
  for (const dir of dirs) {
    for (const bin of binNames) {
      const candidate = p.join(dir, bin);
      if (resolveEngineExecutable(candidate, env, platform)) return candidate;
    }
  }
  return "opencode";
}
