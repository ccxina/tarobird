import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateOfficialPluginCompatibility,
  OFFICIAL_PLUGIN_CATALOG_CAPABILITY,
  officialPluginCatalogResponseSchema,
  officialPluginCatalogSchema,
  type OfficialPluginCatalog,
  type OfficialPluginCatalogEntry,
  type OfficialPluginCatalogResponse,
} from "../src/client-protocol/plugin-catalog.js";
import { LOCAL_PLUGIN_TRUSTED_PURPOSE } from "../src/client-protocol/local-plugin-package.js";
import { verifyLocalPluginProof } from "../src/hub/local-plugin-proof.js";
import { parseMinisignPublicKey, verifyMinisignSignature } from "../src/hub/minisign.js";
import { OfficialPluginCatalogService } from "../src/hub/official-plugin-catalog.js";
import { HubServer } from "../src/hub/server.js";
import {
  PluginRegistry,
  type PluginBundleStore,
  type PluginStorageAdapter,
} from "../client/src/plugin-registry.js";

const execFileAsync = promisify(execFile);

type TestMinisignKeypair = {
  keyId: Buffer;
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  encodedPublicKey: string;
  rawPublicKey: string;
};

function createTestMinisignKeypair(): TestMinisignKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  const keyId = randomBytes(8);
  const pubPayload = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, rawPub]).toString("base64");
  const rawPublicKey = `untrusted comment: test minisign public key\n${pubPayload}`;
  const encodedPublicKey = Buffer.from(`${rawPublicKey}\n`, "utf8").toString("base64");
  return { keyId, privateKey, encodedPublicKey, rawPublicKey };
}

function signMinisign(options: {
  data: Buffer;
  keypair: TestMinisignKeypair;
  trustedComment: string;
  algorithm?: "ED" | "Ed";
  format?: "tauri-b64" | "raw";
}): string {
  const alg = options.algorithm ?? "ED";
  const message = alg === "ED"
    ? createHash("blake2b512").update(options.data).digest()
    : options.data;
  const rawSig = cryptoSign(null, message, options.keypair.privateKey);
  const globalSig = cryptoSign(
    null,
    Buffer.concat([rawSig, Buffer.from(options.trustedComment, "utf8")]),
    options.keypair.privateKey,
  );
  const sigLine = Buffer.concat([Buffer.from(alg, "ascii"), options.keypair.keyId, rawSig]).toString("base64");
  const text = [
    "untrusted comment: test catalog signature",
    sigLine,
    `trusted comment: ${options.trustedComment}`,
    globalSig.toString("base64"),
  ].join("\n");
  return options.format === "raw"
    ? `${text}\n`
    : Buffer.from(`${text}\n`, "utf8").toString("base64");
}

function makeTestPluginEntry(options: {
  id: string;
  name: string;
  version: string;
  html: string;
  downloadUrl: string;
  compatibility?: OfficialPluginCatalogEntry["compatibility"];
  capabilities?: OfficialPluginCatalogEntry["manifest"]["capabilities"];
  domains?: string[];
  platforms?: OfficialPluginCatalogEntry["manifest"]["platforms"];
}): OfficialPluginCatalogEntry {
  const bytes = Buffer.from(options.html, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    manifest: {
      schemaVersion: 1,
      id: options.id,
      name: options.name,
      nameZh: options.name,
      version: options.version,
      description: `${options.name} plugin`,
      descriptionZh: `${options.name}插件`,
      icon: "sparkles",
      source: { repository: "cloveric/tarobird-plugins", commit: "abc1234" },
      artifact: { sha256, sizeBytes: bytes.byteLength },
      entry: `${options.id}-${options.version}.html`,
      platforms: options.platforms ?? ["desktop", "phone"],
      contributions: [
        { kind: "side-panel", id: "main", title: options.name, titleZh: options.name, icon: "sparkles" },
      ],
      domains: options.domains ?? [],
      capabilities: options.capabilities ?? ["theme.read"],
      requiresHost: false,
      official: true,
    },
    download: { url: options.downloadUrl },
    ...(options.compatibility ? { compatibility: options.compatibility } : {}),
  };
}

function createMemoryStorage(): PluginStorageAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
    keys: () => [...data.keys()],
  };
}

function createMemoryBundleStore(): PluginBundleStore & { bundles: Map<string, string> } {
  const bundles = new Map<string, string>();
  const kvData = new Map<string, string>();
  return {
    bundles,
    async getBundle(scopeId, pluginId, artifactHash) {
      const key = `${scopeId}\0${pluginId}`;
      return bundles.get(artifactHash === undefined ? key : `${key}\0${artifactHash.toLowerCase()}`) ?? null;
    },
    async putBundle(scopeId, pluginId, html, artifactHash) {
      bundles.set(`${scopeId}\0${pluginId}\0${artifactHash.toLowerCase()}`, html);
      return true;
    },
    async deleteBundle(scopeId, pluginId) {
      const key = `${scopeId}\0${pluginId}`;
      for (const candidate of [...bundles.keys()]) {
        if (candidate === key || candidate.startsWith(`${key}\0`)) bundles.delete(candidate);
      }
    },
    kv: {
      async get(s, p, k) { return kvData.get(`${s}\0${p}\0${k}`) ?? null; },
      async set(s, p, k, v) { kvData.set(`${s}\0${p}\0${k}`, v); },
      async remove(s, p, k) { kvData.delete(`${s}\0${p}\0${k}`); },
      async list(s, p) {
        const prefix = `${s}\0${p}\0`;
        const out: Record<string, string> = {};
        for (const [k, v] of kvData) if (k.startsWith(prefix)) out[k.slice(prefix.length)] = v;
        return out;
      },
      async clear(s, p) {
        const prefix = `${s}\0${p}\0`;
        for (const k of [...kvData.keys()]) if (k.startsWith(prefix)) kvData.delete(k);
      },
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

describe("minisign catalog signature verification", () => {
  it("verifies ED and Ed signatures in both Tauri base64 and raw minisign formats and enforces trusted comment binding", () => {
    const kp = createTestMinisignKeypair();
    const other = createTestMinisignKeypair();
    const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, catalogVersion: 3 }), "utf8");
    const comment = "catalog:official-v1\tcatalog_version:3\tfile:official-catalog.v1.json";

    expect(parseMinisignPublicKey(kp.encodedPublicKey).keyIdHex).toBe(kp.keyId.toString("hex"));
    expect(parseMinisignPublicKey(kp.rawPublicKey).keyIdHex).toBe(kp.keyId.toString("hex"));

    for (const algorithm of ["ED", "Ed"] as const) {
      for (const format of ["tauri-b64", "raw"] as const) {
        const sig = signMinisign({ data: payload, keypair: kp, trustedComment: comment, algorithm, format });
        const verified = verifyMinisignSignature({
          data: payload,
          encodedSignature: sig,
          encodedPublicKey: format === "raw" ? kp.rawPublicKey : kp.encodedPublicKey,
          requiredTrustedFields: { catalog: "official-v1", catalog_version: "3" },
        });
        expect(verified.algorithm).toBe(algorithm);
        expect(verified.keyIdHex).toBe(kp.keyId.toString("hex"));
      }
    }

    // Tampered payload fails cryptographic check.
    const validSig = signMinisign({ data: payload, keypair: kp, trustedComment: comment });
    expect(() => verifyMinisignSignature({
      data: Buffer.from(`${payload.toString("utf8")} `, "utf8"),
      encodedSignature: validSig,
      encodedPublicKey: kp.encodedPublicKey,
      requiredTrustedFields: { catalog: "official-v1", catalog_version: "3" },
    })).toThrow("catalog_signature_invalid");

    // Wrong signing key fails.
    expect(() => verifyMinisignSignature({
      data: payload,
      encodedSignature: validSig,
      encodedPublicKey: other.encodedPublicKey,
      requiredTrustedFields: { catalog: "official-v1", catalog_version: "3" },
    })).toThrow("catalog_signature_invalid");

    // Cross-artifact replay (desktop updater signature without catalog:official-v1) fails context check.
    const updaterSig = signMinisign({
      data: payload,
      keypair: kp,
      trustedComment: "timestamp:1700000000\tversion:1.7.0\tfile:TaroBird.dmg",
    });
    expect(() => verifyMinisignSignature({
      data: payload,
      encodedSignature: updaterSig,
      encodedPublicKey: kp.encodedPublicKey,
      requiredTrustedFields: { catalog: "official-v1", catalog_version: "3" },
    })).toThrow("catalog_signature_context_mismatch");

    // Duplicate catalog_version field in trusted comment is rejected.
    const dupSig = signMinisign({
      data: payload,
      keypair: kp,
      trustedComment: "catalog:official-v1\tcatalog_version:3\tcatalog_version:4",
    });
    expect(() => verifyMinisignSignature({
      data: payload,
      encodedSignature: dupSig,
      encodedPublicKey: kp.encodedPublicKey,
      requiredTrustedFields: { catalog: "official-v1", catalog_version: "3" },
    })).toThrow("catalog_signature_context_mismatch");
  });
});

