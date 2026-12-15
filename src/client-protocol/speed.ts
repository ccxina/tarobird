import { z } from "zod";

/** Host/Bot native speed mode settings (independent of model and reasoning effort). */
export const SPEED_SETTINGS_CAPABILITY = "speed.settings.v1";

const idSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

/** Native speed tier identifiers across supported engines.
 * - `""`: follow engine default (no explicit TaroBird override).
 * - `"default"`: explicit standard / off (overrides a prior session tier or CLI config default).
 * - `"priority"`: Codex / OMP native Fast tier (legacy Codex `"fast"` normalizes here).
 * - `"ultrafast"`: Codex / OMP native Ultrafast tier (model/account gated).
 * - `"flex"`: Codex / OMP native Slow / Flex tier (lower cost, higher latency).
 * - `"fast"`: Claude Code native Fast mode (`--settings '{"fastMode":true}'`).
 */
export const speedTierIdSchema = z.enum(["", "default", "priority", "ultrafast", "flex", "fast"]);
export type SpeedTierId = z.infer<typeof speedTierIdSchema>;

export const speedBillingImpactSchema = z.enum(["standard", "higher", "lower"]);
export type SpeedBillingImpact = z.infer<typeof speedBillingImpactSchema>;

export const speedReasonCodeSchema = z.enum([
  "engine_unsupported",
  "cli_capability_unavailable",
  "model_unsupported",
  "tier_unsupported_for_model",
  "sdk_opt_in_required",
  "org_disabled",
  "billing_unavailable",
  "rate_limited",
  "cooldown",
  "session_fallback",
  "worker_deferred",
  "no_live_session",
]);
export type SpeedReasonCode = z.infer<typeof speedReasonCodeSchema>;

export const speedTierOptionSchema = z.object({
  id: speedTierIdSchema,
  /** Native display name advertised by the CLI (e.g. "Fast", "Ultrafast", "Slow (Flex)", "Standard"). */
  label: z.string().min(1).max(80),
  /** Native description advertised by the CLI, if any. */
  description: z.string().max(240).optional(),
  /** Cost/usage direction relative to standard tier. */
  billingImpact: speedBillingImpactSchema,
  /** Optional native usage/cost multiplier advertised by the CLI (e.g. OMP serviceTierCost). */
  costMultiplier: z.number().positive().max(1000).optional(),
  /** Whether the currently active model/session advertises eligibility for this tier. */
  eligible: z.boolean(),
  /** Native eligibility or fallback note when unavailable or restricted. */
  reason: z.string().max(240).optional(),
}).strict();
export type SpeedTierOption = z.infer<typeof speedTierOptionSchema>;

export const speedSettingsSchema = z.object({
  supported: z.boolean(),
  scope: z.enum(["bot", "conversation"]),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  engine: z.enum(["codex", "claude", "kimi", "deepseek", "antigravity", "pi", "omp", "opencode", "custom-acp"]),
  /** Model currently governing speed eligibility (live session model if available, else Bot config). */
  model: z.string().max(512),
  /** Configured override in TaroBird (`""` = follow default, `"default"` = explicit off, or native tier id). */
  configured: speedTierIdSchema,
  /** Effective tier resolved from the live session, CLI catalog, or fallback state. */
  effective: speedTierIdSchema,
  effectiveStatus: z.enum(["active", "off", "fallback", "unverified"]),
  /** Native eligibility/fallback/disabled reason when available. */
  reason: z.string().max(300).optional(),
  reasonCode: speedReasonCodeSchema.optional(),
  capabilitySource: z.enum(["live_session", "cli_catalog", "fallback", "unsupported"]),
  tiers: z.array(speedTierOptionSchema).max(16),
  activeTurns: z.number().int().nonnegative(),
  liveObserved: z.boolean().optional(),
}).strict();
export type SpeedSettings = z.infer<typeof speedSettingsSchema>;

export const speedPatchSchema = z.object({
  revision: speedSettingsSchema.shape.revision,
  tier: speedTierIdSchema,
  conversationId: idSchema.optional(),
}).strict();
export type SpeedPatch = z.infer<typeof speedPatchSchema>;

export const speedErrorSchema = z.enum([
  "speed_unsupported",
  "speed_conflict",
  "speed_tier_unsupported",
  "speed_model_unsupported",
  "speed_config_unreadable",
  "speed_engine_changed",
  "speed_session_busy",
  "speed_session_unavailable",
  "speed_apply_failed",
]);
export type SpeedError = z.infer<typeof speedErrorSchema>;

export const speedResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), settings: speedSettingsSchema }).strict(),
  z.object({ ok: z.literal(false), error: speedErrorSchema, detail: z.string().max(300).optional() }).strict(),
]);
export type SpeedResult = z.infer<typeof speedResultSchema>;

/** Engines with a verified native speed/service-tier control independent of model & effort. */
export function supportsNativeSpeedEngine(engine: string | undefined): engine is "codex" | "claude" | "omp" {
  return engine === "codex" || engine === "claude" || engine === "omp";
}

/** Normalize legacy/alias Codex service tier values onto Codex 0.172.0's canonical IDs. */
export function normalizeCodexServiceTier(value: unknown): "priority" | "ultrafast" | "flex" | "default" | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "fast":
    case "priority":
      return "priority";
    case "ultrafast":
      return "ultrafast";
    case "flex":
      return "flex";
    case "default":
      return "default";
    default:
      return undefined;
  }
}

/** Normalize OMP service tier values onto OMP 19.4.1's canonical IDs. */
export function normalizeOmpServiceTier(value: unknown): "priority" | "ultrafast" | "flex" | "default" | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "fast":
    case "priority":
      return "priority";
    case "ultrafast":
      return "ultrafast";
    case "flex":
    case "slow":
      return "flex";
    case "default":
    case "none":
    case "off":
      return "default";
    default:
      return undefined;
  }
}
