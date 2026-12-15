import "./plugin-crypto.js";
import { compareLocalPluginVersions, localPluginPackageSchema, MAX_LOCAL_PLUGIN_FILE_BYTES, MAX_LOCAL_PLUGIN_MANIFEST_BYTES, MAX_LOCAL_PLUGIN_SIGNATURE_BYTES } from "../../src/client-protocol/local-plugin-package.js";
import { version as CLIENT_APP_VERSION } from "../package.json";
import { isElectron } from "./desktop-bridge.js";
import canvasArtifact from "./infinite-canvas-artifact.json";
import canvasCatalog from "./infinite-canvas-catalog.json";
import { canvasDataStore, OFFICIAL_CANVAS_PLUGIN_ID, type CanvasDataStore } from "./canvas-data-store.js";
import { canvasNodeRegistry } from "./canvas-node-registry.js";
import { createSystemCanvasCredentialVault } from "./canvas-credential-vault.js";
import type { PluginCredentialVault } from "./plugin-sandbox-runtime.js";
import { openDB, type IDBPDatabase } from "idb";
import {
  comparePluginVersions,
  pluginManifestSchema,
  sha256Hex,
  verifyPluginArtifactHash,
  type PluginCapability,
  type PluginContribution,
  type PluginManifest,
  type PluginPlatform,
} from "../../src/client-protocol/plugins.js";
import {
  evaluateOfficialPluginCompatibility,
  isOfficialManifestUpgrade,
  officialPluginCatalogEntrySchema,
  officialPluginCatalogResponseSchema,
  type OfficialPluginCatalogEntry,
  type OfficialPluginCatalogResponse,
  type OfficialPluginCatalogSource,
  type OfficialPluginCompatibility,
  type OfficialPluginCompatibilityContext,
  type OfficialPluginIncompatibilityReason,
} from "../../src/client-protocol/plugin-catalog.js";
import {

  QUICK_SCRATCHPAD_BUNDLE_HTML,
} from "./plugin-bundles.js";
import {
  detectPluginRuntimeFamily,
  isPluginSandboxSupported,
  pluginStorageBucketKey,
  sanitizePluginDomain,
  type PluginKvStore,
} from "./plugin-sandbox-runtime.js";

export type { PluginKvStore, PluginCredentialVault };
export { CLIENT_APP_VERSION };

export const PLUGIN_STORE_KEY = "tarobird.plugins.v1";

export type PluginCatalogEntry = {
  manifest: PluginManifest;
  bundleHtml?: string;
  compatibility?: OfficialPluginCompatibility;
  /** True when the entry originates from a verified remote official catalog. */
  remoteCatalog?: boolean;
};

export type OfficialCatalogState = {
  source: OfficialPluginCatalogSource;
  catalogVersion: number;
  publishedAt?: string;
  verifiedAt?: number;
  hostVersion?: string;
  hostCapabilities: string[];
  entries: OfficialPluginCatalogEntry[];
  refreshError?: string;
  /** True once the current Hub session delivered a cryptographically verified
   * catalog response. Cached localStorage metadata alone never grants runtime
   * sandbox admission. */
  runtimeVerified: boolean;
};

export type IncompatibleOfficialPluginEntry = {
  entry: PluginCatalogEntry;
  reasons: OfficialPluginIncompatibilityReason[];
};

export const OFFICIAL_PLUGIN_CATALOG: readonly PluginCatalogEntry[] = [
  {
    manifest: pluginManifestSchema.parse({
      ...canvasCatalog,
      artifact: { sha256: canvasArtifact.sha256, sizeBytes: canvasArtifact.size },
    }),
  },
  {
    manifest: pluginManifestSchema.parse({
      schemaVersion: 1,
      id: "tarobird.quick-scratchpad",
      name: "Quick Scratchpad",
      nameZh: "速记面板",
      version: "1.0.1",
      description: "Lightweight sandboxed scratchpad side panel with device-local storage and one-click copy.",
      descriptionZh: "轻量级沙箱速记侧边栏，支持本机隔离存储与一键复制。",
      icon: "notes",
      source: { repository: "cloveric/tarobird", commit: "6032bb60a4a2" },
      artifact: {
        sha256: "3c586289a286e415047890cb94270b4a8d5c8100da19281aa773156956b3bfbb",
        sizeBytes: 3300,
      },
      entry: "dist/index.html",
      platforms: ["desktop", "phone"],
      contributions: [
        { kind: "side-panel", id: "scratchpad", title: "Scratchpad", titleZh: "速记面板", icon: "notes" },
      ],
      domains: [],
      capabilities: ["theme.read", "storage.device", "clipboard.write"],
      requiresHost: false,
      official: true,
    }),
    bundleHtml: QUICK_SCRATCHPAD_BUNDLE_HTML,
  },
];

/** Clean empty third-party catalog — no fabricated public community listings.
 * Tests inject explicit test-only catalog fixtures via PluginRegistry options. */
export const THIRD_PARTY_PLUGIN_CATALOG: readonly PluginCatalogEntry[] = [];

export type InstalledPluginRecord = {
  manifest: PluginManifest;
  bundleHtml: string;
  enabled: boolean;
  installedAt: number;
  /** Rechecked against the paired Host's updater key on a fresh App session. */
  fileSignature?: string;
  fileManifestJson?: string;
  sourceKind: "official" | "third-party" | "local-dev";
  grantedCapabilities: PluginCapability[];
  grantedDomains: string[];
  /** Set on an installation carried over from an earlier per-Host scope: its
   * saved data (and possibly its bundle) stays under that scope. */
  dataScope?: string;
};

function pinnedCanvasManifest(catalog: readonly PluginCatalogEntry[]): PluginManifest | undefined {
  return catalog.find(entry => entry.manifest.id === OFFICIAL_CANVAS_PLUGIN_ID && entry.manifest.official)?.manifest;
}

function matchesPinnedCanvas(record: InstalledPluginRecord, pinned: PluginManifest | undefined): boolean {
  return !!pinned && record.sourceKind === "official" && JSON.stringify(record.manifest) === JSON.stringify(pinned);
}

export function isPinnedCanvas(record: InstalledPluginRecord): boolean {
  return record.enabled && record.bundleHtml !== "" && matchesPinnedCanvas(record, pinnedCanvasManifest(OFFICIAL_PLUGIN_CATALOG));
}

export type PreparedLocalDevPlugin = {
  manifest: PluginManifest;
  bundleHtml: string;
  sanitizedDomains: string[];
  blockedDomains: string[];
};

export type PluginInstallGrantOptions = {
  loadCanvasBundle?: () => Promise<string>;
  loadArtifact?: (entry: PluginCatalogEntry) => Promise<string>;
  compatibilityContext?: Partial<OfficialPluginCompatibilityContext>;
  grantedCapabilities?: readonly PluginCapability[];
  grantedDomains?: readonly string[];
};

export type FileProofVerifier = (manifestJson: string, signature: string) => Promise<void>;
type FileReview = { epoch: number; signature?: string; manifestJson?: string; manifest: string; previous?: number };

export type PluginStoreState = {
  allowThirdParty: boolean;
  developerMode: boolean;
  installed: Record<string, InstalledPluginRecord>;
};

export type PluginStorageAdapter = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys?(): string[];
};


/** Installed plugins follow this device: one set for the whole App, whichever Host is selected. */
export const DEVICE_PLUGIN_SCOPE = "device:v1";

