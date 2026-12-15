import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { raceAbort } from "../runtime/abort-race.js";
import { DEEPSEEK_CATALOG_PASSIVE_DEADLINE_MS, DEEPSEEK_CATALOG_REFRESH_DEADLINE_MS } from "../runtime/deepseek-model-discovery.js";
import { resolveDeepSeekConfigHome } from "../runtime/deepseek-config-source.js";
import type { DeepSeekConfigSource } from "../state/deepseek-config-source.js";
import { resolveDeepSeekHome } from "../config.js";
import { expandPiPath, piAgentDir } from "../codex/pi-session-store.js";
import { ompAgentDir } from "../runtime/omp-executable.js";
import { opencodeConfigDir } from "../runtime/opencode-executable.js";
import { executableSignature } from "../runtime/engine-process.js";
import { fallbackModelCatalog, readModelCatalogAnswer, type ModelCatalogOptions, type ModelCatalogRead } from "../runtime/model-catalog.js";
import type { InstanceEngine } from "../state/instance-config.js";

/** An answer this recent is served as is. */
export const MODEL_CATALOG_FRESH_MS = 5 * 60_000;
/** Creation may reuse a recent complete DeepSeek answer from the same scope. */
export const DEEPSEEK_CREATION_CATALOG_MAX_AGE_MS = 2 * 60_000;
/** An older answer is still served at once, marked stale, while one background read replaces it. */
export const MODEL_CATALOG_STALE_MS = 24 * 60 * 60_000;
/** An unanswered read (signed out, too slow, missing) is retried this soon. */
export const MODEL_CATALOG_RETRY_MS = 15_000;

export type CachedModelCatalog = ModelCatalogRead & {
  /** Server clock time of the read that produced these choices. */
  readAt: number;
  /** Served from an answer older than the fresh window; a replacement is being read. */
  stale?: true;
  /** Identifies the inputs and probe validated before a DeepSeek Bot mutation. */
  creationStamp?: { key: string; read: symbol | undefined };
};
export type ModelCatalogRequest = {
  /** A new read is required: never serve a settled answer. */
  refresh?: boolean;
  /** Return an answer read after this time: creation waits for a stale answer's replacement. */
  after?: number;
  /** Require a recent complete answer or the actual result of one new or pending read. */
  validateDeepSeekCreation?: boolean;
  interactiveDeepSeek?: boolean;
  beforeDeepSeekRetry?: () => Promise<{ env: NodeJS.ProcessEnv; executable: string } | void>;
  deepseekConfigSource?: DeepSeekConfigSource;
};
type Reader = (engine: InstanceEngine, env: NodeJS.ProcessEnv, cwd: string | undefined, fresh: boolean, options: ModelCatalogOptions) => Promise<ModelCatalogRead>;
type Probe = { promise: Promise<ModelCatalogRead>; interactive: boolean; stamp: symbol };
type Entry = {
  value?: ModelCatalogRead;
  readAt: number;
  retryAt: number;
  inflight?: Probe;
  latest?: Probe;
  lastFailure?: ModelCatalogRead["failureReason"];
};

const fileSignature = (file: string): unknown => {
  try { const info = statSync(file); return [file, info.size, info.mtimeMs, info.ctimeMs, info.ino]; }
  catch { return [file, null]; }
};
const homeOf = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) => (platform === "win32" ? env.USERPROFILE ?? env.HOME : env.HOME ?? env.USERPROFILE) || os.homedir();
const claudeManagedSettings = () => process.platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.json"
  : process.platform === "win32" ? path.join(process.env.ProgramData || "C:\\ProgramData", "ClaudeCode", "managed-settings.json") : "/etc/claude-code/managed-settings.json";

/** Sign-in, account and model configuration files the engine's own CLI reads.
 * A change to any of them (or to the executable) is a different cache entry,
 * so a new login or setting is read at once instead of after the fresh window.
 * Logins kept in a system keychain (Claude on macOS, a Codex keyring) have no
 * file; they are seen through the fresh window, the stale re-read and the
 * explicit reread. */
