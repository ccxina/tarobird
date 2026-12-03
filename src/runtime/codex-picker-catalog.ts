import { createHash, createHmac, randomUUID } from "node:crypto";
import { constants, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { open, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AdapterQuotaCache, codexCatalogCredentialLayers, readPlatformEnv, resolvePlatformHome } from "../codex/adapter-account-quota.js";
import { modelChoiceSchema, type ModelSettings } from "../client-protocol/model.js";
import { resolveDefaultCodexExecutable } from "../config.js";
import { withFileMutex } from "../state/file-mutex.js";
import { readValidatedConfigFile } from "../state/instance-config.js";
import { JsonStore } from "../state/json-store.js";
import { discoverCodex, modelDiscoveryEnabled } from "./cli-model-discovery.js";
import { resolveEngineExecutable } from "./engine-process.js";
import { modelEffortChoices } from "./model-catalog.js";

const FRESH_MS = 5 * 60_000;
const MAX_AGE_MS = 24 * 60 * 60_000;
const RETRY_MS = 15_000;
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const savedSchema = z.object({
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.uuid(),
  providerScope: z.string().regex(/^[a-f0-9]{64}$/),
  readAt: z.number().int().nonnegative(),
  choices: z.array(modelChoiceSchema).min(2).max(513),
});
type SavedCatalog = z.infer<typeof savedSchema>;
export type CodexPickerCatalogRead = { choices: ModelSettings["choices"]; revision: string; needsRefresh: boolean; current: () => Promise<boolean> };

function fileVersion(file: string): string {
  try {
    const info = statSync(file, { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "missing";
  }
}

const catalogFileSchema = z.object({ models: z.array(z.object({
  slug: z.string(), visibility: z.string(),
  supported_reasoning_levels: z.array(z.object({ effort: z.string() })),
})).max(512) });
const nativeSchema = catalogFileSchema.extend({
  identity: z.string().regex(/^[a-f0-9]{64}$/),
  client_version: z.string().min(1),
  fetched_at: z.string(),
});
const effectiveConfigSchema = z.object({
  config: z.object({
    model_catalog_json: z.string().nullish(),
    model_provider: z.string().nullish(),
    model_providers: z.record(z.string(), z.object({ model_catalog_url: z.string().nullish() })).nullish(),
  }),
  origins: z.record(z.string(), z.object({ name: z.object({
    type: z.string(), file: z.string().optional(), profile: z.string().nullish(),
  }) })),
});

function visibleRows(rows: z.infer<typeof catalogFileSchema>["models"]) {
  return new Map(rows.filter(model => model.visibility === "list")
    .map(model => [model.slug, model.supported_reasoning_levels.map(level => level.effort)]));
}

async function readCatalogFile(file: string) {
  try {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size > MAX_CATALOG_BYTES) return;
      const data = Buffer.alloc(Number(before.size) + 1);
      let length = 0;
      while (length < data.length) {
        const { bytesRead } = await handle.read(data, length, data.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (BigInt(length) !== before.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return;
      return { raw: JSON.parse(data.toString("utf8", 0, length)) as unknown, digest: createHash("sha256").update(data.subarray(0, length)).digest("hex") };
    } finally { await handle.close(); }
  } catch { return; }
}

async function readNative(file: string) {
  const contents = await readCatalogFile(file), parsed = nativeSchema.safeParse(contents?.raw);
  if (!contents || !parsed.success) return;
  const value = parsed.data;
  return {
    digest: contents.digest, fetchedAt: Date.parse(value.fetched_at), version: value.client_version,
    // Codex marks a provider-denied entry with Chrono's minimum UTC date.
    identity: value.identity, rejected: value.models.length === 0 && value.fetched_at.startsWith("-262"),
    models: visibleRows(value.models),
  };
}

async function readExplicit(file: string) {
  const contents = await readCatalogFile(file), parsed = catalogFileSchema.safeParse(contents?.raw);
  if (contents && parsed.success) return { digest: contents.digest, models: visibleRows(parsed.data.models) };
}

function matchesHostConfig(file: string, origin: z.infer<typeof effectiveConfigSchema>["origins"][string] | undefined) {
  try {
    return origin?.name.type === "user" && !origin.name.profile && !!origin.name.file && realpathSync(origin.name.file) === realpathSync(file);
  } catch { return false; }
}

function nativeVersion(userAgent: string | undefined) {
  return /^tarocub\/(0\.(\d+)\.\d+)\b/.exec(userAgent ?? "");
}

function watchTarget(file: string): { directory: string; name: string } | undefined {
  for (let directory = path.dirname(file); directory !== file; directory = path.dirname(file)) {
    try { if (statSync(directory).isDirectory()) return { directory, name: path.basename(file) }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; }
    file = directory;
  }
}

type FileSnapshot<T> = { file: string; version: string; promise: Promise<T> };
function readVersioned<T>(file: string, cached: FileSnapshot<T> | undefined, read: (file: string) => Promise<T>) {
  const version = fileVersion(file);
  return cached?.file === file && cached.version === version ? cached : { file, version, promise: read(file) };
}

export class CodexPickerCatalog {
  private readonly file: string;
  private readonly store: JsonStore<SavedCatalog | null>;
  private readonly key: Buffer;
  private pending?: { scope: string; result: Promise<SavedCatalog | null | undefined> };
  private failed?: { scope: string; until: number };
  private watched?: { owner: string; catalog: SavedCatalog };
  private watchers: FSWatcher[] = [];
  private expiry?: ReturnType<typeof setTimeout>;
  private check?: ReturnType<typeof setTimeout>;
  private local?: FileSnapshot<Awaited<ReturnType<typeof readExplicit>>>;
  private native?: FileSnapshot<Awaited<ReturnType<typeof readNative>>>;
  private stopped = false;

  constructor(private readonly stateDir: string, secret: string, private readonly env: () => NodeJS.ProcessEnv, private readonly invalidate: () => void) {
    this.file = path.join(stateDir, "codex-picker-catalog.json");
    this.store = new JsonStore(this.file, value => savedSchema.parse(value));
    this.key = createHmac("sha256", secret).update("codex-picker-catalog.v1").digest();
  }

  private async context(owner: string) {
    if (this.stopped) return;
    try {
      const botConfig = path.join(this.stateDir, "config.json");
      const config = await readValidatedConfigFile(botConfig, { forExecution: true });
      if ((config.engine ?? "codex") !== "codex") return;
      const cwd = path.resolve(config.workspacePath ?? config.resume?.workspacePath ?? path.join(this.stateDir, "workspace"));
      const env = this.env(), executable = resolveEngineExecutable(resolveDefaultCodexExecutable(env), env);
      if (!executable) return;
      const authority = new AdapterQuotaCache("codex", executable, env, cwd, undefined, process.platform, this.key).capture("catalog");
      const home = path.resolve(readPlatformEnv(env, "CODEX_HOME")?.trim() || path.join(resolvePlatformHome(env), ".codex"));
      const userConfig = path.join(home, "config.toml");
      const layers = [userConfig, path.join(home, "requirements.toml")];
      for (let dir = cwd;; dir = path.dirname(dir)) {
        layers.push(path.join(dir, ".codex", "config.toml"));
        if (dir === path.dirname(dir)) break;
      }
      const { material, explicit, endpoint, providerCredential } = codexCatalogCredentialLayers(layers, env);
      if (!authority.verifiable && !explicit && !(endpoint && providerCredential)) return;
      const nativeFile = path.join(home, "models_cache.json");
      const explicitFile = explicit ? path.resolve(home, explicit) : undefined;
      const files = [botConfig, path.join(home, "auth.json"), executable, ...layers, explicitFile ?? nativeFile];
      let local: Awaited<ReturnType<typeof readExplicit>>;
      if (explicitFile) {
        this.local = readVersioned(explicitFile, this.local, readExplicit);
        local = await this.local.promise;
        if (!local) return;
      }
      const scope = createHmac("sha256", this.key).update(JSON.stringify([
        owner, cwd, home, authority.credentialRevision, executable, fileVersion(executable), material, ...(local ? [local.digest] : []),
      ])).digest("hex");
      return { scope, cwd, files, userConfig, nativeFile, explicitFile, local, endpoint, env: { ...env, CODEX_EXECUTABLE: executable } };
    } catch { return; }
  }

  private async nativeSnapshot(file: string) {
    this.native = readVersioned(file, this.native, readNative);
    return this.native.promise;
  }

  private providerScope(identity: string): string {
    return createHmac("sha256", this.key).update("provider:").update(identity).digest("hex");
  }

  private async rejected(file: string, catalog: SavedCatalog) {
    const native = await this.nativeSnapshot(file);
    return !!native?.rejected && this.providerScope(native.identity) === catalog.providerScope;
  }

  private watchScope(owner: string, catalog: SavedCatalog, files: string[]) {
    if (owner === this.watched?.owner && catalog.revision === this.watched.catalog.revision &&
      catalog.readAt === this.watched.catalog.readAt) return;
    this.clearWatch();
    const observed = { owner, catalog };
    this.watched = observed;
    let rebind = false;
    const queueCheck = (renamed = false) => {
      if (this.watched !== observed) return;
      rebind ||= renamed;
      if (this.check) return;
      this.check = setTimeout(() => {
        this.check = undefined;
        const updateWatch = rebind;
        rebind = false;
        void (async () => {
          const context = await this.context(owner);
          const rejected = context && !context.local && await this.rejected(context.nativeFile, catalog).catch(() => true);
          if (this.watched !== observed) return;
          if (context?.scope === catalog.scope && !rejected && Date.now() - catalog.readAt < MAX_AGE_MS) {
            if (updateWatch) { this.clearWatch(); this.watchScope(owner, catalog, context.files); }
            return;
          }
          if (rejected) await this.remove(catalog);
          if (this.watched !== observed) return;
          this.clearWatch();
          this.invalidate();
        })().catch(() => undefined);
      }, 75);
      this.check.unref();
    };
    const targets = new Map<string, Set<string>>();
    const add = (file: string) => {
      const target = watchTarget(file);
      if (!target) return;
      const names = targets.get(target.directory) ?? new Set<string>();
      names.add(target.name);
      targets.set(target.directory, names);
    };
    for (const file of files) {
      add(file);
      try { const target = realpathSync(file); if (target !== file) add(target); } catch { /* The parent watches initial creation. */ }
    }
    for (const [directory, names] of targets) {
      try {
        const watcher = watch(directory, { persistent: false }, (event, name) => { if (!name || names.has(name)) queueCheck(event === "rename"); });
        watcher.on("error", () => { watcher.close(); queueCheck(); });
        this.watchers.push(watcher);
      } catch { /* Requests and writes still recheck their authority. */ }
    }
    this.expiry = setTimeout(queueCheck, Math.max(0, catalog.readAt + MAX_AGE_MS - Date.now()));
    this.expiry.unref();
    // Changes between the verified read and watch registration must still be seen.
    queueCheck();
  }

  private clearWatch() {
    clearTimeout(this.check);
    clearTimeout(this.expiry);
    this.check = undefined;
    this.expiry = undefined;
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    this.watched = undefined;
  }

  dispose() { this.stopped = true; this.clearWatch(); }

  private async remove(catalog: SavedCatalog) {
    await withFileMutex(this.file, async () => {
      const stored = await this.store.read(null).catch(() => null);
      if (stored?.revision === catalog.revision && stored.readAt === catalog.readAt) await unlink(this.file);
    }).catch(() => undefined);
  }

  async get(owner: string, refresh = false): Promise<CodexPickerCatalogRead | undefined> {
    const context = await this.context(owner);
    if (!context) return;
    const stored = await this.store.read(null).catch(() => null);
    let catalog = stored?.scope === context.scope && Date.now() - stored.readAt < MAX_AGE_MS ? stored : null;
    const sameAccount = async () => (await this.context(owner))?.scope === context.scope;
    if (catalog && !context.local && await this.rejected(context.nativeFile, catalog).catch(() => true)) {
      await this.remove(catalog);
      catalog = null;
    }
    if (refresh && (!catalog || Date.now() - catalog.readAt >= FRESH_MS)) {
      const fresh = await this.refresh(owner, context, catalog);
      if (fresh === undefined) return;
      catalog = fresh;
    }
    if (!catalog || !await sameAccount()) return;
    const { choices, revision, readAt } = catalog;
    const current = async () => {
      const latest = await this.store.read(null).catch(() => null);
      return latest?.scope === context.scope && latest.revision === revision && Date.now() - latest.readAt < MAX_AGE_MS &&
        (context.local !== undefined || !await this.rejected(context.nativeFile, latest).catch(() => true)) && await sameAccount();
    };
    this.watchScope(owner, catalog, context.files);
    return { choices, revision, needsRefresh: Date.now() - readAt >= FRESH_MS, current };
  }

  private refresh(owner: string, context: NonNullable<Awaited<ReturnType<CodexPickerCatalog["context"]>>>, previous: SavedCatalog | null) {
    if (this.pending?.scope === context.scope) return this.pending.result;
    if (this.failed?.scope === context.scope && Date.now() < this.failed.until) return Promise.resolve(undefined);
    const pending = { scope: context.scope, result: Promise.resolve<SavedCatalog | null | undefined>(undefined) };
    pending.result = (async () => {
      if (!modelDiscoveryEnabled(context.env)) return;
      const before = context.local ? undefined : await this.nativeSnapshot(context.nativeFile);
      const started = Date.now();
      const discovered = await discoverCodex(context.env, context.cwd, !!(context.local || context.endpoint));
      const effective = effectiveConfigSchema.safeParse(discovered.configRead);
      let source: { models: Map<string, string[]>; scope: string; readAt: number };
      if (context.local && context.explicitFile) {
        if (!effective.success || !effective.data.config.model_catalog_json ||
          !matchesHostConfig(context.userConfig, effective.data.origins.model_catalog_json) ||
          realpathSync(effective.data.config.model_catalog_json) !== realpathSync(context.explicitFile)) return;
        source = { models: context.local.models, scope: this.providerScope(context.local.digest), readAt: Date.now() };
      } else {
        const after = await this.nativeSnapshot(context.nativeFile);
        if (!after || after.rejected || !(after.fetchedAt <= Date.now() && Date.now() - after.fetchedAt < FRESH_MS)) return;
        const providerScope = this.providerScope(after.identity);
        const newlyConfirmed = before?.digest !== after.digest && after.fetchedAt >= started;
        const endpoint = context.endpoint, version = nativeVersion(discovered.userAgent);
        // Codex validates cache identity for explicit endpoints. In this
        // app-server generation an explicit endpoint has no bundled fallback.
        const nativeEndpoint = endpoint && effective.success && version && Number(version[2]) >= 173 &&
          version[1] === after.version && !effective.data.config.model_catalog_json &&
          effective.data.config.model_provider === endpoint.provider &&
          effective.data.config.model_providers?.[endpoint.provider]?.model_catalog_url === endpoint.url &&
          matchesHostConfig(context.userConfig, effective.data.origins.model_provider) &&
          matchesHostConfig(context.userConfig, effective.data.origins[["model_providers", endpoint.provider, "model_catalog_url"].join(".")]);
        if (!newlyConfirmed && previous?.providerScope !== providerScope && !nativeEndpoint) return;
        source = { models: after.models, scope: providerScope, readAt: after.fetchedAt };
      }
      if ((await this.context(owner))?.scope !== context.scope || this.pending !== pending) return;
      const choices = discovered.models.flatMap(model => {
        const verified = source.models.get(model.id);
        if (!verified) return [];
        return [{ ...model, efforts: modelEffortChoices("codex", model.id)
          .filter(effort => effort === "" || verified.includes(effort) && model.efforts.includes(effort)) }];
      });
      if (choices.length === 0) {
        // A verified empty catalog must stop the old list.
        if (previous) {
          await this.remove(previous);
          if (this.watched?.catalog.revision === previous.revision) this.clearWatch();
          this.invalidate();
        }
        return null;
      }
      const nextChoices: ModelSettings["choices"] = [{ id: "", efforts: [""] }, ...choices];
      const { scope: providerScope, readAt } = source;
      const revision = previous?.providerScope === providerScope && JSON.stringify(previous.choices) === JSON.stringify(nextChoices)
        ? previous.revision : randomUUID();
      const next = savedSchema.parse({ scope: context.scope, providerScope, revision, choices: nextChoices, readAt });
      return withFileMutex(this.file, async () => {
        if (this.pending !== pending || (await this.context(owner))?.scope !== context.scope) return;
        await this.store.write(next);
        if (previous && previous.revision !== revision) this.invalidate();
        return next;
      });
    })().catch(() => undefined).then(result => {
      if (this.pending === pending) {
        this.pending = undefined;
        this.failed = result ? undefined : { scope: context.scope, until: Date.now() + RETRY_MS };
      }
      return result;
    });
    this.pending = pending;
    return pending.result;
  }
}
