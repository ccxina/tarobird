#!/usr/bin/env node
/**
 * Build and verify signed official TaroBird plugin catalogs (`official-catalog.v1.json`).
 *
 * This CLI never publishes GitHub releases and never holds production signing keys.
 * Maintainers sign the generated catalog offline with the desktop update minisign key
 * using the trusted comment printed by `trusted-comment` (or `build`).
 */
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const DEFAULT_REPOSITORY = "cloveric/tarobird-plugins";
const GITHUB_RELEASE_PREFIX = `https://github.com/${DEFAULT_REPOSITORY}/releases/download/`;
const STRICT_SEMVER = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_SIG_BYTES = 4096;

function usage() {
  console.error(`Usage:
  node scripts/official-plugin-catalog.mjs build --spec <spec.json> --out <official-catalog.v1.json> [--allow-origin <origin>]
  node scripts/official-plugin-catalog.mjs verify --catalog <official-catalog.v1.json> --sig <official-catalog.v1.json.sig> (--pubkey <b64-or-raw> | --pubkey-file <file>) [--allow-origin <origin>]
  node scripts/official-plugin-catalog.mjs trusted-comment --catalog <official-catalog.v1.json>`);
  process.exit(1);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { allowOrigins: [] };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const next = rest[i + 1];
    if (flag === "--spec") { opts.spec = next; i++; }
    else if (flag === "--out") { opts.out = next; i++; }
    else if (flag === "--catalog") { opts.catalog = next; i++; }
    else if (flag === "--sig") { opts.sig = next; i++; }
    else if (flag === "--pubkey") { opts.pubkey = next; i++; }
    else if (flag === "--pubkey-file") { opts.pubkeyFile = next; i++; }
    else if (flag === "--allow-origin") { opts.allowOrigins.push(next); i++; }
    else usage();
  }
  return { command, opts };
}

function decodeStrictBase64(value, label) {
  if (typeof value !== "string" || !value || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error(`Invalid base64 for ${label}`);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error(`Non-canonical base64 for ${label}`);
  return bytes;
}

function decodeUtf8(bytes, label) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(`Invalid UTF-8 for ${label}`); }
}

function parseMinisignPubkey(rawOrB64) {
  const trimmed = rawOrB64.trim();
  if (!trimmed || trimmed.length > MAX_SIG_BYTES) throw new Error("Invalid minisign public key");
  const text = trimmed.startsWith("untrusted comment:")
    ? trimmed
    : decodeUtf8(decodeStrictBase64(trimmed, "public key"), "public key").trim();
  const lines = text.split(/\r?\n/);
  if (lines.length !== 2 || !lines[0].startsWith("untrusted comment:")) throw new Error("Invalid minisign public key format");
  const bytes = decodeStrictBase64(lines[1], "public key payload");
  if (bytes.length !== 42 || bytes.subarray(0, 2).toString("ascii") !== "Ed") throw new Error("Unsupported minisign public key algorithm");
  return {
    keyId: Buffer.from(bytes.subarray(2, 10)),
    key: createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), bytes.subarray(10)]),
      format: "der",
      type: "spki",
    }),
  };
}

