import { expect, it, vi } from "vitest";
import type { EngineStreamEvent } from "../src/codex/adapter.js";
import { awaitTeamworkBackgroundAnswer, TeamworkBackgroundAnswerError } from "../src/core/teamwork-background-answer.js";

it("times out without accepting unrelated or lifecycle-only output and keeps the late report visible", async () => {
  vi.useFakeTimers();
  try {
    const delivered = vi.fn<(event: EngineStreamEvent) => void>();
    let observe!: (event: EngineStreamEvent) => void | Promise<void>;
    const answered = vi.fn();
    const result = awaitTeamworkBackgroundAnswer({
      chatId: 1, userId: 1, chatType: "private", text: "Run the task", files: [], onEngineEvent: delivered,
    }, async input => {
      observe = input.onEngineEvent!;
      await observe({ type: "tool_use", toolName: "Bash", toolUseId: "own-call", toolInput: { run_in_background: true } });
      await observe({ type: "background_task_started", taskId: "own-task", toolUseId: "own-call", origin: "bound" });
      return { text: "Waiting" };
    }, answered);
    const failed = expect(result).rejects.toBeInstanceOf(TeamworkBackgroundAnswerError);
    await vi.advanceTimersByTimeAsync(0);
    const review = { type: "task_notification", taskId: "own-task", origin: "bound", status: "completed", text: "Verified", reviewedAnswer: true } as const;
    await observe({ ...review, origin: "unattributed" });
    await observe({ ...review, taskId: "other-task" });
    await observe({ type: "background_task_finished", origin: "bound", taskId: "own-task", status: "completed" });
    await vi.advanceTimersByTimeAsync(120_000);
    await failed;
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    await observe(review);
    expect(delivered).toHaveBeenLastCalledWith(review);
  } finally {
    vi.useRealTimers();
  }
});
