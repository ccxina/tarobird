import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Check, LoaderCircle } from "lucide-react";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { EffortValue } from "../../src/client-protocol/effort.js";
import { deepSeekDefaultUnavailable, modelSettingsSchema, type ModelSettings } from "../../src/client-protocol/model.js";
import type { Bot, HubConnection } from "./connection.js";
import { CreationDialog } from "./CreationDialog.js";
import { HubHttpError } from "./http-error.js";
import { botEffortLabel, modelOptionLabel } from "./model-selection.js";
import { DeepSeekModelCatalogNotice, deepSeekCatalogBlocked } from "./DeepSeekModelCatalog.js";
import { PiModelCatalogNotice } from "./PiModelSelect.js";
import { timeoutSignal } from "./abort-signals.js";
import { t, useLocale } from "./i18n.js";

export function conversationEffortErrorText(error: unknown): string {
  if (error instanceof HubHttpError && error.status === 404) {
    return t("此主机尚不支持按对话设置思考强度，请更新主机版本。");
  }
  switch (error instanceof Error ? error.message : "") {
    case "effort_incompatible":
      return t("当前模型不支持此思考强度，请重新读取可用档位或改回使用 Bot 默认。");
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
      return t("未能保存此对话思考强度，Bot 默认设置未被更改。");
  }
}

export function formatConversationEffortOption(engine: string, level: EffortValue): string {
  if (!level) return t("使用 Bot 默认");
  if (engine === "deepseek" && level === "off") return t("关闭推理（off）");
  return level;
}

export function effectiveConversationEffort(conversation: Conversation | undefined, bot: Pick<Bot, "id" | "engine" | "model" | "effort">): {
  override: EffortValue;
  botDefault: string;
  effective: string;
} {
  const override = (conversation?.effortOverrides?.[bot.id] ?? "") as EffortValue;
  const botDefault = botEffortLabel(bot);
  return {
    override,
    botDefault,
    effective: override || botDefault || t("跟随默认"),
  };
}

/** Exact effort levels supported for the Bot's active model without switching models. */
export function activeModelConversationEffortLevels(settings: ModelSettings | undefined): Exclude<EffortValue, "">[] {
  if (!settings) return [];
  const exact = settings.choices.find((choice) => choice.id === settings.model);
  const raw = exact ? exact.efforts : settings.customEfforts;
  const nonEmpty = raw.filter((level): level is Exclude<EffortValue, ""> => level !== "");
  // Antigravity preset-encoded model IDs bind one fixed preset per model ID.
  if (settings.engine === "antigravity" && nonEmpty.length <= 1) return [];
  return nonEmpty;
}

