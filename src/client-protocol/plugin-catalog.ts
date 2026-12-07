import { z } from "zod";
import {
  catalogV1CapabilitySchema,
  comparePluginVersions,
  pluginManifestSchema,
  pluginPlatformSchema,
  type PluginManifest,
  type PluginPlatform,
} from "./plugins.js";

export const OFFICIAL_PLUGIN_CATALOG_SCHEMA_VERSION = 1 as const;
export const OFFICIAL_PLUGIN_CATALOG_CAPABILITY = "plugins.official-catalog.v1" as const;
export const OFFICIAL_PLUGIN_REPOSITORY = "cloveric/tarobird-plugins" as const;
export const OFFICIAL_PLUGIN_CATALOG_TAG = "official-catalog-v1" as const;
export const OFFICIAL_PLUGIN_CATALOG_ASSET_NAME = "official-catalog.v1.json" as const;
export const OFFICIAL_PLUGIN_CATALOG_SIGNATURE_ASSET_NAME = "official-catalog.v1.json.sig" as const;
export const OFFICIAL_PLUGIN_CATALOG_TRUSTED_CONTEXT = "catalog:official-v1" as const;
export const DEFAULT_OFFICIAL_PLUGIN_CATALOG_URL = `https://github.com/${OFFICIAL_PLUGIN_REPOSITORY}/releases/download/${OFFICIAL_PLUGIN_CATALOG_TAG}/${OFFICIAL_PLUGIN_CATALOG_ASSET_NAME}`;
export const DEFAULT_OFFICIAL_PLUGIN_CATALOG_SIGNATURE_URL = `https://github.com/${OFFICIAL_PLUGIN_REPOSITORY}/releases/download/${OFFICIAL_PLUGIN_CATALOG_TAG}/${OFFICIAL_PLUGIN_CATALOG_SIGNATURE_ASSET_NAME}`;

export const strictSemverSchema = z.string().trim().regex(
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/,
  "expected_stable_semver",
);

export const pluginRuntimeFamilySchema = z.enum([
  "electron",
  "web-chromium",
  "native-desktop",
  "native-mobile",
  "web",
]);
export type PluginRuntimeFamily = z.infer<typeof pluginRuntimeFamilySchema>;

export const officialPluginCompatibilitySchema = z.object({
  minClientVersion: strictSemverSchema.optional(),
  maxClientVersion: strictSemverSchema.optional(),
  minHostVersion: strictSemverSchema.optional(),
  maxHostVersion: strictSemverSchema.optional(),
  requiredHostCapabilities: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  platforms: z.array(pluginPlatformSchema).min(1).max(2).optional(),
  runtimes: z.array(pluginRuntimeFamilySchema).min(1).max(5).optional(),
}).strict();
export type OfficialPluginCompatibility = z.infer<typeof officialPluginCompatibilitySchema>;

export const officialPluginManifestSchema = pluginManifestSchema.refine(
  (manifest) => manifest.official === true,
  "official_catalog_entry_must_be_official",
).superRefine((manifest, ctx) => {
  for (const [index, capability] of manifest.capabilities.entries()) {
    if (!catalogV1CapabilitySchema.safeParse(capability).success) {
      ctx.addIssue({
        code: "custom",
        path: ["capabilities", index],
        message: `Plugin ${manifest.id} requests ${capability}, which official-catalog-v1 cannot distribute to older readers. Use a local plugin package.`,
      });
    }
  }
});

export const officialPluginCatalogEntrySchema = z.object({
  manifest: officialPluginManifestSchema,
  download: z.object({
    url: z.string().trim().min(1).max(1024),
  }).strict(),
  compatibility: officialPluginCompatibilitySchema.optional(),
}).strict();
export type OfficialPluginCatalogEntry = z.infer<typeof officialPluginCatalogEntrySchema>;

export const officialPluginCatalogSchema = z.object({
  schemaVersion: z.literal(OFFICIAL_PLUGIN_CATALOG_SCHEMA_VERSION),
  catalogVersion: z.number().int().positive(),
  publishedAt: z.string().trim().min(1).max(64).refine(
    (value) => !Number.isNaN(Date.parse(value)),
    "invalid_published_at",
  ),
  repository: z.string().trim().min(1).max(256),
  entries: z.array(officialPluginCatalogEntrySchema).max(200),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  for (let i = 0; i < value.entries.length; i++) {
    const id = value.entries[i]!.manifest.id;
    if (seen.has(id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `duplicate_plugin_id:${id}`,
        path: ["entries", i, "manifest", "id"],
      });
    }
    seen.add(id);
  }
});
export type OfficialPluginCatalog = z.infer<typeof officialPluginCatalogSchema>;

export const officialPluginCatalogSourceSchema = z.enum(["remote", "cached", "bundled"]);
export type OfficialPluginCatalogSource = z.infer<typeof officialPluginCatalogSourceSchema>;

