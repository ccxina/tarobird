import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../src/client-protocol/index.js";
import type { TeamworkNode, TeamworkRun, TeamworkWorkflow } from "../../src/client-protocol/teamwork.js";
import type { HubConnection } from "../src/connection.js";
import { TeamworkList, type TeamworkListSource } from "../src/teamwork/TeamworkList.js";
import { useMobileTeamworks } from "../src/teamwork/MobileTeamworkList.js";
import { notifyTeamworksChanged } from "../src/teamwork/storage.js";
import { latestTeamworkRun } from "../src/teamwork/run-attention.js";
import { forgetSidebarReminders, rememberReminders, sidebarReminders } from "../src/teamwork/sidebar-reminders.js";
import { summarizeTeamworkSidebar, teamworkSidebarStatus } from "../src/teamwork/sidebar-status.js";

function node(id: string): TeamworkNode {
  return {
    id,
    kind: "conversation",
    hostId: "remote",
    hostPublicKey: "remote-key",
    hostName: "Remote",
    botId: "bot",
    botName: "Planner",
    conversationId: `conv-${id}`,
    conversationTitle: `Room ${id}`,
    role: "",
    x: 0,
    y: 0,
  };
}

function run(overrides: Partial<TeamworkRun> = {}): TeamworkRun {
  return {
    id: "run-first",
    workflowId: "workflow",
    triggerMode: "manual",
    questionPolicy: "pause_branch",
    goal: "",
    startedAt: 100,
    status: "running",
    snapshotSequence: 4,
    nodeStates: {},
    edgeStates: {},
    resolvedQuestions: [],
    ...overrides,
  };
}

describe("Teamwork sidebar snapshot states", () => {
  it("lets a newer stored run supersede stale live attention and chooses the newer sequence within one run", () => {
    const pending = run({
      snapshotSequence: 8,
      nodeStates: { a: { status: "blocked", pendingApproval: { messageId: "first-card" }, roundsCompleted: 0 } },
    });
    const completed = run({ id: "run-second", startedAt: 200, status: "completed", snapshotSequence: 2 });
    expect(latestTeamworkRun(completed, pending)).toBe(completed);
    const resumed = run({ snapshotSequence: 9, nodeStates: { a: { status: "running", roundsCompleted: 0 } } });
    expect(latestTeamworkRun(resumed, pending)).toBe(resumed);
    expect(latestTeamworkRun(pending, resumed)).toBe(resumed);
    expect(teamworkSidebarStatus([node("a")], latestTeamworkRun(resumed, pending))).toEqual({ kind: "running", node: node("a") });
  });

  it("discards late progress after a stop and accepts a newer retry of a failed run", () => {
    const stopped = run({ status: "stopped", finishedAt: 150 });
    const lateProgress = run({ snapshotSequence: 6 });
    expect(latestTeamworkRun(stopped, lateProgress)).toBe(stopped);
    expect(latestTeamworkRun(lateProgress, stopped)).toBe(stopped);
    const failed = run({ status: "failed", finishedAt: 151 });
    const retry = run({ snapshotSequence: 5, cancellationAttempt: "retry-new" });
    expect(latestTeamworkRun(failed, retry)).toBe(retry);
    const unsequencedActive = run({ snapshotSequence: undefined });
    const unsequencedDone = run({ snapshotSequence: undefined, status: "completed", finishedAt: 151 });
    expect(latestTeamworkRun(unsequencedDone, unsequencedActive)).toBe(unsequencedDone);
    expect(latestTeamworkRun(unsequencedActive, unsequencedDone)).toBe(unsequencedDone);
  });

  it("counts active pending nodes, presents reconnection and failure, and clears stale node state on stop or completion", () => {
    const states: TeamworkRun["nodeStates"] = {
      a: { status: "running", roundsCompleted: 0 },
      b: { status: "blocked", pendingApproval: { messageId: "text", kind: "text_reply" }, roundsCompleted: 0 },
      c: { status: "blocked", pendingApproval: { messageId: "card" }, roundsCompleted: 0 },
      d: { status: "failed", pendingApproval: { messageId: "stale" }, roundsCompleted: 0 },
      e: { status: "disconnected", pendingApproval: { messageId: "offline" }, roundsCompleted: 0 },
    };
    const nodes = ["a", "b", "c", "d", "e"].map(node);
    const waiting = teamworkSidebarStatus(nodes, run({ status: "watching", nodeStates: states }));
    const failed = teamworkSidebarStatus(nodes, run({ nodeStates: { a: states.a!, d: states.d! } }));
    const reconnecting = teamworkSidebarStatus(nodes, run({ nodeStates: { a: states.a!, e: states.e! } }));
    const stopped = teamworkSidebarStatus(nodes, run({ status: "stopped", nodeStates: states }));
    const done = teamworkSidebarStatus(nodes, run({ status: "completed", nodeStates: states }));
    expect(waiting).toEqual({ kind: "pending", pendingCount: 2, node: node("b"), approval: states.b!.pendingApproval });
    expect(failed).toEqual({ kind: "failed", node: node("d") });
    expect(reconnecting).toEqual({ kind: "disconnected", node: node("e") });
    expect(stopped).toEqual({ kind: "idle" });
    expect(done).toEqual({ kind: "completed" });
    expect(summarizeTeamworkSidebar([waiting, failed, reconnecting, stopped, done, { kind: "running" }])).toEqual({
      kind: "pending",
      counts: { pending: 2, failed: 1, disconnected: 1, idle: 1, completed: 1, running: 1 },
    });
  });
});