/** Before plugins followed the device, each Host had its own scope (`pluginScopeId`). */
function isHostPluginScope(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("v2:") && value.length <= 512
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

/** The per-Host scope used before plugins followed the device. Still needed to find earlier installations. */
export function pluginScopeId(hostPublicKey?: string | null, userId?: string | null, deviceId?: string | null): string {
  const h = (hostPublicKey ?? "").trim();
  const u = (userId ?? "").trim();
  const d = (deviceId ?? "").trim();
  if (!h && !u && !d) return "default";
  if (!h || !u || !d) throw new Error("plugin_scope_incomplete");
  return `v2:${JSON.stringify([d, h, u])}`;
}

export function pluginDataPrefix(scopeId: string, pluginId: string): string {
  return scopeId === "default"
    ? `tarobird.plugin.data.${pluginId}.`
    : `tarobird.plugin.data.${scopeId}.${pluginId}.`;
}

export function createDefaultPluginStorage(): PluginStorageAdapter {
  const mem = new Map<string, string>();
  return {
    getItem(key) {
      if (typeof globalThis.localStorage !== "undefined") {
        try { return globalThis.localStorage.getItem(key); } catch { return mem.get(key) ?? null; }
      }
      return mem.get(key) ?? null;
    },
    setItem(key, value) {
      if (typeof globalThis.localStorage !== "undefined") {
        // Propagate QuotaExceededError / SecurityError instead of masking storage failures.
        globalThis.localStorage.setItem(key, value);
        mem.set(key, value);
        return;
      }
      mem.set(key, value);
    },
    removeItem(key) {
      mem.delete(key);
      if (typeof globalThis.localStorage !== "undefined") {
        try { globalThis.localStorage.removeItem(key); } catch { /* ignore */ }
      }
    },
    keys() {
      if (typeof globalThis.localStorage !== "undefined") {
        try {
          const out: string[] = [];
          for (let i = 0; i < globalThis.localStorage.length; i++) {
            const k = globalThis.localStorage.key(i);
            if (k) out.push(k);
          }
          return out;
        } catch { /* fall through */ }
      }
      return [...mem.keys()];
    },
  };
}

export type PluginBundleStore = {
  getBundle(scopeId: string, pluginId: string, artifactHash?: string): Promise<string | null>;
  putBundle(scopeId: string, pluginId: string, html: string, artifactHash: string): Promise<boolean>;
  deleteBundle(scopeId: string, pluginId: string): Promise<void>;
  kv: PluginKvStore;
};

let sharedStoreDbPromise: Promise<IDBPDatabase | null> | null = null;
function getPluginStoreDb(): Promise<IDBPDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!sharedStoreDbPromise) {
    sharedStoreDbPromise = openDB("tarobird.plugin.store.v1", 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains("bundles")) db.createObjectStore("bundles");
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
      },
    }).catch(() => null);
  }
  return sharedStoreDbPromise;
}

function createIdbPluginBundleStore(): PluginBundleStore {
  const bundleKey = (scopeId: string, pluginId: string) => `${scopeId}\0${pluginId}`;
  const artifactKey = (scopeId: string, pluginId: string, hash: string) => `${bundleKey(scopeId, pluginId)}\0${hash.toLowerCase()}`;
  const kvKey = (scopeId: string, pluginId: string, key: string) => `${scopeId}\0${pluginId}\0${key}`;
  const kvPrefix = (scopeId: string, pluginId: string) => `${scopeId}\0${pluginId}\0`;
  return {
    async getBundle(scopeId, pluginId, hash) {
      const db = await getPluginStoreDb();
      if (!db) return null;
      const key = hash === undefined ? bundleKey(scopeId, pluginId) : artifactKey(scopeId, pluginId, hash);
      const val = await db.get("bundles", key);
      return typeof val === "string" ? val : null;
    },
    async putBundle(scopeId, pluginId, html, hash) {
      const db = await getPluginStoreDb();
      if (!db) return false;
      await db.put("bundles", html, artifactKey(scopeId, pluginId, hash));
      return true;
    },
    async deleteBundle(scopeId, pluginId) {
      const db = await getPluginStoreDb();
      if (!db) return;
      const key = bundleKey(scopeId, pluginId);
      const prefix = `${key}\0`;
      const tx = db.transaction("bundles", "readwrite");
      await Promise.all([tx.store.delete(key), tx.store.delete(IDBKeyRange.bound(prefix, prefix + "\uffff")), tx.done]);
    },
    kv: {
      async get(scopeId, pluginId, key) {
        const db = await getPluginStoreDb();
        if (!db) return null;
        const val = await db.get("kv", kvKey(scopeId, pluginId, key));
        return typeof val === "string" ? val : null;
      },
      async set(scopeId, pluginId, key, value) {
        const db = await getPluginStoreDb();
        if (!db) throw new Error("storage_unavailable");
        await db.put("kv", value, kvKey(scopeId, pluginId, key));
      },
      async remove(scopeId, pluginId, key) {
        const db = await getPluginStoreDb();
        if (!db) return;
        await db.delete("kv", kvKey(scopeId, pluginId, key));
      },
      async list(scopeId, pluginId) {
        const db = await getPluginStoreDb();
        if (!db) return {};
        const prefix = kvPrefix(scopeId, pluginId);
        const tx = db.transaction("kv", "readonly");
        const store = tx.objectStore("kv");
        const keys = await store.getAllKeys();
        const out: Record<string, string> = {};
        for (const k of keys) {
          if (typeof k === "string" && k.startsWith(prefix)) {
            const val = await store.get(k);
            if (typeof val === "string") out[k.slice(prefix.length)] = val;
          }
        }
        return out;
      },
      async clear(scopeId, pluginId) {
        const db = await getPluginStoreDb();
        if (!db) return;
        const prefix = kvPrefix(scopeId, pluginId);
        const keys = await db.getAllKeys("kv");
        for (const k of keys) {
          if (typeof k === "string" && k.startsWith(prefix)) await db.delete("kv", k);
        }
      },
    },
  };
}

type PersistedInstalledPluginRecord = InstalledPluginRecord & {
  bundleStoredInIdb?: boolean;
};

type ParsedPluginStore = { state: PluginStoreState; idbIds: Set<string>; pending: Map<string, string> };

function partitionDeclaredDomains(domains: readonly string[]): {
  sanitizedDomains: string[];
  blockedDomains: string[];
} {
  const sanitizedSet = new Set<string>();
  const blockedSet = new Set<string>();
  for (const raw of domains) {
    const clean = sanitizePluginDomain(raw);
    if (clean) sanitizedSet.add(clean);
    else if (raw.trim()) blockedSet.add(raw.trim());
  }
  return {
    sanitizedDomains: [...sanitizedSet],
    blockedDomains: [...blockedSet],
  };
}

function intersectReviewedCapabilities(
  manifestCapabilities: readonly PluginCapability[],
  reviewed?: readonly PluginCapability[],
): PluginCapability[] {
  const allowed = new Set(manifestCapabilities);
  const source = reviewed ?? manifestCapabilities;
  const out: PluginCapability[] = [];
  const seen = new Set<PluginCapability>();
  for (const cap of source) {
    if (allowed.has(cap) && !seen.has(cap)) {
      seen.add(cap);
      out.push(cap);
    }
  }
  return out;
}

function intersectReviewedDomains(
  manifestDomains: readonly string[],
  reviewed?: readonly string[],
): string[] {
  const allowed = new Set(partitionDeclaredDomains(manifestDomains).sanitizedDomains);
  const source = reviewed ?? [...allowed];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of source) {
    const clean = sanitizePluginDomain(raw);
    if (clean && allowed.has(clean) && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

const legacyCredentialClears = new WeakMap<IDBFactory, Promise<void>>();

/** The preview vault stored plaintext. Delete the database by name, without
 * opening it or inspecting any records. A blocked delete completes once the
 * previous app document closes, and an actual failure may be retried. */
export function clearLegacyCanvasCredentials(factory = globalThis.indexedDB): Promise<void> {
  if (!factory) return Promise.resolve();
  const previous = legacyCredentialClears.get(factory);
  if (previous) return previous;
  const clearing = new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase("tarobird.plugin.credentials.v1");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(new Error("legacy_canvas_credentials_clear_failed"));
  }).catch(error => {
    legacyCredentialClears.delete(factory);
    throw error;
  });
  legacyCredentialClears.set(factory, clearing);
  return clearing;
}

function emptyOfficialCatalogState(): OfficialCatalogState {
  return {
    source: "bundled",
    catalogVersion: 0,
    hostCapabilities: [],
    entries: [],
    runtimeVerified: false,
  };
}

interface PluginInstallAdmission {
  readonly scope: string;
  readonly key: string;
  invalidated: boolean;
  checkFileReview?: () => void;
}

