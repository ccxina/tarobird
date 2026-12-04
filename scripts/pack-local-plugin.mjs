#!/usr/bin/env node
import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const USAGE = `Usage:
  node scripts/pack-local-plugin.mjs signing-bytes --manifest <manifest.json> --bundle <bundle.html> --out <manifest-to-sign.json>
  node scripts/pack-local-plugin.mjs pack --manifest <manifest-to-sign.json> --bundle <bundle.html> --out <package.tarobird-plugin> --signature <manifest.sig> [--pubkey-file <updater.pub>]
  node scripts/pack-local-plugin.mjs pack --manifest <manifest.json> --bundle <bundle.html> --out <package.tarobird-plugin>

Run npm run build first. Sign the exact output of signing-bytes with the updater
key, using the minisign trusted comment purpose:tarobird-local-plugin-v1.
Use the unsigned form for an existing pinned artifact.`;

async function readInput(filename, limit) {
  const handle = await open(filename, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error(`Invalid or oversized input: ${filename}`);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ end: limit, autoClose: false })) {
      chunks.push(chunk);
      bytes += chunk.length;
    }
    if (bytes > limit) throw new Error(`Oversized input: ${filename}`);
    return Buffer.concat(chunks, bytes);
  } finally {
    await handle.close();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      manifest: { type: "string" },
      bundle: { type: "string" },
      out: { type: "string" },
      signature: { type: "string" },
      "pubkey-file": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command] = positionals;
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (
    positionals.length !== 1 || (command !== "signing-bytes" && command !== "pack")
    || !values.manifest || !values.bundle || !values.out
    || (command === "signing-bytes" && (values.signature || values["pubkey-file"]))
    || (values["pubkey-file"] && !values.signature)
    || (command === "pack" && !values.out.toLowerCase().endsWith(".tarobird-plugin"))
  ) {
    throw new Error(USAGE);
  }

  const {
    MAX_LOCAL_PLUGIN_FILE_BYTES,
    MAX_LOCAL_PLUGIN_MANIFEST_BYTES,
    MAX_LOCAL_PLUGIN_SIGNATURE_BYTES,
    localPluginManifestSigningBytes,
    localPluginPackageSchema,
  } = await import("../dist/src/client-protocol/local-plugin-package.js").catch((error) => {
    if (error.code === "ERR_MODULE_NOT_FOUND") throw new Error("Run npm run build before packing a plugin.");
    throw error;
  });
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const [manifestFile, bundle, signatureFile] = await Promise.all([
    readInput(values.manifest, MAX_LOCAL_PLUGIN_MANIFEST_BYTES),
    readInput(values.bundle, MAX_LOCAL_PLUGIN_FILE_BYTES),
    values.signature ? readInput(values.signature, MAX_LOCAL_PLUGIN_SIGNATURE_BYTES) : undefined,
  ]);
  const bundleHtml = utf8.decode(bundle);
  const artifact = {
    sha256: createHash("sha256").update(bundle).digest("hex"),
    sizeBytes: bundle.length,
  };
  let packageInput;
  let output;
  if (signatureFile !== undefined) {
    packageInput = {
      schemaVersion: 1, bundleHtml,
      manifestJson: utf8.decode(manifestFile),
      signature: utf8.decode(signatureFile),
    };
  } else {
    const rawManifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestFile));
    if (rawManifest && typeof rawManifest === "object" && !Array.isArray(rawManifest) && rawManifest.artifact === undefined) {
      rawManifest.artifact = artifact;
    }
    output = localPluginManifestSigningBytes(rawManifest);
    packageInput = { schemaVersion: 1, bundleHtml, manifest: JSON.parse(utf8.decode(output)) };
  }
  const { manifest } = localPluginPackageSchema.parse(packageInput);
  if (!manifest.official) throw new Error("The plugin manifest must declare official: true.");
  if (manifest.artifact.sizeBytes !== artifact.sizeBytes) throw new Error("Bundle size does not match the manifest.");
  if (manifest.artifact.sha256.toLowerCase() !== artifact.sha256) throw new Error("Bundle SHA-256 does not match the manifest.");

  if (values["pubkey-file"]) {
    const { verifyLocalPluginProof } = await import("../dist/src/hub/local-plugin-proof.js");
    const publicKey = utf8.decode(await readInput(values["pubkey-file"], MAX_LOCAL_PLUGIN_SIGNATURE_BYTES));
    verifyLocalPluginProof(packageInput.manifestJson, packageInput.signature, publicKey);
  }
  if (command === "pack") {
    output = Buffer.from(JSON.stringify(packageInput), "utf8");
    if (output.length > MAX_LOCAL_PLUGIN_FILE_BYTES) throw new Error("The plugin package exceeds the 64 MiB file limit.");
  }
  await writeFile(values.out, output, { flag: "wx" });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
