import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Check, ChevronDown, Cpu, LoaderCircle, Zap } from "lucide-react";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { ConversationSettingScope, EffortValue } from "../../src/client-protocol/effort.js";
import { codexPickerSettingsSchema, deepSeekDefaultUnavailable, modelSettingsSchema, type ModelSettings } from "../../src/client-protocol/model.js";
import type { Bot, HubConnection } from "./connection.js";
import { DesktopMenu, DesktopMenuPortalContext } from "./DesktopMenu.js";
import { useBotSettingsRequest } from "./bot-settings-request.js";
import { useConnectionSelection } from "./connection-selection.js";
import { modelSettingsErrorText } from "./ModelControl.js";
import { botEffortLabel, modelOptionLabel, modelOptions, selectedModelOption, selectedModelEffort, selectModel, selectModelEffort } from "./model-selection.js";
import {
  activeModelConversationEffortLevels,
  conversationEffortErrorText,
  conversationModelErrorText,
  effectiveConversationEffort,
  effectiveConversationModel,
  formatConversationEffortOption,
  useConversationEffortState,
  type PreparedConversationCatalog,
} from "./ConversationEffortDialog.js";
import { t, useLocale } from "./i18n.js";
import "./composer-model-controls.css";
import { PiModelCatalogNotice } from "./PiModelSelect.js";
import { DeepSeekModelCatalogNotice, deepSeekCatalogBlocked } from "./DeepSeekModelCatalog.js";
import { ComposerSpeedButton } from "./SpeedControl.js";

type Picker = "model" | "effort";
const CODEX_PICKER_REFRESH_MS = 5_000;
type ModelChoice = Pick<ModelSettings, "model" | "effort">;

function codexCatalogError(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.message === "codex_catalog_unsupported") return t("此主机或 Bot 尚不支持读取 Codex CLI 模型目录。");
  if (error.message === "model_catalog_unavailable") return t("未能完整读取主机的 Codex CLI 模型目录。请检查 Codex 配置后重试。");
  return undefined;
}

/** Quick model & reasoning effort controls in the composer (#343).
 * When `globalChanges` is OFF (default), edits apply strictly to the current conversation.
 * When `globalChanges` is ON, edits update the Bot default and clear overrides across all
 * conversations of that Bot independently per field, with no extra scope prompt. */
