import { describe, expect, it } from "vitest";
import type { TeamworkRun } from "../../src/client-protocol/teamwork.js";
import {
  canReuseTeamworkRunGoal,
  formatTeamworkRunTime,
  orderTeamworkRuns,
  selectLatestGoalRun,
  teamworkRunGoalText,
} from "../src/teamwork/past-goals.js";

function makeRun(overrides: Partial<TeamworkRun> & { id: string }): TeamworkRun {
  return {
    workflowId: "wf-1",
    goal: "",
    triggerMode: "manual",
    questionPolicy: "auto_resolve",
    status: "completed",
    startedAt: 1_700_000_000_000,
    nodeStates: {},
    edgeStates: {},
    resolvedQuestions: [],
    ...overrides,
  };
}

describe("teamwork past goals helpers (#758)", () => {
  it("deduplicates and sorts runs newest-first while preserving tie order", () => {
    const older = makeRun({ id: "r1", goal: "Old goal", startedAt: 1000 });
    const newer = makeRun({ id: "r2", goal: "New goal", startedAt: 3000 });
    const tieA = makeRun({ id: "r3", goal: "Tie A", startedAt: 2000 });
    const tieB = makeRun({ id: "r4", goal: "Tie B", startedAt: 2000 });
    const dup = makeRun({ id: "r2", goal: "Duplicate newer", startedAt: 3000 });

    const ordered = orderTeamworkRuns([older, tieA, tieB, newer, dup], older);
    expect(ordered.map(r => r.id)).toEqual(["r2", "r3", "r4", "r1"]);
    expect(ordered[0]!.goal).toBe("New goal");
  });

  it("includes activeRun when not yet present in runHistory", () => {
    const past = makeRun({ id: "r1", goal: "Past", startedAt: 1000 });
    const active = makeRun({ id: "r2", goal: "Active", status: "running", startedAt: 2000 });
    expect(orderTeamworkRuns([past], active).map(r => r.id)).toEqual(["r2", "r1"]);
  });

  it("selects runningRun first, otherwise newest run from history", () => {
    const past = makeRun({ id: "r1", goal: "Past goal", startedAt: 1000 });
    const latest = makeRun({ id: "r2", goal: "Latest goal", startedAt: 5000 });
    const running = makeRun({ id: "r3", goal: "Live goal", status: "running", startedAt: 4000 });

    expect(selectLatestGoalRun([past, latest], running, past)?.id).toBe("r3");
    expect(selectLatestGoalRun([past, latest], undefined, past)?.id).toBe("r2");
    expect(selectLatestGoalRun([], undefined, past)?.id).toBe("r1");
    expect(selectLatestGoalRun([], undefined, undefined)).toBeUndefined();
  });

  it("filters out runs belonging to other workflows when workflowId is provided", () => {
    const wfARun = makeRun({ id: "ra1", workflowId: "wf-a", goal: "Workflow A goal", startedAt: 5000 });
    const wfARunning = makeRun({ id: "ra2", workflowId: "wf-a", goal: "Workflow A live", status: "running", startedAt: 6000 });
    const wfBRun = makeRun({ id: "rb1", workflowId: "wf-b", goal: "Workflow B goal", startedAt: 2000 });

    expect(orderTeamworkRuns([wfARun, wfBRun], wfARunning, "wf-b").map(r => r.id)).toEqual(["rb1"]);
    expect(orderTeamworkRuns([wfARun], wfARunning, "wf-b")).toEqual([]);
    expect(selectLatestGoalRun([wfARun, wfBRun], wfARunning, wfARun, "wf-b")?.id).toBe("rb1");
    expect(selectLatestGoalRun([wfARun], wfARunning, wfARun, "wf-b")).toBeUndefined();
  });

  it("formats empty listen-mode runs as the watch label and blocks reuse when running or empty", () => {
    const watchRun = makeRun({ id: "w1", goal: "   ", status: "watching" });
    const normalRun = makeRun({ id: "n1", goal: "Release weekly changelog\nwith notes" });

    expect(teamworkRunGoalText(watchRun, "监听流")).toBe("监听流");
    expect(teamworkRunGoalText(normalRun, "监听流")).toBe("Release weekly changelog\nwith notes");

    expect(canReuseTeamworkRunGoal(watchRun, false)).toBe(false);
    expect(canReuseTeamworkRunGoal(normalRun, false)).toBe(true);
    expect(canReuseTeamworkRunGoal(normalRun, true)).toBe(false);
    expect(canReuseTeamworkRunGoal(undefined, false)).toBe(false);
  });

  it("formats timestamps cleanly for same-day and prior-day runs", () => {
    const now = new Date(2026, 11, 10, 15, 30, 0).getTime();
    const earlierToday = new Date(2026, 11, 10, 9, 5, 0).getTime();
    const yesterday = new Date(2026, 11, 9, 18, 20, 0).getTime();

    const todayStr = formatTeamworkRunTime(earlierToday, "zh-CN", now);
    const yesterdayStr = formatTeamworkRunTime(yesterday, "zh-CN", now);
    expect(todayStr.length).toBeGreaterThan(0);
    expect(yesterdayStr.length).toBeGreaterThan(todayStr.length);
    expect(formatTeamworkRunTime(0, "zh-CN", now)).toBe("");
  });
});
