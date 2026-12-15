import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeepSeekDesktopSourceError, resolveDeepSeekConfigHome } from "./deepseek-config-source.js";
import type { DeepSeekConfigSource } from "../state/deepseek-config-source.js";
import { parseDeepSeekModelCatalog, type DeepSeekModelCatalog } from "../codex/deepseek-models.js";
import { DEEPSEEK_HARNESS_PROFILE, prepareDeepSeekHarnessPrivateProfile, syncDeepSeekHarnessProfileRootFiles } from "../codex/deepseek-harness-profile.js";
import { DEEPSEEK_CATALOG_PREPARATION_MS, DEEPSEEK_CATALOG_QUERY_MS, DEEPSEEK_CATALOG_REFRESH_DEADLINE_MS } from "../client-protocol/deepseek-catalog-timing.js";
import { FileMutexTimeoutError, withFileMutex } from "../state/file-mutex.js";
import { DeepSeekHarnessProtocolClient } from "../codex/deepseek-harness-protocol.js";
import { stopChild, waitForStartupUrl, type DeepSeekHarnessChildProcess } from "../codex/deepseek-harness-host.js";
import { deepseekParentGuardEnvironment } from "../codex/deepseek-parent-guard.js";
import { executableSignature, spawnEngine } from "./engine-process.js";
import { resolveDeepSeekExecutable } from "./deepseek-executable.js";
import { modelDiscoveryEnabled } from "./cli-model-discovery.js";

// Background and legacy reads keep the short budget.
export const DEEPSEEK_CATALOG_PASSIVE_DEADLINE_MS = 7000;
export { DEEPSEEK_CATALOG_REFRESH_DEADLINE_MS };
const REFRESH_DEADLINE_MS = DEEPSEEK_CATALOG_REFRESH_DEADLINE_MS;
// A replacing read first waits this long for the previous child to exit and its private home to go.
const RECLAIM_WAIT_MS = 3000;
const unavailable = (): DeepSeekModelCatalog => ({ status: "unavailable", models: [] });
const timedOut = (): DeepSeekModelCatalog => ({ status: "unavailable", models: [], failureReason: "timeout" });
type Entry = {
  queryBudget: number; promise: Promise<DeepSeekModelCatalog>; answered: boolean; status?: DeepSeekModelCatalog["status"]; expires: number; verified?: { fingerprint: string; expires: number };
  reclaimed: boolean; whenReclaimed: Promise<void>;
};
const cache = new Map<string, Entry>();
export type DeepSeekDiscoveryTiming = {
  source?: DeepSeekConfigSource;
  /** Bind a prepared settings read to this exact CLI, profile and catalog contents. */
  onRead?: (current: () => Promise<boolean>) => void;
  /** A short in-flight probe may be retried once, without escalating background reads. */
  interactive?: boolean;
  /** Hub freshness owns settled results while ongoing reads are shared. */
  reread?: boolean;
  deadlineMs?: number; refreshDeadlineMs?: number; reclaimWaitMs?: number;
  /** When set, lock and profile preparation have a separate deadline before the CLI query starts. */
  preparationDeadlineMs?: number;
  /** A persistent private home for catalog reads, shared by every process of one Host and used one read at a
   * time. Its profile mirror is kept between reads, so an unchanged shared profile is not copied again.
   * Without it each read copies the profile into a new temporary home, as before. */
  catalogHome?: string;
};
export function deepSeekInteractiveCatalogTiming(platform: NodeJS.Platform): DeepSeekDiscoveryTiming {
  const queryTiming = { deadlineMs: DEEPSEEK_CATALOG_QUERY_MS, refreshDeadlineMs: DEEPSEEK_CATALOG_QUERY_MS };
  if (platform !== "win32") return queryTiming;
  return { ...queryTiming, preparationDeadlineMs: DEEPSEEK_CATALOG_PREPARATION_MS, reclaimWaitMs: DEEPSEEK_CATALOG_PREPARATION_MS };
}
const settledWithin = (promise: Promise<void>, ms: number) => new Promise<boolean>(resolve => {
  const timer = setTimeout(() => resolve(false), Math.max(0, ms)); timer.unref?.();
  void promise.then(() => { clearTimeout(timer); resolve(true); });
});

/** A file can grow after stat; cap the actual read and reject a changing copy. */
export async function readDeepSeekCatalogConfig(file: string): Promise<Buffer> {
  const limit = 2 * 1024 * 1024, handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > limit) throw new Error("catalog_config_unavailable");
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset > limit || offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("catalog_config_unavailable");
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

