import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Gauge, LoaderCircle } from "lucide-react";
import {
  speedSettingsSchema,
  supportsNativeSpeedEngine,
  type SpeedSettings,
  type SpeedTierId,
  type SpeedTierOption,
} from "../../src/client-protocol/speed.js";
import type { Bot, HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { DesktopMenu, DesktopMenuPortalContext } from "./DesktopMenu.js";
import { BOT_SETTINGS_REQUEST_TIMEOUT_MS } from "./bot-settings-request.js";
import { HubHttpError } from "./http-error.js";
import { t, useLocale } from "./i18n.js";
import "./speed-control.css";

type SpeedRequestState = {
  scopeKey: string;
  data?: SpeedSettings;
  pending?: "read" | "save";
  error?: unknown;
  saved?: boolean;
};

function speedEndpoint(botId: string, conversationId?: string): string {
  return conversationId
    ? `/api/bots/${botId}/speed?conversationId=${encodeURIComponent(conversationId)}`
    : `/api/bots/${botId}/speed`;
}

export function useSpeedSettings(
  connection: HubConnection,
  botId: string,
  conversationId: string | undefined,
  enabled: boolean,
  refreshKey?: string | number,
) {
  const scopeKey = `${connection.identity.hubPublicKey}:${botId}:${conversationId ?? ""}`;
  const [state, setState] = useState<SpeedRequestState>({ scopeKey });
  const current = useRef<{ controller: AbortController; timer: ReturnType<typeof setTimeout>; method: "GET" | "PUT" } | undefined>(undefined);

  const cancel = useCallback(() => {
    const previous = current.current;
    current.current = undefined;
    if (previous) {
      clearTimeout(previous.timer);
      previous.controller.abort();
    }
  }, []);

  const request = useCallback(async (method: "GET" | "PUT", body?: unknown) => {
    if (!botId || (method === "GET" && current.current?.method === "PUT")) return;
    cancel();
    const controller = new AbortController();
    const operation = {
      controller,
      timer: setTimeout(() => controller.abort(), BOT_SETTINGS_REQUEST_TIMEOUT_MS),
      method,
    };
    current.current = operation;
    setState(previous => ({
      scopeKey,
      ...(previous.scopeKey === scopeKey && previous.data ? { data: previous.data } : {}),
      pending: method === "GET" ? "read" : "save",
    }));
    try {
      const endpoint = method === "GET" ? speedEndpoint(botId, conversationId) : `/api/bots/${botId}/speed`;
      const raw = await connection.http(endpoint, {
        method,
        signal: controller.signal,
        ...(method === "PUT" ? { body: JSON.stringify(body) } : {}),
      });
      if (current.current !== operation) return;
      setState({ scopeKey, data: speedSettingsSchema.parse(raw), saved: method === "PUT" });
    } catch (error) {
      if (current.current === operation) {
        setState(previous => ({
          scopeKey,
          error,
          ...(previous.scopeKey === scopeKey && previous.data ? { data: previous.data } : {}),
        }));
      }
    } finally {
      clearTimeout(operation.timer);
      if (current.current === operation) current.current = undefined;
    }
  }, [connection, botId, conversationId, scopeKey, cancel]);

  useEffect(() => {
    if (!enabled) {
      cancel();
      return;
    }
    void request("GET");
    return cancel;
  }, [enabled, request, cancel, refreshKey]);

  const active = state.scopeKey === scopeKey ? state : undefined;
  return {
    data: active?.data,
    error: active?.error,
    saved: Boolean(active?.saved),
    busy: Boolean(enabled && (!active || active.pending)),
    saving: active?.pending === "save",
    load: () => request("GET"),
    save: (revision: string, tier: SpeedTierId) => request("PUT", {
      revision,
      tier,
      ...(conversationId ? { conversationId } : {}),
    }),
  };
}

export function speedTierLabel(tier: SpeedTierId, tiers?: readonly SpeedTierOption[]): string {
  if (tier === "" || tier === "default") return t("标准");
  const matched = tiers?.find(option => option.id === tier);
  if (matched) return matched.label;
  switch (tier) {
    case "priority":
    case "fast":
      return "Fast";
    case "ultrafast":
      return "Ultrafast";
    case "flex":
      return "Slow (Flex)";
    default:
      return tier;
  }
}

/** Claude answers whether Fast applies only on a running turn, so a saved tier it has not confirmed is pending. */
function isPendingClaudeTier(data: SpeedSettings): boolean {
  return data.engine === "claude" && data.effectiveStatus === "unverified" && Boolean(data.effective) && data.effective !== "default";
}

export function speedTriggerSummary(data: SpeedSettings | undefined): { label: string; tone: "off" | "active" | "lower" | "fallback" | "pending" } {
  if (!data) return { label: t("速度"), tone: "off" };
  if (data.effectiveStatus === "fallback") {
    return { label: t("已回退"), tone: "fallback" };
  }
  if (isPendingClaudeTier(data)) {
    return { label: t("{0} 待确认", speedTierLabel(data.effective, data.tiers)), tone: "pending" };
  }
  if (data.effectiveStatus === "active" || (data.effectiveStatus === "unverified" && data.effective && data.effective !== "default")) {
    const label = speedTierLabel(data.effective, data.tiers);
    return { label, tone: data.effective === "flex" ? "lower" : "active" };
  }
  return { label: t("标准"), tone: "off" };
}

export function speedSettingsErrorText(error: unknown): string {
  if (error instanceof HubHttpError && error.status === 404) {
    return t("此主机或 Bot 暂不支持速度模式设置，请更新主机版本。");
  }
  switch (error instanceof Error ? error.message : "") {
    case "speed_unsupported":
      return t("当前引擎或 CLI 版本不支持该速度档位。");
    case "speed_conflict":
      return t("其他设备或本机已修改速度设置。请重新读取后再选择，避免覆盖对方的修改。");
    case "speed_tier_unsupported":
      return t("当前模型或会话不支持所选速度档位，请重新读取可用档位。");
    case "speed_model_unsupported":
      return t("当前模型不提供速度档位，切换模型后再试。");
    case "speed_config_unreadable":
      return t("无法完整读取 Bot 配置，请先检查主机上的配置文件。");
    case "speed_engine_changed":
      return t("Bot 引擎已更改，请待主机完成重启后再调整。");
    case "speed_session_busy":
      return t("当前会话正在执行任务，请等待本轮结束后再切换速度模式。");
    case "speed_session_unavailable":
      return t("当前会话暂不可用，请重新读取后再试。");
    case "bot_offline":
      return t("Bot 当前离线。连接恢复后再调整速度模式。");
    default:
      return t("未能确认速度设置结果，请重新读取后核对。不会自动重试保存。");
  }
}

function formatReasonWithNativeCode(localized: string, raw: string | undefined): string {
  if (!raw) return localized;
  if (/^[a-z0-9_.-]+$/i.test(raw.trim())) return `${localized} (${raw.trim()})`;
  return raw;
}

function localizedSpeedReason(data: SpeedSettings): string | undefined {
  switch (data.reasonCode) {
    case "engine_unsupported":
      return t("该引擎不提供独立于模型和思考强度的原生速度模式。");
    case "cli_capability_unavailable":
      return data.reason || t("当前 CLI 未提供速度档位能力信息，或版本较旧。");
    case "model_unsupported":
      return data.reason || t("当前模型不提供原生速度档位。");
    case "tier_unsupported_for_model":
      return data.reason || t("当前模型不支持已选速度档位，已回退到标准速度。");
    case "sdk_opt_in_required":
      return t("非交互式 Claude 会话默认关闭 Fast 模式，需显式开启后生效。");
    case "org_disabled":
      return formatReasonWithNativeCode(t("当前组织或账号策略已禁用 Fast 模式。"), data.reason);
    case "billing_unavailable":
      return formatReasonWithNativeCode(t("当前账号额度或计费状态暂不支持开启付费加速档位。"), data.reason);
    case "rate_limited":
      return formatReasonWithNativeCode(t("加速档位当前处于限流状态，已回退到标准速度。"), data.reason);
    case "cooldown":
      return formatReasonWithNativeCode(t("加速档位正在冷却中，暂时回退到标准速度。"), data.reason);
    case "worker_deferred":
      return t("新速度设置已保存，将在当前运行或后台任务结束后生效。");
    case "no_live_session":
      return t("设置已保存，尚无运行中会话确认；下一轮任务开始时由引擎确认是否生效。");
    case "session_fallback":
      return formatReasonWithNativeCode(t("原生会话未激活所选加速档位，当前按标准速度运行。"), data.reason);
    default:
      return data.reason;
  }
}

function costDisclosureCopy(engine: SpeedSettings["engine"], option: SpeedTierOption): string {
  if (engine === "claude") {
    return t("启用 Claude {0} 会按更高单价消耗额度，并使用独立的 prompt cache；仅对支持的模型生效，可随时切换回标准速度。", option.label);
  }
  if (engine === "omp") {
    if (option.costMultiplier) {
      return t("当前模型在 OMP 中启用 {0} 的计费倍率为 {1}x，会消耗更多额度；可随时切换回标准速度。", option.label, option.costMultiplier);
    }
    return t("启用 {0} 会消耗更多额度；仅对支持的模型生效，可随时切换回标准速度。", option.label);
  }
  if (option.description) {
    return t("原生说明：{0}。启用 {1} 会消耗更多额度或 credits，仅对支持的模型生效；可随时切换回标准速度。", option.description, option.label);
  }
  return t("启用 {0} 会消耗更多额度或 credits，仅对支持的模型生效；可随时切换回标准速度。", option.label);
}

function isTierOptionSelected(data: SpeedSettings, option: SpeedTierOption): boolean {
  if (data.configured !== "") {
    return data.configured === option.id;
  }
  // When following the CLI or Bot default (configured === ""), Standard is selected
  // only if the effective speed is actually off. When an inherited non-default tier
  // (e.g. CODEX_HOME/config.toml service_tier = "fast") is active or falling back,
  // Standard must stay selectable so clicking it explicitly writes tier: "default".
  if (option.id === "default") {
    return data.effectiveStatus === "off";
  }
  return data.effective === option.id && data.effectiveStatus !== "off";
}

function SpeedPanelContent({
  bot,
  data,
  busy,
  saving,
  error,
  online,
  onLoad,
  onSave,
  compactMenu,
}: {
  bot: Bot;
  data: SpeedSettings | undefined;
  busy: boolean;
  saving: boolean;
  error: unknown;
  online: boolean;
  onLoad: () => void;
  onSave: (revision: string, tier: SpeedTierId) => void;
  compactMenu?: boolean;
}) {
  const [pendingCostTier, setPendingCostTier] = useState<SpeedTierOption>();
  const confirmButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setPendingCostTier(undefined);
  }, [data?.revision, bot.id]);

  useEffect(() => {
    if (pendingCostTier) {
      confirmButtonRef.current?.focus({ preventScroll: true });
    }
  }, [pendingCostTier]);

  const disabled = busy || saving || !online || error !== undefined;
  const activeTierLabel = data ? speedTierLabel(data.effective, data.tiers) : t("标准");
  const configuredLabel = data && data.configured && data.configured !== "default"
    ? speedTierLabel(data.configured, data.tiers)
    : t("标准");
  const reasonText = data ? localizedSpeedReason(data) : undefined;

  function selectTier(option: SpeedTierOption) {
    if (!data || disabled || !option.eligible) return;
    if (isTierOptionSelected(data, option)) {
      setPendingCostTier(undefined);
      return;
    }
    if (option.billingImpact === "higher") {
      setPendingCostTier(option);
      return;
    }
    setPendingCostTier(undefined);
    onSave(data.revision, option.id);
  }

  function confirmPaidTier() {
    if (!data || !pendingCostTier || disabled) return;
    const tierId = pendingCostTier.id;
    setPendingCostTier(undefined);
    onSave(data.revision, tierId);
  }

  const provenanceLabel = !data
    ? undefined
    : data.liveObserved
      ? t("已从运行中会话确认")
      : data.capabilitySource === "cli_catalog"
        ? t("已从本机 CLI 能力目录读取")
        : data.capabilitySource === "fallback"
          ? t("CLI 能力目录暂不可用")
          : undefined;

  return <div className={`speed-panel${compactMenu ? " is-menu" : ""}`} data-engine={data?.engine ?? bot.engine}>
    <div className="speed-panel-header">
      <strong>{t("速度模式")}</strong>
      <span className="speed-panel-model">{data?.engine ?? bot.engine} · {data?.model || bot.model || t("引擎默认模型")}</span>
    </div>

    {data && <div className={`speed-status-box is-${data.effectiveStatus}`} role="status">
      <div className="speed-status-row">
        <span className="speed-status-label">
          {data.effectiveStatus === "active"
            ? t("当前生效：{0}", activeTierLabel)
            : data.effectiveStatus === "fallback"
              ? t("当前生效：标准（已选 {0} 未激活）", configuredLabel)
              : data.effectiveStatus === "unverified"
                ? t("已配置：{0}（待引擎确认）", configuredLabel)
                : t("当前生效：标准（默认）")}
        </span>
        {provenanceLabel && <span className="speed-provenance">{provenanceLabel}</span>}
      </div>
      {reasonText && <p className="speed-reason">{reasonText}</p>}
    </div>}

    {pendingCostTier && data && <div className="speed-cost-confirm" role="region" aria-label={t("确认额外消耗")}>
      <div className="speed-cost-confirm-title">
        <AlertTriangle size={15} aria-hidden="true"/>
        <strong>{t("启用 {0} 可能产生额外费用或更高额度消耗", pendingCostTier.label)}</strong>
      </div>
      <p>{costDisclosureCopy(data.engine, pendingCostTier)}</p>
      <div className="speed-cost-confirm-actions">
        <button type="button" data-menu-keep="" disabled={disabled} onClick={() => setPendingCostTier(undefined)}>{t("取消")}</button>
        <button ref={confirmButtonRef} type="button" className="primary" data-menu-keep="" disabled={disabled} onClick={confirmPaidTier}>{t("确认启用 {0}", pendingCostTier.label)}</button>
      </div>
    </div>}

    {data && data.tiers.length > 0 && <div className="speed-tier-list" role="group" aria-label={t("可选速度档位")}>
      {data.tiers.map(option => {
        const selected = isTierOptionSelected(data, option);
        const displayLabel = option.id === "default" ? t("标准（默认）") : option.label;
        const billingTag = option.costMultiplier !== undefined
          ? `${option.costMultiplier}x`
          : option.billingImpact === "higher"
            ? t("额外额度")
            : option.billingImpact === "lower"
              ? t("更低消耗")
              : undefined;
        return <button
          key={option.id}
          type="button"
          className={`speed-tier-option${selected ? " is-selected" : ""}${!option.eligible ? " is-ineligible" : ""}`}
          data-menu-keep=""
          data-tier={option.id}
          aria-pressed={selected}
          disabled={disabled || !option.eligible}
          onClick={() => selectTier(option)}
        >
          <span className="quick-setting-check" aria-hidden="true">{selected && <Check size={14}/>}</span>
          <span className="speed-tier-body">
            <span className="speed-tier-title-row">
              <span className="speed-tier-name">{displayLabel}</span>
              {billingTag && <span className={`speed-tier-badge is-${option.billingImpact}`}>{billingTag}</span>}
            </span>
            {option.description && option.eligible && <small className="speed-tier-desc">{option.description}</small>}
            {!option.eligible && option.reason && <small className="speed-tier-ineligible">{option.reason}</small>}
          </span>
        </button>;
      })}
    </div>}

    {data && data.tiers.length === 0 && !busy && <p className="speed-empty-note" role="status">
      {reasonText || t("当前引擎或 CLI 版本不提供速度档位。")}
    </p>}

    {busy && <p className="desktop-menu-note" role="status"><LoaderCircle size={14} className="spin"/>{saving ? t("保存中…") : t("正在读取…")}</p>}

    {error !== undefined && <div className="speed-error-box">
      <p className="quick-setting-error" role="alert">{speedSettingsErrorText(error)}</p>
      <button type="button" data-menu-keep="" disabled={busy || !online} onClick={onLoad}>{t("重新读取")}</button>
    </div>}

    {!online && <p className="desktop-menu-note" role="status">{t("连接恢复后即可操作")}</p>}

    {data && <p className="quick-setting-scope">
      {data.scope === "conversation"
        ? t("作用域：当前对话（OMP 会话）· 不影响其他对话，独立于模型与思考强度。")
        : t("作用域：{0}（所有对话共用）· 下次任务生效，独立于模型与思考强度，不改本机全局配置。", bot.name)}
      {data.activeTurns > 0 ? ` ${t("此 Bot 有 {0} 个执行中的任务。", data.activeTurns)}` : ""}
    </p>}
  </div>;
}