describe("official catalog icon names", () => {
  it("keeps a catalog readable when an entry uses an icon name this build does not know", () => {
    const known = makeTestPluginEntry({ id: "test.weather", name: "Weather", version: "1.0.0", html: "<p>w</p>", downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/weather-v1.0.0/weather-1.0.0.html" });
    const future = makeTestPluginEntry({ id: "test.future", name: "Future", version: "1.0.0", html: "<p>f</p>", downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/future-v1.0.0/future-1.0.0.html" });
    const catalog = {
      schemaVersion: 1,
      catalogVersion: 3,
      publishedAt: "2026-12-05T00:00:00.000Z",
      repository: "cloveric/tarobird-plugins",
      entries: [
        { ...known, manifest: { ...known.manifest, icon: "weather", contributions: [{ ...known.manifest.contributions[0]!, icon: "weather" }] } },
        { ...future, manifest: { ...future.manifest, icon: "telescope", contributions: [{ ...future.manifest.contributions[0]!, icon: "telescope" }] } },
      ],
    };
    const parsed = officialPluginCatalogSchema.parse(catalog);
    expect(parsed.entries.map(entry => entry.manifest.icon)).toEqual(["weather", "telescope"]);
    expect(parsed.entries.map(entry => entry.manifest.contributions[0]!.icon)).toEqual(["weather", "telescope"]);
  });
});

describe("official plugin compatibility evaluation", () => {
  const baseEntry = makeTestPluginEntry({
    id: "tarobird.sample",
    name: "Sample",
    version: "1.0.0",
    html: "<!doctype html><html><body>sample</body></html>",
    downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/sample-v1.0.0/sample-1.0.0.html",
    platforms: ["desktop"],
    compatibility: {
      minClientVersion: "1.7.0",
      maxClientVersion: "1.9.0",
      minHostVersion: "1.7.0",
      maxHostVersion: "2.0.0",
      requiredHostCapabilities: [OFFICIAL_PLUGIN_CATALOG_CAPABILITY],
      platforms: ["desktop"],
      runtimes: ["electron", "web-chromium"],
    },
  });

  const compatibleContext = {
    clientVersion: "1.7.0",
    hostVersion: "1.7.0",
    hostCapabilities: [OFFICIAL_PLUGIN_CATALOG_CAPABILITY],
    platform: "desktop" as const,
    runtime: "web-chromium" as const,
    sandboxSupported: true,
  };

  it("accepts matching client, host, platform, capability, and runtime bounds and reports exact reasons on mismatch", () => {
    expect(evaluateOfficialPluginCompatibility(baseEntry, compatibleContext)).toEqual({
      compatible: true,
      reasons: [],
    });

    expect(evaluateOfficialPluginCompatibility(baseEntry, { ...compatibleContext, clientVersion: "1.6.9" })).toEqual({
      compatible: false,
      reasons: ["client_version_too_old"],
    });
    expect(evaluateOfficialPluginCompatibility(baseEntry, { ...compatibleContext, clientVersion: "2.0.0" })).toEqual({
      compatible: false,
      reasons: ["client_version_too_new"],
    });
    expect(evaluateOfficialPluginCompatibility(baseEntry, { ...compatibleContext, hostVersion: undefined })).toEqual({
      compatible: false,
      reasons: ["host_version_unknown"],
    });
    expect(evaluateOfficialPluginCompatibility(baseEntry, { ...compatibleContext, hostVersion: "1.6.0" })).toEqual({
      compatible: false,
      reasons: ["host_version_too_old"],
    });
    expect(evaluateOfficialPluginCompatibility(baseEntry, { ...compatibleContext, hostVersion: "2.1.0" })).toEqual({
      compatible: false,
      reasons: ["host_version_too_new"],
    });
    expect(evaluateOfficialPluginCompatibility(baseEntry, { ...compatibleContext, hostCapabilities: [] })).toEqual({
      compatible: false,
      reasons: ["host_capability_missing"],
    });
    expect(evaluateOfficialPluginCompatibility(baseEntry, { ...compatibleContext, platform: "phone" })).toEqual({
      compatible: false,
      reasons: ["platform_unsupported"],
    });
    expect(evaluateOfficialPluginCompatibility(baseEntry, { ...compatibleContext, runtime: "native-mobile" })).toEqual({
      compatible: false,
      reasons: ["runtime_unsupported"],
    });
  });
});

describe("OfficialPluginCatalogService & Hub endpoints", () => {
  it("verifies remote signed catalogs, prevents rollbacks/tampering, falls back offline, and enforces exact size+SHA-256 on artifacts", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "official-catalog-svc-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const kp = createTestMinisignKeypair();
    const updateConfigFile = path.join(dir, "update-config.json");
    await writeFile(updateConfigFile, JSON.stringify({
      plugins: { updater: { pubkey: kp.encodedPublicKey } },
    }), "utf8");

    const htmlV1 = "<!doctype html><html><body><h1>Weather v1.0.0</h1></body></html>";
    const htmlV2 = "<!doctype html><html><body><h1>Weather v1.1.0</h1></body></html>";
    const htmlV2SameLenTampered = "<!doctype html><html><body><h1>Weather X1.1.0</h1></body></html>";
    expect(Buffer.byteLength(htmlV2SameLenTampered)).toBe(Buffer.byteLength(htmlV2));

    let currentCatalogJson = Buffer.alloc(0);
    let currentSig = "";
    let servedV2Html = htmlV2;
    let offline = false;
    let redirectToEvil = false;

    const server = http.createServer((req, res) => {
      if (offline) {
        req.socket.destroy();
        return;
      }
      if (req.url === "/official-catalog.v1.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(currentCatalogJson);
        return;
      }
      if (req.url === "/official-catalog.v1.json.sig") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(currentSig);
        return;
      }
      if (req.url === "/weather-1.0.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(htmlV1);
        return;
      }
      if (req.url === "/weather-1.1.0.html") {
        if (redirectToEvil) {
          res.writeHead(302, { Location: "https://evil.example.test/weather-1.1.0.html" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(servedV2Html);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const addr = server.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;

    const setSignedCatalog = (catalogVersion: number, entries: OfficialPluginCatalogEntry[], badSig = false) => {
      const cat: OfficialPluginCatalog = {
        schemaVersion: 1,
        catalogVersion,
        publishedAt: "2026-12-02T12:00:00Z",
        repository: "cloveric/tarobird-plugins",
        entries,
      };
      currentCatalogJson = Buffer.from(JSON.stringify(cat, null, 2), "utf8");
      const comment = `catalog:official-v1\tcatalog_version:${catalogVersion}\tfile:official-catalog.v1.json`;
      currentSig = badSig
        ? signMinisign({ data: Buffer.from("tampered", "utf8"), keypair: kp, trustedComment: comment })
        : signMinisign({ data: currentCatalogJson, keypair: kp, trustedComment: comment });
    };

    const entryV1 = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather",
      version: "1.0.0",
      html: htmlV1,
      downloadUrl: `${origin}/weather-1.0.0.html`,
    });
    const entryV2 = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather",
      version: "1.1.0",
      html: htmlV2,
      downloadUrl: `${origin}/weather-1.1.0.html`,
    });

    const service = new OfficialPluginCatalogService({
      stateDir: path.join(dir, "state"),
      pluginArtifactsDir: path.join(dir, "bundled"),
      hostCapabilities: [OFFICIAL_PLUGIN_CATALOG_CAPABILITY],
      options: {
        updateConfigFile,
        catalogUrl: `${origin}/official-catalog.v1.json`,
        signatureUrl: `${origin}/official-catalog.v1.json.sig`,
        allowedOrigins: [origin],
        hostVersion: "1.7.0",
      },
    });

    // 1. Fetch verified v1 catalog using desktop update-config.json pubkey.
    setSignedCatalog(1, [entryV1]);
    const r1 = await service.getCatalog({ refresh: true });
    expect(r1.source).toBe("remote");
    expect(r1.catalogVersion).toBe(1);
    expect(r1.entries.map((e) => `${e.manifest.id}@${e.manifest.version}`)).toEqual(["tarobird.weather@1.0.0"]);

    // 2. Download verified v1 artifact.
    const bytesV1 = await service.readArtifact("tarobird.weather", "1.0.0");
    expect(bytesV1.toString("utf8")).toBe(htmlV1);

    // 3. Advance to catalog v2 -> verifiedManifests retains both v2 and historical v1!
    setSignedCatalog(2, [entryV2]);
    const r2 = await service.getCatalog({ refresh: true });
    expect(r2.source).toBe("remote");
    expect(r2.catalogVersion).toBe(2);
    expect(r2.verifiedManifests?.map((m) => `${m.id}@${m.version}`).sort()).toEqual([
      "tarobird.weather@1.0.0",
      "tarobird.weather@1.1.0",
    ]);

    // 4. Anti-rollback: validly signed v1 served after v2 is rejected, keeping cached v2.
    setSignedCatalog(1, [entryV1]);
    const rollback = await service.getCatalog({ refresh: true });
    expect(rollback.source).toBe("cached");
    expect(rollback.catalogVersion).toBe(2);
    expect(rollback.refreshError).toBe("catalog_rollback_rejected");

    // 5. Invalid signature rejected safely, keeping cached v2.
    setSignedCatalog(3, [entryV2], true);
    const badSig = await service.getCatalog({ refresh: true });
    expect(badSig.source).toBe("cached");
    expect(badSig.catalogVersion).toBe(2);
    expect(badSig.refreshError).toBe("catalog_signature_invalid");

    // 6. Disallowed redirect on artifact download fails closed.
    redirectToEvil = true;
    await expect(service.readArtifact("tarobird.weather", "1.1.0")).rejects.toThrow("catalog_origin_not_allowed");
    redirectToEvil = false;

    // 7. Size mismatch and same-length SHA-256 mismatch on artifact download both fail closed.
    servedV2Html = `${htmlV2}<!-- extra -->`;
    await expect(service.readArtifact("tarobird.weather", "1.1.0")).rejects.toThrow("plugin_size_mismatch");
    servedV2Html = htmlV2SameLenTampered;
    await expect(service.readArtifact("tarobird.weather", "1.1.0")).rejects.toThrow("plugin_hash_mismatch");

    // 8. Valid v2 download succeeds.
    servedV2Html = htmlV2;
    const bytesV2 = await service.readArtifact("tarobird.weather", "1.1.0");
    expect(bytesV2.toString("utf8")).toBe(htmlV2);

    // 9. Offline fallback returns verified disk cache.
    offline = true;
    const offlineRes = await service.getCatalog({ refresh: true });
    expect(offlineRes.source).toBe("cached");
    expect(offlineRes.catalogVersion).toBe(2);
    expect(offlineRes.refreshError).toBe("catalog_unreachable");

    // 10. Tampered on-disk catalog fails closed cleanly to bundled (never trusts unverified disk JSON).
    const snapshotsDir = path.join(dir, "state", "official-plugin-catalog", "snapshots");
    const snapNames = await (await import("node:fs/promises")).readdir(snapshotsDir);
    for (const snap of snapNames) {
      const p = path.join(snapshotsDir, snap);
      await writeFile(p, `${await readFile(p, "utf8")}corrupt`, "utf8");
    }
    const tamperedDisk = await service.getCatalog({ refresh: true });
    expect(tamperedDisk.source).toBe("bundled");
    expect(tamperedDisk.entries).toEqual([]);
  });

  it("recovers the last verified catalog across ENOSPC commit failures, retains installed proofs past 21+ catalog rolls, and keeps legacy Canvas 1.0.0 pinned", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "official-catalog-resilience-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const kp = createTestMinisignKeypair();
    const htmlV1 = "<!doctype html><html><body>Weather V1 Durable</body></html>";
    const htmlV2 = "<!doctype html><html><body>Weather V2 Newer</body></html>";
    const canvasRevHtml = "<!doctype html><html><body>Canvas 1.0.0 remote revision</body></html>";
    const canvasRevSha = createHash("sha256").update(canvasRevHtml, "utf8").digest("hex");

    // Prepare a real pinned Infinite Canvas 1.0.0 local artifact fixture matching client/src/infinite-canvas-artifact.json.
    const canvasPinnedMeta = JSON.parse(await readFile(path.resolve("client/src/infinite-canvas-artifact.json"), "utf8")) as {
      sha256: string;
      size: number;
    };
    const bundledArtifactsDir = path.join(dir, "bundled-plugins");
    const realDistCanvas = path.resolve("dist/plugins/tarobird.infinite-canvas/1.0.0/bundle.html");
    const hasRealDistCanvas = await readFile(realDistCanvas).then((buf) => (
      buf.byteLength === canvasPinnedMeta.size && createHash("sha256").update(buf).digest("hex") === canvasPinnedMeta.sha256
    )).catch(() => false);

    let currentCatalogJson = Buffer.alloc(0);
    let currentSig = "";
    let offline = false;

    const server = http.createServer((req, res) => {
      if (offline) { req.socket.destroy(); return; }
      if (req.url === "/official-catalog.v1.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(currentCatalogJson);
        return;
      }
      if (req.url === "/official-catalog.v1.json.sig") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(currentSig);
        return;
      }
      if (req.url === "/weather-1.0.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(htmlV1);
        return;
      }
      if (req.url === "/weather-1.1.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(htmlV2);
        return;
      }
      if (req.url === "/canvas-rev-1.0.0.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(canvasRevHtml);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const setSigned = (catalogVersion: number, entries: OfficialPluginCatalogEntry[]) => {
      const cat: OfficialPluginCatalog = {
        schemaVersion: 1,
        catalogVersion,
        publishedAt: "2026-12-02T12:00:00Z",
        repository: "cloveric/tarobird-plugins",
        entries,
      };
      currentCatalogJson = Buffer.from(JSON.stringify(cat, null, 2), "utf8");
      const comment = `catalog:official-v1\tcatalog_version:${catalogVersion}\tfile:official-catalog.v1.json`;
      currentSig = signMinisign({ data: currentCatalogJson, keypair: kp, trustedComment: comment });
    };

    const weatherV1 = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather",
      version: "1.0.0",
      html: htmlV1,
      downloadUrl: `${origin}/weather-1.0.0.html`,
    });
    const weatherV2 = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather",
      version: "1.1.0",
      html: htmlV2,
      downloadUrl: `${origin}/weather-1.1.0.html`,
    });
    const canvasRevEntry = makeTestPluginEntry({
      id: "tarobird.infinite-canvas",
      name: "Infinite Canvas",
      version: "1.0.0",
      html: canvasRevHtml,
      downloadUrl: `${origin}/canvas-rev-1.0.0.html`,
    });

    const stateDir = path.join(dir, "state");
    const fsPromises = await import("node:fs/promises");
    let failRenameOnce: ((oldPath: string, newPath: string) => boolean) | undefined;

    const updateConfigFile = path.join(dir, "update-config.json");
    const useKey = (pubkey: string) => writeFile(updateConfigFile, JSON.stringify({ plugins: { updater: { pubkey } } }));
    await useKey(kp.encodedPublicKey);
    const makeService = () => new OfficialPluginCatalogService({
      stateDir,
      pluginArtifactsDir: hasRealDistCanvas ? path.resolve("dist/plugins") : bundledArtifactsDir,
      hostCapabilities: [OFFICIAL_PLUGIN_CATALOG_CAPABILITY],
      options: {
        updateConfigFile,
        catalogUrl: `${origin}/official-catalog.v1.json`,
        signatureUrl: `${origin}/official-catalog.v1.json.sig`,
        allowedOrigins: [origin],
        hostVersion: "1.7.0",
        renameImpl: async (oldPath, newPath) => {
          if (failRenameOnce?.(oldPath, newPath)) {
            failRenameOnce = undefined;
            const err = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
            throw err;
          }
          await fsPromises.rename(oldPath, newPath);
        },
      },
    });

    const svc = makeService();
    // 1. Commit v1 and serve weather v1 artifact (persists durable proof independent of snapshot window).
    setSigned(1, [weatherV1]);
    expect((await svc.getCatalog({ refresh: true })).catalogVersion).toBe(1);
    const servedV1 = await svc.readArtifact("tarobird.weather", "1.0.0", weatherV1.manifest.artifact.sha256);
    expect(servedV1.toString("utf8")).toBe(htmlV1);

    // 2. Simulate ENOSPC when committing v2 snapshot file AND when advancing current.json -> restart offline MUST still recover v1!
    setSigned(2, [weatherV2]);
    failRenameOnce = (_old, next) => next.endsWith(".snapshot.json");
    const enospcSnap = await svc.getCatalog({ refresh: true });
    expect(enospcSnap.source).toBe("cached");
    expect(enospcSnap.catalogVersion).toBe(1);

    offline = true;
    const restartedAfterSnapFail = makeService();
    const recoveredV1 = await restartedAfterSnapFail.getCatalog({ refresh: true });
    expect(recoveredV1.source).toBe("cached");
    expect(recoveredV1.catalogVersion).toBe(1);
    offline = false;

    // Also test ENOSPC specifically on current.json pointer rename (after v2 snapshot already committed atomically).
    failRenameOnce = (_old, next) => next.endsWith("current.json");
    const enospcPtr = await svc.getCatalog({ refresh: true });
    expect(enospcPtr.source).toBe("cached");
    expect(enospcPtr.catalogVersion).toBe(1);

    // 3. Roll through 24 subsequent catalog versions (v2..v25, exceeding the 20-snapshot window!) without ever updating weather v1.
    for (let v = 2; v <= 25; v++) {
      setSigned(v, [weatherV2, canvasRevEntry]);
      const res = await svc.getCatalog({ refresh: true });
      expect(res.source).toBe("remote");
      expect(res.catalogVersion).toBe(v);
    }

    const verification = vi.spyOn(svc as unknown as { verifyCatalogPayload(...args: unknown[]): unknown }, "verifyCatalogPayload");
    expect((await svc.getCatalog({ refresh: false })).catalogVersion).toBe(25);
    verification.mockClear();
    const warm = await svc.getCatalog({ refresh: false });
    expect(warm.catalogVersion).toBe(25);
    expect(warm.verifiedManifests).toContainEqual(weatherV1.manifest);
    expect(verification).not.toHaveBeenCalled();
    verification.mockRestore();

    const originalManifest = warm.verifiedManifests!.find(m => m.id === "tarobird.weather" && m.version === "1.0.0")!;
    originalManifest.name = "Modified caller copy";
    expect((await svc.getCatalog({ refresh: false })).verifiedManifests).toContainEqual(weatherV1.manifest);

    // A replacement of the same size and mtime cannot reuse verification.
    const proofDir = path.join(stateDir, "official-plugin-catalog", "proofs", "tarobird.weather", "1.0.0");
    const [proofName] = await fsPromises.readdir(proofDir);
    const proofPath = path.join(proofDir, proofName!);
    const intact = await readFile(proofPath, "utf8");
    const timing = await fsPromises.stat(proofPath);
    const proof = JSON.parse(intact);
    const signature = proof.signatureText as string;
    const corruptSignature = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    const changed = intact.replace(JSON.stringify(signature), JSON.stringify(corruptSignature));
    expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(intact));
    await writeFile(proofPath, changed);
    await fsPromises.utimes(proofPath, timing.atime, timing.mtime);
    expect((await svc.getCatalog({ refresh: false })).verifiedManifests).not.toContainEqual(weatherV1.manifest);
    await writeFile(proofPath, intact);

    await useKey(createTestMinisignKeypair().encodedPublicKey);
    expect(await svc.getCatalog({ refresh: false })).toMatchObject({ source: "bundled", catalogVersion: 0, entries: [] });
    expect((await svc.getCatalog({ refresh: false })).verifiedManifests).toBeUndefined();
    await useKey(kp.encodedPublicKey);
    expect((await svc.getCatalog({ refresh: false })).verifiedManifests).toContainEqual(weatherV1.manifest);


    // Go offline and start a brand-new service instance -> durable proof STILL certifies weather v1.0.0!
    offline = true;
    const restartedAfter25 = makeService();
    const after25 = await restartedAfter25.getCatalog({ refresh: true });
    expect(after25.source).toBe("cached");
    expect(after25.catalogVersion).toBe(25);
    expect(after25.verifiedManifests?.some((m) => m.id === "tarobird.weather" && m.version === "1.0.0")).toBe(true);
    offline = false;

    // 4. Same-artifact metadata rename (same id, version, HTML, sha256, capabilities — only display name changed):
    //    Device B downloading the renamed v1.0.0 MUST NOT overwrite Device A's durable proof or evict Device A's manifest!
    const weatherV1Renamed = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather Renamed",
      version: "1.0.0",
      html: htmlV1,
      downloadUrl: `${origin}/weather-1.0.0.html`,
    });
    setSigned(26, [weatherV1Renamed]);
    const afterRename = await svc.getCatalog({ refresh: true });
    expect(afterRename.catalogVersion).toBe(26);
    // Simulate a second device downloading the same artifact under catalog v26 (with renamed manifest).
    const servedV1DeviceB = await svc.readArtifact("tarobird.weather", "1.0.0", weatherV1Renamed.manifest.artifact.sha256);
    expect(servedV1DeviceB.toString("utf8")).toBe(htmlV1);

    // Go offline and restart -> BOTH Device A's original manifest ("Weather") AND Device B's ("Weather Renamed") are certified!
    offline = true;
    const restartedAfterRename = makeService();
    const renamedOffline = await restartedAfterRename.getCatalog({ refresh: true });
    const weatherV1Names = (renamedOffline.verifiedManifests ?? [])
      .filter((m) => m.id === "tarobird.weather" && m.version === "1.0.0")
      .map((m) => m.name)
      .sort();
    expect(weatherV1Names).toEqual(["Weather", "Weather Renamed"]);
    offline = false;

    // 5. Same-version Canvas 1.0.0 revision in remote catalog NEVER hijacks legacy unparameterized URL, while digest-addressed URL serves the revision!
    setSigned(27, [weatherV2, canvasRevEntry]);
    expect((await svc.getCatalog({ refresh: true })).catalogVersion).toBe(27);
    const revBytes = await svc.readArtifact("tarobird.infinite-canvas", "1.0.0", canvasRevSha);
    expect(revBytes.toString("utf8")).toBe(canvasRevHtml);
    if (hasRealDistCanvas) {
      const legacyBytes = await svc.readArtifact("tarobird.infinite-canvas", "1.0.0");
      expect(legacyBytes.byteLength).toBe(canvasPinnedMeta.size);
      expect(createHash("sha256").update(legacyBytes).digest("hex")).toBe(canvasPinnedMeta.sha256);
    }
  });

  it("gates Hub /api/plugins/official-catalog and /api/plugins/artifacts/:id/:version/bundle.html behind owner auth", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "official-catalog-hub-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const hub = await HubServer.start({ stateDir: dir });
    cleanups.push(() => hub.close());

    const unauth = await fetch(`${hub.url}/api/plugins/official-catalog`);
    expect(unauth.status).toBe(401);

    const unauthFile = await fetch(`${hub.url}/api/plugins/local-file-proof`, { method: "POST", body: "{}" });
    expect(unauthFile.status).toBe(401);

    const unauthArtifact = await fetch(`${hub.url}/api/plugins/artifacts/tarobird.weather/1.0.0/bundle.html`);
    expect(unauthArtifact.status).toBe(401);
  });
});

