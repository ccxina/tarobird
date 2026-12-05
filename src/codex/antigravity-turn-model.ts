import { antigravityPreset, antigravityPresets } from "../client-protocol/antigravity-presets.js";
import { resolveEngineOverride, type EngineOverride } from "../state/instance-config.js";
import { discoverAntigravityModels } from "./antigravity-models.js";

export async function resolveAntigravityTurnModel<T extends { model?: string; effort?: string }>(
  configured: T, override: EngineOverride | undefined, executable: string, env: NodeJS.ProcessEnv,
): Promise<T> {
  if (!override?.antigravityConversation) return resolveEngineOverride("antigravity", configured, override);
  const model = override.model || configured.model;
  const preset = antigravityPreset(model);
  let selected = model;
  if (!model && override.effort) throw new Error("antigravity_preset_unavailable");
  if (model && override.effort && override.effort !== preset?.effort) {
    // A separate Bot model or account change can invalidate an old conversation
    // effort. Resolve against the adapter account rather than constructing an ID.
    const choices = await discoverAntigravityModels({ ...env, ANTIGRAVITY_EXECUTABLE: executable });
    if (!choices.length) throw new Error("antigravity_preset_catalog_unavailable");
    selected = antigravityPresets(choices, model).find(choice => choice.effort === override.effort)?.id;
    if (!selected) throw new Error("antigravity_preset_unavailable");
  }
  // A concrete preset owns its effort. Inherited effort and redundant legacy
  // config values must never be forwarded alongside a preset ID.
  if (antigravityPreset(selected)) return { ...configured, model: selected, effort: undefined };
  // An explicit opaque model uses its native settings. Model family and default
  // configurations with a saved Bot-level effort still use the legacy setting.
  if (override.model) return { ...configured, model: selected, effort: undefined };
  return configured;
}