/** Desktop composer trigger sitting beside Model and Effort inside `.composer-model-controls`. */
export function ComposerSpeedButton({
  connection,
  bot,
  conversationId,
  online,
  owner,
  available,
  refreshKey,
}: {
  connection: HubConnection;
  bot: Bot;
  conversationId?: string;
  online: boolean;
  owner: boolean;
  available: boolean;
  refreshKey?: string | number;
}) {
  useLocale();
  const eligibleEngine = available && supportsNativeSpeedEngine(bot.engine);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const menuId = useId();

  const { data, busy, saving, error, saved, load, save } = useSpeedSettings(
    connection,
    bot.id,
    conversationId,
    eligibleEngine && owner && online,
    `${bot.model}:${refreshKey ?? ""}`,
  );

  useEffect(() => {
    if (!owner || !eligibleEngine) setOpen(false);
  }, [owner, eligibleEngine]);

  useEffect(() => {
    if (open && eligibleEngine && owner && online && !saving) {
      void load();
    }
  }, [open]);

  useEffect(() => {
    if (saved && data) {
      setNotice(isPendingClaudeTier(data)
        ? t("速度模式已保存为 {0}，待引擎确认是否生效", speedTierLabel(data.effective, data.tiers))
        : t("速度模式已更新为 {0}", speedTierLabel(data.effective, data.tiers)));
    }
  }, [saved, data]);

  useLayoutEffect(() => {
    if (!open && restoreFocus.current) {
      restoreFocus.current = false;
      trigger.current?.focus({ preventScroll: true });
    }
  }, [open]);

  if (!eligibleEngine) return null;
  if (error instanceof HubHttpError && error.status === 404 && !data && !open) return null;

  const summary = speedTriggerSummary(data);
  const title = !owner
    ? t("仅拥有者可修改 Bot 设置")
    : !online
      ? t("Bot 当前离线。连接恢复后再调整速度模式。")
      : bot.engine === "omp"
        ? t("当前对话 OMP 速度模式（独立于模型与思考强度）")
        : t("速度模式（所有对话共用，独立于模型与思考强度）");

  return <>
    <button
      ref={trigger}
      type="button"
      className={`composer-speed-trigger is-${summary.tone}`}
      aria-label={t("速度模式：{0}", summary.label)}
      aria-controls={open ? menuId : undefined}
      aria-expanded={open}
      title={title}
      disabled={!owner || !online || saving}
      onClick={() => { if (!saving) setOpen(prev => !prev); }}
    >
      <Gauge size={13} aria-hidden="true"/>
      <span>{summary.label}</span>
      <ChevronDown size={12} aria-hidden="true"/>
    </button>
    <span className="screen-reader-only" role="status">{notice}</span>
    {open && owner && <DesktopMenuPortalContext.Provider value={true}>
      <DesktopMenu
        id={menuId}
        label={t("快捷选择速度模式")}
        open
        close={() => { if (!saving) { restoreFocus.current = true; setOpen(false); } }}
        trigger={trigger}
        placement="up-end"
        className="composer-settings-menu composer-speed-menu"
      >
        <SpeedPanelContent
          bot={bot}
          data={data}
          busy={busy}
          saving={saving}
          error={error}
          online={online}
          onLoad={() => void load()}
          onSave={(revision, tier) => void save(revision, tier)}
          compactMenu
        />
      </DesktopMenu>
    </DesktopMenuPortalContext.Provider>}
  </>;
}