export function useConversationEffortState({ connection, conversation, bot, online, active = true }: {
  connection: HubConnection;
  conversation: Conversation;
  bot: Bot;
  online: boolean;
  active?: boolean;
}) {
  const [settings, setSettings] = useState<ModelSettings>();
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

  const load = useCallback(async () => {
    if (!active) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(undefined);
    try {
      const raw = await connection.http(`/api/bots/${encodeURIComponent(bot.id)}/model`, {
        signal: AbortSignal.any([controller.signal, timeoutSignal(20_000)]),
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
  }, [active, bot.id, connection]);

  useEffect(() => {
    if (!active || !online) return;
    void load();
  }, [active, online, load]);

  const save = useCallback(async (effort: EffortValue): Promise<Conversation | undefined> => {
    if (saving) return undefined;
    setSaving(true);
    setError(undefined);
    try {
      const updated = await connection.setConversationEffort(conversation.id, bot.id, effort, timeoutSignal(20_000));
      return updated;
    } catch (err) {
      if (alive.current) setError(err);
      return undefined;
    } finally {
      if (alive.current) setSaving(false);
    }
  }, [bot.id, connection, conversation.id, saving]);

  return { settings, loading, saving, error, load, save };
}

export function ConversationEffortDialog({ connection, conversation, bot, online, returnFocus, close }: {
  connection: HubConnection;
  conversation: Conversation;
  bot: Bot;
  online: boolean;
  returnFocus?: RefObject<HTMLElement | null>;
  close: () => void;
}) {
  useLocale();
  const { settings, loading, saving, error, load, save } = useConversationEffortState({
    connection,
    conversation,
    bot,
    online,
  });
  const { override, botDefault, effective } = effectiveConversationEffort(conversation, bot);
  const engine = settings?.engine ?? bot.engine;
  const exactChoice = settings?.choices.find((choice) => choice.id === settings.model);
  const activeModel = exactChoice ? modelOptionLabel(exactChoice, t("引擎默认模型")) : settings?.model || bot.model || t("引擎默认模型");
  const levels = activeModelConversationEffortLevels(settings);
  const catalogBlocked = deepSeekCatalogBlocked(engine, settings?.catalogStatus);
  const defaultUnavailable = deepSeekDefaultUnavailable(settings?.engine, settings?.catalogStatus, settings?.choices);
  const defaultDisplay = settings?.effort || botDefault || t("跟随默认");
  const showRefresh = error === undefined && (engine === "pi" || engine === "omp" || engine === "deepseek") && settings !== undefined && settings.catalogStatus !== "ready";

  async function choose(level: EffortValue) {
    if (saving) return;
    if (level === override) {
      close();
      return;
    }
    const updated = await save(level);
    if (updated) close();
  }

  return <CreationDialog mobilePage title={t("此对话思考强度")} closeLabel={t("关闭此对话思考强度")} returnFocus={returnFocus} busy={saving} close={close}>
    <div className="conversation-effort-dialog" data-engine={engine}>
      <p className="muted">{t("当前生效：{0}", override ? `${effective} · ${t("此对话覆盖")}` : `${t("使用 Bot 默认")}（${defaultDisplay}）`)}</p>
      <p className="muted">{t("模型：{0} · {1}", activeModel, engine)}</p>
      {(engine === "pi" || engine === "omp") && settings && <PiModelCatalogNotice engine={engine} status={settings.catalogStatus}/>}
      {engine === "deepseek" && settings && <DeepSeekModelCatalogNotice status={settings.catalogStatus} defaultUnavailable={defaultUnavailable}/>}
      {loading && <p className="desktop-menu-note" role="status"><LoaderCircle size={14} className="spin"/>{t("正在读取…")}</p>}
      <div className="mobile-chat-action-list" role="group" aria-label={t("此对话思考强度")}>
        <button
          type="button"
          className="conversation-effort-option"
          aria-pressed={!override}
          disabled={saving || (!online && !override)}
          onClick={() => void choose("")}
        >
          <span className="quick-setting-check">{!override && <Check size={16} aria-hidden="true"/>}</span>
          <span className="action-text">
            <span className="action-label">{t("使用 Bot 默认")}</span>
            <small className="action-note">{defaultDisplay}</small>
          </span>
        </button>
        {settings && !catalogBlocked && levels.map((level) => (
          <button
            key={level}
            type="button"
            className="conversation-effort-option"
            aria-pressed={override === level}
            disabled={saving || loading || !online || (defaultUnavailable && settings.model === "")}
            onClick={() => void choose(level)}
          >
            <span className="quick-setting-check">{override === level && <Check size={16} aria-hidden="true"/>}</span>
            <span className="action-label">{formatConversationEffortOption(engine, level)}</span>
          </button>
        ))}
      </div>
      {settings && !loading && !catalogBlocked && !(defaultUnavailable && settings.model === "") && levels.length === 0 && (
        <p className="muted" role="status">{t("当前模型不支持调节思考强度")}</p>
      )}
      {error !== undefined && (
        <>
          <p className="quick-setting-error" role="alert">{conversationEffortErrorText(error)}</p>
          <button type="button" disabled={loading || saving || !online} onClick={() => void load()}>{t("重新读取")}</button>
        </>
      )}
      {showRefresh && (
        <button type="button" disabled={loading || saving || !online} onClick={() => void load()}>{t("重新读取")}</button>
      )}
      {!online && <p className="muted" role="status">{t("Bot 当前离线。连接恢复后再调整思考强度。")}</p>}
      <p className="quick-setting-scope">{t("仅影响当前对话（运行中修改将在下次任务生效）；Bot 默认请在 Bot 设置中修改")}</p>
    </div>
  </CreationDialog>;
}
