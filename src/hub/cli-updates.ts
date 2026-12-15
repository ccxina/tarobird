import { readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cliUpdatesSchema, cliVersionSchema, type CliUpdates } from "../client-protocol/cli-updates.js";
import type { HostEngine } from "../client-protocol/engine-settings.js";
import { probeExecutableVersion } from "../host-cli/engine-discovery.js";
import { ENGINE_COMMANDS } from "../runtime/host-engine-settings.js";
import type { HubEngineSettings } from "./engine-settings.js";

const CACHE_MS = 4 * 60 * 60_000;
const RETRY_MS = 10 * 60_000;
const MAX_BYTES = 128 * 1024;
const packages = {
  codex: "@openai/codex", claude: "@anthropic-ai/claude-code", kimi: "@moonshot-ai/kimi-code",
  pi: "@earendil-works/pi-coding-agent", omp: "@oh-my-pi/pi-coding-agent",
  opencode: "opencode-ai",
} as const;

// Accept the version printed by these CLIs, not an arbitrary number in a diagnostic.
export function installedVersion(engine: HostEngine, output: string | null): string | undefined {
  if (!output) return;
  const value = output.trim().replace(/\x1b\[[\d;]*m/g, "");
  const match = /^(?:([a-z]+)(?:-cli)?[ /]+)?v?([\d.]+(?:-[\w.-]+)?)(?:\+[\w.-]+)?(?:\s+\([^)]*\))?$/i.exec(value);
  if (!match || (match[1] && match[1].toLowerCase() !== ENGINE_COMMANDS[engine])) return;
  return cliVersionSchema.safeParse(match[2]).data;
}

/** SemVer precedence, including numeric prerelease identifiers such as rc.10. */
export function newerRelease(candidate: string, current: string): boolean {
  const [next = "", nextPreview] = candidate.split(/-(.*)/);
  const [installed = "", currentPreview] = current.split(/-(.*)/);
  const a = next.split("."), b = installed.split(".");
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i]);
  if (!nextPreview || !currentPreview) return !nextPreview && !!currentPreview;
  const left = nextPreview.split("."), right = currentPreview.split(".");
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i]!, y = right[i]!;
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) return BigInt(x) > BigInt(y);
    return xn === yn ? x > y : yn;
  }
  return left.length > right.length;
}

function prereleaseFamily(version: string): string | undefined {
  return version.split(/-(.*)/)[1]?.split(".")[0];
}

function deepSeekRelease(tags: { latest?: unknown; next?: unknown }, current: string): string | undefined {
  const latest = cliVersionSchema.parse(tags.latest);
  const installedFamily = prereleaseFamily(current);
  const latestFamily = prereleaseFamily(latest);
  // DeepSeek publishes RCs on both tags. Stay on latest when its version is at
  // least the installed version, since the original install tag is unknown.
  if (!newerRelease(current, latest)) {
    return !latestFamily || installedFamily === latestFamily ? latest : undefined;
  }
  if (installedFamily === "rc" && tags.next !== undefined) {
    const next = cliVersionSchema.parse(tags.next);
    if (prereleaseFamily(next) === "rc" && newerRelease(next, current)) return next;
  }
}

type Target = { url: string; text?: boolean; deepSeekInstalledVersion?: string; codexStandalone?: boolean };
// No user-supplied URL, credential, path or installed version in a release request.
export function releaseTarget(engine: HostEngine, installed: string, file: string, stableClaude = false,
  platform: NodeJS.Platform = process.platform, arch: string = process.arch): Target | undefined {
  if (engine === "codex" && platform === "darwin"
    && /\/\.codex\/packages\/standalone\/releases\/[^/]+\/bin\/codex$/.test(file)) {
    return { url: "https://releases.openai.com/codex/channels/latest", codexStandalone: true };
  }
  if (engine === "antigravity") {
    const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
    const system = platform === "win32" ? "windows" : platform === "darwin" || platform === "linux" ? platform : null;
    if (!cpu || !system) return;
    return { url: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${system}_${cpu}.json` };
  }
  if (engine === "kimi" && Number(installed.split(".")[0]) < 2) return; // Legacy Python CLI.
  if (engine === "deepseek") {
    return {
      url: "https://registry.npmjs.org/-/package/@deepseek-ai%2fdsh/dist-tags",
      deepSeekInstalledVersion: installed,
    };
  }
  if (engine === "claude") {
    const cask = /\/Caskroom\/(claude-code(?:@latest)?)\//.exec(file);
    if (cask) return { url: `https://formulae.brew.sh/api/cask/${cask[1]}.json` };
    const npmLauncher = /\.cmd$/i.test(file) || (platform === "win32" && /\.ps1$/i.test(file));
    if (!/[\\/]node_modules[\\/]/i.test(file) && !npmLauncher) {
      return { url: "https://downloads.claude.ai/claude-code-releases/" + (stableClaude ? "stable" : "latest"), text: true };
    }
  }
  const name = engine === "opencode" && !installed.startsWith("1.") ? "@opencode/cli" : packages[engine];
  const tag = engine === "claude" && stableClaude ? "stable" : "latest";
  return { url: `https://registry.npmjs.org/${name.replace("/", "%2f")}/${tag}` };
}

async function stableChannel(env: NodeJS.ProcessEnv): Promise<boolean> {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || env.USERPROFILE || os.homedir(), ".claude");
  try {
    const file = path.join(dir, "settings.json");
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_BYTES) return false;
    return JSON.parse(await readFile(file, "utf8")).autoUpdatesChannel === "stable";
  } catch { return false; }
}

