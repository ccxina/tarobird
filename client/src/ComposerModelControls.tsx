import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Check, ChevronDown, Cpu, LoaderCircle, Zap } from "lucide-react";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { EffortValue } from "../../src/client-protocol/effort.js";
import { deepSeekDefaultUnavailable, modelSettingsSchema, type ModelSettings } from "../../src/client-protocol/model.js";
import type { Bot, HubConnection } from "./connection.js";
import { DesktopMenu, DesktopMenuPortalContext } from "./DesktopMenu.js";
import { useBotSettingsRequest } from "./bot-settings-request.js";
import { modelSettingsErrorText } from "./ModelControl.js";
import { botEffortLabel, modelOptionLabel, modelOptions, selectedModelOption, selectedModelEffort, selectModel, selectModelEffort } from "./model-selection.js";
import { activeModelConversationEffortLevels, conversationEffortErrorText, effectiveConversationEffort, formatConversationEffortOption, useConversationEffortState } from "./ConversationEffortDialog.js";
import { t, useLocale } from "./i18n.js";
import "./composer-model-controls.css";
import { PiModelCatalogNotice } from "./PiModelSelect.js";
import { DeepSeekModelCatalogNotice, deepSeekCatalogBlocked } from "./DeepSeekModelCatalog.js";

type Picker = "model" | "effort";

/** Quick choices: model stays Bot-wide while reasoning effort overrides only the
 * current conversation when supported by the Host (#343). No request is made until a picker opens. */