export class PluginRegistry {
  private readonly hasInjectedVault: boolean;
  private readonly canvasStore?: Pick<CanvasDataStore, "clear">;
  readonly credentialVault: PluginCredentialVault;
  readonly storage: PluginStorageAdapter;
  readonly kvStore?: PluginKvStore;
  private readonly bundleStore?: PluginBundleStore;
  private readonly catalog: PluginCatalogEntry[];
  private officialCatalog: OfficialCatalogState = emptyOfficialCatalogState();
  /** In-memory Hub-verified canonical official manifest JSON strings (current + minisign-verified
   * proofs/history). Keyed by exact full manifest so same-artifact metadata revisions (e.g. a title
   * change) never overwrite an already-installed device's manifest proof. Populated ONLY by
   * `applyOfficialCatalogResponse`, never by localStorage cache. */
  private verifiedOfficialManifests = new Set<string>();
  private scopeEpoch = 0;
  private readonly fileReviews = new WeakMap<PluginCatalogEntry, FileReview>();
  private readonly verifiedFileSignatures = new Map<string, string>();
  private scopeId: string;
  private idbStoredIds = new Set<string>();
  private state: PluginStoreState;
  private inlineOfficialPending = new Map<string, string>();
  /** Tracks official records whose actual in-memory `bundleHtml` bytes passed exact
   * `sizeBytes` + SHA-256 verification (or byte-for-byte match against a compiled-in bundle). */
  private verifiedBundleRecords = new WeakSet<InstalledPluginRecord>();
  private listeners = new Set<() => void>();
  private readonly clearingPlugins = new Set<string>();
  private readonly storageWork = new Map<string, Set<Promise<unknown>>>();
  private readonly pendingInstalls = new Map<string, Set<PluginInstallAdmission>>();

  constructor(options?: {
    storage?: PluginStorageAdapter;
    kvStore?: PluginKvStore;
    bundleStore?: PluginBundleStore;
    scopeId?: string;
    credentialVault?: PluginCredentialVault;
    canvasStore?: Pick<CanvasDataStore, "clear">;
    catalog?: readonly PluginCatalogEntry[];
  }) {
    const usesBrowserIdb = !options?.storage && !options?.bundleStore && typeof indexedDB !== "undefined";
    this.hasInjectedVault = !!options?.credentialVault;
    this.credentialVault = options?.credentialVault ?? createSystemCanvasCredentialVault();
    this.canvasStore = options?.canvasStore ?? (typeof indexedDB === "undefined" ? undefined : canvasDataStore);
    this.storage = options?.storage ?? createDefaultPluginStorage();
    if (options?.bundleStore) {
      this.bundleStore = options.bundleStore;
      this.kvStore = options?.kvStore ?? options.bundleStore.kv;
    } else if (usesBrowserIdb) {
      this.bundleStore = createIdbPluginBundleStore();
      this.kvStore = options?.kvStore ?? this.bundleStore.kv;
    } else {
      this.kvStore = options?.kvStore;
    }
    this.scopeId = options?.scopeId?.trim() || "default";
    this.catalog = [...(options?.catalog ?? [...OFFICIAL_PLUGIN_CATALOG, ...THIRD_PARTY_PLUGIN_CATALOG])];
    this.officialCatalog = this.loadOfficialCatalogDisplayCache();
    this.state = this.load();
    void clearLegacyCanvasCredentials().catch(() => undefined);
    void this.hydrateBundles();
  }

  private storeKey(): string {
    return this.scopeId === "default" ? PLUGIN_STORE_KEY : `${PLUGIN_STORE_KEY}.${this.scopeId}`;
  }

  private officialCatalogCacheKey(): string {
    return `${this.storeKey()}.officialCatalog`;
  }

  private loadOfficialCatalogDisplayCache(): OfficialCatalogState {
    const raw = this.storage.getItem(this.officialCatalogCacheKey());
    if (!raw) return emptyOfficialCatalogState();
    try {
      const parsed = JSON.parse(raw) as {
        catalogVersion?: unknown;
        publishedAt?: unknown;
        verifiedAt?: unknown;
        hostVersion?: unknown;
        hostCapabilities?: unknown;
        entries?: unknown;
      };
      if (typeof parsed.catalogVersion !== "number" || !Number.isInteger(parsed.catalogVersion) || parsed.catalogVersion <= 0) {
        return emptyOfficialCatalogState();
      }
      if (!Array.isArray(parsed.entries)) return emptyOfficialCatalogState();
      const entries: OfficialPluginCatalogEntry[] = [];
      for (const item of parsed.entries) {
        const res = officialPluginCatalogEntrySchema.safeParse(item);
        if (res.success) entries.push(res.data);
      }
      return {
        source: "cached",
        catalogVersion: parsed.catalogVersion,
        publishedAt: typeof parsed.publishedAt === "string" ? parsed.publishedAt : undefined,
        verifiedAt: typeof parsed.verifiedAt === "number" && Number.isFinite(parsed.verifiedAt) ? parsed.verifiedAt : undefined,
        hostVersion: typeof parsed.hostVersion === "string" ? parsed.hostVersion : undefined,
        hostCapabilities: Array.isArray(parsed.hostCapabilities)
          ? parsed.hostCapabilities.filter((c): c is string => typeof c === "string")
          : [],
        entries,
        runtimeVerified: false,
      };
    } catch {
      return emptyOfficialCatalogState();
    }
  }

  private persistOfficialCatalogDisplayCache(next: OfficialCatalogState): void {
    try {
      if ((next.source === "remote" || next.source === "cached") && next.catalogVersion > 0) {
        this.storage.setItem(this.officialCatalogCacheKey(), JSON.stringify({
          catalogVersion: next.catalogVersion,
          publishedAt: next.publishedAt,
          verifiedAt: next.verifiedAt,
          hostVersion: next.hostVersion,
          hostCapabilities: next.hostCapabilities,
          entries: next.entries,
        }));
      } else if (next.source === "bundled") {
        this.storage.removeItem(this.officialCatalogCacheKey());
      }
    } catch {
      // Non-fatal: catalog stays usable in memory.
    }
  }

  getScopeId(): string {
    return this.scopeId;
  }

  /** The scope holding this installation's saved data. */
  dataScopeFor(record: InstalledPluginRecord): string {
    return record.dataScope ?? this.scopeId;
  }

  setScope(scopeId: string): void {
    const clean = scopeId.trim() || "default";
    if (this.scopeId === clean) return;
    this.scopeId = clean;
    this.scopeEpoch++;
    this.inlineOfficialPending.clear();
    this.verifiedOfficialManifests.clear();
    this.verifiedFileSignatures.clear();
    this.officialCatalog = this.loadOfficialCatalogDisplayCache();
    this.state = this.load();
    for (const listener of this.listeners) listener();
    void this.hydrateBundles();
  }

  getOfficialCatalogState(): OfficialCatalogState {
    return this.officialCatalog;
  }

  /** Applies a Hub-verified official plugin catalog response. Never installs,
   * enables, or updates any installed plugin automatically. */
  applyOfficialCatalogResponse(raw: OfficialPluginCatalogResponse): OfficialCatalogState {
    const parsed = officialPluginCatalogResponseSchema.parse(raw);
    for (const entry of parsed.entries) {
      this.verifiedOfficialManifests.add(JSON.stringify(entry.manifest));
    }
    for (const manifest of parsed.verifiedManifests ?? []) {
      this.verifiedOfficialManifests.add(JSON.stringify(manifest));
    }
    const next: OfficialCatalogState = {
      source: parsed.source,
      catalogVersion: parsed.catalogVersion,
      publishedAt: parsed.publishedAt,
      verifiedAt: parsed.verifiedAt,
      hostVersion: parsed.hostVersion,
      hostCapabilities: [...parsed.hostCapabilities],
      entries: parsed.entries,
      refreshError: parsed.refreshError,
      runtimeVerified: true,
    };
    this.officialCatalog = next;
    this.persistOfficialCatalogDisplayCache(next);
    // Notify React useSyncExternalStore consumers without mutating installed plugins.
    this.state = { ...this.state, installed: { ...this.state.installed } };
    for (const listener of this.listeners) listener();
    void this.hydrateBundles();
    return next;
  }

  private matchesVerifiedOfficialManifest(manifest: PluginManifest): boolean {
    return this.verifiedOfficialManifests.has(JSON.stringify(manifest));
  }

  /** Whether an installed record is an active, byte-verified official plugin
   * admitted by either the compiled-in catalog or a Hub minisign-verified catalog. */
  isVerifiedOfficialRecord(record: InstalledPluginRecord): boolean {
    if (
      !record.enabled
      || record.sourceKind !== "official"
      || !record.manifest.official
      || !record.bundleHtml
      || !this.verifiedBundleRecords.has(record)
    ) {
      return false;
    }
    const bundledMatch = this.catalog.some((entry) =>
      entry.manifest.official
      && JSON.stringify(entry.manifest) === JSON.stringify(record.manifest)
      && (entry.bundleHtml === undefined || entry.bundleHtml === record.bundleHtml));
    if (bundledMatch) return true;
    return this.matchesVerifiedOfficialManifest(record.manifest)
      || (!!record.fileSignature && this.verifiedFileSignatures.get(JSON.stringify(record.manifest)) === record.fileSignature);
  }

