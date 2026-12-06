import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  normalizeCodexServiceTier,
  normalizeOmpServiceTier,
  speedErrorSchema,
  speedPatchSchema,
  supportsNativeSpeedEngine,
  type SpeedError,
  type SpeedReasonCode,
  type SpeedResult,
  type SpeedSettings,
  type SpeedTierId,
  type SpeedTierOption,
} from "../client-protocol/speed.js";
import type { EngineObservedSpeedState } from "../codex/adapter.js";
import { loadCodexUserDefaults } from "../codex/user-defaults.js";
import { ConfigFileSchema, type ConfigFile } from "../state/config-file-schema.js";
import { withFileMutex } from "../state/file-mutex.js";
import type { InstanceEngine } from "../state/instance-config.js";
import { discoverCliModels, type DiscoveredModel, type DiscoveredModels, type DiscoveredServiceTier } from "./cli-model-discovery.js";
import { discoverOmpModels, type OmpModelCatalog } from "./omp-model-discovery.js";

import { assertSettingsWriteActive, writeSettingsJsonAtomically, type SettingsWriteCancellation } from "./settings-write.js";

const SPEED_OBSERVATION_MS = 4_000;

export interface SpeedSessionBridge {
  getSpeedState?(): Promise<EngineObservedSpeedState | null>;
  setSpeedState?(tier: SpeedTierId, cancel?: SettingsWriteCancellation, expectedModel?: string): Promise<{ ok: true; state: EngineObservedSpeedState } | { ok: false; error: SpeedError; detail?: string }>;
}

async function readConfig(file: string): Promise<ConfigFile> {
  try { return ConfigFileSchema.parse(JSON.parse(await readFile(file, "utf8"))); }
  catch { throw new Error("speed_config_unreadable"); }
}

async function observeSpeedForWrite(
  bridge: SpeedSessionBridge | undefined,
  cancel?: SettingsWriteCancellation,
): Promise<EngineObservedSpeedState | null> {
  if (!bridge?.getSpeedState) return null;
  assertSettingsWriteActive(cancel);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const expired = new Promise<never>((_resolve, reject) => {
      onAbort = () => { reject(cancel?.signal?.reason ?? new Error("gateway_call_timeout")); };
      cancel?.signal?.addEventListener("abort", onAbort, { once: true });
      const remaining = cancel?.deadlineAt === undefined ? Infinity : cancel.deadlineAt - Date.now();
      timer = setTimeout(() => reject(new Error("speed_session_unavailable")), Math.min(SPEED_OBSERVATION_MS, remaining));
      timer.unref();
    });
    const observed = await Promise.race([bridge.getSpeedState(), expired]);
    assertSettingsWriteActive(cancel);
    return observed;
  } catch {
    assertSettingsWriteActive(cancel);
    throw new Error("speed_session_unavailable");
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) cancel?.signal?.removeEventListener("abort", onAbort);
  }
}

