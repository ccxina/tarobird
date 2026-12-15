import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamworkRun } from "../src/client-protocol/teamwork.js";
import { teamworkRunSchema, teamworkWorkflowSchema } from "../src/client-protocol/teamwork.js";
import { notificationPreferencesSchema } from "../src/client-protocol/push.js";
import {
  TeamworkNotificationTracker, teamworkNotificationBody, watchTeamworkNotifications,
} from "../client/src/teamwork/notifications.js";
import type { ConnectedHost } from "../client/src/host-connections.js";
import { HubHttpError } from "../client/src/http-error.js";

const ipc = vi.hoisted(() => ({
  desktopNotificationsSupported: vi.fn(async () => true),
  desktopNotificationPermission: vi.fn(async (_request: boolean) => "granted"),
  showDesktopNotification: vi.fn(async (_notice: unknown, _resolve: () => unknown) => undefined),
}));
vi.mock("../client/src/desktop-notifications.js", () => ipc);
vi.mock("../client/src/teamwork/runtime-manager.js", () => ({ teamworkRuntime: { getRun: () => undefined } }));

const sourceKey = "synthetic-host-key";
const workflow = teamworkWorkflowSchema.parse({
  id: "workflow_a", revision: "revision_a", createdAt: 1, updatedAt: 1, name: "Fixture workflow",
  triggerMode: "manual", questionPolicy: "pause_branch",
  nodes: [{ id: "node_a", kind: "conversation", botId: "bot_a", botName: "Fixture bot", hostId: "host_a",
    hostPublicKey: sourceKey, hostName: "Fixture host", x: 0, y: 0, conversationId: "chat_a", conversationTitle: "Fixture conversation" }],
  edges: [],
});
const run = (options: Partial<TeamworkRun> = {}) => teamworkRunSchema.parse({
  id: "run_a", workflowId: workflow.id, goal: "private goal", triggerMode: "manual", questionPolicy: "pause_branch",
  status: "running", startedAt: 1, snapshotSequence: 1, nodeStates: {}, edgeStates: {}, resolvedQuestions: [], ...options,
});
const paused = (sequence: number, kind?: "text_reply", messageId = "message_a") => run({
  snapshotSequence: sequence,
  nodeStates: { node_a: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId, kind, detail: "private question" } } },
});
const failed = (sequence: number, status: "running" | "failed" = "failed") => run({
  status, snapshotSequence: sequence, finishedAt: status === "failed" ? 5 : undefined,
  nodeStates: { node_a: { status: "failed", startedAt: 2, finishedAt: 5, roundsCompleted: 0, error: "private error" } },
});

function observations(tracker: TeamworkNotificationTracker, latestRun?: TeamworkRun, live?: TeamworkRun) {
  return tracker.observe([{ ...workflow, latestRun }], () => live);
}

