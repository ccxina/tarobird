import { answerFollowup } from "./answer-followup.js";
import { blocksText, type Block, type CardElement, type Message } from "./index.js";
import { pendingCardActionKind } from "./message-clear.js";
import { anyRun, isRunActive, nativeRun } from "./run.js";
import { hasTeamworkOwnerConfirmationMarker, isSideEffectConfirmationCard } from "./teamwork-question.js";

type Card = Extract<Block, { type: "card" }>;
type Reply = Pick<Message, "id" | "replyTo" | "blocks"> & { status: string };

function someEnabledElement(elements: CardElement[], matches: (element: CardElement) => boolean): boolean {
  return elements.some(element => !element.disabled && (matches(element) || someEnabledElement(element.children ?? [], matches)));
}

/** Only Team work considers marked compatibility buttons to be blocking. */
export function isTeamworkConfirmationCard(card: Card): boolean {
  if (card.extra?.teamworkConfirmation === true) return true;
  if (pendingCardActionKind([card]) === "question") {
    if (hasTeamworkOwnerConfirmationMarker(card.title ?? "")) return true;
    return someEnabledElement(card.elements, element => element.type === "form" &&
      isSideEffectConfirmationCard({ title: card.title, questions: (element.extra?.tarocub_questions as { questions?: unknown } | undefined)?.questions }));
  }
  const marked = hasTeamworkOwnerConfirmationMarker(card.title ?? "") ||
    card.elements.some(element => element.type === "markdown" && hasTeamworkOwnerConfirmationMarker(element.text ?? ""));
  return marked && hasEnabledChoice(card);
}

function hasEnabledChoice(card: Card): boolean {
  return someEnabledElement(card.elements, element => {
    const value = element.value;
    return element.type === "button" && !!element.actionId && !element.url && !!value && typeof value === "object" &&
      !Array.isArray(value) && value.cctb_lark === "choice" && typeof value.conversationKey === "string";
  });
}

export function hasPendingTeamworkConfirmation(card: Card): boolean {
  return isTeamworkConfirmationCard(card) && (pendingCardActionKind([card]) === "question" || hasEnabledChoice(card));
}

export function hasPendingTeamworkCard(blocks: readonly Block[]): boolean {
  return !!pendingCardActionKind(blocks) || blocks.some(block => block.type === "card" && hasPendingTeamworkConfirmation(block));
}

export function pendingTeamworkConfirmation(replies: readonly Reply[]) {
  for (const reply of replies) {
    if (reply.status === "error" || reply.status === "deleted") continue;
    const card = reply.blocks.find((block): block is Card => block.type === "card" && hasPendingTeamworkConfirmation(block));
    if (!card) continue;
    const title = card.title?.trim().slice(0, 180);
    const detail = blocksText([card]).replace(title ?? "", "").trim().slice(0, 320);
    return { messageId: reply.id, ...(title ? { title } : {}), ...(detail ? { detail } : {}) };
  }
}

type ConfirmationResult<T> = { state: "ordinary" | "awaiting" | "failed" }
  | { state: "pending"; approval: NonNullable<ReturnType<typeof pendingTeamworkConfirmation>> }
  | { state: "ready"; replies: T[] };

function isActive(reply: Reply): boolean {
  return reply.status === "pending" || reply.status === "streaming" || reply.blocks.some(block => {
    const run = block.type === "card" ? anyRun(block) : undefined;
    return !!run && isRunActive(run.phase);
  });
}

export function teamworkConfirmationSources(blocks: readonly Block[]): string[] {
  return blocks.flatMap(block => block.type === "card" && Array.isArray(block.extra?.teamworkConfirmedBy)
    ? block.extra.teamworkConfirmedBy.filter((id): id is string => typeof id === "string") : []);
}

/** Only the completed continuation can name sibling files from its final delivery. */
export function teamworkConfirmedFiles(blocks: readonly Block[]): string[] {
  return blocks.flatMap(block => {
    if (block.type !== "card" || !Array.isArray(block.extra?.teamworkConfirmedBy) ||
      !block.extra.teamworkConfirmedBy.length || nativeRun(block)?.phase !== "done") return [];
    const segment = block.extra.nativeRunSegment;
    if (!segment || typeof segment !== "object" || Array.isArray(segment) || !Array.isArray(segment.fileMessageIds)) return [];
    return segment.fileMessageIds.filter((id): id is string => typeof id === "string");
  });
}

