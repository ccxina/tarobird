import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import { deepseekSourceErrorSchema, deepseekSourcePatchSchema, type deepseekSourceResultSchema } from "../client-protocol/bots.js";
import { ConfigFileSchema, type ConfigFile } from "../state/config-file-schema.js";
import { updateInstanceConfig } from "../state/instance-config.js";
import { DEEPSEEK_DESKTOP_SOURCE_UNAVAILABLE, resolveDeepSeekConfigHome } from "./deepseek-config-source.js";

function parseConfig(raw: unknown): ConfigFile {
  const config = ConfigFileSchema.safeParse(raw);
  if (!config.success) throw new Error("deepseek_source_config_unreadable");
  return config.data;
}

function snapshot(config: ConfigFile) {
  if (config.engine !== "deepseek") throw new Error("deepseek_source_wrong_engine");
  const source = config.deepseekConfigSource ?? "web";
  const revision = createHash("sha256").update(JSON.stringify([source, config._deepseekSourceRevision ?? null])).digest("hex");
  return { source, revision };
}

/** Both managed and separately run Gateways persist the same Bot-level setting. */
export async function deepseekSourceSettings(
  stateDir: string, env: NodeJS.ProcessEnv, patch?: unknown, beforeWrite?: () => Promise<void>,
): Promise<z.infer<typeof deepseekSourceResultSchema>> {
  try {
    const file = path.join(stateDir, "config.json");
    const raw = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined);
    let current = snapshot(parseConfig(raw));
    const input = patch === undefined ? undefined : deepseekSourcePatchSchema.parse(patch);
    if (input && input.revision !== current.revision) throw new Error("deepseek_source_conflict");
    const selected = input?.source ?? current.source;
    const available = await resolveDeepSeekConfigHome(env, selected).then(
      home => selected === "desktop" || stat(path.join(home, "profiles")).then(info => info.isDirectory(), () => false),
      () => false,
    );
    if (input && selected !== current.source) {
      if (!available) throw new Error(selected === "desktop" ? DEEPSEEK_DESKTOP_SOURCE_UNAVAILABLE : "deepseek_web_source_unavailable");
      await beforeWrite?.();
      current = await updateInstanceConfig(stateDir, latest => {
        if (snapshot(parseConfig(latest)).revision !== input.revision) throw new Error("deepseek_source_conflict");
        latest.deepseekConfigSource = selected;
        // Preferences belong to the old catalog. Follow the new source's defaults.
        delete latest.model;
        delete latest.effort;
        latest._clientEffortRevision = latest._deepseekSourceRevision = randomUUID();
        return snapshot(parseConfig(latest));
      });
    }
    return { ok: true, settings: { ...current, available } };
  } catch (error) {
    const code = deepseekSourceErrorSchema.safeParse(error instanceof Error ? error.message : "");
    if (!code.success) throw error;
    return { ok: false, error: code.data };
  }
}
