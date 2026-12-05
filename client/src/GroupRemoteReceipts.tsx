import { ArrowUpRight } from "lucide-react";
import { useState } from "react";
import type { RoomQuestionActivity } from "../../src/client-protocol/group-members.js";
import { t } from "./i18n.js";

export type GroupRemoteReceipt = { memberLabel: string; hostName?: string; question: RoomQuestionActivity; answerId?: string };

function status(question: RoomQuestionActivity): string {
  if (question.answerMessageId || question.answeredAt) return question.stoppedUnanswered ? t("已回复 · 曾停止等待") : t("已回复");
  if (question.stoppedUnanswered) return t("已停止等待");
  switch (question.status) {
    case "delivered": return t("等待远端回复");
    case "sending": return t("发送中");
    case "failed": return t("发送失败");
    case "uncertain": return t("交付未确认");
  }
}

export function GroupRemoteReceipts({ receipts, openAnswer, stopWaiting, retry }: {
  receipts: readonly GroupRemoteReceipt[];
  openAnswer: (messageId: string) => void;
  stopWaiting?: (memberKey: string) => Promise<void>;
  retry?: (questionId: string) => Promise<void>;
}) {
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState<{ questionId: string; text: string }>();
  const run = async (questionId: string, action: () => Promise<void>, failure: string) => {
    if (pending) return;
    setPending(questionId);
    setError(undefined);
    try { await action(); }
    catch { setError({ questionId, text: failure }); }
    finally { setPending(undefined); }
  };
  return <ul className="group-remote-receipts" aria-label={t("远端成员的交付回执")}>
    {receipts.map(({ memberLabel, hostName, question, answerId }) => {
      const label = <><strong>{memberLabel}</strong><span>{status(question)}</span></>;
      const answered = !!(question.answerMessageId || question.answeredAt);
      const waiting = !answered && !question.stoppedUnanswered;
      const mayStillReply = !answered && (question.stoppedUnanswered || question.status === "uncertain");
      return <li key={question.id} data-delivery={question.status}>{answerId
        ? <button type="button" onClick={() => openAnswer(answerId)} title={t("查看远端回复")}>{label}<ArrowUpRight size={12} aria-hidden="true"/></button>
        : <span role="status">{label}</span>}
        {waiting && stopWaiting && question.status !== "failed" && <button type="button" disabled={!!pending}
          aria-label={t("停止等待 {0}", memberLabel)} onClick={() => void run(question.id, () => stopWaiting(question.memberKey), t("未能停止等待，请稍后重试。"))}>
          {t("停止等待")}
        </button>}
        {waiting && retry && (question.status === "failed" || question.status === "uncertain") && <button type="button" disabled={!!pending}
          aria-label={t("核对或重试发给 {0} 的提问", memberLabel)} onClick={() => void run(question.id, () => retry(question.id), t("核对或重试提问失败，请稍后重试。"))}>
          {t("核对 / 重试")}
        </button>}
        {mayStillReply && <p className="muted group-remote-receipt-hint" role="status">
          {hostName ? t("仍可能收到来自{0}的回复。", hostName) : t("仍可能收到远端回复。")}
        </p>}
        {error?.questionId === question.id && <p className="muted" role="status">{error.text}</p>}
      </li>;
    })}
  </ul>;
}
