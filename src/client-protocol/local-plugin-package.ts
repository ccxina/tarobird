import { z } from "zod";
import { pluginManifestSchema } from "./plugins.js";

export const LOCAL_PLUGIN_PROOF_CAPABILITY = "plugins.local-file-proof.v1" as const;
export const LOCAL_PLUGIN_TRUSTED_PURPOSE = "tarobird-local-plugin-v1";
export const MAX_LOCAL_PLUGIN_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_LOCAL_PLUGIN_MANIFEST_BYTES = 64 * 1024;
export const MAX_LOCAL_PLUGIN_SIGNATURE_BYTES = 4096;

const localPluginSignatureSchema = z.string().min(1).max(MAX_LOCAL_PLUGIN_SIGNATURE_BYTES).refine(
  (signature) => new TextEncoder().encode(signature).byteLength <= MAX_LOCAL_PLUGIN_SIGNATURE_BYTES,
);

const localPluginManifestJsonSchema = z.string().min(1).max(MAX_LOCAL_PLUGIN_MANIFEST_BYTES).refine(
  (manifestJson) => !/[\uD800-\uDFFF]/u.test(manifestJson)
    && new TextEncoder().encode(manifestJson).byteLength <= MAX_LOCAL_PLUGIN_MANIFEST_BYTES,
);

const packageFields = {
  schemaVersion: z.literal(1),
  bundleHtml: z.string().min(1).max(MAX_LOCAL_PLUGIN_FILE_BYTES).refine(
    (html) => !/[\uD800-\uDFFF]/u.test(html),
    "Bundle must be valid UTF-8 text",
  ),
};

const unsignedPackageSchema = z.object({
  ...packageFields,
  manifest: pluginManifestSchema,
}).strict();

const signedPackageSchema = z.object({
  ...packageFields,
  manifestJson: localPluginManifestJsonSchema,
  signature: localPluginSignatureSchema,
}).strict();

export const localPluginPackageSchema = z.union([unsignedPackageSchema, signedPackageSchema]).transform((pkg, context) => {
  if (!("manifestJson" in pkg)) return { ...pkg, manifestJson: undefined, signature: undefined };
  try {
    return { ...pkg, manifest: parseLocalPluginManifestJson(pkg.manifestJson) };
  } catch {
    context.addIssue({ code: "custom", path: ["manifestJson"], message: "Invalid plugin manifest JSON" });
    return z.NEVER;
  }
});

export const localPluginProofSchema = z.object({
  manifestJson: localPluginManifestJsonSchema,
  signature: localPluginSignatureSchema,
}).strict();

export function parseLocalPluginManifestJson(manifestJson: string) {
  return pluginManifestSchema.parse(JSON.parse(manifestJson));
}

/** Creates a publisher template. The signature covers the exact emitted bytes. */
export function localPluginManifestSigningBytes(manifest: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(pluginManifestSchema.parse(manifest)));
}

/** File previews can have prerelease versions. Compare numeric identifiers as
 * integers and text identifiers in ASCII order, including hyphens inside them. */
export function compareLocalPluginVersions(left: string, right: string): number {
  const split = (version: string) => {
    const [core, ...suffix] = version.split("-");
    return { core: core!.split(".").map(BigInt), pre: suffix.length ? suffix.join("-").split(".") : [] };
  };
  const a = split(left), b = split(right);
  for (let index = 0; index < a.core.length; index++) {
    if (a.core[index] !== b.core[index]) return a.core[index]! < b.core[index]! ? -1 : 1;
  }
  if (!a.pre.length || !b.pre.length) return Number(!a.pre.length) - Number(!b.pre.length);
  for (let index = 0; index < Math.min(a.pre.length, b.pre.length); index++) {
    const x = a.pre[index]!, y = b.pre[index]!;
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) {
      if (BigInt(x) === BigInt(y)) continue;
      return BigInt(x) < BigInt(y) ? -1 : 1;
    }
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}
