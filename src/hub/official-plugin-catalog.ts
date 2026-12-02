import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginManifest } from "../client-protocol/plugins.js";
import {
  DEFAULT_OFFICIAL_PLUGIN_CATALOG_SIGNATURE_URL,
  DEFAULT_OFFICIAL_PLUGIN_CATALOG_URL,
  OFFICIAL_PLUGIN_CATALOG_SCHEMA_VERSION,
  OFFICIAL_PLUGIN_REPOSITORY,
  officialPluginCatalogSchema,
  type OfficialPluginCatalog,
  type OfficialPluginCatalogEntry,
  type OfficialPluginCatalogResponse,
} from "../client-protocol/plugin-catalog.js";
import { readCanvasArtifact } from "./canvas-artifact.js";
import { MAX_MINISIGN_SIGNATURE_BYTES, parseMinisignPublicKey, verifyMinisignSignature } from "./minisign.js";
import { HubError } from "./store.js";

const MAX_CATALOG_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PLUGIN_ARTIFACT_BYTES = 64 * 1024 * 1024;
const CATALOG_FETCH_TIMEOUT_MS = 15_000;
const ARTIFACT_FETCH_TIMEOUT_MS = 90_000;
const GITHUB_RELEASE_DOWNLOAD_PREFIX = `https://github.com/${OFFICIAL_PLUGIN_REPOSITORY}/releases/download/`;
const DEFAULT_REDIRECT_ORIGINS = [
  "https://release-assets.githubusercontent.com",
  "https://objects.githubusercontent.com",
] as const;

export type OfficialPluginCatalogOptions = {
  /** Base64-encoded minisign public key (same key format as desktop updater `pubkey`). */
  publicKey?: string;
  /** Optional path to desktop `update-config.json` containing `plugins.updater.pubkey`. */
  updateConfigFile?: string;
  /** Override catalog JSON URL (test fixtures only; defaults to tarobird-plugins release asset). */
  catalogUrl?: string;
  /** Override catalog minisign `.sig` URL (test fixtures only). */
  signatureUrl?: string;
  /** Additional exact URL origins allowed for catalog/artifact downloads & redirects (test fixtures only). */
  allowedOrigins?: readonly string[];
  /** Override fetch implementation (tests). */
  fetchImpl?: typeof fetch;
  /** Override Host semver reported in catalog responses (tests). */
  hostVersion?: string;
  /** Override fetch timeout in ms (tests). */
  timeoutMs?: number;
};

type VerifiedCatalogSnapshot = {
  catalog: OfficialPluginCatalog;
  rawJson: Buffer;
  signatureText: string;
  keyIdHex: string;
  verifiedAt: number;
};

const SAFE_SEGMENT = /^[a-z0-9][a-z0-9._-]{1,78}[a-z0-9]$|^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

let cachedHostVersion: string | undefined;