  /** Whether an installed record is the verified official Infinite Canvas plugin. */
  isVerifiedOfficialCanvas(record: InstalledPluginRecord): boolean {
    return record.manifest.id === OFFICIAL_CANVAS_PLUGIN_ID && this.isVerifiedOfficialRecord(record);
  }

  private async verifyBundleBytes(html: string, manifest: PluginManifest): Promise<boolean> {
    if (new TextEncoder().encode(html).byteLength !== manifest.artifact.sizeBytes) return false;
    return verifyPluginArtifactHash(html, manifest.artifact.sha256);
  }

  private async readStoredBundle(scope: string, manifest: PluginManifest, dataScope?: string): Promise<string | null> {
    if (!this.bundleStore) return null;
    const id = manifest.id;
    const hash = manifest.artifact.sha256;
    for (const where of dataScope && dataScope !== scope ? [scope, dataScope] : [scope]) {
      const artifact = await this.bundleStore.getBundle(where, id, hash).catch(() => null);
      if (artifact !== null) return artifact;
      // Older installs used one mutable slot. A failed update may already have
      // left that slot with bytes from a different manifest, so require exact size + digest.
      const legacy = await this.bundleStore.getBundle(where, id).catch(() => null);
      if (legacy !== null && await this.verifyBundleBytes(legacy, manifest)) return legacy;
    }
    return null;
  }

  private async hydrateBundles(): Promise<void> {
    const scope = this.scopeId;
    const records = Object.values(this.state.installed);
    if (!records.length) return;

    let changed = false;
    let migratedToIdb = false;

    for (const current of records) {
      const id = current.manifest.id;
      if (this.bundleStore && current.bundleHtml && !this.idbStoredIds.has(id)) {
        const valid = await this.verifyBundleBytes(current.bundleHtml, current.manifest);
        if (this.scopeId !== scope) return;
        if (!valid) {
          if (current.sourceKind === "official") {
            const latest = this.state.installed[id];
            if (latest?.installedAt === current.installedAt && latest.manifest === current.manifest) {
              this.state = { ...this.state, installed: { ...this.state.installed, [id]: { ...latest, bundleHtml: "" } } };
              changed = true;
            }
          }
          continue;
        }
        if (current.sourceKind === "official") this.verifiedBundleRecords.add(current);
        const stored = await this.bundleStore.putBundle(scope, id, current.bundleHtml, current.manifest.artifact.sha256).catch(() => false);
        if (this.scopeId !== scope) return;
        if (stored && this.state.installed[id]?.installedAt === current.installedAt) {
          this.idbStoredIds.add(id);
          migratedToIdb = true;
        }
        continue;
      }
      if (!current.bundleHtml) {
        const fromInlinePending = this.inlineOfficialPending.has(id);
        let html = this.inlineOfficialPending.get(id) ?? await this.readStoredBundle(scope, current.manifest, current.dataScope);
        if (!html) {
          const inlineCatalog = this.catalog.find((entry) => entry.manifest.id === id && entry.bundleHtml);
          if (inlineCatalog?.bundleHtml && inlineCatalog.manifest.artifact.sha256 === current.manifest.artifact.sha256) {
            html = inlineCatalog.bundleHtml;
          }
        }
        if (this.scopeId !== scope) return;
        if (html && current.sourceKind === "official") {
          const bytesOk = await this.verifyBundleBytes(html, current.manifest);
          if (this.scopeId !== scope) return;
          if (!bytesOk) {
            html = null;
          } else if (id === OFFICIAL_CANVAS_PLUGIN_ID) {
            const pinned = pinnedCanvasManifest(this.catalog);
            const admittedCanvas = matchesPinnedCanvas(current, pinned) || this.matchesVerifiedOfficialManifest(current.manifest);
            if (!admittedCanvas) html = null;
          }
        }
        if (this.scopeId !== scope) return;
        if (html && fromInlinePending && this.bundleStore && !this.idbStoredIds.has(id)) {
          const stored = await this.bundleStore.putBundle(scope, id, html, current.manifest.artifact.sha256).catch(() => false);
          if (this.scopeId !== scope) return;
          if (stored && this.state.installed[id]?.installedAt === current.installedAt) {
            this.idbStoredIds.add(id);
            migratedToIdb = true;
          }
        }
        const latest = this.state.installed[id];
        // Toggling an installation while the digest is pending does not
        // change its artifact. Keep the newer enabled state and grants.
        if (html && latest?.installedAt === current.installedAt && latest.manifest === current.manifest
          && !this.clearingPlugins.has(this.storageKey(scope, id))) {
          const hydrated: InstalledPluginRecord = { ...latest, bundleHtml: html };
          if (hydrated.sourceKind === "official") this.verifiedBundleRecords.add(hydrated);
          this.state = { ...this.state, installed: { ...this.state.installed, [id]: hydrated } };
          this.inlineOfficialPending.delete(id);
          changed = true;
        }
      }
    }

    if (this.scopeId !== scope) return;
    if (changed) {
      for (const listener of this.listeners) listener();
    }
    if (migratedToIdb) {
      try {
        this.storage.setItem(this.storeKey(), this.serializeStateForStorage(this.state));
      } catch {
        // Ignore compaction errors; bundles are already safe in memory & IDB.
      }
    }
  }

  private parseStoreJson(raw: string, fromScope?: string): ParsedPluginStore | null {
    try {
      const parsed = JSON.parse(raw) as {
        allowThirdParty?: unknown;
        developerMode?: unknown;
        installed?: Record<string, Partial<PersistedInstalledPluginRecord>>;
      };
      const installed: Record<string, InstalledPluginRecord> = {};
      const idbIds = new Set<string>();
      const pending = new Map<string, string>();
      if (parsed.installed && typeof parsed.installed === "object") {
        for (const [id, item] of Object.entries(parsed.installed)) {
          const stored = item?.manifest;
          // Earlier local catalogs persisted a signature and optional download address.
          // Restore the installed metadata without treating either field as authority.
          const manifest = pluginManifestSchema.safeParse(stored?.artifact ? {
            ...stored, artifact: { sha256: stored.artifact.sha256, sizeBytes: stored.artifact.sizeBytes },
          } : stored);
          if (!manifest.success || manifest.data.id !== id) continue;
          const hasStoredBundle = item?.bundleStoredInIdb === true;
          if (!hasStoredBundle && typeof item?.bundleHtml !== "string") continue;
          const sourceKind: InstalledPluginRecord["sourceKind"] = item.sourceKind === "local-dev"
            ? "local-dev"
            : manifest.data.official
              ? "official"
              : "third-party";
          let bundleHtml = typeof item?.bundleHtml === "string" ? item.bundleHtml : "";
          if (!bundleHtml && !this.bundleStore) {
            const inlineCatalog = this.catalog.find((entry) => entry.manifest.id === id && entry.bundleHtml);
            if (inlineCatalog?.bundleHtml && inlineCatalog.manifest.artifact.sha256 === manifest.data.artifact.sha256) {
              bundleHtml = inlineCatalog.bundleHtml;
            }
          }
          let exactCompiledOfficialMatch = false;
          if (sourceKind === "official" && bundleHtml) {
            exactCompiledOfficialMatch = this.catalog.some((entry) =>
              entry.manifest.official
              && entry.manifest.id === id
              && entry.bundleHtml !== undefined
              && entry.bundleHtml === bundleHtml
              && entry.manifest.artifact.sizeBytes === manifest.data.artifact.sizeBytes
              && entry.manifest.artifact.sha256.toLowerCase() === manifest.data.artifact.sha256.toLowerCase());
            if (!exactCompiledOfficialMatch) {
              // Defer all non-compiled-in inline official HTML until hydrateBundles()
              // cryptographically verifies exact sizeBytes + SHA-256.
              pending.set(id, bundleHtml);
              bundleHtml = "";
            }
          }
          if (hasStoredBundle) idbIds.add(id);
          const dataScope = fromScope ?? (isHostPluginScope(item.dataScope) ? item.dataScope : undefined);
          const record: InstalledPluginRecord = {
            manifest: manifest.data,
            bundleHtml,
            enabled: item.enabled !== false,
            ...(typeof item.fileSignature === "string" && item.fileSignature.length <= MAX_LOCAL_PLUGIN_SIGNATURE_BYTES
              && typeof item.fileManifestJson === "string" && item.fileManifestJson.length <= MAX_LOCAL_PLUGIN_MANIFEST_BYTES
              ? { fileSignature: item.fileSignature, fileManifestJson: item.fileManifestJson } : {}),
            installedAt: typeof item.installedAt === "number" ? item.installedAt : Date.now(),
            sourceKind,
            grantedCapabilities: intersectReviewedCapabilities(manifest.data.capabilities, item.grantedCapabilities ?? []),
            grantedDomains: intersectReviewedDomains(manifest.data.domains, item.grantedDomains ?? []),
            ...(dataScope ? { dataScope } : {}),
          };
          if (exactCompiledOfficialMatch) this.verifiedBundleRecords.add(record);
          installed[id] = record;
        }
      }
      return {
        state: {
          allowThirdParty: parsed.allowThirdParty === true,
          developerMode: parsed.developerMode === true,
          installed,
        },
        idbIds,
        pending,
      };
    } catch {
      return null;
    }
  }