export const officialPluginCatalogResponseSchema = z.object({
  schemaVersion: z.literal(OFFICIAL_PLUGIN_CATALOG_SCHEMA_VERSION),
  source: officialPluginCatalogSourceSchema,
  verifiedAt: z.number().int().nonnegative().optional(),
  catalogVersion: z.number().int().nonnegative(),
  publishedAt: z.string().trim().min(1).max(64).optional(),
  hostVersion: z.string().trim().min(1).max(64),
  hostCapabilities: z.array(z.string().trim().min(1).max(128)).max(128),
  entries: z.array(officialPluginCatalogEntrySchema).max(200),
  /** Previously minisign-verified official manifests still retained on the Host (both durable
   * per-installed-artifact proofs and recent catalog snapshots) so already-installed official
   * plugins remain runnable even after many newer catalog versions advertise updates. */
  verifiedManifests: z.array(officialPluginManifestSchema).max(2000).optional(),
  refreshError: z.string().trim().min(1).max(128).optional(),
}).strict();
export type OfficialPluginCatalogResponse = z.infer<typeof officialPluginCatalogResponseSchema>;

export type OfficialPluginIncompatibilityReason =
  | "platform_unsupported"
  | "runtime_unsupported"
  | "client_version_too_old"
  | "client_version_too_new"
  | "host_version_unknown"
  | "host_version_too_old"
  | "host_version_too_new"
  | "host_capability_missing";

export type OfficialPluginCompatibilityContext = {
  clientVersion: string;
  hostVersion?: string;
  hostCapabilities?: readonly string[];
  platform: PluginPlatform;
  runtime: PluginRuntimeFamily;
  sandboxSupported: boolean;
};

export type OfficialPluginCompatibilityResult =
  | { compatible: true; reasons: [] }
  | { compatible: false; reasons: OfficialPluginIncompatibilityReason[] };

function parseSemverTriple(version: string | undefined): [number, number, number] | null {
  if (!version) return null;
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:[-+].*)?$/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverTriple(a);
  const pb = parseSemverTriple(b);
  if (!pa || !pb) return comparePluginVersions(a, b);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]! ? 1 : -1;
  }
  return 0;
}

export function evaluateOfficialPluginCompatibility(
  entry: Pick<OfficialPluginCatalogEntry, "manifest" | "compatibility">,
  context: OfficialPluginCompatibilityContext,
): OfficialPluginCompatibilityResult {
  const reasons: OfficialPluginIncompatibilityReason[] = [];
  const compat = entry.compatibility;

  const allowedPlatforms = compat?.platforms
    ? entry.manifest.platforms.filter((p) => compat.platforms!.includes(p))
    : entry.manifest.platforms;
  if (!allowedPlatforms.includes(context.platform)) {
    reasons.push("platform_unsupported");
  }

  if (compat?.runtimes) {
    if (!compat.runtimes.includes(context.runtime)) {
      reasons.push("runtime_unsupported");
    }
  } else if (!context.sandboxSupported) {
    reasons.push("runtime_unsupported");
  }

  if (compat?.minClientVersion && compareSemver(context.clientVersion, compat.minClientVersion) < 0) {
    reasons.push("client_version_too_old");
  }
  if (compat?.maxClientVersion && compareSemver(context.clientVersion, compat.maxClientVersion) > 0) {
    reasons.push("client_version_too_new");
  }

  if (compat?.minHostVersion || compat?.maxHostVersion) {
    if (!context.hostVersion || !parseSemverTriple(context.hostVersion)) {
      reasons.push("host_version_unknown");
    } else {
      if (compat.minHostVersion && compareSemver(context.hostVersion, compat.minHostVersion) < 0) {
        reasons.push("host_version_too_old");
      }
      if (compat.maxHostVersion && compareSemver(context.hostVersion, compat.maxHostVersion) > 0) {
        reasons.push("host_version_too_new");
      }
    }
  }

  if (compat?.requiredHostCapabilities?.length) {
    const caps = new Set(context.hostCapabilities ?? []);
    if (compat.requiredHostCapabilities.some((cap) => !caps.has(cap))) {
      reasons.push("host_capability_missing");
    }
  }

  if (reasons.length > 0) {
    return { compatible: false, reasons };
  }
  return { compatible: true, reasons: [] };
}

export function isOfficialManifestUpgrade(candidate: PluginManifest, baseline: PluginManifest): boolean {
  if (candidate.id !== baseline.id || !candidate.official) return false;
  const cmp = comparePluginVersions(candidate.version, baseline.version);
  if (cmp > 0) return true;
  if (cmp === 0 && candidate.artifact.sha256.toLowerCase() !== baseline.artifact.sha256.toLowerCase()) {
    return true;
  }
  return false;
}