function verifyMinisign(data, sigInput, pubkeyInput, expectedCatalogVersion) {
  const parsedKey = parseMinisignPubkey(pubkeyInput);
  const trimmed = sigInput.trim();
  if (!trimmed || trimmed.length > MAX_SIG_BYTES) throw new Error("Invalid minisign signature");
  const text = trimmed.startsWith("untrusted comment:")
    ? trimmed
    : decodeUtf8(decodeStrictBase64(trimmed, "signature"), "signature");
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== 4 || !lines[0].startsWith("untrusted comment:") || !lines[2].startsWith("trusted comment: ")) {
    throw new Error("Invalid minisign signature format");
  }
  const sigBytes = decodeStrictBase64(lines[1], "signature payload");
  const globalSig = decodeStrictBase64(lines[3], "global signature");
  const alg = sigBytes.subarray(0, 2).toString("ascii");
  if (sigBytes.length !== 74 || globalSig.length !== 64 || (alg !== "Ed" && alg !== "ED")) {
    throw new Error("Unsupported minisign signature algorithm or length");
  }
  if (!sigBytes.subarray(2, 10).equals(parsedKey.keyId)) throw new Error("Signature key ID does not match public key");
  const rawSig = sigBytes.subarray(10);
  const trustedComment = lines[2].slice("trusted comment: ".length);
  const msg = alg === "ED" ? createHash("blake2b512").update(data).digest() : data;
  if (!cryptoVerify(null, msg, parsedKey.key, rawSig)) throw new Error("Catalog minisign signature verification failed");
  if (!cryptoVerify(null, Buffer.concat([rawSig, Buffer.from(trustedComment, "utf8")]), parsedKey.key, globalSig)) {
    throw new Error("Catalog trusted comment global signature verification failed");
  }
  const fields = new Map();
  for (const token of trustedComment.split("\t")) {
    const colon = token.indexOf(":");
    if (colon <= 0) continue;
    const k = token.slice(0, colon);
    const v = token.slice(colon + 1);
    const arr = fields.get(k) ?? [];
    arr.push(v);
    fields.set(k, arr);
  }
  const cat = fields.get("catalog");
  const ver = fields.get("catalog_version");
  if (!cat || cat.length !== 1 || cat[0] !== "official-v1") {
    throw new Error("Trusted comment must bind exactly one catalog:official-v1 field");
  }
  if (!ver || ver.length !== 1 || ver[0] !== String(expectedCatalogVersion)) {
    throw new Error(`Trusted comment catalog_version does not match catalogVersion ${expectedCatalogVersion}`);
  }
  return { algorithm: alg, keyIdHex: parsedKey.keyId.toString("hex"), trustedComment };
}

function assertAllowedDownloadUrl(rawUrl, allowedOrigins) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error(`Invalid download URL: ${rawUrl}`); }
  if (url.username || url.password) throw new Error(`Download URL must not embed credentials: ${rawUrl}`);
  if (allowedOrigins.has(url.origin)) return;
  if (url.protocol !== "https:" || !url.toString().startsWith(GITHUB_RELEASE_PREFIX)) {
    throw new Error(`Download URL outside allowed official release prefix: ${rawUrl}`);
  }
}

function validateCatalogObject(catalog, allowedOrigins) {
  if (!catalog || typeof catalog !== "object") throw new Error("Catalog must be a JSON object");
  if (catalog.schemaVersion !== 1) throw new Error("catalog.schemaVersion must be 1");
  if (!Number.isInteger(catalog.catalogVersion) || catalog.catalogVersion <= 0) {
    throw new Error("catalog.catalogVersion must be a positive integer");
  }
  if (typeof catalog.publishedAt !== "string" || Number.isNaN(Date.parse(catalog.publishedAt))) {
    throw new Error("catalog.publishedAt must be an ISO-8601 timestamp");
  }
  if (typeof catalog.repository !== "string" || !catalog.repository.trim()) {
    throw new Error("catalog.repository is required");
  }
  if (!Array.isArray(catalog.entries)) throw new Error("catalog.entries must be an array");
  const seen = new Set();
  for (const entry of catalog.entries) {
    const manifest = entry?.manifest;
    if (!manifest || manifest.schemaVersion !== 1 || manifest.official !== true) {
      throw new Error(`Entry ${manifest?.id ?? "<unknown>"} must be a schemaVersion 1 official manifest`);
    }
    if (seen.has(manifest.id)) throw new Error(`Duplicate plugin ID in catalog: ${manifest.id}`);
    seen.add(manifest.id);
    if (!STRICT_SEMVER.test(manifest.version)) {
      throw new Error(`Plugin ${manifest.id} version must be stable semver (got ${manifest.version})`);
    }
    if (!SHA256_HEX.test(manifest.artifact?.sha256 ?? "") || !Number.isInteger(manifest.artifact?.sizeBytes) || manifest.artifact.sizeBytes <= 0) {
      throw new Error(`Plugin ${manifest.id} has invalid artifact sha256/sizeBytes`);
    }
    if (!entry.download || typeof entry.download.url !== "string") {
      throw new Error(`Plugin ${manifest.id} is missing download.url`);
    }
    assertAllowedDownloadUrl(entry.download.url, allowedOrigins);
  }
}

function formatTrustedComment(catalogVersion) {
  return `catalog:official-v1\tcatalog_version:${catalogVersion}\tfile:official-catalog.v1.json`;
}

