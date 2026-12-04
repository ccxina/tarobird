import { createContext, useSyncExternalStore } from "react";
import { observeElementRect, type Virtualizer } from "@tanstack/react-virtual";

/** Default rows read at 760px. A reply can only be widened while its actual
 * main chat pane offers this much real extra room beyond that. */
export const REPLY_READING_WIDTH = 760;
export const REPLY_WIDTH_ROOM = REPLY_READING_WIDTH + 96;

// View state only: which replies this window has widened. It outlives row
// virtualization and conversation switches, and ends with the App. It is never
// written to the message, the Host or saved preferences.
const LIMIT = 512;
const widened = new Set<string>(), listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** One reply as this paired device sees it on one host. */
export const replyWidthKey = (host: string | undefined, device: string | undefined, conversationId: string, messageId: string) => JSON.stringify([host ?? "", device ?? "", conversationId, messageId]);
export const isReplyWide = (key: string) => widened.has(key);
export function setReplyWide(key: string, wide: boolean): void {
  if (wide === widened.has(key)) return;
  if (wide) { widened.add(key); while (widened.size > LIMIT) widened.delete(widened.values().next().value!); }
  else widened.delete(key);
  for (const listener of [...listeners]) listener();
}
export function useReplyWide(key: string | undefined): boolean {
  return useSyncExternalStore(subscribe, () => key !== undefined && widened.has(key));
}

/** Measure the usable content width inside a chat scroll container, excluding
 * horizontal padding and any classic scrollbar gutter. */
export function replyWidthAvailableWidth(rectWidth: number, clientWidth: number, paddingLeft: number, paddingRight: number): number {
  const outer = Number.isFinite(rectWidth) ? rectWidth : 0;
  const inner = Number.isFinite(clientWidth) && clientWidth > 0 ? Math.min(outer, clientWidth) : outer;
  const left = Number.isFinite(paddingLeft) ? paddingLeft : 0;
  const right = Number.isFinite(paddingRight) ? paddingRight : 0;
  return Math.max(0, inner - left - right);
}

/** Whether the actual chat pane offers enough extra room beyond the reading
 * width for widening a reply to have a visible effect. */
export function hasReplyWidthRoom(availableWidth: number): boolean {
  return Number.isFinite(availableWidth) && availableWidth >= REPLY_WIDTH_ROOM;
}

/** Eligibility depends on the actual main chat pane width (never an ADHD pane),
 * regardless of whether the device is a desktop, iPad or large touchscreen. */
export function canOfferReplyWidth(pane: boolean, availableWidth: number): boolean {
  return !pane && hasReplyWidthRoom(availableWidth);
}

/** Provided by the main message list only. `measure` hands a row's new height
 * to the virtual list once its new width has been committed. */
export type ReplyWidth = { measure(row: Element | null | undefined): void };
export const ReplyWidthContext = createContext<ReplyWidth | undefined>(undefined);

/** The message list already observes its viewport size. Publish from that same
 * observer whether replies have room to widen, as an attribute for CSS: an
 * ancestor size container would change what `cqw` means inside message tables. */
export function observeReplyWidthRoom(instance: Virtualizer<HTMLDivElement, HTMLElement>, callback: (rect: { width: number; height: number }) => void): void | (() => void) {
  const node = instance.scrollElement;
  const stop = observeElementRect(instance, rect => {
    if (node) {
      const style = getComputedStyle(node);
      const available = replyWidthAvailableWidth(rect.width, node.clientWidth, parseFloat(style.paddingLeft) || 0, parseFloat(style.paddingRight) || 0);
      node.toggleAttribute("data-reply-width-room", hasReplyWidthRoom(available));
    }
    callback(rect);
  });
  return () => { stop?.(); node?.removeAttribute("data-reply-width-room"); };
}