describe("PluginRegistry verified remote discovery, opt-in updates, and fail-closed admission", () => {
  it("never auto-installs or auto-updates, enforces compatibility, preserves disabled state on update, and rejects unverified localStorage forgery", async () => {
    const htmlV1 = "<!doctype html><html><body>Weather 1.0.0</body></html>";
    const htmlV2 = "<!doctype html><html><body>Weather 1.1.0</body></html>";
    const entryV1 = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather",
      version: "1.0.0",
      html: htmlV1,
      downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/weather-v1.0.0/weather-1.0.0.html",
      compatibility: { minClientVersion: "1.7.0", minHostVersion: "1.7.0", runtimes: ["web-chromium"] },
    });
    const entryV2 = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather",
      version: "1.1.0",
      html: htmlV2,
      downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/weather-v1.1.0/weather-1.1.0.html",
      compatibility: { minClientVersion: "1.7.0", minHostVersion: "1.7.0", runtimes: ["web-chromium"] },
    });
    // A later App can recognize these glyphs after finding the same signed manifest on disk.
    entryV2.manifest.icon = "telescope";
    entryV2.manifest.contributions[0]!.icon = "night-sky";
    const incompatibleEntry = makeTestPluginEntry({
      id: "tarobird.future",
      name: "Future Only",
      version: "2.0.0",
      html: "<!doctype html><html><body>Future</body></html>",
      downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/future-v2.0.0/future-2.0.0.html",
      compatibility: { minClientVersion: "99.0.0", runtimes: ["web-chromium"] },
    });

    const storage = createMemoryStorage();
    const bundleStore = createMemoryBundleStore();
    const registry = new PluginRegistry({ storage, bundleStore, scopeId: "test-scope" });
    const ctx = { clientVersion: "1.7.0", hostVersion: "1.7.0", runtime: "web-chromium" as const, sandboxSupported: true };

    const respV1: OfficialPluginCatalogResponse = {
      schemaVersion: 1,
      source: "remote",
      catalogVersion: 1,
      publishedAt: "2026-12-02T12:00:00Z",
      verifiedAt: Date.now(),
      hostVersion: "1.7.0",
      hostCapabilities: [OFFICIAL_PLUGIN_CATALOG_CAPABILITY],
      entries: [entryV1, incompatibleEntry],
      verifiedManifests: [entryV1.manifest, incompatibleEntry.manifest],
    };
    registry.applyOfficialCatalogResponse(respV1);

    // Discovery does NOT auto-install, filters out incompatible entries, and blocks direct install of incompatible entries.
    expect(registry.getPlugin("tarobird.weather")).toBeUndefined();
    expect(registry.catalogForPlatform("desktop", ctx).map((e) => e.manifest.id)).toContain("tarobird.weather");
    expect(registry.catalogForPlatform("desktop", ctx).map((e) => e.manifest.id)).not.toContain("tarobird.future");
    expect(registry.incompatibleOfficialCatalog("desktop", ctx).map((e) => e.entry.manifest.id)).toEqual(["tarobird.future"]);
    await expect(registry.install(
      { manifest: incompatibleEntry.manifest, compatibility: incompatibleEntry.compatibility, remoteCatalog: true },
      { compatibilityContext: ctx, loadArtifact: async () => "<!doctype html><html><body>Future</body></html>" },
    )).rejects.toThrow("plugin_incompatible");

    // Explicit user install succeeds and admits verified execution.
    const weatherCatalogEntry = registry.catalogForPlatform("desktop", ctx).find((e) => e.manifest.id === "tarobird.weather")!;
    const installedV1 = await registry.install(weatherCatalogEntry, {
      compatibilityContext: ctx,
      loadArtifact: async () => htmlV1,
    });
    expect(installedV1.manifest.version).toBe("1.0.0");
    expect(registry.isVerifiedOfficialRecord(installedV1)).toBe(true);
    expect(registry.isVerifiedOfficialCanvas(installedV1)).toBe(false);

    // Disable plugin, then receive catalog v2 -> plugin is NOT auto-updated and NOT auto-enabled!
    registry.setEnabled("tarobird.weather", false);
    const respV2: OfficialPluginCatalogResponse = {
      ...respV1,
      catalogVersion: 2,
      entries: [entryV2],
      verifiedManifests: [entryV1.manifest, entryV2.manifest],
    };
    registry.applyOfficialCatalogResponse(respV2);
    expect(registry.getPlugin("tarobird.weather")?.manifest.version).toBe("1.0.0");
    expect(registry.getPlugin("tarobird.weather")?.enabled).toBe(false);
    expect(registry.hasUpdate("tarobird.weather", "desktop", ctx)?.manifest.version).toBe("1.1.0");

    // Re-enabling v1.0.0 BEFORE updating keeps v1.0.0 runnable via Hub-verified history!
    registry.setEnabled("tarobird.weather", true);
    expect(registry.isVerifiedOfficialRecord(registry.getPlugin("tarobird.weather")!)).toBe(true);
    registry.setEnabled("tarobird.weather", false);

    // Failed update (hash mismatch) leaves v1.0.0 completely intact.
    const updateEntry = registry.hasUpdate("tarobird.weather", "desktop", ctx)!;
    await expect(registry.install(updateEntry, {
      compatibilityContext: ctx,
      loadArtifact: async () => "<!doctype html><html><body>Tampered!!!</body></html>",
    })).rejects.toThrow("plugin_size_mismatch");
    expect(registry.getPlugin("tarobird.weather")?.manifest.version).toBe("1.0.0");

    // Valid explicit update upgrades to v1.1.0 while preserving enabled=false!
    const updated = await registry.install(updateEntry, {
      compatibilityContext: ctx,
      loadArtifact: async () => htmlV2,
    });
    expect(updated.manifest.version).toBe("1.1.0");
    expect(updated.enabled).toBe(false);

    // A fresh registry loading ONLY from localStorage (without Hub verification) must NOT admit unverified remote entries for execution or install!
    const unverifiedReload = new PluginRegistry({ storage, bundleStore, scopeId: "test-scope" });
    unverifiedReload.setEnabled("tarobird.weather", true);
    // Wait for async hydration from IDB.
    await new Promise((r) => setTimeout(r, 20));
    expect(unverifiedReload.isVerifiedOfficialRecord(unverifiedReload.getPlugin("tarobird.weather")!)).toBe(false);
    await expect(unverifiedReload.install(updateEntry, {
      compatibilityContext: ctx,
      loadArtifact: async () => htmlV2,
    })).rejects.toThrow("plugin_catalog_unverified");

    // Once Hub verifies the catalog in the new session, the installed official plugin becomes admitted cleanly.
    expect(unverifiedReload.getPlugin("tarobird.weather")?.manifest.icon).toBe("telescope");
    expect(unverifiedReload.getPlugin("tarobird.weather")?.manifest.contributions[0]?.icon).toBe("night-sky");
    unverifiedReload.applyOfficialCatalogResponse(respV2);
    expect(unverifiedReload.isVerifiedOfficialRecord(unverifiedReload.getPlugin("tarobird.weather")!)).toBe(true);

    // Tampered IDB bundle fails closed on hydration!
    bundleStore.bundles.set(
      `test-scope\0tarobird.weather\0${entryV2.manifest.artifact.sha256.toLowerCase()}`,
      "<!doctype html><html><body>TAMPERED IN IDB</body></html>",
    );
    const tamperedHydration = new PluginRegistry({ storage, bundleStore, scopeId: "test-scope" });
    await new Promise((r) => setTimeout(r, 20));
    expect(tamperedHydration.getPlugin("tarobird.weather")?.bundleHtml).toBe("");
    expect(tamperedHydration.isVerifiedOfficialRecord(tamperedHydration.getPlugin("tarobird.weather")!)).toBe(false);
  });

  it("preserves committed v1 artifact and grants when v2 metadata save throws QuotaExceededError, and verifies inline official HTML before admitting or migrating", async () => {
    const htmlV1 = "<!doctype html><html><body>Weather Commit V1</body></html>";
    const htmlV2 = "<!doctype html><html><body>Weather Commit V2</body></html>";
    const entryV1 = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather",
      version: "1.0.0",
      html: htmlV1,
      downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/weather-v1.0.0/weather-1.0.0.html",
      capabilities: ["theme.read", "network.domains"],
      domains: ["api.open-meteo.com"],
      compatibility: { minClientVersion: "1.7.0", minHostVersion: "1.7.0", runtimes: ["web-chromium"] },
    });
    const entryV2 = makeTestPluginEntry({
      id: "tarobird.weather",
      name: "Weather",
      version: "1.1.0",
      html: htmlV2,
      downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/weather-v1.1.0/weather-1.1.0.html",
      capabilities: ["theme.read", "network.domains", "clipboard.write"],
      domains: ["api.open-meteo.com"],
      compatibility: { minClientVersion: "1.7.0", minHostVersion: "1.7.0", runtimes: ["web-chromium"] },
    });
    const ctx = { clientVersion: "1.7.0", hostVersion: "1.7.0", runtime: "web-chromium" as const, sandboxSupported: true };
    const storage = createMemoryStorage();
    const bundleStore = createMemoryBundleStore();
    const registry = new PluginRegistry({ storage, bundleStore, scopeId: "quota-scope" });

    const respV1: OfficialPluginCatalogResponse = {
      schemaVersion: 1,
      source: "remote",
      catalogVersion: 1,
      publishedAt: "2026-12-02T12:00:00Z",
      verifiedAt: Date.now(),
      hostVersion: "1.7.0",
      hostCapabilities: [OFFICIAL_PLUGIN_CATALOG_CAPABILITY],
      entries: [entryV1],
      verifiedManifests: [entryV1.manifest],
    };
    registry.applyOfficialCatalogResponse(respV1);
    const v1Entry = registry.catalogForPlatform("desktop", ctx).find((e) => e.manifest.id === "tarobird.weather")!;
    await registry.install(v1Entry, {
      compatibilityContext: ctx,
      grantedCapabilities: ["theme.read", "network.domains"],
      grantedDomains: ["api.open-meteo.com"],
      loadArtifact: async () => htmlV1,
    });

    const respV2: OfficialPluginCatalogResponse = {
      ...respV1,
      catalogVersion: 2,
      entries: [entryV2],
      verifiedManifests: [entryV1.manifest, entryV2.manifest],
    };
    registry.applyOfficialCatalogResponse(respV2);
    const updateEntry = registry.hasUpdate("tarobird.weather", "desktop", ctx)!;

    // Simulate QuotaExceededError during v2 metadata save.
    const origSetItem = storage.setItem;
    storage.setItem = () => { throw new DOMException("Quota exceeded", "QuotaExceededError"); };
    await expect(registry.install(updateEntry, {
      compatibilityContext: ctx,
      grantedCapabilities: entryV2.manifest.capabilities,
      grantedDomains: entryV2.manifest.domains,
      loadArtifact: async () => htmlV2,
    })).rejects.toThrow("Quota exceeded");
    storage.setItem = origSetItem;

    // Reload fresh registry -> committed v1 bytes, grants, and verified admission remain intact!
    const reloaded = new PluginRegistry({ storage, bundleStore, scopeId: "quota-scope" });
    reloaded.applyOfficialCatalogResponse(respV2);
    await new Promise((r) => setTimeout(r, 30));
    const rec = reloaded.getPlugin("tarobird.weather")!;
    expect(rec.manifest.version).toBe("1.0.0");
    expect(rec.bundleHtml).toBe(htmlV1);
    expect(rec.grantedCapabilities).toEqual(["theme.read", "network.domains"]);
    expect(rec.grantedDomains).toEqual(["api.open-meteo.com"]);
    expect(reloaded.isVerifiedOfficialRecord(rec)).toBe(true);

    // Inline-stored official HTML with tampered bytes MUST NOT be admitted or migrated to IDB!
    const inlineTamperStorage = createMemoryStorage();
    const inlineTamperBundles = createMemoryBundleStore();
    inlineTamperStorage.setItem("tarobird.plugins.v1.inline-scope", JSON.stringify({
      allowThirdParty: false,
      developerMode: false,
      installed: {
        "tarobird.weather": {
          manifest: entryV1.manifest,
          bundleHtml: "<!doctype html><html><body>TAMPERED INLINE!</body></html>",
          enabled: true,
          installedAt: 1000,
          sourceKind: "official",
          grantedCapabilities: ["theme.read"],
          grantedDomains: [],
        },
      },
    }));
    const inlineTampered = new PluginRegistry({ storage: inlineTamperStorage, bundleStore: inlineTamperBundles, scopeId: "inline-scope" });
    inlineTampered.applyOfficialCatalogResponse(respV1);
    await new Promise((r) => setTimeout(r, 30));
    expect(inlineTampered.getPlugin("tarobird.weather")?.bundleHtml).toBe("");
    expect(inlineTampered.isVerifiedOfficialRecord(inlineTampered.getPlugin("tarobird.weather")!)).toBe(false);
    expect(inlineTamperBundles.bundles.size).toBe(0);

    // Valid inline-stored official HTML IS verified, migrated to digest-keyed IDB, and admitted!
    const inlineValidStorage = createMemoryStorage();
    const inlineValidBundles = createMemoryBundleStore();
    inlineValidStorage.setItem("tarobird.plugins.v1.inline-ok", JSON.stringify({
      allowThirdParty: false,
      developerMode: false,
      installed: {
        "tarobird.weather": {
          manifest: entryV1.manifest,
          bundleHtml: htmlV1,
          enabled: true,
          installedAt: 1000,
          sourceKind: "official",
          grantedCapabilities: ["theme.read"],
          grantedDomains: [],
        },
      },
    }));
    const inlineValid = new PluginRegistry({ storage: inlineValidStorage, bundleStore: inlineValidBundles, scopeId: "inline-ok" });
    inlineValid.applyOfficialCatalogResponse(respV1);
    await new Promise((r) => setTimeout(r, 30));
    expect(inlineValid.getPlugin("tarobird.weather")?.bundleHtml).toBe(htmlV1);
    expect(inlineValid.isVerifiedOfficialRecord(inlineValid.getPlugin("tarobird.weather")!)).toBe(true);
    expect(inlineValidBundles.bundles.get(`inline-ok\0tarobird.weather\0${entryV1.manifest.artifact.sha256}`)).toBe(htmlV1);
  });
});

