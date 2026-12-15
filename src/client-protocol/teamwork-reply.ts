import { answerFollowup } from "./answer-followup.js";
import { blocksText, type Block, type Message } from "./index.js";
import { hasPendingCardAction } from "./message-clear.js";
import { anyRun, isRunActive, nativeRun, runFinalAnswer } from "./run.js";
import { isTeamworkConfirmationCard, teamworkConfirmedFiles } from "./teamwork-confirmation.js";
import { isTeamworkAuditText } from "./teamwork-question.js";

type Reply = { status: string; blocks: Message["blocks"] };

const SUBMITTED_RECEIPT_SUMMARIES = new Set([
  "已提交", "Submitted", "送信済み",
  "已收到选择", "Choice received", "選択を受け付けました",
  "已收到继续请求", "Continue request received", "続行リクエストを受け付けました",
]);
const CLOSED_RECEIPT_SUMMARIES = new Set([
  "请填写新表单", "Please complete the new form", "新しいフォームに入力してください",
  "选择已超时", "Choice timed out", "選択がタイムアウトしました",
  "审批已超时", "Approval timed out", "承認がタイムアウトしました",
  "选择已取消", "Choice cancelled", "選択がキャンセルされました",
  "审批已取消", "Approval cancelled", "承認がキャンセルされました",
  "问题已失效", "Question inactive", "質問は無効です",
]);
const APPROVAL_CARD_HEADER_RE = /^\*\*(?:请求审批|Approval requested|承認リクエスト)\*\*/;

/** Detect Core interactive cards and post-action receipt cards (submitted AskUserQuestion,
 * resolved/closed approval cards, queue wait notices) so Team work never mistakes a
 * submission receipt for the Bot's final answer or hands it to downstream nodes. */
export function isTeamworkInteractionReceiptCard(block: Extract<Block, { type: "card" }>): boolean {
  if (hasPendingCardAction([block]) || isTeamworkConfirmationCard(block)) return true;
  if (answerFollowup(block)) return true;
  if (block.extra?.appQueue !== undefined) return true;
  const title = block.title?.trim() ?? "";
  const summary = block.summary?.trim() ?? "";
  if (summary && SUBMITTED_RECEIPT_SUMMARIES.has(summary) && title === `✅ ${summary}`) {
    return true;
  }
  if (summary && CLOSED_RECEIPT_SUMMARIES.has(summary) && (title === summary || title.endsWith(` ${summary}`))) {
    return true;
  }
  if (!title && summary.includes(" — ")) {
    const first = block.elements[0];
    if (first?.type === "markdown" && first.text && APPROVAL_CARD_HEADER_RE.test(first.text.trim())) {
      return true;
    }
  }
  return false;
}

export function teamworkReplyText(reply: Reply): string {
  if (reply.status !== "complete") return "";
  const body: Block[] = [];
  for (const block of reply.blocks) {
    if (block.type !== "card") {
      body.push(block);
      continue;
    }
    const answer = runFinalAnswer(block);
    if (answer) {
      body.push({ type: "text", text: answer });
    } else if (!anyRun(block) && !isTeamworkInteractionReceiptCard(block)) {
      body.push(block);
    }
  }
  const text = blocksText(body).trim();
  return isTeamworkAuditText(text) ? "" : text;
}

/** The canonical card is updated in place. A later standalone message may
 * have been sent during the same run and can sort after the answer card. */
export function teamworkFinalReply<T extends Reply>(replies: readonly T[]): { reply: T; text: string } | undefined {
  let latest: { reply: T; text: string } | undefined;
  for (let i = replies.length - 1; i >= 0; i--) {
    const reply = replies[i]!;
    const text = teamworkReplyText(reply);
    // For a file-only answer preserve the receipt-bearing card as the retry
    // anchor. A sibling filename is neither the answer nor proof of approval.
    if (reply.status === "complete" && teamworkConfirmedFiles(reply.blocks).length) return { reply, text };
    if (!text) continue;
    if (reply.blocks.some(block => block.type === "card" && !!runFinalAnswer(block))) return { reply, text };
    latest ??= { reply, text };
  }
  return latest;
}

export function teamworkReplyFailed(reply: Reply): boolean {
  if (reply.status === "error") return true;
  return reply.blocks.some(block => {
    const run = block.type === "card" ? nativeRun(block) : undefined;
    return !!run && !isRunActive(run.phase) && run.phase !== "done";
  });
}
