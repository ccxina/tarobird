import type { EffortLevel } from "../state/config-file-schema.js";

export const CODEX_MODEL_CHOICES = [
  "gpt-6-astra",
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-terra",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
] as const;

export const CODEX_EFFORT_COMPATIBILITY_EN = "Astra/Sol/Terra support max and ultra; Luna supports max but not ultra.";
export const CODEX_EFFORT_COMPATIBILITY_ZH = "Astra/Sol/Terra 支持 max 和 ultra；Luna 支持 max，但不支持 ultra。";
export const CODEX_EFFORT_COMPATIBILITY_JA = "Astra/Sol/Terra は max と ultra に対応しています。Luna は max に対応していますが ultra には非対応です。";

const CODEX_MODEL_MAX_EFFORT: Readonly<Record<string, EffortLevel>> = {
  "gpt-6-astra": "ultra",
  // Verified by Codex CLI 0.177.3's model/list (it also lists "persistent",
  // which TaroBird does not offer yet).
  "gpt-6.3-astra": "ultra",
  // Verified by Codex CLI 0.173.0's model/list.
  "gpt-6.2-sol": "ultra",
  "gpt-6.2-astra": "ultra",
  "gpt-6.1-terra": "ultra",
  // Verified against Codex CLI 0.163.0's model catalog on 2026-10-20.
  "gpt-6.1-sol": "ultra",
  "gpt-6-sol": "ultra",
  "gpt-6-luna": "max",
  "gpt-5.6-sol": "ultra",
  "gpt-5.6-terra": "ultra",
  "gpt-5.6-luna": "max",
  "gpt-5.5": "xhigh",
  "gpt-5.4": "xhigh",
  "gpt-5.4-mini": "xhigh",
  "gpt-5.3-codex-spark": "xhigh",
};

// Codex efforts that are modes rather than a rank above ultra; offered only on
// the models listed here. Verified by Codex CLI 0.177.3's model/list.
const CODEX_MODEL_MODE_EFFORTS: Readonly<Record<string, readonly EffortLevel[]>> = {
  "gpt-6.3-astra": ["persistent"],
};

const EFFORT_RANK: Readonly<Partial<Record<EffortLevel, number>>> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
  ultra: 5,
};

export function knownCodexModelSupportsEffort(model: string | undefined, effort: EffortLevel): boolean | undefined {
  if (effort === "off" || effort === "minimal") return false;
  if (!model) return undefined;
  const key = model.trim().toLowerCase();
  const maxEffort = CODEX_MODEL_MAX_EFFORT[key];
  if (effort === "persistent") return CODEX_MODEL_MODE_EFFORTS[key]?.includes(effort) ? true : maxEffort ? false : undefined;
  if (!maxEffort) return undefined;
  return EFFORT_RANK[effort]! <= EFFORT_RANK[maxEffort]!;
}

export function knownCodexModelMaxEffort(model: string | undefined): EffortLevel | undefined {
  if (!model) return undefined;
  return CODEX_MODEL_MAX_EFFORT[model.trim().toLowerCase()];
}

/** Efforts a Codex model must be verified for before TaroBird offers them. */
export function isExtendedCodexEffort(effort: EffortLevel | undefined): effort is "max" | "ultra" | "persistent" {
  return effort === "max" || effort === "ultra" || effort === "persistent";
}
