import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ClipboardList } from "lucide-react";
import { GROUP_PROJECT_ITEMS_CAPABILITY, GROUP_REVIEW_RESUME_CAPABILITY, GROUP_WORK_ITEMS_ATTENTION_CAPABILITY, GROUP_WORK_ITEMS_CAPABILITY, GROUP_WORK_ITEMS_NEEDS_YOU_CAPABILITY } from "../../src/client-protocol/group-members.js";
import { GROUP_WORK_ITEM_PAGE_SIZE, groupWorkItemsSchema, type GroupWorkItem, type GroupWorkItemPhase, type GroupWorkItems as WorkItems } from "../../src/client-protocol/group-work-items.js";
import { dispatchTicketSchema, type DispatchTicket } from "../../src/client-protocol/dispatch.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";
import { readGroupAttentionSource } from "./group-attention-source.js";
import { checkRemoteGroupQuestion } from "./group-question-retry.js";
import { HubHttpError } from "./http-error.js";
import { t } from "./i18n.js";
import { GroupProjectItemDetail, GroupProjectRequest, projectItemStatus, projectMemberLabel, type GroupProjectKickoff } from "./GroupProjectTasks.js";

const FIRST_PAGE = { running: 0, planned: 0, closed: 0 };

function itemStatus(item: GroupWorkItem): string {
  if (item.kind === "attention") return item.status === "approval" ? t("等待审批") : t("待你回答");
  if (item.kind === "room") {
    switch (item.status) {
      case "queued": return t("排队");
      case "paused": return t("已暂停");
      case "running": return t("进行中");
      case "progress": return t("已报告进度");
      case "sending": return t("发送中");
      case "delivered": return item.memberKey.startsWith("remote:") ? t("等待远端回复") : t("已交给 Bot");
      case "answered": return t("已回复");
      case "failed": return t("运行失败");
      case "delivery_failed": return t("发送失败");
      case "stopped": return t("已停止");
      case "stopped_waiting": return t("已停止等待");
      case "incomplete": return t("部分完成");
      case "unknown": return t("活动状态待确认");
    }
  }
  if (item.kind === "project") return projectItemStatus(item);
  if (item.paused && item.status !== "done" && item.status !== "cancelled") return t("已暂停");
  if (item.waitingFor) return item.waitingFor === "approval" ? t("等待审批") : t("待你回答");
  switch (item.status) {
    case "queued": return t("排队");
    case "working": return t("进行中");
    case "needs_answer": return t("待你回答");
    case "needs_review": return t("待你验收");
    case "blocked": return t("卡住");
    case "done": return t("完成");
    case "cancelled": return t("已取消");
  }
}

