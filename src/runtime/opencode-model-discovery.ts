import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EFFORT_LEVELS, type EffortLevel } from "../state/config-file-schema.js";
import type { ModelSettings } from "../client-protocol/model.js";
import { spawnEngine } from "./engine-process.js";
import { modelDiscoveryEnabled } from "./cli-model-discovery.js";
import { ModelDiscoveryCache } from "./model-discovery-cache.js";
import { resolveOpenCodeExecutable } from "./opencode-executable.js";
import { killProcessTree } from "../codex/process-tree.js";
import {
  OPENCODE_EFFORT_LEVELS,
  isValidOpenCodeModelId,
  parseOpenCodeModelId,
} from "../codex/opencode-models.js";

export { OPENCODE_EFFORT_LEVELS, isValidOpenCodeModelId, parseOpenCodeModelId };

export type OpenCodeModelChoice = ModelSettings["choices"][number];

export type OpenCodeModelCatalog = {
  status: "ready" | "no-models" | "unavailable";
  models: OpenCodeModelChoice[];
  defaultModel?: string;
};

const OPENCODE_EFFORT_SET: ReadonlySet<string> = new Set(OPENCODE_EFFORT_LEVELS);
const MAX_PROBED_MODELS = 64;
const ACP_DISCOVERY_TIMEOUT_MS = 10_000;
const MODELS_CLI_TIMEOUT_MS = 8_000;

/** Map TaroBird effort levels to OpenCode ACP `effort` config option values. */
export function toOpenCodeEffort(effort: string | undefined): string {
  const trimmed = effort?.trim().toLowerCase() ?? "";
  if (!trimmed) return "default";
  if (trimmed === "off") return "none";
  return trimmed;
}

/** Map OpenCode ACP `effort` config option values to TaroBird effort levels. */
export function fromOpenCodeEffort(value: string | undefined): EffortLevel | "" | undefined {
  const trimmed = value?.trim().toLowerCase() ?? "";
  if (!trimmed || trimmed === "default") return "";
  if (trimmed === "none") return "off";
  if (OPENCODE_EFFORT_SET.has(trimmed) && EFFORT_LEVELS.includes(trimmed as EffortLevel)) {
    return trimmed as EffortLevel;
  }
  return undefined;
}

type AcpConfigOption = {
  id?: string;
  category?: string | null;
  currentValue?: string;
  options?: Array<{ value?: string; name?: string }>;
};

export function parseOpenCodeEffortOptions(configOptions: readonly AcpConfigOption[] | undefined): (EffortLevel | "")[] {
  const effortOption = configOptions?.find((opt) => opt.id === "effort" || opt.category === "thought_level");
  const seen = new Set<EffortLevel | "">([""]);
  const levels: (EffortLevel | "")[] = [""];
  if (!effortOption?.options?.length) return levels;
  for (const option of effortOption.options) {
    const mapped = fromOpenCodeEffort(option.value);
    if (mapped !== undefined && !seen.has(mapped)) {
      seen.add(mapped);
      levels.push(mapped);
    }
  }
  // Keep canonical TaroBird ordering: "" first, then EFFORT_LEVELS order.
  return levels.sort((a, b) => {
    if (a === "") return -1;
    if (b === "") return 1;
    return EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b);
  });
}

const unavailable = (): OpenCodeModelCatalog => ({ status: "unavailable", models: [] });
const cache = new ModelDiscoveryCache<OpenCodeModelCatalog>();

export type OpenCodeCatalogReader = (env: NodeJS.ProcessEnv, cwd?: string) => Promise<OpenCodeModelCatalog>;

let customReader: OpenCodeCatalogReader | undefined;

export function setOpenCodeCatalogReaderForTest(reader: OpenCodeCatalogReader | undefined): void {
  customReader = reader;
  cache.clear();
}

export function resetOpenCodeModelDiscoveryForTest(): void {
  customReader = undefined;
  cache.clear();
}

export function discoverOpenCodeModels(
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  reread = false,
): Promise<OpenCodeModelCatalog> {
  if (!modelDiscoveryEnabled(env) && !customReader) return Promise.resolve(unavailable());
  const executable = resolveOpenCodeExecutable(env);
  const key = createHash("sha256").update(JSON.stringify([
    executable,
    env.OPENCODE_CONFIG ?? "",
    env.OPENCODE_CONFIG_DIR ?? "",
    env.OPENCODE_CONFIG_CONTENT ?? "",
    env.HOME ?? "",
    env.USERPROFILE ?? "",
    env.XDG_CONFIG_HOME ?? "",
    env.XDG_DATA_HOME ?? "",
    env.LOCALAPPDATA ?? "",
    cwd ?? "",
  ])).digest("hex");
  return cache.get(key, reread, () => (customReader ?? readOpenCodeCatalog)(env, cwd).catch(unavailable));
}