describe("scripts/official-plugin-catalog.mjs CLI", () => {
  it("keeps local WebAssembly plugins out of the shared v1 catalog before signing", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "catalog-v1-capability-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sample = makeTestPluginEntry({
      id: "test.regular", name: "Regular", version: "1.0.0", html: "<p>OK</p>",
      downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/sample-v1/sample.html",
    });
    const wasm = {
      ...sample,
      manifest: { ...sample.manifest, id: "test.wasm", capabilities: ["runtime.wasm"] },
      compatibility: { minClientVersion: "2.0.0", minHostVersion: "2.0.0" },
    };
    const catalog = {
      schemaVersion: 1, repository: "cloveric/tarobird-plugins", catalogVersion: 2,
      publishedAt: "2026-01-01T00:00:00Z", entries: [sample, wasm],
    };
    const input = path.join(dir, "catalog.json");
    const output = path.join(dir, "output.json");
    const script = path.resolve("scripts/official-plugin-catalog.mjs");
    await writeFile(input, JSON.stringify(catalog));
    for (const args of [["build", "--spec", input, "--out", output], ["trusted-comment", "--catalog", input]]) {
      await expect(execFileAsync(process.execPath, [script, ...args])).rejects.toThrow(/runtime\.wasm.*official-catalog-v1/);
    }
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });

    const response = {
      schemaVersion: 1, source: "remote", catalogVersion: 2, hostVersion: "2.0.0",
      hostCapabilities: [], entries: [sample], verifiedManifests: [wasm.manifest],
    };
    expect(officialPluginCatalogResponseSchema.safeParse(response).success).toBe(false);
  });

  it("builds and cryptographically verifies an official catalog with a disposable test keypair", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "official-catalog-cli-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const kp = createTestMinisignKeypair();
    const html = "<!doctype html><html><body>CLI test plugin</body></html>";
    const bundlePath = path.join(dir, "sample-1.0.0.html");
    await writeFile(bundlePath, html, "utf8");

    const specPath = path.join(dir, "spec.json");
    await writeFile(specPath, JSON.stringify({
      catalogVersion: 4,
      publishedAt: "2026-12-02T12:00:00Z",
      entries: [
        {
          bundleFile: "sample-1.0.0.html",
          manifest: {
            schemaVersion: 1,
            id: "tarobird.cli-sample",
            name: "CLI Sample",
            version: "1.0.0",
            description: "Sample built via CLI",
            icon: "sparkles",
            source: { repository: "cloveric/tarobird-plugins", commit: "deadbeef" },
            entry: "sample-1.0.0.html",
            platforms: ["desktop"],
            contributions: [{ kind: "side-panel", id: "main", title: "CLI Sample" }],
            domains: [],
            capabilities: ["theme.read"],
            requiresHost: false,
            official: true,
          },
          download: {
            url: "https://github.com/cloveric/tarobird-plugins/releases/download/cli-sample-v1.0.0/sample-1.0.0.html",
          },
        },
      ],
    }), "utf8");

    const script = path.resolve("scripts/official-plugin-catalog.mjs");
    const outCatalog = path.join(dir, "official-catalog.v1.json");
    const built = await execFileAsync(process.execPath, [script, "build", "--spec", specPath, "--out", outCatalog]);
    const builtMeta = JSON.parse(built.stdout) as { ok: boolean; catalogVersion: number; trustedComment: string };
    expect(builtMeta.ok).toBe(true);
    expect(builtMeta.catalogVersion).toBe(4);

    const tc = await execFileAsync(process.execPath, [script, "trusted-comment", "--catalog", outCatalog]);
    expect(tc.stdout.trim()).toBe(builtMeta.trustedComment);

    const rawCatalog = await readFile(outCatalog);
    const sigPath = path.join(dir, "official-catalog.v1.json.sig");
    await writeFile(sigPath, signMinisign({
      data: rawCatalog,
      keypair: kp,
      trustedComment: builtMeta.trustedComment,
      format: "raw",
    }), "utf8");

    const pubFile = path.join(dir, "update-config.json");
    await writeFile(pubFile, JSON.stringify({ plugins: { updater: { pubkey: kp.encodedPublicKey } } }), "utf8");

    const verified = await execFileAsync(process.execPath, [
      script, "verify", "--catalog", outCatalog, "--sig", sigPath, "--pubkey-file", pubFile,
    ]);
    expect(JSON.parse(verified.stdout).ok).toBe(true);

    // Tampering catalog bytes causes CLI verify to exit non-zero.
    await writeFile(outCatalog, `${rawCatalog.toString("utf8")} `, "utf8");
    await expect(execFileAsync(process.execPath, [
      script, "verify", "--catalog", outCatalog, "--sig", sigPath, "--pubkey-file", pubFile,
    ])).rejects.toThrow();

    // Invalid runtime enum ("chromium" instead of "web-chromium") is rejected by CLI build using shared Host Zod schema!
    const badSpecPath = path.join(dir, "bad-runtime-spec.json");
    const badSpec = JSON.parse(await readFile(specPath, "utf8")) as { entries: Array<{ compatibility?: unknown; manifest: { contributions: Array<{ id: string }> } }> };
    badSpec.entries[0]!.compatibility = { runtimes: ["chromium"] };
    await writeFile(badSpecPath, JSON.stringify(badSpec), "utf8");
    await expect(execFileAsync(process.execPath, [
      script, "build", "--spec", badSpecPath, "--out", path.join(dir, "bad-out.json"),
    ])).rejects.toThrow();

    // Invalid contribution ID containing a dot ("calculator.main") is also rejected by CLI build!
    const badContribSpecPath = path.join(dir, "bad-contrib-spec.json");
    const badContribSpec = JSON.parse(await readFile(specPath, "utf8")) as { entries: Array<{ manifest: { contributions: Array<{ id: string }> } }> };
    badContribSpec.entries[0]!.manifest.contributions[0]!.id = "calculator.main";
    await writeFile(badContribSpecPath, JSON.stringify(badContribSpec), "utf8");
    await expect(execFileAsync(process.execPath, [
      script, "build", "--spec", badContribSpecPath, "--out", path.join(dir, "bad-contrib-out.json"),
    ])).rejects.toThrow();
  });
});

