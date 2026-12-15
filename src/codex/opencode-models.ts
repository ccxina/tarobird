/**
 * Pure, browser-safe helpers for OpenCode `provider/model` identifiers and effort values.
 */

export const OPENCODE_EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type OpenCodeEffortLevel = (typeof OPENCODE_EFFORT_LEVELS)[number];

export function isValidOpenCodeModelId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.startsWith("-")) return false;
  if (/[\x00-\x1f\x7f\s]/u.test(trimmed)) return false;
  const slash = trimmed.indexOf("/");
  return slash > 0 && slash < trimmed.length - 1;
}

export function parseOpenCodeModelId(value: string): { provider: string; modelId: string } | undefined {
  if (!isValidOpenCodeModelId(value)) return undefined;
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  return {
    provider: trimmed.slice(0, slash),
    modelId: trimmed.slice(slash + 1),
  };
}
