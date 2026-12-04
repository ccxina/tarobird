import type { Message } from "../../src/client-protocol/index.js";
import type { GroupDiscussionRun } from "../../src/client-protocol/group-discussion.js";
import type { GroupMemberSession, RoomQuestionActivity } from "../../src/client-protocol/group-members.js";
import { isRunActive, nativeRun, runSummarySchema } from "../../src/client-protocol/run.js";
import { backgroundTaskNotice } from "../../src/client-protocol/background-task.js";
import { backgroundTaskGroupSchema } from "../../src/client-protocol/background-task-group.js";
import { isTranscriptionMessage } from "../../src/client-protocol/voice-presentation.js";
import { messageAttention } from "./attention.js";
import { isAgentBusRecord } from "./agent-bus-record.js";
import type { GroupRecipientOption } from "./group-recipient-options.js";
import { t } from "./i18n.js";
import { runEntryTitle, runPhaseLabel } from "./run-presentation.js";

export type MemberActivityState = "working" | "waiting" | "failed" | "finished" | "idle" | "unknown";
export type MemberActivity = {
  state: MemberActivityState;
  label: string;
  preview?: string;
  messageId?: string;
};
type Evidence = MemberActivity & { at: number; active: boolean };

function messageEvidence(message: Message, live: boolean): Evidence {
  const foreground = message.status === "pending" || message.status === "streaming";
  const run = message.blocks.flatMap(block => {
    if (block.type !== "card") return [];
    const native = nativeRun(block);
    if (native) return [{ summary: native, background: false }];
    const task = backgroundTaskNotice(block);
    if (task?.delivery === "unconfirmed") return [];
    const scoped = runSummarySchema.safeParse(block.extra?.scopedRun);
    if (!scoped.success) return [];
    const grouped = backgroundTaskGroupSchema.safeParse(block.extra?.backgroundTaskGroup);
    return task?.origin === "bound" || (grouped.success && scoped.data.id === grouped.data.runId)
      ? [{ summary: scoped.data, background: true }] : [];
  }).at(-1);
  const summary = run?.summary;
  const active = foreground || !!(run?.background && isRunActive(run.summary.phase));
  const firstText = message.blocks.find(block => block.type === "text" && block.text.trim());
  const preview = firstText?.type === "text" ? firstText.text.trim().slice(0, 180) : undefined;
  const base = { at: message.createdAt, active: live && active, messageId: message.id, preview };
  const attention = messageAttention(message);
  if (!live && (active || attention)) return { ...base, state: "unknown", label: t("活动状态待确认") };
  if (attention) return { ...base, active: true, state: "waiting", label: attention.kind === "approval" ? t("等待审批") : t("等待回答") };
  if (message.status === "error") return { ...base, state: "failed", label: t("运行失败") };
  if (active && summary?.phase === "waiting_approval") return { ...base, state: "waiting", label: t("等待审批") };
  if (active && summary?.phase === "waiting_answer") return { ...base, state: "waiting", label: t("等待回答") };
  if (active && (summary?.phase === "error" || summary?.phase === "interrupted")) return { ...base, active: false, state: "failed", label: runPhaseLabel(summary.phase) };
  if (message.status === "pending") return { ...base, state: "waiting", label: t("等待执行") };
  if (active && (!summary || isRunActive(summary.phase))) {
    return { ...base, state: "working", label: summary ? runPhaseLabel(summary.phase) : t("正在执行"), preview: summary?.current?.kind === "tool" ? runEntryTitle(summary.current) : preview };
  }
  const terminal = summary && !isRunActive(summary.phase) ? summary.phase : undefined;
  return { ...base, active: false, state: terminal === "error" || terminal === "interrupted" ? "failed" : "finished", label: terminal ? runPhaseLabel(terminal) : t("已回复") };
}

export function memberActivity(
  members: readonly GroupRecipientOption[],
  conversationId: string,
  messages: readonly Message[],
  discussion: GroupDiscussionRun | undefined,
  remoteMembers: readonly Pick<GroupMemberSession, "memberKey" | "sessionId">[],
  remoteQuestions: readonly (RoomQuestionActivity & { sessionId?: string })[],
  live: boolean,
  remoteLive: boolean,
  requireLegacySessionMatch: boolean,
): Map<string, MemberActivity> {
  const visibleMembers = new Set(members.map(member => member.id));
  const result = new Map<string, Evidence>();
  const add = (id: string, next: Evidence) => {
    if (!visibleMembers.has(id)) return;
    const previous = result.get(id);
    if (!previous || (previous.active === next.active ? next.at >= previous.at : next.active)) result.set(id, next);
  };

  const messageIds = new Set<string>();
  const answeredRemoteRequests = new Set<string>();
  for (const message of messages) {
    if (message.conversationId !== conversationId || message.status === "deleted") continue;
    messageIds.add(message.id);
    if (message.authorType !== "bot" || message.forwardedFrom || isAgentBusRecord(message) || isTranscriptionMessage(message)) continue;
    if (message.botSource && message.clientMsgId?.startsWith("gans_")) answeredRemoteRequests.add(message.botSource.requestId);
    const id = message.botSource ? `remote:${message.botSource.hostId}:${message.botSource.botId}` : message.authorId;
    if (visibleMembers.has(id)) add(id, messageEvidence(message, live));
  }

  const sessions = new Map(remoteMembers.filter(member => member.memberKey.startsWith("remote:")).map(member => [member.memberKey, member.sessionId]));
  for (const question of remoteQuestions) {
    if (question.conversationId !== conversationId || (requireLegacySessionMatch && question.sessionId !== sessions.get(question.memberKey)) || question.answeredAt || question.answerMessageId || answeredRemoteRequests.has(question.requestId)) continue;
    if (!messageIds.has(question.sourceMessageId)) continue;
    const base = { at: question.createdAt, active: remoteLive && !question.stoppedUnanswered && question.status !== "failed", messageId: question.sourceMessageId };
    if (question.stoppedUnanswered) add(question.memberKey, { ...base, state: "finished", label: t("已停止") });
    else if (question.status === "failed") add(question.memberKey, { ...base, state: "failed", label: t("发送失败") });
    else if (!remoteLive || question.status === "uncertain") add(question.memberKey, { ...base, state: "unknown", label: t("活动状态待确认") });
    else add(question.memberKey, { ...base, state: "waiting", label: question.status === "delivered" ? t("等待远端回复") : t("发送中") });
  }

  if (live && discussion?.conversationId === conversationId) {
    for (const step of discussion.steps) {
      const beganAt = step.startedAt ?? discussion.createdAt;
      const base = { at: beganAt, active: true, messageId: step.inputMessageId && messageIds.has(step.inputMessageId)
        ? step.inputMessageId : discussion.topicMessageId && messageIds.has(discussion.topicMessageId) ? discussion.topicMessageId : undefined };
      if (step.status === "running" && !["completed", "ended", "failed", "interrupted"].includes(discussion.status)) {
        add(step.botId, step.attention
          ? { ...base, state: "waiting", label: step.attention === "approval" ? t("等待审批") : t("等待回答") }
          : { ...base, state: "working", label: t("正在发言") });
      } else if (step.status === "queued" && discussion.status === "running" && step.round === discussion.round) {
        add(step.botId, { ...base, state: "waiting", label: t("等待发言") });
      } else if (step.status === "failed" || step.status === "interrupted") {
        add(step.botId, { ...base, active: false, state: "failed", label: step.status === "failed" ? t("运行失败") : t("运行已中断") });
      }
    }
  }

  return result;
}
