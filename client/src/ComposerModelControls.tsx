import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Check, ChevronDown, Cpu, LoaderCircle, Zap } from "lucide-react";
import { deepSeekDefaultUnavailable, modelSettingsSchema, type ModelPatch, type ModelSettings } from "../../src/client-protocol/model.js";
import { CODEX_MODEL_CHOICES } from "../../src/codex/model-capabilities.js";
import type { Bot, HubConnection } from "./connection.js";
import { DesktopMenu, DesktopMenuPortalContext } from "./DesktopMenu.js";
import { useBotSettingsRequest } from "./bot-settings-request.js";
import { modelSettingsErrorText } from "./ModelControl.js";
import { botEffortLabel, modelOptionLabel, modelOptions, selectedModelOption, selectedModelEffort, selectModel, selectModelEffort } from "./model-selection.js";
import { t, useLocale } from "./i18n.js";
import "./composer-model-controls.css";
import { PiModelCatalogNotice } from "./PiModelSelect.js";
import { DeepSeekModelCatalogNotice, deepSeekCatalogBlocked } from "./DeepSeekModelCatalog.js";

type Picker = "model" | "effort";
const CODEX_PICKER_REFRESH_MS = 5_000;
type ModelChoice = Pick<ModelSettings, "model" | "effort">;
type MenuSettings = Pick<ModelSettings, "engine" | "model" | "effort" | "choices" | "customEfforts" | "catalogStatus">;
const codexBuiltins: MenuSettings["choices"] = ["", ...CODEX_MODEL_CHOICES].map(id => ({ id, efforts: [""] }));

/** Quick choices share the model API so the model and compatible effort are
 * always committed together. The active Codex composer prepares one snapshot. */
