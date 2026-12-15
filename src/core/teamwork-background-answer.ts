import { EngineIncompleteResponseError, withFailedTurnUsage, type CodexAdapterResponse, type EngineStreamEvent } from "../codex/adapter.js";
import type { CoreBridgeLike } from "./types.js";
import { backgroundArtifactPaths } from "./app-artifact-args.js";
import { stripAlreadyDeliveredAppArtifacts } from "./app-delivery.js";
import { hostT } from "../locales/index.js";
import { ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS } from "../codex/engine-timeouts.js";

const ANSWER_TOOLS = new Set(["Bash", "Agent", "Task"]);

type Notification = Extract<EngineStreamEvent, { type: "task_notification" }>;
type TurnInput = Parameters<CoreBridgeLike["handleAuthorizedMessage"]>[0];
type TurnResponse = Awaited<ReturnType<CoreBridgeLike["handleAuthorizedMessage"]>>;

export class TeamworkBackgroundAnswerError extends EngineIncompleteResponseError {
  constructor() {
    super("Teamwork background answer unconfirmed", "interrupted");
  }
}

/** Use only Claude's owned task receipts for this turn's actual tool calls.
 * A foreground draft or a command exit alone is not a reviewed deliverable. */
export async function awaitTeamworkBackgroundAnswer(
  input: TurnInput,
  run: (input: TurnInput) => Promise<TurnResponse>,
  beginReviewedAnswer: () => void,
): Promise<CodexAdapterResponse> {
  const calls = new Map<string, { detached: boolean; taskId?: string }>();
  const tasks = new Map<string, string>();
  const reports = new Map<string, Notification>();
  const consumed = new Set<string>();
  // Terminal receipts settled while this turn was still running. The turn saw
  // them; its own result decides (foregroundTaskIds) whether it answered them.
  const settledInTurn = new Set<string>();
  let turnOpen = true;
  const deliver = input.onEngineEvent;
  const signal = input.abortSignal;
  const artifacts = new AbortController();
  const teamworkBackgroundArtifactSignal = signal ? AbortSignal.any([signal, artifacts.signal]) : artifacts.signal;
  const pending = () => [...calls.values()].some(call => call.detached || call.taskId !== undefined);
  let foreground: TurnResponse | undefined;
  let waiting = false;
  let observing = true;
  let failure = false;
  let wake: (() => void) | undefined;

  const observe = (event: EngineStreamEvent): void | Promise<void> => {
    if (event.type === "task_notification" && event.origin === "bound" && event.taskId && consumed.has(event.taskId)) {
      return deliver?.({ ...event, suppressUserDelivery: true });
    }
    if (!observing) return deliver?.(event);
    if (event.type === "result") turnOpen = false;
    if (event.type === "result" && !signal?.aborted) {
      for (const taskId of event.foregroundTaskIds ?? []) {
        const callId = tasks.get(taskId);
        if (!callId) continue;
        calls.delete(callId);
        tasks.delete(taskId);
        consumed.add(taskId);
      }
      wake?.();
    } else if (event.type === "tool_use" && event.toolUseId && ANSWER_TOOLS.has(event.toolName)) {
      const detached = (event.toolInput as { run_in_background?: unknown } | undefined)?.run_in_background === true;
      if (!calls.has(event.toolUseId)) calls.set(event.toolUseId, { detached });
    } else if (event.type === "tool_result" && event.toolUseId && event.isError && !calls.get(event.toolUseId)?.taskId) {
      calls.delete(event.toolUseId);
      wake?.();
    } else if (event.type === "background_task_started" && event.origin === "bound" && event.toolUseId) {
      const call = calls.get(event.toolUseId);
      if (call && !call.taskId && !tasks.has(event.taskId) && !reports.has(event.taskId)) {
        call.taskId = event.taskId;
        tasks.set(event.taskId, event.toolUseId);
        wake?.();
      }
    } else if (event.type === "task_notification" && event.origin === "bound" && event.taskId && event.status !== "update") {
      const callId = tasks.get(event.taskId);
      if (callId && turnOpen && !event.collectedByTurn && !(event.reviewedAnswer && !event.suppressUserDelivery)) {
        settledInTurn.add(event.taskId);
      } else if (callId) {
        calls.delete(callId);
        tasks.delete(event.taskId);
        if (event.reviewedAnswer && !event.suppressUserDelivery) {
          reports.set(event.taskId, event);
          wake?.();
          return;
        }
        failure ||= !event.collectedByTurn;
        wake?.();
      } else if (reports.has(event.taskId)) return;
    }
    return deliver?.(event);
  };

  try {
    foreground = await run({ ...input, onEngineEvent: observe,
      teamworkBackgroundArtifactSignal: input.suppressAppDelivery ? undefined : teamworkBackgroundArtifactSignal });
    turnOpen = false;
    signal?.throwIfAborted();
    // A task settled inside the turn but not answered by its result has no later review.
    if ([...settledInTurn].some(taskId => tasks.has(taskId))) failure = true;
    if (!failure && pending()) {
      waiting = true;
      const sessionId = foreground.sessionId;
      void Promise.resolve().then(() => deliver?.({ type: "background_review_wait", status: "started", sessionId })).catch(() => undefined);
      await new Promise<void>(resolve => {
        let launchTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          clearTimeout(launchTimer);
          signal?.removeEventListener("abort", finish);
          wake = undefined;
          resolve();
        };
        signal?.addEventListener("abort", finish, { once: true });
        wake = () => {
          if (failure || !pending()) { finish(); return; }
          // An identified native job and its review follow Claude's own terminal
          // events. Silence is normal for a render and never expires that job.
          if (tasks.size) {
            clearTimeout(launchTimer);
            launchTimer = undefined;
          } else if (launchTimer === undefined) {
            // No native start receipt exists for the remaining launch intent.
            // Bound only this unconfirmed state so an orphan cannot hang the node.
            launchTimer = setTimeout(finish, ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS);
          }
        };
        if (signal?.aborted) finish();
        else wake();
      });
    }
    signal?.throwIfAborted();
    if (failure || pending()) throw new TeamworkBackgroundAnswerError();
    const { publishTeamworkBackgroundArtifacts, ...response } = foreground;
    if (!reports.size) return response;

    const queuedPaths = new Set([...reports.values()].flatMap(report => backgroundArtifactPaths(report.backgroundArtifacts ?? [])));
    // A successful individual review is held until every owned review is ready.
    // Publish each native group before allowing the final answer to trigger handoff.
    for (const [taskId, report] of reports) {
      if (!report.backgroundArtifacts?.length) continue;
      signal?.throwIfAborted();
      const published = await publishTeamworkBackgroundArtifacts?.(report).catch(() => undefined);
      if (published) reports.set(taskId, published);
      if (!published || published.note === "artifact_delivery_unconfirmed") {
        failure = true;
        signal?.throwIfAborted();
        throw new TeamworkBackgroundAnswerError();
      }
    }
    const text = await stripAlreadyDeliveredAppArtifacts([...reports.values()]
      .flatMap(report => [...(report.teamworkArtifactDirectives ?? []), report.text])
      .filter(Boolean).join("\n\n"), [], queuedPaths);
    signal?.throwIfAborted();
    beginReviewedAnswer();
    for (const taskId of reports.keys()) consumed.add(taskId);
    return { ...response, text: text || (queuedPaths.size ? hostT(input.locale, "附件已发送。") : "") };
  } catch (error) {
    throw withFailedTurnUsage(error, foreground?.usage);
  } finally {
    artifacts.abort();
    observing = false;
    const waitStatus = failure || pending() || signal?.aborted ? "cancelled" : "finished";
    const deliveries = [...reports].map(async ([taskId, { backgroundArtifacts, ...report }]) => deliver?.({
      ...report, settlesCurrentTurn: consumed.has(taskId),
      ...(backgroundArtifacts?.length ? { note: "artifact_delivery_unconfirmed" as const } : {}),
    }));
    if (waiting) deliveries.push(Promise.resolve().then(() => deliver?.({ type: "background_review_wait", status: waitStatus, sessionId: foreground?.sessionId })));
    // On stop or failure, buffered reviews remain visible in the original chat.
    // On success, the normal answer path delivers their content once.
    await Promise.allSettled(deliveries);
    calls.clear();
    tasks.clear();
    reports.clear();
  }
}
