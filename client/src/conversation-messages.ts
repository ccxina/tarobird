import { useCallback, useEffect, useRef, useState } from "react";
import type { Message } from "../../src/client-protocol/index.js";
import type { HubConnection } from "./connection.js";
import { messageHistoryLineage } from "./message-lru-cache.js";
import { markSendTimingHistoryRead } from "./send-timing.js";

const emptyMessages: Message[] = [];
const emptyDeletedClientMsgIds: ReadonlySet<string> = new Set();
type FilteredHistory = { visible: Message[]; deletedClientMsgIds: ReadonlySet<string> };
type View = { connection: HubConnection; conversationId: string; lineage?: string; messages: Message[]; deletedClientMsgIds: ReadonlySet<string>; failed: boolean; readRevision: number };
// Leave decoding room between reads, but a stalled read must not impose an
// equally long second wait after storage has recovered.
export const MIN_HISTORY_READ_GAP_MS = 80;
export const MAX_HISTORY_READ_GAP_MS = 1000;

const filteredHistoryCache = new WeakMap<readonly Message[], FilteredHistory>();
const lastReadRevisions = new WeakMap<HubConnection, Map<string, number>>();
const MAX_REVISION_TRACKED = 32;

function filterRawHistory(raw: readonly Message[]): FilteredHistory {
  let filtered = filteredHistoryCache.get(raw);
  if (!filtered) {
    const visible: Message[] = [];
    let deletedClientMsgIds: Set<string> | undefined;
    for (const message of raw) {
      if (message.status === "deleted") {
        if (message.clientMsgId) (deletedClientMsgIds ??= new Set()).add(message.clientMsgId);
      } else {
        visible.push(message);
      }
    }
    filtered = { visible, deletedClientMsgIds: deletedClientMsgIds ?? emptyDeletedClientMsgIds };
    filteredHistoryCache.set(raw, filtered);
  }
  return filtered;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function peekCachedMessages(connection: HubConnection, conversationId: string): readonly Message[] | undefined {
  return (connection.cache as { peekMessages?: (id: string) => readonly Message[] | undefined }).peekMessages?.(conversationId);
}

function immediateRevision(connection: HubConnection, conversationId: string): number {
  return (connection as { conversationImmediateRevision?: (id: string) => number }).conversationImmediateRevision?.(conversationId) ?? 0;
}

function rememberReadRevision(connection: HubConnection, conversationId: string, revision: number): void {
  let map = lastReadRevisions.get(connection);
  if (!map) {
    map = new Map();
    lastReadRevisions.set(connection, map);
  }
  map.delete(conversationId);
  map.set(conversationId, revision);
  while (map.size > MAX_REVISION_TRACKED) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Within one lineage, keep the previous object for a message whose version
 * and status are unchanged, so memoised rows only render changes.
 * Returns `previous` itself when nothing changed. */
export function shareMessages(previous: readonly Message[], next: Message[]): Message[] {
  if (previous === next || !previous.length || !next.length) return next;
  let known: Map<string, Message> | undefined;
  let shared: Message[] | undefined;
  for (let index = 0; index < next.length; index++) {
    const message = next[index]!;
    const atPosition = previous[index];
    // Streaming normally updates an existing row in place. Build the ID
    // lookup only after the first insertion, removal or reorder.
    const prior = atPosition?.id === message.id ? atPosition
      : (known ??= new Map(previous.map(item => [item.id, item]))).get(message.id);
    const kept = prior && prior.version === message.version && prior.status === message.status
      && prior.createdAt === message.createdAt && prior.blocks.length === message.blocks.length ? prior : message;
    if (!shared && kept !== atPosition) shared = previous.slice(0, index);
    shared?.push(kept);
  }
  if (shared) return shared;
  return previous.length === next.length ? previous as Message[] : previous.slice(0, next.length);
}

/** Coalesce updates and reuse the read slot when returning to a conversation. */
export function useConversationMessages(connection: HubConnection, conversationId: string, visible: boolean, scoped = false) {
  const [view, setView] = useState<View>();
  const pending = useRef(new WeakMap<HubConnection, Map<string, Promise<readonly Message[]>>>());
  const request = useRef<() => void>(() => {});
  const retry = useCallback(() => request.current(), []);
  useEffect(() => {
    if (!visible || !conversationId) return;
    let reads = pending.current.get(connection);
    if (!reads) { reads = new Map(); pending.current.set(connection, reads); }
    const inFlight = reads;
    let disposed = false, running = false, dirty = false, immediate = false, lastCost = 0;
    let lastEnd: number | undefined;
    let wake: (() => void) | undefined;
    let revision = scoped ? connection.conversationRevision(conversationId) : connection.state.cacheRevision;
    let urgentRevision = immediateRevision(connection, conversationId);
    const refresh = (explicit = false) => {
      if (disposed) return;
      dirty = true;
      if (explicit) { immediate = true; wake?.(); }
      if (running) return;
      running = true;
      void (async () => {
        do {
          // Leaving a view fences its result, but does not cancel the IDB read.
          // On return, wait for that slot and then read current data. Reusing the
          // old result could briefly roll back a previously rendered message.
          const previous = inFlight.get(conversationId);
          if (previous) await previous.catch(() => undefined);
          if (disposed) break;
          // The first read is immediate; later IDB reads leave the main thread
          // idle for a bounded duration based on cost. Authoritative in-memory
          // cache hits (zero IDB read) and urgent user-send arrivals skip the gap.
          const cachedInMemory = !immediate && Boolean(peekCachedMessages(connection, conversationId));
          const gap = Math.min(MAX_HISTORY_READ_GAP_MS, Math.max(MIN_HISTORY_READ_GAP_MS, lastCost));
          const wait = lastEnd !== undefined && !immediate && !cachedInMemory ? lastEnd + gap - performance.now() : 0;
          // The send timing probe reports the time spent in this wait, not the
          // planned one: an urgent revision or an explicit retry ends it early,
          // and a skipped wait counts as zero.
          let gapWaitedMs = 0;
          if (wait > 0) {
            const waitStarted = performance.now();
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, wait);
              wake = () => { clearTimeout(timer); resolve(); };
            });
            wake = undefined;
            gapWaitedMs = performance.now() - waitStarted;
            if (disposed) break;
          }
          immediate = false;
          dirty = false;
          let reading: Promise<readonly Message[]> | undefined;
          const started = performance.now();
          try {
            const readRevision = connection.state.cacheRevision;
            const snapshot = peekCachedMessages(connection, conversationId);
            // The cache replaces snapshots on mutation. Reading that immutable
            // snapshot lets the filter reuse work across views and revisions.
            reading = snapshot ? Promise.resolve(snapshot) : connection.cache.messages(conversationId);
            inFlight.set(conversationId, reading);
            const messages = await reading;
            const lineage = messageHistoryLineage(messages);
            rememberReadRevision(connection, conversationId, readRevision);
            // Publish each completed read so a continuous stream cannot starve
            // rendering. A revision received during it requests one fresh read.
            const { visible: visibleMessages, deletedClientMsgIds } = filterRawHistory(messages);
            if (!disposed) {
              const readEndAt = performance.now();
              markSendTimingHistoryRead(conversationId, visibleMessages, readEndAt, gapWaitedMs, readEndAt - started);
              setView(previous => {
                // Restore can reuse message IDs and versions for different content.
                const sameHistory = previous?.connection === connection && previous.conversationId === conversationId && previous.lineage === lineage;
                const shared = sameHistory ? shareMessages(previous.messages, visibleMessages) : visibleMessages;
                const sameDeleted = sameHistory && sameSet(previous.deletedClientMsgIds, deletedClientMsgIds);
                const sharedDeleted = sameDeleted ? previous.deletedClientMsgIds : deletedClientMsgIds;
                if (sameHistory && !previous.failed && previous.readRevision === readRevision && shared === previous.messages && sameDeleted) {
                  return previous;
                }
                return { connection, conversationId, lineage, failed: false, readRevision, messages: shared, deletedClientMsgIds: sharedDeleted };
              });
            }
          } catch {
            if (!disposed) setView(previous => {
              if (previous?.connection === connection && previous.conversationId === conversationId) return { ...previous, failed: true };
              return { connection, conversationId, messages: emptyMessages, deletedClientMsgIds: emptyDeletedClientMsgIds, readRevision: -1, failed: true };
            });
          } finally {
            if (reading && inFlight.get(conversationId) === reading) inFlight.delete(conversationId);
            lastEnd = performance.now(); lastCost = lastEnd - started;
          }
        } while (dirty && !disposed);
        running = false;
      })();
    };
    const onRevision = () => {
      const next = scoped ? connection.conversationRevision(conversationId) : connection.state.cacheRevision;
      const nextUrgent = immediateRevision(connection, conversationId);
      if (next === revision && nextUrgent === urgentRevision) return;
      const urgent = nextUrgent !== urgentRevision;
      revision = next;
      urgentRevision = nextUrgent;
      refresh(urgent);
    };
    const unsubscribe = scoped ? connection.subscribeConversationHistory(conversationId, onRevision) : connection.subscribe(onRevision);
    request.current = () => refresh(true);
    refresh();
    return () => { disposed = true; wake?.(); unsubscribe(); request.current = () => {}; };
  }, [connection, conversationId, visible, scoped]);
  // A hidden host retains its reading position, but another conversation must
  // never render the previous conversation's messages while its read is pending.
  let current = view?.connection === connection && view.conversationId === conversationId ? view : undefined;
  if (!current && visible && conversationId) {
    const peeked = peekCachedMessages(connection, conversationId);
    if (peeked) {
      const readRevision = lastReadRevisions.get(connection)?.get(conversationId) ?? connection.state.cacheRevision;
      const { visible: visibleMessages, deletedClientMsgIds } = filterRawHistory(peeked);
      current = { connection, conversationId, lineage: messageHistoryLineage(peeked), messages: visibleMessages, deletedClientMsgIds, failed: false, readRevision };
    }
  }
  return { readRevision: current?.readRevision ?? -1, messages: current?.messages ?? emptyMessages, deletedClientMsgIds: current?.deletedClientMsgIds ?? emptyDeletedClientMsgIds, failed: current?.failed ?? false, ready: !!current && !current.failed, retry };
}
