import { permissionChoiceSchema } from "./permissions.js";
import type { PermissionChoice, PermissionOption } from "../state/permission-options.js";
import { z } from "zod";
import { EFFORT_LEVELS } from "../state/config-file-schema.js";
import { deepseekConfigSourceSchema } from "../state/deepseek-config-source.js";
import { idSchema } from "./index.js";
import { botRoleSchema, dispatcherSettingsSchema } from "./dispatch.js";
import { customAgentIdSchema, type CustomAgentEntry } from "./custom-agents.js";

// Shared HTTP contract. Keep host process, database and filesystem imports out
// of this module so clients can build with only their own dependencies.
export const createBotSchema = z.object({
  requestId: idSchema,
  name: z.string().trim().min(1).max(100),
  engine: z.enum(["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp", "opencode", "custom-acp"]),
  customAgentId: customAgentIdSchema.optional(),
  model: z.string().trim().max(512),
  effort: z.enum(["", ...EFFORT_LEVELS]),
  permission: permissionChoiceSchema.optional(),
  deepseekConfigSource: deepseekConfigSourceSchema.optional(),
  workspace: z.string().trim().max(4096).default(""),
  // Optional and omitted for ordinary Bots: the stored specification of an
  // existing Bot must stay byte-identical for idempotent retries.
  role: botRoleSchema.optional(),
  dispatcher: dispatcherSettingsSchema.optional(),
}).strict().refine(input => input.engine === "pi" || input.engine === "omp" || input.engine === "opencode" || input.engine === "deepseek" || input.model.length <= 128, { message: "model_id_too_long", path: ["model"] })
  .refine(input => (input.engine !== "pi" && input.engine !== "omp" && input.engine !== "custom-acp") || input.role !== "dispatcher", { message: "pi_dispatcher_unsupported", path: ["role"] })
  .refine(input => input.engine === "custom-acp" ? Boolean(input.customAgentId) : !input.customAgentId, { message: "custom_agent_id_mismatch", path: ["customAgentId"] })
  .refine(input => !input.deepseekConfigSource || input.engine === "deepseek", { message: "deepseek_source_requires_deepseek", path: ["deepseekConfigSource"] })
  .refine(input => !input.dispatcher || input.role === "dispatcher", { message: "dispatcher_settings_require_role", path: ["dispatcher"] });

export type CreateBotInput = z.infer<typeof createBotSchema>;
// Read legacy CLI-registered names verbatim so the compare-and-set baseline is
// exact; newly saved names use the same limits as Bot creation.
export const botNameSchema = z.object({ name: z.string() }).strict();
export const renameBotSchema = z.object({ name: z.string().trim().min(1).max(100) }).extend({ expectedName: z.string() }).strict();
export type RenameBotInput = z.infer<typeof renameBotSchema>;
// GET and POST opt in so earlier clients retain their catalog and error contracts.
export const BOT_CATALOG_FAILURE_REASON_QUERY = "includeCatalogFailureReason";
export const BOT_CATALOG_WORKSPACE_METADATA_QUERY = "includeWorkspaceMetadata";
export const BOT_CATALOG_DEFER_DEEPSEEK_QUERY = "deferDeepseek";
export type BotCatalogFailureReason = "timeout" | "provider_failure";
export type BotCatalog = {
  /** Absolute root on the Host, including the default drive for rooted Windows paths. */
  workspacePathRoot?: string;
  managedPrivateWorkspaces?: { botId: string; path: string }[];
  deepseekConfigSource?: z.infer<typeof deepseekConfigSourceSchema>;
  engines: {
    id: CreateBotInput["engine"];
    available: boolean;
    /** True when the Host OS/platform does not support this engine (distinct from an uninstalled CLI). */
    platformUnsupported?: true;
    models: { id: string; label?: string; provider?: string; modelId?: string; efforts: string[] }[];
    defaultModel: string;
    defaultEffort: string;
    deepseekSourceUnavailable?: true;
    catalogStatus?: "ready" | "no-models" | "unavailable";
    catalogFailureReason?: BotCatalogFailureReason;
    /** Availability was checked; read this engine’s models before enabling creation. */
    catalogDeferred?: true;
    permissions?: { defaultChoice: PermissionChoice; choices: PermissionOption[] };
  }[];
  customAgents?: CustomAgentEntry[];
};

/** The confirmation is bound to the name the owner actually reviewed. */
export const deleteBotSchema = z.object({ expectedName: z.string().min(1), confirm: z.literal(true) }).strict();
export type DeleteBotInput = z.infer<typeof deleteBotSchema>;

export const deepseekSourceSettingsSchema = z.object({
  source: deepseekConfigSourceSchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  available: z.boolean(),
}).strict();
export const deepseekSourcePatchSchema = deepseekSourceSettingsSchema.pick({ source: true, revision: true });

export const deepseekSourceErrorSchema = z.enum([
  "deepseek_source_config_unreadable", "deepseek_source_wrong_engine", "deepseek_source_conflict",
  "deepseek_desktop_source_unavailable", "deepseek_web_source_unavailable",
]);
export const deepseekSourceResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), settings: deepseekSourceSettingsSchema }).strict(),
  z.object({ ok: z.literal(false), error: deepseekSourceErrorSchema }).strict(),
]);