export function ComposerModelControls({
  connection,
  bot,
  conversation,
  conversationId,
  speedAvailable = false,
  speedRefreshKey,
  conversationModelAvailable = false,
  conversationEffortAvailable = false,
  globalChanges = false,
  online,
  owner,
}: {
  connection: HubConnection;
  bot: Bot;
  conversation?: Conversation;
  conversationId?: string;
  speedAvailable?: boolean;
  speedRefreshKey?: string | number;
  conversationModelAvailable?: boolean;
  conversationEffortAvailable?: boolean;
  globalChanges?: boolean;
  online: boolean;
  owner: boolean;
}) {
  useLocale();
  const [picker, setPicker] = useState<Picker>(), [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [openedAt, setOpenedAt] = useState<number>();
  const modelTrigger = useRef<HTMLButtonElement>(null), effortTrigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  useEffect(() => {
    if (!owner) { setPicker(undefined); setOpenedAt(undefined); }
  }, [owner]);
  useLayoutEffect(() => {
    if (!picker && !saving && restoreFocus.current) { restoreFocus.current.focus({ preventScroll: true }); restoreFocus.current = null; }
  }, [picker, saving]);

  const perConversationModel = !!conversation && !conversation.archived && conversationModelAvailable;
  const perConversationEffort = !!conversation && !conversation.archived && conversationEffortAvailable;
  const { override: modelOverride, effective: effectiveModel } = effectiveConversationModel(perConversationModel ? conversation : undefined, bot);
  const { override: effortOverride, effective: effortLabel } = effectiveConversationEffort(perConversationEffort ? conversation : undefined, bot);
  const displayedModel = effectiveModel || t("引擎默认模型");

  const modelTitle = !owner
    ? t("仅拥有者可修改 Bot 设置")
    : !online && !(perConversationModel && modelOverride && !globalChanges)
      ? t("Bot 当前离线。连接恢复后再调整模型和思考强度。")
      : perConversationModel
        ? (globalChanges
          ? t("全局修改已开启：修改将更新此 Bot 默认模型并同步到该 Bot 的所有对话")
          : t("仅影响当前对话（运行中修改将在下次任务生效）；开启设置中的「全局修改」可同步更改此 Bot 的全部对话"))
        : bot.engine === "pi"
          ? t("修改 Bot 默认会用于后续任务；/model 只调整当前对话")
          : t("此 Bot 的所有对话、群聊和话题共用");

  const effortTitle = !owner
    ? t("仅拥有者可修改 Bot 设置")
    : perConversationEffort
      ? (globalChanges
        ? t("全局修改已开启：修改将更新此 Bot 默认思考强度并同步到该 Bot 的所有对话")
        : t("仅影响当前对话（运行中修改将在下次任务生效）；开启设置中的「全局修改」可同步更改此 Bot 的全部对话"))
      : modelTitle;

  function open(next: Picker) {
    if (!owner || saving) return;
    setNotice("");
    setOpenedAt(performance.now());
    setPicker(previous => previous === next ? undefined : next);
  }

  function renderConversationMenu(catalog?: PreparedConversationCatalog) {
    return <>
    {picker === "model" && owner && perConversationModel && conversation && (
      <ConversationModelMenu
        key={`conv-model:${conversation.id}:${bot.id}:${globalChanges ? "g" : "c"}`}
        catalog={catalog}
        id={id}
        connection={connection}
        conversation={conversation}
        bot={bot}
        online={online}
        globalChanges={globalChanges}
        trigger={modelTrigger}
        close={() => setPicker(undefined)}
        onSaving={setSaving}
        saved={(next) => {
          restoreFocus.current = modelTrigger.current;
          setNotice(globalChanges
            ? t("已全局将此 Bot 及全部对话模型设为 {0}", next || t("引擎默认模型"))
            : next
              ? t("此对话模型已设为 {0}", next)
              : t("此对话已恢复使用 Bot 默认模型"));
        }}
      />
    )}

    {picker === "effort" && owner && perConversationEffort && conversation && (
      <ConversationEffortMenu
        key={`conv-effort:${conversation.id}:${bot.id}:${globalChanges ? "g" : "c"}`}
        catalog={catalog}
        id={id}
        connection={connection}
        conversation={conversation}
        bot={bot}
        online={online}
        globalChanges={globalChanges}
        trigger={effortTrigger}
        close={() => setPicker(undefined)}
        onSaving={setSaving}
        saved={(next) => {
          restoreFocus.current = effortTrigger.current;
          setNotice(globalChanges
            ? t("已全局将此 Bot 及全部对话思考强度设为 {0}", next || t("跟随引擎默认"))
            : next
              ? t("此对话思考强度已设为 {0}", next)
              : t("此对话已恢复使用 Bot 默认思考强度"));
        }}
      />
    )}

    </>;
  }

  return <div className="composer-model-controls" role="group" aria-label={t("Bot 设置")}>
    <button
      ref={modelTrigger}
      type="button"
      className="composer-model-trigger"
      data-conversation-override={modelOverride ? "true" : undefined}
      aria-label={perConversationModel ? t("此对话模型：{0}", displayedModel) : t("模型设置：{0}", displayedModel)}
      aria-controls={picker === "model" ? id : undefined}
      aria-expanded={picker === "model"}
      title={modelTitle}
      disabled={!owner || (!online && !(perConversationModel && modelOverride && !globalChanges)) || saving}
      onClick={() => open("model")}
    >
      <Cpu size={13} aria-hidden="true"/><span>{displayedModel}</span><ChevronDown size={12} aria-hidden="true"/>
    </button>
    <button
      ref={effortTrigger}
      type="button"
      className="composer-effort-trigger"
      data-conversation-override={effortOverride ? "true" : undefined}
      aria-label={perConversationEffort ? t("此对话思考强度：{0}", effortLabel) : t("思考强度：{0}", effortLabel)}
      aria-controls={picker === "effort" ? id : undefined}
      aria-expanded={picker === "effort"}
      title={effortTitle}
      disabled={!owner || (!online && !(perConversationEffort && effortOverride && !globalChanges)) || saving}
      onClick={() => open("effort")}
    >
      <Zap size={13} aria-hidden="true"/><span>{effortLabel}</span><ChevronDown size={12} aria-hidden="true"/>
    </button>
    <ComposerSpeedButton connection={connection} bot={bot} conversationId={conversationId} online={online} owner={owner} available={speedAvailable} refreshKey={speedRefreshKey}/>
    <span className="screen-reader-only" role="status">{notice}</span>

    {bot.engine !== "codex" && renderConversationMenu()}
    {owner && (bot.engine === "codex" || (picker && !(picker === "model" ? perConversationModel : perConversationEffort))) && (
      <ComposerModelMenu
        key={bot.engine === "codex" ? `codex:${connection.state.user?.id}:${bot.id}` : picker}
        id={id} picker={picker} openedAt={openedAt ?? 0} connection={connection} bot={bot} online={online}
        renderScoped={picker && (picker === "model" ? perConversationModel : perConversationEffort) ? renderConversationMenu : undefined}
        trigger={picker === "model" ? modelTrigger : effortTrigger} close={() => setPicker(undefined)} onSaving={setSaving}
        saved={data => {
          restoreFocus.current = (picker === "model" ? modelTrigger : effortTrigger).current;
          setNotice(t("已切换为 {0} · {1}", data.model || t("引擎默认模型"), botEffortLabel(data) || t("跟随默认")));
        }}/>
    )}
  </div>;
}

function ConversationModelMenu({ id, connection, conversation, bot, online, globalChanges, trigger, close, onSaving, saved, catalog }: {
  catalog?: PreparedConversationCatalog;
  id: string; connection: HubConnection; conversation: Conversation; bot: Bot; online: boolean; globalChanges: boolean;
  trigger: RefObject<HTMLButtonElement | null>; close: () => void; onSaving: (value: boolean) => void; saved: (model: string) => void;
}) {
  const { settings, loading, saving, error, load, saveModel } = useConversationEffortState({
    connection,
    conversation,
    bot,
    online,
    catalog,
  });
  const [search, setSearch] = useState("");
  useEffect(() => { onSaving(saving); return () => onSaving(false); }, [saving, onSaving]);
  useEffect(() => {
    if (!settings || loading || error !== undefined) return;
    const panel = document.getElementById(id);
    (panel?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? panel?.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
  }, [settings, loading, error, id]);

  const { override, botDefault } = effectiveConversationModel(conversation, bot);
  const engine = settings?.engine ?? bot.engine;
  const catalogBlocked = deepSeekCatalogBlocked(engine, settings?.catalogStatus);
  const defaultUnavailable = deepSeekDefaultUnavailable(settings?.engine, settings?.catalogStatus, settings?.choices);
  const options = modelOptions(engine, settings?.choices ?? []).filter((item) => item.id !== "");
  const shownOptions = (engine === "pi" || engine === "omp") && search.trim()
    ? options.filter((opt) => `${opt.label ?? ""} ${opt.id} ${opt.provider ?? ""}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    : options;
  const defaultDisplay = settings?.model || botDefault || t("引擎默认模型");
  const showRefresh = error === undefined && (engine === "pi" || engine === "omp" || engine === "deepseek") && settings !== undefined && settings.catalogStatus !== "ready";
  const busy = loading || saving;
  const scope: ConversationSettingScope = globalChanges ? "global" : "conversation";

  async function choose(modelId: string) {
    if (saving) return;
    if (!globalChanges && modelId === override) {
      trigger.current?.focus({ preventScroll: true });
      close();
      return;
    }
    const updated = await saveModel(modelId, scope);
    if (updated) {
      saved(modelId);
      close();
    }
  }

  return <DesktopMenuPortalContext.Provider value={true}>
    <DesktopMenu id={id} label={globalChanges ? t("选择模型（全局修改）") : t("此对话模型")} open close={() => { if (!saving) close(); }} trigger={trigger} placement="up-end" className="composer-settings-menu">
      <p className="desktop-menu-heading">
        <span>{globalChanges ? t("选择模型（全局修改）") : t("此对话模型")}</span>
        <span className="desktop-menu-value">{engine}</span>
      </p>
      {(engine === "pi" || engine === "omp") && settings && (
        <>
          <input
            className="pi-model-search"
            type="search"
            aria-label={t("搜索提供商或模型")}
            placeholder={t("搜索提供商或模型")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => { if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation(); }}
          />
          <PiModelCatalogNotice engine={engine} status={settings.catalogStatus}/>
        </>
      )}
      {engine === "deepseek" && settings && <DeepSeekModelCatalogNotice status={settings.catalogStatus} defaultUnavailable={defaultUnavailable}/>}
      {(settings || override) && (
        <button
          type="button"
          data-menu-keep=""
          aria-pressed={globalChanges ? (settings?.model ?? botDefault) === "" && !override : !override}
          disabled={saving || (online && error !== undefined) || (globalChanges ? (!online || defaultUnavailable) : (!online && !override))}
          onClick={() => void choose("")}
        >
          <span className="quick-setting-check">
            {(globalChanges ? (settings?.model ?? botDefault) === "" && !override : !override) && <Check size={14}/>}
          </span>
          <span className="desktop-menu-label">{globalChanges ? t("引擎默认模型") : t("使用 Bot 默认")}</span>
          <span className="desktop-menu-value">{globalChanges ? (defaultUnavailable ? t("未设置") : t("跟随默认")) : defaultDisplay}</span>
        </button>
      )}
      {settings && !catalogBlocked && shownOptions.map((option) => {
        const pressed = globalChanges ? (settings.model === option.id && !override) : override === option.id;
        return (
          <button
            key={option.id}
            type="button"
            data-menu-keep=""
            aria-pressed={pressed}
            disabled={busy || !online || error !== undefined}
            onClick={() => void choose(option.id)}
          >
            <span className="quick-setting-check">{pressed && <Check size={14}/>}</span>
            <span className="desktop-menu-label">{modelOptionLabel(option, t("引擎默认模型"))}</span>
          </button>
        );
      })}
      {settings && !shownOptions.length && !catalogBlocked && <p className="desktop-menu-note" role="status">{t("没有匹配的模型")}</p>}
      {busy && <p className="desktop-menu-note" role="status">{(saving || !catalog) && <LoaderCircle size={14} className="spin"/>}{saving ? t("保存中…") : t("正在读取…")}</p>}
      {error !== undefined && (
        <>
          <p className="quick-setting-error" role="alert">{(catalog && codexCatalogError(error)) ?? conversationModelErrorText(error)}</p>
          <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>
        </>
      )}
      {showRefresh && (
        <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>
      )}
      {!online && <p className="desktop-menu-note" role="status">{t("连接恢复后即可操作")}</p>}
      <p className="quick-setting-scope">
        {globalChanges
          ? t("全局修改已开启：将更新此 Bot 默认模型并同步到该 Bot 的所有对话")
          : t("仅影响当前对话（运行中修改将在下次任务生效）；开启设置中的「全局修改」可同步更改此 Bot 的全部对话")}
      </p>
    </DesktopMenu>
  </DesktopMenuPortalContext.Provider>;
}

function ConversationEffortMenu({ id, connection, conversation, bot, online, globalChanges, trigger, close, onSaving, saved, catalog }: {
  catalog?: PreparedConversationCatalog;
  id: string; connection: HubConnection; conversation: Conversation; bot: Bot; online: boolean; globalChanges: boolean;
  trigger: RefObject<HTMLButtonElement | null>; close: () => void; onSaving: (value: boolean) => void; saved: (effort: EffortValue) => void;
}) {
  const { settings, botModelOverrides, loading, saving, error, load, save } = useConversationEffortState({
    connection,
    conversation,
    bot,
    online,
    catalog,
  });
  useEffect(() => { onSaving(saving); return () => onSaving(false); }, [saving, onSaving]);
  useEffect(() => {
    if (!settings || loading || error !== undefined) return;
    const panel = document.getElementById(id);
    (panel?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? panel?.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
  }, [settings, loading, error, id]);
  const { override, botDefault } = effectiveConversationEffort(conversation, bot);
  const { override: modelOverride } = effectiveConversationModel(conversation, bot);
  const engine = settings?.engine ?? bot.engine;
  const targetModelId = globalChanges ? (settings?.model ?? bot.model) : (modelOverride || settings?.model || bot.model);
  const levels = activeModelConversationEffortLevels(settings, targetModelId);
  const globalIncompatibleLevel = (level: Exclude<EffortValue, "">): boolean =>
    Boolean(globalChanges && settings && botModelOverrides.some((m) => !activeModelConversationEffortLevels(settings, m).includes(level)));
  const hasGlobalIncompatible = globalChanges && levels.some(globalIncompatibleLevel);
  const inheritedBotEffort = (settings?.effort ?? bot.effort ?? "") as EffortValue;
  const botDefaultIncompatible = Boolean(!globalChanges && modelOverride && settings && inheritedBotEffort && !activeModelConversationEffortLevels(settings, modelOverride).includes(inheritedBotEffort as Exclude<EffortValue, "">));
  const catalogBlocked = deepSeekCatalogBlocked(engine, settings?.catalogStatus);
  const defaultUnavailable = deepSeekDefaultUnavailable(settings?.engine, settings?.catalogStatus, settings?.choices);
  const defaultDisplay = settings?.effort || botDefault || t("跟随默认");
  const showRefresh = error === undefined && (engine === "pi" || engine === "omp" || engine === "deepseek") && settings !== undefined && settings.catalogStatus !== "ready";
  const busy = loading || saving;
  const scope: ConversationSettingScope = globalChanges ? "global" : "conversation";

  async function choose(level: EffortValue) {
    if (saving) return;
    if (!globalChanges && level === override) {
      trigger.current?.focus({ preventScroll: true });
      close();
      return;
    }
    const updated = await save(level, scope);
    if (updated) {
      saved(level);
      close();
    }
  }

  return <DesktopMenuPortalContext.Provider value={true}>
    <DesktopMenu id={id} label={globalChanges ? t("思考强度（全局修改）") : t("此对话思考强度")} open close={() => { if (!saving) close(); }} trigger={trigger} placement="up-end" className="composer-settings-menu">
      <p className="desktop-menu-heading">
        <span>{globalChanges ? t("思考强度（全局修改）") : t("此对话思考强度")}</span>
        <span className="desktop-menu-value">{targetModelId || t("引擎默认模型")}</span>
      </p>
      {(engine === "pi" || engine === "omp") && settings && <PiModelCatalogNotice engine={engine} status={settings.catalogStatus}/>}
      {engine === "deepseek" && settings && <DeepSeekModelCatalogNotice status={settings.catalogStatus} defaultUnavailable={defaultUnavailable}/>}
      {(settings || override) && (
        <button
          type="button"
          data-menu-keep=""
          aria-pressed={globalChanges ? (settings?.effort ?? bot.effort) === "" && !override : !override}
          disabled={saving || botDefaultIncompatible || (globalChanges ? !online : (!online && !override))}
          onClick={() => void choose("")}
        >
          <span className="quick-setting-check">
            {(globalChanges ? (settings?.effort ?? bot.effort) === "" && !override : !override) && <Check size={14}/>}
          </span>
          <span className="desktop-menu-label">{globalChanges ? t("跟随引擎默认") : t("使用 Bot 默认")}</span>
          <span className="desktop-menu-value">{globalChanges ? t("跟随默认") : defaultDisplay}</span>
        </button>
      )}
      {settings && !catalogBlocked && levels.map((level) => {
        const pressed = globalChanges ? (settings.effort === level && !override) : override === level;
        const levelIncompatible = globalIncompatibleLevel(level);
        return (
          <button
            key={level}
            type="button"
            data-menu-keep=""
            aria-pressed={pressed}
            disabled={busy || !online || levelIncompatible || (defaultUnavailable && targetModelId === "")}
            onClick={() => void choose(level)}
          >
            <span className="quick-setting-check">{pressed && <Check size={14}/>}</span>
            <span className="desktop-menu-label">{formatConversationEffortOption(engine, level, globalChanges)}</span>
          </button>
        );
      })}
      {botDefaultIncompatible && (
        <p className="desktop-menu-note" role="status">{t("当前对话模型不支持 Bot 默认思考强度（{0}），原有覆盖已保留。", defaultDisplay)}</p>
      )}
      {hasGlobalIncompatible && (
        <p className="desktop-menu-note" role="status">{t("部分对话单独指定了其他模型，不支持的思考强度已禁用。")}</p>
      )}
      {settings && !loading && !catalogBlocked && !(defaultUnavailable && targetModelId === "") && levels.length === 0 && (
        <p className="desktop-menu-note" role="status">{t("当前模型不支持调节思考强度")}</p>
      )}
      {busy && <p className="desktop-menu-note" role="status">{(saving || !catalog) && <LoaderCircle size={14} className="spin"/>}{saving ? t("保存中…") : t("正在读取…")}</p>}
      {error !== undefined && (
        <>
          <p className="quick-setting-error" role="alert">{(catalog && codexCatalogError(error)) ?? conversationEffortErrorText(error)}</p>
          <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>
        </>
      )}
      {showRefresh && (
        <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>
      )}
      {!online && <p className="desktop-menu-note" role="status">{t("连接恢复后即可操作")}</p>}
      <p className="quick-setting-scope">
        {globalChanges
          ? t("全局修改已开启：将更新此 Bot 默认思考强度并同步到该 Bot 的所有对话")
          : t("仅影响当前对话（运行中修改将在下次任务生效）；开启设置中的「全局修改」可同步更改此 Bot 的全部对话")}
      </p>
    </DesktopMenu>
  </DesktopMenuPortalContext.Provider>;
}

function ComposerModelMenu({ id, picker, openedAt, connection, bot, online, trigger, close, onSaving, saved: announce, renderScoped }: {
  renderScoped?: (catalog: PreparedConversationCatalog) => React.ReactNode;
  id: string; picker?: Picker; openedAt: number; connection: HubConnection; bot: Bot; online: boolean;
  trigger: RefObject<HTMLButtonElement | null>; close: () => void; onSaving: (value: boolean) => void; saved: (data: ModelSettings) => void;
}) {
  const codex = bot.engine === "codex";
  const supported = !codex || !!connection.state.codexPickerAvailable;
  const [catalogView] = useState(() => codex ? crypto.randomUUID() : undefined);
  const request = useBotSettingsRequest(connection, bot.id, codex ? "codex-model" : "model",
    codex ? codexPickerSettingsSchema : modelSettingsSchema, codex, { autoLoad: !codex, catalogView });
  const { data, busy, saving, saved, load, save, receivedAt } = request;
  const { route, epoch, version } = useConnectionSelection(connection, value => ({
    route: value.state.routeSelection, epoch: value.sessionEpoch, version: codex ? value.codexCatalogVersion(bot.id) : 0,
  }));
  const scope = useMemo(() => ({ connection, botId: bot.id, workspace: bot.workspacePath, route, epoch, version }),
    [connection, bot.id, bot.workspacePath, route, epoch, version]);
  const advertised = useMemo(() => ({ model: bot.model, effort: bot.effort }), [bot.model, bot.effort]);
  type Check = { scope: typeof scope; advertised: typeof advertised; refresh: boolean };
  const [checked, setChecked] = useState<Check>();
  const [snapshot, setSnapshot] = useState<Check & { data: ModelSettings; receivedAt: number }>();
  const [lastReceipt, setLastReceipt] = useState<{ data: ModelSettings | null; at: number }>();
  // The last choice submitted, so a refusal can name what was refused even after dismissal.
  const attempt = useRef<ModelChoice>(undefined);
  const announced = useRef<ModelSettings>(undefined);
  const callbacks = useRef({ close, announce }); callbacks.current = { close, announce };
  useLayoutEffect(() => { onSaving(saving); return () => onSaving(false); }, [saving, onSaving]);
  useLayoutEffect(() => { if (!online) setChecked(undefined); }, [online]);

  const inScope = checked?.scope === scope;
  const error = !supported ? new Error("codex_catalog_unsupported")
    : !codex || inScope || request.failedSave ? request.error : undefined;
  const matchesAdvertisement = (atCheck: typeof advertised, settings: ModelSettings) =>
    atCheck === advertised || settings.model === advertised.model && settings.effort === advertised.effort;
  const usable = online && error === undefined && snapshot?.scope === scope &&
    matchesAdvertisement(snapshot.advertised, snapshot.data) ? snapshot : undefined;

  // Keep the last accepted response separate from the in-flight read. A request
  // can update the Bot advertisement before its HTTP receipt arrives.
  if (codex && data !== undefined && receivedAt !== undefined &&
    (data !== lastReceipt?.data || receivedAt !== lastReceipt.at)) {
    setLastReceipt({ data, at: receivedAt });
    setSnapshot(online && data?.engine === "codex" && checked?.scope === scope &&
      matchesAdvertisement(checked.advertised, data)
      ? { scope, advertised, data, receivedAt, refresh: checked.refresh } : undefined);
  } else if (snapshot && !usable) {
    setSnapshot(undefined);
  }
  const fresh = usable !== undefined && usable.receivedAt >= openedAt - CODEX_PICKER_REFRESH_MS;
  const confirmingSave = saved && (!codex || inScope) && announced.current !== data;
  const read = useCallback((refresh = false) => {
    if (codex) setChecked({ scope, advertised, refresh });
    return load(refresh);
  }, [codex, scope, advertised, load]);
  useEffect(() => {
    if (!codex || !online || saving || confirmingSave || error !== undefined || busy && inScope) return;
    if (!inScope || !usable && data !== null) { void read(); return; }
    if (!checked.refresh && (data === null || usable?.data.catalogNeedsRefresh)) { void read(true); return; }
    if (usable && picker && !fresh) void read();
  }, [codex, picker, online, saving, confirmingSave, error, usable, fresh, busy, inScope, read, data, checked]);
  useEffect(() => {
    if (!confirmingSave || !data) return;
    announced.current = data;
    callbacks.current.announce(data);
    callbacks.current.close();
  }, [confirmingSave, data]);

  if (!picker) return null;
  if (renderScoped && catalogView) {
    return renderScoped({ view: catalogView, settings: usable?.data,
      busy: online && !usable && error === undefined, error, reload: () => read(true) });
  }
  return <ComposerModelChoices key={picker} {...{ id, picker, bot, online, trigger, close, attempt, saving, error }}
    data={codex ? usable?.data : data ?? undefined}
    busy={codex ? saving || online && !usable && error === undefined : busy}
    load={() => read(codex || bot.engine === "deepseek")}
    save={(next) => {
      if (codex) setChecked({ scope, advertised, refresh: false });
      return save(next);
    }}/>;
}

function ComposerModelChoices({ id, picker, bot, online, trigger, close, data, busy, saving, error, load, save, attempt }: {
  id: string; picker: Picker; bot: Bot; online: boolean;
  trigger: RefObject<HTMLButtonElement | null>; close: () => void;
  data?: ModelSettings; busy: boolean; saving: boolean; error: unknown;
  load: () => Promise<void>; save: (patch: ModelChoice & { revision: string }) => Promise<void>;
  attempt: RefObject<ModelChoice | undefined>;
}) {
  const [search, setSearch] = useState("");
  const focused = useRef(false);
  useEffect(() => {
    if (!data || busy || error !== undefined) return;
    const panel = document.getElementById(id);
    const active = document.activeElement;
    if (focused.current && active?.matches("button:not(:disabled)") && panel?.contains(active)) return;
    const choice = panel?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)')
      ?? panel?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    choice?.focus({ preventScroll: true });
    focused.current = !!choice;
  }, [data, busy, error, id]);
  const options = modelOptions(data?.engine ?? bot.engine, data?.choices ?? []);
  const shownOptions = (data?.engine === "pi" || data?.engine === "omp") && search.trim()
    ? options.filter(option => `${option.label ?? ""} ${option.id} ${option.provider ?? ""}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())) : options;
  const selected = data && selectedModelOption(options, data.model);
  const effort = data ? selectedModelEffort(selected, data) : "";
  const levels = selected?.efforts ?? data?.customEfforts ?? [];
  const defaultOnly = levels.length === 1 && levels[0] === "" && effort === "";
  const disabled = busy || !online || error !== undefined || deepSeekCatalogBlocked(data?.engine ?? bot.engine, data?.catalogStatus);
  const defaultUnavailable = deepSeekDefaultUnavailable(data?.engine, data?.catalogStatus, data?.choices);
  function choose(next: { model: string; effort: ModelSettings["effort"] } | undefined) {
    if (!data || disabled || !next) return;
    if (next.model === data.model && next.effort === data.effort) { trigger.current?.focus({ preventScroll: true }); close(); return; }
    attempt.current = next;
    void save({ revision: data.revision, ...next });
  }
  return <DesktopMenuPortalContext.Provider value={true}>
    <DesktopMenu id={id} label={picker === "model" ? t("快捷选择模型") : t("快捷选择思考强度")} open close={() => { if (!saving) close(); }} trigger={trigger} placement="up-end" className="composer-settings-menu">
      <p className="desktop-menu-heading"><span>{picker === "model" ? t("选择模型") : (selected ? modelOptionLabel(selected, t("引擎默认模型")) : data?.model || bot.model || t("引擎默认模型"))}</span><span className="desktop-menu-value">{data?.engine ?? bot.engine}</span></p>
      {(data?.engine === "pi" || data?.engine === "omp") && picker === "model" && <><input className="pi-model-search" type="search" aria-label={t("搜索提供商或模型")} placeholder={t("搜索提供商或模型")} value={search} onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation(); }}/><PiModelCatalogNotice engine={data.engine} status={data.catalogStatus}/></>}
      {data?.engine === "deepseek" && <DeepSeekModelCatalogNotice status={data.catalogStatus} defaultUnavailable={defaultUnavailable}/>}
      {data && picker === "model" && shownOptions.map(option => {
        const next = selectModel(options, option.id, data, data.customEfforts);
        return <button key={option.id} type="button" data-menu-keep="" aria-pressed={selected?.id === option.id} disabled={disabled || defaultUnavailable && !option.id} onClick={() => choose(selected?.id === option.id ? { model: data.model, effort: data.effort } : next)}><span className="quick-setting-check">{selected?.id === option.id && <Check size={14}/>}</span><span className="desktop-menu-label">{defaultUnavailable && !option.id ? t("引擎默认模型（未设置）") : modelOptionLabel(option, t("引擎默认模型"))}</span><span className="desktop-menu-value">{data.engine === "deepseek" && next.effort === "off" ? t("关闭推理（off）") : next.effort || t("跟随默认")}</span></button>;
      })}
      {data && picker === "model" && !shownOptions.length && <p className="desktop-menu-note" role="status">{t("没有匹配的模型")}</p>}
      {data && picker === "effort" && (defaultOnly ? <p className="desktop-menu-note" role="status">{t("由模型决定")}</p> : levels.map(level => <button key={level} type="button" data-menu-keep="" aria-pressed={effort === level} disabled={disabled || defaultUnavailable && selected?.id === ""} onClick={() => choose(level === effort ? { model: data.model, effort: data.effort } : selectModelEffort(selected, data.model, level))}><span className="quick-setting-check">{effort === level && <Check size={14}/>}</span><span className="desktop-menu-label">{data.engine === "deepseek" && level === "off" ? t("关闭推理（off）") : level || t("跟随默认")}</span></button>))}
      {busy && <p className="desktop-menu-note" role="status">{(saving || bot.engine !== "codex") && <LoaderCircle size={14} className="spin"/>}{saving ? t("保存中…") : t("正在读取…")}</p>}
      {error !== undefined && <><p className="quick-setting-error" role="alert">{(bot.engine === "codex" ? codexCatalogError(error) : undefined) ??
        modelSettingsErrorText(error, data && attempt.current ? { engine: data.engine, ...attempt.current, choices: data.choices } : undefined)}</p><button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button></>}
      {error === undefined && (data?.engine === "pi" || data?.engine === "omp" || data?.engine === "deepseek") && data.catalogStatus !== "ready" && <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>}
      {!online && <p className="desktop-menu-note" role="status">{t("连接恢复后即可操作")}</p>}
      <p className="quick-setting-scope">{bot.engine === "pi" ? t("修改 Bot 默认会用于后续任务；/model 只调整当前对话") : t("{0} · 所有对话共用，下次任务生效", bot.name)}</p>
    </DesktopMenu>
  </DesktopMenuPortalContext.Provider>;
}