async function readOpenCodeCatalog(env: NodeJS.ProcessEnv, cwd?: string): Promise<OpenCodeModelCatalog> {
  const acpResult = await readOpenCodeCatalogViaAcp(env, cwd).catch(() => undefined);
  if (acpResult && acpResult.status !== "unavailable") return acpResult;
  return readOpenCodeCatalogViaModelsCli(env, cwd).catch(unavailable);
}

async function readOpenCodeCatalogViaAcp(env: NodeJS.ProcessEnv, cwd?: string): Promise<OpenCodeModelCatalog> {
  const executable = resolveOpenCodeExecutable(env);
  const temporary = cwd ? undefined : await mkdtemp(path.join(os.tmpdir(), "tarobird-opencode-catalog-"));
  const workDir = cwd ?? temporary!;
  try {
    return await new Promise<OpenCodeModelCatalog>((resolve) => {
      let settled = false;
      let child: ReturnType<typeof spawnEngine>;
      try {
        child = spawnEngine(executable, ["acp"], {
          cwd: workDir,
          env,
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        });
      } catch {
        resolve(unavailable());
        return;
      }

      let closing: OpenCodeModelCatalog | undefined;
      let deleteTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = (catalog: OpenCodeModelCatalog) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(deleteTimer);
        try { child.stdin?.end(); } catch { /* ignore */ }
        if (child.exitCode === null && child.signalCode === null) {
          killProcessTree(child.pid, { graceMs: 500 });
        }
        resolve(catalog);
      };

      // Every exit path (done, timeout, close, error) ends here. Once a probe session exists,
      // ask OpenCode to delete it first, best effort, so it never stays in the user's session list.
      const finish = (catalog: OpenCodeModelCatalog) => {
        if (settled) return;
        if (closing || !sessionId || child.exitCode !== null || child.signalCode !== null || !child.stdin?.writable) {
          stop(closing ?? catalog);
          return;
        }
        closing = catalog;
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9999, method: "session/delete", params: { sessionId } })}\n`);
        } catch {
          stop(catalog);
          return;
        }
        deleteTimer = setTimeout(() => stop(catalog), 350);
        deleteTimer.unref?.();
      };

      const deadline = Date.now() + ACP_DISCOVERY_TIMEOUT_MS;
      const timer = setTimeout(() => finish(unavailable()), ACP_DISCOVERY_TIMEOUT_MS);
      timer.unref?.();

      const send = (payload: Record<string, unknown>) => {
        if (settled || closing || !child.stdin || child.killed) return;
        try { child.stdin.write(`${JSON.stringify(payload)}\n`); } catch { finish(unavailable()); }
      };

      let buffer = "";
      let sessionId: string | undefined;
      let defaultModel: string | undefined;
      let rawModels: Array<{ id: string; label?: string }> = [];
      const effortsByModel = new Map<string, (EffortLevel | "")[]>();
      let probeIndex = 0;

      const buildCatalog = (): OpenCodeModelCatalog => {
        const models: OpenCodeModelChoice[] = rawModels.map((item) => {
          const parsed = parseOpenCodeModelId(item.id);
          return {
            id: item.id,
            ...(item.label ? { label: item.label } : {}),
            ...(parsed?.provider ? { provider: parsed.provider } : {}),
            modelId: parsed?.modelId ?? item.id,
            efforts: effortsByModel.get(item.id) ?? [""],
          };
        });
        return {
          status: models.length > 0 ? "ready" : "no-models",
          models,
          ...(defaultModel && models.some((m) => m.id === defaultModel) ? { defaultModel } : {}),
        };
      };

      const finalizeAndDelete = () => finish(buildCatalog());

      const probeNextModel = () => {
        while (probeIndex < rawModels.length) {
          const candidate = rawModels[probeIndex]!;
          if (effortsByModel.has(candidate.id)) {
            probeIndex++;
            continue;
          }
          if (probeIndex >= MAX_PROBED_MODELS || Date.now() + 1_200 >= deadline) {
            finalizeAndDelete();
            return;
          }
          send({
            jsonrpc: "2.0",
            id: 100 + probeIndex,
            method: "session/set_config_option",
            params: { sessionId, configId: "model", value: candidate.id },
          });
          return;
        }
        finalizeAndDelete();
      };

      child.stdin?.on("error", () => finish(rawModels.length > 0 ? buildCatalog() : unavailable()));
      child.stdout?.on("error", () => finish(rawModels.length > 0 ? buildCatalog() : unavailable()));
      child.on("error", () => finish(unavailable()));
      child.on("close", () => finish(rawModels.length > 0 ? buildCatalog() : unavailable()));
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        buffer += chunk.toString();
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line) continue;
          let msg: { id?: number; result?: Record<string, unknown>; error?: unknown };
          try { msg = JSON.parse(line); } catch { continue; }
          if (closing && msg.id !== 9999) continue;
          if (msg.id === 1) {
            if (msg.error) { finish(unavailable()); return; }
            send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: workDir, mcpServers: [] } });
          } else if (msg.id === 2) {
            if (msg.error || !msg.result) { finish(unavailable()); return; }
            sessionId = typeof msg.result.sessionId === "string" ? msg.result.sessionId : undefined;
            const configOptions = Array.isArray(msg.result.configOptions) ? msg.result.configOptions as AcpConfigOption[] : [];
            const modelOption = configOptions.find((opt) => opt.id === "model" || opt.category === "model");
            defaultModel = typeof modelOption?.currentValue === "string" && modelOption.currentValue.trim()
              ? modelOption.currentValue.trim()
              : undefined;
            const seen = new Set<string>();
            for (const opt of modelOption?.options ?? []) {
              const id = typeof opt.value === "string" ? opt.value.trim() : "";
              if (!id || !isValidOpenCodeModelId(id) || seen.has(id)) continue;
              seen.add(id);
              const label = typeof opt.name === "string" && opt.name.trim() ? opt.name.trim() : undefined;
              rawModels.push({ id, ...(label ? { label } : {}) });
            }
            if (defaultModel && seen.has(defaultModel)) {
              effortsByModel.set(defaultModel, parseOpenCodeEffortOptions(configOptions));
            }
            if (!sessionId || rawModels.length === 0) {
              finalizeAndDelete();
            } else {
              probeNextModel();
            }
          } else if (typeof msg.id === "number" && msg.id >= 100 && msg.id < 9999) {
            const idx = msg.id - 100;
            const entry = rawModels[idx];
            if (entry) {
              const configOptions = msg.result && Array.isArray(msg.result.configOptions)
                ? msg.result.configOptions as AcpConfigOption[]
                : undefined;
              effortsByModel.set(entry.id, parseOpenCodeEffortOptions(configOptions));
            }
            probeIndex = idx + 1;
            probeNextModel();
          } else if (msg.id === 9999) {
            finish(buildCatalog());
          }
        }
      });

      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientInfo: { name: "tarobird-catalog", version: "0.1.0" }, clientCapabilities: {} },
      });
    });
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function readOpenCodeCatalogViaModelsCli(env: NodeJS.ProcessEnv, cwd?: string): Promise<OpenCodeModelCatalog> {
  const executable = resolveOpenCodeExecutable(env);
  return await new Promise<OpenCodeModelCatalog>((resolve) => {
    let settled = false;
    let stdout = "";
    let child: ReturnType<typeof spawnEngine>;
    try {
      child = spawnEngine(executable, ["models"], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve(unavailable());
      return;
    }
    const finish = (catalog: OpenCodeModelCatalog) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid, { graceMs: 500 });
      resolve(catalog);
    };
    const timer = setTimeout(() => finish(unavailable()), MODELS_CLI_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < 512 * 1024) stdout += chunk.toString();
    });
    child.stdout?.on("error", () => finish(unavailable()));
    child.on("error", () => finish(unavailable()));
    child.on("close", (code) => {
      if (code !== 0) { finish(unavailable()); return; }
      const seen = new Set<string>();
      const models: OpenCodeModelChoice[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const id = rawLine.trim();
        if (!id || !id.includes("/") || !isValidOpenCodeModelId(id) || seen.has(id)) continue;
        seen.add(id);
        const parsed = parseOpenCodeModelId(id);
        models.push({
          id,
          ...(parsed?.provider ? { provider: parsed.provider } : {}),
          modelId: parsed?.modelId ?? id,
          efforts: [""],
        });
      }
      finish({ status: models.length > 0 ? "ready" : "no-models", models });
    });
  });
}
