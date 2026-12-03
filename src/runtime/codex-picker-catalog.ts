import { createHash, createHmac, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AdapterQuotaCache, codexCatalogCredentialLayers, readPlatformEnv, resolvePlatformHome } from "../codex/adapter-account-quota.js";
import { modelChoiceSchema, type ModelSettings } from "../client-protocol/model.js";
import { resolveDefaultCodexExecutable } from "../config.js";
import { readValidatedConfigFile } from "../state/instance-config.js";
import { JsonStore } from "../state/json-store.js";
import { withFileMutex } from "../state/file-mutex.js";
import { discoverCodex, modelDiscoveryEnabled } from "./cli-model-discovery.js";
import { resolveEngineExecutable } from "./engine-process.js";
import { modelEffortChoices } from "./model-catalog.js";

const FRESH_MS = 5 * 60_000;
const MAX_AGE_MS = 24 * 60 * 60_000;
const RETRY_MS = 15_000;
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
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "missing";
  }
}

// The native list can include the CLI's own bundled fallback. Accept only rows
// backed by a provider snapshot published by Codex during this exchange.
async function providerSnapshot(file: string) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) return;
    const data = await readFile(file);
    const value = z.object({
      identity: z.string().regex(/^[a-f0-9]{64}$/),
      client_version: z.string().min(1),
      fetched_at: z.string(),
      models: z.array(z.object({
        slug: z.string(),
        visibility: z.string(),
        supported_reasoning_levels: z.array(z.object({ effort: z.string() })),
      })).max(512),
    }).parse(JSON.parse(data.toString("utf8")));
    const models = new Map(value.models.filter(model => model.visibility === "list")
      .map(model => [model.slug, model.supported_reasoning_levels.map(level => level.effort)]));
    return {
      digest: createHash("sha256").update(data).digest("hex"), fetchedAt: Date.parse(value.fetched_at),
      // Codex marks a provider-denied entry with Chrono's minimum UTC date.
      identity: value.identity, rejected: value.models.length === 0 && value.fetched_at.startsWith("-262"),
      models,
    };
  } catch { return; }
}

export class CodexPickerCatalog {
  private readonly file: string;
  private readonly store: JsonStore<SavedCatalog | null>;
  private readonly key: Buffer;
  private pending?: { scope: string; result: Promise<SavedCatalog | null | undefined> };
  private failed?: { scope: string; until: number };
  private watch?: { owner: string; catalog: SavedCatalog };
  private native?: { file: string; version: string; promise: ReturnType<typeof providerSnapshot> };
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(private readonly stateDir: string, secret: string, private readonly env: () => NodeJS.ProcessEnv, private readonly invalidate: () => void) {
    this.file = path.join(stateDir, "codex-picker-catalog.json");
    this.store = new JsonStore(this.file, value => savedSchema.parse(value));
    this.key = createHmac("sha256", secret).update("codex-picker-catalog.v1").digest();
  }

  private async context(owner: string) {
    if (this.stopped) return;
    try {
      const config = await readValidatedConfigFile(path.join(this.stateDir, "config.json"), { forExecution: true });
      if ((config.engine ?? "codex") !== "codex") return;
      const cwd = path.resolve(config.workspacePath ?? config.resume?.workspacePath ?? path.join(this.stateDir, "workspace"));
      const env = this.env();
      const command = resolveDefaultCodexExecutable(env);
      const executable = resolveEngineExecutable(command, env);
      if (!executable) return;
      const authority = new AdapterQuotaCache("codex", executable, env, cwd, undefined, process.platform, this.key).capture("catalog");
      if (!authority.verifiable) return;
      const home = readPlatformEnv(env, "CODEX_HOME")?.trim() || path.join(resolvePlatformHome(env), ".codex");
      // A trusted ancestor can contribute configuration. A file replacement or
      // policy edit invalidates the catalog without exporting any account token.
      const layers = [path.join(home, "config.toml"), path.join(home, "requirements.toml")];
      for (let dir = cwd;; dir = path.dirname(dir)) {
        layers.push(path.join(dir, ".codex", "config.toml"));
        if (dir === path.dirname(dir)) break;
      }
      const scope = createHmac("sha256", this.key).update(JSON.stringify([
        owner, cwd, home, authority.credentialRevision, executable, fileVersion(executable), codexCatalogCredentialLayers(layers, env),
      ])).digest("hex");
      return { scope, cwd, nativeFile: path.join(home, "models_cache.json"), env: { ...env, CODEX_EXECUTABLE: executable } };
    } catch { return; }
  }

