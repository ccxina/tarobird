import { DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS, DEEPSEEK_CATALOG_INTERACTIVE_QUERY } from "../../src/client-protocol/deepseek-catalog-timing.js";
import { antigravityConversationPreset, antigravityPreset, antigravityPresets } from "../../src/client-protocol/antigravity-presets.js";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Check, LoaderCircle } from "lucide-react";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { ConversationSettingScope, EffortValue } from "../../src/client-protocol/effort.js";
import { deepSeekDefaultUnavailable, modelSettingsSchema, type ModelSettings } from "../../src/client-protocol/model.js";
import type { Bot, HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { HubHttpError } from "./http-error.js";
import { botEffortLabel, conversationModelChoice, modelOptionLabel, modelOptions, selectedModelOption } from "./model-selection.js";
import { DeepSeekModelCatalogNotice, deepSeekCatalogBlocked } from "./DeepSeekModelCatalog.js";
import { PiModelCatalogNotice } from "./PiModelSelect.js";
import { useModelPickerCatalog, type PreparedConversationCatalog } from "./use-model-picker-catalog.js";
import { timeoutSignal } from "./abort-signals.js";
import { t, useLocale } from "./i18n.js";

export function conversationModelErrorText(error: unknown): string {
  if (error instanceof HubHttpError && error.status === 404) {
    return t("此主机尚不支持按对话设置模型，请更新主机版本。");
  }
  switch (error instanceof Error ? error.message : "") {
    case "model_unavailable":
    case "model_id_invalid":
      return t("所选模型当前不可用或不受此 CLI 支持，请重新读取可用模型。");
    case "model_pi_session_managed":
      return t("Pi 对话请在「Pi 对话设置」中调整当前会话模型。");
    case "model_catalog_unavailable":
      return t("暂时无法读取模型目录，请稍后重试。");
    case "model_config_unreadable":
      return t("无法完整读取 Bot 配置，请先检查主机上的配置文件。");
    case "model_engine_changed":
      return t("Bot 引擎已更改，请待主机完成重启后再调整。");
    case "model_effort_incompatible":
      return t("所选模型与当前思考强度不兼容，请重新选择。");
    case "conversation_archived":
      return t("已归档对话不能修改模型。");
    case "bot_offline":
      return t("Bot 当前离线。连接恢复后再调整模型。");
    default:
      return t("未能保存模型设置，原有设置未被更改。");
  }
}

export function conversationEffortErrorText(error: unknown): string {
  if (error instanceof HubHttpError && error.status === 404) {
    return t("此主机尚不支持按对话设置思考强度，请更新主机版本。");
  }
  switch (error instanceof Error ? error.message : "") {
    case "effort_incompatible":
      return t("当前模型或此 Bot 其他对话所选模型不支持此思考强度，原有设置未被更改。");
    case "effort_pi_session_managed":
      return t("Pi 对话请在「Pi 对话设置」中按当前会话模型调整思考强度。");
    case "effort_catalog_unavailable":
    case "model_catalog_unavailable":
      return t("暂时无法读取模型目录，请稍后重试。");
    case "effort_model_unavailable":
    case "model_unavailable":
      return t("当前模型暂不可用，请先在 Bot 设置中检查模型配置。");
    case "effort_config_unreadable":
    case "model_config_unreadable":
      return t("无法完整读取 Bot 配置，请先检查主机上的配置文件。");
    case "effort_engine_changed":
    case "model_engine_changed":
      return t("Bot 引擎已更改，请待主机完成重启后再调整。");
    case "conversation_archived":
      return t("已归档对话不能修改思考强度。");
    case "bot_offline":
      return t("Bot 当前离线。连接恢复后再调整思考强度。");
    default:
      return t("未能保存此对话思考强度，原有设置未被更改。");
  }
}

export function formatConversationEffortOption(engine: string, level: EffortValue, globalMode = false): string {
  if (!level) return globalMode ? t("跟随引擎默认") : t("使用 Bot 默认");
  if ((engine === "deepseek" || engine === "opencode") && level === "off") return t("关闭推理（off）");
  return level;
}

export function effectiveConversationModel(
  conversation: Conversation | undefined,
  bot: Pick<Bot, "id" | "engine" | "model">,
): {
  override: string;
  botDefault: string;
  effective: string;
} {
  const override = conversation?.modelOverrides?.[bot.id] ?? "";
  const botDefault = bot.model || "";
  const model = override || botDefault;
  const effort = conversation?.effortOverrides?.[bot.id];
  return {
    override,
    botDefault,
    effective: bot.engine === "antigravity" && effort ? antigravityConversationPreset(model, effort) : model,
  };
}

export function effectiveConversationEffort(
  conversation: Conversation | undefined,
  bot: Pick<Bot, "id" | "engine" | "model" | "effort">,
) {
  const override = conversation?.effortOverrides?.[bot.id] ?? "";
  const selectedModel = conversation?.modelOverrides?.[bot.id];
  const usesModelDefault = bot.engine === "antigravity" && !!selectedModel;
  const modelPreset = usesModelDefault ? antigravityPreset(selectedModel)?.effort : undefined;
  const defaultEffort = usesModelDefault ? modelPreset || "" : botEffortLabel(bot);
  const effective = override || defaultEffort || t("跟随默认");
  const defaultLabel = modelPreset ? t("使用当前模型预设") : usesModelDefault ? t("跟随默认") : t("使用 Bot 默认");
  const summary = override ? t("{0} · 覆盖 Bot 默认", override)
    : usesModelDefault ? modelPreset ? t("使用当前模型预设（{0}）", modelPreset) : t("跟随默认")
      : t("使用 Bot 默认（{0}）", effective);
  return { override, defaultEffort, effective, defaultLabel, summary };
}

/** Exact effort levels supported for the given effective model (conversation model override
 * when editing locally, or Bot default model when editing globally) (#343). */
export function activeModelConversationEffortLevels(
  settings: ModelSettings | undefined,
  effectiveModelId?: string,
): Exclude<EffortValue, "">[] {
  if (!settings) return [];
  const targetModel = effectiveModelId !== undefined ? effectiveModelId : settings.model;
  if (settings.engine === "antigravity") {
    const presets = antigravityPresets(settings.choices, targetModel);
    return presets.length > 1 ? presets.map(preset => preset.effort) : [];
  }
  const exact = settings.choices.find((choice) => choice.id === targetModel);
  return (exact?.efforts ?? settings.customEfforts).filter((level): level is Exclude<EffortValue, ""> => level !== "");
}

export function conversationEffortPicker(
  conversation: Conversation, bot: Bot, settings: ModelSettings | undefined,
  globalChanges: boolean, botModelOverrides: string[],
) {
  const configured = settings ? { ...bot, ...settings } : bot;
  const { override, defaultEffort, defaultLabel: localDefaultLabel } = effectiveConversationEffort(conversation, configured);
  const { override: modelOverride, effective: effectiveModel } = effectiveConversationModel(conversation, configured);
  const engine = configured.engine;
  const agy = engine === "antigravity";
  const targetModelId = globalChanges ? configured.model : modelOverride || configured.model;
  const levels = activeModelConversationEffortLevels(settings, targetModelId);
  const globalIncompatibleLevel = (level: Exclude<EffortValue, "">) =>
    globalChanges && !!settings && botModelOverrides.some(model => agy
      ? !antigravityPresets(settings.choices, model).some(preset => preset.effort === level)
      : !activeModelConversationEffortLevels(settings, model).includes(level));
  const inherited = settings?.effort ?? bot.effort;
  const botDefaultIncompatible = Boolean(!agy && !globalChanges && modelOverride && settings && inherited
    && !activeModelConversationEffortLevels(settings, modelOverride).includes(inherited as Exclude<EffortValue, "">));
  const preset = agy && globalChanges ? antigravityPreset(targetModelId) : undefined;
  const defaultDisplay = defaultEffort || t("跟随默认");
  const defaultLabel = globalChanges
    ? preset ? t("沿用模型预设（{0}）", preset.effort) : t("跟随引擎默认")
    : localDefaultLabel;
  const defaultPressed = globalChanges ? !preset && !configured.effort && !override : !override;
  const levelPressed = (level: EffortValue) => globalChanges
    ? preset ? preset.effort === level : configured.effort === level && !override
    : override === level;
  return { engine, agy, override, effectiveModel, targetModelId, levels, defaultDisplay, defaultLabel,
    defaultPressed, levelPressed, botDefaultIncompatible, globalIncompatibleLevel };
}

export function useConversationEffortState({ connection, conversation, bot, online, active = true, catalog }: {
  catalog?: PreparedConversationCatalog;
  connection: HubConnection;
  conversation: Conversation;
  bot: Bot;
  online: boolean;
  active?: boolean;
}) {
  const [settings, setSettings] = useState<ModelSettings>();
  const [botModelOverrides, setBotModelOverrides] = useState<string[]>(() => {
    const own = conversation.modelOverrides?.[bot.id];
    return own ? [own] : [];
  });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const alive = useRef(true);
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const own = conversation.modelOverrides?.[bot.id];
    const seed = new Set<string>(own ? [own] : []);
    setBotModelOverrides([...seed]);
    const listFn = (connection as unknown as { cache?: { listConversations?: () => Promise<Conversation[]>; conversations?: () => Promise<Conversation[]> } }).cache;
    const reader = listFn?.listConversations ?? listFn?.conversations;
    if (typeof reader === "function") {
      void reader.call(listFn).then((rows) => {
        if (cancelled || !alive.current || !Array.isArray(rows)) return;
        for (const row of rows) {
          const override = row.modelOverrides?.[bot.id];
          if (override) seed.add(override);
        }
        setBotModelOverrides([...seed]);
      }).catch(() => undefined);
    }
    return () => { cancelled = true; };
  }, [active, bot.id, connection, conversation]);

  const load = useCallback(async (refresh = false) => {
    if (!active) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(undefined);
    try {
      const params = new URLSearchParams();
      if (refresh && (bot.engine === "antigravity" || bot.engine === "deepseek")) params.set("refresh", "1");
      if (bot.engine === "deepseek") params.set(DEEPSEEK_CATALOG_INTERACTIVE_QUERY, "1");
      const query = params.size ? "?" + params : "";
      const raw = await connection.http(`/api/bots/${encodeURIComponent(bot.id)}/model${query}`, {
        signal: AbortSignal.any([controller.signal, timeoutSignal(bot.engine === "deepseek" ? DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS : 20_000)]),
      });
      const parsed = modelSettingsSchema.parse(raw);
      if (alive.current && seq === requestSeq.current) {
        setSettings(parsed);
        setError(undefined);
      }
    } catch (err) {
      if (alive.current && seq === requestSeq.current && !controller.signal.aborted) {
        setError(err);
      }
    } finally {
      if (alive.current && seq === requestSeq.current) setLoading(false);
    }
  }, [active, bot.engine, bot.id, connection]);

  useEffect(() => {
    if (!active || !online || catalog) return;
    void load();
  }, [active, online, load, catalog]);

  const saveModel = useCallback(async (model: string, scope: ConversationSettingScope = "conversation"): Promise<Conversation | undefined> => {
    if (saving || (catalog && online && !catalog.settings)) return undefined;
    setSaving(true);
    setError(undefined);
    try {
      return await connection.setConversationModel(conversation.id, bot.id, model, {
        scope,
        ...(catalog?.settings ? { catalog: { view: catalog.view, revision: catalog.settings.revision } } : {}),
        signal: timeoutSignal(bot.engine === "deepseek" ? DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS : 20_000),
      });
    } catch (err) {
      if (alive.current) setError(err);
      return undefined;
    } finally {
      if (alive.current) setSaving(false);
    }
  }, [bot.id, bot.engine, connection, conversation.id, saving, catalog, online]);

  const save = useCallback(async (effort: EffortValue, scope: ConversationSettingScope = "conversation"): Promise<Conversation | undefined> => {
    if (saving || (catalog && online && !catalog.settings)) return undefined;
    setSaving(true);
    setError(undefined);
    try {
      return await connection.setConversationEffort(conversation.id, bot.id, effort, {
        scope,
        ...(catalog?.settings ? { catalog: { view: catalog.view, revision: catalog.settings.revision } } : {}),
        signal: timeoutSignal(bot.engine === "deepseek" ? DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS : 20_000),
      });
    } catch (err) {
      if (alive.current) setError(err);
      return undefined;
    } finally {
      if (alive.current) setSaving(false);
    }
  }, [bot.id, bot.engine, connection, conversation.id, saving, catalog, online]);

  return { settings: catalog ? catalog.settings : settings, botModelOverrides, loading: catalog ? catalog.busy : loading, saving, error: error ?? catalog?.error, load: catalog ? () => { setError(undefined); return catalog.reload(); } : load, save, saveModel };
}

