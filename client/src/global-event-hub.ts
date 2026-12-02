type GlobalTarget = Window | Document;

export type GlobalListenerOptions = {
  capture?: boolean;
  passive?: boolean;
  first?: boolean;
};

type Registration = {
  listener: EventListener;
  active: boolean;
  passive: boolean;
};

type ListenerGroup = {
  registrations: Registration[];
  nativeListener: EventListener;
  passive: boolean;
};

type Bucket = {
  registrations: Registration[];
  groups: ListenerGroup[];
  capture: boolean;
  dispatchDepth: number;
  pendingEvents: WeakRef<Event>[];
  pendingRefresh?: { run: () => void; timer: ReturnType<typeof setTimeout> };
};

const targetBuckets = new WeakMap<GlobalTarget, Map<string, Bucket>>();
const mediaPool = new Map<string, { mql: MediaQueryList; listeners: Set<() => void>; onChange: () => void }>();

function bucketKey(type: string, capture: boolean): string {
  return `${type}:${capture ? "1" : "0"}`;
}

function isDispatching(bucket: Bucket): boolean {
  return bucket.dispatchDepth > 0 || bucket.pendingEvents.some(ref => ref.deref()?.eventPhase);
}

function dispatchGroup(bucket: Bucket, group: ListenerGroup, event: Event): void {
  const snapshot = group.registrations;
  const lastGroup = bucket.groups.at(-1) === group;
  if (!lastGroup && bucket.pendingEvents.at(-1)?.deref() !== event) {
    // Trusted events can run microtasks between native callbacks. Track the
    // event until the last group, including across reentrant dispatches.
    bucket.pendingEvents = bucket.pendingEvents.filter(ref => ref.deref()?.eventPhase);
    bucket.pendingEvents.push(new WeakRef(event));
  }
  bucket.dispatchDepth++;
  let stoppedImmediately = false;
  const originalStop = event.stopImmediatePropagation;
  event.stopImmediatePropagation = () => {
    stoppedImmediately = true;
    originalStop.call(event);
  };
  try {
    for (const registration of snapshot) {
      if (stoppedImmediately) break;
      if (!registration.active) continue;
      try {
        registration.listener(event);
      } catch (error) {
        if (typeof reportError === "function") reportError(error);
      }
    }
  } finally {
    event.stopImmediatePropagation = originalStop;
    bucket.dispatchDepth--;
    if (lastGroup || stoppedImmediately) {
      const index = bucket.pendingEvents.findIndex(ref => ref.deref() === event);
      if (index !== -1) bucket.pendingEvents.splice(index, 1);
      if (bucket.pendingRefresh && !isDispatching(bucket)) bucket.pendingRefresh.run();
    }
  }
}

function refreshGroups(target: GlobalTarget, type: string, bucket: Bucket, buckets: Map<string, Bucket>, key: string): void {
  if (isDispatching(bucket)) {
    // Keep existing DOM callbacks attached through this event. Removed
    // registrations are already inactive. If a native listener outside the
    // hub stops propagation before our last group, refresh in a later task.
    if (!bucket.pendingRefresh) {
      const run = () => refreshGroups(target, type, bucket, buckets, key);
      bucket.pendingRefresh = { run, timer: setTimeout(run, 0) };
    }
    return;
  }
  if (bucket.pendingRefresh) {
    clearTimeout(bucket.pendingRefresh.timer);
    bucket.pendingRefresh = undefined;
  }

  const runs: Registration[][] = [];
  for (const registration of bucket.registrations) {
    const previous = runs.at(-1);
    if (previous?.[0]?.passive === registration.passive) previous.push(registration);
    else runs.push([registration]);
  }
  let index = 0;
  // Leave listeners in place when their native options and order still fit.
  for (; index < runs.length && index < bucket.groups.length; index++) {
    const group = bucket.groups[index]!, registrations = runs[index]!;
    if (group.passive !== registrations[0]!.passive) break;
    group.registrations = registrations;
  }
  for (const group of bucket.groups.splice(index)) {
    target.removeEventListener(type, group.nativeListener, { capture: bucket.capture });
  }
  for (const registrations of runs.slice(index)) {
    const group: ListenerGroup = {
      registrations,
      passive: registrations[0]!.passive,
      nativeListener: (event) => dispatchGroup(bucket, group, event),
    };
    bucket.groups.push(group);
    target.addEventListener(type, group.nativeListener, { capture: bucket.capture, passive: group.passive });
  }
  if (!bucket.registrations.length && buckets.get(key) === bucket) buckets.delete(key);
}

/**
 * Pool adjacent subscribers with the same capture/passive settings. Separate
 * native callbacks give mixed buckets the browser's passive semantics while
 * preserving registration order and stopImmediatePropagation.
 */
export function addGlobalListener<K extends keyof WindowEventMap>(
  target: Window,
  type: K,
  listener: (event: WindowEventMap[K]) => void,
  options?: GlobalListenerOptions,
): () => void;
export function addGlobalListener<K extends keyof DocumentEventMap>(
  target: Document,
  type: K,
  listener: (event: DocumentEventMap[K]) => void,
  options?: GlobalListenerOptions,
): () => void;
export function addGlobalListener(
  target: GlobalTarget,
  type: string,
  listener: EventListener,
  options?: GlobalListenerOptions,
): () => void;
export function addGlobalListener(
  target: GlobalTarget,
  type: string,
  listener: EventListener,
  options: GlobalListenerOptions = {},
): () => void {
  const capture = !!options.capture;
  const passive = options.passive === true;
  let buckets = targetBuckets.get(target);
  if (!buckets) {
    buckets = new Map();
    targetBuckets.set(target, buckets);
  }
  const key = bucketKey(type, capture);
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { registrations: [], groups: [], capture, dispatchDepth: 0, pendingEvents: [] };
    buckets.set(key, bucket);
  }

  const registration: Registration = { listener, active: true, passive };
  if (options.first) bucket.registrations.unshift(registration);
  else bucket.registrations.push(registration);
  refreshGroups(target, type, bucket, buckets, key);

  const registeredBucket = bucket, targetGroupMap = buckets;
  return () => {
    if (!registration.active) return;
    registration.active = false;
    const index = registeredBucket.registrations.indexOf(registration);
    registeredBucket.registrations.splice(index, 1);
    refreshGroups(target, type, registeredBucket, targetGroupMap, key);
  };
}

/** Share one MediaQueryList listener per query string across mounted components. */
export function subscribeMediaQuery(query: string, listener: () => void): () => void {
  let entry = mediaPool.get(query);
  if (!entry) {
    const mql = matchMedia(query);
    const listeners = new Set<() => void>();
    const onChange = () => {
      for (const notify of [...listeners]) notify();
    };
    mql.addEventListener("change", onChange);
    entry = { mql, listeners, onChange };
    mediaPool.set(query, entry);
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (!entry.listeners.size) {
      entry.mql.removeEventListener("change", entry.onChange);
      mediaPool.delete(query);
    }
  };
}

export function getGlobalListenerStats(target: GlobalTarget): { nativeCount: number; subscriberCount: number; byKey: Record<string, number> } {
  const buckets = targetBuckets.get(target);
  if (!buckets) return { nativeCount: 0, subscriberCount: 0, byKey: {} };
  const byKey: Record<string, number> = {};
  let subscriberCount = 0, nativeCount = 0;
  for (const [key, bucket] of buckets.entries()) {
    byKey[key] = bucket.registrations.length;
    subscriberCount += bucket.registrations.length;
    nativeCount += bucket.groups.length;
  }
  return { nativeCount, subscriberCount, byKey };
}
