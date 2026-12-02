import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { encodePiModel, parsePiModels, PI_THINKING_LEVELS, type PiModelChoice } from "../codex/pi-models.js";
import { modelDiscoveryEnabled } from "./cli-model-discovery.js";
import { queryOmpCatalog } from "../codex/omp-rpc-client.js";
import { resolveOmpExecutable } from "./omp-executable.js";

export type OmpModelSpeedMetadata = {
  serviceTiers?: string[];
  serviceTierCost?: Record<string, number>;
};

export type OmpModelCatalog = {
  status: "ready" | "no-models" | "unavailable";
  models: PiModelChoice[];
  defaultModel?: string;
  /** Per encoded model id speed metadata (`serviceTiers` and `serviceTierCost`) from OMP 19.4.1+. */
  speedByModel?: Record<string, OmpModelSpeedMetadata>;
  /** Initial session state flags observed from OMP `get_state` for the default model. */
  defaultState?: {
    fastModeEnabled?: boolean;
    fastModeActive?: boolean;
    slowModeSupported?: boolean;
    slowModeEnabled?: boolean;
    slowModeScope?: string;
  };
};

const unavailable = (): OmpModelCatalog => ({ status: "unavailable", models: [] });
const cache = new Map<string, { expires: number; promise: Promise<OmpModelCatalog> }>();

export function discoverOmpModels(env: NodeJS.ProcessEnv = process.env, cwd?: string, reread = false): Promise<OmpModelCatalog> {
  if (!modelDiscoveryEnabled(env)) return Promise.resolve(unavailable());
  const key = createHash("sha256").update(JSON.stringify([resolveOmpExecutable(env), env, cwd])).digest("hex");
  const current = cache.get(key);
  if (current && (reread ? current.expires === Number.POSITIVE_INFINITY : current.expires > Date.now())) return current.promise;
  const entry = { expires: Number.POSITIVE_INFINITY, promise: Promise.resolve(unavailable()) };
  entry.promise = readOmpCatalog(env, cwd).catch(unavailable).then(result => {
    entry.expires = Date.now() + 1000;
    return result;
  });
  if (cache.size >= 16 && !current) cache.delete(cache.keys().next().value!);
  cache.set(key, entry);
  return entry.promise;
}

async function readOmpCatalog(env: NodeJS.ProcessEnv, cwd?: string): Promise<OmpModelCatalog> {
  const temporary = cwd ? undefined : await mkdtemp(path.join(os.tmpdir(), "tarobird-omp-catalog-"));
  try {
    const result = await queryOmpCatalog({ launch: { command: resolveOmpExecutable(env), args: [] }, cwd: cwd ?? temporary!, env });
    const models = parsePiModels(result.models, (model: { reasoning?: unknown; thinking?: { efforts?: unknown } }) => {
      // OMP's native picker enumerates the active selectors in thinking.efforts.
      // The wire effortMap is routing metadata, and off is accepted separately.
      const efforts = model.reasoning === true ? model.thinking?.efforts : undefined;
      return PI_THINKING_LEVELS.filter(level => level === "off" || (Array.isArray(efforts) && efforts.includes(level)));
    });
    const speedByModel: Record<string, OmpModelSpeedMetadata> = {};
    for (const raw of result.models) {
      if (!raw || typeof raw.provider !== "string" || typeof raw.id !== "string") continue;
      let id: string;
      try { id = encodePiModel(raw.provider, raw.id); } catch { continue; }
      const serviceTiers = Array.isArray(raw.serviceTiers)
        ? raw.serviceTiers.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map(t => t.trim().toLowerCase())
        : undefined;
      const serviceTierCost: Record<string, number> | undefined = raw.serviceTierCost && typeof raw.serviceTierCost === "object"
        ? Object.fromEntries(
            Object.entries(raw.serviceTierCost)
              .filter(([k, v]) => typeof k === "string" && typeof v === "number" && Number.isFinite(v) && v > 0)
              .map(([k, v]) => [k.trim().toLowerCase(), v]),
          )
        : undefined;
      if (serviceTiers !== undefined || (serviceTierCost && Object.keys(serviceTierCost).length > 0)) {
        speedByModel[id] = {
          ...(serviceTiers !== undefined ? { serviceTiers } : {}),
          ...(serviceTierCost && Object.keys(serviceTierCost).length > 0 ? { serviceTierCost } : {}),
        };
      }
    }
    const defaultModel = result.current ? encodePiModel(result.current.provider, result.current.modelId) : undefined;
    const defaultState = result.state ? {
      ...(typeof result.state.fastModeEnabled === "boolean" ? { fastModeEnabled: result.state.fastModeEnabled } : {}),
      ...(typeof result.state.fastModeActive === "boolean" ? { fastModeActive: result.state.fastModeActive } : {}),
      ...(typeof result.state.slowModeSupported === "boolean" ? { slowModeSupported: result.state.slowModeSupported } : {}),
      ...(typeof result.state.slowModeEnabled === "boolean" ? { slowModeEnabled: result.state.slowModeEnabled } : {}),
      ...(typeof result.state.slowModeScope === "string" ? { slowModeScope: result.state.slowModeScope } : {}),
    } : undefined;
    return {
      status: models.length ? "ready" : "no-models",
      models,
      ...(defaultModel && models.some(model => model.id === defaultModel) ? { defaultModel } : {}),
      ...(Object.keys(speedByModel).length > 0 ? { speedByModel } : {}),
      ...(defaultState && Object.keys(defaultState).length > 0 ? { defaultState } : {}),
    };
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function resetOmpModelDiscoveryForTest(): void { cache.clear(); }
