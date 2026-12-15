import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Users } from "lucide-react";
import { botMessageGrantsSnapshotSchema, LOCAL_MESSAGE_GRANT_BATCH_LIMIT, type BotMessageGrantsSnapshot } from "../../src/client-protocol/bot-message-grants.js";
import { textSchema } from "../../src/client-protocol/index.js";
import { hasVisibleAgentBusText } from "../../src/client-protocol/agent-bus.js";
import { CreationDialog } from "./CreationDialog.js";
import { Avatar } from "./Avatar.js";
import { errorText } from "./BotMessageGrants.js";
import type { Bot, HubConnection } from "./connection.js";
import { useBotLabels } from "./BotReferences.js";
import { getLocale, t, useLocale } from "./i18n.js";
import "./delegation.css";

const grantsRoute = "/api/bot-messages/grants";

/** One instruction line for the sending Bot. Raw Bot IDs stay in the text so the
 * App shows them as names and the Bot can address them with Bot messages. The
 * space before the first ID keeps it recognisable as a reference after a word. */
export function assignInstruction(targets: readonly string[], hostName?: string): string {
  const list = targets.join(getLocale() === "en" ? ", " : "、");
  const host = hostName?.trim();
  return host
    ? t("请通过 Bot 通信（tarobot messages send）把上面的任务转派给 {0}（本机：{1}），结合这段对话的背景写清楚；对方回复后在这里汇总给我。", list, host)
    : t("请通过 Bot 通信（tarobot messages send）把上面的任务转派给 {0}，结合这段对话的背景写清楚；对方回复后在这里汇总给我。", list);
}

export function assignMessageText(prompt: string, targets: readonly string[], hostName?: string): string {
  return `${prompt.trim()}\n\n${assignInstruction(targets, hostName)}`;
}

/** Composer "Assign to Bot": the sending Bot forwards the task through Bot
 * messages, exactly like delegating in chat; this dialog only picks the Bots. */
