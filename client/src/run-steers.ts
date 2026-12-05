import { runSteerMarksSchema, type RunSteerMark } from "../../src/client-protocol/run-steer-marks.js";
import { isRunActive, nativeRun, RUN_DELIVERY_ANSWER_ELEMENT, type RunSummary } from "../../src/client-protocol/run.js";
import type { Block, CardElement, Message } from "../../src/client-protocol/index.js";

type SteeringBlock = Extract<Block, { type: "steering" }>;

type CardBlock = Extract<Block, { type: "card" }>;

function steerControl(message: Message): SteeringBlock | undefined {
  if (message.authorType !== "user" || message.status === "deleted" || message.botSource || message.forwardedFrom || message.groupDiscussion) return;
  return message.blocks.find((block): block is SteeringBlock => block.type === "steering");
}

function readMarks(block: CardBlock): RunSteerMark[] {
  if (!block.extra?.runSteerMarks) return [];
  const marks = runSteerMarksSchema.safeParse(block.extra.runSteerMarks);
  return marks.success ? marks.data : [];
}

function matchesInput(mark: RunSteerMark, message: Message, control: SteeringBlock): boolean {
  return mark.requestId === message.clientMsgId && (!mark.userId || mark.userId === message.authorId) && (!mark.targetId || mark.targetId === control.targetId);
}

export type RunSteerFold = {
  /** Messages still shown as their own timeline rows. */
  messages: Message[];
  /** Reply card id → the owner's steers shown inside it, oldest first. */
  byCard: Map<string, Message[]>;
  /** Steer id → the reply card that shows it, for focus and scrolling. */
  anchors: Map<string, string>;
};

/**
 * A view over the original records: an owner's steer that a running turn took
 * is shown inside that turn's reply card, where it was sent, instead of as a
 * separate message after the still-growing reply. Nothing is rewritten; a
 * steer without a recorded turn, or whose reply card is not loaded, keeps its
 * own row.
 */
export function foldRunSteers(messages: Message[], enabled = true): RunSteerFold {
  if (!enabled) return { messages, byCard: new Map(), anchors: new Map() };
  const cards = new Map<string, { message: Message; marks: RunSteerMark[] }[]>();
  const exact = new Map<string, Message | null>();
  for (const message of messages) {
    if (message.authorType !== "bot" || message.status === "deleted" || !message.replyTo || message.forwardedFrom || message.botSource) continue;
    const block = message.blocks.find((b): b is CardBlock => b.type === "card" && !!b.extra?.nativeRun && b.extra.scopedRun === undefined && !!nativeRun(b));
    if (!block) continue;
    const marks = readMarks(block);
    const key = JSON.stringify([message.conversationId, message.authorId, message.replyTo]);
    const card = { message, marks };
    const list = cards.get(key);
    if (list) list.push(card); else cards.set(key, [card]);
    for (const mark of marks) {
      if (!mark.userId || !mark.targetId) continue;
      const input = JSON.stringify([message.conversationId, message.authorId, mark.userId, mark.targetId, mark.requestId]);
      if (!exact.has(input)) exact.set(input, message);
      else if (exact.get(input)?.id !== message.id) exact.set(input, null);
    }
  }
  const byCard = new Map<string, Message[]>(), anchors = new Map<string, string>();
  if (cards.size) for (const message of messages) {
    const control = steerControl(message);
    if (!control || control.outcome === "rejected" || control.sourceMessageId === message.id) continue;
    let card: Message | undefined;
    if (control.outcome === "accepted" && control.sourceMessageId) {
      const replies = cards.get(JSON.stringify([message.conversationId, control.botId, control.sourceMessageId]));
      if (!replies) continue;
      // Older hosts only marked the request ID. Use those marks exclusively
      // inside the turn already identified by its accepted receipt.
      card = replies.find(reply => reply.marks.some(mark => matchesInput(mark, message, control)))?.message;
      if (!card) for (const reply of replies) if (reply.message.createdAt <= message.createdAt) card = reply.message;
    } else {
      // A gateway reply can time out after the engine has already taken the
      // input. Require both a durable engine receipt and a unique full identity.
      const taken = control.application?.status === "applied" || control.application?.status === "absorbed"
        || control.nativeInput?.state === "dequeued" || control.nativeInput?.state === "received";
      if (!taken || !message.clientMsgId) continue;
      const marked = exact.get(JSON.stringify([message.conversationId, control.botId, message.authorId, control.targetId, message.clientMsgId]));
      if (marked && (!control.sourceMessageId || control.sourceMessageId === marked.replyTo)) card = marked;
    }
    if (!card) continue;
    const list = byCard.get(card.id);
    if (list) list.push(message); else byCard.set(card.id, [message]);
    anchors.set(message.id, card.id);
  }
  if (!anchors.size) return { messages, byCard, anchors };
  return { messages: messages.filter(message => !anchors.has(message.id)), byCard, anchors };
}

export type RunSteerPlacement = {
  /** Above the reply text. */
  top: Message[];
  /** Before the reply text element at this position in the rendered prose. */
  before: Map<number, Message[]>;
  /** After all reply text. */
  tail: Message[];
};

/** Put steers above a final answer, or among retained paragraphs using the
 * same streamed text indices they had before the run stopped or recovered. */
export function placeRunSteers(
  steers: readonly Message[],
  block: Extract<Block, { type: "card" }>,
  phase: RunSummary["phase"],
  prose: readonly Pick<CardElement, "id" | "name">[],
): RunSteerPlacement {
  const placement: RunSteerPlacement = { top: [], before: new Map(), tail: [] };
  const finalAnswer = phase === "done" || phase === "delivering" || prose.some(entry => entry.name === RUN_DELIVERY_ANSWER_ELEMENT);
  const texts = prose.flatMap(({ id }, index) => {
    const ordinal = /^md_(\d+)$/.exec(id ?? "")?.[1];
    return ordinal === undefined ? [] : [{ index, ordinal: Number(ordinal) }];
  });
  if (finalAnswer || (!texts.length && !isRunActive(phase))) {
    placement.top.push(...steers);
    return placement;
  }
  const marks = new Map<string, number>();
  const raw = block.extra?.runSteerMarks;
  if (Array.isArray(raw)) for (const mark of raw) {
    if (mark && typeof mark === "object" && !Array.isArray(mark) && typeof mark.requestId === "string" && typeof mark.beforeText === "number") marks.set(mark.requestId, mark.beforeText);
  }
  // A trailing warning can be part of the prose. Keep it after the last
  // steer instead of inserting the steer below a warning added at shutdown.
  const last = texts.at(-1);
  const afterText = last ? last.index + 1 : prose.length;
  for (const steer of steers) {
    const at = steer.clientMsgId ? marks.get(steer.clientMsgId) : undefined;
    const index = (at === undefined ? undefined : texts.find(text => text.ordinal >= at)?.index) ?? afterText;
    if (index >= prose.length) { placement.tail.push(steer); continue; }
    const list = placement.before.get(index);
    if (list) list.push(steer); else placement.before.set(index, [steer]);
  }
  return placement;
}