/** Mobile in-chat header button + mobile sheet (1-tap speed access directly from chat). */
export function MobileSpeedTrigger({
  connection,
  bot,
  conversationId,
  online,
  owner,
  available,
  refreshKey,
  externalOpen,
  onExternalOpenChange,
  returnFocusOverride,
  hideHeaderWhenOff,
}: {
  connection: HubConnection;
  bot: Bot;
  conversationId?: string;
  online: boolean;
  owner: boolean;
  available: boolean;
  refreshKey?: string | number;
  externalOpen?: boolean;
  onExternalOpenChange?: (open: boolean) => void;
  returnFocusOverride?: RefObject<HTMLElement | null>;
  /** On multi-host phone headers, yield the narrow 320px header while speed is Standard default; keep dialog and active/fallback pill available. */
  hideHeaderWhenOff?: boolean;
}) {
  useLocale();
  const eligibleEngine = available && supportsNativeSpeedEngine(bot.engine);
  const [localOpen, setLocalOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const open = externalOpen ?? localOpen;
  const setOpen = (next: boolean) => {
    setLocalOpen(next);
    onExternalOpenChange?.(next);
  };

  const { data, busy, saving, error, load, save } = useSpeedSettings(
    connection,
    bot.id,
    conversationId,
    eligibleEngine && owner && online,
    `${bot.model}:${refreshKey ?? ""}`,
  );

  useEffect(() => {
    if (!owner || !eligibleEngine) setOpen(false);
  }, [owner, eligibleEngine]);

  useEffect(() => {
    if (open && eligibleEngine && owner && online && !saving) {
      void load();
    }
  }, [open]);

  if (!eligibleEngine || !owner) return null;
  if (error instanceof HubHttpError && error.status === 404 && !data && !open) return null;

  const summary = speedTriggerSummary(data);
  const showBadgeText = summary.tone !== "off";
  const showHeaderButton = !hideHeaderWhenOff || showBadgeText;

  return <>
    {showHeaderButton && <button
      ref={trigger}
      type="button"
      className={`icon-button phone-speed-trigger is-${summary.tone}${showBadgeText ? " has-label" : ""}`}
      aria-label={t("速度模式：{0}", summary.label)}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={t("速度模式：{0}", summary.label)}
      disabled={!online}
      onClick={() => setOpen(true)}
    >
      <Gauge size={18} aria-hidden="true"/>
      {showBadgeText && <span>{summary.label}</span>}
    </button>}
    {open && <CreationDialog
      mobilePage
      title={t("速度模式")}
      closeLabel={t("关闭速度模式")}
      close={() => { if (!saving) setOpen(false); }}
      busy={saving}
      returnFocus={showHeaderButton ? trigger : returnFocusOverride}
    >
      <SpeedPanelContent
        bot={bot}
        data={data}
        busy={busy}
        saving={saving}
        error={error}
        online={online}
        onLoad={() => void load()}
        onSave={(revision, tier) => void save(revision, tier)}
      />
    </CreationDialog>}
  </>;
}

/** Row inside Bot Settings panel for inspecting/changing Bot-wide speed defaults. */
export function SpeedSettingsControl({
  connection,
  bot,
  online,
  owner,
  available,
}: {
  connection: HubConnection;
  bot: Bot;
  online: boolean;
  owner: boolean;
  available: boolean;
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const eligibleEngine = available && supportsNativeSpeedEngine(bot.engine);

  const { data, busy, saving, error, load, save } = useSpeedSettings(
    connection,
    bot.id,
    undefined,
    eligibleEngine && owner && online && open,
    bot.model,
  );

  useEffect(() => {
    if (!owner) setOpen(false);
  }, [owner]);

  if (!eligibleEngine) return null;
  if (error instanceof HubHttpError && error.status === 404 && !data && !open) return null;

  const summary = data ? speedTriggerSummary(data).label : t("查看与调整");

  return <>
    <button
      ref={trigger}
      type="button"
      className="header-effort"
      aria-label={t("调整 Bot 速度模式")}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={!owner ? t("仅拥有者可修改 Bot 设置") : t("调整 Bot 速度模式")}
      disabled={!owner}
      onClick={() => setOpen(true)}
    >
      <span>{summary}</span>
      <ChevronDown size={12} aria-hidden="true"/>
    </button>
    {open && owner && <CreationDialog
      mobilePage
      title={t("速度模式")}
      closeLabel={t("关闭速度模式")}
      close={() => { if (!saving) setOpen(false); }}
      busy={saving}
      returnFocus={trigger}
    >
      <SpeedPanelContent
        bot={bot}
        data={data}
        busy={busy}
        saving={saving}
        error={error}
        online={online}
        onLoad={() => void load()}
        onSave={(revision, tier) => void save(revision, tier)}
      />
    </CreationDialog>}
  </>;
}

/** Row inside mobile "..." Chat Actions sheet for quick access to Speed mode. */
export function MobileSpeedActionRow({
  bot,
  available,
  owner,
  online,
  onOpen,
}: {
  bot: Bot | undefined;
  available: boolean;
  owner: boolean;
  online: boolean;
  onOpen: () => void;
}) {
  useLocale();
  if (!bot || bot.deletedAt || !available || !owner || !supportsNativeSpeedEngine(bot.engine)) return null;
  return <button
    type="button"
    aria-label={t("速度模式")}
    disabled={!online}
    onClick={onOpen}
  >
    <Gauge size={20} aria-hidden="true"/>
    <span className="action-label">{t("速度模式")}</span>
    <ChevronRight className="action-chevron" size={18} aria-hidden="true"/>
  </button>;
}
