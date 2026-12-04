import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  compareLocalPluginVersions,
  LOCAL_PLUGIN_TRUSTED_PURPOSE,
  MAX_LOCAL_PLUGIN_MANIFEST_BYTES,
  MAX_LOCAL_PLUGIN_SIGNATURE_BYTES,
  localPluginManifestSigningBytes,
  localPluginPackageSchema,
  localPluginProofSchema,
} from "../src/client-protocol/local-plugin-package.js";
import { verifyLocalPluginProof } from "../src/hub/local-plugin-proof.js";

const bundleHtml = "\uFEFF<!doctype html><p>雪 and ☕</p>";
const artifact = {
  sha256: createHash("sha256").update(bundleHtml).digest("hex"),
  sizeBytes: Buffer.byteLength(bundleHtml),
};
const manifest = {
  name: "  Notes  ",
  schemaVersion: 1,
  id: "example.notes",
  version: "1.2.3",
  description: "Sample plugin",
  source: { commit: "deadbeef", repository: "example/notes" },
  artifact,
  entry: "index.html",
  platforms: ["desktop"],
  contributions: [{ kind: "side-panel", id: "notes", title: "Notes" }],
  domains: [],
  capabilities: ["theme.read"],
  official: true,
};

function makeSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const rawPublicKey = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const encodedPublicKey = Buffer.concat([Buffer.from("Ed"), keyId, rawPublicKey]).toString("base64");
  return {
    publicKey: `untrusted comment: disposable public key\n${encodedPublicKey}\n`,
    sign(data: string | Uint8Array, trustedComment = `purpose:${LOCAL_PLUGIN_TRUSTED_PURPOSE}`) {
      const digest = createHash("blake2b512").update(data).digest();
      const signature = sign(null, digest, privateKey);
      const packet = Buffer.concat([Buffer.from("ED"), keyId, signature]);
      const globalSignature = sign(null, Buffer.concat([signature, Buffer.from(trustedComment)]), privateKey);
      return [
        "untrusted comment: disposable plugin signature",
        packet.toString("base64"),
        `trusted comment: ${trustedComment}`,
        globalSignature.toString("base64"),
        "",
      ].join("\n");
    },
  };
}

