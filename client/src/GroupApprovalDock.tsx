import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Bell } from "lucide-react";
import type { Conversation, Message } from "../../src/client-protocol/index.js";
import { GROUP_ATTENTION_CAPABILITY } from "../../src/client-protocol/group-members.js";
import {
  groupAttentionDetailSchema, groupAttentionPageSchema,
  type GroupAttentionCursor, type GroupAttentionEntry, type GroupAttentionPage,
} from "../../src/client-protocol/group-attention.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import { messageAttention, type MessageAttention } from "./attention.js";
import type { HubConnection } from "./connection.js";
import { MessageContent } from "./Content.js";
import { CreationDialog } from "./CreationDialog.js";
import { HubHttpError } from "./http-error.js";
import { localeBcp47, t, useLocale } from "./i18n.js";

const attentionLabel = (kind: GroupAttentionEntry["kind"]) => kind === "question" ? t("待你回答") : t("等待审批");

function attentionContent(message: Message): Message {
  return { ...message, blocks: message.blocks.filter(block => block.type === "card" && messageAttention({ ...message, blocks: [block] })) };
}

export function GroupApprovalDock({ connection, groupId, conversationId, topicTitle, messages, labels, conversations, activity, locate }: {
  connection: HubConnection;
  groupId: string;
  conversationId: string;
  topicTitle: string;
  messages: readonly Message[];
  labels: ReadonlyMap<string, string>;
  conversations: readonly Conversation[];
  activity: Record<string, { attention?: Record<string, MessageAttention> }>;
  locate: (conversationId: string, messageId: string) => void;
}) {
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState("");
  const [pages, setPages] = useState<GroupAttentionCursor[]>([]);
  const [view, setView] = useState<{ scope: string; page?: GroupAttentionPage; error?: boolean }>();
  const [detail, setDetail] = useState<{ id: string; message?: Message; error?: boolean }>();
  const [unavailableSource, setUnavailableSource] = useState("");
  const [reloadCard, setReloadCard] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const modern = !!connection.state.hostCapabilities?.includes(GROUP_ATTENTION_CAPABILITY);
  const userId = connection.state.user?.id;
  const cursor = pages.at(-1);
  const params = cursor ? `?${new URLSearchParams({ afterAt: String(cursor.afterAt), afterId: cursor.afterId })}` : "";
  const scope = JSON.stringify([connection.identity.hubPublicKey, userId, groupId, params]);
  const attentionHint = useMemo(() => conversations
    .filter(room => room.id === groupId || room.parentId === groupId)
    .map(room => [room.id, room.archived, Object.keys(activity[room.id]?.attention ?? {})].join(":")).join("|"),
  [activity, conversations, groupId]);
  useEffect(() => {
    if (!modern || !userId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        if (document.visibilityState === "hidden") return;
        const page = groupAttentionPageSchema.parse(await connection.http(`/api/groups/${groupId}/attention${params}`, {
          signal: anySignal([controller.signal, timeoutSignal(8_000)]),
        }));
        if (page.groupId !== groupId) throw new Error("group_attention_scope_mismatch");
        if (!controller.signal.aborted) setView({ scope, page });
      } catch (error) {
        if (!controller.signal.aborted) setView(previous => ({
          scope, error: true,
          page: error instanceof HubHttpError && [401, 403, 404].includes(error.status) ? undefined : previous?.scope === scope ? previous.page : undefined,
        }));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), open ? 3_000 : 20_000);
      }
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [connection, groupId, modern, userId, params, scope, attentionHint, open]);

  // Older Hosts have no group-wide read. Only use the visible history of this
  // one room and say so in the dialog. Never fall back across devices/topics.
  const legacy = useMemo(() => {
    if (modern) return [];
    return messages.flatMap(message => {
      if (message.conversationId !== conversationId || message.historyContext) return [];
      const attention = messageAttention(message);
      return attention ? [{
        message, entry: { messageId: message.id, conversationId, topicTitle, at: attention.at, version: message.version, kind: attention.kind,
          botId: message.authorId, botName: message.botSource?.botName ?? labels.get(message.authorId) ?? message.authorId },
      }] : [];
    }).sort((a, b) => a.entry.at - b.entry.at || a.entry.messageId.localeCompare(b.entry.messageId));
  }, [modern, conversationId, topicTitle, messages, labels]);

  const page = view?.scope === scope ? view.page : undefined;
  const readError = view?.scope === scope && view.error;
  const entries = modern ? page?.items ?? [] : legacy.map(({ entry }) => entry);
  const current = entries.find(entry => entry.messageId === picked) ?? entries[0];
  const sourceId = current?.messageId, sourceRoom = current?.conversationId, sourceVersion = current?.version;
  useEffect(() => {
    if (!modern || !open || !sourceId || !sourceRoom) return;
    const controller = new AbortController();
    void connection.http(`/api/groups/${groupId}/attention/${sourceId}`, {
      signal: anySignal([controller.signal, timeoutSignal(8_000)]),
    }).then(raw => {
      const card = groupAttentionDetailSchema.parse(raw);
      if (card.groupId !== groupId || card.entry.messageId !== sourceId || card.entry.conversationId !== sourceRoom
        || card.message.id !== sourceId || card.message.conversationId !== sourceRoom || card.entry.version !== card.message.version
        || !messageAttention(card.message)) {
        throw new Error("group_attention_scope_mismatch");
      }
      if (!controller.signal.aborted) setDetail({ id: sourceId, message: card.message });
    }).catch(() => { if (!controller.signal.aborted) setDetail({ id: sourceId, error: true }); });
    return () => controller.abort();
  }, [connection, groupId, userId, modern, open, sourceId, sourceRoom, sourceVersion, reloadCard]);

  const source = modern ? detail?.id === sourceId ? detail?.message : undefined
    : legacy.find(item => item.entry.messageId === sourceId)?.message;
  const close = () => { setOpen(false); setPages([]); setPicked(""); setDetail(undefined); setUnavailableSource(""); };
  const openSource = async () => {
    if (!source || connection.state.user?.id !== userId) return;
    try {
      if (modern && !await connection.cache.seedVisibleMessage(source)) { setUnavailableSource(source.id); return; }
      if (connection.state.user?.id !== userId) return;
      connection.refreshConversation(source.conversationId);
      close();
      locate(source.conversationId, source.id);
    } catch {
      setUnavailableSource(source.id);
    }
  };

  const canOpen = entries.length > 0 || !!page?.next || readError;
  if (!open && !canOpen) return null;
  return <div className="group-approval-dock">
    {canOpen && <button ref={trigger} className="group-approval-trigger" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Bell size={15} aria-hidden="true"/><span>{readError || !entries.length ? t("群组待处理请求") : page?.next ? t("至少 {0} 项待处理请求", entries.length) : t("{0} 项待处理请求", entries.length)}</span>
    </button>}
    {open && <CreationDialog title={t("群组待处理请求")} closeLabel={t("关闭待处理请求")}
      showHost={false} className="group-activity-dialog" returnFocus={trigger} close={close}>
      {!modern && <p className="group-activity-empty">{t("此主机仅显示当前对话已加载的待处理请求。")}</p>}
      {readError && <p role="alert">{t("暂时无法读取群组待处理请求。")}</p>}
      {current ? <>
        {entries.length > 1 && <label className="group-approval-select">{t("选择请求")}
          <select value={current.messageId} onChange={event => setPicked(event.target.value)}>
            {entries.map(entry => <option key={entry.messageId} value={entry.messageId}>
              {entry.topicTitle} · {entry.botName} · {attentionLabel(entry.kind)} · {new Date(entry.at).toLocaleTimeString(localeBcp47(locale), { hour: "2-digit", minute: "2-digit" })}
            </option>)}
          </select>
        </label>}
        <div className="group-approval-heading"><strong>{current.botName}</strong><span>{current.topicTitle} · {attentionLabel(current.kind)}</span>
          {source && <button type="button" className="icon-button" aria-label={t("打开事项来源")} onClick={() => void openSource()}><ArrowUpRight size={16}/></button>}
        </div>
        {source ? <MessageContent key={source.id} message={attentionContent(source)} connection={connection}/>
          : detail?.id === sourceId && detail?.error ? <div role="status">{t("请求已处理或当前不可访问。")} <button type="button" onClick={() => { setDetail(undefined); setReloadCard(old => old + 1); }}>{t("重试")}</button></div>
          : <p role="status">{t("正在加载…")}</p>}
        {unavailableSource === sourceId && <p role="status">{t("原消息已删除或当前不可访问")}</p>}
      </> : !readError && <p role="status">{page?.next ? t("本页没有待处理的群组请求") : page || !modern ? t("当前没有待处理的群组请求") : t("正在加载…")}</p>}
      {(pages.length > 0 || page?.next) && <nav className="group-work-pagination" aria-label={t("群组待处理请求")}>
        <button type="button" disabled={!pages.length} onClick={() => { setPicked(""); setPages(old => old.slice(0, -1)); }}>{t("上一页")}</button>
        <small>{t("第 {0} 页", pages.length + 1)}</small>
        <button type="button" disabled={!page?.next} onClick={() => { if (page?.next) { setPicked(""); setPages(old => [...old, page.next!]); } }}>{t("下一页")}</button>
      </nav>}
    </CreationDialog>}
  </div>;
}
