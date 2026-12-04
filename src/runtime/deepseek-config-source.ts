import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { resolveDeepSeekHome } from "../config.js";
import type { DeepSeekConfigSource } from "../state/deepseek-config-source.js";

export const DEEPSEEK_DESKTOP_SOURCE_UNAVAILABLE = "deepseek_desktop_source_unavailable";

export class DeepSeekDesktopSourceError extends Error {
  constructor() {
    super("DeepSeek Harness Desktop configuration is unavailable. Open DeepSeek Harness Desktop on this Host to initialize its profile. For a separate Desktop DSH_HOME, set TAROBOT_DSH_DESKTOP_HOME on the TaroBird Host.");
  }
}

/** Desktop uses the normal Harness home unless it was launched with its own DSH_HOME.
 * Electron userData stores shell preferences, not the Harness profile. Require the
 * manifest created by Desktop, since an existing directory alone proves nothing. */
export async function resolveDeepSeekConfigHome(env: NodeJS.ProcessEnv, source: DeepSeekConfigSource = "web"): Promise<string> {
  const webHome = resolveDeepSeekHome(env);
  if (source === "web") return webHome;
  const explicit = env.TAROBOT_DSH_DESKTOP_HOME?.trim();
  const candidates = explicit
    ? [explicit.replace(/^"(.*)"$/, "$1")]
    : [webHome, resolveDeepSeekHome({ ...env, DSH_HOME: undefined })];
  for (const home of new Set(candidates)) {
    if (!path.isAbsolute(home)) continue;
    if (await hasDesktopProfile(home)) return await realpath(home);
  }
  throw new DeepSeekDesktopSourceError();
}

async function hasDesktopProfile(home: string): Promise<boolean> {
  try {
    const manifest = path.join(home, "profiles", "desktop", "package.json");
    const file = await open(manifest, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile()) return false;
      const buffer = Buffer.alloc(256 * 1024);
      const { bytesRead } = await file.read(buffer, 0, buffer.length);
      if (bytesRead === buffer.length) return false;
      const bundles: unknown = JSON.parse(buffer.toString("utf8", 0, bytesRead))?.dsh?.profile?.bundles;
      return Array.isArray(bundles) && bundles.length > 0 && bundles.every(bundle => typeof bundle === "string" && bundle.length > 0);
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
