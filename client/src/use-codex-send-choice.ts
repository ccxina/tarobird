import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { HubConnection } from './connection.js';

type Status = { targetId?: string; idle?: boolean };
type Store = { queueTargets: Map<string, string>; listeners: Set<() => void> };
const stores = new WeakMap<HubConnection, Store>();

/** A newly confirmed task defaults to supplement. Keep the last choice when
 * polling is inconclusive so Send can still preflight against the same task. */
export function codexChoiceForStatus(previousTargetId: string | undefined, queueTargetId: string | undefined, status: Status) {
  if (status.idle) return undefined;
  const targetId = status.targetId ?? previousTargetId;
  return targetId ? { targetId, next: targetId === queueTargetId } : undefined;
}

export function useCodexSendChoice(connection: HubConnection, userId: string | undefined, conversationId: string, botId: string | undefined, status: Status) {
  let entry = stores.get(connection);
  if (!entry) { entry = { queueTargets: new Map(), listeners: new Set() }; stores.set(connection, entry); }
  const store = entry, key = JSON.stringify([userId, conversationId, botId]);
  const subscribe = useCallback((notify: () => void) => { store.listeners.add(notify); return () => { store.listeners.delete(notify); }; }, [store]);
  const snapshot = useCallback(() => store.queueTargets.get(key), [store, key]);
  const queuedTargetId = useSyncExternalStore(subscribe, snapshot);
  // Capability is observed by individual views. Only share the manual choice:
  // another pane's older poll cannot overwrite this pane's confirmed target.
  const [confirmed, setConfirmed] = useState<{ store: Store; key: string; targetId: string }>();
  const previousTargetId = confirmed?.store === store && confirmed.key === key ? confirmed.targetId : undefined;
  // Derive before effects: a new target must never render the old selection
  // for a frame. Send captures this target before any asynchronous work.
  const choice = codexChoiceForStatus(previousTargetId, queuedTargetId, status);
  const targetId = choice?.targetId;
  const clearQueue = useCallback((target: string) => {
    if (store.queueTargets.get(key) !== target) return;
    store.queueTargets.delete(key);
    for (const notify of store.listeners) notify();
  }, [store, key]);
  const choose = useCallback((next: boolean) => {
    if (!targetId) return;
    if (!next) { clearQueue(targetId); return; }
    if (store.queueTargets.get(key) === targetId) return;
    store.queueTargets.set(key, targetId);
    for (const notify of store.listeners) notify();
  }, [store, key, targetId, clearQueue]);
  useEffect(() => {
    if (status.idle && previousTargetId) clearQueue(previousTargetId);
    if (targetId !== previousTargetId) setConfirmed(targetId ? { store, key, targetId } : undefined);
  }, [store, key, status.idle, targetId, previousTargetId, clearQueue]);
  return { choice, choose };
}