export function GroupWorkItems({ connection, group, conversations, openSource, openMessage, openQueue, kickoff }: {
  connection: HubConnection;
  group: Conversation;
  conversations: readonly Conversation[];
  openSource: (conversationId: string) => void;
  openMessage: (conversationId: string, messageId: string) => void;
  openQueue: (conversationId: string, botId: string) => void;
  kickoff?: GroupProjectKickoff;
}) {
  const user = connection.state.user;
  const online = connection.state.status === "online" && !!user && !connection.isReadOnly;
  const supported = !!connection.state.hostCapabilities?.includes(GROUP_WORK_ITEMS_CAPABILITY);
  const projectsSupported = !!connection.state.hostCapabilities?.includes(GROUP_PROJECT_ITEMS_CAPABILITY);
  const supportsAttention = !!connection.state.hostCapabilities?.includes(GROUP_WORK_ITEMS_ATTENTION_CAPABILITY);
  const canFilterNeedsYou = !group.archived && (supportsAttention
    || (user?.role === "owner" && !!connection.state.hostCapabilities?.includes(GROUP_WORK_ITEMS_NEEDS_YOU_CAPABILITY)));
  const [onlyNeedsYou, setOnlyNeedsYou] = useState(false);
  const needsYou = canFilterNeedsYou && onlyNeedsYou ? "1" : undefined;
  const attention = supportsAttention && !group.archived ? "1" : undefined;
  const [memberId, setMemberId] = useState("");
  const [pages, setPages] = useState(FIRST_PAGE);
  const [sectionsOpen, setSectionsOpen] = useState({ running: true, planned: true, closed: true });
  const [view, setView] = useState<{ key: string; reader: string; data: WorkItems }>();
  const [error, setError] = useState("");
  const [detailItem, setDetailItem] = useState<Extract<GroupWorkItem, { kind: "ticket" }>>();
  const [openProjectId, setOpenProjectId] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [detail, setDetail] = useState<{ ticket?: DispatchTicket; error?: boolean }>({});
  const sourceRead = useRef<AbortController | undefined>(undefined);
  const [sourceError, setSourceError] = useState("");
  const params = new URLSearchParams({
    running: String(pages.running), planned: String(pages.planned), closed: String(pages.closed),
    ...(memberId ? { memberId } : {}),
    ...(projectsSupported ? { projectTasks: "1" } : {}),
    ...(needsYou ? { needsYou } : {}),
    ...(attention ? { attention } : {}),
  }).toString();
  const reader = JSON.stringify([user?.id, user?.role]);
  const readScope = JSON.stringify([reader, params]);
  useEffect(() => () => sourceRead.current?.abort(), [connection, group.id, online, readScope]);
  useEffect(() => {
    if (!online || !supported) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        if (document.visibilityState === "hidden") return;
        const response = await connection.http(`/api/groups/${group.id}/work-items?${params}`, { signal: anySignal([controller.signal, timeoutSignal(8_000)]) });
        const data = groupWorkItemsSchema.parse(response);
        // Earlier Hosts echo attention only on the filtered view.
        const legacyUnfiltered = !needsYou && data.attention === undefined;
        if (data.groupId !== group.id || (data.memberId ?? "") !== memberId || data.needsYou !== needsYou
            || (data.attention !== attention && !legacyUnfiltered)) {
          throw new Error("group_work_items_scope_mismatch");
        }
        if (!controller.signal.aborted) { setView({ key: readScope, reader, data }); setError(""); }
      } catch (cause) {
        if (!controller.signal.aborted) {
          if (cause instanceof HubHttpError && [401, 403, 404].includes(cause.status)) setView(undefined);
          setError(readScope);
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), 5_000);
      }
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [connection, group.id, online, supported, params, memberId, needsYou, attention, readScope, reader, refresh]);

  const detailId = detailItem?.id;
  const detailConversationId = detailItem?.conversationId;
  useEffect(() => {
    if (!online || !supported || !detailId) return;
    const controller = new AbortController();
    void connection.http(`/api/tickets/${detailId}`, { signal: anySignal([controller.signal, timeoutSignal(8_000)]) }).then(raw => {
      const ticket = dispatchTicketSchema.parse(raw);
      if (ticket.id !== detailId || ticket.conversationId !== detailConversationId) throw new Error("group_work_item_scope_mismatch");
      if (!controller.signal.aborted) setDetail({ ticket });
    }).catch(() => { if (!controller.signal.aborted) setDetail({ error: true }); });
    return () => controller.abort();
  }, [connection, online, supported, detailId, detailConversationId]);

  const checkDelivery = online && user?.id === group.ownerId ? async (conversationId: string, questionId: string) => {
    if (connection.state.user?.id !== user.id || connection.state.status !== "online") return false;
    const checked = await checkRemoteGroupQuestion(connection, group.id, conversationId, questionId);
    setRefresh(old => old + 1);
    return checked.status !== "failed" && checked.status !== "uncertain";
  } : undefined;

  const data = view?.key === readScope ? view.data : undefined;
  const visibleMembers = view?.reader === reader ? view.data.members : [];
  const memberNames = new Map(visibleMembers.map(member => [member.id, member.name]));
  const phases: Record<GroupWorkItemPhase, string> = { running: t("进行中"), planned: t("已计划"), closed: t("已关闭") };
  const openAttention = async (item: Extract<GroupWorkItem, { kind: "attention" }>) => {
    if (!online || !user) return;
    sourceRead.current?.abort();
    const controller = new AbortController();
    sourceRead.current = controller;
    setSourceError("");
    try {
      const message = await readGroupAttentionSource(connection, group.id, item.conversationId, item.sourceMessageId, controller.signal);
      if (controller.signal.aborted || connection.state.user?.id !== user.id) return;
      if (!await connection.cache.seedVisibleMessage(message)) throw new Error("group_attention_source_unavailable");
      if (controller.signal.aborted || connection.state.user?.id !== user.id) return;
      connection.refreshConversation(message.conversationId);
      openMessage(message.conversationId, message.id);
    } catch {
      if (!controller.signal.aborted) { setSourceError(readScope); setRefresh(old => old + 1); }
    }
  };
  const selectItem = (item: GroupWorkItem) => {
    if (item.kind === "attention") { void openAttention(item); return; }
    if (item.kind === "room") { openMessage(item.conversationId, item.sourceMessageId); return; }
    if (item.kind === "project") { setOpenProjectId(old => old === item.id ? "" : item.id); return; }
    setDetail({});
    setDetailItem(old => old?.id === item.id ? undefined : item);
  };
  const movePage = (phase: GroupWorkItemPhase, page: number) => {
    setDetail({});
    setDetailItem(undefined);
    setOpenProjectId("");
    setPages(old => ({ ...old, [phase]: page }));
  };

  return <section className="group-work-items" aria-label={t("全群事项")}>
    {projectsSupported && <GroupProjectRequest kickoff={kickoff} online={online}/>}
    {!online ? <p className="group-activity-empty" role="status">{t("连接主机后可查看群组事项")}</p>
      : !supported ? <p className="group-activity-empty">{t("此主机暂不支持群组事项")}</p> : <>
    <label className="group-work-items-filter"><span>{t("负责成员")}</span>
      <select value={memberId} onChange={event => {
        setMemberId(event.target.value); setPages(FIRST_PAGE); setDetailItem(undefined); setDetail({}); setOpenProjectId("");
      }}>
        <option value="">{t("全部成员")}</option>
        {visibleMembers.map(member => <option key={member.id} value={member.id}>{member.hostName ? `${member.name} · ${member.hostName}` : member.name}</option>)}
      </select>
    </label>
    {canFilterNeedsYou && <label className="group-work-items-filter"><input type="checkbox" checked={onlyNeedsYou} onChange={event => {
      setOnlyNeedsYou(event.target.checked); setPages(FIRST_PAGE); setDetailItem(undefined); setDetail({}); setOpenProjectId("");
    }}/>{t("只看需要我处理的事项")}</label>}
    {error === readScope && <p className="group-activity-empty" role="status">{t("群组事项暂时无法刷新")}</p>}
    {sourceError === readScope && <p className="group-activity-empty" role="status">{t("请求已处理或当前不可访问。")}</p>}
    {!data && error !== readScope && <p className="group-activity-empty" role="status">{t("正在加载…")}</p>}
    {data?.sections.filter(section => !needsYou || section.phase === "running").map(({ phase, items, total, page }) => <section key={phase} aria-label={phases[phase]} className="group-work-section">
      <h3><button type="button" aria-expanded={sectionsOpen[phase]} onClick={() => setSectionsOpen(old => ({ ...old, [phase]: !old[phase] }))}>
        {sectionsOpen[phase] ? <ChevronDown size={16} aria-hidden="true"/> : <ChevronRight size={16} aria-hidden="true"/>}
        <span>{phases[phase]}</span><small>{total}</small>
      </button></h3>
      {sectionsOpen[phase] && <>
        {!items.length && <p className="group-activity-empty">{needsYou ? t("当前没有需要你处理的事项") : t("暂无事项")}</p>}
        <ul>
          {items.map(item => {
            const expanded = item.kind === "project" ? item.id === openProjectId : item.kind === "ticket" && detailItem?.id === item.id;
            const source = conversations.find(conversation => conversation.id === item.conversationId);
            const full = detail.ticket;
            const title = item.kind === "room"
              ? item.title.replace(/^(?:[@＠][^\s@＠]+(?:\s+|$))+/u, prefix => prefix.replace(/[@＠]([^\s@＠]+)/gu, (token, key: string) => {
                const name = key === item.memberKey ? item.memberName : memberNames.get(key);
                return name ? `@${name}` : token;
              }))
              : item.title;
            const details = item.kind === "project"
              ? [t("{0} 分派 · {1} 执行", projectMemberLabel(item.lead), projectMemberLabel(item.worker)), item.conversationTitle]
              : [item.memberName, item.hostName, item.conversationTitle, item.kind === "room" && item.handoffFrom ? item.handoffKind === "question" ? t("由 {0} 提问", item.handoffFrom) : item.handoffKind === "answer" ? t("由 {0} 回答", item.handoffFrom) : t("由 {0} 交接", item.handoffFrom) : ""].filter(Boolean);
            const opensSource = item.kind === "room" || item.kind === "attention";
            return <li key={opensSource ? `${item.kind}:${item.sourceMessageId}:${item.memberKey}` : `${item.kind}:${item.id}`} data-status={item.status} data-kind={item.kind}>
              <button className="group-work-row" type="button" aria-expanded={opensSource ? undefined : expanded}
                title={opensSource ? t("打开事项来源") : undefined} onClick={() => selectItem(item)}>
                <ClipboardList size={16} aria-hidden="true"/>
                <span><strong>{title || (item.kind === "attention" ? t("卡片消息") : t("附件消息"))}</strong><small>{details.join(" · ")}</small></span>
                <small>{itemStatus(item)}</small>
              </button>
              {item.kind === "project" && expanded && <GroupProjectItemDetail key={item.latestMessageId} item={item} openMessage={openMessage} checkDelivery={checkDelivery}
                reviewResumeAvailable={!source?.archived && !group.archived && !!connection.state.hostCapabilities?.includes(GROUP_REVIEW_RESUME_CAPABILITY)}/>}
              {item.kind === "ticket" && expanded && <div className="group-work-detail">
                {detail.error ? <p role="status">{t("无法读取工单原文")}</p> : full ? <>
                  <p className="group-work-request">{full.request}</p>
                  {full.result && <p className="group-work-result">{full.result}</p>}
                </> : <p role="status">{t("正在加载…")}</p>}
                <div className="group-work-actions">
                  {source && <button type="button" onClick={() => openSource(source.id)}>{t("打开事项来源")}</button>}
                  {item.kind === "ticket" && source && !source.archived && !group.archived && source.botIds.includes(item.dispatcherBotId) && connection.state.dispatchAvailable
                    && <button type="button" onClick={() => openQueue(source.id, item.dispatcherBotId)}>{t("打开工单队列")}</button>}
                </div>
              </div>}
            </li>;
          })}
        </ul>
        {total > GROUP_WORK_ITEM_PAGE_SIZE && <nav className="group-work-pagination" aria-label={phases[phase]}>
          <button type="button" disabled={!page} onClick={() => movePage(phase, page - 1)}>{t("上一页")}</button>
          <small>{t("第 {0} 页", page + 1)}</small>
          <button type="button" disabled={(page + 1) * GROUP_WORK_ITEM_PAGE_SIZE >= total} onClick={() => movePage(phase, page + 1)}>{t("下一页")}</button>
        </nav>}
      </>}
    </section>)}
    </>}
  </section>;
}
