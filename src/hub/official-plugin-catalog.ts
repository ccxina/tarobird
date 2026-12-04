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
import { verifyLocalPluginProof } from "./local-plugin-proof.js";
import { HubError } from "./store.js";

const MAX_CATALOG_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PLUGIN_ARTIFACT_BYTES = 64 * 1024 * 1024;
const CATALOG_FETCH_TIMEOUT_MS = 15_000;
const ARTIFACT_FETCH_TIMEOUT_MS = 90_000;
const MAX_ROLLING_SNAPSHOTS = 20;
const MAX_VERIFIED_MANIFESTS_RESPONSE = 2000;
const MAX_VERIFIED_FILES = 128;
const MAX_VERIFIED_FILE_BYTES = 64 * 1024 * 1024;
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
  /** Optional rename hook for fault-injection testing of atomic disk commits. */
  renameImpl?: (oldPath: string, newPath: string) => Promise<void>;
};

type VerifiedCatalogSnapshot = {
  catalog: OfficialPluginCatalog;
  rawJson: Buffer;
  signatureText: string;
  keyIdHex: string;
  verifiedAt: number;
};

type VerifiedFileContents = { snapshot: VerifiedCatalogSnapshot; proof: PluginManifest };

type PersistedSnapshotEnvelope = {
  schemaVersion: 1;
  catalogVersion: number;
  keyIdHex: string;
  verifiedAt: number;
  rawJsonBase64: string;
  signatureText: string;
};

type PersistedCurrentPointer = {
  schemaVersion: 1;
  snapshotFile: string;
  catalogVersion: number;
};

type PersistedArtifactProof = {
  schemaVersion: 1;
  pluginId: string;
  version: string;
  sha256: string;
  manifestSha256?: string;
  catalogVersion: number;
  rawJsonBase64: string;
  signatureText: string;
};

const SAFE_SEGMENT = /^[a-z0-9][a-z0-9._-]{1,78}[a-z0-9]$|^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const SNAPSHOT_FILE_PATTERN = /^v([1-9][0-9]*)-[a-f0-9]{16}\.snapshot\.json$/;

function manifestDigestHex(manifest: PluginManifest): string {
  return createHash("sha256").update(JSON.stringify(manifest), "utf8").digest("hex");
}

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

/** Validates a catalog or artifact download URL against the official release prefix
 * (or explicit test-fixture `allowedOrigins`). Exported so maintainer CLI preflight
 * checks share the exact same URL policy as the Host. */
export function assertAllowedOfficialCatalogUrl(rawUrl: string, allowedOrigins: ReadonlySet<string> = new Set()): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HubError("catalog_origin_not_allowed", 502);
  }
  if (url.username || url.password || url.hash) {
    throw new HubError("catalog_origin_not_allowed", 502);
  }
  if (allowedOrigins.size > 0) {
    if (allowedOrigins.has(url.origin)) return url;
    throw new HubError("catalog_origin_not_allowed", 502);
  }
  if (url.protocol !== "https:") {
    throw new HubError("catalog_origin_not_allowed", 502);
  }
  const href = url.toString();
  if (href.startsWith(GITHUB_RELEASE_DOWNLOAD_PREFIX)) return url;
  throw new HubError("catalog_origin_not_allowed", 502);
}