  /** First start after plugins began following the device: combine what each
   * Host's scope had. For a plugin installed under more than one Host, the most
   * recent installation wins. Nothing is copied or deleted; each installation's
   * bundle and saved data stay under the scope where they were written. */
  private mergeHostScopes(): ParsedPluginStore | null {
    const prefix = `${PLUGIN_STORE_KEY}.`;
    const scopes = (this.storage.keys?.() ?? [])
      .filter(key => key.startsWith(prefix) && isHostPluginScope(key.slice(prefix.length)))
      .map(key => key.slice(prefix.length))
      .filter(scope => !scope.endsWith(".officialCatalog"))
      .sort();
    let merged: ParsedPluginStore | null = null;
    for (const scope of scopes) {
      const raw = this.storage.getItem(`${prefix}${scope}`);
      const parsed = raw ? this.parseStoreJson(raw, scope) : null;
      if (!parsed) continue;
      merged ??= { state: { allowThirdParty: false, developerMode: false, installed: {} }, idbIds: new Set(), pending: new Map() };
      merged.state.allowThirdParty ||= parsed.state.allowThirdParty;
      merged.state.developerMode ||= parsed.state.developerMode;
      for (const [id, record] of Object.entries(parsed.state.installed)) {
        const kept = merged.state.installed[id];
        if (kept && kept.installedAt >= record.installedAt) continue;
        merged.state.installed[id] = record;
        if (parsed.idbIds.has(id)) merged.idbIds.add(id); else merged.idbIds.delete(id);
        const html = parsed.pending.get(id);
        if (html !== undefined) merged.pending.set(id, html); else merged.pending.delete(id);
      }
    }
    return merged;
  }

  private load(): PluginStoreState {
    // Preview scope identifiers did not identify a unique Host and are never
    // read. Only this exact scope, or on the device store's first start the
    // full per-Host scopes, supply metadata and assets.
    const raw = this.storage.getItem(this.storeKey());
    this.idbStoredIds = new Set<string>();
    const parsed = raw ? this.parseStoreJson(raw)
      : this.scopeId === DEVICE_PLUGIN_SCOPE ? this.mergeHostScopes() : null;
    if (!parsed) return { allowThirdParty: false, developerMode: false, installed: {} };
    this.idbStoredIds = parsed.idbIds;
    for (const [id, html] of parsed.pending) this.inlineOfficialPending.set(id, html);
    return parsed.state;
  }

  private serializeStateForStorage(state: PluginStoreState): string {
    if (!this.bundleStore) {
      return JSON.stringify(state);
    }
    const serializedInstalled: Record<string, PersistedInstalledPluginRecord> = {};
    for (const [id, record] of Object.entries(state.installed)) {
      if (this.idbStoredIds.has(id)) {
        serializedInstalled[id] = {
          ...record,
          bundleHtml: "",
          bundleStoredInIdb: true,
        };
      } else {
        serializedInstalled[id] = { ...record };
      }
    }
    return JSON.stringify({
      allowThirdParty: state.allowThirdParty,
      developerMode: state.developerMode,
      installed: serializedInstalled,
    });
  }

  private save(): void {
    this.storage.setItem(this.storeKey(), this.serializeStateForStorage(this.state));
    this.state = { ...this.state, installed: { ...this.state.installed } };
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): PluginStoreState => this.state;

  buildCompatibilityContext(
    platform: PluginPlatform,
    overrides?: Partial<OfficialPluginCompatibilityContext>,
  ): OfficialPluginCompatibilityContext {
    return {
      clientVersion: overrides?.clientVersion ?? CLIENT_APP_VERSION,
      hostVersion: overrides?.hostVersion ?? this.officialCatalog.hostVersion,
      hostCapabilities: overrides?.hostCapabilities ?? this.officialCatalog.hostCapabilities,
      platform,
      runtime: overrides?.runtime ?? detectPluginRuntimeFamily(),
      sandboxSupported: overrides?.sandboxSupported ?? isPluginSandboxSupported(),
    };
  }

  private mergedCatalogForPlatform(
    platform: PluginPlatform,
    overrides?: Partial<OfficialPluginCompatibilityContext>,
  ): { compatible: PluginCatalogEntry[]; incompatible: IncompatibleOfficialPluginEntry[] } {
    const ctx = this.buildCompatibilityContext(platform, overrides);
    const merged = new Map<string, PluginCatalogEntry>();
    for (const entry of this.catalog) {
      if (entry.manifest.platforms.includes(platform)) {
        merged.set(entry.manifest.id, entry);
      }
    }
    const incompatible: IncompatibleOfficialPluginEntry[] = [];
    for (const remote of this.officialCatalog.entries) {
      const candidate: PluginCatalogEntry = {
        manifest: remote.manifest,
        compatibility: remote.compatibility,
        remoteCatalog: true,
      };
      const check = evaluateOfficialPluginCompatibility(remote, ctx);
      if (!check.compatible) {
        incompatible.push({ entry: candidate, reasons: check.reasons });
        continue;
      }
      const existing = merged.get(remote.manifest.id);
      if (!existing) {
        merged.set(remote.manifest.id, candidate);
      } else if (existing.manifest.official && isOfficialManifestUpgrade(remote.manifest, existing.manifest)) {
        merged.set(remote.manifest.id, candidate);
      }
    }
    return { compatible: [...merged.values()], incompatible };
  }

  catalogForPlatform(
    platform: PluginPlatform,
    overrides?: Partial<OfficialPluginCompatibilityContext>,
  ): PluginCatalogEntry[] {
    return this.mergedCatalogForPlatform(platform, overrides).compatible;
  }

  incompatibleOfficialCatalog(
    platform: PluginPlatform,
    overrides?: Partial<OfficialPluginCompatibilityContext>,
  ): IncompatibleOfficialPluginEntry[] {
    return this.mergedCatalogForPlatform(platform, overrides).incompatible;
  }

  installedForPlatform(platform: PluginPlatform): InstalledPluginRecord[] {
    return Object.values(this.state.installed).filter((record) => record.manifest.platforms.includes(platform));
  }

  enabledContributions(
    platform: PluginPlatform,
    kind: PluginContribution["kind"],
  ): Array<{ plugin: InstalledPluginRecord; contribution: PluginContribution }> {
    const out: Array<{ plugin: InstalledPluginRecord; contribution: PluginContribution }> = [];
    for (const plugin of this.installedForPlatform(platform)) {
      if (!plugin.enabled) continue;
      for (const contribution of plugin.manifest.contributions) {
        if (contribution.kind === kind) out.push({ plugin, contribution });
      }
    }
    return out;
  }

  hasUpdate(
    pluginId: string,
    platform?: PluginPlatform,
    overrides?: Partial<OfficialPluginCompatibilityContext>,
  ): PluginCatalogEntry | undefined {
    const current = this.state.installed[pluginId];
    if (!current || current.sourceKind === "local-dev") return undefined;
    const effectivePlatform = platform ?? current.manifest.platforms[0] ?? "desktop";
    const entry = this.catalogForPlatform(effectivePlatform, overrides).find((item) => item.manifest.id === pluginId);
    if (!entry) return undefined;
    const compareVersions = current.fileSignature ? compareLocalPluginVersions : comparePluginVersions;
    const cmp = compareVersions(entry.manifest.version, current.manifest.version);
    if (cmp > 0) return entry;
    if (
      cmp === 0
      && entry.manifest.official
      && entry.manifest.artifact.sha256.toLowerCase() !== current.manifest.artifact.sha256.toLowerCase()
    ) {
      return entry;
    }
    return undefined;
  }