describe("local plugin packages", () => {
  it("preserves exact signed manifest bytes while exposing a normalized manifest", () => {
    const signer = makeSigner();
    const manifestJson = `\n${JSON.stringify(manifest, null, 2)}\r\n`;
    const signature = signer.sign(manifestJson);
    const pkg = localPluginPackageSchema.parse({ schemaVersion: 1, manifestJson, bundleHtml, signature });
    expect(pkg.manifestJson).toBe(manifestJson);
    expect(pkg.manifest).toMatchObject({ name: "Notes", icon: "puzzle", requiresHost: false, artifact });
    expect(verifyLocalPluginProof(pkg.manifestJson, pkg.signature, signer.publicKey)).toEqual(pkg.manifest);
    expect(() => verifyLocalPluginProof(JSON.stringify(pkg.manifest), signature, signer.publicKey)).toThrow();
    expect(() => verifyLocalPluginProof(manifestJson.trim(), signature, signer.publicKey)).toThrow();
    expect(() => verifyLocalPluginProof(manifestJson, signature, makeSigner().publicKey)).toThrow();
  });

  it("accepts only the strict package shapes and valid UTF-8 bundle text", () => {
    const unsignedPackage = { schemaVersion: 1, manifest, bundleHtml };
    expect(localPluginPackageSchema.parse(unsignedPackage)).toMatchObject({ manifest: { artifact } });
    for (const variant of [
      { schemaVersion: 2 },
      { signature: "signed" },
      { manifestJson: JSON.stringify(manifest) },
      { entrypoint: "main.cjs" },
      { bundleHtml: "\uD800" },
      { manifest: { ...manifest, capabilities: ["unknown.capability"] } },
    ]) {
      expect(localPluginPackageSchema.safeParse({ ...unsignedPackage, ...variant }).success).toBe(false);
    }
    expect(localPluginPackageSchema.safeParse({ schemaVersion: 1, manifestJson: "{", signature: "signed", bundleHtml }).success).toBe(false);
  });

  it("caps proof fields by UTF-8 byte count and accepts metadata only", () => {
    const valid = { manifestJson: JSON.stringify(manifest), signature: "signed" };
    expect(localPluginProofSchema.safeParse(valid).success).toBe(true);
    expect(localPluginProofSchema.safeParse({ ...valid, bundleHtml }).success).toBe(false);
    expect(localPluginProofSchema.safeParse({
      ...valid, manifestJson: "雪".repeat(MAX_LOCAL_PLUGIN_MANIFEST_BYTES / 2),
    }).success).toBe(false);
    expect(localPluginProofSchema.safeParse({
      ...valid, signature: "雪".repeat(MAX_LOCAL_PLUGIN_SIGNATURE_BYTES / 2),
    }).success).toBe(false);
  });

  it("rejects updater and catalog signature contexts, including mixed-purpose signatures", () => {
    const signer = makeSigner();
    const manifestJson = JSON.stringify(manifest);
    const purpose = `purpose:${LOCAL_PLUGIN_TRUSTED_PURPOSE}`;
    for (const comment of [
      "version:1.2.3",
      "catalog:official-v1\tcatalog_version:1",
      `${purpose}\tversion:1.2.3`,
      `catalog:official-v1\t${purpose}`,
      `${purpose}\t${purpose}`,
    ]) {
      const signature = signer.sign(manifestJson, comment);
      expect(() => verifyLocalPluginProof(manifestJson, signature, signer.publicKey)).toThrow();
    }
    const unofficial = JSON.stringify({ ...manifest, official: false });
    expect(() => verifyLocalPluginProof(unofficial, signer.sign(unofficial), signer.publicKey)).toThrow("local_plugin_untrusted");
  });

  it("packs exact signed bytes and checks the bundle before emitting a package", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "local-plugin-package-"));
    try {
      const manifestPath = path.join(dir, "manifest.json");
      const bundlePath = path.join(dir, "bundle.html");
      const signingPath = path.join(dir, "manifest.to-sign.json");
      const signaturePath = path.join(dir, "manifest.sig");
      const keyPath = path.join(dir, "updater.pub");
      const packagePath = path.join(dir, "notes.tarobird-plugin");
      const unsignedPath = path.join(dir, "notes-pinned.tarobird-plugin");
      const invalidPath = path.join(dir, "modified.tarobird-plugin");
      const script = path.resolve("scripts/pack-local-plugin.mjs");
      const run = (args: string[]) => promisify(execFile)(process.execPath, [script, "--bundle", bundlePath, ...args]);

      await writeFile(manifestPath, JSON.stringify({ ...manifest, artifact: undefined }));
      await writeFile(bundlePath, bundleHtml);
      await run(["signing-bytes", "--manifest", manifestPath, "--out", signingPath]);
      expect(await readFile(signingPath)).toEqual(Buffer.from(localPluginManifestSigningBytes(manifest)));

      const signer = makeSigner();
      const manifestJson = JSON.stringify(manifest, null, 2) + "\n";
      await writeFile(signingPath, manifestJson);
      await writeFile(signaturePath, signer.sign(manifestJson));
      await writeFile(keyPath, signer.publicKey);
      const proofArgs = ["pack", "--manifest", signingPath, "--signature", signaturePath, "--pubkey-file", keyPath];
      await run([...proofArgs, "--out", packagePath]);
      await run(["pack", "--manifest", manifestPath, "--out", unsignedPath]);
      const packed = JSON.parse(await readFile(packagePath, "utf8"));
      expect(packed).toEqual({ schemaVersion: 1, manifestJson, bundleHtml, signature: signer.sign(manifestJson) });
      expect(localPluginPackageSchema.parse(packed).manifest.artifact).toEqual(artifact);
      const unsigned = JSON.parse(await readFile(unsignedPath, "utf8"));
      expect(unsigned).not.toHaveProperty("signature");
      expect(localPluginPackageSchema.parse(unsigned).manifest.artifact).toEqual(artifact);

      await writeFile(bundlePath, bundleHtml.replace("and", "AND"));
      await expect(run([...proofArgs, "--out", invalidPath])).rejects.toThrow("Bundle SHA-256 does not match");
      await expect(readFile(invalidPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});


it("orders locally distributed preview versions before the stable release", () => {
  const versions = ["0.9.9", "1.0.0-alpha", "1.0.0-alpha.2", "1.0.0-alpha.10", "1.0.0-beta-test", "1.0.0", "2.0.0"];
  for (let index = 1; index < versions.length; index++) {
    expect(compareLocalPluginVersions(versions[index - 1]!, versions[index]!)).toBeLessThan(0);
    expect(compareLocalPluginVersions(versions[index]!, versions[index - 1]!)).toBeGreaterThan(0);
  }
  expect(compareLocalPluginVersions("1.0.0", "1.0.0")).toBe(0);
});
