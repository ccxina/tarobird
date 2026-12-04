import { AcpHistoryReplay } from "./acp-history-replay.js";
import type { NativeHistoryRejection } from "./adapter.js";

export class KimiHistoryError extends Error {
  constructor(readonly reason: NativeHistoryRejection) { super(`Kimi history ${reason}`); }
}
export class KimiHistoryReplay extends AcpHistoryReplay {
  constructor(sessionId: string) { super(sessionId, () => new KimiHistoryError("not_ready")); }
}
export function kimiHistoryRejection(error: unknown): NativeHistoryRejection {
  if (error instanceof KimiHistoryError) return error.reason;
  const value = error as { message?: string; data?: { details?: string } };
  const text = `${value?.message ?? error} ${value?.data?.details ?? ""}`;
  if (/unknown session|session.*not found|no such session/i.test(text)) return "source_missing";
  if (/in use by another|busy|active turn|in.flight turn/i.test(text)) return "busy";
  if (/unsupported|method not found|does not support/i.test(text)) return "unsupported";
  return "not_ready";
}