  setAllowThirdParty(allow: boolean): void {
    if (this.state.allowThirdParty === allow) return;
    const prev = this.state;
    this.state = { ...this.state, allowThirdParty: allow };
    try {
      this.save();
    } catch (error) {
      this.state = prev;
      throw error;
    }
  }

  setDeveloperMode(enabled: boolean): void {
    if (this.state.developerMode === enabled) return;
    const prev = this.state;
    this.state = { ...this.state, developerMode: enabled };
    try {
      this.save();
    } catch (error) {
      this.state = prev;
      throw error;
    }
  }

  private storageKey(scope: string, pluginId: string): string {
    return JSON.stringify([scope, pluginId]);
  }

  isActive(record: InstalledPluginRecord): boolean {
    const id = record.manifest.id;
    return record.enabled && this.state.installed[id] === record && !this.clearingPlugins.has(this.storageKey(this.scopeId, id));
  }

  runStorageOperation<T>(record: InstalledPluginRecord, run: () => Promise<T>): Promise<T> {
    if (!this.isActive(record)) return Promise.reject(new Error("plugin_storage_inactive"));
    const scope = this.scopeId;
    const key = this.storageKey(scope, record.manifest.id);
    const operation = Promise.resolve().then(() => {
      if (this.scopeId !== scope || !this.isActive(record)) throw new Error("plugin_storage_inactive");
      return run();
    });
    return this.trackStorageWork(key, operation);
  }

  private trackStorageWork<T>(key: string, operation: Promise<T>): Promise<T> {
    const pending = this.storageWork.get(key) ?? new Set<Promise<unknown>>();
    this.storageWork.set(key, pending);
    pending.add(operation);
    return operation.finally(() => {
      pending.delete(operation);
      if (!pending.size && this.storageWork.get(key) === pending) this.storageWork.delete(key);
    });
  }

  private assertNotClearing(scope: string, pluginId: string): void {
    if (this.clearingPlugins.has(this.storageKey(scope, pluginId))) throw new Error("plugin_uninstalling");
  }

  private async runInstall(
    pluginId: string,
    run: (admission: PluginInstallAdmission) => Promise<InstalledPluginRecord>,
  ): Promise<InstalledPluginRecord> {
    const scope = this.scopeId;
    this.assertNotClearing(scope, pluginId);
    const key = this.storageKey(scope, pluginId);
    const pending = this.pendingInstalls.get(key) ?? new Set<PluginInstallAdmission>();
    this.pendingInstalls.set(key, pending);
    const admission = { scope, key, invalidated: false };
    pending.add(admission);
    try {
      return await run(admission);
    } finally {
      pending.delete(admission);
      if (!pending.size) this.pendingInstalls.delete(key);
    }
  }

  private assertInstallCurrent(admission: PluginInstallAdmission): void {
    if (admission.invalidated) throw new Error("plugin_install_cancelled");
    if (admission.scope !== this.scopeId) throw new Error("plugin_scope_changed");
    admission.checkFileReview?.();
  }

  private assertNotReservedOfficialId(pluginId: string): void {
    if (
      pluginId.startsWith("tarobird.")
      || this.catalog.some((item) => item.manifest.official && item.manifest.id === pluginId)
      || this.officialCatalog.entries.some((item) => item.manifest.id === pluginId)
      || this.state.installed[pluginId]?.sourceKind === "official"
    ) {
      throw new Error("plugin_official_id_reserved");
    }
  }

  private resolvePinnedCatalogEntry(
    requested: PluginManifest,
    options?: PluginInstallGrantOptions,
  ): PluginCatalogEntry {
    const bundled = this.catalog.find((item) => item.manifest.id === requested.id);
    if (bundled && JSON.stringify(requested) === JSON.stringify(pluginManifestSchema.parse(bundled.manifest))) {
      return bundled;
    }
    const remote = this.officialCatalog.entries.find((item) => item.manifest.id === requested.id);
    if (!remote) throw new Error("plugin_catalog_mismatch");
    if (!this.officialCatalog.runtimeVerified) throw new Error("plugin_catalog_unverified");
    const remoteManifest = pluginManifestSchema.parse(remote.manifest);
    if (JSON.stringify(requested) !== JSON.stringify(remoteManifest)) {
      throw new Error("plugin_catalog_mismatch");
    }
    if (bundled?.manifest.official && !isOfficialManifestUpgrade(remoteManifest, bundled.manifest)) {
      throw new Error("plugin_catalog_mismatch");
    }
    const platform = options?.compatibilityContext?.platform ?? remoteManifest.platforms[0] ?? "desktop";
    const compat = evaluateOfficialPluginCompatibility(
      remote,
      this.buildCompatibilityContext(platform, options?.compatibilityContext),
    );
    if (!compat.compatible) {
      throw new Error("plugin_incompatible");
    }
    return { manifest: remoteManifest, compatibility: remote.compatibility, remoteCatalog: true };
  }

  private async commitInstall(
    admission: PluginInstallAdmission,
    next: Omit<InstalledPluginRecord, "installedAt">,
    verifiedOfficialBytes = false,
  ): Promise<InstalledPluginRecord> {
    this.assertInstallCurrent(admission);
    const id = next.manifest.id;
    const bundleStore = this.bundleStore;
    let stored: boolean | undefined;
    if (bundleStore) {
      const write = Promise.resolve().then(() => {
        this.assertInstallCurrent(admission);
        return bundleStore.putBundle(admission.scope, id, next.bundleHtml, next.manifest.artifact.sha256).catch(() => false);
      });
      stored = await this.trackStorageWork(admission.key, write);
      this.assertInstallCurrent(admission);
    }
    const prevState = this.state;
    const prevIdbStored = this.idbStoredIds.has(id);
    const previous = prevState.installed[id];
    const record: InstalledPluginRecord = {
      ...next,
      installedAt: Math.max(Date.now(), (previous?.installedAt ?? 0) + 1),
    };
    // An update keeps the data the earlier installation saved.
    if (previous?.dataScope) record.dataScope = previous.dataScope;
    else delete record.dataScope;
    if (verifiedOfficialBytes && record.sourceKind === "official") {
      this.verifiedBundleRecords.add(record);
    }
    if (stored) this.idbStoredIds.add(id);
    else this.idbStoredIds.delete(id);
    this.state = { ...prevState, installed: { ...prevState.installed, [id]: record } };
    try {
      this.save();
    } catch (error) {
      this.state = prevState;
      if (prevIdbStored) this.idbStoredIds.add(id);
      else this.idbStoredIds.delete(id);
      throw error;
    }
    return record;
  }

  async install(
    entry: PluginCatalogEntry,
    options?: PluginInstallGrantOptions,
  ): Promise<InstalledPluginRecord> {
    const requested = pluginManifestSchema.parse(entry.manifest);
    const pinned = this.resolvePinnedCatalogEntry(requested, options);
    const manifest = pluginManifestSchema.parse(pinned.manifest);
    return this.installVerifiedEntry(entry, pinned, manifest, options);
  }