export async function publishedVersion(target: Target, signal: AbortSignal, request = fetch): Promise<string | undefined> {
  const response = await request(target.url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]), redirect: "error", credentials: "omit",
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error("cli_update_feed_unavailable");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("cli_update_feed_too_large");
    }
    chunks.push(chunk.value);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (target.text) return cliVersionSchema.parse(raw);
  const data = JSON.parse(raw);
  if (target.codexStandalone) {
    const match = typeof data?.tag_name === "string" ? /^rust-v(\d+\.\d+\.\d+)$/.exec(data.tag_name) : null;
    return cliVersionSchema.parse(match?.[1]);
  }
  if (target.deepSeekInstalledVersion) return deepSeekRelease(data, target.deepSeekInstalledVersion);
  return cliVersionSchema.parse(data.version);
}

type Discovery = Pick<HubEngineSettings, "refresh" | "status" | "environment">;

/** One check shared by the owner's workspaces and CLI. No timer or network work at Host startup. */
export class CliUpdateChecker {
  private readonly stop = new AbortController();
  private running?: Promise<CliUpdates>;
  private cached?: CliUpdates;
  private refreshedAt = -Infinity;
  constructor(private readonly discovery: Discovery, private readonly readVersion = probeExecutableVersion,
    private readonly lookup = publishedVersion, private readonly now = Date.now) {}

  check(refresh = false): Promise<CliUpdates> {
    this.stop.signal.throwIfAborted();
    if (this.running) return this.running;
    const age = this.cached && this.now() - this.cached.checkedAt;
    if (this.cached && age !== undefined && age >= 0 && (refresh
      ? this.now() >= this.refreshedAt && this.now() - this.refreshedAt < 15_000
      : age < (this.cached.unavailable.length ? RETRY_MS : CACHE_MS))) return Promise.resolve(this.cached);
    if (refresh) this.refreshedAt = this.now();
    this.running = this.scan(refresh).then(result => this.cached = result).finally(() => { this.running = undefined; });
    return this.running;
  }

  /** Drain a read that may have raced the install before dropping its version snapshot. */
  async invalidate(): Promise<void> {
    await this.running?.catch(() => undefined);
    this.cached = undefined;
    this.refreshedAt = -Infinity;
  }

  async probe(engine: HostEngine, executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    signal.throwIfAborted();
    const output = await this.readVersion(executable, env, undefined, { signal, forceRefresh: true, timeoutMs: 4000 });
    return installedVersion(engine, output);
  }

  async release(engine: HostEngine, executable: string, current: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    const target = releaseTarget(engine, current, await realpath(executable).catch(() => executable),
      engine === "claude" && await stableChannel(env));
    if (!target) throw new Error("cli_update_unavailable");
    return this.lookup(target, signal);
  }

  async close(): Promise<void> {
    this.stop.abort();
    await this.running?.catch(() => undefined);
  }

  private async scan(refresh: boolean): Promise<CliUpdates> {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(19_000)]);
    await this.discovery.refresh(refresh);
    const env = this.discovery.environment();
    const { engines, platform } = this.discovery.status();
    const launcherExtension = platform === "win32" ? /\.(?:cmd|bat|exe|ps1)$/i : /\.(?:cmd|bat|exe)$/i;
    const installed = engines.filter(e => e.available && e.executable && !e.platformUnsupported);
    const updates: CliUpdates["updates"] = [], unavailable: HostEngine[] = [];
    // Limit concurrent local processes, especially on Windows. Release lookups do not keep a process slot.
    const lookups: Promise<void>[] = [];
    const probe = async () => {
      for (let row; (row = installed.shift());) {
        const { id, executable } = row;
        if (!executable) continue;
        try {
          signal.throwIfAborted();
          const name = path.basename(executable).replace(launcherExtension, "").toLowerCase();
          if (name !== ENGINE_COMMANDS[id]) { unavailable.push(id); continue; }
          const current = await this.probe(id, executable, env, signal);
          if (!current) { unavailable.push(id); continue; }
          lookups.push(this.release(id, executable, current, env, signal).then(latest => {
            if (latest && newerRelease(latest, current)) updates.push({ engine: id, installed: current, latest });
          }).catch(() => { unavailable.push(id); }));
        } catch { unavailable.push(id); }
      }
    };
    await Promise.all([probe(), probe()]);
    await Promise.all(lookups);
    this.stop.signal.throwIfAborted();
    return cliUpdatesSchema.parse({ checkedAt: this.now(), updates: updates.sort((a, b) => a.engine.localeCompare(b.engine)), unavailable: unavailable.sort() });
  }
}
