import { ArrowUpRight } from "lucide-react";
import type { RoomQuestionActivity } from "../../src/client-protocol/group-members.js";
import { t } from "./i18n.js";

export type GroupRemoteReceipt = { memberLabel: string; question: RoomQuestionActivity; answerId?: string };

function status(question: RoomQuestionActivity): string {
  if (question.answerMessageId || question.answeredAt) return t("已回复");
  if (question.stoppedUnanswered) return t("已停止等待");
  switch (question.status) {
    case "delivered": return t("等待远端回复");
    case "sending": return t("发送中");
    case "failed": return t("发送失败");
    case "uncertain": return t("交付未确认");
  }
}

export function GroupRemoteReceipts({ receipts, openAnswer }: { receipts: readonly GroupRemoteReceipt[]; openAnswer: (messageId: string) => void }) {
  return <ul className="group-remote-receipts" aria-label={t("远端成员的交付回执")}>
    {receipts.map(({ memberLabel, question, answerId }) => {
      const label = <><strong>{memberLabel}</strong><span>{status(question)}</span></>;
      return <li key={question.id} data-delivery={question.status}>{answerId
        ? <button type="button" onClick={() => openAnswer(answerId)} title={t("查看远端回复")}>{label}<ArrowUpRight size={12} aria-hidden="true"/></button>
        : <span>{label}</span>}</li>;
    })}
  </ul>;
}
