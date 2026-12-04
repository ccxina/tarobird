import { z } from "zod";

const customAgentRequestIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const CUSTOM_ACP_AGENTS_CAPABILITY = "agents.custom-acp.v1";

export const customAgentIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "custom_agent_id_invalid");

export const customAgentPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value), "custom_agent_path_invalid");

export const customAgentArgSchema = z
  .string()
  .max(1024)
  .refine((value) => !/[\x00\r\n]/.test(value), "custom_agent_arg_invalid");

export const customAgentModelOptionSchema = z.object({
  id: z.string().min(1).max(256),
  label: z.string().max(256).optional(),
}).strict();

export const customAgentCapabilitiesSchema = z.object({
  protocolVersion: z.number().int().min(1),
  agentName: z.string().max(128).optional(),
  agentTitle: z.string().max(128).optional(),
  agentVersion: z.string().max(64).optional(),
  loadSession: z.boolean(),
  listSessions: z.boolean(),
  toolApprovals: z.boolean(),
  modelSelection: z.boolean(),
  models: z.array(customAgentModelOptionSchema).max(128),
  imagePrompt: z.boolean(),
  audioPrompt: z.boolean(),
  embeddedContext: z.boolean(),
}).strict();

export type CustomAgentCapabilities = z.infer<typeof customAgentCapabilitiesSchema>;

export const customAgentEntrySchema = z.object({
  id: customAgentIdSchema,
  name: z.string().trim().min(1).max(80),
  protocol: z.literal("acp-stdio"),
  executable: customAgentPathSchema,
  args: z.array(customAgentArgSchema).max(32),
  cwd: z.string().trim().max(4096).optional(),
  available: z.boolean(),
  resolvedExecutable: z.string().nullable(),
  verifiedAt: z.number().int().nonnegative().nullable(),
  capabilities: customAgentCapabilitiesSchema.nullable(),
}).strict();

export type CustomAgentEntry = z.infer<typeof customAgentEntrySchema>;

export const customAgentProbeInputSchema = z.object({
  executable: customAgentPathSchema,
  args: z.array(customAgentArgSchema).max(32).default([]),
  cwd: z.string().trim().max(4096).optional(),
}).strict();

export type CustomAgentProbeInput = z.infer<typeof customAgentProbeInputSchema>;

export const customAgentProbeFailureCodeSchema = z.enum([
  "executable_not_found",
  "executable_not_executable",
  "cwd_not_found",
  "spawn_failed",
  "handshake_timeout",
  "protocol_incompatible",
  "process_exited",
]);

export type CustomAgentProbeFailureCode = z.infer<typeof customAgentProbeFailureCodeSchema>;

export const customAgentProbeResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    resolvedExecutable: z.string(),
    capabilities: customAgentCapabilitiesSchema,
    elapsedMs: z.number().int().nonnegative(),
  }).strict(),
  z.object({
    ok: z.literal(false),
    code: customAgentProbeFailureCodeSchema,
    message: z.string().max(1000),
    stderrTail: z.string().max(1000).optional(),
  }).strict(),
]);

export type CustomAgentProbeResult = z.infer<typeof customAgentProbeResultSchema>;

export const customAgentSaveInputSchema = z.object({
  requestId: customAgentRequestIdSchema,
  revision: z.string().min(1).max(100),
  agent: z.object({
    id: customAgentIdSchema,
    name: z.string().trim().min(1).max(80),
    executable: customAgentPathSchema,
    args: z.array(customAgentArgSchema).max(32).default([]),
    cwd: z.string().trim().max(4096).optional(),
  }).strict(),
}).strict();

export type CustomAgentSaveInput = z.infer<typeof customAgentSaveInputSchema>;

export const customAgentDeleteInputSchema = z.object({
  requestId: customAgentRequestIdSchema,
  revision: z.string().min(1).max(100),
}).strict();

export type CustomAgentDeleteInput = z.infer<typeof customAgentDeleteInputSchema>;

export const customAgentsStateSchema = z.object({
  revision: z.string(),
  receipt: z.object({ requestId: z.string(), revision: z.string() }).nullable(),
  agents: z.array(customAgentEntrySchema),
}).strict();

export type CustomAgentsState = z.infer<typeof customAgentsStateSchema>;

/** Parse an argument string supporting single/double quotes and backslash escapes. */
export function parseCustomAgentArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === "\\" && i + 1 < raw.length) { current += raw[++i]!; }
      else current += ch;
      continue;
    }
    if (ch === "'") { inSingle = true; hasToken = true; continue; }
    if (ch === '"') { inDouble = true; hasToken = true; continue; }
    if (ch === "\\" && i + 1 < raw.length) { current += raw[++i]!; hasToken = true; continue; }
    if (/\s/.test(ch)) {
      if (hasToken) { args.push(current); current = ""; hasToken = false; }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

export function formatCustomAgentArgs(args: readonly string[]): string {
  return args.map((arg) => (/[\s"'\\]/.test(arg) || arg === "" ? JSON.stringify(arg) : arg)).join(" ");
}