type ConversationDialogProps = {
  connection: HubConnection;
  conversation: Conversation;
  bot: Bot;
  online: boolean;
  globalChanges?: boolean;
  returnFocus?: RefObject<HTMLElement | null>;
  close: () => void;
};

function CodexDialog({ props, kind }: { props: ConversationDialogProps; kind: "model" | "effort" }) {
  const [openedAt] = useState(() => performance.now());
  const { catalog } = useModelPickerCatalog(props.connection, props.bot, props.online, true, openedAt);
  return kind === "model" ? <ModelDialogBody {...props} catalog={catalog}/> : <EffortDialogBody {...props} catalog={catalog}/>;
}

export function ConversationModelDialog(props: ConversationDialogProps) {
  return props.bot.engine === "codex"
    ? <CodexDialog key={props.bot.id + ":" + props.conversation.id} props={props} kind="model"/>
    : <ModelDialogBody {...props}/>;
}
export function ConversationEffortDialog(props: ConversationDialogProps) {
  return props.bot.engine === "codex"
    ? <CodexDialog key={props.bot.id + ":" + props.conversation.id} props={props} kind="effort"/>
    : <EffortDialogBody {...props}/>;
}

function ModelDialogBody({ connection, conversation, bot, online, globalChanges = false, returnFocus, close, catalog }: ConversationDialogProps & { catalog?: PreparedConversationCatalog }) {
  useLocale();
  const { settings, loading, saving, error, load, saveModel } = useConversationEffortState({
    connection,
    conversation,
    bot,
    online,
    catalog,
  });
  const [search, setSearch] = useState("");
  const { override, botDefault, effective } = effectiveConversationModel(conversation, bot);
  const engine = settings?.engine ?? bot.engine;
  const catalogBlocked = deepSeekCatalogBlocked(engine, settings?.catalogStatus);
  const defaultUnavailable = deepSeekDefaultUnavailable(settings?.engine, settings?.catalogStatus, settings?.choices);
  const options = modelOptions(engine, settings?.choices ?? []).filter((item) => item.id !== "");
  const shownOptions = (engine === "pi" || engine === "omp" || engine === "opencode") && search.trim()
    ? options.filter((opt) => `${opt.label ?? ""} ${opt.id} ${opt.provider ?? ""}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    : options;
  const defaultDisplay = settings?.model || botDefault || t("引擎默认模型");
  const currentModel = globalChanges ? settings?.model ?? botDefault : effective;
  const selectedOption = selectedModelOption(options, globalChanges ? settings?.model ?? botDefault : override);
  const showRefresh = error === undefined && (engine === "pi" || engine === "omp" || engine === "opencode" || engine === "deepseek" || engine === "antigravity") && settings !== undefined && settings.catalogStatus !== "ready";
  const scope: ConversationSettingScope = globalChanges ? "global" : "conversation";

  async function choose(modelId: string) {
    if (saving) return;
    // In Global changes mode, never short-circuit even if the chosen model equals Bot default:
    // other conversations may still carry overrides that must be cleared (#343).
    if (!globalChanges && (modelId === override
      || engine === "antigravity" && !!modelId && !!override && modelId === currentModel)) {
      close();
      return;
    }
    const updated = await saveModel(modelId, scope);
    if (updated) close();
  }

  return <CreationDialog mobilePage title={t("此对话模型")} closeLabel={t("关闭此对话模型")} returnFocus={returnFocus} busy={saving} close={close}>
    <div className="conversation-effort-dialog" data-engine={engine} data-scope={scope}>
      <p className="muted">
        {t("当前生效：{0}", override ? `${effective} · ${t("此对话覆盖")}` : `${t("使用 Bot 默认")}（${defaultDisplay}）`)}
      </p>
      {(engine === "pi" || engine === "omp" || engine === "opencode") && settings && (
        <>
          <input
            className="pi-model-search"
            type="search"
            aria-label={t("搜索提供商或模型")}
            placeholder={t("搜索提供商或模型")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <PiModelCatalogNotice engine={engine} status={settings.catalogStatus}/>
        </>
      )}
      {engine === "deepseek" && settings && <DeepSeekModelCatalogNotice status={settings.catalogStatus} defaultUnavailable={defaultUnavailable}/>}
      {loading && <p className="desktop-menu-note" role="status"><LoaderCircle size={14} className="spin"/>{t("正在读取…")}</p>}
      <div className="mobile-chat-action-list" role="group" aria-label={t("此对话模型")}>
        <button
          type="button"
          className="conversation-effort-option"
          aria-pressed={globalChanges ? (settings?.model ?? botDefault) === "" && !override : !override}
          disabled={saving || (!!catalog && online && !settings) || (globalChanges ? (!online || defaultUnavailable) : (!online && !override))}
          onClick={() => void choose("")}
        >
          <span className="quick-setting-check">
            {(globalChanges ? (settings?.model ?? botDefault) === "" && !override : !override) && <Check size={16} aria-hidden="true"/>}
          </span>
          <span className="action-text">
            <span className="action-label">{globalChanges ? t("引擎默认模型") : t("使用 Bot 默认")}</span>
            <small className="action-note">{globalChanges ? (defaultUnavailable ? t("未设置") : t("跟随 CLI 默认")) : defaultDisplay}</small>
          </span>
        </button>
        {settings && !catalogBlocked && shownOptions.map((option) => {
          const pressed = option === selectedOption && (!globalChanges || !override);
          return (
            <button
              key={option.id}
              type="button"
              className="conversation-effort-option"
              aria-pressed={pressed}
              disabled={saving || loading || !online}
              onClick={() => void choose(conversationModelChoice(options, option, currentModel))}
            >
              <span className="quick-setting-check">{pressed && <Check size={16} aria-hidden="true"/>}</span>
              <span className="action-label">{modelOptionLabel(option, t("引擎默认模型"))}</span>
            </button>
          );
        })}
      </div>
      {error !== undefined && (
        <>
          <p className="quick-setting-error" role="alert">{conversationModelErrorText(error)}</p>
          <button type="button" disabled={loading || saving || !online} onClick={() => void load(true)}>{t("重新读取")}</button>
        </>
      )}
      {showRefresh && (
        <button type="button" disabled={loading || saving || !online} onClick={() => void load(true)}>{t("重新读取")}</button>
      )}
      {!online && <p className="muted" role="status">{t("Bot 当前离线。连接恢复后再调整模型。")}</p>}
      <p className="quick-setting-scope">
        {globalChanges
          ? t("全局修改已开启：将更新此 Bot 默认模型并同步到该 Bot 的所有对话（支持该思考强度的对话会保留原思考强度）")
          : t("仅影响当前对话（运行中修改将在下次任务生效）；开启设置中的「全局修改」可同步更改此 Bot 的全部对话")}
      </p>
    </div>
  </CreationDialog>;
}

function EffortDialogBody({ connection, conversation, bot, online, globalChanges = false, returnFocus, close, catalog }: ConversationDialogProps & { catalog?: PreparedConversationCatalog }) {
  useLocale();
  const { settings, botModelOverrides, loading, saving, error, load, save } = useConversationEffortState({
    connection,
    conversation,
    bot,
    online,
    catalog,
  });
  const { engine, agy, override, effectiveModel, targetModelId, levels, defaultDisplay, defaultLabel,
    defaultPressed, levelPressed, botDefaultIncompatible, globalIncompatibleLevel } =
    conversationEffortPicker(conversation, bot, settings, globalChanges, botModelOverrides);
  const displayedModel = globalChanges ? targetModelId : effectiveModel;
  const exactChoice = settings?.choices.find((choice) => choice.id === displayedModel);
  const activeModel = exactChoice ? modelOptionLabel(exactChoice, t("引擎默认模型")) : displayedModel || t("引擎默认模型");
  const hasGlobalIncompatible = levels.some(globalIncompatibleLevel);
  const { effective, summary } = effectiveConversationEffort(conversation, settings ? { ...bot, ...settings } : bot);
  const catalogBlocked = deepSeekCatalogBlocked(engine, settings?.catalogStatus);
  const defaultUnavailable = deepSeekDefaultUnavailable(settings?.engine, settings?.catalogStatus, settings?.choices);
  const showRefresh = error === undefined && (engine === "pi" || engine === "omp" || engine === "opencode" || engine === "deepseek" || engine === "antigravity") && settings !== undefined && settings.catalogStatus !== "ready";
  const scope: ConversationSettingScope = globalChanges ? "global" : "conversation";

  async function choose(level: EffortValue) {
    if (saving) return;
    if (!globalChanges && level === override) {
      close();
      return;
    }
    const updated = await save(level, scope);
    if (updated) close();
  }

  return <CreationDialog mobilePage title={t("此对话思考强度")} closeLabel={t("关闭此对话思考强度")} returnFocus={returnFocus} busy={saving} close={close}>
    <div className="conversation-effort-dialog" data-engine={engine} data-scope={scope}>
      <p className="muted">{t("当前生效：{0}", override ? `${effective} · ${t("此对话覆盖")}` : summary)}</p>
      <p className="muted">{t("模型：{0} · {1}", activeModel, engine)}</p>
      {(engine === "pi" || engine === "omp" || engine === "opencode") && settings && <PiModelCatalogNotice engine={engine} status={settings.catalogStatus}/>}
      {engine === "deepseek" && settings && <DeepSeekModelCatalogNotice status={settings.catalogStatus} defaultUnavailable={defaultUnavailable}/>}
      {loading && <p className="desktop-menu-note" role="status"><LoaderCircle size={14} className="spin"/>{t("正在读取…")}</p>}
      <div className="mobile-chat-action-list" role="group" aria-label={t("此对话思考强度")}>
        <button
          type="button"
          className="conversation-effort-option"
          aria-pressed={defaultPressed}
          disabled={saving || (!!catalog && online && !settings) || botDefaultIncompatible || (globalChanges ? !online : (!online && !override))}
          onClick={() => void choose("")}
        >
          <span className="quick-setting-check">
            {defaultPressed && <Check size={16} aria-hidden="true"/>}
          </span>
          <span className="action-text">
            <span className="action-label">{defaultLabel}</span>
            {(!globalChanges && defaultDisplay !== defaultLabel || globalChanges && !agy) && <small className="action-note">{globalChanges ? t("恢复 CLI 默认思考强度") : defaultDisplay}</small>}
          </span>
        </button>
        {settings && !catalogBlocked && levels.map((level) => {
          const pressed = levelPressed(level);
          const levelIncompatible = globalIncompatibleLevel(level);
          return (
            <button
              key={level}
              type="button"
              className="conversation-effort-option"
              aria-pressed={pressed}
              disabled={saving || loading || !online || levelIncompatible || (defaultUnavailable && targetModelId === "")}
              onClick={() => void choose(level)}
            >
              <span className="quick-setting-check">{pressed && <Check size={16} aria-hidden="true"/>}</span>
              <span className="action-label">{formatConversationEffortOption(engine, level, globalChanges)}</span>
            </button>
          );
        })}
      </div>
      {botDefaultIncompatible && (
        <p className="muted" role="status">{t("当前对话模型不支持 Bot 默认思考强度（{0}），原有覆盖已保留。", defaultDisplay)}</p>
      )}
      {hasGlobalIncompatible && (
        <p className="muted" role="status">{t("部分对话单独指定了其他模型，不支持的思考强度已禁用。")}</p>
      )}
      {settings && !loading && !catalogBlocked && !(defaultUnavailable && targetModelId === "") && levels.length === 0 && (
        <p className="muted" role="status">{agy && settings.catalogStatus === "unavailable" ? t("暂时无法读取模型目录，请稍后重试。") : t("当前模型不支持调节思考强度")}</p>
      )}
      {error !== undefined && (
        <>
          <p className="quick-setting-error" role="alert">{conversationEffortErrorText(error)}</p>
          <button type="button" disabled={loading || saving || !online} onClick={() => void load(true)}>{t("重新读取")}</button>
        </>
      )}
      {showRefresh && (
        <button type="button" disabled={loading || saving || !online} onClick={() => void load(true)}>{t("重新读取")}</button>
      )}
      {!online && <p className="muted" role="status">{t("Bot 当前离线。连接恢复后再调整思考强度。")}</p>}
      <p className="quick-setting-scope">
        {globalChanges
          ? agy ? t("全局修改已开启：此 Bot 的所有对话都将使用所选强度，并保留各自的模型家族")
            : t("全局修改已开启：将更新此 Bot 默认思考强度并同步到该 Bot 的所有对话（各对话的模型保持不变）")
          : t("仅影响当前对话（运行中修改将在下次任务生效）；开启设置中的「全局修改」可同步更改此 Bot 的全部对话")}
      </p>
    </div>
  </CreationDialog>;
}
