import { useState } from "react";
import { deepseekSourceSettingsSchema } from "../../src/client-protocol/bots.js";
import type { DeepSeekConfigSource } from "../../src/state/deepseek-config-source.js";
import { useBotSettingsRequest } from "./bot-settings-request.js";
import type { HubConnection } from "./connection.js";
import { deepSeekSettingsErrorText, deepSeekDesktopSourceUnavailableText } from "./DeepSeekModelCatalog.js";
import { HubHttpError } from "./http-error.js";
import { t } from "./i18n.js";

export function DeepSeekSourceSelect({ source, change, disabled }: {
  source: DeepSeekConfigSource; change: (source: DeepSeekConfigSource) => void; disabled: boolean;
}) {
  return <>
    <label>{t("DeepSeek 配置来源")}
      <select value={source} disabled={disabled} onChange={event => change(event.target.value === "desktop" ? "desktop" : "web")}>
        <option value="web">Web</option>
        <option value="desktop">Desktop</option>
      </select>
    </label>
    <p className="muted">{t("读取运行主机上的模型、提供商和插件配置。会话保存在此 Bot 的私有目录，切换来源可继续使用。")}</p>
  </>;
}

export function DeepSeekSourceControl({ connection, botId, online }: {
  connection: HubConnection; botId: string; online: boolean;
}) {
  const { data, busy, error, saved, load, save } = useBotSettingsRequest(connection, botId, "deepseek-source", deepseekSourceSettingsSchema, true);
  const [draft, setDraft] = useState<DeepSeekConfigSource>();
  const [restartPending, setRestartPending] = useState(false);
  const [restartMessage, setRestartMessage] = useState<{ ok: boolean; text: string }>();
  const [receiptId, setReceiptId] = useState<string>();
  if (error instanceof HubHttpError && error.status === 404) return null;
  const source = draft ?? data?.source ?? "web";
  const failure = deepSeekSettingsErrorText(error) ?? (error instanceof Error && error.message === "deepseek_source_conflict"
    ? t("配置来源已从其他设备更改。请重新读取后再保存。")
    : error ? t("无法读取或保存 DeepSeek 配置来源。") : undefined);
  const missing = (data && !data.available && source === data.source)
    || (error instanceof Error && error.message === "deepseek_web_source_unavailable");
  const restart = async () => {
    const receipt = receiptId ?? `restart_${crypto.randomUUID()}`;
    setReceiptId(receipt); setRestartPending(true); setRestartMessage(undefined);
    try {
      const result = await connection.http<{ ok: boolean }>(`/api/bots/${botId}/restart`, {
        method: "POST", body: JSON.stringify({ receiptId: receipt }), signal: AbortSignal.timeout(12_000),
      });
      setReceiptId(undefined);
      if (!result.ok) throw new Error("restart_unconfirmed");
      setRestartMessage({ ok: true, text: t("已安排空闲后重启") });
    } catch {
      setRestartMessage({ ok: false, text: t("未确认重启，请重试。") });
    } finally {
      setRestartPending(false);
    }
  };
  return <div className="details-effort">
    <div>
      <DeepSeekSourceSelect source={source} change={value => { setDraft(value); setRestartMessage(undefined); }} disabled={!data || !online || busy || restartPending}/>
      <p className="muted">{t("更换来源会改用新来源的默认模型和推理强度。保存后，空闲时重启此 Bot 即可应用。")}</p>
      {failure && !missing && <p role="alert" className="error-text">{failure}</p>}
      {missing && <p role="status">{source === "desktop"
        ? deepSeekDesktopSourceUnavailableText()
        : t("主机上的 DeepSeek Web 配置不可用。请先在主机运行 dsh web 完成初始化。")}</p>}
      {saved && data?.source === source && !restartMessage && <p role="status">{t("配置来源已保存。")}</p>}
      {restartMessage && <p role={restartMessage.ok ? "status" : "alert"}>{restartMessage.text}</p>}
      <div className="quick-actions">
        <button type="button" disabled={!data || !online || busy || restartPending || data.source === source} onClick={() => {
          if (data) void save({ source, revision: data.revision });
        }}>{t("保存")}</button>
        <button type="button" disabled={!data?.available || !online || busy || restartPending || data.source !== source} onClick={() => void restart()}>{t("空闲后重启并应用")}</button>
        {(failure || missing) && <button type="button" disabled={!online || busy || restartPending} onClick={() => { setDraft(undefined); void load(); }}>{t("重新读取")}</button>}
      </div>
    </div>
  </div>;
}