/** Catalog reads use the same selected CLI, source profile and environment as
 * native turns, but a disposable private home. No session/create, prompt,
 * model selection or settings write is sent. Shared credentials are copied,
 * never linked, because even CLI boot/migration must not write through them. */
export async function discoverDeepSeekModels(env: NodeJS.ProcessEnv = process.env, cwd?: string, fresh = false, timing: DeepSeekDiscoveryTiming = {}): Promise<DeepSeekModelCatalog> {
  if (!modelDiscoveryEnabled(env)) return unavailable();
  try {
    const context = async () => {
      const source = timing.source ?? "web";
      const home = await resolveDeepSeekConfigHome(env, source), executable = resolveDeepSeekExecutable(env);
      const catalogHome = timing.catalogHome && source === "desktop"
        ? path.join(timing.catalogHome, "desktop", createHash("sha256").update(home).digest("hex").slice(0, 16))
        : timing.catalogHome;
      const signatures = await Promise.all([...CONFIG_FILES, `profiles/${source}/cordis.patch.yml`, `profiles/${source}/package.json`].map(async name => {
        try { const info = await stat(path.join(home, name)); return [name, info.size, info.mtimeMs, info.ctimeMs, info.ino]; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return [name, null]; throw error; }
      }));
      const key = createHash("sha256").update(JSON.stringify([executableSignature(executable, env), source, home, env, cwd, signatures, catalogHome])).digest("hex");
      return { key, home, source, executable, catalogHome };
    };
    const { key, home, source, executable, catalogHome } = await context();
    const select = (entry: Entry) => {
      timing.onRead?.(async () => {
        if ((await context()).key !== key) return false;
        const latest = cache.get(key)?.verified;
        // A concurrent refresh may replace the cache entry without changing
        // any model or capability. Never wait for a probe inside a write.
        return !!entry.verified && latest?.fingerprint === entry.verified.fingerprint && latest.expires > Date.now();
      });
      return entry.promise;
    };
    const current = cache.get(key);
    // One read per configuration at a time: a read that has not answered yet is joined, refreshes included.
    if (current && !current.answered) {
      const result = await select(current);
      // A picker joining a short background probe can retry its timeout once.
      if (timing.interactive && result.failureReason === "timeout" && (timing.deadlineMs ?? 0) > current.queryBudget) {
        return discoverDeepSeekModels(env, cwd, cache.get(key) === current, { ...timing, reread: false, interactive: false,
          preparationDeadlineMs: timing.preparationDeadlineMs ?? (catalogHome ? timing.deadlineMs : undefined) });
      }
      return result;
    }
    // A passive read may reuse a recent answer. An explicit refresh never does, and a failure is never
    // reused: the next read (typically the user's "reload") is a real, new read.
    const failed = current?.status === "unavailable";
    // Do not hand out a nearly expired entry for a two-step settings
    // operation. Renew outside the Bot lock rather than extending its TTL.
    const headroom = timing.onRead ? 1_000 : 0;
    if (current && !fresh && !timing.reread && !failed && current.expires > Date.now() + headroom) return select(current);
    if (!current && cache.size >= 16) {
      const reclaimed = [...cache].find(([, entry]) => entry.answered && entry.reclaimed);
      if (reclaimed) cache.delete(reclaimed[0]); else return unavailable();
    }
    const queryBudget = fresh || failed ? timing.refreshDeadlineMs ?? REFRESH_DEADLINE_MS : timing.deadlineMs ?? DEEPSEEK_CATALOG_PASSIVE_DEADLINE_MS;
    // Separate contention for the shared mirror from a user's query. A second
    // Bot must still have its full CLI budget after the first releases the lock.
    const separate = timing.preparationDeadlineMs !== undefined || (catalogHome && timing.interactive);
    const deadline = Date.now() + (timing.preparationDeadlineMs ?? queryBudget);
    let reclaim!: () => void;
    const entry: Entry = { queryBudget, promise: Promise.resolve(unavailable()), answered: false, expires: 0, reclaimed: false, verified: current?.verified,
      whenReclaimed: new Promise<void>(resolve => { reclaim = () => { entry.reclaimed = true; resolve(); }; }) };
    entry.promise = (async () => {
      // Never overlap a replaced read's child or private home. If it does not finish exiting within the
      // bounded wait, answer unavailable without starting another; this entry is reclaimed with it.
      if (current && !current.reclaimed && !await settledWithin(current.whenReclaimed, Math.min(timing.reclaimWaitMs ?? RECLAIM_WAIT_MS, deadline - Date.now()))) {
        void current.whenReclaimed.then(reclaim); return timedOut();
      }
      return await readCatalog(executable, home, source, env, cwd, deadline, reclaim, catalogHome, separate ? queryBudget : undefined);
    })().catch(() => { reclaim(); return unavailable(); }).then(result => {
      entry.answered = true; entry.status = result.status; entry.expires = Date.now() + (result.status === "ready" ? 30_000 : 1000);
      entry.verified = result.status === "ready"
        ? { fingerprint: createHash("sha256").update(JSON.stringify(result)).digest("hex"), expires: entry.expires }
        : undefined;
      return result;
    });
    cache.set(key, entry);
    return await select(entry);
  } catch (error) {
    return error instanceof DeepSeekDesktopSourceError ? { ...unavailable(), sourceUnavailable: true } : unavailable();
  }
}

