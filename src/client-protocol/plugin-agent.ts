import { z } from "zod";

/** Host-brokered bidirectional live Plugin ↔ Bot RPC / MCP capability.
 * Keeps plugins 100% sandboxed (opaque origin, connect-src 'none', zero tokens)
 * while letting user-authorized plugins expose typed live tools to the active
 * conversation's Bot via the TaroBird Hub. */
export const PLUGIN_AGENT_HOST_CAPABILITY = "plugin.agent.v1";
export const PLUGIN_AGENT_PROTOCOL_VERSION = 1 as const;

export const MAX_PLUGIN_AGENT_TOOLS = 24;
export const MAX_PLUGIN_AGENT_SCHEMA_BYTES = 16 * 1024;
export const MAX_PLUGIN_AGENT_STATE_BYTES = 32 * 1024;
export const MAX_PLUGIN_AGENT_RESULT_BYTES = 512 * 1024;

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

function fitsJsonBytes(value: unknown, maxBytes: number): boolean {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" && utf8ByteLength(serialized) <= maxBytes;
  } catch {
    return false;
  }
}

export const pluginAgentIdSchema = z.string().min(3).max(80).regex(/^[a-z0-9][a-z0-9._-]{1,78}[a-z0-9]$/);
export const pluginAgentToolNameSchema = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_.-]{0,63}$/);
const wireIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const pluginAgentToolAnnotationsSchema = z.object({
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
}).strict();

export const pluginAgentToolSchema = z.object({
  name: pluginAgentToolNameSchema,
  description: z.string().trim().min(1).max(512),
  inputSchema: z.record(z.string(), z.unknown())
    .default({ type: "object", properties: {} })
    .refine((value) => fitsJsonBytes(value, MAX_PLUGIN_AGENT_SCHEMA_BYTES), "plugin_agent_schema_too_large"),
  annotations: pluginAgentToolAnnotationsSchema.optional(),
}).strict();
export type PluginAgentToolDefinition = z.infer<typeof pluginAgentToolSchema>;

export const pluginAgentToolsListSchema = z.array(pluginAgentToolSchema)
  .min(1)
  .max(MAX_PLUGIN_AGENT_TOOLS)
  .refine((tools) => {
    const seen = new Set<string>();
    for (const tool of tools) {
      if (seen.has(tool.name)) return false;
      seen.add(tool.name);
    }
    return true;
  }, "plugin_agent_duplicate_tool_name");

export const pluginAgentStateSchema = z.record(z.string(), z.unknown())
  .refine((value) => fitsJsonBytes(value, MAX_PLUGIN_AGENT_STATE_BYTES), "plugin_agent_state_too_large");
export type PluginAgentState = z.infer<typeof pluginAgentStateSchema>;

export const pluginAgentTokenRequestSchema = z.object({
  pluginId: pluginAgentIdSchema,
  pluginTitle: z.string().trim().min(1).max(120).optional(),
  conversationId: wireIdSchema,
  windowId: wireIdSchema,
  tabId: wireIdSchema,
  clientId: wireIdSchema,
  tools: pluginAgentToolsListSchema,
  state: pluginAgentStateSchema.nullable().optional(),
  renewToken: z.string().min(1).max(256).optional(),
}).strict();
export type PluginAgentTokenRequest = z.infer<typeof pluginAgentTokenRequestSchema>;

export const pluginAgentAttachFrameSchema = z.object({
  v: z.literal(1),
  type: z.literal("plugin.agent.attach"),
  token: z.string().min(1).max(256),
  clientId: z.string().min(1).max(128),
}).strict();

export const pluginAgentDetachFrameSchema = z.object({
  v: z.literal(1),
  type: z.literal("plugin.agent.detach"),
  token: z.string().min(1).max(256),
  clientId: z.string().min(1).max(128),
}).strict();

export const pluginAgentEventFrameSchema = z.object({
  v: z.literal(1),
  type: z.literal("plugin.agent.event"),
  clientId: z.string().min(1).max(128),
  event: z.enum(["hello", "tool_call", "tool_cancel", "closed"]),
  data: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type PluginAgentEventFrame = z.infer<typeof pluginAgentEventFrameSchema>;

export const pluginAgentTurnSummarySchema = z.object({
  pluginId: pluginAgentIdSchema,
  tabId: wireIdSchema,
  title: z.string().max(120).optional(),
  tools: z.array(pluginAgentToolNameSchema).max(MAX_PLUGIN_AGENT_TOOLS),
}).strict();
export type PluginAgentTurnSummary = z.infer<typeof pluginAgentTurnSummarySchema>;

export const pluginAgentResultPayloadSchema = z.object({
  requestId: z.string().min(1).max(128),
  result: z.unknown().optional(),
  error: z.object({ code: z.string().max(128), message: z.string().max(512) }).strict().optional(),
}).strict().refine(
  (body) => body.result === undefined || fitsJsonBytes(body.result, MAX_PLUGIN_AGENT_RESULT_BYTES),
  "plugin_agent_result_too_large",
);
