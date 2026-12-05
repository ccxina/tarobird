import { nativeRun } from "../../src/client-protocol/run.js";
import type { Block, Message } from "../../src/client-protocol/index.js";

type SteeringBlock = Extract<Block, { type: "steering" }>;

/** The turn an owner's steer went into, when it is still part of that turn.
 * Only the Hub's record of the turn that took it counts; never a guess by time. */
function steerTurn(message: Message): { block: SteeringBlock; sourceMessageId: string } | undefined {
  if (message.authorType !== "user" || message.status === "deleted" || message.botSource || message.forwardedFrom || message.groupDiscussion) return undefined;
  const block = message.blocks.find((candidate): candidate is SteeringBlock => candidate.type === "steering");
  if (!block || block.outcome !== "accepted" || !block.sourceMessageId || block.sourceMessageId === message.id) return undefined;
  // A later withdrawal or drop stays in the same place, in sending order, and
  // its own receipt says so: the turn's inputs read in the order they were sent.
  return { block, sourceMessageId: block.sourceMessageId };
}

/** A Bot's foreground reply card of a turn (not a background or sub-agent record). */
function isRunReply(message: Message): boolean {
  return message.authorType === "bot" && message.status !== "deleted" && !message.forwardedFrom && !message.botSource && !!message.replyTo
    && message.blocks.some(block => block.type === "card" && block.extra?.nativeRun !== undefined && block.extra.scopedRun === undefined && !!nativeRun(block));
}

/** Steer request ids the host recorded as taken while this reply card was the live one. */
function markedSteers(message: Message): string[] {
  const ids: string[] = [];
  for (const block of message.blocks) {
    const marks = block.type === "card" ? block.extra?.runSteerMarks : undefined;
    if (Array.isArray(marks)) for (const mark of marks) {
      if (mark && typeof mark === "object" && !Array.isArray(mark) && typeof mark.requestId === "string") ids.push(mark.requestId);
    }
  }
  return ids;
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
  const cards = new Map<string, Message[]>();
  for (const message of messages) {
    if (!isRunReply(message)) continue;
    const key = `${message.authorId}\u0000${message.replyTo}`;
    const list = cards.get(key);
    if (list) list.push(message); else cards.set(key, [message]);
  }
  const byCard = new Map<string, Message[]>(), anchors = new Map<string, string>();
  if (cards.size) for (const message of messages) {
    const turn = steerTurn(message);
    if (!turn) continue;
    const replies = cards.get(`${turn.block.botId}\u0000${turn.sourceMessageId}`);
    if (!replies?.length) continue;
    // A turn can have more than one reply card (an answered question card
    // continues below it). The host records which card was live when it took
    // the steer; without that record, the one current when it was sent.
    let card = message.clientMsgId ? replies.find(reply => markedSteers(reply).includes(message.clientMsgId!)) : undefined;
    if (!card) {
      for (const reply of replies) if (reply.createdAt <= message.createdAt) card = reply;
      if (!card) continue;
    }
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
  /** Before the reply text element with this id. */
  before: Map<string, Message[]>;
  /** After all reply text. */
  tail: Message[];
};

/**
 * Where each steer goes among the reply's text elements. A finished reply
 * shows only its final answer, which came after every steer: all go above it.
 * A live reply shows each paragraph streamed so far; the host recorded how
 * many came before each steer (extra.runSteerMarks). A steer not recorded yet
 * is the newest input, so it goes after everything shown.
 */
export function placeRunSteers(steers: readonly Message[], block: Extract<Block, { type: "card" }>, active: boolean, proseIds: readonly (string | undefined)[]): RunSteerPlacement {
  const placement: RunSteerPlacement = { top: [], before: new Map(), tail: [] };
  if (!active) { placement.top.push(...steers); return placement; }
  const marks = new Map<string, number>();
  const raw = block.extra?.runSteerMarks;
  if (Array.isArray(raw)) for (const mark of raw) {
    if (mark && typeof mark === "object" && !Array.isArray(mark) && typeof mark.requestId === "string" && typeof mark.beforeText === "number") marks.set(mark.requestId, mark.beforeText);
  }
  const texts = proseIds.flatMap(id => { const index = /^md_(\d+)$/.exec(id ?? "")?.[1]; return index === undefined ? [] : [{ id: id!, index: Number(index) }]; });
  for (const steer of steers) {
    const at = steer.clientMsgId ? marks.get(steer.clientMsgId) : undefined;
    const next = at === undefined ? undefined : texts.find(text => text.index >= at);
    if (!next) { placement.tail.push(steer); continue; }
    const list = placement.before.get(next.id);
    if (list) list.push(steer); else placement.before.set(next.id, [steer]);
  }
  return placement;
}