const CONFIG_FILES = ["cordis.patch.yml", "settings.yaml", ".env", ".credentials.yaml"] as const;
/** Written last, removed as soon as the read's child has exited. */
const CREDENTIALS = ".credentials.yaml";
const MIRROR_MARK = ".tarobird-catalog-mirror.json";
const TEMPORARY_PREFIX = "tarobird-dsh-catalog-";
/** A temporary home this old is no read's any more: the longest read ends within seconds. */
const ABANDONED_TEMPORARY_MS = 60 * 60_000;

async function readCatalog(executable: string, sharedHome: string, source: DeepSeekConfigSource, env: NodeJS.ProcessEnv, cwd: string | undefined, preparationDeadline: number, closed: () => void, catalogHome?: string, queryBudget?: number): Promise<DeepSeekModelCatalog> {
  const abort = new AbortController();
  let child: DeepSeekHarnessChildProcess | undefined, protocol: DeepSeekHarnessProtocolClient | undefined;
  let finished: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => finished ??= (async () => { await protocol?.close().catch(() => {}); if (child) await stopChild(child, 300); })();
  // The answer is returned as soon as it is read. Stopping the child and
  // cleaning up continue afterwards, and only then is this read reclaimed.
  let deliver!: (catalog: DeepSeekModelCatalog) => void;
  const delivered = new Promise<DeepSeekModelCatalog>(resolve => { deliver = resolve; });
  let deadline = preparationDeadline;
  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      deliver(timedOut());
      abort.abort();
      if (child) void stop();
    }, Math.max(1, deadline - Date.now()));
  };
  armTimer();
  const query = async (home: string, workspace: string) => {
    if (abort.signal.aborted || Date.now() >= preparationDeadline) throw new Error("catalog_timeout");
    if (queryBudget !== undefined) {
      deadline = Date.now() + queryBudget;
      armTimer();
    }
    if (source === "desktop" && !(await lstat(path.join(home, "profiles", "web", "package.json")).catch(() => undefined))?.isFile()) {
      throw new DeepSeekDesktopSourceError();
    }
    if (abort.signal.aborted) throw new Error("catalog_timeout");
    child = spawnEngine(executable, ["web", "--no-open", "--host", "127.0.0.1", "--port", "0"], {
      cwd: workspace, env: deepseekParentGuardEnvironment({ ...env, DSH_HOME: home }), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    }) as unknown as DeepSeekHarnessChildProcess;
    // No tokens, raw config, failure text or startup output reach callers/logs.
    const url = await waitForStartupUrl(child, Math.max(1, deadline - Date.now()));
    child.stdout.on("data", () => {}); child.stderr.on("data", () => {});
    if (abort.signal.aborted) throw new Error("catalog_timeout");
    protocol = new DeepSeekHarnessProtocolClient(url, { requestTimeoutMs: Math.max(1, deadline - Date.now()) });
    const catalog = parseDeepSeekModelCatalog(await protocol.readModelCatalog(abort.signal));
    clearTimeout(timer); deliver(catalog);
  };
  // Cleanup waits for preparation too; a timed-out profile copy must never
  // recreate files after its home has already been cleaned.
  const work = (catalogHome ? persistentRead(catalogHome, sharedHome, source, cwd, preparationDeadline, abort.signal, query, stop) : temporaryRead(sharedHome, source, cwd, abort.signal, query, stop))
    .finally(() => { clearTimeout(timer); closed(); });
  return await Promise.race([delivered, work.then(unavailable, error => {
    if (abort.signal.aborted || Date.now() >= deadline || error instanceof FileMutexTimeoutError || (error instanceof Error && error.message === "catalog_timeout")) return timedOut();
    return error instanceof DeepSeekDesktopSourceError ? { ...unavailable(), sourceUnavailable: true as const } : unavailable();
  })]);
}

