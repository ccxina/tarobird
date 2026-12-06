import { useRef, useState } from "react";
import type { GroupWorkItem } from "../../src/client-protocol/group-work-items.js";
import type { GroupRecipientOption } from "./group-recipient-options.js";
import { t } from "./i18n.js";

type ProjectItem = Extract<GroupWorkItem, { kind: "project" }>;

export function projectMemberLabel(member: ProjectItem["lead"]): string {
  return [member.name, member.hostName].filter(Boolean).join(" · ");
}

export function projectItemStatus(item: ProjectItem): string {
  if (item.deliveryStatus === "paused" && ["queued", "revision_requested", "ready_for_review"].includes(item.status)) return t("已暂停");
  switch (item.status) {
    case "queued":
      return item.deliveryStatus === "delivered" && item.memberKey.startsWith("remote:") ? t("等待远端成员") : t("等待开工");
    case "working": return t("执行中");
    case "ready_for_review": return t("待负责人验收");
    case "reviewing": return t("验收中");
    case "revision_requested": return t("待返工");
    case "revising": return t("返工中");
    case "progress": return t("已报告进度");
    case "done": return t("验收完成");
    case "failed": return t("任务失败");
    case "delivery_failed": return t("发送失败");
    case "delivery_uncertain": return t("交付未确认");
    case "stopped": return t("已停止");
    case "revision_limit": return t("已到返工上限");
  }
}

export function GroupProjectItemDetail({ item, openMessage, checkDelivery, reviewResumeAvailable }: {
  item: ProjectItem;
  reviewResumeAvailable?: boolean;
  openMessage: (conversationId: string, messageId: string) => void;
  checkDelivery?: (conversationId: string, questionId: string) => Promise<boolean>;
}) {
  const [retry, setRetry] = useState<"pending" | "error" | "checked">();
  const runRetry = async (questionId: string) => {
    if (!checkDelivery || retry === "pending") return;
    setRetry("pending");
    try { setRetry(await checkDelivery(item.conversationId, questionId) ? "checked" : "error"); }
    catch { setRetry("error"); }
  };
  const stage = item.stage === "review" ? t("验收") : item.stage === "revision" ? t("返工") : t("执行");
  const pausedReview = reviewResumeAvailable && item.stage === "review" && item.status === "progress" && item.replyMessageId;
  const show = (id: string) => openMessage(item.conversationId, id);
  return <div className="group-work-detail group-project-detail">
    <p className="group-work-request">{item.brief}</p>
    <dl>
      <div><dt>{t("分派与验收")}</dt><dd>{projectMemberLabel(item.lead)}</dd></div>
      <div><dt>{t("执行成员")}</dt><dd>{projectMemberLabel(item.worker)}</dd></div>
      <div><dt>{t("当前阶段")}</dt><dd>{stage}{item.status !== "done" && ` · ${item.memberName}`}</dd></div>
      <div><dt>{t("返工轮次")}</dt><dd>{item.revision}</dd></div>
    </dl>
    <div className="group-work-actions">
      <button type="button" onClick={() => show(item.rootMessageId)}>{t("查看原始请求")}</button>
      <button type="button" onClick={() => show(item.latestMessageId)}>{t("查看最新交接")}</button>
      {item.replyMessageId && <button type="button" onClick={() => show(item.replyMessageId!)}>{t("查看本阶段回复")}</button>}
      {checkDelivery && item.retryQuestionId && <button type="button" disabled={retry === "pending"} onClick={() => void runRetry(item.retryQuestionId!)}>{t("核对 / 重试")}</button>}
    </div>
    {retry === "error" && <p role="alert">{t("核对或重试提问失败，请稍后重试。")}</p>}
    {retry === "checked" && <p role="status">{t("远端提问状态已更新")}</p>}
    {pausedReview && <p>{t("发起人可打开本阶段回复，引用进度并仅选择验收人回复，以继续这项验收。")}</p>}
  </div>;
}

export type GroupProjectKickoff = {
  leads: readonly GroupRecipientOption[];
  send: (leadId: string, request: string, clientMsgId: string) => Promise<void>;
};

export function GroupProjectRequest({ kickoff, online }: { kickoff?: GroupProjectKickoff; online: boolean }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [lead, setLead] = useState("");
  const [request, setRequest] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const attempt = useRef<{ lead: string; request: string; clientMsgId: string } | undefined>(undefined);
  const [result, setResult] = useState<"queued" | "error">();
  const recipient = kickoff?.leads.find(member => member.id === lead);
  const submit = async () => {
    const text = request.trim();
    if (!online || !kickoff || !recipient || !text || busyRef.current) return;
    if (attempt.current?.lead !== lead || attempt.current.request !== text) {
      attempt.current = { lead, request: text, clientMsgId: `project_${crypto.randomUUID()}` };
    }
    busyRef.current = true;
    setBusy(true);
    setResult(undefined);
    try {
      await kickoff.send(recipient.id, text, attempt.current.clientMsgId);
      attempt.current = undefined;
      setRequest("");
      setOpen(false);
      setResult("queued");
      requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
    } catch {
      setResult("error");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  if (!kickoff && !open) return null;
  return <div className="group-project-request">
    <button ref={trigger} type="button" aria-expanded={open} disabled={busy || !open && !online} onClick={() => { setOpen(!open); setResult(undefined); }}>{t("请负责人分派任务")}</button>
    {open && <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      {!kickoff && online && <p role="status">{t("恢复普通群聊后可发送项目请求，输入已保留。")}</p>}
      <label>{t("负责人")}
        <select value={lead} required disabled={busy} onChange={event => setLead(event.target.value)}>
          <option value="">{t("请选择")}</option>
          {kickoff?.leads.map(member => <option key={member.id} value={member.id}>{member.bot?.online === 0 ? `${member.label} · ${t("离线")}` : member.label}</option>)}
        </select>
      </label>
      <label>{t("项目请求")}
        <textarea rows={3} value={request} required disabled={busy} onChange={event => setRequest(event.target.value)}
          placeholder={t("写明每项工作及执行成员，由负责人分派和验收")} />
      </label>
      <button className="primary" type="submit" disabled={busy || !online || !recipient || !request.trim()}>{busy ? t("正在发送…") : t("发送请求")}</button>
    </form>}
    {result === "queued" && <p role="status">{t("请求已加入发送队列。负责人完成分派后，任务会出现在事项中。")}</p>}
    {result === "error" && <p role="alert">{t("无法确认项目请求已入队，请先核对群消息再重试。")}</p>}
  </div>;
}
