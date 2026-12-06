import type { EngineTask } from "../client-protocol/engine-tasks.js";
import type { EngineStreamEvent } from "../codex/adapter.js";

type EventSink = (event: EngineStreamEvent) => void | Promise<void>;
const inputBySink = new WeakMap<EventSink, string>();
const inputByTask = new WeakMap<EngineTask, string>();

export function bindTaskEventSink(sink: EventSink, messageId?: string): EventSink {
  if (messageId) inputBySink.set(sink, messageId);
  return sink;
}

export function taskEventInput(sink?: EventSink): string | undefined {
  return sink && inputBySink.get(sink);
}

/** This ownership evidence stays in the worker. An App task snapshot is display-only. */
export function bindEngineTask<T extends EngineTask>(task: T, messageId?: string): T {
  if (messageId) inputByTask.set(task, messageId);
  return task;
}

export function engineTaskInput(task: EngineTask): string | undefined {
  return inputByTask.get(task);
}