  private installVerifiedEntry(
    entry: PluginCatalogEntry, pinned: PluginCatalogEntry, manifest: PluginManifest,
    options?: PluginInstallGrantOptions, fileReview?: FileReview,
  ): Promise<InstalledPluginRecord> {
    if (!manifest.official && !this.state.allowThirdParty) throw new Error("plugin_third_party_disabled");
    return this.runInstall(manifest.id, async admission => {
      if (fileReview) {
        admission.checkFileReview = () => {
          if (this.state.installed[manifest.id]?.installedAt !== fileReview.previous) throw new Error("plugin_install_cancelled");
        };
        this.assertInstallCurrent(admission);
      }
      const bundleHtml = entry.bundleHtml
        ?? (options?.loadArtifact
          ? await options.loadArtifact(pinned)
          : manifest.id === OFFICIAL_CANVAS_PLUGIN_ID
            ? await options?.loadCanvasBundle?.()
            : undefined);
      this.assertInstallCurrent(admission);
      if (bundleHtml === undefined) throw new Error("plugin_artifact_missing");
      const actualSizeBytes = new TextEncoder().encode(bundleHtml).byteLength;
      if (actualSizeBytes !== manifest.artifact.sizeBytes) {
        throw new Error("plugin_size_mismatch");
      }
      const hashOk = await verifyPluginArtifactHash(bundleHtml, manifest.artifact.sha256);
      if (!hashOk) {
        throw new Error("plugin_hash_mismatch");
      }
      const reviewedCapabilities = intersectReviewedCapabilities(manifest.capabilities, options?.grantedCapabilities);
      const reviewedDomains = intersectReviewedDomains(manifest.domains, options?.grantedDomains);
      return this.commitInstall(admission, {
        manifest,
        bundleHtml,
        ...(fileReview?.signature ? { fileSignature: fileReview.signature, fileManifestJson: fileReview.manifestJson } : {}),
        enabled: this.state.installed[manifest.id]?.enabled ?? true,
        sourceKind: manifest.official ? "official" : "third-party",
        grantedCapabilities: reviewedCapabilities,
        grantedDomains: reviewedDomains,
      }, manifest.official);
    });
  }

  /** Known catalog files retain the catalog's compatibility requirements. A separately
   * signed unlisted file can use the normal sandbox, never a reserved Host integration. */
  private matchFileManifest(manifest: PluginManifest, options?: PluginInstallGrantOptions): PluginCatalogEntry | undefined {
    const platform = options?.compatibilityContext?.platform ?? "desktop";
    const context = this.buildCompatibilityContext(platform, options?.compatibilityContext);
    if (!context.sandboxSupported || !manifest.platforms.includes(platform)) throw new Error("plugin_incompatible");
    if (!manifest.official || ["constructor", "prototype", "__proto__"].includes(manifest.id)) throw new Error("local_plugin_untrusted");
    const published = this.officialCatalog.entries.find(entry => entry.manifest.id === manifest.id);
    if (this.catalog.some(entry => entry.manifest.id === manifest.id)
        || (published && compareLocalPluginVersions(manifest.version, published.manifest.version) <= 0)) {
      return this.resolvePinnedCatalogEntry(manifest, options);
    }
    if (published) {
      if (!this.officialCatalog.runtimeVerified) throw new Error("plugin_catalog_unverified");
      if (!evaluateOfficialPluginCompatibility({ manifest, compatibility: published.compatibility }, context).compatible) {
        throw new Error("plugin_incompatible");
      }
    }
    if (manifest.requiresHost || manifest.capabilities.some(cap => cap === "canvas.agent" || cap === "workbench.canvas")) {
      throw new Error("plugin_incompatible");
    }
    return undefined;
  }