function isAllowedRedirectUrl(rawLocation: string, base: URL, allowedOrigins: ReadonlySet<string>): URL {
  let location: URL;
  try {
    location = new URL(rawLocation, base);
  } catch {
    throw new HubError("catalog_origin_not_allowed", 502);
  }
  if (location.username || location.password || location.hash) {
    throw new HubError("catalog_origin_not_allowed", 502);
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
  const target = assertAllowedOfficialCatalogUrl(options.url, options.allowedOrigins);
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

async function writeFileAtomic(
  filePath: string,
  data: Buffer | string,
  renameImpl: (oldPath: string, newPath: string) => Promise<void> = rename,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, data, { mode: 0o600 });
  try {
    await renameImpl(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function assertSafeSegment(segment: string): void {
  if (!SAFE_SEGMENT.test(segment) || segment.includes("..")) {
    throw new HubError("not_found", 404);
  }
}

export class OfficialPluginCatalogService {
  private readonly stateDir: string;
  private readonly pluginArtifactsDir: string;
  private readonly hostCapabilities: string[];
  private readonly options: OfficialPluginCatalogOptions;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly renameImpl: (oldPath: string, newPath: string) => Promise<void>;
  private inFlightRefresh?: { publicKey: string; work: Promise<OfficialPluginCatalogResponse> };
  private readonly verifiedFiles = new Map<string, { bytes: number; result: VerifiedFileContents[keyof VerifiedFileContents] }>();
  private verifiedFileBytes = 0;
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
    this.renameImpl = this.options.renameImpl ?? rename;
  }

  private catalogDir(): string {
    return path.join(this.stateDir, "official-plugin-catalog");
  }

  private snapshotsDir(): string {
    return path.join(this.catalogDir(), "snapshots");
  }

  private currentPointerPath(): string {
    return path.join(this.catalogDir(), "current.json");
  }

  private legacyCachedCatalogPath(): string {
    return path.join(this.catalogDir(), "official-catalog.v1.json");
  }

  private legacyCachedSignaturePath(): string {
    return path.join(this.catalogDir(), "official-catalog.v1.json.sig");
  }

  private proofsDir(): string {
    return path.join(this.catalogDir(), "proofs");
  }

  private proofFilePath(pluginId: string, version: string, sha256: string, manifestSha256: string): string {
    assertSafeSegment(pluginId);
    assertSafeSegment(version);
    const normalizedSha = sha256.toLowerCase();
    const normalizedManifestSha = manifestSha256.toLowerCase();
    if (!SHA256_HEX.test(normalizedSha) || !SHA256_HEX.test(normalizedManifestSha)) {
      throw new HubError("not_found", 404);
    }
    return path.join(this.proofsDir(), pluginId, version, `${normalizedSha}-${normalizedManifestSha.slice(0, 16)}.proof.json`);
  }

  private cachedArtifactPath(pluginId: string, version: string, sha256: string): string {
    assertSafeSegment(pluginId);
    assertSafeSegment(version);
    const normalizedSha = sha256.toLowerCase();
    if (!SHA256_HEX.test(normalizedSha)) throw new HubError("not_found", 404);
    return path.join(this.catalogDir(), "artifacts", pluginId, version, normalizedSha, "bundle.html");
  }

  async verifyFileManifest(manifestJson: string, signature: string): Promise<string> {
    const key = await this.resolveTrustedPublicKey();
    if (!key) throw new HubError("local_plugin_verifier_unavailable", 503);
    try {
      verifyLocalPluginProof(manifestJson, signature, key);
      return createHash("sha256").update(manifestJson, "utf8").digest("hex");
    } catch {
      throw new HubError("local_plugin_untrusted", 400);
    }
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
      assertAllowedOfficialCatalogUrl(entry.download.url, this.allowedOrigins);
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

  private async readVerifiedFile<Kind extends keyof VerifiedFileContents>(
    kind: Kind,
    filePath: string,
    publicKey: string,
    verify: (contents: Buffer) => VerifiedFileContents[Kind] | undefined,
  ): Promise<VerifiedFileContents[Kind] | undefined> {
    try {
      // Read and hash the exact envelope on every use. Filesystem timestamps and
      // size cannot attest to the signed bytes or the proof's manifest selector.
      const contents = await readFile(filePath);
      const key = JSON.stringify([kind, publicKey, createHash("sha256").update(contents).digest("hex")]);
      const cached = this.verifiedFiles.get(key);
      if (cached) {
        this.verifiedFiles.delete(key);
        this.verifiedFiles.set(key, cached);
        return cached.result as VerifiedFileContents[Kind];
      }
      const result = verify(contents);
      if (!result || contents.length > MAX_VERIFIED_FILE_BYTES) return result;
      this.verifiedFiles.set(key, { bytes: contents.length, result });
      this.verifiedFileBytes += contents.length;
      for (const [oldKey, entry] of this.verifiedFiles) {
        if (this.verifiedFiles.size <= MAX_VERIFIED_FILES && this.verifiedFileBytes <= MAX_VERIFIED_FILE_BYTES) break;
        this.verifiedFiles.delete(oldKey);
        this.verifiedFileBytes -= entry.bytes;
      }
      return result;
    } catch {
      return undefined;
    }
  }

  private async readVerifiedSnapshotFile(filePath: string, publicKey: string): Promise<VerifiedCatalogSnapshot | undefined> {
    return this.readVerifiedFile("snapshot", filePath, publicKey, raw => {
      const envelope = JSON.parse(raw.toString("utf8")) as Partial<PersistedSnapshotEnvelope>;
      if (
        envelope.schemaVersion !== 1
        || typeof envelope.rawJsonBase64 !== "string"
        || typeof envelope.signatureText !== "string"
      ) {
        return undefined;
      }
      const rawJson = Buffer.from(envelope.rawJsonBase64, "base64");
      const { catalog, keyIdHex } = this.verifyCatalogPayload(rawJson, envelope.signatureText, publicKey);
      if (envelope.catalogVersion !== undefined && envelope.catalogVersion !== catalog.catalogVersion) {
        return undefined;
      }
      const verifiedAt = typeof envelope.verifiedAt === "number" && Number.isFinite(envelope.verifiedAt) && envelope.verifiedAt >= 0
        ? Math.floor(envelope.verifiedAt)
        : 0;
      return {
        catalog,
        rawJson,
        signatureText: envelope.signatureText,
        keyIdHex,
        verifiedAt,
      };
    });
  }

  private async listSnapshotFilesDescending(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.snapshotsDir());
    } catch {
      return [];
    }
    return names
      .map((name) => ({ name, match: SNAPSHOT_FILE_PATTERN.exec(name) }))
      .filter((item): item is { name: string; match: RegExpExecArray } => Boolean(item.match))
      .sort((a, b) => Number(b.match[1]) - Number(a.match[1]) || b.name.localeCompare(a.name))
      .map((item) => item.name);
  }

  private async readVerifiedCachedCatalog(publicKey: string): Promise<VerifiedCatalogSnapshot | undefined> {
    // 1. Fast path: read the committed atomic current pointer and verify its single-file snapshot envelope.
    try {
      const pointer = JSON.parse(await readFile(this.currentPointerPath(), "utf8")) as Partial<PersistedCurrentPointer>;
      if (
        pointer.schemaVersion === 1
        && typeof pointer.snapshotFile === "string"
        && SNAPSHOT_FILE_PATTERN.test(pointer.snapshotFile)
      ) {
        const snapshot = await this.readVerifiedSnapshotFile(
          path.join(this.snapshotsDir(), pointer.snapshotFile),
          publicKey,
        );
        if (snapshot && (pointer.catalogVersion === undefined || snapshot.catalog.catalogVersion === pointer.catalogVersion)) {
          return snapshot;
        }
      }
    } catch {
      // Pointer missing or interrupted; recover from committed verified snapshots below.
    }

    // 2. Crash/interruption recovery: scan committed self-contained snapshot envelopes highest-version first.
    const files = await this.listSnapshotFilesDescending();
    for (const name of files) {
      const snapshot = await this.readVerifiedSnapshotFile(path.join(this.snapshotsDir(), name), publicKey);
      if (snapshot) return snapshot;
    }

    // 3. Upgrade fallback: legacy two-file layout if present and still cryptographically intact.
    try {
      const [rawJson, signatureText] = await Promise.all([
        readFile(this.legacyCachedCatalogPath()),
        readFile(this.legacyCachedSignaturePath(), "utf8"),
      ]);
      const { catalog, keyIdHex } = this.verifyCatalogPayload(rawJson, signatureText, publicKey);
      return { catalog, rawJson, signatureText, keyIdHex, verifiedAt: 0 };
    } catch {
      return undefined;
    }
  }

  /** Atomically persists a verified catalog + signature as a single self-contained envelope
   * before advancing `current.json`, so an interruption or ENOSPC never corrupts the last
   * verified cached catalog. */
  private async persistVerifiedCatalog(snapshot: VerifiedCatalogSnapshot): Promise<void> {
    const digestPrefix = createHash("sha256").update(snapshot.rawJson).digest("hex").slice(0, 16);
    const snapshotFile = `v${snapshot.catalog.catalogVersion}-${digestPrefix}.snapshot.json`;
    const envelope: PersistedSnapshotEnvelope = {
      schemaVersion: 1,
      catalogVersion: snapshot.catalog.catalogVersion,
      keyIdHex: snapshot.keyIdHex,
      verifiedAt: snapshot.verifiedAt,
      rawJsonBase64: snapshot.rawJson.toString("base64"),
      signatureText: snapshot.signatureText,
    };
    await writeFileAtomic(
      path.join(this.snapshotsDir(), snapshotFile),
      JSON.stringify(envelope),
      this.renameImpl,
    );
    const pointer: PersistedCurrentPointer = {
      schemaVersion: 1,
      snapshotFile,
      catalogVersion: snapshot.catalog.catalogVersion,
    };
    await writeFileAtomic(this.currentPointerPath(), JSON.stringify(pointer), this.renameImpl);
    await this.pruneRollingSnapshots(snapshotFile);
  }

  private async pruneRollingSnapshots(keepSnapshotFile: string): Promise<void> {
    try {
      const files = await this.listSnapshotFilesDescending();
      const kept = new Set<string>([keepSnapshotFile]);
      for (const name of files) {
        if (kept.size < MAX_ROLLING_SNAPSHOTS) kept.add(name);
      }
      for (const name of files) {
        if (!kept.has(name)) {
          await rm(path.join(this.snapshotsDir(), name), { force: true }).catch(() => undefined);
        }
      }
    } catch {
      // Ignore prune failures; committed snapshots remain valid.
    }
  }

  /** Persists an independent, minisign-verifiable catalog proof keyed by both artifact SHA-256
   * and full manifest digest, so neither rolling catalog updates nor same-artifact metadata
   * revisions (e.g. a display-name edit downloaded by another device) overwrite an earlier
   * installed device's proof. */
  private async persistArtifactProof(
    entry: OfficialPluginCatalogEntry,
    snapshot: VerifiedCatalogSnapshot,
  ): Promise<void> {
    const sha256 = entry.manifest.artifact.sha256.toLowerCase();
    const manifestSha256 = manifestDigestHex(entry.manifest);
    const proof: PersistedArtifactProof = {
      schemaVersion: 1,
      pluginId: entry.manifest.id,
      version: entry.manifest.version,
      sha256,
      manifestSha256,
      catalogVersion: snapshot.catalog.catalogVersion,
      rawJsonBase64: snapshot.rawJson.toString("base64"),
      signatureText: snapshot.signatureText,
    };
    await writeFileAtomic(
      this.proofFilePath(entry.manifest.id, entry.manifest.version, sha256, manifestSha256),
      JSON.stringify(proof),
      this.renameImpl,
    );
  }

  private async collectProofFiles(dir: string, out: string[]): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of entries) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        await this.collectProofFiles(full, out);
      } else if (item.isFile() && item.name.endsWith(".proof.json")) {
        out.push(full);
      }
    }
  }

  private async readVerifiedManifests(publicKey: string | undefined): Promise<PluginManifest[]> {
    if (!publicKey) return [];
    const seen = new Set<string>();
    const manifests: PluginManifest[] = [];
    const addManifest = (manifest: PluginManifest) => {
      // Deduplicate by full canonical manifest so same-artifact metadata revisions
      // (e.g. a renamed plugin title) never evict an already-installed manifest proof.
      const key = JSON.stringify(manifest);
      if (!seen.has(key) && manifests.length < MAX_VERIFIED_MANIFESTS_RESPONSE) {
        seen.add(key);
        manifests.push(manifest);
      }
    };

    // 1. Durable per-installed-artifact proofs ALWAYS take priority and are never evicted by catalog rolls.
    const proofFiles: string[] = [];
    await this.collectProofFiles(this.proofsDir(), proofFiles);
    proofFiles.sort();
    for (const filePath of proofFiles) {
      const manifest = await this.readVerifiedFile("proof", filePath, publicKey, raw => {
        const parsed = JSON.parse(raw.toString("utf8")) as Partial<PersistedArtifactProof>;
        if (
          parsed.schemaVersion !== 1
          || typeof parsed.pluginId !== "string"
          || typeof parsed.version !== "string"
          || typeof parsed.sha256 !== "string"
          || typeof parsed.rawJsonBase64 !== "string"
          || typeof parsed.signatureText !== "string"
        ) {
          return undefined;
        }
        const rawJson = Buffer.from(parsed.rawJsonBase64, "base64");
        const { catalog } = this.verifyCatalogPayload(rawJson, parsed.signatureText, publicKey);
        const expectedSha = parsed.sha256.toLowerCase();
        const expectedManifestSha = typeof parsed.manifestSha256 === "string"
          ? parsed.manifestSha256.toLowerCase()
          : undefined;
        const match = catalog.entries.find(
          (entry) =>
            entry.manifest.id === parsed.pluginId
            && entry.manifest.version === parsed.version
            && entry.manifest.artifact.sha256.toLowerCase() === expectedSha
            && (!expectedManifestSha || manifestDigestHex(entry.manifest) === expectedManifestSha),
        );
        return match?.manifest;
      });
      if (manifest) addManifest(manifest);
    }

    // 2. Rolling verified catalog snapshots fill remaining history entries.
    const snapshotFiles = (await this.listSnapshotFilesDescending()).slice(0, MAX_ROLLING_SNAPSHOTS);
    for (const name of snapshotFiles) {
      const snapshot = await this.readVerifiedSnapshotFile(path.join(this.snapshotsDir(), name), publicKey);
      if (!snapshot) continue;
      for (const entry of snapshot.catalog.entries) {
        addManifest(entry.manifest);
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
    const verifiedManifests = await this.readVerifiedManifests(params.publicKey);
    return {
      schemaVersion: OFFICIAL_PLUGIN_CATALOG_SCHEMA_VERSION,
      source: params.source,
      ...(params.snapshot ? {
        verifiedAt: params.snapshot.verifiedAt,
        catalogVersion: params.snapshot.catalog.catalogVersion,
        publishedAt: params.snapshot.catalog.publishedAt,
        entries: structuredClone(params.snapshot.catalog.entries),
      } : {
        catalogVersion: 0,
        entries: [],
      }),
      ...(verifiedManifests.length > 0 ? { verifiedManifests: structuredClone(verifiedManifests) } : {}),
      hostVersion,
      hostCapabilities: [...this.hostCapabilities],
      ...(params.refreshError ? { refreshError: params.refreshError } : {}),
    };
  }

  private async fetchAndVerifyRemote(publicKey: string): Promise<OfficialPluginCatalogResponse> {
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

      if (await this.resolveTrustedPublicKey() !== publicKey) {
        return await this.buildResponse({ source: "bundled", refreshError: "catalog_public_key_changed" });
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
      if (await this.resolveTrustedPublicKey() !== publicKey) {
        return await this.buildResponse({ source: "bundled", refreshError: "catalog_public_key_changed" });
      }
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

    if (this.inFlightRefresh?.publicKey === publicKey) return this.inFlightRefresh.work;
    const work = this.fetchAndVerifyRemote(publicKey).finally(() => {
      if (this.inFlightRefresh?.work === work) this.inFlightRefresh = undefined;
    });
    this.inFlightRefresh = { publicKey, work };
    return work;
  }

  private async resolveVerifiedCatalogEntry(
    pluginId: string,
    version: string,
    expectedSha256?: string,
    allowRemoteRefresh = true,
  ): Promise<{ entry: OfficialPluginCatalogEntry; snapshot: VerifiedCatalogSnapshot } | undefined> {
    const publicKey = await this.resolveTrustedPublicKey();
    if (!publicKey) return undefined;
    try {
      parseMinisignPublicKey(publicKey);
    } catch {
      return undefined;
    }
    const normalizedSha = expectedSha256?.toLowerCase();
    const matches = (entry: OfficialPluginCatalogEntry) =>
      entry.manifest.id === pluginId
      && entry.manifest.version === version
      && (!normalizedSha || entry.manifest.artifact.sha256.toLowerCase() === normalizedSha);

    const cached = await this.readVerifiedCachedCatalog(publicKey);
    const match = cached?.catalog.entries.find(matches);
    if (match && cached) return { entry: match, snapshot: cached };
    if (!allowRemoteRefresh) return undefined;

    await this.getCatalog({ refresh: true });
    const afterRefresh = await this.readVerifiedCachedCatalog(publicKey);
    const refreshedMatch = afterRefresh?.catalog.entries.find(matches);
    if (refreshedMatch && afterRefresh) return { entry: refreshedMatch, snapshot: afterRefresh };
    return undefined;
  }

  private async readVerifiedCachedArtifact(entry: OfficialPluginCatalogEntry): Promise<Buffer | undefined> {
    const expectedSha = entry.manifest.artifact.sha256.toLowerCase();
    const cachePath = this.cachedArtifactPath(entry.manifest.id, entry.manifest.version, expectedSha);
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
      if (actualSha !== expectedSha) return undefined;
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
    await writeFileAtomic(
      this.cachedArtifactPath(entry.manifest.id, entry.manifest.version, expectedSha),
      bytes,
      this.renameImpl,
    );
    return bytes;
  }

  /** Serves a verified official plugin artifact by exact `(pluginId, version)` and optional
   * digest (`expectedSha256`).
   *
   * Legacy compatibility: an unparameterized request for `tarobird.infinite-canvas@1.0.0`
   * ALWAYS prefers the pinned bundled artifact so older Apps pinning the original digest
   * are never broken by a same-version online catalog revision. Digest-addressed requests
   * (`?sha256=<hex>`) resolve the exact matching verified artifact and persist a durable
   * minisign proof independent of rolling catalog history. */
  async readArtifact(pluginId: string, version: string, expectedSha256?: string): Promise<Buffer> {
    let normalizedSha: string | undefined;
    if (expectedSha256 !== undefined) {
      normalizedSha = expectedSha256.trim().toLowerCase();
      if (!SHA256_HEX.test(normalizedSha)) {
        throw new HubError("invalid_sha256", 400);
      }
    }

    const isBundledCanvas = pluginId === "tarobird.infinite-canvas" && version === "1.0.0";
    if (isBundledCanvas && !normalizedSha) {
      // Preserve the legacy pinned endpoint for older Apps that do not pass `?sha256=`.
      return readCanvasArtifact(this.pluginArtifactsDir);
    }

    if (isBundledCanvas && normalizedSha) {
      try {
        const bundledBytes = await readCanvasArtifact(this.pluginArtifactsDir);
        const bundledSha = createHash("sha256").update(bundledBytes).digest("hex");
        if (bundledSha === normalizedSha) {
          return bundledBytes;
        }
      } catch {
        // Bundled local file missing or mismatched; fall through to verified remote catalog for this digest.
      }
    }

    const resolved = await this.resolveVerifiedCatalogEntry(pluginId, version, normalizedSha, true);
    if (!resolved) {
      throw new HubError("not_found", 404);
    }
    const { entry, snapshot } = resolved;

    const cached = await this.readVerifiedCachedArtifact(entry);
    if (cached) {
      await this.persistArtifactProof(entry, snapshot);
      return cached;
    }

    const inflightKey = `${entry.manifest.id}@${entry.manifest.version}@${entry.manifest.artifact.sha256.toLowerCase()}`;
    let pending = this.inFlightArtifacts.get(inflightKey);
    if (!pending) {
      pending = this.downloadVerifiedArtifact(entry).finally(() => {
        if (this.inFlightArtifacts.get(inflightKey) === pending) {
          this.inFlightArtifacts.delete(inflightKey);
        }
      });
      this.inFlightArtifacts.set(inflightKey, pending);
    }
    const bytes = await pending;
    await this.persistArtifactProof(entry, snapshot);
    return bytes;
  }
}