function makeRevision(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Claude Code's own `fast_mode_disabled_reason` values (2.1.337 schema). Account and provider answers block
 * enabling Fast; the rest describe a check that has not settled or the SDK opt-in, which TaroBird supplies. */
const CLAUDE_NATIVE_FAST_REASONS: Readonly<Record<string, { code: SpeedReasonCode; blocksEnable: boolean }>> = {
  extra_usage_disabled: { code: "billing_unavailable", blocksEnable: true },
  free: { code: "billing_unavailable", blocksEnable: true },
  preference: { code: "org_disabled", blocksEnable: true },
  model_not_allowed: { code: "model_unsupported", blocksEnable: true },
  not_first_party: { code: "cli_capability_unavailable", blocksEnable: true },
  disabled_by_env: { code: "cli_capability_unavailable", blocksEnable: true },
  sdk_opt_in_required: { code: "sdk_opt_in_required", blocksEnable: false },
  pending: { code: "session_fallback", blocksEnable: false },
  network_error: { code: "session_fallback", blocksEnable: false },
  unknown: { code: "session_fallback", blocksEnable: false },
};

/** Readable text for native answers the client shows verbatim (codes it localizes keep the native code). */
const CLAUDE_NATIVE_FAST_REASON_TEXT: Readonly<Record<string, string>> = {
  model_not_allowed: "The current Claude model is not in this organization's allowed models, so Fast mode is unavailable.",
  not_first_party: "Fast mode is not available on this Claude Code provider.",
  disabled_by_env: "Fast mode is disabled in this Claude Code environment.",
};

function classifyClaudeDisabledReason(reason: string | undefined): { code?: SpeedReasonCode; blocksEnable: boolean } {
  if (!reason) return { blocksEnable: false };
  const lower = reason.toLowerCase();
  const native = CLAUDE_NATIVE_FAST_REASONS[lower];
  if (native) return native;
  if (/org|enterprise|admin|policy|disabled_by/.test(lower)) return { code: "org_disabled", blocksEnable: true };
  if (/billing|credit|extra_usage|plan|subscription|payment/.test(lower)) return { code: "billing_unavailable", blocksEnable: true };
  if (/rate_limit|throttl/.test(lower)) return { code: "rate_limited", blocksEnable: true };
  if (/cooldown/.test(lower)) return { code: "cooldown", blocksEnable: true };
  return { code: "session_fallback", blocksEnable: false };
}

function findCodexDiscoveredModel(discovered: DiscoveredModels | undefined, model: string): DiscoveredModel | undefined {
  if (!discovered || !model) return undefined;
  const lower = model.trim().toLowerCase();
  return discovered.models.find(entry => entry.id.toLowerCase() === lower);
}

function findClaudeDiscoveredModel(discovered: DiscoveredModels | undefined, model: string): DiscoveredModel | undefined {
  if (!discovered || !model) return undefined;
  const normalized = model.trim().toLowerCase();
  const base = normalized.replace(/\[1m\]$/i, "");
  return discovered.models.find(entry =>
    entry.id.toLowerCase() === normalized
    || entry.id.toLowerCase() === base
    || entry.resolvedModel?.toLowerCase() === base,
  );
}

function claudeObservedMatchesConfigured(
  discovered: DiscoveredModels | undefined,
  configuredModel: string,
  observedModel: string | undefined,
): boolean {
  if (!configuredModel || !observedModel) return true;
  const confNorm = configuredModel.trim().toLowerCase();
  const obsNorm = observedModel.trim().toLowerCase();
  if (confNorm === obsNorm) return true;
  const confBase = confNorm.replace(/\[1m\]$/i, "");
  const obsBase = obsNorm.replace(/\[1m\]$/i, "");
  if (confBase === obsBase) return true;
  const confEntry = findClaudeDiscoveredModel(discovered, configuredModel);
  const obsEntry = findClaudeDiscoveredModel(discovered, observedModel);
  if (confEntry && obsEntry) return confEntry.id === obsEntry.id;
  return false;
}

function codexTierMeta(tier: DiscoveredServiceTier): { id: SpeedTierId; billingImpact: SpeedTierOption["billingImpact"] } | undefined {
  const normalized = normalizeCodexServiceTier(tier.id);
  if (!normalized || normalized === "default") return undefined;
  return {
    id: normalized,
    billingImpact: normalized === "flex" ? "lower" : "higher",
  };
}

function buildCodexSnapshot(input: {
  config: ConfigFile;
  discovered: DiscoveredModels | undefined;
  codexDefaultModel?: string;
  codexDefaultTier?: string;
  observed: EngineObservedSpeedState | null;
  activeTurns: number;
}): SpeedSettings {
  const { config, discovered, codexDefaultModel, codexDefaultTier, observed, activeTurns } = input;
  const configured = normalizeCodexServiceTier(config.codexServiceTier) ?? "";
  const configuredModel = config.model?.trim() || "";
  const activeModel = configuredModel || observed?.model || codexDefaultModel || discovered?.defaultModel || "";
  const matched = findCodexDiscoveredModel(discovered, activeModel);
  const cliDefaultTier = normalizeCodexServiceTier(codexDefaultTier) ?? normalizeCodexServiceTier(matched?.defaultServiceTier) ?? "default";
  const hasMetadata = discovered?.hasSpeedMetadata === true;

  // Gather all native tiers advertised across the installed CLI catalog so we can
  // present both eligible tiers and explicit model-ineligibility reasons.
  const catalogTiers = new Map<SpeedTierId, DiscoveredServiceTier>();
  if (hasMetadata && discovered) {
    for (const row of discovered.models) {
      for (const tier of row.serviceTiers ?? []) {
        const meta = codexTierMeta(tier);
        if (meta && !catalogTiers.has(meta.id)) catalogTiers.set(meta.id, tier);
      }
    }
  }
  const modelTiers = new Map<SpeedTierId, DiscoveredServiceTier>();
  for (const tier of matched?.serviceTiers ?? []) {
    const meta = codexTierMeta(tier);
    if (meta && !modelTiers.has(meta.id)) modelTiers.set(meta.id, tier);
  }

  const tiers: SpeedTierOption[] = [
    {
      id: "default",
      label: "Standard",
      billingImpact: "standard",
      eligible: true,
    },
  ];

  if (hasMetadata) {
    const order: SpeedTierId[] = ["priority", "ultrafast", "flex"];
    const orderedIds = [...order.filter(id => catalogTiers.has(id) || modelTiers.has(id))];
    for (const id of orderedIds) {
      const nativeTier = modelTiers.get(id) ?? catalogTiers.get(id)!;
      const eligible = matched ? modelTiers.has(id) : true;
      tiers.push({
        id,
        label: nativeTier.name,
        ...(nativeTier.description ? { description: nativeTier.description } : {}),
        billingImpact: id === "flex" ? "lower" : "higher",
        eligible,
        ...(!eligible ? { reason: `${activeModel || "Current model"} does not offer ${nativeTier.name}.` } : {}),
      });
    }
  } else {
    // Older Codex CLI or discovery unavailable: preserve legacy Fast toggle without fabricating Ultrafast.
    tiers.push({
      id: "priority",
      label: "Fast",
      billingImpact: "higher",
      eligible: true,
    });
    if (configured === "ultrafast") {
      tiers.push({
        id: "ultrafast",
        label: "Ultrafast",
        billingImpact: "higher",
        eligible: false,
        reason: "Codex CLI did not advertise per-model service tiers.",
      });
    }
  }

  const requested: SpeedTierId = configured || cliDefaultTier;
  let effective: SpeedTierId = "default";
  let effectiveStatus: SpeedSettings["effectiveStatus"] = "off";
  let reason: string | undefined;
  let reasonCode: SpeedReasonCode | undefined;
  let liveObserved = false;

  const liveMatches = Boolean(
    observed?.live
    && (!observed.model || !activeModel || observed.model.toLowerCase() === activeModel.toLowerCase())
    && ((observed.configured ?? "") === configured || observed.reasonCode === "worker_deferred"),
  );

  if (liveMatches && observed) {
    liveObserved = true;
    effective = observed.effective ?? "default";
    effectiveStatus = observed.effectiveStatus ?? (effective === "default" ? "off" : "active");
    reasonCode = observed.reasonCode;
    if (reasonCode === "worker_deferred") {
      reason = "New speed setting is saved and will apply once active Codex work finishes.";
    } else if (effectiveStatus === "fallback" && requested && requested !== "default") {
      const label = tiers.find(t => t.id === requested)?.label ?? requested;
      reason = `Codex fell back to Standard because ${activeModel || "the current model"} does not support ${label}.`;
    }
  } else if (requested === "default") {
    effective = "default";
    effectiveStatus = "off";
    if (!hasMetadata) reasonCode = "cli_capability_unavailable";
  } else if (hasMetadata && matched) {
    if (modelTiers.has(requested)) {
      effective = requested;
      effectiveStatus = "active";
    } else {
      effective = "default";
      effectiveStatus = "fallback";
      reasonCode = modelTiers.size > 0 ? "tier_unsupported_for_model" : "model_unsupported";
      const label = tiers.find(t => t.id === requested)?.label ?? requested;
      reason = `${activeModel || "Current model"} does not support ${label}; Codex falls back to Standard.`;
    }
  } else {
    effective = requested;
    effectiveStatus = "unverified";
    reasonCode = "cli_capability_unavailable";
    reason = "Installed Codex CLI capability catalog is unavailable; effective tier will be confirmed by Codex at turn start.";
  }

  const revision = makeRevision([
    "codex",
    activeModel,
    configured,
    config._clientSpeedRevision ?? null,
  ]);

  return {
    supported: true,
    scope: "bot",
    revision,
    engine: "codex",
    model: activeModel,
    configured,
    effective,
    effectiveStatus,
    ...(reason ? { reason } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    capabilitySource: liveObserved ? "live_session" : hasMetadata ? "cli_catalog" : "fallback",
    tiers,
    activeTurns,
    ...(liveObserved ? { liveObserved: true } : {}),
  };
}

function buildClaudeSnapshot(input: {
  config: ConfigFile;
  discovered: DiscoveredModels | undefined;
  observed: EngineObservedSpeedState | null;
  activeTurns: number;
}): SpeedSettings {
  const { config, discovered, observed, activeTurns } = input;
  const configured: SpeedTierId = config.claudeFastMode === true ? "fast" : config.claudeFastMode === false ? "default" : "";
  const configuredModel = config.model?.trim() || "";
  const activeModel = configuredModel || observed?.model || discovered?.defaultModel || "";
  const matched = findClaudeDiscoveredModel(discovered, activeModel);
  const hasMetadata = discovered?.hasSpeedMetadata === true || observed?.fastModeState !== undefined;
  const supportsFastMode = !hasMetadata
    ? undefined
    : activeModel
      ? matched
        ? matched.supportsFastMode === true
        : undefined
      : discovered?.defaultSupportsFastMode !== undefined
        ? discovered.defaultSupportsFastMode
        : false;

  // An ended process's native answer (kept by the adapter) for the same model. A refusal there outranks the
  // startup handshake, which answers before Claude Code's own account check returns.
  const receipt = !observed?.live && observed?.fastModeState && claudeObservedMatchesConfigured(discovered, configuredModel, observed.model)
    ? observed
    : undefined;
  const nativeReason = observed?.live ? observed.fastModeDisabledReason : receipt?.fastModeDisabledReason;
  const rawDisabledReason = nativeReason ?? discovered?.fastModeDisabledReason;
  const classifiedReason = classifyClaudeDisabledReason(rawDisabledReason);
  const readableReason = rawDisabledReason ? CLAUDE_NATIVE_FAST_REASON_TEXT[rawDisabledReason.toLowerCase()] ?? rawDisabledReason : undefined;

  const revision = makeRevision([
    "claude",
    activeModel,
    configured,
    config._clientSpeedRevision ?? null,
  ]);

  // Older Claude CLI answered initialize without any fast_mode / supportsFastMode fields.
  if (discovered && !hasMetadata) {
    const tiers: SpeedTierOption[] = configured === "fast"
      ? [
          { id: "default", label: "Standard", billingImpact: "standard", eligible: true },
          { id: "fast", label: "Fast", billingImpact: "higher", eligible: false, reason: "Installed Claude Code CLI does not advertise Fast mode." },
        ]
      : [];
    return {
      supported: false,
      scope: "bot",
      revision,
      engine: "claude",
      model: activeModel,
      configured,
      effective: "default",
      effectiveStatus: configured === "fast" ? "fallback" : "off",
      reason: "Installed Claude Code CLI does not advertise Fast mode.",
      reasonCode: "cli_capability_unavailable",
      capabilitySource: "cli_catalog",
      tiers,
      activeTurns,
    };
  }

  const fastEligible = !classifiedReason.blocksEnable && supportsFastMode !== false;
  const fastIneligibleReason = classifiedReason.blocksEnable
    ? readableReason
    : supportsFastMode === false
      ? `${activeModel || "Current Claude model"} does not support Fast mode.`
      : undefined;

  const tiers: SpeedTierOption[] = [
    {
      id: "default",
      label: "Standard",
      billingImpact: "standard",
      eligible: true,
    },
    {
      id: "fast",
      label: "Fast",
      description: "Faster output using Claude Fast mode (higher token usage and separate prompt cache).",
      billingImpact: "higher",
      eligible: fastEligible,
      ...(fastIneligibleReason ? { reason: fastIneligibleReason } : {}),
    },
  ];

  let effective: SpeedTierId = "default";
  let effectiveStatus: SpeedSettings["effectiveStatus"] = "off";
  let reason: string | undefined;
  let reasonCode: SpeedReasonCode | undefined;
  let liveObserved = false;

  const liveMatches = Boolean(
    observed?.live
    && claudeObservedMatchesConfigured(discovered, configuredModel, observed.model)
    && (observed.configured === configured || observed.reasonCode === "worker_deferred"),
  );

  if (liveMatches && observed?.fastModeState) {
    liveObserved = true;
    if (observed.reasonCode === "worker_deferred") {
      effective = observed.fastModeState === "on" ? "fast" : "default";
      effectiveStatus = observed.fastModeState === "on" ? "active" : "off";
      reasonCode = "worker_deferred";
      reason = "New Fast mode setting is saved and will apply once active Claude background tasks finish.";
    } else if (configured === "fast" && observed.fastModeState === "off") {
      effective = "default";
      effectiveStatus = "fallback";
      reasonCode = classifiedReason.blocksEnable ? classifiedReason.code : supportsFastMode === false ? "model_unsupported" : "session_fallback";
      reason = readableReason || fastIneligibleReason || "Claude Fast mode is off for the active session.";
    } else if (observed.fastModeState === "on") {
      effective = "fast";
      effectiveStatus = "active";
    } else {
      effective = "default";
      effectiveStatus = "off";
      if (classifiedReason.code) {
        reasonCode = classifiedReason.code;
        reason = readableReason;
      }
    }
  } else if (configured === "fast") {
    if (!hasMetadata) {
      effective = "fast";
      effectiveStatus = "unverified";
      reasonCode = "cli_capability_unavailable";
      reason = "Claude Code capability check is unavailable; --settings fastMode=true will be passed at worker launch.";
    } else if (!fastEligible) {
      effective = "default";
      effectiveStatus = "fallback";
      reasonCode = classifiedReason.blocksEnable ? classifiedReason.code : "model_unsupported";
      reason = fastIneligibleReason;
    } else {
      // Nothing native has confirmed Fast for this conversation yet. Claude Code checks the account
      // asynchronously, so only the next turn's system/init and result can say whether it applies.
      effective = "fast";
      effectiveStatus = "unverified";
      reasonCode = "no_live_session";
      reason = "Fast mode is saved. Claude Code confirms whether it applies when the next task starts.";
    }
  } else {
    effective = "default";
    effectiveStatus = "off";
    if (!hasMetadata) {
      reasonCode = "cli_capability_unavailable";
    } else if (classifiedReason.blocksEnable) {
      reasonCode = classifiedReason.code;
      reason = readableReason;
    } else if (supportsFastMode === false) {
      reasonCode = "model_unsupported";
      reason = fastIneligibleReason;
    } else if (classifiedReason.code) {
      reasonCode = classifiedReason.code;
      if (classifiedReason.code === "sdk_opt_in_required") {
        reason = "Non-interactive Claude Code sessions default to off until Fast mode is explicitly enabled.";
      } else {
        reason = readableReason;
      }
    }
  }

  return {
    supported: true,
    scope: "bot",
    revision,
    engine: "claude",
    model: activeModel,
    configured,
    effective,
    effectiveStatus,
    ...(reason ? { reason } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    capabilitySource: liveObserved ? "live_session" : hasMetadata ? "cli_catalog" : "fallback",
    tiers,
    activeTurns,
    ...(liveObserved ? { liveObserved: true } : {}),
  };
}

function buildOmpSnapshot(input: {
  config: ConfigFile;
  catalog: OmpModelCatalog;
  observed: EngineObservedSpeedState | null;
  scope: "bot" | "conversation";
  activeTurns: number;
}): SpeedSettings {
  const { config, catalog, observed, scope, activeTurns } = input;
  const botDefault = normalizeOmpServiceTier(config.ompServiceTier) ?? "";
  const configured: SpeedTierId = scope === "conversation"
    ? (observed?.configured ?? botDefault)
    : botDefault;
  const configuredModel = config.model?.trim() || "";
  const activeModel = configuredModel || observed?.model || catalog.defaultModel || "";
  const liveModelMatches = Boolean(
    observed?.live
    && (!configuredModel || !observed.model || configuredModel.toLowerCase() === observed.model.toLowerCase()),
  );
  const catalogMeta = activeModel ? catalog.speedByModel?.[activeModel] : undefined;
  const liveServiceTiers = liveModelMatches ? observed?.serviceTiers : undefined;
  const modelServiceTiers = liveServiceTiers ?? catalogMeta?.serviceTiers ?? [];
  const costMap = (liveModelMatches ? observed?.serviceTierCost : undefined) ?? catalogMeta?.serviceTierCost ?? {};
  const slowSupported = liveModelMatches && typeof observed?.slowModeSupported === "boolean"
    ? observed.slowModeSupported
    : catalog.defaultModel && activeModel === catalog.defaultModel && typeof catalog.defaultState?.slowModeSupported === "boolean"
      ? catalog.defaultState.slowModeSupported
      : costMap.flex !== undefined;

  const catalogHasAnyPriority = Object.values(catalog.speedByModel ?? {}).some(m => m.serviceTiers?.includes("priority"));
  const catalogHasAnyUltrafast = Object.values(catalog.speedByModel ?? {}).some(m => m.serviceTiers?.includes("ultrafast"));
  const hasMetadata = Boolean(
    (observed?.live && (observed.fastModeEnabled !== undefined || observed.slowModeSupported !== undefined || observed.serviceTiers !== undefined))
    || (catalog.status === "ready" && (Object.keys(catalog.speedByModel ?? {}).length > 0 || catalog.defaultState !== undefined)),
  );

  const tiers: SpeedTierOption[] = [
    {
      id: "default",
      label: "Standard",
      billingImpact: "standard",
      eligible: true,
    },
  ];

  const priorityEligible = modelServiceTiers.includes("priority");
  if (priorityEligible || catalogHasAnyPriority || configured === "priority") {
    tiers.push({
      id: "priority",
      label: "Fast",
      ...(costMap.priority ? { description: `Priority service tier (${costMap.priority}x usage).`, costMultiplier: costMap.priority } : { description: "Priority service tier (higher usage)." }),
      billingImpact: "higher",
      eligible: priorityEligible,
      ...(!priorityEligible ? { reason: `${activeModel || "Current model"} does not offer Fast (priority) tier.` } : {}),
    });
  }

  const ultrafastEligible = modelServiceTiers.includes("ultrafast") && observed?.supportsUltrafastCommand !== false;
  if (modelServiceTiers.includes("ultrafast") || catalogHasAnyUltrafast || configured === "ultrafast") {
    tiers.push({
      id: "ultrafast",
      label: "Ultrafast",
      ...(costMap.ultrafast ? { description: `Ultrafast service tier (${costMap.ultrafast}x usage).`, costMultiplier: costMap.ultrafast } : { description: "Ultrafast service tier (higher usage)." }),
      billingImpact: "higher",
      eligible: ultrafastEligible,
      ...(!ultrafastEligible
        ? {
            reason: modelServiceTiers.includes("ultrafast") && observed?.supportsUltrafastCommand === false
              ? "This OMP session does not expose the /ultrafast command."
              : `${activeModel || "Current model"} does not offer Ultrafast tier.`,
          }
        : {}),
    });
  }

  if (slowSupported || configured === "flex") {
    tiers.push({
      id: "flex",
      label: costMap.flex !== undefined ? "Slow (Flex)" : "Slow",
      ...(costMap.flex ? { description: `Flex tier (${costMap.flex}x usage, higher latency).`, costMultiplier: costMap.flex } : { description: "Lower-priority / flex tier (lower cost, higher latency)." }),
      billingImpact: "lower",
      eligible: slowSupported,
      ...(!slowSupported ? { reason: `${activeModel || "Current model"} does not support Slow mode.` } : {}),
    });
  }

  let effective: SpeedTierId = "default";
  let effectiveStatus: SpeedSettings["effectiveStatus"] = "off";
  let reason: string | undefined;
  let reasonCode: SpeedReasonCode | undefined;
  const liveObserved = liveModelMatches;

  if (liveObserved && observed) {
    effective = observed.effective ?? "default";
    effectiveStatus = observed.effectiveStatus ?? "off";
    reasonCode = observed.reasonCode;
    if (effectiveStatus === "fallback") {
      const label = tiers.find(t => t.id === configured)?.label ?? configured;
      reason = `${activeModel || "Current model"} does not support ${label}; OMP is running at Standard speed.`;
    } else if (!priorityEligible && !ultrafastEligible && !slowSupported) {
      reasonCode = "model_unsupported";
      reason = `${activeModel || "Current model"} has no native service-tier controls in OMP.`;
    }
  } else if (!hasMetadata) {
    effective = configured || "default";
    effectiveStatus = configured && configured !== "default" ? "unverified" : "off";
    reasonCode = "cli_capability_unavailable";
    reason = "OMP capability catalog is unavailable.";
  } else if (configured === "" || configured === "default") {
    effective = "default";
    effectiveStatus = "off";
    if (!priorityEligible && !ultrafastEligible && !slowSupported && activeModel) {
      reasonCode = "model_unsupported";
      reason = `${activeModel} has no native service-tier controls in OMP.`;
    }
  } else {
    const chosen = tiers.find(t => t.id === configured);
    if (chosen?.eligible) {
      effective = configured;
      effectiveStatus = "active";
    } else {
      effective = "default";
      effectiveStatus = "fallback";
      reasonCode = modelServiceTiers.length > 0 || slowSupported ? "tier_unsupported_for_model" : "model_unsupported";
      reason = chosen?.reason ?? `${activeModel || "Current model"} does not support ${configured}.`;
    }
  }

  const revision = makeRevision([
    "omp",
    scope,
    activeModel,
    configured,
    effective,
    effectiveStatus,
    config._clientSpeedRevision ?? null,
  ]);

  return {
    supported: hasMetadata || configured !== "",
    scope,
    revision,
    engine: "omp",
    model: activeModel,
    configured,
    effective,
    effectiveStatus,
    ...(reason ? { reason } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    capabilitySource: liveObserved ? "live_session" : hasMetadata ? "cli_catalog" : "fallback",
    tiers: hasMetadata || configured !== "" ? tiers : [],
    activeTurns,
    ...(liveObserved ? { liveObserved: true } : {}),
  };
}

/** Read or update native speed settings independently of model & reasoning effort.
 * Never modifies global CLI config files (~/.codex, ~/.claude, ~/.omp). */
export async function speedSettings(
  stateDir: string,
  engine: InstanceEngine,
  activeTurns: number | (() => number),
  options: {
    patch?: unknown;
    sessionBridge?: SpeedSessionBridge;
    conversationScoped?: boolean;
    env?: NodeJS.ProcessEnv;
    cancel?: SettingsWriteCancellation;
  } = {},
): Promise<SpeedResult> {
  const activeCount = () => typeof activeTurns === "function" ? activeTurns() : activeTurns;
  const env = options.env ?? process.env;
  const isWrite = options.patch !== undefined;
  const { cancel } = options;
  try {
    assertSettingsWriteActive(cancel);
    const file = path.join(stateDir, "config.json");
    const initial = await readConfig(file);
    if ((initial.engine ?? "codex") !== engine) throw new Error("speed_engine_changed");

    if (!supportsNativeSpeedEngine(engine)) {
      if (isWrite) return { ok: false, error: "speed_unsupported" };
      const model = initial.model?.trim() ?? "";
      return {
        ok: true,
        settings: {
          supported: false,
          scope: "bot",
          revision: makeRevision([engine, model, "unsupported"]),
          engine,
          model,
          configured: "",
          effective: "",
          effectiveStatus: "off",
          reasonCode: "engine_unsupported",
          capabilitySource: "unsupported",
          tiers: [],
          activeTurns: activeCount(),
        },
      };
    }

    const configWorkspace = (config: ConfigFile) => config.workspacePath ?? config.resume?.workspacePath ?? path.join(stateDir, "workspace");
    const configuredWorkspace = configWorkspace(initial);
    const workspace = existsSync(configuredWorkspace) ? configuredWorkspace : undefined;

    // Pre-fetch external CLI capability discovery outside the config file mutex.
    const [cliDiscovered, codexDefaults, ompCatalog] = await Promise.all([
      engine === "codex" || engine === "claude"
        ? discoverCliModels(engine, env, isWrite)
        : Promise.resolve(undefined),
      engine === "codex" ? loadCodexUserDefaults(env) : Promise.resolve(undefined),
      engine === "omp" ? discoverOmpModels(env, workspace, isWrite) : Promise.resolve(undefined),
    ]);

    const snapshot = (config: ConfigFile, live: EngineObservedSpeedState | null): SpeedSettings => {
      if ((config.engine ?? "codex") !== engine) throw new Error("speed_engine_changed");
      const settings = engine === "codex"
        ? buildCodexSnapshot({
          config,
          discovered: cliDiscovered,
          codexDefaultModel: codexDefaults?.model,
          codexDefaultTier: codexDefaults?.serviceTier,
          observed: live,
          activeTurns: activeCount(),
        })
        : engine === "claude"
        ? buildClaudeSnapshot({
          config,
          discovered: cliDiscovered,
          observed: live,
          activeTurns: activeCount(),
        })
        : buildOmpSnapshot({
          config,
          catalog: ompCatalog ?? { status: "unavailable", models: [] },
          observed: live,
          scope: options.conversationScoped ? "conversation" : "bot",
          activeTurns: activeCount(),
        });
      return {
        ...settings,
        revision: makeRevision([settings.revision, settings.supported, settings.tiers.map(tier => [tier.id, tier.eligible])]),
      };
    };
    if (!isWrite) {
      const config = await readConfig(file);
      const observed = await options.sessionBridge?.getSpeedState?.().catch(() => null);
      return { ok: true, settings: snapshot(config, observed ?? null) };
    }

    const update = speedPatchSchema.parse(options.patch);
    assertSettingsWriteActive(cancel);
    const observed = await observeSpeedForWrite(options.sessionBridge, cancel);
    const observedAt = Date.now();
    const verifyConfig = (config: ConfigFile) => {
      assertSettingsWriteActive(cancel);
      if ((config.engine ?? "codex") !== engine) throw new Error("speed_engine_changed");
      if (config.model !== initial.model || configWorkspace(config) !== configuredWorkspace) throw new Error("speed_conflict");
    };
    const assertFreshObservation = () => {
      if (options.sessionBridge?.getSpeedState && Date.now() - observedAt >= SPEED_OBSERVATION_MS) throw new Error("speed_session_unavailable");
    };

    // Conversation-scoped OMP speed applies through the session bridge (live RPC + per-session store)
    // without touching Bot-wide config.json.
    if (engine === "omp" && options.conversationScoped) {
      const config = await readConfig(file);
      verifyConfig(config);
      assertFreshObservation();
      const before = snapshot(config, observed);
      if (update.revision !== before.revision) return { ok: false, error: "speed_conflict" };
      const targetTier = update.tier === "fast" ? "priority" : update.tier;
      if (targetTier !== "" && targetTier !== "default") {
        const option = before.tiers.find(t => t.id === targetTier);
        if (!option) return { ok: false, error: "speed_tier_unsupported" };
        if (!option.eligible) {
          return {
            ok: false,
            error: before.reasonCode === "model_unsupported" ? "speed_model_unsupported" : "speed_tier_unsupported",
            ...(option.reason ? { detail: option.reason } : {}),
          };
        }
      }
      if (!options.sessionBridge?.setSpeedState) {
        return { ok: false, error: "speed_session_unavailable" };
      }
      assertSettingsWriteActive(cancel);
      const applied = await options.sessionBridge.setSpeedState(targetTier, cancel, before.model);
      if (!applied.ok) return applied;
      return { ok: true, settings: snapshot(config, applied.state) };
    }

    // Bot-scoped persistence for Codex, Claude, and OMP Bot-default.
    let failure: { ok: false; error: SpeedError; detail?: string } | undefined;
    const updated = await withFileMutex(file, async () => {
      const config = await readConfig(file);
      verifyConfig(config);
      assertFreshObservation();
      const before = snapshot(config, observed);
      if (update.revision !== before.revision) {
        failure = { ok: false, error: "speed_conflict" };
        return undefined;
      }

      if (engine === "codex") {
        const target = update.tier === "" ? "" : normalizeCodexServiceTier(update.tier);
        if (target === undefined) {
          failure = { ok: false, error: "speed_tier_unsupported" };
          return undefined;
        }
        if (target !== "" && target !== "default") {
          const option = before.tiers.find(t => t.id === target);
          if (!option) {
            failure = { ok: false, error: "speed_tier_unsupported" };
            return undefined;
          }
          if (!option.eligible) {
            failure = {
              ok: false,
              error: before.tiers.some(t => t.id !== "default" && t.eligible) ? "speed_tier_unsupported" : "speed_model_unsupported",
              ...(option.reason ? { detail: option.reason } : {}),
            };
            return undefined;
          }
        }
        if (target === "") {
          delete config.codexServiceTier;
        } else if (target === "default") {
          // Persist explicit "default" so resumed threads and inherited CODEX_HOME/config.toml
          // service_tier settings cleanly override back to Standard without editing global CLI files.
          config.codexServiceTier = "default";
        } else {
          config.codexServiceTier = target;
        }
      } else if (engine === "claude") {
        if (update.tier !== "" && update.tier !== "default" && update.tier !== "fast") {
          failure = { ok: false, error: "speed_tier_unsupported" };
          return undefined;
        }
        if (update.tier === "fast") {
          if (!before.supported) {
            failure = { ok: false, error: "speed_unsupported", ...(before.reason ? { detail: before.reason } : {}) };
            return undefined;
          }
          const option = before.tiers.find(t => t.id === "fast");
          if (!option || !option.eligible) {
            const isModel = before.reasonCode === "model_unsupported" || option?.reason?.includes("does not support Fast mode");
            failure = {
              ok: false,
              error: isModel ? "speed_model_unsupported" : "speed_unsupported",
              ...(option?.reason ? { detail: option.reason } : {}),
            };
            return undefined;
          }
          config.claudeFastMode = true;
        } else if (update.tier === "default") {
          config.claudeFastMode = false;
        } else {
          delete config.claudeFastMode;
        }
      } else {
        // OMP Bot-wide default (no conversationId)
        const target = update.tier === "" ? "" : normalizeOmpServiceTier(update.tier);
        if (target === undefined) {
          failure = { ok: false, error: "speed_tier_unsupported" };
          return undefined;
        }
        if (target !== "" && target !== "default") {
          const option = before.tiers.find(t => t.id === target);
          if (!option || !option.eligible) {
            failure = {
              ok: false,
              error: before.reasonCode === "model_unsupported" ? "speed_model_unsupported" : "speed_tier_unsupported",
              ...(option?.reason ? { detail: option.reason } : {}),
            };
            return undefined;
          }
        }
        if (target === "") delete config.ompServiceTier;
        else config.ompServiceTier = target;
      }

      config._clientSpeedRevision = randomUUID();
      await writeSettingsJsonAtomically(file, config, cancel, assertFreshObservation);
      return snapshot(config, observed);
    }, cancel?.signal ? { signal: cancel.signal } : undefined);

    if (failure) return failure;
    if (!updated) return { ok: false, error: "speed_apply_failed" };
    return { ok: true, settings: updated };
  } catch (error) {
    const code = speedErrorSchema.safeParse(error instanceof Error ? error.message : "");
    if (!code.success) throw error;
    return { ok: false, error: code.data };
  }
}