type Query = (home: string, workspace: string) => Promise<void>;

/** The original layout: a new temporary home per read, removed afterwards. */
async function temporaryRead(sharedHome: string, source: DeepSeekConfigSource, cwd: string | undefined, signal: AbortSignal, query: Query, stop: () => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), TEMPORARY_PREFIX));
  const home = path.join(root, "home"), workspace = cwd ?? path.join(root, "workspace");
  try {
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (!cwd) await mkdir(workspace, { mode: 0o700 });
    const profiles = await stat(path.join(sharedHome, "profiles")).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error;
    });
    if (profiles || source === "desktop") await prepareDeepSeekHarnessPrivateProfile({ sharedHome, privateHome: home, source });
    else await mkdir(path.join(home, "profiles", "web"), { recursive: true, mode: 0o700 });
    await copyConfigFiles(sharedHome, home);
    if (signal.aborted) throw new Error("catalog_timeout");
    await query(home, workspace);
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
  }
}

/**
 * One persistent private home for every catalog read of this Host, one read
 * at a time across processes. The profile mirror is incremental, and skipped
 * entirely while the shared profile's packages are unchanged: then only its
 * few root files are compared and copied, a fixed amount of work however large
 * the shared packages are. A copy that outlives its read's deadline keeps
 * going, so the next read finds it done. Credentials are copied for the read
 * and removed as soon as its child has exited; a read interrupted by the Host
 * exiting leaves them only in this owner-only directory, replaced next time.
 */
async function persistentRead(catalogHome: string, sharedHome: string, source: DeepSeekConfigSource, cwd: string | undefined, deadline: number, signal: AbortSignal, query: Query, stop: () => Promise<void>): Promise<void> {
  sweepAbandonedTemporaryHomes();
  await mkdir(catalogHome, { recursive: true, mode: 0o700 });
  await withFileMutex(path.join(catalogHome, "catalog"), async () => {
    const home = path.join(catalogHome, "home"), workspace = cwd ?? path.join(catalogHome, "workspace");
    try {
      await ensureDirectory(home);
      // What an interrupted read left goes before this one starts.
      await scrubCatalogHome(home);
      if (!cwd) await ensureDirectory(workspace);
      await mirrorProfile(sharedHome, home, source);
      await copyConfigFiles(sharedHome, home);
      if (signal.aborted) throw new Error("catalog_timeout");
      await query(home, workspace);
    } finally {
      await stop();
      await scrubCatalogHome(home).catch(() => {});
    }
  }, { signal, waitTimeoutMs: Math.max(1, deadline - Date.now()) });
}

/** Keep only the package mirror between reads: credentials, configuration,
 * native state dsh wrote (imported settings, storages) and the profile's root
 * files are removed; the next read copies what it needs again. A directory
 * linked into the profile's root is part of the mirror: only a full mirror
 * recreates it, and a Windows junction may refuse a plain unlink. */
