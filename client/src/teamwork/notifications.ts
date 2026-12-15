import type { TeamworkNode, TeamworkRun, TeamworkWorkflow } from "../../../src/client-protocol/teamwork.js";
import { notificationAllowed, notificationShowsPreview, quietNow } from "../../../src/client-protocol/push.js";
import { invoke, isElectron } from "../desktop-bridge.js";
import type { HubConnection } from "../connection.js";
import {
  desktopNotificationPermission, desktopNotificationsSupported, showDesktopNotification, type TeamworkDesktopNotice,
} from "../desktop-notifications.js";
import type { ConnectedHost } from "../host-connections.js";
import { HubHttpError } from "../http-error.js";
import { getLocale, t } from "../i18n.js";
import { isActiveTeamworkRun, latestTeamworkRun, pendingTeamworkApproval } from "./run-attention.js";
import { teamworkRuntime } from "./runtime-manager.js";
import { rememberReminders, sidebarReminders } from "./sidebar-reminders.js";
import {
  listTeamworkWorkflows, readAuthoritativeTeamworkWorkflows, subscribeTeamworksChanged, teamworkStorageTarget,
} from "./storage.js";

export type TeamworkNotificationFocus = { workflowId: string; runId: string; nodeId?: string; requestId: number };

type EventKind = "attention" | "reply" | "failed" | "completed";
type NoticeEvent = {
  key: string;
  kind: EventKind;
  workflow: TeamworkWorkflow;
  runId: string;
  node?: TeamworkNode;
};

function eventsFor(workflow: TeamworkWorkflow, run: TeamworkRun): NoticeEvent[] {
  if (run.workflowId !== workflow.id || run.status === "idle" || run.status === "stopped") return [];
  const events: NoticeEvent[] = [];
  const add = (kind: EventKind, node?: TeamworkNode, occurrence?: unknown) => {
    const topic = kind === "reply" ? "attention" : kind;
    events.push({ key: JSON.stringify([workflow.id, run.id, topic, node?.id, occurrence]), kind, workflow, runId: run.id, node });
  };
  if (run.status === "completed") {
    add("completed");
    return events;
  }
  for (const node of workflow.nodes) {
    const state = run.nodeStates[node.id];
    if (!state) continue;
    if (state.status === "failed" || (run.status === "failed" && state.status === "disconnected" && state.finishedAt !== undefined)) {
      add("failed", node, [state.startedAt, state.finishedAt, state.lastInputClientMsgId, state.lastMessageId]);
    } else if (isActiveTeamworkRun(run) && state.status === "blocked") {
      const pending = pendingTeamworkApproval(state);
      if (pending) add(pending.kind === "text_reply" ? "reply" : "attention", node, pending.messageId);
    }
  }
  // Review/edge failures can end a run without a failed node. A failed node
  // already supplies the exact route, including when the run later settles.
  if (run.status === "failed" && !events.some(event => event.kind === "failed")) {
    add("failed", undefined, run.cancellationAttempt);
  }
  return events;
}

type ObservedWorkflow = { run?: TeamworkRun; seen: Set<string>; current: Map<string, NoticeEvent> };

/** Tracks occurrences across re-reads, transient disconnects and runtime/Host echoes. */
export class TeamworkNotificationTracker {
  private initialized = false;
  private workflows = new Map<string, ObservedWorkflow>();

  observe(workflows: readonly TeamworkWorkflow[], liveRun: (workflowId: string) => TeamworkRun | undefined): NoticeEvent[] {
    const next = new Map<string, ObservedWorkflow>();
    const arrivals: NoticeEvent[] = [];
    for (const workflow of workflows) {
      const previous = this.workflows.get(workflow.id);
      const selected = latestTeamworkRun(workflow.latestRun, liveRun(workflow.id));
      // Retain a newer snapshot against an older read of the same workflow.
      const run = selected && latestTeamworkRun(selected, previous?.run);
      const seen = previous?.run && run?.id === previous.run.id ? previous.seen : new Set<string>();
      const current = new Map<string, NoticeEvent>();
      if (run) {
        for (const event of eventsFor(workflow, run)) {
          current.set(event.key, event);
          if (this.initialized && !seen.has(event.key)) arrivals.push(event);
          seen.add(event.key);
        }
      }
      next.set(workflow.id, { run, seen, current });
    }
    this.workflows = next;
    this.initialized = true;
    return arrivals;
  }