export function ComposerModelControls({ connection, bot, online, owner }: {
  connection: HubConnection; bot: Bot; online: boolean; owner: boolean;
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
  const title = !owner ? t("仅拥有者可修改 Bot 设置") : !online ? t("Bot 当前离线。连接恢复后再调整模型和思考强度。") : bot.engine === "pi" ? t("修改 Bot 默认会用于后续任务；/model 只调整当前对话") : t("此 Bot 的所有对话、群聊和话题共用");
  const effortLabel = botEffortLabel(bot) || t("跟随默认");
  function open(next: Picker) {
    if (!owner || !online || saving) return;
    setNotice("");
    setOpenedAt(performance.now());
    setPicker(previous => previous === next ? undefined : next);
  }
  return <div className="composer-model-controls" role="group" aria-label={t("Bot 设置")}>
    <button ref={modelTrigger} type="button" className="composer-model-trigger" aria-label={t("模型设置：{0}", bot.model || t("引擎默认模型"))} aria-controls={picker === "model" ? id : undefined} aria-expanded={picker === "model"} title={title} disabled={!owner || !online || saving} onClick={() => open("model")}><Cpu size={13} aria-hidden="true"/><span>{bot.model || t("引擎默认模型")}</span><ChevronDown size={12} aria-hidden="true"/></button>
    <button ref={effortTrigger} type="button" className="composer-effort-trigger" aria-label={t("思考强度：{0}", effortLabel)} aria-controls={picker === "effort" ? id : undefined} aria-expanded={picker === "effort"} title={title} disabled={!owner || !online || saving} onClick={() => open("effort")}><Zap size={13} aria-hidden="true"/><span>{effortLabel}</span><ChevronDown size={12} aria-hidden="true"/></button>
    <span className="screen-reader-only" role="status">{notice}</span>
    {owner && (picker || bot.engine === "codex") &&
      <ComposerModelMenu key={bot.engine === "codex" ? `codex:${connection.state.user?.id}:${bot.id}` : picker} id={id} picker={picker} openedAt={openedAt ?? 0} connection={connection} bot={bot} online={online} trigger={picker === "model" ? modelTrigger : effortTrigger} close={() => setPicker(undefined)} onSaving={setSaving} saved={data => { restoreFocus.current = (picker === "model" ? modelTrigger : effortTrigger).current; setNotice(t("已切换为 {0} · {1}", data.model || t("引擎默认模型"), botEffortLabel(data) || t("跟随默认"))); }}/>}
  </div>;
}

function ComposerModelMenu({ id, picker, openedAt, connection, bot, online, trigger, close, onSaving, saved: announce }: {
  id: string; picker?: Picker; openedAt: number; connection: HubConnection; bot: Bot; online: boolean;
  trigger: RefObject<HTMLButtonElement | null>; close: () => void; onSaving: (value: boolean) => void; saved: (data: ModelSettings) => void;
}) {
  const codex = bot.engine === "codex";
  const request = useBotSettingsRequest(connection, bot.id, "model", modelSettingsSchema, codex, { autoLoad: !codex });
  const { data, busy, saving, saved, load, save, receivedAt } = request;
  const route = connection.state.routeSelection;
  const scope = useMemo(() => ({ connection, botId: bot.id, workspace: bot.workspacePath, route }),
    [connection, bot.id, bot.workspacePath, route]);
  const advertised = useMemo(() => ({ model: bot.model, effort: bot.effort }), [bot.model, bot.effort]);
  type Check = { scope: typeof scope; advertised: typeof advertised };
  const [checked, setChecked] = useState<Check>();
  const [snapshot, setSnapshot] = useState<Check & { data: ModelSettings; receivedAt: number }>();
  const [lastReceipt, setLastReceipt] = useState<ModelSettings>();
  const [intent, setIntent] = useState<{ scope: typeof scope; model: string }>();
  const [refusal, setRefusal] = useState<{ scope: typeof scope; model?: string }>();
  // The last choice submitted, so a refusal can name what was refused even after dismissal.
  const attempt = useRef<ModelChoice>(undefined);
  const announced = useRef<ModelSettings>(undefined);
  const callbacks = useRef({ close, announce }); callbacks.current = { close, announce };
  const choosing = saving || intent !== undefined;
  useLayoutEffect(() => { onSaving(choosing); return () => onSaving(false); }, [choosing, onSaving]);
  useLayoutEffect(() => { if (!online) setChecked(undefined); }, [online]);

  const inScope = checked?.scope === scope;
  const requestError = !codex || inScope || request.failedSave ? request.error : undefined;
  const refusalText = refusal?.scope === scope && (refusal.model === undefined
    ? t("连接状态已变化，请核对后重试。")
    : t("主机目录未提供 {0}。请重新读取后选择。", refusal.model || t("引擎默认模型")));
  const error = requestError ?? (refusalText || undefined);
  const matchesAdvertisement = (atCheck: typeof advertised, settings: ModelSettings) =>
    atCheck === advertised || settings.model === advertised.model && settings.effort === advertised.effort;
  const usable = online && error === undefined && snapshot?.scope === scope &&
    matchesAdvertisement(snapshot.advertised, snapshot.data) ? snapshot : undefined;

  // Keep the last accepted response separate from the in-flight read. A request
  // can update the Bot advertisement before its HTTP receipt arrives.
  if (codex && data && receivedAt !== undefined && data !== lastReceipt) {
    setLastReceipt(data);
    setSnapshot(online && data.engine === "codex" && checked?.scope === scope &&
      matchesAdvertisement(checked.advertised, data) ? { scope, advertised, data, receivedAt } : undefined);
  } else if (snapshot && !usable) {
    setSnapshot(undefined);
  }
  const fresh = usable !== undefined && usable.receivedAt >= openedAt - CODEX_PICKER_REFRESH_MS;
  const confirmingSave = saved && announced.current !== data;
  const read = useCallback(() => {
    if (codex) setChecked({ scope, advertised });
    return load();
  }, [codex, scope, advertised, load]);
  const write = useCallback((patch: ModelPatch) => {
    if (codex) setChecked({ scope, advertised });
    return save(patch);
  }, [codex, scope, advertised, save]);

  useEffect(() => {
    if (!codex || !online || saving || confirmingSave || error !== undefined) return;
    if (usable && (!picker || fresh)) return;
    if (!busy || !inScope) void read();
  }, [codex, picker, online, saving, confirmingSave, error, usable, fresh, busy, inScope, read]);

  useEffect(() => {
    if (!intent) return;
    if (!online || intent.scope !== scope) {
      setIntent(undefined);
      setRefusal({ scope });
      return;
    }
    if (requestError !== undefined) {
      setIntent(undefined);
      return;
    }
    if (!usable) return;
    setIntent(undefined);
    const settings = usable.data;
    if (!settings.choices.some(choice => choice.id === intent.model)) {
      setRefusal({ scope, model: intent.model });
      return;
    }
    // Resolve the queued model against the current Host effort and revision.
    const next = settings.model === intent.model
      ? { model: settings.model, effort: settings.effort }
      : selectModel(settings.choices, intent.model, settings, settings.customEfforts);
    attempt.current = next;
    void write({ revision: settings.revision, ...next });
  }, [intent, online, scope, requestError, usable, write]);
  useEffect(() => {
    if (!saved || !data || announced.current === data) return;
    announced.current = data;
    callbacks.current.announce(data);
    callbacks.current.close();
  }, [saved, data]);

  if (!picker) return null;
  const provisional = codex && picker === "model" && online && !lastReceipt && error === undefined;
  const pendingText = intent && !saving ? t("正在向主机核对 {0}…", intent.model || t("引擎默认模型")) : undefined;
  const menuData: MenuSettings | undefined = !codex || error !== undefined ? data : usable?.data ??
    (provisional ? { engine: "codex", choices: codexBuiltins, customEfforts: [""], model: bot.model, effort: "" } : undefined);
  return <ComposerModelChoices key={picker} {...{ id, picker, bot, online, trigger, close, attempt, saving, error, pendingText }}
    data={menuData}
    revision={(!codex ? data : usable?.data)?.revision}
    errorText={refusalText || undefined}
    chooseBuiltin={provisional ? model => setIntent({ scope, model }) : undefined}
    busy={codex ? choosing || online && !usable && !provisional && error === undefined : busy}
    load={() => { setRefusal(undefined); return read(); }}
    save={write}/>;
}

function ComposerModelChoices({ id, picker, bot, online, trigger, close, data, revision, busy, saving, error, errorText, pendingText, chooseBuiltin, load, save, attempt }: {
  id: string; picker: Picker; bot: Bot; online: boolean;
  trigger: RefObject<HTMLButtonElement | null>; close: () => void;
  data?: MenuSettings; revision?: string; busy: boolean; saving: boolean; error: unknown; errorText?: string; pendingText?: string;
  chooseBuiltin?: (model: string) => void;
  load: () => Promise<void>; save: (patch: ModelPatch) => Promise<void>;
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
  // An uncertain write must be read back before another choice can be submitted.
  const disabled = busy || !online || error !== undefined || deepSeekCatalogBlocked(data?.engine ?? bot.engine, data?.catalogStatus);
  // The Host refuses "follow default" (and effort changes while following it) when DSH has no usable default.
  const defaultUnavailable = deepSeekDefaultUnavailable(data?.engine, data?.catalogStatus, data?.choices);
  function choose(next: { model: string; effort: ModelSettings["effort"] } | undefined) {
    if (!data || disabled || !next) return;
    if (chooseBuiltin) { chooseBuiltin(next.model); return; }
    if (!revision) return;
    if (next.model === data.model && next.effort === data.effort) { trigger.current?.focus({ preventScroll: true }); close(); return; }
    attempt.current = next;
    void save({ revision, ...next });
  }
  return <DesktopMenuPortalContext.Provider value={true}>
    <DesktopMenu id={id} label={picker === "model" ? t("快捷选择模型") : t("快捷选择思考强度")} open close={() => { if (!saving && !pendingText) close(); }} trigger={trigger} placement="up-end" className="composer-settings-menu">
      <p className="desktop-menu-heading"><span>{picker === "model" ? t("选择模型") : (selected ? modelOptionLabel(selected, t("引擎默认模型")) : data?.model || bot.model || t("引擎默认模型"))}</span><span className="desktop-menu-value">{data?.engine ?? bot.engine}</span></p>
      {(data?.engine === "pi" || data?.engine === "omp") && picker === "model" && <><input className="pi-model-search" type="search" aria-label={t("搜索提供商或模型")} placeholder={t("搜索提供商或模型")} value={search} onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation(); }}/><PiModelCatalogNotice engine={data.engine} status={data.catalogStatus}/></>}
      {data?.engine === "deepseek" && <DeepSeekModelCatalogNotice status={data.catalogStatus} defaultUnavailable={defaultUnavailable}/>}
      {data && picker === "model" && shownOptions.map(option => {
        const next = selectModel(options, option.id, data, data.customEfforts);
        return <button key={option.id} type="button" data-menu-keep="" aria-pressed={selected?.id === option.id} disabled={disabled || defaultUnavailable && !option.id} onClick={() => choose(selected?.id === option.id ? { model: data.model, effort: data.effort } : next)}><span className="quick-setting-check">{selected?.id === option.id && <Check size={14}/>}</span><span className="desktop-menu-label">{defaultUnavailable && !option.id ? t("引擎默认模型（未设置）") : modelOptionLabel(option, t("引擎默认模型"))}</span>{!chooseBuiltin && <span className="desktop-menu-value">{data.engine === "deepseek" && next.effort === "off" ? t("关闭推理（off）") : next.effort || t("跟随默认")}</span>}</button>;
      })}
      {data && picker === "model" && !shownOptions.length && <p className="desktop-menu-note" role="status">{t("没有匹配的模型")}</p>}
      {data && picker === "effort" && (defaultOnly ? <p className="desktop-menu-note" role="status">{t("由模型决定")}</p> : levels.map(level => <button key={level} type="button" data-menu-keep="" aria-pressed={effort === level} disabled={disabled || defaultUnavailable && selected?.id === ""} onClick={() => choose(level === effort ? { model: data.model, effort: data.effort } : selectModelEffort(selected, data.model, level))}><span className="quick-setting-check">{effort === level && <Check size={14}/>}</span><span className="desktop-menu-label">{data.engine === "deepseek" && level === "off" ? t("关闭推理（off）") : level || t("跟随默认")}</span></button>))}
      {busy && <p className="desktop-menu-note" role="status"><LoaderCircle size={14} className="spin"/>{pendingText ?? (saving ? t("保存中…") : t("正在读取…"))}</p>}
      {error !== undefined && <><p className="quick-setting-error" role="alert">{errorText ?? modelSettingsErrorText(error, data && attempt.current ? { engine: data.engine, ...attempt.current, choices: data.choices } : undefined)}</p><button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button></>}
      {error === undefined && (data?.engine === "pi" || data?.engine === "omp" || data?.engine === "deepseek") && data.catalogStatus !== "ready" && <button type="button" data-menu-keep="" disabled={busy || !online} onClick={() => void load()}>{t("重新读取")}</button>}
      {!online && <p className="desktop-menu-note" role="status">{t("连接恢复后即可操作")}</p>}
      {chooseBuiltin && <p className="desktop-menu-note">{t("内置模型候选。选择后向主机核对设置，账号可用性以实际运行为准。")}</p>}
      <p className="quick-setting-scope">{bot.engine === "pi" ? t("修改 Bot 默认会用于后续任务；/model 只调整当前对话") : t("{0} · 所有对话共用，下次任务生效", bot.name)}</p>
    </DesktopMenu>
  </DesktopMenuPortalContext.Provider>;
}