async function detectHostVersion(): Promise<string> {
  if (cachedHostVersion) return cachedHostVersion;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkgPath = path.join(dir, "package.json");
    try {
      const parsed = JSON.parse(await readFile(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        cachedHostVersion = parsed.version.trim();
        return cachedHostVersion;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return "0.0.0";
    dir = parent;
  }
}

async function detectPackagedUpdateConfigPath(): Promise<string | undefined> {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkgPath = path.join(dir, "package.json");
    try {
      await readFile(pkgPath, "utf8");
      // Packaged desktop Electron apps place `native/update-config.json` alongside `host/`.
      return path.resolve(dir, "../native/update-config.json");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function readUpdateConfigPubkey(filePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as {
      updater?: { pubkey?: unknown };
      plugins?: { updater?: { pubkey?: unknown } };
    };
    const key = parsed?.updater?.pubkey ?? parsed?.plugins?.updater?.pubkey;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeAllowedOrigin(origin: string): string {
  const url = new URL(origin);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("catalog_origin_invalid");
  }
  return url.origin;
}

function isAllowedCatalogOrAssetUrl(rawUrl: string, allowedOrigins: ReadonlySet<string>): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HubError("plugin_download_url_invalid", 502);
  }
  if (url.username || url.password || url.hash) {
    throw new HubError("plugin_download_url_invalid", 502);
  }
  if (allowedOrigins.size > 0) {
    if (allowedOrigins.has(url.origin)) return url;
    throw new HubError("plugin_download_url_invalid", 502);
  }
  if (
    url.protocol !== "https:"
    || url.search
    || !url.href.startsWith(GITHUB_RELEASE_DOWNLOAD_PREFIX)
    || url.pathname.split("/").includes("..")
  ) {
    throw new HubError("plugin_download_url_invalid", 502);
  }
  return url;
}

function isAllowedRedirectUrl(rawLocation: string, base: URL, allowedOrigins: ReadonlySet<string>): URL {
  let location: URL;
  try {
    location = new URL(rawLocation, base);
  } catch {
    throw new HubError("plugin_download_failed", 502);
  }
  if (location.username || location.password || location.hash) {
    throw new HubError("plugin_download_failed", 502);
  }
  if (allowedOrigins.size > 0) {
    if (allowedOrigins.has(location.origin)) return location;
    throw new HubError("catalog_origin_not_allowed", 502);
  }
  if (
    location.protocol === "https:"
    && (DEFAULT_REDIRECT_ORIGINS as readonly string[]).includes(location.origin)
  ) {
    return location;
  }
  throw new HubError("catalog_origin_not_allowed", 502);
}

async function fetchBoundedBytes(options: {
  url: string;
  maxBytes: number;
  timeoutMs: number;
  allowedOrigins: ReadonlySet<string>;
  fetchImpl: typeof fetch;
  sizeErrorCode: string;
  unavailableErrorCode: string;
}): Promise<Buffer> {
  const target = isAllowedCatalogOrAssetUrl(options.url, options.allowedOrigins);
  const signal = AbortSignal.timeout(options.timeoutMs);
  const init: RequestInit = { signal, redirect: "manual", credentials: "omit" };

  let response: Response;
  try {
    let currentUrl = target;
    response = await options.fetchImpl(currentUrl.href, init);
    for (let hop = 0; hop < 3 && [301, 302, 303, 307, 308].includes(response.status); hop++) {
      const locationHeader = response.headers.get("location") ?? "";
      await response.body?.cancel().catch(() => undefined);
      currentUrl = isAllowedRedirectUrl(locationHeader, currentUrl, options.allowedOrigins);
      response = await options.fetchImpl(currentUrl.href, init);
    }
  } catch (error) {
    if (error instanceof HubError) throw error;
    throw new HubError(options.unavailableErrorCode, 503);
  }

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new HubError(options.unavailableErrorCode, 503);
  }

  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > options.maxBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new HubError(options.sizeErrorCode, 422);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > options.maxBytes) {
        throw new HubError(options.sizeErrorCode, 422);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, total);
}

