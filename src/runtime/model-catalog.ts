import path from "node:path";
import { CODEX_MODEL_CHOICES } from "../codex/model-capabilities.js";
import { antigravityEffortChoices, discoverAntigravityModels } from "../codex/antigravity-models.js";
import { readKimiModelConfig } from "../codex/kimi-models.js";
import { EFFORT_LEVELS } from "../state/config-file-schema.js";
import { CLAUDE_MODEL_CHOICES, getEngineEffortValidationError, type InstanceEngine } from "../state/instance-config.js";
import type { ModelSettings } from "../client-protocol/model.js";
import { discoverCliModels } from "./cli-model-discovery.js";
import { discoverPiModels } from "./pi-model-discovery.js";
import { discoverOmpModels } from "./omp-model-discovery.js";
import { discoverOpenCodeModels } from "./opencode-model-discovery.js";
import { deepSeekInteractiveCatalogTiming, discoverDeepSeekModels } from "./deepseek-model-discovery.js";
import type { DeepSeekConfigSource } from "../state/deepseek-config-source.js";
import { findDeepSeekModel, type DeepSeekCatalogFailure } from "../codex/deepseek-models.js";

export function modelEffortChoices(engine: InstanceEngine, model: string, discovered: ModelSettings["choices"] = []): ModelSettings["customEfforts"] {
  if (engine === "deepseek") return findDeepSeekModel(discovered, model)?.efforts ?? [""];
  if (engine === "kimi" || engine === "claude" || engine === "codex" || engine === "pi" || engine === "omp" || engine === "opencode") {
    const known = discovered.find(choice => choice.id === model);
    if (known) return known.efforts;
  }
  // Native Pi/omp/OpenCode model metadata is authoritative. Unknown models can follow their
  // native default, but must not advertise invented reasoning capabilities.
  if (engine === "pi" || engine === "omp" || engine === "opencode") return [""];
  return engine === "antigravity" ? antigravityEffortChoices(discovered, model) : ["", ...EFFORT_LEVELS.filter(effort => !getEngineEffortValidationError(engine, effort, model || undefined))];
}
export type ModelCatalogRead = {
  choices: ModelSettings["choices"]; status?: "ready" | "no-models" | "unavailable";
  /** False when the engine did not answer and the choices are this release's fallback. */
  answered: boolean;
  deepseekSourceUnavailable?: true;
  failureReason?: DeepSeekCatalogFailure;
};
export type ModelCatalogOptions = {
  /** Skip settled results in short-lived discovery caches while joining an
   * in-progress read. The Hub catalog owns freshness for these requests. */
  reread?: boolean;
  /** The caller can wait for interactive DeepSeek discovery, including cold Windows profile preparation. */
  interactiveDeepSeek?: boolean;
  onDeepSeekRead?: (current: () => Promise<boolean>) => void;
  /** DeepSeek's persistent catalog home. A managed Bot shares its Host's. */
  deepseekCatalogHome?: string;
  deepseekConfigSource?: DeepSeekConfigSource;
};
/** The Host directory's DeepSeek catalog home, for the Hub and its Bot processes alike. */
export function deepseekCatalogHome(hostDirectory: string): string { return path.join(hostDirectory, "deepseek-catalog"); }
/** Creation and existing-Bot settings use the same host-owned catalog.
 * `fresh` keeps its DeepSeek meaning (a new read with the longer budget). */
export async function readModelCatalog(engine: InstanceEngine, env = process.env, cwd?: string, fresh = false, options: ModelCatalogOptions = {}): Promise<Omit<ModelCatalogRead, "answered">> {
  const { answered: _answered, ...catalog } = await readModelCatalogAnswer(engine, env, cwd, fresh, options);
  return catalog;
}
/** The same read, saying whether the engine answered or its fallback stands. */
export async function readModelCatalogAnswer(engine: InstanceEngine, env = process.env, cwd?: string, fresh = false, options: ModelCatalogOptions = {}): Promise<ModelCatalogRead> {
  const reread = options.reread ?? false;
  if (engine === "deepseek") {
    const catalogHome = options.deepseekCatalogHome ?? (env.TAROBOT_HOST_DIR?.trim() ? deepseekCatalogHome(env.TAROBOT_HOST_DIR.trim()) : undefined);
    const timing = options.interactiveDeepSeek ? deepSeekInteractiveCatalogTiming(process.platform) : {};
    const result = await discoverDeepSeekModels(env, cwd, fresh, { ...timing, interactive: options.interactiveDeepSeek, onRead: options.onDeepSeekRead, catalogHome, source: options.deepseekConfigSource, reread }), selected = result.models.find(model => model.id === result.defaultModel);
    return { choices: [{ id: "", ...(selected ? { label: `${selected.provider} / ${selected.label}`, provider: selected.provider, modelId: selected.modelId } : {}), efforts: selected?.efforts ?? [""] }, ...result.models], status: result.status, answered: result.status !== "unavailable", ...(result.failureReason ? { failureReason: result.failureReason } : {}), ...(result.sourceUnavailable ? { deepseekSourceUnavailable: true } : {}) };
  }
  if (engine === "pi") {
    const result = await (reread ? discoverPiModels(env, cwd, true) : discoverPiModels(env, cwd)), selected = result.models.find(model => model.id === result.defaultModel);
    return { choices: [{ id: "", ...(selected ? { label: selected.label } : {}), efforts: selected?.efforts ?? [""] }, ...result.models], status: result.status, answered: result.status !== "unavailable" };
  }
  if (engine === "omp") {
    const result = await (reread ? discoverOmpModels(env, cwd, true) : discoverOmpModels(env, cwd)), selected = result.models.find(model => model.id === result.defaultModel);
    return { choices: [{ id: "", ...(selected ? { label: selected.label } : {}), efforts: selected?.efforts ?? [""] }, ...result.models], status: result.status, answered: result.status !== "unavailable" };
  }
  if (engine === "opencode") {
    const result = await (reread ? discoverOpenCodeModels(env, cwd, true) : discoverOpenCodeModels(env, cwd)), selected = result.models.find(model => model.id === result.defaultModel);
    return { choices: [{ id: "", ...(selected ? { label: selected.label ?? selected.id } : {}), efforts: selected?.efforts ?? [""] }, ...result.models], status: result.status, answered: result.status !== "unavailable" };
  }
  return legacyModelCatalog(engine, env, reread);
}

