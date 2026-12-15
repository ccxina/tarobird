import { SettingsPageHeader, captureSettingsPageFocus, useSettingsPageViewport } from "./SettingsPageHeader.js";
import { AvatarEditor } from "./Avatar.js";
import { useBackAction } from "./back-navigation.js";
import { useBotLabels } from "./BotReferences.js";
import { BotDashboard } from "./BotDashboard.js";
import { DiagnosticsPanel } from "./DiagnosticsPanel.js";
import { t, useLocale } from "./i18n.js";
import { botRestartStatusSchema, type BotRestartStatus, type RestartBlocker } from "../../src/client-protocol/bot-restart.js";
import { ENGINE_SETTINGS_REPAIR_HINT } from "../../src/client-protocol/engine-settings.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { HubConnection, Bot } from "./connection.js";
type Usage = { totalInputTokens: number; totalOutputTokens: number; totalCostUsd: number; requestCount: number; unmeteredRequestCount?: number };
type OperationBot = Bot & { status?: { engine?: string; activeTurns: number; queued: number; approvals: number; usage: Usage | null; usageSource?: "current" | "last-good" | null }; restart?: BotRestartStatus };
type LocalRestartRequest = { previousGeneration?: string; phase?: "requesting" | "unconfirmed" };
type Status = { hub: { uptimeSeconds: number; memoryBytes: number; routes: string[]; clients: number }; instances: OperationBot[] };

const blockerLabels: Record<RestartBlocker["type"], string> = {
  run: "运行中的任务", approval: "待处理审批", async_question: "待回答的问题",
  native_choice: "待完成的引擎选择", batch: "输入整理", queue: "Bot 正在处理的队列",
  cron: "运行中的定时任务", bus: "协作请求", transport: "待完成的通信",
  native_work: "引擎后台工作或收尾",
};
function restartInProgress(restart?: BotRestartStatus) {
  return !!restart && !["none", "replaced", "cancelled"].includes(restart.phase);
}
function RestartStatus({ restart, request }: { restart: BotRestartStatus; request?: LocalRestartRequest }) {
  const pending = restartInProgress(restart);
  const superseded = request && request.previousGeneration === restart.generation && !pending;
  const phase = superseded ? request.phase : restart.phase;
  if ((!phase || phase === "none") && !restart.maintenance) return null;
  const message = phase && phase !== "none" && {
    requesting: "正在确认重启请求。",
    unconfirmed: "重启请求尚未确认。",
    waiting: "已排定重启，正在等待 Bot 空闲。",
    retiring: "旧进程正在退出。",
    replacing: "旧进程已退出，正在等待新进程。",
    replaced: "旧进程已退出，新进程已启动。",
    cancelled: restart.maintenance ? "已取消本次重启等待。" : "已取消等待，恢复派发。",
  }[phase];
  return <div role="status">
    {message && <p>{t(message)}{pending && restart.waitedSeconds !== undefined && <> {t("已等待 {0} 秒。", restart.waitedSeconds)}</>}</p>}
    {(pending || restart.maintenance) && <p className="muted">{t("等待期间，新消息保留在主机队列。")}</p>}
    {restart.maintenance && <p>{t(restart.maintenance === "host_drain" ? "主机正在等待各 Bot 收尾。" : "引擎 CLI 更新仍需要重启。")}</p>}
    {(restart.phase === "waiting" || restart.phase === "unconfirmed") && <p className="muted">
      {restart.blockers === null ? t("当前阻塞原因未知。") : restart.blockers.length === 0 ? t("此 Bot 当前没有待完成的任务或通信。") :
        t("当前阻塞项：{0}", restart.blockers.map(({ type, count }) => t("{0}（{1}）", t(blockerLabels[type]), count)).join(" · "))}
    </p>}
  </div>;
}

function operationError(message: string): string {
  switch (message) {
    case "hub_stopping": return t("Hub 正在关闭，请重新连接后再试。");
    case "bot_worker_stopping": return t("Bot 进程通信已断开，正在等待退出。请刷新服务状态。");
    case "restart_send_failed": return t("重启请求未送达。请检查服务状态后再试。");
    case "restart_confirmation_unavailable":
    case "operation_interrupted": return t("重启结果尚未确认。请先检查服务状态，再决定是否重试。");
    case "restart_cancel_stale":
    case "restart_cancel_unavailable": return t("当前无法取消这次等待，请查看最新重启状态。");
    case "restart_cancel_unconfirmed": return t("取消结果尚未确认，请刷新重启状态。");
    case "operation_failed": return t("操作失败，请查看服务详情后再试。");
    case "engine_settings_unavailable": return t(ENGINE_SETTINGS_REPAIR_HINT);
    default: return message;
  }
}

