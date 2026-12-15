import { TEAMWORK_MAX_NODES, type TeamworkRun, type TeamworkWorkflow } from "../../../src/client-protocol/teamwork.js";
import { teamworkSidebarStatus } from "./sidebar-status.js";

const DAY = 24 * 60 * 60 * 1_000;
const prefix = "tarobird:teamwork-reminders:";
const changed = "tarobird:teamwork-reminders-changed";
const keyFor = (scope: string, workflow: string) => prefix + JSON.stringify([scope, workflow]);
// Entries contain opaque occurrence IDs and expiry times only. Zero means read.
// A page-local fallback keeps the sidebar usable with browser storage disabled.
const fallback = new Map<string, Map<string, number>>();
// Rendering a busy inbox can revisit the same workflows on every message.
const parsed = new Map<string, { raw: string; entries: Map<string, number> }>();

function load(key: string): Map<string, number> {
  const cached = fallback.get(key);
  if (cached) return cached;
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const hit = parsed.get(key);
      if (hit?.raw === raw) return hit.entries;
      const data: unknown = JSON.parse(raw);
      if (Array.isArray(data)) {
        const entries = new Map<string, number>(data.filter(pair =>
          Array.isArray(pair) && typeof pair[0] === "string" && Number.isSafeInteger(pair[1]) && pair[1] >= 0));
        if (parsed.size >= 256) parsed.clear();
        parsed.set(key, { raw, entries });
        return entries;
      }
    }
  } catch { /* Unavailable or invalid local state starts unread. */ }
  return new Map();
}

export function sidebarReminders(
  scope: string, workflow: Pick<TeamworkWorkflow, "id" | "nodes">, run: TeamworkRun | undefined, now = Date.now(),
  completionDuration = DAY,
) {
  const key = keyFor(scope, workflow.id);
  let saved: Map<string, number> | undefined;
  const entries = new Map<string, number>();
  let nextExpiry = Infinity;
  let needsClock = false;
  const status = teamworkSidebarStatus(workflow.nodes, run, (id, endedAt) => {
    saved ??= load(key);
    const previous = saved.get(id);
    // A question may arrive days after a long-running workflow began.
    const expiry = previous ?? Math.min(now, endedAt ?? now) + DAY;
    // Short-lived completion marks share the original occurrence clock and read
    // receipts. Polls, remounts and opening another window must not restart it.
    const visibleUntil = run?.status === "completed" ? expiry - DAY + completionDuration : expiry;
    if (visibleUntil <= now) return false;
    if (previous === undefined && (endedAt === undefined || endedAt > now)) needsClock = true;
    entries.set(id, expiry);
    nextExpiry = Math.min(nextExpiry, visibleUntil);
    return true;
  });
  return { key, status, entries, nextExpiry, needsClock };
}

export function rememberReminders(reminders: ReturnType<typeof sidebarReminders>, read = false) {
  const { key, entries, needsClock } = reminders;
  if (!entries.size || (!read && !needsClock)) return;
  const saved = new Map(load(key));
  let dirty = false;
  for (const [id, expiry] of entries) {
    const existing = saved.get(id);
    // An older render or another window must never undo a read or extend the deadline.
    const value = read ? 0 : Math.min(existing ?? expiry, expiry);
    if (existing === value) continue;
    saved.delete(id);
    saved.set(id, value);
    dirty = true;
  }
  if (!dirty) return;
  const recent = new Map([...saved].slice(-TEAMWORK_MAX_NODES * 2));
  try {
    localStorage.setItem(key, JSON.stringify([...recent]));
    fallback.delete(key);
  } catch { fallback.set(key, recent); }
  if (read) window.dispatchEvent(new window.Event(changed));
}

export function forgetSidebarReminders(scope: string, id: string) {
  const key = keyFor(scope, id);
  fallback.delete(key);
  parsed.delete(key);
  try { localStorage.removeItem(key); } catch { /* Best effort. */ }
}

export function subscribeReminderChanges(refresh: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(prefix)) refresh();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(changed, refresh);
  window.addEventListener("focus", refresh);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(changed, refresh);
    window.removeEventListener("focus", refresh);
  };
}