describe("Teamwork system notification occurrences", () => {
  it("seeds the first read, ignores repeated waits and reconnects, and detects a new card with the exact node", () => {
    const tracker = new TeamworkNotificationTracker();
    const history = paused(1);
    expect(observations(tracker, history)).toEqual([]);
    const disconnected = run({
      snapshotSequence: 2, nodeStates: { node_a: { ...history.nodeStates.node_a!, status: "disconnected" } },
    });
    expect(observations(tracker, disconnected)).toEqual([]);
    expect(observations(tracker, paused(3))).toEqual([]);
    const next = paused(4, "text_reply", "message_b");
    expect(observations(tracker, paused(3), next)).toMatchObject([{ kind: "reply", runId: "run_a", node: { id: "node_a" } }]);
    expect(observations(tracker, next)).toEqual([]);
    expect(observations(tracker, paused(3))).toEqual([]);
  });

  it("reports node failure once, keeps stopping quiet, and only reports completion for the entire run", () => {
    const tracker = new TeamworkNotificationTracker();
    observations(tracker, run());
    const nodeComplete = run({ snapshotSequence: 2, nodeStates: { node_a: { status: "completed", roundsCompleted: 1 } } });
    expect(observations(tracker, nodeComplete)).toEqual([]);
    expect(observations(tracker, failed(3, "running"))).toMatchObject([{ kind: "failed", node: { id: "node_a" } }]);
    expect(observations(tracker, failed(4))).toEqual([]);
    expect(observations(tracker, run({ status: "stopped", snapshotSequence: 5, finishedAt: 6 }))).toEqual([]);
    const wholeRun = run({ id: "run_b", status: "completed", startedAt: 7, finishedAt: 8 });
    const event = observations(tracker, wholeRun);
    expect(event).toMatchObject([{ kind: "completed", runId: "run_b" }]);
    expect(event[0]?.node).toBeUndefined();
    expect(observations(tracker, wholeRun)).toEqual([]);
  });

  it("rejects a queued notice when a later run update has resolved its exact question", () => {
    const tracker = new TeamworkNotificationTracker();
    observations(tracker, run());
    const [notice] = observations(tracker, paused(2));
    expect(notice).toBeDefined();
    expect(tracker.current(notice!, run({ snapshotSequence: 3 }))).toBeUndefined();
  });

  it("limits preview content to sanitized labels and withholds those labels with previews off", () => {
    const tracker = new TeamworkNotificationTracker();
    const labeled = {
      ...workflow, name: "Test\nFlow\u202e〞",
      nodes: [{ ...workflow.nodes[0]!, conversationTitle: "Test\tNode" }],
    };
    tracker.observe([{ ...labeled, latestRun: run() }], () => undefined);
    const [notice] = tracker.observe([{ ...labeled, latestRun: paused(2, "text_reply") }], () => undefined);
    expect(teamworkNotificationBody(notice!, true)).toContain("Test Flow 〞 · Test Node");
    expect(teamworkNotificationBody(notice!, true)).not.toMatch(/private|\u202e/);
    expect(teamworkNotificationBody(notice!, false)).not.toMatch(/Test|Fixture|private/);
  });
});

