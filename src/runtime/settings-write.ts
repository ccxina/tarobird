import { randomUUID } from "node:crypto";
import { open, rename, unlink, writeFile } from "node:fs/promises";

export type SettingsWriteCancellation = {
  signal?: AbortSignal;
  deadlineAt?: number;
  onCommitStart?: () => () => void;
};

export function assertSettingsWriteActive(cancel?: SettingsWriteCancellation): void {
  if (cancel?.signal?.aborted) throw (cancel.signal.reason instanceof Error ? cancel.signal.reason : new Error("gateway_call_timeout"));
  if (cancel?.deadlineAt !== undefined && Date.now() >= cancel.deadlineAt) throw new Error("gateway_call_timeout");
}

export async function writeSettingsJsonAtomically(
  file: string,
  config: unknown,
  cancel?: SettingsWriteCancellation,
  checkCommit?: () => void,
): Promise<void> {
  assertSettingsWriteActive(cancel);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    assertSettingsWriteActive(cancel);
    const handle = await open(temporary, "r+");
    try {
      assertSettingsWriteActive(cancel);
      await handle.sync();
    } finally {
      await handle.close();
    }
    assertSettingsWriteActive(cancel);
    checkCommit?.();
    const endCommit = cancel?.onCommitStart?.();
    try {
      await rename(temporary, file);
    } finally {
      endCommit?.();
    }
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