export function ComposerModelControls({ connection, bot, conversation, conversationEffortAvailable = false, online, owner }: {
  connection: HubConnection; bot: Bot; conversation?: Conversation; conversationEffortAvailable?: boolean; online: boolean; owner: boolean;
}) {
  useLocale();
  const [picker, setPicker] = useState<Picker>(), [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const modelTrigger = useRef<HTMLButtonElement>(null), effortTrigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  useEffect(() => { if (!owner) setPicker(undefined); }, [owner]);
  useLayoutEffect(() => {
    if (!picker && !saving && restoreFocus.current) { restoreFocus.current.focus({ preventScroll: true }); restoreFocus.current = null; }
  }, [picker, saving]);
  const perConversationEffort = !!conversation && !conversation.archived && conversationEffortAvailable;
  const { override: conversationOverride, effective: effortLabel } = effectiveConversationEffort(perConversationEffort ? conversation : undefined, bot);
  const modelTitle = !owner ? t("仅拥有者可修改 Bot 设置") : !online ? t("Bot 当前离线。连接恢复后再调整模型和思考强度。") : bot.engine === "pi" ? t("修改 Bot 默认会用于后续任务；/model 只调整当前对话") : t("此 Bot 的所有对话、群聊和话题共用");
  const effortTitle = !owner ? t("仅拥有者可修改 Bot 设置") : perConversationEffort
    ? t("仅影响当前对话（运行中修改将在下次任务生效）；Bot 默认请在 Bot 设置中修改")
    : modelTitle;
  function open(next: Picker) { if (saving) return; setNotice(""); setPicker(previous => previous === next ? undefined : next); }
  return <div className="composer-model-controls" role="group" aria-label={t("Bot 设置")}>
    <button ref={modelTrigger} type="button" className="composer-model-trigger" aria-label={t("模型设置：{0}", bot.model || t("引擎默认模型"))} aria-controls={picker === "model" ? id : undefined} aria-expanded={picker === "model"} title={modelTitle} disabled={!owner || !online || saving} onClick={() => open("model")}><Cpu size={13} aria-hidden="true"/><span>{bot.model || t("引擎默认模型")}</span><ChevronDown size={12} aria-hidden="true"/></button>
    <button ref={effortTrigger} type="button" className="composer-effort-trigger" data-conversation-override={conversationOverride ? "true" : undefined} aria-label={perConversationEffort ? t("此对话思考强度：{0}", effortLabel) : t("思考强度：{0}", effortLabel)} aria-controls={picker === "effort" ? id : undefined} aria-expanded={picker === "effort"} title={effortTitle} disabled={!owner || (!online && !(perConversationEffort && conversationOverride)) || saving} onClick={() => open("effort")}><Zap size={13} aria-hidden="true"/><span>{effortLabel}</span><ChevronDown size={12} aria-hidden="true"/></button>
    <span className="screen-reader-only" role="status">{notice}</span>
    {picker === "effort" && owner && perConversationEffort && conversation && (
      <ConversationEffortMenu
        key={`conv-effort:${conversation.id}:${bot.id}`}
        id={id}
        connection={connection}
        conversation={conversation}
        bot={bot}
        online={online}
        trigger={effortTrigger}
        close={() => setPicker(undefined)}
        onSaving={setSaving}
        saved={(next) => {
          restoreFocus.current = effortTrigger.current;
          setNotice(next ? t("此对话思考强度已设为 {0}", next) : t("此对话已恢复使用 Bot 默认思考强度"));
        }}
      />
    )}
    {picker && owner && !(picker === "effort" && perConversationEffort) && (
      <ComposerModelMenu
        key={picker}
        id={id}
        picker={picker}
        connection={connection}
        bot={bot}
        online={online}
        trigger={picker === "model" ? modelTrigger : effortTrigger}
        close={() => setPicker(undefined)}
        onSaving={setSaving}
        saved={data => {
          restoreFocus.current = (picker === "model" ? modelTrigger : effortTrigger).current;
          setNotice(t("已切换为 {0} · {1}", data.model || t("引擎默认模型"), botEffortLabel(data) || t("跟随默认")));
        }}
      />
    )}
  </div>;
}

function ConversationEffortMenu({ id, connection, conversation, bot, online, trigger, close, onSaving, saved }: {
  id: string; connection: HubConnection; conversation: Conversation; bot: Bot; online: boolean;
  trigger: RefObject<HTMLButtonElement | null>; close: () => void; onSaving: (value: boolean) => void; saved: (effort: EffortValue) => void;
}) {
  const { settings, loading, saving, error, load, save } = useConversationEffortState({
    connection,
    conversation,
    bot,
    online,
  });
  useEffect(() => { onSaving(saving); return () => onSaving(false); }, [saving, onSaving]);
  useEffect(() => {
    if (!settings || loading || error !== undefined) return;
    const panel = document.getElementById(id);
    (panel?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? panel?.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
  }, [settings, loading, error, id]);
  const { override, botDefault } = effectiveConversationEffort(conversation, bot);
  const engine = settings?.engine ?? bot.engine;
  const levels = activeModelConversationEffortLevels(settings);
  const catalogBlocked = deepSeekCatalogBlocked(engine, settings?.catalogStatus);
  const defaultUnavailable = deepSeekDefaultUnavailable(settings?.engine, settings?.catalogStatus, settings?.choices);
  const defaultDisplay = settings?.effort || botDefault || t("跟随默认");
  const showRefresh = error === undefined && (engine === "pi" || engine === "omp" || engine === "deepseek") && settings !== undefined && settings.catalogStatus !== "ready";
  const busy = loading || saving;

  async function choose(level: EffortValue) {
    if (saving) return;
    if (level === override) {
      trigger.current?.focus({ preventScroll: true });
      close();
      return;
    }
    const updated = await save(level);
    if (updated) {
      saved(level);
      close();
    }
  }

  return <DesktopMenuPortalContext.Provider value={true}>
    <DesktopMenu id={id} label={t("此对话思考强度")} open close={() => { if (!saving) close(); }} trigger={trigger} placement="up-end" className="composer-settings-menu">
      <p className="desktop-menu-heading">
        <span>{t("此对话思考强度")}</span>
        <span className="desktop-menu-value">{settings?.model || bot.model || t("引擎默认模型")}</span>
      </p>
      {(engine === "pi" || engine === "omp") && settings && <PiModelCatalogNotice engine={engine} status={settings.catalogStatus}/>}
      {engine === "deepseek" && settings && <DeepSeekModelCatalogNotice status={settings.catalogStatus} defaultUnavailable={defaultUnavailable}/>}
      {(settings || override) && (
        <button
          type="button"
          data-menu-keep=""
          aria-pressed={!override}
          disabled={saving || (!online && !override)}
          onClick={() => void choose("")}
        >
          <span className="quick-setting-check">{!override && <Check size={14}/>}</span>
          <span className="desktop-menu-label">{t("使用 Bot 默认")}</span>
          <span className="desktop-menu-value">{defaultDisplay}</span>
        </button>
      )}
      {settings && !catalogBlocked && levels.map((level) => (
        <button
          key={level}
          type="button"
          data-menu-keep=""
          aria-pressed={override === level}
          disabled={busy || !online || (defaultUnavailable && settings.model === "")}
          onClick={() => void choose(level)}
        >
          <span className="quick-setting-check">{override === level && <Check size={14}/>}</span>
          <span className="desktop-menu-label">{formatConversationEffortOption(engine, level)}</span>
        </button>
      ))}
      {settings && !loading && !catalogBlocked && !(defaultUnavailable && settings.model === "") && levels.length === 0 && (
        <p className="desktop-menu-note" role="status">{t("当前模型不支持调节思考强度")}</p>
      )}
      {busy && <p className="desktop-menu-note" role="status"><LoaderCircle size={14} className="spin"/>{saving ? t("保存中…") : t("正在读取…")}</p>}
      {error !== undefined && (
        <>
          <p className="quick-setting-error" role="alert">{conversationEffortErrorText(error)}</p>
          <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>
        </>
      )}
      {showRefresh && (
        <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>
      )}
      {!online && <p className="desktop-menu-note" role="status">{t("连接恢复后即可操作")}</p>}
      <p className="quick-setting-scope">{t("仅影响当前对话（运行中修改将在下次任务生效）；Bot 默认请在 Bot 设置中修改")}</p>
    </DesktopMenu>
  </DesktopMenuPortalContext.Provider>;
}

function ComposerModelMenu({ id, picker, connection, bot, online, trigger, close, onSaving, saved: announce }: {
  id: string; picker: Picker; connection: HubConnection; bot: Bot; online: boolean;
  trigger: RefObject<HTMLButtonElement | null>; close: () => void; onSaving: (value: boolean) => void; saved: (data: ModelSettings) => void;
}) {
  const { data, busy, saving, error, saved, load, save } = useBotSettingsRequest(connection, bot.id, "model", modelSettingsSchema);
  const [search, setSearch] = useState("");
  // The last choice submitted, so a refusal can name what was refused.
  const attempt = useRef<{ model: string; effort: ModelSettings["effort"] }>(undefined);
  useEffect(() => { onSaving(saving); return () => onSaving(false); }, [saving, onSaving]);
  // Keep callbacks fresh without making a successful response run twice.
  const callbacks = useRef({ close, announce }); callbacks.current = { close, announce };
  useEffect(() => {
    if (!saved || !data) return;
    callbacks.current.announce(data); callbacks.current.close();
  }, [saved, data, trigger]);
  useEffect(() => {
    if (!data || busy || saved || error !== undefined) return;
    const panel = document.getElementById(id);
    (panel?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? panel?.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
  }, [data, busy, saved, error, id]);
  const options = modelOptions(data?.engine ?? bot.engine, data?.choices ?? []);
  const shownOptions = (data?.engine === "pi" || data?.engine === "omp") && search.trim()
    ? options.filter(option => `${option.label ?? ""} ${option.id} ${option.provider ?? ""}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())) : options;
  const selected = data && selectedModelOption(options, data.model);
  const effort = data ? selectedModelEffort(selected, data) : "";
  const levels = selected?.efforts ?? data?.customEfforts ?? [];
  const defaultOnly = levels.length === 1 && levels[0] === "" && effort === "";
  // An uncertain write must be read back before another choice can be submitted.
  const disabled = busy || !online || error !== undefined || deepSeekCatalogBlocked(data?.engine ?? bot.engine, data?.catalogStatus);
  // The Host refuses "follow default" (and effort changes while following it) when DSH has no usable default.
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
      {busy && <p className="desktop-menu-note" role="status"><LoaderCircle size={14} className="spin"/>{saving ? t("保存中…") : t("正在读取…")}</p>}
      {error !== undefined && <><p className="quick-setting-error" role="alert">{modelSettingsErrorText(error, data && attempt.current ? { engine: data.engine, ...attempt.current, choices: data.choices } : undefined)}</p><button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button></>}
      {error === undefined && (data?.engine === "pi" || data?.engine === "omp" || data?.engine === "deepseek") && data.catalogStatus !== "ready" && <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>}
      {!online && <p className="desktop-menu-note" role="status">{t("连接恢复后即可操作")}</p>}
      <p className="quick-setting-scope">{bot.engine === "pi" ? t("修改 Bot 默认会用于后续任务；/model 只调整当前对话") : t("{0} · 所有对话共用，下次任务生效", bot.name)}</p>
    </DesktopMenu>
  </DesktopMenuPortalContext.Provider>;
}