  async prepareFilePackage(
    file: File, verifyProof?: FileProofVerifier, options?: PluginInstallGrantOptions,
  ): Promise<PluginCatalogEntry> {
    const epoch = this.scopeEpoch;
    if (file.size > MAX_LOCAL_PLUGIN_FILE_BYTES) throw new Error("local_plugin_too_large");
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength !== file.size || bytes.byteLength > MAX_LOCAL_PLUGIN_FILE_BYTES) throw new Error("local_plugin_too_large");
    let html: string;
    try { html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new Error("local_plugin_invalid"); }
    let manifest: PluginManifest;
    let signature: string | undefined;
    let manifestJson: string | undefined;
    if (!html.trimStart().startsWith("{")) {
      const digest = await sha256Hex(html);
      const platform = options?.compatibilityContext?.platform ?? "desktop";
      const candidates = this.catalogForPlatform(platform, options?.compatibilityContext).filter(entry =>
        entry.manifest.official && (!entry.remoteCatalog || this.officialCatalog.runtimeVerified)
        && entry.manifest.artifact.sizeBytes === file.size && entry.manifest.artifact.sha256.toLowerCase() === digest);
      if (candidates.length !== 1) throw new Error("local_plugin_untrusted");
      manifest = candidates[0]!.manifest;
    } else {
      try {
        const pkg = localPluginPackageSchema.parse(JSON.parse(html.trimStart()));
        manifest = pkg.manifest; signature = pkg.signature; manifestJson = pkg.manifestJson; html = pkg.bundleHtml;
      } catch { throw new Error("local_plugin_invalid"); }
    }
    const matched = this.matchFileManifest(manifest, options);
    const key = JSON.stringify(manifest);
    const previous = this.state.installed[manifest.id];
    const versionOrder = previous && compareLocalPluginVersions(manifest.version, previous.manifest.version);
    if (versionOrder !== undefined && versionOrder < 0) throw new Error("local_plugin_older_version");
    if (new TextEncoder().encode(html).byteLength !== manifest.artifact.sizeBytes) throw new Error("plugin_size_mismatch");
    if (!await verifyPluginArtifactHash(html, manifest.artifact.sha256)) throw new Error("plugin_hash_mismatch");
    if (!matched && !signature) throw new Error("local_plugin_untrusted");
    if (signature && manifestJson) {
      if (!verifyProof) throw new Error("local_plugin_verifier_unavailable");
      await verifyProof(manifestJson, signature);
    }
    if (epoch !== this.scopeEpoch) throw new Error("plugin_scope_changed");
    if (previous && versionOrder === 0) {
      if (JSON.stringify(previous.manifest) !== key) throw new Error("local_plugin_version_conflict");
      // Re-importing the same valid file can repair a missing or corrupt stored bundle.
      if (previous.bundleHtml === html && previous.sourceKind === "official") throw new Error("local_plugin_already_installed");
    }
    const entry = { manifest, bundleHtml: html };
    this.fileReviews.set(entry, { epoch, manifest: key, manifestJson, signature, previous: previous?.installedAt });
    return entry;
  }

  async installFilePackage(entry: PluginCatalogEntry, options?: PluginInstallGrantOptions, verifyProof?: FileProofVerifier): Promise<InstalledPluginRecord> {
    const review = this.fileReviews.get(entry);
    const manifest = pluginManifestSchema.parse(entry.manifest);
    if (!review || review.epoch !== this.scopeEpoch || review.manifest !== JSON.stringify(manifest) || !entry.bundleHtml) throw new Error("plugin_install_cancelled");
    const matched = this.matchFileManifest(manifest, options);
    if (!matched && !review.signature) throw new Error("local_plugin_untrusted");
    if (review.signature && review.manifestJson) {
      if (!verifyProof) throw new Error("local_plugin_verifier_unavailable");
      await verifyProof(review.manifestJson, review.signature);
      if (review.epoch !== this.scopeEpoch) throw new Error("plugin_scope_changed");
      this.verifiedFileSignatures.set(review.manifest, review.signature);
    }
    return this.installVerifiedEntry(entry, matched ?? entry, manifest, options, matched ? { ...review, signature: undefined } : review);
  }

  async recheckInstalledFile(record: InstalledPluginRecord, verifyProof: FileProofVerifier): Promise<void> {
    if (!record.fileSignature || !record.fileManifestJson || !this.isActive(record)) return;
    const scope = this.scopeId;
    // Catalog entries may have advanced after this installation. Revalidate the
    // signed installed version, independently of what is offered for a new install.
    if (record.manifest.id === OFFICIAL_CANVAS_PLUGIN_ID
        || record.manifest.requiresHost || record.manifest.capabilities.some(cap => cap === "canvas.agent" || cap === "workbench.canvas")) {
      throw new Error("local_plugin_untrusted");
    }
    let signed: PluginManifest;
    try { signed = pluginManifestSchema.parse(JSON.parse(record.fileManifestJson)); }
    catch { throw new Error("local_plugin_untrusted"); }
    if (JSON.stringify(signed) !== JSON.stringify(record.manifest)) throw new Error("local_plugin_untrusted");
    await verifyProof(record.fileManifestJson, record.fileSignature);
    if (scope !== this.scopeId || !this.isActive(record)) return;
    this.verifiedFileSignatures.set(JSON.stringify(record.manifest), record.fileSignature);
    this.state = { ...this.state };
    for (const listener of this.listeners) listener();
  }

  /** Validates a local development folder's manifest and bundle without installing
   * or granting any permissions/domains, so UI callers must present the pre-install
   * permission & domain confirmation modal before calling `installPreparedLocalDev`. */
  async prepareLocalDev(manifestJson: string, bundleHtml: string): Promise<PreparedLocalDevPlugin> {
    if (!this.state.developerMode) {
      throw new Error("plugin_developer_mode_disabled");
    }
    return this.prepareLocalDevSource(JSON.parse(manifestJson) as Record<string, unknown>, bundleHtml);
  }

  private async prepareLocalDevSource(raw: Record<string, unknown>, bundleHtml: string): Promise<PreparedLocalDevPlugin> {
    const actualHash = await sha256Hex(bundleHtml);
    const sizeBytes = new TextEncoder().encode(bundleHtml).byteLength;
    const declaredSha = typeof (raw.artifact as Record<string, unknown> | undefined)?.sha256 === "string"
      ? String((raw.artifact as Record<string, unknown>).sha256)
      : undefined;
    if (declaredSha && declaredSha.toLowerCase() !== actualHash.toLowerCase()) {
      throw new Error("plugin_hash_mismatch");
    }
    const manifest = pluginManifestSchema.parse({
      ...raw,
      official: false,
      artifact: {
        sha256: declaredSha ?? actualHash,
        sizeBytes: Math.max(1, sizeBytes),
      },
    });
    this.assertNotReservedOfficialId(manifest.id);
    const { sanitizedDomains, blockedDomains } = partitionDeclaredDomains(manifest.domains);
    return {
      manifest,
      bundleHtml,
      sanitizedDomains,
      blockedDomains,
    };
  }

  /** Installs a previously prepared local development plugin after explicit user review,
   * re-verifying digest/size and granting only the reviewed capabilities and valid public domains. */
  async installPreparedLocalDev(
    prepared: PreparedLocalDevPlugin,
    options?: PluginInstallGrantOptions,
  ): Promise<InstalledPluginRecord> {
    return this.runInstall(prepared.manifest.id, admission => this.installReviewedLocalDev(prepared, options, admission));
  }

  private async installReviewedLocalDev(
    prepared: PreparedLocalDevPlugin,
    options: PluginInstallGrantOptions | undefined,
    admission: PluginInstallAdmission,
  ): Promise<InstalledPluginRecord> {
    if (!this.state.developerMode) {
      throw new Error("plugin_developer_mode_disabled");
    }
    const scope = this.scopeId;
    const manifest = pluginManifestSchema.parse({
      ...prepared.manifest,
      official: false,
    });
    this.assertNotReservedOfficialId(manifest.id);
    const actualSizeBytes = Math.max(1, new TextEncoder().encode(prepared.bundleHtml).byteLength);
    if (actualSizeBytes !== manifest.artifact.sizeBytes) {
      throw new Error("plugin_size_mismatch");
    }
    const hashOk = await verifyPluginArtifactHash(prepared.bundleHtml, manifest.artifact.sha256);
    if (!hashOk) {
      throw new Error("plugin_hash_mismatch");
    }
    const grantedCapabilities = intersectReviewedCapabilities(manifest.capabilities, options?.grantedCapabilities);
    const grantedDomains = intersectReviewedDomains(manifest.domains, options?.grantedDomains);
    return this.commitInstall(admission, {
      manifest,
      bundleHtml: prepared.bundleHtml,
      enabled: true,
      sourceKind: "local-dev",
      grantedCapabilities,
      grantedDomains,
    });
  }

  async installLocalDev(
    manifestJson: string,
    bundleHtml: string,
    options?: PluginInstallGrantOptions,
  ): Promise<InstalledPluginRecord> {
    if (!this.state.developerMode) throw new Error("plugin_developer_mode_disabled");
    const raw = JSON.parse(manifestJson) as Record<string, unknown>;
    const pluginId = typeof raw?.id === "string" ? raw.id : "";
    return this.runInstall(pluginId, async admission => {
      const prepared = await this.prepareLocalDevSource(raw, bundleHtml);
      this.assertInstallCurrent(admission);
      return this.installReviewedLocalDev(prepared, options, admission);
    });
  }

  setEnabled(pluginId: string, enabled: boolean): void {
    this.assertNotClearing(this.scopeId, pluginId);
    const existing = this.state.installed[pluginId];
    if (!existing || existing.enabled === enabled) return;
    const prev = this.state;
    const nextRecord: InstalledPluginRecord = { ...existing, enabled };
    if (this.verifiedBundleRecords.has(existing)) this.verifiedBundleRecords.add(nextRecord);
    this.state = {
      ...this.state,
      installed: { ...this.state.installed, [pluginId]: nextRecord },
    };
    try {
      this.save();
    } catch (error) {
      this.state = prev;
      throw error;
    }
  }

  grantDomain(pluginId: string, domain: string): string | undefined {
    const current = this.state.installed[pluginId];
    const clean = sanitizePluginDomain(domain);
    if (!current?.enabled || !clean || !current.grantedCapabilities.includes("network.domains")
      || !intersectReviewedDomains(current.manifest.domains, [clean]).length) return undefined;
    if (!current.grantedDomains.includes(clean)) {
      const previous = this.state;
      const nextRecord: InstalledPluginRecord = { ...current, grantedDomains: [...current.grantedDomains, clean] };
      if (this.verifiedBundleRecords.has(current)) this.verifiedBundleRecords.add(nextRecord);
      this.state = { ...previous, installed: { ...previous.installed, [pluginId]: nextRecord } };
      try { this.save(); } catch (error) { this.state = previous; throw error; }
    }
    return clean;
  }

  async uninstall(pluginId: string, options?: { keepData?: boolean }): Promise<void> {
    const scope = this.scopeId;
    const installed = this.state.installed[pluginId];
    const dataScope = installed ? this.dataScopeFor(installed) : scope;
    const key = this.storageKey(scope, pluginId);
    this.assertNotClearing(scope, pluginId);
    this.clearingPlugins.add(key);
    // Cancel installs still fetching or preparing. Only operations that
    // reached the bundle store need to finish before removal can proceed.
    for (const admission of this.pendingInstalls.get(key) ?? []) admission.invalidated = true;
    try {
      // Stop admitting work synchronously, then let writes that had already
      // reached the trusted host finish before any namespace is erased.
      await Promise.allSettled(this.storageWork.get(key) ?? []);
      const shouldWipe = options?.keepData !== true;
      if (shouldWipe && pluginId === OFFICIAL_CANVAS_PLUGIN_ID && dataScope !== "default") {
        await this.canvasStore?.clear(dataScope, pluginId);
        if (typeof indexedDB !== "undefined") await canvasNodeRegistry.clear(dataScope);
        if (isElectron() || this.hasInjectedVault) await this.credentialVault.clearPluginSecrets(dataScope, pluginId);
      }
      if (shouldWipe) {
        this.storage.removeItem(pluginStorageBucketKey(pluginId, dataScope));
        const prefix = pluginDataPrefix(dataScope, pluginId);
        const data = (this.storage as { data?: Map<string, string> }).data;
        const allKeys = this.storage.keys?.() ?? (data instanceof Map ? [...data.keys()] : []);
        for (const entry of allKeys) {
          if (entry.startsWith(prefix)) this.storage.removeItem(entry);
        }
        await this.kvStore?.clear(dataScope, pluginId);
      }
      await this.bundleStore?.deleteBundle(scope, pluginId);
      if (dataScope !== scope) await this.bundleStore?.deleteBundle(dataScope, pluginId);
      if (scope !== this.scopeId) throw new Error("plugin_scope_changed");
      this.inlineOfficialPending.delete(pluginId);
      if (this.state.installed[pluginId]) {
        const next = { ...this.state.installed };
        delete next[pluginId];
        this.state = { ...this.state, installed: next };
        this.idbStoredIds.delete(pluginId);
        this.save();
      }
    } finally {
      this.clearingPlugins.delete(key);
    }
  }

  getPlugin(pluginId: string): InstalledPluginRecord | undefined {
    return this.state.installed[pluginId];
  }
}

const scopedRegistries = new Map<string, PluginRegistry>();

/** Returns an isolated, cached PluginRegistry bound strictly to `scopeId` so
 * concurrent multi-host windows/panes never mutate shared global state. */
export function getPluginRegistry(scopeId?: string): PluginRegistry {
  const clean = scopeId?.trim() || "default";
  let instance = scopedRegistries.get(clean);
  if (!instance) {
    instance = new PluginRegistry({ scopeId: clean });
    scopedRegistries.set(clean, instance);
  }
  return instance;
}

export const pluginRegistry = getPluginRegistry("default");