async function cmdBuild(opts) {
  if (!opts.spec || !opts.out) usage();
  const allowedOrigins = new Set(opts.allowOrigins.map((o) => new URL(o).origin));
  const specPath = path.resolve(opts.spec);
  const specDir = path.dirname(specPath);
  const spec = JSON.parse(await readFile(specPath, "utf8"));
  const entries = [];
  for (const rawEntry of spec.entries ?? []) {
    const manifest = { ...rawEntry.manifest, official: true };
    if (rawEntry.bundleFile) {
      const bundlePath = path.resolve(specDir, rawEntry.bundleFile);
      const bytes = await readFile(bundlePath);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const sizeBytes = bytes.byteLength;
      if (manifest.artifact?.sha256 && manifest.artifact.sha256.toLowerCase() !== sha256) {
        throw new Error(`Bundle SHA-256 mismatch for ${manifest.id}: expected ${manifest.artifact.sha256}, actual ${sha256}`);
      }
      if (manifest.artifact?.sizeBytes && manifest.artifact.sizeBytes !== sizeBytes) {
        throw new Error(`Bundle sizeBytes mismatch for ${manifest.id}: expected ${manifest.artifact.sizeBytes}, actual ${sizeBytes}`);
      }
      manifest.artifact = { sha256, sizeBytes };
    }
    const entry = {
      manifest,
      download: { url: rawEntry.download?.url },
      ...(rawEntry.compatibility ? { compatibility: rawEntry.compatibility } : {}),
    };
    entries.push(entry);
  }
  const catalog = {
    schemaVersion: 1,
    catalogVersion: spec.catalogVersion,
    publishedAt: spec.publishedAt ?? new Date().toISOString(),
    repository: spec.repository ?? DEFAULT_REPOSITORY,
    entries,
  };
  validateCatalogObject(catalog, allowedOrigins);
  const json = `${JSON.stringify(catalog, null, 2)}\n`;
  await writeFile(path.resolve(opts.out), json, "utf8");
  console.log(JSON.stringify({
    ok: true,
    out: path.resolve(opts.out),
    catalogVersion: catalog.catalogVersion,
    entries: catalog.entries.length,
    trustedComment: formatTrustedComment(catalog.catalogVersion),
  }, null, 2));
}

async function cmdVerify(opts) {
  if (!opts.catalog || !opts.sig) usage();
  const allowedOrigins = new Set(opts.allowOrigins.map((o) => new URL(o).origin));
  let pubkey = opts.pubkey ?? process.env.TAROBOT_UPDATE_PUBLIC_KEY ?? process.env.TAROCUB_UPDATE_PUBLIC_KEY;
  if (opts.pubkeyFile) {
    const rawFile = (await readFile(path.resolve(opts.pubkeyFile), "utf8")).trim();
    if (rawFile.startsWith("{")) {
      const parsed = JSON.parse(rawFile);
      pubkey = parsed?.updater?.pubkey ?? parsed?.plugins?.updater?.pubkey;
    } else {
      pubkey = rawFile;
    }
  }
  if (!pubkey) throw new Error("Missing --pubkey, --pubkey-file, or TAROBOT_UPDATE_PUBLIC_KEY");
  const rawCatalog = await readFile(path.resolve(opts.catalog));
  const sigText = await readFile(path.resolve(opts.sig), "utf8");
  const catalog = JSON.parse(decodeUtf8(rawCatalog, "catalog"));
  validateCatalogObject(catalog, allowedOrigins);
  const verified = verifyMinisign(rawCatalog, sigText, pubkey, catalog.catalogVersion);
  console.log(JSON.stringify({
    ok: true,
    catalogVersion: catalog.catalogVersion,
    entries: catalog.entries.length,
    keyIdHex: verified.keyIdHex,
    algorithm: verified.algorithm,
  }, null, 2));
}

async function cmdTrustedComment(opts) {
  if (!opts.catalog) usage();
  const catalog = JSON.parse(await readFile(path.resolve(opts.catalog), "utf8"));
  if (!Number.isInteger(catalog.catalogVersion) || catalog.catalogVersion <= 0) {
    throw new Error("Invalid catalogVersion in catalog");
  }
  console.log(formatTrustedComment(catalog.catalogVersion));
}

const { command, opts } = parseArgs(process.argv.slice(2));
if (command === "build") await cmdBuild(opts);
else if (command === "verify") await cmdVerify(opts);
else if (command === "trusted-comment") await cmdTrustedComment(opts);
else usage();
