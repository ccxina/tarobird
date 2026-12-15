import { t } from "./i18n.js";
import { rememberUploadedAttachment } from "./pending-messages.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { CHUNK_BYTES, MAX_FILE_BYTES } from "../../src/client-protocol/index.js";
import type { HubConnection } from "./connection.js";
import { HubHttpError, transientUploadError } from "./http-error.js";
import { isElectron } from "./desktop-bridge.js";
import { isRecordedVoiceFile } from "./voice-recording-marker.js";

export type UploadSource = Pick<File, "name" | "size" | "type"> & {
  readChunk(start: number, end: number): Promise<Blob>;
  /** Set only for a prepared immutable file from the native share inbox. */
  stagedSha256?: string;
};
export const UPLOAD_CONCURRENCY = 3;
const WEBCRYPTO_HASH_MAX_BYTES = 32 * 1024 * 1024;
type UploadConnection = Pick<HubConnection, "state" | "subscribe" | "http" | "resume" | "isClosed" | "beginFileTransfer">;
export type UploadOptions = { signal?: AbortSignal; recovering?: (value: boolean) => void; concurrency?: number; initPath?: string };
export function formatFileLimit(bytes: number): string {
  const unit = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : bytes >= 1024 ? 1 : 0;
  return `${Number((bytes / 1024 ** unit).toFixed(2))} ${["B", "KiB", "MiB", "GiB"][unit]}`;
}
function checkFileSize(connection: UploadConnection, file: Pick<File, "name" | "size">): void {
  const maximum = connection.state.maxFileBytes ?? MAX_FILE_BYTES;
  if (file.size > maximum) throw new Error(t("{0} 超过单个附件上限 {1}，请选择较小文件或调整 Hub 设置。", file.name, formatFileLimit(maximum)));
}
function checkUpload(connection: UploadConnection, signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error(t("上传已取消，已完成的分块会保留。"));
  if (connection.isClosed) throw new Error(connection.state.error ?? t("连接已关闭，上传已停止。"));
}
function waitOnline(connection: UploadConnection, deadline: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown) => { clearTimeout(timer); unsubscribe(); signal?.removeEventListener("abort", check); if (error) reject(error); else resolve(); };
    const check = () => { try { checkUpload(connection, signal); if (connection.state.status === "online") finish(); } catch (error) { finish(error); } };
    const timer = setTimeout(() => finish(new Error(t("连接恢复超时，请重试上传。"))), Math.max(0, deadline - Date.now()));
    const unsubscribe = connection.subscribe(check); signal?.addEventListener("abort", check, { once: true }); check();
  });
}
function backoff(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => { const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }; const timer = setTimeout(done, 500); signal?.addEventListener("abort", done, { once: true }); if (signal?.aborted) done(); });
}
async function hashFile(
  file: File | UploadSource,
  read: (start: number, end: number) => Promise<Blob>,
  check: () => void,
): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  const maxDirect = "readChunk" in file ? CHUNK_BYTES : WEBCRYPTO_HASH_MAX_BYTES;
  if (subtle && typeof subtle.digest === "function" && file.size <= maxDirect) {
    check();
    const blob = "readChunk" in file ? await read(0, file.size) : file;
    const buffer = await blob.arrayBuffer();
    check();
    try {
      const digest = await subtle.digest("SHA-256", buffer);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fall back to pure-JS SHA-256 when WebCrypto is unavailable (e.g. non-secure context).
      return bytesToHex(sha256(new Uint8Array(buffer)));
    }
  }
  const hash = sha256.create();
  for (let start = 0; start < file.size; start += CHUNK_BYTES) {
    check();
    hash.update(new Uint8Array(await (await read(start, start + CHUNK_BYTES)).arrayBuffer()));
  }
  return bytesToHex(hash.digest());
}
function chunkLength(fileSize: number, chunkBytes: number, index: number): number {
  return Math.max(0, Math.min(chunkBytes, fileSize - index * chunkBytes));
}
export async function uploadFile(connection: UploadConnection, conversationId: string, file: File | UploadSource, progress: (fraction: number) => void, options: UploadOptions = {}): Promise<string> {
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error(t("文件不能为空，且大小必须有效。"));
  const rawConcurrency = options.concurrency ?? UPLOAD_CONCURRENCY;
  // Electron encodes each 8 MiB chunk as ~10.7 MiB of base64. Three
  // writes can overflow the helper's 24 MiB pipe budget before it drains.
  const desktop = isElectron();
  let concurrency = Math.max(1, Math.min(desktop ? 2 : 4, Math.floor(Number.isFinite(rawConcurrency) ? rawConcurrency : UPLOAD_CONCURRENCY)));
  // Other transfers can still fill that pipe. Only retry the local refusal
  // here, within the upload's existing receipt, deadline and cancellation loop.
  const retryable = (error: unknown) => transientUploadError(error)
    || (desktop && error instanceof Error && !(error instanceof HubHttpError) && error.message === "native_helper_busy");
  const release = connection.beginFileTransfer();
  try {
    // Wait for the authenticated Hub policy before hashing potentially large
    // files. A reconnect can change the policy while retaining chunk receipts.
    checkUpload(connection, options.signal);
    if (connection.state.status !== "online") options.recovering?.(true);
    await waitOnline(connection, Date.now() + 300_000, options.signal);
    options.recovering?.(false); checkFileSize(connection, file);
    const read = async (start: number, end: number) => {
      try { return "readChunk" in file ? await file.readChunk(start, Math.min(file.size, end)) : file.slice(start, end); }
      catch (cause) { throw new Error(t("文件读取失败，请重新选择文件。"), { cause }); }
    };
    let fileHash = "readChunk" in file ? file.stagedSha256 : undefined;
    if (!fileHash || !/^[0-9a-f]{64}$/.test(fileHash)) {
      fileHash = await hashFile(file, read, () => checkUpload(connection, options.signal));
    }
    const mime = (file.type.split(";")[0] || "application/octet-stream").trim();
    const metadata = JSON.stringify({ conversationId, name: file.name, mime, size: file.size, sha256: fileHash, ...(connection.state.audioRecordingMarkerAvailable && /^audio\//i.test(mime) ? { recording: isRecordedVoiceFile(file) } : {}) });
    let id: string | undefined, chunkBytes = CHUNK_BYTES, failedSince: number | undefined, confirmed = 0;
    for (;;) {
      checkUpload(connection, options.signal);
      if (connection.state.status !== "online") options.recovering?.(true);
      await waitOnline(connection, (failedSince ?? Date.now()) + 300_000, options.signal);
      checkFileSize(connection, file);
      try {
        if (!id) {
          const created = await connection.http<{ id: string; chunkBytes?: number }>(options.initPath ?? "/api/uploads", { method: "POST", body: metadata, signal: options.signal });
          id = created.id;
          if (typeof created.chunkBytes === "number" && Number.isSafeInteger(created.chunkBytes) && created.chunkBytes > 0 && created.chunkBytes <= CHUNK_BYTES) {
            chunkBytes = created.chunkBytes;
          }
        }
        const state = await connection.http<{ complete: boolean; chunks: number[] }>(`/api/uploads/${id}`, { signal: options.signal });
        options.recovering?.(false);
        if (state.complete) { rememberUploadedAttachment(connection, id, file); progress(1); return id; }
        // Always reconcile receipts after a failed request. The server may have
        // durably accepted a chunk even though its response was lost.
        const totalChunks = Math.ceil(file.size / chunkBytes);
        const completed = new Set<number>(state.chunks.filter((index) => Number.isSafeInteger(index) && index >= 0 && index < totalChunks));
        const emitProgress = () => {
          let done = 0;
          for (const index of completed) done += chunkLength(file.size, chunkBytes, index);
          if (done > confirmed) { confirmed = done; failedSince = undefined; progress(Math.min(1, confirmed / file.size)); }
        };
        emitProgress();
        const missing: number[] = [];
        for (let index = 0; index < totalChunks; index++) {
          if (!completed.has(index)) missing.push(index);
        }
        if (missing.length > 0) {
          const attemptAbort = new AbortController();
          const forwardAbort = () => attemptAbort.abort(options.signal?.reason);
          options.signal?.addEventListener("abort", forwardAbort, { once: true });
          if (options.signal?.aborted) forwardAbort();
          let cursor = 0;
          let firstError: unknown;
          const worker = async () => {
            while (cursor < missing.length) {
              if (attemptAbort.signal.aborted) return;
              const index = missing[cursor++]!;
              try {
                checkUpload(connection, options.signal);
                const start = index * chunkBytes;
                const body = await read(start, start + chunkBytes);
                if (attemptAbort.signal.aborted) return;
                await connection.http(`/api/uploads/${id}/${index}`, { method: "PUT", body, signal: attemptAbort.signal });
                completed.add(index);
                emitProgress();
              } catch (error) {
                if (firstError === undefined) { firstError = error; attemptAbort.abort(error); }
                return;
              }
            }
          };
          const count = Math.min(concurrency, missing.length);
          try {
            await Promise.all(Array.from({ length: count }, worker));
          } finally {
            options.signal?.removeEventListener("abort", forwardAbort);
          }
          if (firstError !== undefined) {
            // Requests on a shared slow link can exhaust their individual
            // deadlines together. Reconcile receipts and give each remaining
            // chunk the full uplink on the next attempt.
            if (count > 1 && retryable(firstError)) concurrency = 1;
            throw firstError;
          }
          checkUpload(connection, options.signal);
        }
        await connection.http(`/api/uploads/${id}/complete`, { method: "POST", signal: options.signal }); rememberUploadedAttachment(connection, id, file); return id;
      } catch (error) {
        checkUpload(connection, options.signal);
        if (!retryable(error)) throw error;
        failedSince ??= Date.now(); if (Date.now() - failedSince >= 300_000) throw new Error(t("连接恢复超时，请重试上传。"));
        options.recovering?.(true);
        if (error instanceof HubHttpError && error.status === 401) connection.resume(true);
        await backoff(options.signal);
      }
    }
  } finally { options.recovering?.(false); release(); }
}