export async function modelCatalog(engine: InstanceEngine, env = process.env, cwd?: string): Promise<ModelSettings["choices"]> {
  return (await readModelCatalog(engine, env, cwd)).choices;
}

async function legacyModelCatalog(engine: InstanceEngine, env: NodeJS.ProcessEnv, reread: boolean): Promise<ModelCatalogRead> {
  if (engine === "antigravity") {
    const models = await discoverAntigravityModels(env, reread);
    return { choices: [{ id: "", efforts: [""] }, ...models], status: models.length ? "ready" : "unavailable", answered: models.length > 0 };
  }
  if (engine === "kimi") {
    const config = await readKimiModelConfig(env);
    const current = config.models.find(model => model.id === config.defaultModel);
    return { answered: true, choices: [{ id: "", ...(config.defaultModel ? { label: current?.label ?? config.defaultModel } : {}), efforts: current?.efforts ?? modelEffortChoices(engine, "") },
      ...config.models.map(({ id, label, efforts }) => ({ id, ...(label ? { label } : {}), efforts }))] };
  }
  const fixed = ["", ...(engine === "codex" ? CODEX_MODEL_CHOICES : engine === "claude" ? CLAUDE_MODEL_CHOICES : [])].map(id => ({ id, efforts: modelEffortChoices(engine, id) }));
  if (engine !== "codex" && engine !== "claude") return { choices: fixed, answered: true };
  // Ask the installed CLI first, so a model it gained since this release is
  // offered and an alias shows the version it resolves to. Without an answer
  // the built-in list stands unchanged.
  const discovered = await (reread ? discoverCliModels(engine, env, true) : discoverCliModels(engine, env));
  if (!discovered) return { choices: fixed, answered: false };
  const discoveredChoices: ModelSettings["choices"] = [];
  for (const model of discovered.models) {
    if (!model.id || discoveredChoices.some(choice => choice.id === model.id)) continue;
    // Offer only levels TaroBird will also run, so a choice is never dropped later.
    const allowed = modelEffortChoices(engine, model.id);
    discoveredChoices.push({ id: model.id, ...(model.label ? { label: model.label } : {}), efforts: allowed.filter(level => level === "" || model.efforts.includes(level)) });
  }
  const defaultDiscovered = discovered.defaultModel
    ? discoveredChoices.find((choice) => choice.id === discovered.defaultModel)
    : undefined;
  const discoveredEffortUnion = new Set<string>([""]);
  for (const choice of discoveredChoices) {
    for (const level of choice.efforts) discoveredEffortUnion.add(level);
  }
  const defaultEfforts = engine === "codex" && discoveredChoices.length > 0
    ? fixed[0]!.efforts.filter(level => defaultDiscovered ? defaultDiscovered.efforts.includes(level) : discoveredEffortUnion.has(level))
    : fixed[0]!.efforts;
  const choices: ModelSettings["choices"] = [
    { id: "", ...(discovered.defaultLabel ? { label: discovered.defaultLabel } : {}), efforts: defaultEfforts },
    ...discoveredChoices,
  ];
  // When Codex CLI answered `model/list`, its answered catalog governs selectable models
  // (never merge unlisted built-in Codex entries back in, #343). For Claude Code, keep
  // built-in suffix/alias entries the CLI omits (e.g. "claude-opus-5-5[1m]").
  if (engine === "claude") {
    for (const choice of fixed) if (!choices.some(existing => existing.id === choice.id)) choices.push(choice);
  }
  return { choices, answered: true, ...(engine === "codex" ? { status: "ready" as const } : {}) };
}

/** What an engine offers when its catalog cannot be read in time: the same
 * choices an unanswered read yields, never another engine's or an invented list. */
export function fallbackModelCatalog(engine: InstanceEngine): ModelCatalogRead {
  if (engine === "deepseek" || engine === "pi" || engine === "omp" || engine === "opencode") return { choices: [{ id: "", efforts: [""] }], status: "unavailable", answered: false };
  if (engine === "codex" || engine === "claude") return { choices: ["", ...(engine === "codex" ? CODEX_MODEL_CHOICES : CLAUDE_MODEL_CHOICES)].map(id => ({ id, efforts: modelEffortChoices(engine, id) })), answered: false };
  return { choices: [{ id: "", efforts: engine === "kimi" ? modelEffortChoices(engine, "") : [""] }], answered: false };
}
