import { BoundedJsonlDecoder } from "../runtime/bounded-jsonl-decoder.js";

type AcpStdout = {
  on(event: "data", listener: (chunk: Uint8Array | string | { toString(): string }) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export function createAcpReadable(stdout: AcpStdout, options: {
  maxFrameBytes: number;
  overflowMessage: string;
  invalidJsonMessage: (line: string) => string;
  onActivity: () => void;
  onFailure?: (error: Error) => void;
}): ReadableStream<unknown> {
  const decoder = new BoundedJsonlDecoder(options.maxFrameBytes, () => new Error(options.overflowMessage));
  let settled = false;
  let awaitingRecord = false;
  let terminalError: Error | undefined;
  const finishError = (controller: ReadableStreamDefaultController<unknown>, error: Error) => {
    terminalError = undefined;
    controller.error(error);
    options.onFailure?.(error);
  };

  return new ReadableStream<unknown>({
    start(controller) {
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        if (awaitingRecord) finishError(controller, error);
        else terminalError = error;
      };
      const consume = (read: () => Iterable<string>) => {
        try {
          for (const line of read()) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let value: unknown;
            try { value = JSON.parse(trimmed); }
            catch { fail(new Error(options.invalidJsonMessage(trimmed))); return; }
            awaitingRecord = false;
            controller.enqueue(value);
          }
        } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
      };
      stdout.on("data", chunk => {
        if (settled) return;
        options.onActivity();
        consume(() => decoder.records(chunk instanceof Uint8Array ? chunk : chunk.toString()));
      });
      stdout.on("error", fail);
      stdout.on("end", () => {
        if (settled) return;
        consume(() => decoder.end());
        if (!settled) { settled = true; controller.close(); }
      });
    },
    pull(controller) {
      if (terminalError) finishError(controller, terminalError);
      else awaitingRecord = true;
    },
    cancel() {
      settled = true;
      terminalError = undefined;
    },
    // Pull only when the reader needs another record. Erroring sooner would
    // discard valid records already queued before a malformed record.
  }, { highWaterMark: 0 });
}