describe("Teamwork sidebar reminder lifetime", () => {
  const day = 86_400_000;
  const now = 1_800_000_000_000;
  const flow = { id: "workflow", nodes: [node("a"), node("b")] };
  const waiting = (messageId: string) => ({
    status: "blocked" as const, roundsCompleted: 0, pendingApproval: { messageId, title: "Private title" },
  });
  const storage = new Map<string, string>();
  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { Event }));
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["completed", "failed"] as const)("retires %s at 24 hours and after viewing, without mutating run history", status => {
    const terminal = run({ status, finishedAt: now, goal: "Private goal" });
    const before = structuredClone(terminal);
    const get = (time: number) => sidebarReminders("scope", flow, terminal, time);
    expect(get(now + day - 1).status.kind).toBe(status);
    expect(get(now + day).status.kind).toBe("idle");
    rememberReminders(get(now), true);
    expect(get(now + 1).status.kind).toBe("idle");
    expect(sidebarReminders("other", flow, terminal, now).status.kind).toBe(status);
    expect(sidebarReminders("scope", flow, { ...terminal, id: "next" }, now).status.kind).toBe(status);
    expect(sidebarReminders("scope", flow, { ...terminal, cancellationAttempt: "retry" }, now).status.kind).toBe(status);
    expect(terminal).toEqual(before);
    expect([...storage.values()].join("")).not.toContain("Private");
    forgetSidebarReminders("scope", flow.id);
    expect(storage.size).toBe(0);
  });

  it("dates new questions from observation, not a long run's start, and never refreshes on heartbeat", () => {
    const first = run({ nodeStates: { a: waiting("first") } });
    const at = (time: number) => sidebarReminders("owner", flow, first, time);
    const snapshot = at(now);
    expect(snapshot.status.kind).toBe("pending");
    rememberReminders(snapshot);
    first.snapshotSequence = 99;
    rememberReminders(at(now + day - 1));
    expect(at(now + day - 1).nextExpiry).toBe(now + day);
    expect(at(now + day).status.kind).toBe("idle");
    first.nodeStates.b = waiting("second");
    expect(at(now + day).status).toMatchObject({ kind: "pending", node: node("b"), pendingCount: 1 });
    rememberReminders(at(now + day), true);
    rememberReminders(snapshot);
    expect(at(now + day + 1).status.kind).toBe("idle");
    first.nodeStates.b = waiting("third");
    expect(at(now + day + 1).status.kind).toBe("pending");
    expect([...storage.values()].join("")).not.toContain("Private");
  });

  it("leaves running siblings and reconnecting branches visible, and re-arms on completion", () => {
    const active = run({ nodeStates: { a: waiting("question"), b: { status: "running", roundsCompleted: 0 } } });
    const check = () => sidebarReminders("visible", flow, active, now);
    rememberReminders(check(), true);
    expect(check().status).toMatchObject({ kind: "running", node: node("b") });
    active.nodeStates.b!.status = "disconnected";
    expect(check().status.kind).toBe("disconnected");
    active.nodeStates.b!.status = "failed";
    expect(check().status.kind).toBe("failed");
    rememberReminders(check(), true);
    expect(check().status.kind).toBe("idle");
    active.status = "completed";
    expect(check().status.kind).toBe("completed");
  });
});

function cardMessage(id: string, kind: "question" | "approval"): Message {
  return {
    id,
    authorType: "bot",
    authorId: "bot",
    conversationId: `conv-${id}`,
    createdAt: 100,
    status: "complete",
    version: 1,
    blocks: [{
      type: "card",
      elements: [{
        type: "button",
        text: "Submit",
        actionId: `submit-${id}`,
        value: kind === "question"
          ? { cctb_lark: "ask_user_question", action: "form_submit", requestId: id }
          : { cctb_lark: "approval", decision: "allow_once", requestId: id },
      }],
    }],
  };
}

function workflow(id: string, pending?: "question" | "approval" | "text_reply"): TeamworkWorkflow {
  const associatedRun = run({
    workflowId: id,
    status: pending ? "running" : "stopped",
    nodeStates: pending ? {
      [id]: {
        status: "blocked",
        roundsCompleted: 0,
        pendingApproval: { messageId: id, ...(pending === "text_reply" ? { kind: pending } : {}) },
      },
    } : {},
  });
  return {
    id,
    name: `Flow ${id}`,
    description: "",
    revision: "rev",
    triggerMode: "manual",
    questionPolicy: "pause_branch",
    layoutPreset: "free",
    nodes: [node(id)],
    edges: [],
    createdAt: 0,
    updatedAt: 0,
    latestRun: associatedRun,
  };
}