  private async nativeSnapshot(file: string) {
    const version = fileVersion(file), cached = this.native;
    if (cached?.file === file && cached.version === version) return cached.promise;
    const promise = providerSnapshot(file);
    this.native = { file, version, promise };
    return promise;
  }

  private providerScope(identity: string): string {
    return createHmac("sha256", this.key).update("provider:").update(identity).digest("hex");
  }

  private async rejected(file: string, catalog: SavedCatalog) {
    const native = await this.nativeSnapshot(file);
    return !!native?.rejected && this.providerScope(native.identity) === catalog.providerScope;
  }

  private watchScope(owner: string, catalog: SavedCatalog) {
    this.watch = { owner, catalog };
    if (this.timer) return;
    this.timer = setInterval(() => {
      const watching = this.watch;
      if (!watching) return;
      void (async () => {
        const context = await this.context(watching.owner), { catalog } = watching;
        const rejected = context && await this.rejected(context.nativeFile, catalog).catch(() => true);
        if (this.watch !== watching) return;
        if (context?.scope === catalog.scope && !rejected && Date.now() - catalog.readAt < MAX_AGE_MS) return;
        if (rejected) await this.remove(catalog);
        if (this.watch !== watching) return;
        this.clearWatch();
        this.invalidate();
      })().catch(() => undefined);
    }, 1_000);
    this.timer.unref();
  }

  private clearWatch() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.watch = undefined;
  }

  dispose() { this.stopped = true; this.clearWatch(); }

  private async remove(catalog: SavedCatalog) {
    await withFileMutex(this.file, async () => {
      const stored = await this.store.read(null).catch(() => null);
      if (stored?.revision === catalog.revision && stored.readAt === catalog.readAt) {
        await unlink(this.file);
      }
    }).catch(() => undefined);
  }

  async get(owner: string, refresh = false): Promise<CodexPickerCatalogRead | undefined> {
    const context = await this.context(owner);
    if (!context) return;
    const stored = await this.store.read(null).catch(() => null);
    let catalog = stored?.scope === context.scope && Date.now() - stored.readAt < MAX_AGE_MS ? stored : null;
    const sameAccount = async () => (await this.context(owner))?.scope === context.scope;
    if (catalog && await this.rejected(context.nativeFile, catalog).catch(() => true)) {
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
        !await this.rejected(context.nativeFile, latest).catch(() => true) && await sameAccount();
    };
    this.watchScope(owner, catalog);
    return { choices, revision, needsRefresh: Date.now() - readAt >= FRESH_MS, current };
  }

  private refresh(owner: string, context: NonNullable<Awaited<ReturnType<CodexPickerCatalog["context"]>>>, previous: SavedCatalog | null) {
    if (this.pending?.scope === context.scope) return this.pending.result;
    if (this.failed?.scope === context.scope && Date.now() < this.failed.until) return Promise.resolve(undefined);
    const pending = { scope: context.scope, result: Promise.resolve<SavedCatalog | null | undefined>(undefined) };
    pending.result = (async () => {
      if (!modelDiscoveryEnabled(context.env)) return;
      const before = await this.nativeSnapshot(context.nativeFile);
      const started = Date.now();
      const discovered = await discoverCodex(context.env, context.cwd);
      const after = await this.nativeSnapshot(context.nativeFile);
      if (!after || before?.digest === after.digest || !(after.fetchedAt >= started && after.fetchedAt <= Date.now())) return;
      if ((await this.context(owner))?.scope !== context.scope || this.pending !== pending) return;
      const choices = discovered.models.flatMap(model => {
        const verified = after.models.get(model.id);
        if (!verified) return [];
        return [{ ...model, efforts: modelEffortChoices("codex", model.id)
          .filter(effort => effort === "" || verified.includes(effort) && model.efforts.includes(effort)) }];
      });
      if (choices.length === 0) {
        // An authoritative empty/revoked catalog must stop the old list.
        if (previous) {
          await this.remove(previous);
          if (this.watch?.catalog.revision === previous.revision) this.clearWatch();
          this.invalidate();
        }
        return null;
      }
      const nextChoices: ModelSettings["choices"] = [{ id: "", efforts: [""] }, ...choices];
      const providerScope = this.providerScope(after.identity);
      const revision = previous?.providerScope === providerScope && JSON.stringify(previous.choices) === JSON.stringify(nextChoices)
        ? previous.revision : randomUUID();
      const next = savedSchema.parse({ scope: context.scope, providerScope, revision, choices: nextChoices, readAt: Date.now() });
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
