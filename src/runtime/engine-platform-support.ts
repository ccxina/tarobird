import type { HostEngine } from "../client-protocol/engine-settings.js";

export type EnginePlatformSupport =
  | { supported: true }
  | { supported: false; reason: "unsupported_host_platform" };

const SUPPORTED_HOST_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin", "win32", "linux"]);

/**
 * Authoritative per-host platform compatibility for built-in CLI engines.
 * Today all built-in engines (Codex, Claude Code, Antigravity, Kimi, DeepSeek
 * Harness, Pi, oh-my-pi, and OpenCode) publish native/Node/Python Linux CLIs;
 * any host platform outside darwin/win32/linux (or a future platform-restricted
 * engine) is reported explicitly instead of looking like a missing CLI.
 */
export function enginePlatformSupport(
  _engine: HostEngine,
  platform: NodeJS.Platform = process.platform,
): EnginePlatformSupport {
  if (!SUPPORTED_HOST_PLATFORMS.has(platform)) {
    return { supported: false, reason: "unsupported_host_platform" };
  }
  return { supported: true };
}