function confirmedBy(reply: Reply, id: string): boolean {
  return teamworkConfirmationSources(reply.blocks).includes(id);
}

function hasSuccessfulRun(reply: Reply): boolean {
  return reply.status === "complete" && reply.blocks.some(block => {
    const run = block.type === "card" ? nativeRun(block) : undefined;
    return run?.phase === "done" && run.endedAt !== undefined;
  });
}

const closedTitles = new Set([
  "选择已超时", "Choice timed out", "選択がタイムアウトしました",
  "选择已取消", "Choice cancelled", "選択がキャンセルされました",
  "问题已失效", "Question inactive", "質問は無効です",
]);

/** Only replies bound to an answer action or to the exact card can supersede
 * the output of the turn that asked for confirmation. Missing evidence keeps
 * the handoff closed, including when an older Host only returns a receipt. */
export function resolveTeamworkConfirmation<T extends Reply>(
  replies: readonly T[],
  repliesTo: (messageId: string) => readonly T[],
  observed?: Set<string>,
  visited = new Set<string>(),
): ConfirmationResult<T> {
  const candidates = replies.filter(reply => {
    const confirmation = reply.blocks.some(block => block.type === "card" && isTeamworkConfirmationCard(block));
    if (confirmation) observed?.add(reply.id);
    return confirmation || observed?.has(reply.id);
  });
  if (!candidates.length) return { state: observed?.size ? "awaiting" : "ordinary" };
  const candidateIds = new Set(candidates.map(reply => reply.id));
  const gates = candidates.filter(reply => !reply.blocks.some(block => {
    const replacement = block.type === "card" ? block.extra?.teamworkConfirmationReplacedBy : undefined;
    return typeof replacement === "string" && replacement !== reply.id && candidateIds.has(replacement);
  }));
  if (!gates.length || gates.some(reply => visited.has(reply.id))) return { state: "awaiting" };
  for (const gate of gates) visited.add(gate.id);

  const approval = pendingTeamworkConfirmation(gates);
  if (approval) return { state: "pending", approval };

  const receipts = gates.flatMap(reply => reply.blocks.filter((block): block is Card => block.type === "card"));
  const followups = receipts.flatMap(card => answerFollowup(card)?.phase ?? []);
  if (gates.some(reply => reply.status === "error" || reply.status === "deleted") ||
    receipts.some(card => closedTitles.has(card.summary?.trim() ?? "")) ||
    followups.some(phase => ["interrupted", "failed", "skipped", "blocked"].includes(phase))) return { state: "failed" };

  const resumed = replies.filter(reply => gates.every(gate => confirmedBy(reply, gate.id)));
  if (resumed.length && !resumed.some(isActive) && resumed.some(hasSuccessfulRun)) {
    const complete = resumed.filter(reply => reply.status === "complete");
    const files = new Set(complete.flatMap(reply => teamworkConfirmedFiles(reply.blocks)));
    if (files.size) {
      // A client can observe the terminal card before its sibling messages.
      // Never finish early or substitute a pre-confirmation draft.
      const siblings = replies.filter(reply => files.has(reply.id) && reply.status === "complete");
      if (siblings.length !== files.size) return { state: "awaiting" };
      return { state: "ready", replies: [...siblings, ...complete] };
    }
    return { state: "ready", replies: complete };
  }

  // Separately queued continuations are rooted at the answered card, and may
  // themselves ask for confirmation. Sibling cards must all be accounted for.
  if (gates.length !== 1) return { state: "awaiting" };
  const children = repliesTo(gates[0]!.id);
  if (children.length) {
    const next = resolveTeamworkConfirmation(children, repliesTo, undefined, visited);
    if (next.state !== "ordinary") return next;
  }
  if (!children.length || children.some(isActive)) return { state: "awaiting" };
  if (children.some(reply => reply.status === "error" || reply.blocks.some(block => {
    const run = block.type === "card" ? anyRun(block) : undefined;
    return !!run && !isRunActive(run.phase) && run.phase !== "done";
  }))) return { state: "failed" };
  if (followups.includes("finished") || !followups.length && children.some(reply => hasSuccessfulRun(reply) && confirmedBy(reply, gates[0]!.id))) {
    return { state: "ready", replies: children.filter(reply => reply.status === "complete") };
  }
  return { state: "awaiting" };
}
