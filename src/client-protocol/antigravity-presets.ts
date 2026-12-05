import type { EffortValue } from "./effort.js";

const presetLevels = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
type PresetLevel = typeof presetLevels[number];
type Choice = { id: string; efforts: readonly string[] };

export function antigravityPreset(model: string | undefined): { family: string; effort: PresetLevel } | undefined {
  const match = model?.match(/^(.+)-(low|medium|high|xhigh|max|ultra)$/);
  if (match) return { family: match[1]!, effort: match[2] as PresetLevel };
}

export function antigravityFamily(model: string): string {
  return antigravityPreset(model)?.family ?? model;
}

/** Include only concrete presets advertised for this family by the current catalog. */
export function antigravityPresets(choices: readonly Choice[], model: string): { id: string; effort: PresetLevel }[] {
  if (!model) return [];
  const selected = antigravityPreset(model);
  const exact = choices.find(choice => choice.id === model);
  if (!selected && exact && !exact.efforts.some(Boolean)) return [];
  const family = selected?.family ?? model;
  return presetLevels.flatMap(effort => {
    const id = `${family}-${effort}`;
    return choices.some(choice => choice.id === id && choice.efforts.includes(effort)) ? [{ id, effort }] : [];
  });
}

/** A conversation override stores a level against its model selection. The Hub
 * verifies that the sibling ID exists before saving or retaining that level. */
export function antigravityConversationPreset(model: string, effort: EffortValue): string {
  if (!model || !presetLevels.some(level => level === effort)) return model;
  const family = antigravityFamily(model);
  return `${family}-${effort}`;
}