async function scrubCatalogHome(home: string): Promise<void> {
  await rm(path.join(home, CREDENTIALS), { force: true });
  for (const name of await readdir(home).catch(() => [] as string[])) {
    if (name === "profiles" || name === MIRROR_MARK) continue;
    await rm(path.join(home, name), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
  }
  const profile = path.join(home, "profiles", DEEPSEEK_HARNESS_PROFILE);
  for (const name of await readdir(profile).catch(() => [] as string[])) {
    if (name === ".tarobird-profile-mirror.json") continue;
    const entry = path.join(profile, name), info = await lstat(entry).catch(() => undefined);
    if (info && !info.isDirectory() && !info.isSymbolicLink()) await rm(entry, { force: true });
  }
}

async function ensureDirectory(directory: string): Promise<void> {
  const info = await lstat(directory).catch(() => undefined);
  if (info && !info.isDirectory()) await rm(directory, { force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

/** Mirror the shared profile into `home`, or only its root files when its packages have not changed since the last complete mirror. */
async function mirrorProfile(sharedHome: string, home: string, source: DeepSeekConfigSource): Promise<void> {
  const profiles = await stat(path.join(sharedHome, "profiles")).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error;
  });
  if (!profiles) {
    if (source === "desktop") throw new DeepSeekDesktopSourceError();
    // A mirror of another DeepSeek home (DSH_HOME moved) would still load its plugins here. It is emptied
    // the way a full mirror removes what it made (recorded entries only, a link as a link), against an
    // empty profile; the mark goes once that is done.
    if (await stat(path.join(home, MIRROR_MARK)).then(() => true, () => false)) {
      const empty = path.join(path.dirname(home), "empty-home");
      await mkdir(path.join(empty, "profiles"), { recursive: true, mode: 0o700 });
      await prepareDeepSeekHarnessPrivateProfile({ sharedHome: empty, privateHome: home });
      await rm(path.join(home, MIRROR_MARK), { force: true });
    }
    await mkdir(path.join(home, "profiles", DEEPSEEK_HARNESS_PROFILE), { recursive: true, mode: 0o700 });
    return;
  }
  const mark = path.join(home, MIRROR_MARK), signature = await sharedPackagesSignature(sharedHome, source);
  const previous = await readFile(mark, "utf8").then(text => (JSON.parse(text) as { signature?: unknown }).signature, () => undefined);
  if (previous === signature) { await syncDeepSeekHarnessProfileRootFiles({ sharedHome, privateHome: home, source }); return; }
  await rm(mark, { force: true });
  await prepareDeepSeekHarnessPrivateProfile({ sharedHome, privateHome: home, source });
  // Signed before the mirror began: a change made meanwhile is mirrored next time.
  await writeFile(mark, JSON.stringify({ signature }), { mode: 0o600 });
}

/**
 * What changes when a package is added, removed, updated or relinked in the
 * shared profile: its root entry names, each root directory, each installed
 * package directory and its manifest, and the package managers' own records.
 * One stat per package, not per file. Root file contents are compared on every read instead.
 */
export async function sharedPackagesSignature(sharedHome: string, source: DeepSeekConfigSource = "web"): Promise<string> {
  const profile = path.join(sharedHome, "profiles", source);
  const sign = async (file: string) => { try { const info = await stat(file); return [info.isDirectory() ? "d" : "f", info.size, info.mtimeMs, info.ctimeMs]; } catch { return null; } };
  const names = async (directory: string) => (await readdir(directory).catch(() => [] as string[])).sort();
  const parts: unknown[] = [];
  for (const name of await names(profile)) {
    const info = await sign(path.join(profile, name));
    // Root files are compared by content on every read; only the set of names matters here.
    parts.push([name, info?.[0] === "d" || /^(package(-lock)?\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock)$/.test(name) ? info : info?.[0]]);
  }
  const modules = path.join(profile, "node_modules");
  for (const file of [".package-lock.json", ".modules.yaml", ".yarn-state.yml"]) parts.push([file, await sign(path.join(modules, file))]);
  for (const name of await names(modules)) {
    if (name.startsWith(".")) continue;
    const packages = name.startsWith("@") ? (await names(path.join(modules, name))).map(child => `${name}/${child}`) : [name];
    if (name.startsWith("@")) parts.push([name, await sign(path.join(modules, name))]);
    for (const pkg of packages) parts.push([pkg, await sign(path.join(modules, pkg)), await sign(path.join(modules, pkg, "package.json"))]);
  }
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Shared configuration as of this read; a file the shared home no longer has is removed too. */
async function copyConfigFiles(sharedHome: string, home: string): Promise<void> {
  // Credentials last, so a failure before them leaves none behind.
  for (const name of CONFIG_FILES) {
    const target = path.join(home, name);
    let bytes: Buffer;
    try { bytes = await readDeepSeekCatalogConfig(path.join(sharedHome, name)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await rm(target, { force: true }); continue;
    }
    // Renamed over its target, so an existing entry is replaced, never written through.
    const staged = `${target}.${process.pid}.${Date.now()}.tmp`;
    try { await writeFile(staged, bytes, { mode: 0o600, flag: "wx" }); await rename(staged, target); }
    finally { await rm(staged, { force: true }).catch(() => {}); }
  }
}

let swept = false;
/** Earlier versions read in temporary homes and leave one, with a credentials copy, when their process is killed mid-read. */
function sweepAbandonedTemporaryHomes(): void {
  if (swept) return;
  swept = true;
  void (async () => {
    const directory = os.tmpdir();
    for (const name of await readdir(directory).catch(() => [] as string[])) {
      if (!name.startsWith(TEMPORARY_PREFIX)) continue;
      const entry = path.join(directory, name), info = await lstat(entry).catch(() => undefined);
      if (!info?.isDirectory() || Date.now() - info.mtimeMs < ABANDONED_TEMPORARY_MS) continue;
      if (process.platform !== "win32" && typeof process.getuid === "function" && info.uid !== process.getuid()) continue;
      await rm(entry, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {});
    }
  })();
}

export function resetDeepSeekModelDiscoveryForTest(): void { cache.clear(); swept = false; }