it("shows a host prefix and typed actionable rows, and keeps the pending count when folded", async () => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("Node", dom.Node);
  const container = dom.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  const cacheRead = vi.fn(async (id: string) => [cardMessage(id.slice(5), id === "conv-question" ? "question" : "approval")]);
  const remote = {
    identity: { hubPublicKey: "remote-key" },
    state: { status: "online", user: { role: "owner", id: "owner" } },
    cache: { messages: cacheRead },
    subscribeConversationHistory: () => () => {},
  } as unknown as HubConnection;
  const source: TeamworkListSource = { hostId: "origin", hostName: "Origin", target: { key: "origin-key" } };
  const remoteSource: TeamworkListSource = {
    hostId: "remote", hostName: "Remote", target: { connection: remote, key: JSON.stringify(["remote-key", "owner"]) },
  };
  const open = vi.fn();
  const render = (workflows: TeamworkWorkflow[]) => act(async () => {
    root.render(createElement(TeamworkList, {
      sources: [source],
      attentionSources: [source, remoteSource],
      data: { lists: { "origin-key": { connection: undefined, workflows } }, update: vi.fn() },
      showHosts: true,
      visible: true,
      open,
    }));
  });

  try {
    const rows = [workflow("question", "question"), workflow("approval", "approval"), workflow("reply", "text_reply"), workflow("idle")];
    await render(rows);
    const label = (id: string) => container.querySelector(`[aria-label="打开 Team work：Flow ${id} · Origin"]`);
    expect(label("question")?.getAttribute("aria-description")).toBe("Room question · 等你回答");
    expect(label("approval")?.getAttribute("aria-description")).toBe("Room approval · 待你确认");
    expect(label("reply")?.getAttribute("aria-description")).toBe("Room reply · 等你回复");
    expect(label("idle")?.textContent).toContain("1 个节点 · 按次运行");
    expect(label("question")?.querySelector(".teamwork-sidebar-detail")?.textContent).toContain("Origin·Room question·等你回答");
    expect(cacheRead.mock.calls.map(([conversationId]) => conversationId).sort()).toEqual(["conv-approval", "conv-question"]);
    await act(async () => { (label("reply") as HTMLButtonElement).click(); });
    expect(open).toHaveBeenCalledWith(source, "reply");

    const toggle = container.querySelector<HTMLButtonElement>(".agent-bus-list-toggle")!;
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(dom.document.getElementById(toggle.getAttribute("aria-controls")!)?.hasAttribute("hidden")).toBe(true);
    expect(toggle.getAttribute("aria-description")).toBe("3 项待处理");
    expect(toggle.querySelector(".teamwork-sidebar-pending-count")?.textContent).toBe("3");
    await render(rows.map(item => ({
      ...item,
      latestRun: { ...item.latestRun!, status: "stopped", snapshotSequence: 5 },
    })));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelector(".teamwork-sidebar-pending-count")).toBeNull();
    expect(toggle.querySelector(".teamwork-sidebar-aggregate")).toBeNull();

    // The check beside + is the count of unread completions, even when collapsed.
    vi.useFakeTimers();
    const completed = rows.slice(0, 2).map(item => ({
      ...item, latestRun: run({ workflowId: item.id, status: "completed", finishedAt: Date.now() - 86_399_000 }),
    }));
    await render(completed);
    expect(toggle.getAttribute("aria-description")).toBe("2 个工作流已完成");
    const viewed = completed[0]!;
    await act(async () => {
      rememberReminders(sidebarReminders(source.target.key, viewed, viewed.latestRun), true);
    });
    expect(toggle.getAttribute("aria-description")).toBe("1 个工作流已完成");
    expect(toggle.querySelector('[data-state="completed"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(toggle.querySelector(".teamwork-sidebar-aggregate")).toBeNull();
    expect(container.querySelector('[data-state="completed"]')).toBeNull();
    vi.useRealTimers();
    await act(async () => { toggle.click(); });
  } finally {
    vi.useRealTimers();
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});

it("refreshes once when changes arrive during a mobile status read, without waiting for a poll", async () => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("Event", dom.window.Event);
  const container = dom.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const http = vi.fn(async () => ({ items: [workflow("next", "text_reply")] }))
    .mockImplementationOnce(async () => { await gate; return { items: [] }; });
  const connection = {
    identity: { hubPublicKey: "remote-key" }, sessionEpoch: 1, http,
    state: { status: "online", user: { role: "owner", id: "owner" } },
  } as unknown as HubConnection;
  const sources = [{
    hostId: "remote", hostName: "Remote", target: { connection, key: JSON.stringify(["remote-key", "owner"]), remote: true },
  }];
  function Badge() {
    return createElement("span", null, useMobileTeamworks(sources, true, false).counts.pending);
  }
  try {
    await act(async () => { root.render(createElement(Badge)); });
    await act(async () => { notifyTeamworksChanged(); notifyTeamworksChanged(); });
    expect(http).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    expect(http).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("1");
  } finally {
    await act(async () => { root.unmount(); });
    vi.unstubAllGlobals();
  }
});