function UsageSummary({ usage, engine }: { usage: Usage | null; engine: string }) {
  if (!usage) return <><p>{t("token 用量未知")} · {t("费用未知")}</p><p className="muted">{t("用量账本不可用，消耗未知。")}</p></>;
  const tokens = usage.totalInputTokens + usage.totalOutputTokens;
  // The instance ledger may include earlier engines. Keep recorded totals,
  // but an absent measurement is neither a zero-token turn nor free usage.
  const tokenText = usage.requestCount > 0 || tokens > 0 ? `${tokens.toLocaleString()} tokens` : t("token 用量未知");
  // This ledger has no per-request cost-presence flag, including across an
  // engine switch; a zero aggregate cannot establish a measured zero cost.
  const costText = usage.totalCostUsd > 0 ? `$${usage.totalCostUsd.toFixed(4)}` : t("费用未知");
  return <>
    <p>{t("已记录用量：")}{tokenText} · {costText}{usage.unmeteredRequestCount ? t(" · {0} 次用量未知", usage.unmeteredRequestCount) : ""}</p>
    <p className="muted">{t("累计记录不包含未上报的用量或费用。")}{engine === "kimi"
      ? t("Kimi 当前不提供逐轮 token 和美元费用。")
      : engine === "pi" ? t("Pi 费用按模型标价估算，订阅登录时不代表实际账单。") : engine === "omp" ? t("omp 费用按模型标价估算，订阅登录时不代表实际账单。") : engine === "opencode" ? t("OpenCode 会记录提供商返回的费用，不同供应商的上报口径可能不同。") : engine !== "claude" ? t("当前引擎不提供美元费用，美元预算无法约束其消耗。") : ""}</p>
  </>;
}
export function OperationsPanel({ connection, close, initialBot, initialView }: { connection: HubConnection; close: () => void; initialBot?: { botId: string; name: string }; initialView?: "dashboard" }) {
  useLocale(); const labels = useBotLabels();
  const panel = useRef<HTMLElement>(null), body = useRef<HTMLDivElement>(null), closeRef = useRef(close); closeRef.current = close;
  useSettingsPageViewport(body);
  useEffect(() => {
    const returnFocus = captureSettingsPageFocus(); panel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") { e.preventDefault(); closeRef.current(); }
      if (e.key !== "Tab") return;
      const controls = [...(panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[href]") ?? [])].filter((item) => item.getClientRects().length);
      const first = controls[0], last = controls.at(-1), active = document.activeElement;
      if (!panel.current?.contains(active) || active === panel.current) { e.preventDefault(); (e.shiftKey ? last : first)?.focus(); }
      else if (e.shiftKey && active === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", key); return () => { document.removeEventListener("keydown", key); returnFocus(); };
  }, []);
  const [dashboard, setDashboard] = useState<{ botId: string; name: string } | undefined>(initialView === "dashboard" ? initialBot : undefined);
  const [diagnostic, setDiagnostic] = useState<{ botId: string | null; name: string }>();
  const [status, setStatus] = useState<Status>(); const [error, setError] = useState(""); const [result, setResult] = useState(""); const [busy, setBusy] = useState(false);
  const [restartRequests, setRestartRequests] = useState<Record<string, LocalRestartRequest>>({});
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = 0; if (panel.current) panel.current.scrollTop = 0; }, [dashboard?.botId, diagnostic?.botId]);
  const back = () => {
    if (busy) return;
    if (dashboard) setDashboard(undefined);
    else if (diagnostic) setDiagnostic(undefined);
    else close();
  };
  useBackAction(panel, back);
  const load = () => connection.http<Status>("/api/ops").then(setStatus);
  useEffect(() => { void load().catch((e: unknown) => setError(String(e))); }, [connection]);
  const act = async (work: () => Promise<void>) => { setBusy(true); setError(""); setResult(""); try { await work(); } catch (e) { setError(e instanceof Error ? operationError(e.message) : t("操作失败")); } finally { setBusy(false); } };
  const readRestart = async (botId: string, generation?: string) => {
    const restart = botRestartStatusSchema.parse(await connection.http(`/api/bots/${botId}/restart`, generation
      ? { method: "DELETE", body: JSON.stringify({ generation }) }
      : undefined));
    setStatus(current => current && { ...current, instances: current.instances.map(bot => bot.id === botId ? { ...bot, restart } : bot) });
    return restart;
  };
  const restartBot = async (bot: OperationBot) => {
    const latest = bot.restart && await readRestart(bot.id);
    if (restartInProgress(bot.restart) || restartInProgress(latest)) return;
    if (!window.confirm(t("安排 {0} 在当前任务完成后重启？", bot.name))) return;
    // The Hub keeps the last completed generation until it observes a new one.
    const markRequest = (phase?: LocalRestartRequest["phase"]) => {
      if (latest) setRestartRequests(current => ({ ...current, [bot.id]: { previousGeneration: latest.generation, phase } }));
    };
    markRequest("requesting");
    try {
      const receipt = await connection.http<{ ok: boolean; result?: { text: string }; error?: string }>(`/api/bots/${bot.id}/restart`, {
        method: "POST", body: JSON.stringify({ receiptId: `restart_${crypto.randomUUID()}` }),
      });
      if (!receipt.ok) throw new Error(receipt.error ?? t("未安排重启"));
      const current = latest && await readRestart(bot.id);
      markRequest();
      if (!current || current.phase === "none" || current.generation === latest?.generation) {
        setResult(receipt.result?.text ?? t("已安排空闲后重启"));
      }
    } catch (error) {
      markRequest(error instanceof Error && ["restart_confirmation_unavailable", "operation_interrupted"].includes(error.message) ? "unconfirmed" : undefined);
      if (bot.restart) await readRestart(bot.id).catch(() => undefined);
      throw error;
    }
  };
  const cancelRestart = async (bot: OperationBot) => {
    const generation = bot.restart?.generation;
    if (!generation || !window.confirm(t("取消 {0} 的这次重启等待并恢复派发？正在运行的任务会继续。", bot.name))) return;
    try { await readRestart(bot.id, generation); }
    catch (error) { await readRestart(bot.id).catch(() => undefined); throw error; }
  };

  return <div className="modal-scrim settings-page-scrim">
    <section ref={panel} tabIndex={-1} className="settings-panel operations-panel mobile-settings-page" role="dialog" aria-modal="true" aria-label={t("运行状态")}>
      <SettingsPageHeader title={t("运行状态")} closeLabel={t("关闭运行状态")} close={close} back={back}/>
      <div ref={body} className="operations-body">
        {dashboard ? <BotDashboard key={dashboard.botId} connection={connection} {...dashboard} back={() => setDashboard(undefined)} records={() => { setDiagnostic(dashboard); setDashboard(undefined); }}/>
          : diagnostic ? <DiagnosticsPanel key={diagnostic.botId ?? "hub"} connection={connection} {...diagnostic} back={() => setDiagnostic(undefined)}/>
          : <>
            <button disabled={busy} onClick={() => { void act(load); }}>{t("刷新状态")}</button>
            {status && <>
              <h3>Hub</h3>
              <div className="operation-metrics">
                <span>{t("已运行 {0} 分钟", Math.floor(status.hub.uptimeSeconds / 60))}</span>
                <span>{Math.round(status.hub.memoryBytes / 1024 / 1024)} MB</span>
                <span>{status.hub.clients} {t("个设备连接")}</span>
              </div>
              <button onClick={() => { void act(async () => setResult((await connection.http<{ text: string }>("/api/ops/logs")).text)); }}>{t("查看只读日志")}</button>
              <button onClick={() => setDiagnostic({ botId: null, name: "Hub" })}>{t("查看 Hub 审计")}</button>
              <h3>{t("实例")}</h3>
              {status.instances.map(bot => <article className="operation-bot" key={bot.id}>
                <header><strong><i className={`status-dot ${bot.online ? "online" : ""}`}/> {labels.get(bot.id) ?? bot.name}</strong><small>{bot.engine} · {bot.model}</small></header>
                <AvatarEditor kind="bot" id={bot.id} name={labels.get(bot.id) ?? bot.name} label={t("Bot 头像")}/>
                {bot.status && <>
                  <p>{bot.status.activeTurns} {t("个运行中 ·")}{bot.status.queued} {t("个排队 ·")}{bot.status.approvals} {t("项待确认")}</p>
                  <UsageSummary usage={bot.status.usage} engine={bot.status.engine ?? bot.engine}/>
                  {bot.status.usageSource === "last-good" && <p className="muted">{t("当前账本不可读，正在展示最近有效备份，数据可能较旧。")}</p>}
                </>}
                {bot.restart && <RestartStatus restart={bot.restart} request={restartRequests[bot.id]}/>}
                <div className="quick-actions">
                  <button onClick={() => setDashboard({ botId: bot.id, name: bot.name })}>{t("详细概览")}</button>
                  <button onClick={() => setDiagnostic({ botId: bot.id, name: bot.name })}>{t("运行记录")}</button>
                  <button disabled={(!bot.online && !bot.managed) || busy} onClick={() => { void act(async () => setResult((await connection.http<{ text: string }>(`/api/bots/${bot.id}/service-status`)).text)); }}>{t("服务详情")}</button>
                  <button disabled={(!bot.online && !bot.managed) || busy} onClick={() => { void act(() => restartBot(bot)); }}>
                    {restartInProgress(bot.restart) ? t("查看重启状态") : t("空闲后重启")}
                  </button>
                  {bot.restart?.canCancel && <button type="button" disabled={busy} onClick={() => { void act(() => cancelRestart(bot)); }}>{t("取消等待并恢复派发")}</button>}
                </div>
              </article>)}
            </>}
            {result && <pre className="operation-log">{result}</pre>}
            {error && <p className="error-text" role="alert">{error}</p>}
          </>}
      </div>
    </section>
  </div>;
}