async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, data, { mode: 0o600 });
  try {
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class OfficialPluginCatalogService {
  private readonly stateDir: string;
  private readonly pluginArtifactsDir: string;
  private readonly hostCapabilities: readonly string[];
  private readonly options: OfficialPluginCatalogOptions;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly fetchImpl: typeof fetch;
  private inFlightRefresh: Promise<OfficialPluginCatalogResponse> | undefined;
  private inFlightArtifacts = new Map<string, Promise<Buffer>>();

  constructor(params: {
    stateDir: string;
    pluginArtifactsDir: string;
    hostCapabilities: readonly string[];
    options?: OfficialPluginCatalogOptions;
  }) {
    this.stateDir = params.stateDir;
    this.pluginArtifactsDir = params.pluginArtifactsDir;
    this.hostCapabilities = [...params.hostCapabilities];
    this.options = params.options ?? {};
    this.allowedOrigins = new Set((this.options.allowedOrigins ?? []).map(normalizeAllowedOrigin));
    this.fetchImpl = this.options.fetchImpl ?? fetch;
  }

  private catalogDir(): string {
    return path.join(this.stateDir, "official-plugin-catalog");
  }

  private cachedCatalogPath(): string {
    return path.join(this.catalogDir(), "official-catalog.v1.json");
  }

  private cachedSignaturePath(): string {
    return path.join(this.catalogDir(), "official-catalog.v1.json.sig");
  }

  private cachedMetaPath(): string {
    return path.join(this.catalogDir(), "meta.json");
  }

  private historyDir(): string {
    return path.join(this.catalogDir(), "history");
  }

  private historySnapshotPaths(catalogVersion: number): { json: string; sig: string } {
    const base = path.join(this.historyDir(), `v${catalogVersion}`);
    return { json: `${base}.json`, sig: `${base}.json.sig` };
  }

  private cachedArtifactPath(pluginId: string, version: string): string {
    if (
      !SAFE_SEGMENT.test(pluginId)
      || !SAFE_SEGMENT.test(version)
      || pluginId.includes("..")
      || version.includes("..")
    ) {
      throw new HubError("not_found", 404);
    }
    return path.join(this.catalogDir(), "artifacts", pluginId, version, "bundle.html");
  }

  private async resolveTrustedPublicKey(): Promise<string | undefined> {
    if (this.options.publicKey !== undefined) {
      return this.options.publicKey.trim() || undefined;
    }
    if (this.options.updateConfigFile) {
      const fromExplicit = await readUpdateConfigPubkey(this.options.updateConfigFile);
      if (fromExplicit) return fromExplicit;
    }
    const envKey = (process.env.TAROBOT_UPDATE_PUBLIC_KEY ?? process.env.TAROCUB_UPDATE_PUBLIC_KEY ?? "").trim();
    if (envKey) return envKey;
    const packagedConfig = await detectPackagedUpdateConfigPath();
    if (packagedConfig) {
      const fromPackaged = await readUpdateConfigPubkey(packagedConfig);
      if (fromPackaged) return fromPackaged;
    }
    return undefined;
  }

  private verifyCatalogPayload(rawJson: Buffer, signatureText: string, publicKey: string): {
    catalog: OfficialPluginCatalog;
    keyIdHex: string;
  } {
    let parsedJson: unknown;
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(rawJson);
      parsedJson = JSON.parse(decoded);
    } catch {
      throw new HubError("catalog_invalid_json", 502);
    }

    const schemaResult = officialPluginCatalogSchema.safeParse(parsedJson);
    if (!schemaResult.success) {
      throw new HubError("catalog_schema_invalid", 502);
    }
    const catalog = schemaResult.data;

    // Validate every entry's download URL against the trusted origin/path policy.
    for (const entry of catalog.entries) {
      isAllowedCatalogOrAssetUrl(entry.download.url, this.allowedOrigins);
    }

    let verified;
    try {
      verified = verifyMinisignSignature({
        data: rawJson,
        encodedSignature: signatureText,
        encodedPublicKey: publicKey,
        requiredTrustedFields: {
          catalog: "official-v1",
          catalog_version: String(catalog.catalogVersion),
        },
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : "catalog_signature_invalid";
      throw new HubError(code, 502);
    }

    return { catalog, keyIdHex: verified.keyIdHex };
  }

  private async readVerifiedCachedCatalog(publicKey: string): Promise<VerifiedCatalogSnapshot | undefined> {
    try {
      const [rawJson, signatureText] = await Promise.all([
        readFile(this.cachedCatalogPath()),
        readFile(this.cachedSignaturePath(), "utf8"),
      ]);
      const { catalog, keyIdHex } = this.verifyCatalogPayload(rawJson, signatureText, publicKey);
      let verifiedAt = 0;
      try {
        const meta = JSON.parse(await readFile(this.cachedMetaPath(), "utf8")) as { verifiedAt?: unknown };
        if (typeof meta.verifiedAt === "number" && Number.isFinite(meta.verifiedAt) && meta.verifiedAt >= 0) {
          verifiedAt = Math.floor(meta.verifiedAt);
        }
      } catch {
        // Non-authoritative timestamp; ignore missing or unreadable meta.json.
      }
      return { catalog, rawJson, signatureText, keyIdHex, verifiedAt };
    } catch {
      return undefined;
    }
  }

  private async persistVerifiedCatalog(snapshot: VerifiedCatalogSnapshot): Promise<void> {
    await writeFileAtomic(this.cachedCatalogPath(), snapshot.rawJson);
    await writeFileAtomic(this.cachedSignaturePath(), snapshot.signatureText);
    const historyPaths = this.historySnapshotPaths(snapshot.catalog.catalogVersion);
    await writeFileAtomic(historyPaths.json, snapshot.rawJson);
    await writeFileAtomic(historyPaths.sig, snapshot.signatureText);
    await this.pruneHistorySnapshots();
    await writeFileAtomic(this.cachedMetaPath(), JSON.stringify({
      verifiedAt: snapshot.verifiedAt,
      catalogVersion: snapshot.catalog.catalogVersion,
      keyIdHex: snapshot.keyIdHex,
    }));
  }

  private async pruneHistorySnapshots(): Promise<void> {
    try {
      const names = await readdir(this.historyDir());
      const versions = names
        .map((name) => /^v([1-9][0-9]*)\.json$/.exec(name))
        .filter((match): match is RegExpExecArray => Boolean(match))
        .map((match) => Number(match[1]))
        .sort((a, b) => b - a);
      for (const stale of versions.slice(20)) {
        const paths = this.historySnapshotPaths(stale);
        await rm(paths.json, { force: true }).catch(() => undefined);
        await rm(paths.sig, { force: true }).catch(() => undefined);
      }
    } catch {
      // Ignore missing history directory.
    }
  }

  private async readVerifiedHistoryManifests(publicKey: string | undefined): Promise<PluginManifest[]> {
    if (!publicKey) return [];
    let names: string[];
    try {
      names = await readdir(this.historyDir());
    } catch {
      return [];
    }
    const versions = names
      .map((name) => /^v([1-9][0-9]*)\.json$/.exec(name))
      .filter((match): match is RegExpExecArray => Boolean(match))
      .map((match) => Number(match[1]))
      .sort((a, b) => b - a)
      .slice(0, 20);
    const seen = new Set<string>();
    const manifests: PluginManifest[] = [];
    for (const version of versions) {
      const paths = this.historySnapshotPaths(version);
      try {
        const [rawJson, signatureText] = await Promise.all([
          readFile(paths.json),
          readFile(paths.sig, "utf8"),
        ]);
        const { catalog } = this.verifyCatalogPayload(rawJson, signatureText, publicKey);
        if (catalog.catalogVersion !== version) continue;
        for (const entry of catalog.entries) {
          const key = `${entry.manifest.id}\0${entry.manifest.version}\0${entry.manifest.artifact.sha256.toLowerCase()}`;
          if (!seen.has(key) && manifests.length < 500) {
            seen.add(key);
            manifests.push(entry.manifest);
          }
        }
      } catch {
        // Ignore corrupted or unverified history snapshots (fail closed).
      }
    }
    return manifests;
  }

  private async buildResponse(params: {
    source: OfficialPluginCatalogResponse["source"];
    snapshot?: VerifiedCatalogSnapshot;
    publicKey?: string;
    refreshError?: string;
  }): Promise<OfficialPluginCatalogResponse> {
    const hostVersion = this.options.hostVersion ?? await detectHostVersion();
    const verifiedManifests = await this.readVerifiedHistoryManifests(params.publicKey);
    return {
      schemaVersion: OFFICIAL_PLUGIN_CATALOG_SCHEMA_VERSION,
      source: params.source,
      ...(params.snapshot ? {
        verifiedAt: params.snapshot.verifiedAt,
        catalogVersion: params.snapshot.catalog.catalogVersion,
        publishedAt: params.snapshot.catalog.publishedAt,
        entries: params.snapshot.catalog.entries,
      } : {
        catalogVersion: 0,
        entries: [],
      }),
      ...(verifiedManifests.length > 0 ? { verifiedManifests } : {}),
      hostVersion,
      hostCapabilities: [...this.hostCapabilities],
      ...(params.refreshError ? { refreshError: params.refreshError } : {}),
    };
  }

  private async fetchAndVerifyRemote(publicKey: string): Promise<OfficialPluginCatalogResponse> {
    // Validate the configured public key before performing any network requests.
    parseMinisignPublicKey(publicKey);

    const existing = await this.readVerifiedCachedCatalog(publicKey);
    const catalogUrl = this.options.catalogUrl ?? DEFAULT_OFFICIAL_PLUGIN_CATALOG_URL;
    const signatureUrl = this.options.signatureUrl ?? DEFAULT_OFFICIAL_PLUGIN_CATALOG_SIGNATURE_URL;
    const timeoutMs = this.options.timeoutMs ?? CATALOG_FETCH_TIMEOUT_MS;

    try {
      const [rawJson, rawSig] = await Promise.all([
        fetchBoundedBytes({
          url: catalogUrl,
          maxBytes: MAX_CATALOG_JSON_BYTES,
          timeoutMs,
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          sizeErrorCode: "catalog_too_large",
          unavailableErrorCode: "catalog_unreachable",
        }),
        fetchBoundedBytes({
          url: signatureUrl,
          maxBytes: MAX_MINISIGN_SIGNATURE_BYTES,
          timeoutMs,
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          sizeErrorCode: "catalog_signature_invalid",
          unavailableErrorCode: "catalog_unreachable",
        }),
      ]);

      const signatureText = new TextDecoder("utf-8", { fatal: true }).decode(rawSig).trim();
      const { catalog, keyIdHex } = this.verifyCatalogPayload(rawJson, signatureText, publicKey);

      if (existing && existing.keyIdHex === keyIdHex && catalog.catalogVersion < existing.catalog.catalogVersion) {
        throw new HubError("catalog_rollback_rejected", 502);
      }

      const snapshot: VerifiedCatalogSnapshot = {
        catalog,
        rawJson,
        signatureText,
        keyIdHex,
        verifiedAt: Date.now(),
      };
      await this.persistVerifiedCatalog(snapshot);
      return await this.buildResponse({ source: "remote", snapshot, publicKey });
    } catch (error) {
      const code = error instanceof HubError
        ? error.code
        : error instanceof Error
          ? error.message
          : "catalog_unreachable";
      if (existing) {
        return await this.buildResponse({ source: "cached", snapshot: existing, publicKey, refreshError: code });
      }
      return await this.buildResponse({ source: "bundled", publicKey, refreshError: code });
    }
  }

  /** Returns the verified official plugin catalog. Always verifies signatures before trusting
   * any remote or cached entry, and falls back to the last verified cache or bundled catalog
   * without mutating any installed plugin state. */
  async getCatalog(options?: { refresh?: boolean }): Promise<OfficialPluginCatalogResponse> {
    const publicKey = await this.resolveTrustedPublicKey();
    if (!publicKey) {
      return await this.buildResponse({ source: "bundled", refreshError: "catalog_public_key_unconfigured" });
    }
    try {
      parseMinisignPublicKey(publicKey);
    } catch {
      return await this.buildResponse({ source: "bundled", refreshError: "catalog_public_key_invalid" });
    }

    if (options?.refresh === false) {
      const existing = await this.readVerifiedCachedCatalog(publicKey);
      if (existing) return await this.buildResponse({ source: "cached", snapshot: existing, publicKey });
      return await this.buildResponse({ source: "bundled", publicKey });
    }

    if (!this.inFlightRefresh) {
      this.inFlightRefresh = this.fetchAndVerifyRemote(publicKey).finally(() => {
        this.inFlightRefresh = undefined;
      });
    }
    return this.inFlightRefresh;
  }

  private async resolveVerifiedCatalogEntry(pluginId: string, version: string, allowRemoteRefresh = true): Promise<OfficialPluginCatalogEntry | undefined> {
    const publicKey = await this.resolveTrustedPublicKey();
    if (!publicKey) return undefined;
    try {
      parseMinisignPublicKey(publicKey);
    } catch {
      return undefined;
    }
    const cached = await this.readVerifiedCachedCatalog(publicKey);
    const match = cached?.catalog.entries.find(
      (entry) => entry.manifest.id === pluginId && entry.manifest.version === version,
    );
    if (match || !allowRemoteRefresh) return match;

    // If not yet cached (e.g. client has an entry from an in-flight/recent remote catalog),
    // try refreshing once to check the latest verified remote catalog.
    const refreshed = await this.getCatalog({ refresh: true });
    return refreshed.entries.find(
      (entry) => entry.manifest.id === pluginId && entry.manifest.version === version,
    );
  }

  private async readVerifiedCachedArtifact(entry: OfficialPluginCatalogEntry): Promise<Buffer | undefined> {
    const cachePath = this.cachedArtifactPath(entry.manifest.id, entry.manifest.version);
    const handle = await open(cachePath, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!handle) return undefined;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== entry.manifest.artifact.sizeBytes) return undefined;
      const bytes = await handle.readFile();
      if (bytes.byteLength !== entry.manifest.artifact.sizeBytes) return undefined;
      const actualSha = createHash("sha256").update(bytes).digest("hex");
      if (actualSha !== entry.manifest.artifact.sha256.toLowerCase()) return undefined;
      return bytes;
    } finally {
      await handle.close();
    }
  }

  private async downloadVerifiedArtifact(entry: OfficialPluginCatalogEntry): Promise<Buffer> {
    const expectedSize = entry.manifest.artifact.sizeBytes;
    const expectedSha = entry.manifest.artifact.sha256.toLowerCase();
    if (expectedSize <= 0 || expectedSize > MAX_PLUGIN_ARTIFACT_BYTES) {
      throw new HubError("plugin_size_mismatch", 422);
    }
    const bytes = await fetchBoundedBytes({
      url: entry.download.url,
      maxBytes: expectedSize,
      timeoutMs: this.options.timeoutMs ?? ARTIFACT_FETCH_TIMEOUT_MS,
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      sizeErrorCode: "plugin_size_mismatch",
      unavailableErrorCode: "plugin_artifact_unavailable",
    });
    if (bytes.byteLength !== expectedSize) {
      throw new HubError("plugin_size_mismatch", 422);
    }
    const actualSha = createHash("sha256").update(bytes).digest("hex");
    if (actualSha !== expectedSha) {
      throw new HubError("plugin_hash_mismatch", 422);
    }
    await writeFileAtomic(this.cachedArtifactPath(entry.manifest.id, entry.manifest.version), bytes);
    return bytes;
  }

  /** Serves a verified official plugin artifact by exact `(pluginId, version)`.
   * Preserves the existing bundled Infinite Canvas 1.0.0 local/release path and
   * enforces exact sizeBytes + SHA-256 verification for every cataloged artifact. */
  async readArtifact(pluginId: string, version: string): Promise<Buffer> {
    const isBundledCanvas = pluginId === "tarobird.infinite-canvas" && version === "1.0.0";
    let entry = await this.resolveVerifiedCatalogEntry(pluginId, version, !isBundledCanvas);
    if (!entry && isBundledCanvas) {
      try {
        return await readCanvasArtifact(this.pluginArtifactsDir);
      } catch {
        entry = await this.resolveVerifiedCatalogEntry(pluginId, version, true);
      }
    }
    if (!entry) {
      throw new HubError("not_found", 404);
    }

    const cached = await this.readVerifiedCachedArtifact(entry);
    if (cached) return cached;

    if (pluginId === "tarobird.infinite-canvas" && version === "1.0.0") {
      const localPath = path.join(this.pluginArtifactsDir, "tarobird.infinite-canvas", "1.0.0", "bundle.html");
      const localBytes = await readFile(localPath).catch(() => undefined);
      if (
        localBytes
        && localBytes.byteLength === entry.manifest.artifact.sizeBytes
        && createHash("sha256").update(localBytes).digest("hex") === entry.manifest.artifact.sha256.toLowerCase()
      ) {
        return localBytes;
      }
    }

    const inflightKey = `${entry.manifest.id}@${entry.manifest.version}@${entry.manifest.artifact.sha256}`;
    let pending = this.inFlightArtifacts.get(inflightKey);
    if (!pending) {
      pending = this.downloadVerifiedArtifact(entry).finally(() => {
        if (this.inFlightArtifacts.get(inflightKey) === pending) {
          this.inFlightArtifacts.delete(inflightKey);
        }
      });
      this.inFlightArtifacts.set(inflightKey, pending);
    }
    return pending;
  }
}