function harness(id: string, ownerId: string, publicKey: string = sourceKey) {
  const claimNotification = vi.fn(async (_id: string) => true);
  const preference = notificationPreferencesSchema.parse({ enabled: true, showPreview: false });
  const http = vi.fn().mockResolvedValue({ items: [{ ...workflow, latestRun: run() }] });
  const connection = {
    isClosed: false, sessionEpoch: 1, identity: { hubPublicKey: publicKey }, cache: { claimNotification }, http,
    state: { status: "online", user: { id: ownerId, role: "owner" }, notifications: { preferences: preference, mutedBots: [] as string[], mutedConversations: [] as string[] } },
  };
  return { host: { id, publicKey, state: "ready" }, connection };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Teamwork notification watch through desktop delivery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false });
  });

  it("uses the minimized native window when the renderer still reports foreground focus", async () => {
    const host = harness(`hub_${"a".repeat(64)}`, "owner_a");
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
    const invoke = vi.fn().mockResolvedValue({ visible: false, minimized: true, focused: false });
    Object.assign(window, { tarobotDesktop: { engine: "electron", version: 1, platform: "darwin", invoke,
      openSocket: vi.fn(), on: vi.fn() } });
    const stop = watchTeamworkNotifications(() => [host] as unknown as ConnectedHost[]);
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(invoke).not.toHaveBeenCalled();
      host.connection.http.mockResolvedValue({ items: [{ ...workflow, latestRun: { ...run(), status: "completed", snapshotSequence: 90 } }] });
      await vi.advanceTimersByTimeAsync(8_100);
      expect(invoke).toHaveBeenCalledWith("desktop_window_read", {});
      await vi.waitFor(() => expect(ipc.showDesktopNotification).toHaveBeenCalledTimes(1));
      window.dispatchEvent(new Event("focus"));
      expect(ipc.showDesktopNotification.mock.calls[0]![1]()).toBeUndefined();
    } finally {
      stop();
    }
  });

  it("delivers for each full Host/owner scope, stays quiet after denial, and never starts a permission request", async () => {
    const first = harness(`hub_${"a".repeat(64)}`, "owner_a");
    const second = harness(`hub_${"b".repeat(64)}`, "owner_b", "synthetic-other-host");
    const readOnly = harness(`hub_${"c".repeat(64)}`, "viewer_a", "synthetic-viewer-host");
    readOnly.connection.state.user.role = "member";
    const stop = watchTeamworkNotifications(() => [first, second, first, readOnly] as unknown as ConnectedHost[]);
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(ipc.showDesktopNotification).not.toHaveBeenCalled();
      expect(first.connection.http).toHaveBeenCalledTimes(1);
      expect(readOnly.connection.http).not.toHaveBeenCalled();
      // Preferences load from the origin, so an unrelated host cannot opt in for it.
      first.connection.state.notifications.preferences.needsAttention = false;
      first.connection.http.mockResolvedValue({ items: [{ ...workflow, latestRun: paused(2) }] });
      second.connection.http.mockResolvedValue({ items: [{ ...workflow, latestRun: paused(2) }] });
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.waitFor(() => expect(ipc.showDesktopNotification).toHaveBeenCalledTimes(1));
      expect(ipc.showDesktopNotification.mock.calls[0]?.[0]).toMatchObject({
        hostId: second.host.id, teamwork: { ownerId: "owner_b", workflowId: "workflow_a", runId: "run_a", nodeId: "node_a" },
      });
      expect(ipc.desktopNotificationPermission.mock.calls).toEqual([[false]]);
      second.connection.http.mockRejectedValue(new HubHttpError(403, "not_owner"));
      await vi.advanceTimersByTimeAsync(8_000);
      second.connection.http.mockResolvedValue({ items: [{ ...workflow, latestRun: failed(3) }] });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(ipc.showDesktopNotification).toHaveBeenCalledTimes(1);
    } finally { stop(); }
  });

  it("skips disabled Hosts and checks a node's mutes on the Host that owns the conversation", async () => {
    const origin = harness(`hub_${"a".repeat(64)}`, "owner_a", "synthetic-origin");
    const nodeHost = harness(`hub_${"b".repeat(64)}`, "owner_b");
    nodeHost.connection.state.notifications.preferences.enabled = false;
    nodeHost.connection.state.notifications.mutedConversations = ["chat_a"];
    const stop = watchTeamworkNotifications(() => [origin, nodeHost] as unknown as ConnectedHost[]);
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(nodeHost.connection.http).not.toHaveBeenCalled();
      origin.connection.http.mockResolvedValue({ items: [{ ...workflow, latestRun: paused(2) }] });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(ipc.desktopNotificationPermission).not.toHaveBeenCalled();
      nodeHost.connection.state.notifications.mutedConversations = [];
      origin.connection.http.mockResolvedValue({ items: [{ ...workflow, latestRun: paused(3, "text_reply", "message_b") }] });
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.waitFor(() => expect(ipc.showDesktopNotification).toHaveBeenCalledTimes(1));
      expect(nodeHost.connection.http).not.toHaveBeenCalled();
    } finally { stop(); }
  });

  it("rechecks preview consent and owner after permission or a queued desktop operation", async () => {
    const host = harness(`hub_${"a".repeat(64)}`, "owner_a");
    host.connection.state.notifications.preferences.showPreview = true;
    const stop = watchTeamworkNotifications(() => [host] as unknown as ConnectedHost[]);
    try {
      await vi.advanceTimersByTimeAsync(10);
      let finishPermission: (value: string) => void = () => undefined;
      ipc.desktopNotificationPermission.mockImplementationOnce(() => new Promise(resolve => { finishPermission = resolve; }));
      host.connection.http.mockResolvedValue({ items: [{ ...workflow, latestRun: paused(2, "text_reply") }] });
      await vi.advanceTimersByTimeAsync(8_000);
      host.connection.state.notifications.preferences.showPreview = false;
      finishPermission("granted");
      await vi.waitFor(() => expect(ipc.showDesktopNotification).toHaveBeenCalledTimes(1));
      const resolve = ipc.showDesktopNotification.mock.calls[0]![1];
      expect(resolve()).toMatchObject({ body: "Team work 等待你的回复。" });
      host.connection.state.user.id = "owner_changed";
      expect(resolve()).toBeUndefined();
    } finally { stop(); }
  });
});
