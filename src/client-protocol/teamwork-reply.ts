import { blocksText, type Block, type Message } from "./index.js";
import { anyRun, isRunActive, nativeRun, RUN_FINAL_ANSWER_ELEMENT } from "./run.js";
import { isTeamworkAuditText } from "./teamwork-question.js";

type Reply = { status: string; blocks: Message["blocks"] };

function runFinalAnswer(block: Extract<Block, { type: "card" }>): string | undefined {
  const run = anyRun(block);
  if (run && nativeRun(block)?.phase !== "done") return;
  return block.elements.find(element => element.type === "markdown" &&
    element.name === RUN_FINAL_ANSWER_ELEMENT)?.text?.trim();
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
    } else if (!anyRun(block)) {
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
