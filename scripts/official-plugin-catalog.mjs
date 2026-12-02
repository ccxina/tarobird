#!/usr/bin/env node
/**
 * Build and verify signed official TaroBird plugin catalogs (`official-catalog.v1.json`).
 *
 * Uses the exact same compiled Zod schema (`officialPluginCatalogSchema`), URL allowlist
 * (`assertAllowedOfficialCatalogUrl`), and minisign verifier (`verifyMinisignSignature`)
 * executed by the TaroBird Host so preflight validation can never diverge from runtime rules.
 *
 * This CLI never publishes GitHub releases and never holds production signing keys.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

async function loadHostModules() {
  try {
    const [catalogMod, minisignMod, serviceMod] = await Promise.all([
      import("../dist/src/client-protocol/plugin-catalog.js"),
      import("../dist/src/hub/minisign.js"),
      import("../dist/src/hub/official-plugin-catalog.js"),
    ]);
    return {
      officialPluginCatalogSchema: catalogMod.officialPluginCatalogSchema,
      DEFAULT_REPOSITORY: catalogMod.OFFICIAL_PLUGIN_REPOSITORY,
      verifyMinisignSignature: minisignMod.verifyMinisignSignature,
      assertAllowedOfficialCatalogUrl: serviceMod.assertAllowedOfficialCatalogUrl,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ERR_MODULE_NOT_FOUND") {
      throw new Error("Compiled Host modules not found in dist/src/. Run `npm run build` before running scripts/official-plugin-catalog.mjs.");
    }
    throw error;
  }
}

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

function decodeUtf8(bytes, label) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(`Invalid UTF-8 for ${label}`); }
}

function formatTrustedComment(catalogVersion) {
  return `catalog:official-v1\tcatalog_version:${catalogVersion}\tfile:official-catalog.v1.json`;
}

function validateCatalogWithHostRules(rawCatalog, allowedOrigins, hostMods) {
  const parsed = hostMods.officialPluginCatalogSchema.safeParse(rawCatalog);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Catalog schema invalid (Host rules): ${details}`);
  }
  const catalog = parsed.data;
  for (const entry of catalog.entries) {
    hostMods.assertAllowedOfficialCatalogUrl(entry.download.url, allowedOrigins);
  }
  return catalog;
}

async function cmdBuild(opts, hostMods) {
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
  const candidate = {
    schemaVersion: 1,
    catalogVersion: spec.catalogVersion,
    publishedAt: spec.publishedAt ?? new Date().toISOString(),
    repository: spec.repository ?? hostMods.DEFAULT_REPOSITORY,
    entries,
  };
  const catalog = validateCatalogWithHostRules(candidate, allowedOrigins, hostMods);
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

async function cmdVerify(opts, hostMods) {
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
  const rawObject = JSON.parse(decodeUtf8(rawCatalog, "catalog"));
  const catalog = validateCatalogWithHostRules(rawObject, allowedOrigins, hostMods);
  const verified = hostMods.verifyMinisignSignature({
    data: rawCatalog,
    encodedSignature: sigText,
    encodedPublicKey: pubkey,
    requiredTrustedFields: {
      catalog: "official-v1",
      catalog_version: String(catalog.catalogVersion),
    },
  });
  console.log(JSON.stringify({
    ok: true,
    catalogVersion: catalog.catalogVersion,
    entries: catalog.entries.length,
    keyIdHex: verified.keyIdHex,
    algorithm: verified.algorithm,
  }, null, 2));
}

async function cmdTrustedComment(opts, hostMods) {
  if (!opts.catalog) usage();
  const rawObject = JSON.parse(await readFile(path.resolve(opts.catalog), "utf8"));
  const parsed = hostMods.officialPluginCatalogSchema.safeParse(rawObject);
  if (!parsed.success) {
    throw new Error(`Invalid catalog: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  console.log(formatTrustedComment(parsed.data.catalogVersion));
}

const { command, opts } = parseArgs(process.argv.slice(2));
const hostMods = await loadHostModules();
if (command === "build") await cmdBuild(opts, hostMods);
else if (command === "verify") await cmdVerify(opts, hostMods);
else if (command === "trusted-comment") await cmdTrustedComment(opts, hostMods);
else usage();
