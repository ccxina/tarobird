import { createHmac, randomUUID } from "node:crypto";
import { realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { unlink } from "node:fs/promises";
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
const SESSION_FRESH_MS = 5_000;
const savedSchema = z.object({
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.uuid(),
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

function watchTarget(file: string): { directory: string; name: string } | undefined {
  for (let directory = path.dirname(file); directory !== file; directory = path.dirname(file)) {
    try { if (statSync(directory).isDirectory()) return { directory, name: path.basename(file) }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; }
    file = directory;
  }
}

type CatalogContext = {
  scope: string; cwd: string; files: string[]; env: NodeJS.ProcessEnv;
  reusable: boolean; maxAge: number; fresh: number;
};
type CatalogRequest = { refresh?: boolean; write?: boolean; view?: string };

export class CodexPickerCatalog {
  private readonly file: string;
  private readonly store: JsonStore<SavedCatalog | null>;
  private readonly key: Buffer;
  private readonly pending = new Map<string, Promise<SavedCatalog | undefined>>();
  private readonly sessionCatalogs = new Map<string, SavedCatalog>();
  private failed?: { scope: string; until: number };
  private watched?: { owner: string; view: string | undefined; catalog: SavedCatalog };
  private watchers: FSWatcher[] = [];
  private expiry?: ReturnType<typeof setTimeout>;
  private check?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(private readonly stateDir: string, secret: string, private readonly env: () => NodeJS.ProcessEnv, private readonly invalidate: () => void) {
    this.file = path.join(stateDir, "codex-picker-catalog.json");
    this.store = new JsonStore(this.file, value => savedSchema.parse(value));
    this.key = createHmac("sha256", secret).update("codex-picker-catalog.v2").digest();
  }

  private async context(owner: string, view: string | undefined): Promise<CatalogContext | undefined> {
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
      const { material, catalogs, reusable: knownConfig } = codexCatalogCredentialLayers(layers, env);
      const reusable = authority.verifiable && knownConfig;
      if (!reusable && !view) return;
      const files = [botConfig, path.join(home, "auth.json"), executable, ...layers, ...catalogs];
      const scope = createHmac("sha256", this.key).update(JSON.stringify([
        owner, cwd, home, authority.credentialRevision, executable, fileVersion(executable), material,
        catalogs.map(file => {
          try { return [file, fileVersion(file)]; } catch { return [file, "unreadable"]; }
        }),
        ...(reusable ? [] : [view]),
      ])).digest("hex");
      return {
        scope, cwd, files, reusable, maxAge: reusable ? MAX_AGE_MS : FRESH_MS, fresh: reusable ? FRESH_MS : SESSION_FRESH_MS,
        env: { ...env, CODEX_EXECUTABLE: executable },
      };
    } catch { return; }
  }

  private watchScope(owner: string, view: string | undefined, catalog: SavedCatalog, scope: CatalogContext) {
    if (owner === this.watched?.owner && view === this.watched.view && catalog.revision === this.watched.catalog.revision &&
      catalog.readAt === this.watched.catalog.readAt) return;
    this.clearWatch();
    const observed = { owner, view, catalog };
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
          const context = await this.context(owner, view);
          if (this.watched !== observed) return;
          if (context?.scope === catalog.scope && Date.now() - catalog.readAt < scope.maxAge) {
            if (updateWatch) { this.clearWatch(); this.watchScope(owner, view, catalog, context); }
            return;
          }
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
    for (const file of scope.files) {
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
    this.expiry = setTimeout(queueCheck, Math.max(0, catalog.readAt + scope.maxAge - Date.now()));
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

  dispose() { this.stopped = true; this.clearWatch(); this.sessionCatalogs.clear(); }

  private async read(context: CatalogContext) {
    const result = context.reusable ? await this.store.read(null).catch(() => null) : this.sessionCatalogs.get(context.scope);
    return result?.scope === context.scope && Date.now() - result.readAt < context.maxAge ? result : undefined;
  }

  private async remove(context: CatalogContext, catalog: SavedCatalog) {
    if (!context.reusable) {
      if (this.sessionCatalogs.get(context.scope) === catalog) this.sessionCatalogs.delete(context.scope);
      return;
    }
    await withFileMutex(this.file, async () => {
      const stored = await this.store.read(null).catch(() => null);
      if (stored?.revision === catalog.revision && stored.readAt === catalog.readAt) await unlink(this.file);
    }).catch(() => undefined);
  }

  async get(owner: string, { refresh, write, view }: CatalogRequest = {}): Promise<CodexPickerCatalogRead | undefined> {
    const context = await this.context(owner, view);
    if (!context) return;
    const sameScope = async () => (await this.context(owner, view))?.scope === context.scope;
    let catalog = await this.read(context);
    // A session-local receipt can never authorize a write by a different view.
    // Recheck opaque credentials natively before using a receipt to save.
    if (write && !catalog) return;
    if ((write && !context.reusable) || (refresh && (!catalog || Date.now() - catalog.readAt >= context.fresh))) {
      catalog = await this.refresh(context, sameScope, catalog);
    }
    if (!catalog || !await sameScope()) return;
    const { choices, revision, readAt } = catalog;
    const current = async () => (await this.read(context))?.revision === revision && await sameScope();
    this.watchScope(owner, context.reusable ? undefined : view, catalog, context);
    return { choices, revision, needsRefresh: Date.now() - readAt >= context.fresh, current };
  }

  private refresh(context: CatalogContext, sameScope: () => Promise<boolean>, previous: SavedCatalog | undefined) {
    const { scope } = context;
    const pending = this.pending.get(scope);
    if (pending) return pending;
    if (this.failed?.scope === scope && Date.now() < this.failed.until) return Promise.resolve(undefined);
    // Listing and persistence have separate trust boundaries. A complete
    // model/list response is what the current CLI reports, even in a scope
    // where a cross-session credential identity cannot be established.
    const result = (async () => {
      if (!modelDiscoveryEnabled(context.env)) return;
      const discovered = await discoverCodex(context.env, context.cwd);
      if (!await sameScope()) return;
      if (!discovered.models.length) {
        if (previous) {
          await this.remove(context, previous);
          this.invalidate();
        }
        return;
      }
      const choices: ModelSettings["choices"] = [
        { id: "", efforts: [""] },
        ...discovered.models.map(({ id, label, efforts }) => ({
          id,
          ...(label ? { label } : {}),
          efforts: modelEffortChoices("codex", id).filter(effort => efforts.includes(effort)),
        })),
      ];
      const revision = previous && JSON.stringify(previous.choices) === JSON.stringify(choices) ? previous.revision : randomUUID();
      const next = savedSchema.parse({ scope, revision, choices, readAt: Date.now() });
      if (context.reusable) {
        const saved = await withFileMutex(this.file, async () => {
          if (!await sameScope()) return false;
          await this.store.write(next);
          return true;
        });
        if (!saved) return;
      } else {
        this.sessionCatalogs.delete(scope);
        this.sessionCatalogs.set(scope, next);
        if (this.sessionCatalogs.size > 8) this.sessionCatalogs.delete(this.sessionCatalogs.keys().next().value!);
      }
      if (previous && previous.revision !== revision) this.invalidate();
      return next;
    })().catch(() => undefined).then(snapshot => {
      this.pending.delete(scope);
      this.failed = snapshot ? undefined : { scope, until: Date.now() + RETRY_MS };
      return snapshot;
    });
    this.pending.set(scope, result);
    return result;
  }
}
