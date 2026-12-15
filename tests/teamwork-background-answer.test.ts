import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EngineStreamEvent } from "../src/codex/adapter.js";
import { ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS } from "../src/codex/engine-timeouts.js";
import { awaitTeamworkBackgroundAnswer, TeamworkBackgroundAnswerError } from "../src/core/teamwork-background-answer.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const started = { type: "background_task_started", taskId: "own-task", toolUseId: "own-call", origin: "bound" } as const;
const review = { type: "task_notification", taskId: "own-task", origin: "bound", status: "completed", text: "Verified", reviewedAnswer: true } as const;
function start(withReceipt: boolean) {
  const controller = new AbortController();
  const delivered = vi.fn<(event: EngineStreamEvent) => void>();
  let observe!: (event: EngineStreamEvent) => void | Promise<void>;
  const answered = vi.fn();
  const result = awaitTeamworkBackgroundAnswer({
    chatId: 1, userId: 1, chatType: "private", text: "Run the task", files: [], onEngineEvent: delivered, abortSignal: controller.signal,
  }, async input => {
    observe = input.onEngineEvent!;
    await observe({ type: "tool_use", toolName: "Bash", toolUseId: "own-call", toolInput: { run_in_background: true } });
    if (withReceipt) await observe(started);
    return { text: "Waiting" };
  }, answered);
  void result.catch(() => undefined);
  return { result, observe, delivered, answered, controller };
}

it.each([true, false])("lets an owned silent render run for hours, including a delayed launch receipt (%s)", async withReceipt => {
  const h = start(withReceipt);
  await vi.advanceTimersByTimeAsync(150_000);
  if (!withReceipt) await h.observe(started);
  await h.observe({ ...review, taskId: "unrelated" });
  await h.observe({ ...review, origin: "unattributed" });
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
  await h.observe({ type: "background_task_finished", origin: "bound", taskId: "own-task", status: "completed" });
  expect(h.answered).not.toHaveBeenCalled();
  await h.observe(review);
  await expect(h.result).resolves.toMatchObject({ text: "Verified" });
  expect(h.answered).toHaveBeenCalledOnce();
});

it("bounds an unconfirmed launch and leaves a late report visible in its conversation", async () => {
  const h = start(false);
  await vi.advanceTimersByTimeAsync(150_000);
  await h.observe({ ...started, toolUseId: "unrelated" });
  await h.observe({ ...started, origin: "unattributed" });
  await vi.advanceTimersByTimeAsync(ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS);
  await expect(h.result).rejects.toBeInstanceOf(TeamworkBackgroundAnswerError);
  expect(h.answered).not.toHaveBeenCalled();
  await h.observe(review);
  expect(h.delivered).toHaveBeenLastCalledWith(review);
});

it("still detects a missing sibling launch after a long confirmed task settles", async () => {
  const h = start(true);
  await h.observe({ type: "tool_use", toolName: "Bash", toolUseId: "missing-launch", toolInput: { run_in_background: true } });
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
  await h.observe(review);
  expect(h.answered).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS);
  await expect(h.result).rejects.toBeInstanceOf(TeamworkBackgroundAnswerError);
  expect(h.answered).not.toHaveBeenCalled();
});

it("fails promptly if the native owner exits without a reviewed result", async () => {
  const h = start(true);
  await vi.advanceTimersByTimeAsync(0);
  await h.observe({ ...review, reviewedAnswer: false, reason: "engine_exit", status: "failed" });
  await expect(h.result).rejects.toBeInstanceOf(TeamworkBackgroundAnswerError);
  expect(h.answered).not.toHaveBeenCalled();
});

it("stops during a long silent render and keeps a late answer out of the handoff", async () => {
  const h = start(true);
  await vi.advanceTimersByTimeAsync(45 * 60_000);
  h.controller.abort(new Error("Stopped by user"));
  await expect(h.result).rejects.toThrow("Stopped by user");
  await h.observe(review);
  expect(h.answered).not.toHaveBeenCalled();
  expect(h.delivered).toHaveBeenLastCalledWith(review);
});

function inTurn(foregroundTaskIds: string[] | undefined) {
  const delivered = vi.fn<(event: EngineStreamEvent) => void>();
  const answered = vi.fn();
  const settled = { type: "task_notification", taskId: "own-task", origin: "bound", status: "completed", reason: "no_result",
    text: "Command exited: completed; no separate review started within the bounded grace window.", suppressUserDelivery: true } as const;
  const result = awaitTeamworkBackgroundAnswer({
    chatId: 1, userId: 1, chatType: "private", text: "Run the task", files: [], onEngineEvent: delivered,
  }, async input => {
    const observe = input.onEngineEvent!;
    await observe({ type: "tool_use", toolName: "Bash", toolUseId: "own-call", toolInput: { run_in_background: true } });
    await observe(started);
    await observe({ type: "background_task_finished", origin: "bound", taskId: "own-task", status: "completed" });
    // The Host's sweep settles the system-only notification while this turn is still running.
    await observe(settled);
    await observe({ type: "tool_use", toolName: "Bash", toolUseId: "poll", toolInput: { command: "tail render.log" } });
    await observe({ type: "result", text: "Delivered", ...(foregroundTaskIds ? { foregroundTaskIds } : {}) });
    return { text: "Delivered" };
  }, answered);
  void result.catch(() => undefined);
  return { result, answered, delivered, settled };
}

it("accepts a task its own running turn saw finish and then answered", async () => {
  const h = inTurn(["own-task"]);
  await expect(h.result).resolves.toMatchObject({ text: "Delivered" });
  expect(h.answered).not.toHaveBeenCalled();
  expect(h.delivered).toHaveBeenCalledWith(h.settled);
});

it("still fails when the running turn ends without answering a task settled inside it", async () => {
  const h = inTurn(undefined);
  await expect(h.result).rejects.toBeInstanceOf(TeamworkBackgroundAnswerError);
});