describe("local file installation", () => {
  const html = "<main>Local plugin</main>";
  const options = { compatibilityContext: { platform: "desktop" as const, sandboxSupported: true } };
  const manifest = makeTestPluginEntry({
    id: "sample.private-plugin", name: "Sample", version: "1.0.0", html, downloadUrl: "",
  }).manifest;
  const file = (data: unknown) => new File([JSON.stringify(data)], "sample.tarobird-plugin");
  const bundle = { schemaVersion: 1, manifestJson: JSON.stringify(manifest), bundleHtml: html, signature: "fixture-proof" };
  const verified = async () => {};

  it("installs a separately signed local plugin with the reviewed WebAssembly grant", async () => {
    const signer = createTestMinisignKeypair();
    const manifestJson = JSON.stringify({ ...manifest, capabilities: ["runtime.wasm"] });
    const signature = signMinisign({
      data: Buffer.from(manifestJson), keypair: signer, trustedComment: `purpose:${LOCAL_PLUGIN_TRUSTED_PURPOSE}`,
    });
    const verify = async (json: string, sig: string) => { verifyLocalPluginProof(json, sig, signer.encodedPublicKey); };
    const registry = new PluginRegistry({ storage: createMemoryStorage(), bundleStore: createMemoryBundleStore() });
    const reviewed = await registry.prepareFilePackage(file({ ...bundle, manifestJson, signature }), verify, options);
    const installed = await registry.installFilePackage(reviewed, { ...options, grantedCapabilities: ["runtime.wasm"] }, verify);
    expect(installed.grantedCapabilities).toEqual(["runtime.wasm"]);
    expect(registry.isVerifiedOfficialRecord(installed)).toBe(true);
  });

  it("requires an authenticated proof for an unlisted file and leaves the previous install intact on failure", async () => {
    const registry = new PluginRegistry({ storage: createMemoryStorage(), bundleStore: createMemoryBundleStore() });
    await expect(registry.prepareFilePackage(file({ schemaVersion: 1, manifest, bundleHtml: html }), undefined, options)).rejects.toThrow("local_plugin_untrusted");
    const reviewed = await registry.prepareFilePackage(file(bundle), verified, options);
    expect(registry.getSnapshot().installed[manifest.id]).toBeUndefined();
    const accepted = await registry.installFilePackage(reviewed, options, verified);
    expect(registry.isVerifiedOfficialRecord(accepted)).toBe(true);
    const next = { ...bundle, manifestJson: JSON.stringify({ ...manifest, version: "1.1.0" }) };
    const pending = await registry.prepareFilePackage(file(next), verified, options);
    await expect(registry.installFilePackage(pending, options, async () => { throw new Error("local_plugin_untrusted"); })).rejects.toThrow("local_plugin_untrusted");
    expect(registry.getSnapshot().installed[manifest.id]).toBe(accepted);
    await expect(registry.prepareFilePackage(file(bundle), verified, options)).rejects.toThrow("local_plugin_already_installed");
    const changedPermissions = { ...bundle, manifestJson: JSON.stringify({ ...manifest, capabilities: ["files.export"] }) };
    await expect(registry.prepareFilePackage(file(changedPermissions), verified, options)).rejects.toThrow("local_plugin_version_conflict");
    for (const version of ["0.9.0", "1.0.0-beta.12"]) {
      const old = { ...bundle, manifestJson: JSON.stringify({ ...manifest, version }) };
      await expect(registry.prepareFilePackage(file(old), verified, options)).rejects.toThrow("local_plugin_older_version");
    }
  });

  it("preserves the previous installed bytes after an update fails to save", async () => {
    const storage = createMemoryStorage();
    const bundleStore = createMemoryBundleStore();
    const registry = new PluginRegistry({ storage, bundleStore });
    const initial = await registry.prepareFilePackage(file(bundle), verified, options);
    const installed = await registry.installFilePackage(initial, options, verified);
    const nextHtml = "<main>Updated</main>";
    const nextManifest = makeTestPluginEntry({ id: manifest.id, version: "1.1.0", name: "Updated", html: nextHtml, downloadUrl: "" }).manifest;
    const nextFile = file({ ...bundle, manifestJson: JSON.stringify(nextManifest), bundleHtml: nextHtml });
    const update = await registry.prepareFilePackage(nextFile, verified, options);
    storage.setItem = () => { throw new Error("quota"); };
    await expect(registry.installFilePackage(update, options, verified)).rejects.toThrow("quota");
    expect(registry.getPlugin(manifest.id)).toBe(installed);
    const restored = new PluginRegistry({ storage, bundleStore });
    await expect.poll(() => restored.getPlugin(manifest.id)?.bundleHtml).toBe(html);
    await restored.recheckInstalledFile(restored.getPlugin(manifest.id)!, verified);
    expect(restored.isVerifiedOfficialRecord(restored.getPlugin(manifest.id)!)).toBe(true);
  });

  it("binds permission review to the installation and Host that opened it", async () => {
    const registry = new PluginRegistry({ scopeId: "first", storage: createMemoryStorage(), bundleStore: createMemoryBundleStore() });
    const first = await registry.prepareFilePackage(file(bundle), verified, options);
    const second = await registry.prepareFilePackage(file(bundle), verified, options);
    await registry.installFilePackage(second, options, verified);
    await expect(registry.installFilePackage(first, options, verified)).rejects.toThrow("plugin_install_cancelled");
    const newer = file({ ...bundle, manifestJson: JSON.stringify({ ...manifest, version: "1.1.0" }) });
    const stale = await registry.prepareFilePackage(newer, verified, options);
    registry.setScope("second");
    registry.setScope("first");
    await expect(registry.installFilePackage(stale, options, verified)).rejects.toThrow("plugin_install_cancelled");
  });

  it("retains the private installation when its ID is published, and accepts a newer signed preview", async () => {
    const storage = createMemoryStorage(), bundleStore = createMemoryBundleStore();
    const registry = new PluginRegistry({ storage, bundleStore });
    const reviewed = await registry.prepareFilePackage(file(bundle), verified, options);
    await registry.installFilePackage(reviewed, options, verified);
    const restored = new PluginRegistry({ storage, bundleStore });
    const entry = makeTestPluginEntry({
      id: manifest.id, version: "1.1.0", name: "Published", html: "<main>Published</main>",
      downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/sample-v1.1.0/sample.html",
    });
    const bundledLater = new PluginRegistry({ storage, bundleStore, catalog: [{ manifest: entry.manifest }] });
    await expect.poll(() => bundledLater.getPlugin(manifest.id)?.bundleHtml).toBe(html);
    const previouslyInstalled = bundledLater.getPlugin(manifest.id)!;
    await bundledLater.recheckInstalledFile(previouslyInstalled, verified);
    expect(bundledLater.isVerifiedOfficialRecord(previouslyInstalled)).toBe(true);
    restored.applyOfficialCatalogResponse({
      schemaVersion: 1, source: "remote", catalogVersion: 1, hostVersion: "1.7.0", hostCapabilities: [], entries: [entry],
    });
    await expect.poll(() => restored.getPlugin(manifest.id)?.bundleHtml).toBe(html);
    const original = restored.getPlugin(manifest.id)!;
    expect(restored.isVerifiedOfficialRecord(original)).toBe(false);
    await restored.recheckInstalledFile(original, verified);
    expect(restored.isVerifiedOfficialRecord(original)).toBe(true);
    const newer = file({ ...bundle, manifestJson: JSON.stringify({ ...manifest, version: "1.2.0" }) });
    const preview = await restored.prepareFilePackage(newer, verified, options);
    expect((await restored.installFilePackage(preview, options, verified)).manifest.version).toBe("1.2.0");
    await restored.uninstall(manifest.id);
    expect(restored.getPlugin(manifest.id)).toBeUndefined();
  });

  it("offers the published stable release for a signed preview even when the HTML is identical", async () => {
    const registry = new PluginRegistry({ storage: createMemoryStorage(), bundleStore: createMemoryBundleStore() });
    const previewFile = file({ ...bundle, manifestJson: JSON.stringify({ ...manifest, version: "1.0.0-beta.2" }) });
    const preview = await registry.prepareFilePackage(previewFile, verified, options);
    await registry.installFilePackage(preview, options, verified);
    const published = makeTestPluginEntry({
      id: manifest.id, version: "1.0.0", name: "Sample", html,
      downloadUrl: "https://github.com/cloveric/tarobird-plugins/releases/download/sample-v1.0.0/sample.html",
    });
    registry.applyOfficialCatalogResponse({
      schemaVersion: 1, source: "remote", catalogVersion: 1, hostVersion: "1.7.0", hostCapabilities: [], entries: [published],
    });
    const update = registry.hasUpdate(manifest.id, "desktop", options.compatibilityContext);
    expect(update?.manifest.version).toBe("1.0.0");
    const installed = await registry.install(update!, { ...options, loadArtifact: async () => html });
    expect(installed.fileSignature).toBeUndefined();
    expect(registry.hasUpdate(manifest.id, "desktop", options.compatibilityContext)).toBeUndefined();
  });

  it("preserves the reserved canvas integration and blocks unsupported runtimes", async () => {
    const registry = new PluginRegistry({ storage: createMemoryStorage() });
    await expect(registry.prepareFilePackage(file({ ...bundle, manifestJson: JSON.stringify({ ...manifest, id: "tarobird.infinite-canvas" }) }), verified, options)).rejects.toThrow("plugin_catalog_mismatch");
    await expect(registry.prepareFilePackage(file(bundle), verified, { compatibilityContext: { sandboxSupported: false } })).rejects.toThrow("plugin_incompatible");
  });
});