export function AssignDialog({ connection, bots, members, initialBot, hostName, owner, prompt, changePrompt, close, createBot, send }: {
  connection: HubConnection; bots: Bot[]; members: string[]; initialBot?: string; hostName?: string; owner: boolean;
  prompt: string; changePrompt: (text: string) => void; close: () => void; createBot?: () => void;
  send: (text: string, botId: string, clientMsgId: string) => Promise<void>;
}) {
  useLocale(); const labels = useBotLabels(); const formId = useId();
  const state = useSyncExternalStore(useCallback(listener => connection.subscribe(listener), [connection]), () => connection.state);
  const senders = bots.filter(bot => members.includes(bot.id) && !bot.deletedAt);
  const [sender, setSender] = useState(senders.some(bot => bot.id === initialBot) ? initialBot! : senders[0]?.id ?? "");
  const [targets, setTargets] = useState<string[]>([]);
  const [grants, setGrants] = useState<BotMessageGrantsSnapshot>(), [grantNote, setGrantNote] = useState("");
  const [busy, setBusy] = useState(false), [granting, setGranting] = useState(false), [error, setError] = useState("");
  const active = useRef(true), action = useRef(false), sendReceipt = useRef<{ key: string; id: string } | undefined>(undefined);
  const label = (id: string) => labels.get(id) ?? bots.find(bot => bot.id === id)?.name ?? id;
  const online = state.status === "online" && !connection.isReadOnly;
  const read = useCallback(async () => {
    if (!owner) { setGrants(undefined); setGrantNote(t("只有主机所有者可以开通 Bot 通信授权；如果还没授权，发出的 Bot 会在对话里告诉你。")); return undefined; }
    try {
      const fresh = botMessageGrantsSnapshotSchema.parse(await connection.http(grantsRoute));
      if (active.current) { setGrants(fresh); setGrantNote(""); }
      return fresh;
    } catch (failure) {
      if (active.current) { setGrants(undefined); setGrantNote(errorText(failure)); }
      return undefined;
    }
  }, [connection, owner]);
  useEffect(() => { active.current = true; void read(); return () => { active.current = false; }; }, [read]);
  const candidates = bots.filter(bot => !bot.deletedAt && bot.id !== sender);
  const allowed = (view: BotMessageGrantsSnapshot, from: string) => new Set(view.grants.filter(grant => grant.sourceBot === from).map(grant => grant.targetBot));
  const missingIn = (view: BotMessageGrantsSnapshot | undefined, from: string, picked: readonly string[]) => {
    if (!view || !view.bots.some(bot => bot.id === from)) return [];
    const granted = allowed(view, from), local = new Set(view.bots.map(bot => bot.id));
    return picked.filter(id => local.has(id) && !granted.has(id));
  };
  const missing = missingIn(grants, sender, targets);
  const senderBot = bots.find(bot => bot.id === sender);
  const text = targets.length ? assignMessageText(prompt, targets, hostName) : "";
  const hasTask = hasVisibleAgentBusText(prompt), validText = hasTask && !!text && textSchema.safeParse(text).success;
  const canSend = online && !!senderBot?.online && targets.length > 0 && validText && !missing.length && !busy;
  const toggle = (id: string, on: boolean) => { setTargets(old => on ? [...old.filter(value => value !== id), id] : old.filter(value => value !== id)); setError(""); };
  const changeSender = (id: string) => { setSender(id); setTargets(old => old.filter(value => value !== id)); setError(""); };
  const allow = async () => {
    if (action.current || !missing.length || !online) return;
    action.current = true; setBusy(true); setGranting(true); setError("");
    try {
      const fresh = await read();
      if (!active.current || !fresh) return;
      let current = fresh;
      const pending = missingIn(fresh, sender, targets);
      for (let start = 0; start < pending.length; start += LOCAL_MESSAGE_GRANT_BATCH_LIMIT) {
        current = await connection.saveBotMessageGrants({ operation: "local-message-grants", sourceBot: sender, revision: current.revision, changes: pending.slice(start, start + LOCAL_MESSAGE_GRANT_BATCH_LIMIT).map(targetBot => ({ targetBot, allowed: true })) });
      }
      // A write receipt is not the final word: confirm with a fresh read.
      const confirmed = await read();
      if (active.current && confirmed && missingIn(confirmed, sender, targets).length) setError(t("授权又发生了变化，请重新载入后核对。"));
    } catch (failure) { if (active.current) setError(errorText(failure)); }
    finally { action.current = false; if (active.current) { setBusy(false); setGranting(false); } }
  };
  const submit = async () => {
    if (action.current || !canSend) return;
    action.current = true; setBusy(true); setError("");
    try {
      // Retrying an uncertain local enqueue uses the same ID and exact payload.
      const key = JSON.stringify([sender, text]);
      if (sendReceipt.current?.key !== key) sendReceipt.current = { key, id: `client_${crypto.randomUUID()}` };
      await send(text, sender, sendReceipt.current.id);
      if (active.current) close();
    } catch { if (active.current) setError(t("操作未完成。任务文字会保留，请检查连接后重试。")); }
    finally { action.current = false; if (active.current) setBusy(false); }
  };
  return <CreationDialog className="delegation-dialog" title={t("指派给 Bot")} close={close} closeLabel={t("关闭指派")} busy={busy}>
    <div className="delegation-scroll"><form id={formId} className="delegation-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <p className="delegation-intro">{t("由当前 Bot 通过 Bot 通信把任务转派给所选 Bot，结果回到这个对话。")}</p>
      {senders.length > 1
        ? <label>{t("由谁发出")}<select aria-label={t("由谁发出")} disabled={busy} value={sender} onChange={event => changeSender(event.target.value)}>{senders.map(bot => <option key={bot.id} value={bot.id}>{label(bot.id)}</option>)}</select></label>
        : senderBot && <p className="delegation-sender">{t("由 {0} 发出", label(sender))}</p>}
      {candidates.length ? <fieldset className="delegation-members"><legend>{t("指派给")}</legend>{candidates.map(bot => <label key={bot.id} className="delegation-member"><input type="checkbox" disabled={busy} checked={targets.includes(bot.id)} onChange={event => toggle(bot.id, event.target.checked)}/><Avatar kind="bot" id={bot.id} name={label(bot.id)} size={28}/><span><strong>{label(bot.id)}</strong><small>{bot.online ? t("在线") : t("Bot 离线")}</small></span></label>)}</fieldset>
        : <div className="delegation-empty"><Users size={24}/><strong>{t("这台主机还没有其他 Bot")}</strong><p>{t("请先新建至少一个 Bot，再返回这里。任务文字会保留。")}</p><button type="button" onClick={createBot ?? close}>{createBot ? t("新建 Bot") : t("返回对话")}</button></div>}
      {!!missing.length && <div className="delegation-notice delegation-grant" role="status"><span>{t("{0} 还不能给 {1} 发消息", label(sender), missing.map(label).join(getLocale() === "en" ? ", " : "、"))}</span><button type="button" disabled={busy || !online} onClick={() => void allow()}>{granting ? t("正在开通…") : t("允许")}</button></div>}
      {grantNote && <p className="muted">{grantNote}</p>}
      {!online ? <p className="error-text" role="status">{t("主机连接已断开，恢复连接后可继续。任务文字会保留。")}</p> : senderBot && !senderBot.online ? <p className="error-text">{t("{0} 离线，请先连接它的服务。", label(sender))}</p> : null}
      <label>{t("任务")}<textarea aria-label={t("任务")} rows={4} disabled={busy} value={prompt} onChange={event => changePrompt(event.target.value)} placeholder={t("描述目标和期望的交付结果…")}/></label>
      {hasTask && targets.length > 0 && !validText && <p role="alert" className="error-text">{t("任务文字过长，请缩短后再发送。")}</p>}
      {error && <p role="alert" className="error-text">{error}</p>}
    </form></div>
    <div className="delegation-footer"><button form={formId} className="primary full" type="submit" disabled={!canSend}>{busy && !granting ? t("发送中…") : t("发送")}</button></div>
  </CreationDialog>;
}