export function engineStateFiles(engine: InstanceEngine, env: NodeJS.ProcessEnv, cwd?: string, source: DeepSeekConfigSource = "web", resolvedHome?: string, platform: NodeJS.Platform = process.platform): string[] {
  const home = homeOf(env, platform), within = (dir: string, names: string[]) => names.map(name => path.join(dir, name));
  switch (engine) {
    case "codex": return within(env.CODEX_HOME?.trim() || path.join(home, ".codex"), ["auth.json", "config.toml"]);
    // ~/.claude.json is rewritten by every Claude run, so it cannot sign anything.
    case "claude": return [...within(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude"), [".credentials.json", "settings.json", "settings.local.json"]), claudeManagedSettings()];
    case "antigravity": return [...within(path.join(home, ".gemini"), ["oauth_creds.json", "google_accounts.json"]), path.join(home, ".gemini", "antigravity-cli", "settings.json"), path.join(home, ".gemini", "config", "config.json")];
    case "pi": return [...within(piAgentDir(env, home, cwd), ["auth.json", "settings.json", "models.json"]), ...cwd ? within(path.join(cwd, ".pi"), ["settings.json", "models.json"]) : []];
    case "omp": return [...within(ompAgentDir(env, home, cwd), ["auth.json", "settings.json", "models.json", "models.yml", "config.yml"]), ...cwd ? within(path.join(cwd, ".omp"), ["settings.json", "models.yml", "config.yml"]) : []];
    case "opencode": {
      const xdgData = env.XDG_DATA_HOME?.trim();
      const xdgDataDir = xdgData
        ? (cwd ? path.resolve(cwd, expandPiPath(xdgData, home)) : path.resolve(expandPiPath(xdgData, home)))
        : undefined;
      const localAppData = (
        env.LOCALAPPDATA
        ?? (platform === "win32" ? Object.entries(env).find(([key]) => key.toUpperCase() === "LOCALAPPDATA")?.[1] : undefined)
      )?.trim();
      const winAuthDir = localAppData || (platform === "win32" ? path.join(home, "AppData", "Local") : undefined);
      return [...new Set([
        ...(env.OPENCODE_CONFIG?.trim() ? [env.OPENCODE_CONFIG.trim()] : []),
        ...within(opencodeConfigDir(env, home, cwd), ["opencode.json", "opencode.jsonc"]),
        ...(xdgDataDir ? [path.join(xdgDataDir, "opencode", "auth.json")] : []),
        path.join(home, ".local", "share", "opencode", "auth.json"),
        ...(winAuthDir ? [path.join(winAuthDir, "opencode", "auth.json")] : []),
        ...(cwd ? within(cwd, ["opencode.json", "opencode.jsonc"]) : []),
      ])];
    }
    case "deepseek": {
      let dsh: string; try { dsh = resolvedHome ?? resolveDeepSeekHome(env); } catch { return []; }
      return within(dsh, ["cordis.patch.yml", "settings.yaml", ".env", ".credentials.yaml", `profiles/${source}/cordis.patch.yml`, `profiles/${source}/package.json`]);
    }
    case "kimi":
    case "custom-acp": return [];
  }
}

const sortedEnv = (env: NodeJS.ProcessEnv) => Object.keys(env).sort().map(key => [key, env[key]]);

/** Hub-wide engine model catalogs. Every read here bypasses the per-engine
 * discovery caches (joining a read in progress): this cache decides freshness. */
export class ModelCatalogCache {
  private entries = new Map<string, Entry>();
  private pending = new Map<string, Entry>();
  constructor(private readonly options: { deepseekCatalogHome?: string } = {}, private readonly read: Reader = readModelCatalogAnswer, private readonly now: () => number = Date.now, private readonly platform: NodeJS.Platform = process.platform) {}

  key(engine: InstanceEngine, env: NodeJS.ProcessEnv, executable: string, cwd?: string, source?: DeepSeekConfigSource, deepseekHome?: string): string {
    // Only Pi, omp, OpenCode, and DeepSeek read a workspace.
    const workspace = engine === "pi" || engine === "omp" || engine === "opencode" || engine === "deepseek" ? cwd : undefined;
    return createHash("sha256").update(JSON.stringify([engine, workspace, source, sortedEnv(env), executableSignature(executable, env), engineStateFiles(engine, env, workspace, source, deepseekHome, this.platform).map(fileSignature)])).digest("hex");
  }

  async get(engine: InstanceEngine, env: NodeJS.ProcessEnv, executable: string, cwd: string | undefined, request: ModelCatalogRequest = {}): Promise<CachedModelCatalog> {
    // Kimi reads one local file and starts no process: nothing to save.
    if (engine === "kimi") return { ...await this.read(engine, env, cwd, false, {}), readAt: this.now() };
    const source = engine === "deepseek" ? request.deepseekConfigSource ?? "web" : undefined;
    let deepseekHome: string | undefined;
    if (source === "desktop") {
      try { deepseekHome = await resolveDeepSeekConfigHome(env, source); }
      catch { return { ...fallbackModelCatalog(engine), deepseekSourceUnavailable: true, readAt: this.now() }; }
    }
    const key = this.key(engine, env, executable, cwd, source, deepseekHome), entry = this.pending.get(key) ?? this.entries.get(key) ?? { readAt: 0, retryAt: 0 };
    const now = this.now(), answer = (): CachedModelCatalog => ({ ...entry.value!, readAt: entry.readAt });
    const interactive = engine === "deepseek" && request.interactiveDeepSeek === true;
    const shortTimeout = interactive && !entry.inflight && entry.latest?.interactive === false
      && now < entry.retryAt && entry.lastFailure === "timeout" ? entry.latest : undefined;
    const readForCaller = async (fresh: boolean): Promise<{ result: ModelCatalogRead; probe?: Probe }> => {
      const start = () => this.start(key, entry, engine, env, executable, cwd, fresh, source, deepseekHome, interactive);
      const retry = async (short: Probe) => {
        const current = await request.beforeDeepSeekRetry?.();
        const latestEnv = current?.env ?? env;
        const home = source === "desktop" ? await resolveDeepSeekConfigHome(latestEnv, source).catch(() => undefined) : deepseekHome;
        if ((source === "desktop" && !home) || this.key(engine, latestEnv, current?.executable ?? executable, cwd, source, home) !== key) return undefined;
        const latestEntry = this.pending.get(key) ?? this.entries.get(key);
        if (latestEntry !== entry) return latestEntry?.latest;
        // Multiple long callers can finish their guards at different times.
        // Share the replacement even if it has already answered.
        return entry.latest === short ? start() : entry.latest;
      };

      let probe = shortTimeout ? await retry(shortTimeout) : entry.inflight ?? start();
      if (!probe) return { result: fallbackModelCatalog(engine) };
      let result = await this.awaitRead(probe, interactive, fresh);
      if (interactive && !shortTimeout && !probe.interactive && result.failureReason === "timeout") {
        probe = await retry(probe);
        result = probe ? await probe.promise : fallbackModelCatalog(engine);
      }
      return { result, probe };
    };
    if (engine === "deepseek" && request.validateDeepSeekCreation) {
      if (!shortTimeout && !request.refresh && !entry.inflight && entry.value?.answered && entry.value.status === "ready"
        && now - entry.readAt < DEEPSEEK_CREATION_CATALOG_MAX_AGE_MS) {
        return { ...answer(), creationStamp: { key, read: entry.latest?.stamp } };
      }
      const { result, probe } = await readForCaller(true);
      return { ...result, readAt: this.now(), creationStamp: { key, read: probe?.stamp } };
    }
    const joinShort = interactive && entry.inflight?.interactive === false && !entry.value?.answered;
    if (entry.value && !request.refresh && !shortTimeout && !joinShort) {
      if (request.after !== undefined) {
        // A follow-up waits for the replacement once; a replacement that went
        // unanswered leaves the earlier answer, which is returned unmarked.
        if (entry.readAt > request.after || !entry.inflight && now < entry.retryAt) return answer();
      } else if (entry.value.answered ? now - entry.readAt < MODEL_CATALOG_FRESH_MS : now < entry.retryAt) return answer();
      else if (entry.value.answered && now - entry.readAt < MODEL_CATALOG_STALE_MS) {
        // An earlier answer stays usable while one replacement is read.
        if (!entry.inflight && now >= entry.retryAt) void this.start(key, entry, engine, env, executable, cwd, false, source, deepseekHome);
        return { ...answer(), stale: true };
      }
    }
    const { result, probe } = await readForCaller(!!request.refresh);
    // An explicit reread reports what this read found; others what the cache now holds.
    return request.refresh || !entry.value || !probe ? { ...result, readAt: entry.readAt || this.now() } : answer();
  }

  async isCurrentDeepSeekCreation(catalog: CachedModelCatalog, env: NodeJS.ProcessEnv, executable: string, cwd: string | undefined, source: DeepSeekConfigSource = "web"): Promise<boolean> {
    const stamp = catalog.creationStamp;
    if (!stamp) return false;
    const home = source === "desktop" ? await resolveDeepSeekConfigHome(env, source).catch(() => undefined) : undefined;
    if (source === "desktop" && !home) return false;
    const key = this.key("deepseek", env, executable, cwd, source, home);
    const entry = this.entries.get(key);
    return key === stamp.key && !!entry && !entry.inflight && entry.latest?.stamp === stamp.read
      && this.now() - entry.readAt < DEEPSEEK_CREATION_CATALOG_MAX_AGE_MS;
  }

  private awaitRead(probe: Probe, interactive: boolean, fresh: boolean): Promise<ModelCatalogRead> {
    if (interactive || !probe.interactive) return probe.promise;
    // A legacy caller can share the result of a longer probe within its own
    // deadline. Its timeout leaves that probe and the shared cache alone.
    const deadline = fresh ? DEEPSEEK_CATALOG_REFRESH_DEADLINE_MS : DEEPSEEK_CATALOG_PASSIVE_DEADLINE_MS;
    return raceAbort(() => probe.promise, AbortSignal.timeout(deadline), () => ({
      ...fallbackModelCatalog("deepseek"), failureReason: "timeout",
    }));
  }

  /** Bound saved answers separately from native probes that have not returned. */
  private file(key: string, entry: Entry): void {
    this.entries.delete(key);
    if (this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, entry);
  }

  private start(key: string, entry: Entry, engine: InstanceEngine, env: NodeJS.ProcessEnv, executable: string, cwd: string | undefined, explicit: boolean, source?: DeepSeekConfigSource, deepseekHome?: string, interactive = false): Probe {
    this.file(key, entry);
    const options: ModelCatalogOptions = { reread: true, ...(interactive ? { interactiveDeepSeek: true } : {}), ...(source ? { deepseekConfigSource: source } : {}), ...this.options.deepseekCatalogHome ? { deepseekCatalogHome: this.options.deepseekCatalogHome } : {} };
    const promise = this.read(engine, env, cwd, explicit, options).catch(() => fallbackModelCatalog(engine)).then(async result => {
      const after = source === "desktop"
        ? await resolveDeepSeekConfigHome(env, source).then(home => this.key(engine, env, executable, cwd, source, home), () => undefined)
        : this.key(engine, env, executable, cwd, source, deepseekHome);
      // DeepSeek's private mirror cannot refresh shared inputs. A change
      // during discovery invalidates the result even for joined requests.
      if (engine === "deepseek" && after !== key) {
        entry.value = undefined;
        result = { ...fallbackModelCatalog(engine), ...(after === undefined ? { deepseekSourceUnavailable: true } : {}) };
      }
      if (entry.inflight === probe) entry.inflight = undefined;
      entry.lastFailure = result.failureReason;
      // An explicit reread reports what the engine says now. A passive read
      // that went unanswered keeps an earlier answer and is retried later.
      if (result.answered || explicit || !entry.value?.answered) { entry.value = result; entry.readAt = this.now(); }
      entry.retryAt = this.now() + MODEL_CATALOG_RETRY_MS;
      // A CLI may refresh its own sign-in file while answering. File the
      // answer under the state it left too, so the next request still finds it.
      if (this.pending.get(key) === entry) {
        this.pending.delete(key);
        if (engine !== "deepseek" && after && after !== key && !this.entries.has(after) && !this.pending.has(after)) this.file(after, entry);
      }
      return result;
    });
    const probe = { promise, interactive, stamp: Symbol() };
    entry.latest = entry.inflight = probe;
    this.pending.set(key, entry);
    return probe;
  }

  clear(): void { this.entries.clear(); this.pending.clear(); }
}