  current(event: NoticeEvent, liveRun: TeamworkRun | undefined): NoticeEvent | undefined {
    const observed = this.workflows.get(event.workflow.id);
    if (!observed || !observed.run) return;
    const current = observed.current.get(event.key);
    if (!current) return;
    const run = latestTeamworkRun(observed.run, liveRun);
    if (run === observed.run || run && eventsFor(current.workflow, run).some(item => item.key === event.key)) return current;
  }
}

function shortName(value: string, length: number): string {
  const clean = value.replace(/[\p{Cc}\p{Bidi_Control}「」“”]/gu, " ").replace(/\s+/g, " ").trim();
  return clean.length <= length ? clean : clean.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

export function teamworkNotificationBody(event: Pick<NoticeEvent, "kind" | "workflow" | "node">, preview: boolean): string {
  const body = event.kind === "attention" ? t("Team work 有事项等待你处理。")
    : event.kind === "reply" ? t("Team work 等待你的回复。")
    : event.kind === "failed" ? t("Team work 运行失败。")
    : t("Team work 运行已完成。");
  if (!preview) return body;
  const workflowName = shortName(event.workflow.name, 48);
  const nodeName = event.node && shortName(event.node.conversationTitle || event.node.botName, 24);
  const heading = [workflowName, nodeName].filter(Boolean).join(" · ");
  if (!heading) return body;
  const locale = getLocale();
  return `${locale === "zh" || locale === "ja" ? `「${heading}」` : `“${heading}”`}\n${body}`;
}

type NoticeSource = {
  hostId: string;
  ownerId: string;
  connection: HubConnection;
  target: ReturnType<typeof teamworkStorageTarget> & { key: string };
};

function noticeSources(hosts: readonly ConnectedHost[]): Map<string, NoticeSource> {
  const sources = new Map<string, NoticeSource>();
  for (const { host, connection } of hosts) {
    if (host.state !== "ready" || !connection || connection.isClosed || connection.identity.pendingPairing
        || connection.identity.hubPublicKey !== host.publicKey) continue;
    const { user, notifications } = connection.state;
    const preferences = notifications?.preferences;
    if (!preferences?.enabled || !notificationAllowed(preferences, ["replyCompleted", "needsAttention"])) continue;
    const target = teamworkStorageTarget(connection, false);
    if (target.key && user) sources.set(target.key, { hostId: host.id, ownerId: user.id, connection, target: { ...target, key: target.key } });
  }
  return sources;
}

function notificationSettings(source: NoticeSource, event: NoticeEvent, getHosts: () => readonly ConnectedHost[]) {
  const preferences = source.connection.state.notifications?.preferences;
  if (!preferences?.enabled || quietNow(preferences, Date.now())
      || !notificationAllowed(preferences, [event.kind === "completed" ? "replyCompleted" : "needsAttention"])) return;
  const node = event.node;
  if (node) {
    const nodeConnection = node.hostPublicKey === source.connection.identity.hubPublicKey ? source.connection
      : getHosts().find(({ host, connection }) => host.state === "ready" && host.publicKey === node.hostPublicKey
        && connection?.identity.hubPublicKey === node.hostPublicKey && !connection.isClosed && !connection.identity.pendingPairing)?.connection;
    const settings = nodeConnection?.state.notifications;
    if (settings?.mutedBots?.includes(node.botId) || node.conversationId && settings?.mutedConversations?.includes(node.conversationId)) return;
  }
  return preferences;
}

type ObservedSource = {
  connection: HubConnection;
  available: boolean;
  reading: boolean;
  tracker: TeamworkNotificationTracker;
};

const pageInBackground = () => document.visibilityState !== "visible" || !document.hasFocus();
// Hidden or minimized Electron windows may still report a focused document.
// Ask the native window only on a new event, never on idle polls.
export async function desktopInBackground() {
  if (!isElectron()) return pageInBackground();
  try {
    const state = await invoke<{ visible: boolean; minimized: boolean; focused: boolean }>("desktop_window_read");
    return state.minimized || state.visible === false || state.focused === false;
  } catch {
    return pageInBackground();
  }
}

/** Runs above the canvas and sidebar so hiding either or changing the Host
 * filter cannot replay notices or stop monitoring another authorized Host. */
export function watchTeamworkNotifications(getHosts: () => readonly ConnectedHost[]): () => void {
  const observed = new Map<string, ObservedSource>();
  let stopped = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let focusGeneration = 0;
  const focused = () => { focusGeneration++; };
  window.addEventListener("focus", focused);
  async function deliver(source: NoticeSource, state: ObservedSource, events: NoticeEvent[], stillCurrent: () => boolean) {
    const generation = focusGeneration;
    if (!await desktopInBackground() || !stillCurrent()) return;
    const eligible = events.flatMap(event => {
      const preferences = notificationSettings(source, event, getHosts);
      return preferences ? [{ event, preview: notificationShowsPreview(preferences) }] : [];
    });
    if (!eligible.length || !await desktopNotificationsSupported() || !stillCurrent()
        || await desktopNotificationPermission(false) !== "granted") return;
    for (const { event, preview } of eligible) {
      const resolve = (): TeamworkDesktopNotice | undefined => {
        if (!state.available || !stillCurrent() || generation !== focusGeneration || (!isElectron() && !pageInBackground())) return;
        const current = state.tracker.current(event, teamworkRuntime.getRun(source.target, event.workflow.id));
        const preferences = current && notificationSettings(source, current, getHosts);
        if (!current || !preferences) return;
        return {
          hostId: source.hostId,
          teamwork: { ownerId: source.ownerId, workflowId: event.workflow.id, runId: event.runId, nodeId: event.node?.id },
          id,
          title: "TaroCub",
          body: teamworkNotificationBody(current, preview && notificationShowsPreview(preferences)),
          kind: event.kind === "completed" ? "answer" : event.kind === "failed" ? "error" : "action",
          at: Date.now(),
        };
      };
      // Claim against the per-Host cache across App windows. Persist only an
      // irreversible identifier for this occurrence, never a preview or route.
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([source.ownerId, event.key])));
      const id = `twn_${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
      const payload = resolve();
      if (payload && await source.connection.cache.claimNotification(id)) {
        await showDesktopNotification(payload, resolve).catch(() => undefined);
      }
    }
  }

  async function refresh(source: NoticeSource, state: ObservedSource) {
    if (source.connection.state.status !== "online" || state.reading) return;
    state.reading = true;
    const epoch = source.connection.sessionEpoch;
    const stillCurrent = () => !stopped && source.connection.state.status === "online" && source.connection.sessionEpoch === epoch
      && observed.get(source.target.key) === state && getHosts().some(({ host, connection }) =>
        host.id === source.hostId && host.state === "ready" && connection === source.connection
        && connection.identity.hubPublicKey === host.publicKey && !connection.isClosed && !connection.identity.pendingPairing
        && teamworkStorageTarget(connection, false).key === source.target.key
        && (connection.teamworkAvailable !== false) === source.target.remote);
    try {
      const workflows = source.target.remote
        ? await readAuthoritativeTeamworkWorkflows(source.target)
        : await listTeamworkWorkflows(source.target);
      if (!workflows || !stillCurrent()) return;
      state.available = true;
      const events = state.tracker.observe(workflows, workflowId => teamworkRuntime.getRun(source.target, workflowId));
      // Start the clock even when another Host is selected or the sidebar is hidden.
      for (const workflow of new Set(events.map(event => event.workflow))) {
        const run = latestTeamworkRun(workflow.latestRun, teamworkRuntime.getRun(source.target, workflow.id));
        rememberReminders(sidebarReminders(source.target.key, workflow, run));
      }
      if (events.length) void deliver(source, state, events, stillCurrent).catch(() => undefined);
    } catch (error) {
      state.available = false;
      if (error instanceof HubHttpError && [401, 403, 404].includes(error.status)) {
        // An ACL denial cannot be followed by a replay if access is granted again.
        state.tracker = new TeamworkNotificationTracker();
      }
    } finally {
      state.reading = false;
    }
  }

  const poll = () => {
    if (stopped) return;
    const sources = noticeSources(getHosts());
    for (const key of observed.keys()) if (!sources.has(key)) observed.delete(key);
    for (const [key, source] of sources) {
      let state = observed.get(key);
      if (!state || state.connection !== source.connection) {
        state = { connection: source.connection, available: false, reading: false, tracker: new TeamworkNotificationTracker() };
        observed.set(key, state);
      }
      void refresh(source, state);
    }
  };
  const schedule = () => {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => { refreshTimer = undefined; poll(); }, 500);
  };
  const stopChanges = subscribeTeamworksChanged(schedule);
  const timer = setInterval(poll, 8_000);
  poll();
  return () => {
    stopped = true;
    window.removeEventListener("focus", focused);
    stopChanges();
    clearInterval(timer);
    clearTimeout(refreshTimer);
  };
}
