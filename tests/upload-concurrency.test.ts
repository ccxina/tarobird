import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CHUNK_BYTES } from "../src/client-protocol/index.js";
import { HubAttachments, attachmentFileId } from "../src/hub/attachments.js";
import { HubServer } from "../src/hub/server.js";
import { HubStore } from "../src/hub/store.js";
import { UPLOAD_CONCURRENCY, uploadFile, type UploadSource } from "../client/src/files.js";
import { HubHttpError } from "../client/src/http-error.js";

function sha256Hex(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function makeUploadSource(bytes: Buffer, name = "sample.bin", type = "application/octet-stream"): UploadSource {
  return {
    name,
    size: bytes.length,
    type,
    async readChunk(start: number, end: number) {
      return new Blob([bytes.subarray(start, end)], { type });
    },
  };
}

describe("concurrent client uploads and parallel Hub chunk staging", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "upload-concurrency-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("uploadFile uploads multiple chunks concurrently, reports monotonic progress, and matches streaming & WebCrypto SHA-256", async () => {
    const chunkBytes = 1024;
    const totalChunks = 6;
    const payload = randomBytes(chunkBytes * totalChunks + 333);
    const expectedHash = sha256Hex(payload);

    let inFlight = 0;
    let peakInFlight = 0;
    const uploaded = new Map<number, Buffer>();
    let createdHash = "";
    let completed = false;
    let releaseFirstWave: (() => void) | undefined;
    const firstWaveReady = new Promise<void>(resolve => { releaseFirstWave = resolve; });

    const connection = {
      state: { status: "online" as const, maxFileBytes: 64 * 1024 * 1024, audioRecordingMarkerAvailable: true },
      isClosed: false,
      subscribe: () => () => undefined,
      resume: () => undefined,
      beginFileTransfer: () => () => undefined,
      async http<T>(url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
        if (url === "/api/uploads" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { sha256: string; size: number };
          createdHash = parsed.sha256;
          expect(parsed.size).toBe(payload.length);
          return { id: "att_concurrent", chunkBytes } as T;
        }
        if (url === "/api/uploads/att_concurrent" && (!init?.method || init.method === "GET")) {
          return { complete: false, chunks: [...uploaded.keys()].sort((a, b) => a - b) } as T;
        }
        if (url.startsWith("/api/uploads/att_concurrent/") && init?.method === "PUT") {
          const index = Number(url.split("/").pop());
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          if (peakInFlight >= UPLOAD_CONCURRENCY) releaseFirstWave?.();
          await Promise.race([firstWaveReady, new Promise(resolve => setTimeout(resolve, 150))]);
          const body = init.body as Blob;
          uploaded.set(index, Buffer.from(await body.arrayBuffer()));
          inFlight--;
          return { ok: true } as T;
        }
        if (url === "/api/uploads/att_concurrent/complete" && init?.method === "POST") {
          completed = true;
          return { ok: true } as T;
        }
        throw new Error(`unexpected request ${init?.method ?? "GET"} ${url}`);
      },
    };

    const progressValues: number[] = [];
    const file = new File([payload], "photo.bin", { type: "application/octet-stream" });
    const id = await uploadFile(connection as never, "conv_1", file, fraction => progressValues.push(fraction));

    expect(id).toBe("att_concurrent");
    expect(completed).toBe(true);
    expect(createdHash).toBe(expectedHash);
    expect(peakInFlight).toBe(UPLOAD_CONCURRENCY);
    expect(uploaded.size).toBe(totalChunks + 1);
    const reassembled = Buffer.concat(Array.from({ length: totalChunks + 1 }, (_, i) => uploaded.get(i)!));
    expect(sha256Hex(reassembled)).toBe(expectedHash);
    for (let i = 1; i < progressValues.length; i++) {
      expect(progressValues[i]!).toBeGreaterThanOrEqual(progressValues[i - 1]!);
    }
    expect(progressValues.at(-1)).toBe(1);
  });

  test("uploadFile aborts sibling PUTs on transient error, reconciles receipts, and uploads only missing chunks", async () => {
    const chunkBytes = 1024;
    const payload = randomBytes(chunkBytes * 5);
    const accepted = new Set<number>();
    const putAttempts: number[] = [];
    let abortedSiblings = 0;
    let failOnce = true;

    const connection = {
      state: { status: "online" as const, maxFileBytes: 64 * 1024 * 1024, audioRecordingMarkerAvailable: false },
      isClosed: false,
      subscribe: () => () => undefined,
      resume: () => undefined,
      beginFileTransfer: () => () => undefined,
      async http<T>(url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
        if (url === "/api/uploads" && init?.method === "POST") {
          return { id: "att_retry", chunkBytes } as T;
        }
        if (url === "/api/uploads/att_retry" && (!init?.method || init.method === "GET")) {
          return { complete: false, chunks: [...accepted].sort((a, b) => a - b) } as T;
        }
        if (url.startsWith("/api/uploads/att_retry/") && init?.method === "PUT") {
          const index = Number(url.split("/").pop());
          putAttempts.push(index);
          if (failOnce && index === 1) {
            failOnce = false;
            await new Promise(resolve => setTimeout(resolve, 25));
            accepted.add(index);
            throw new HubHttpError(503, "temporarily_unavailable");
          }
          if (index === 0) {
            accepted.add(0);
            return { ok: true } as T;
          }
          if (index === 2 && !accepted.has(2) && putAttempts.filter(i => i === 2).length === 1) {
            // Stay in flight until sibling error aborts us.
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 200);
              init.signal?.addEventListener("abort", () => {
                clearTimeout(timer);
                abortedSiblings++;
                reject(new DOMException("Aborted", "AbortError"));
              }, { once: true });
            });
          }
          accepted.add(index);
          return { ok: true } as T;
        }
        if (url === "/api/uploads/att_retry/complete" && init?.method === "POST") {
          return { ok: true } as T;
        }
        throw new Error(`unexpected ${url}`);
      },
    };

    const id = await uploadFile(connection as never, "conv_1", makeUploadSource(payload), () => undefined, { concurrency: 3 });
    expect(id).toBe("att_retry");
    expect(abortedSiblings).toBeGreaterThanOrEqual(1);
    // Both the acknowledged chunk and the chunk whose response failed have receipts.
    expect(putAttempts.filter(i => i === 0)).toHaveLength(1);
    expect(putAttempts.filter(i => i === 1)).toHaveLength(1);
    expect(accepted.size).toBe(5);
  });

  test("Electron bounds concurrent PUTs and resumes a busy helper from confirmed receipts", async () => {
    vi.stubGlobal("window", { tarobotDesktop: {} });
    const accepted = new Set<number>();
    const attempts: number[][] = [];
    let inFlight = 0, peak = 0, retryPeak = 0, creates = 0, completes = 0;
    const connection = {
      state: { status: "online" }, isClosed: false, subscribe: () => () => undefined,
      beginFileTransfer: () => () => undefined,
      async http(url: string, init?: RequestInit) {
        if (url === "/api/uploads") { creates++; return { id: "att_busy", chunkBytes: 1024 }; }
        if (!init?.method) { attempts.push([]); return { complete: false, chunks: [...accepted] }; }
        if (url.endsWith("/complete")) { completes++; return {}; }
        const index = Number(url.split("/").at(-1));
        attempts.at(-1)!.push(index);
        inFlight++;
        if (attempts.length === 1) peak = Math.max(peak, inFlight);
        else retryPeak = Math.max(retryPeak, inFlight);
        try {
          // A sibling may commit while the worker handling this refusal is aborting.
          if (attempts.length === 1 && index === 1) throw new Error("native_helper_busy");
          await new Promise(resolve => setTimeout(resolve, 5));
          accepted.add(index);
          return {};
        } finally { inFlight--; }
      },
    };
    try {
      const value = await uploadFile(connection as never, "conv_1", makeUploadSource(randomBytes(4096)), () => {}, { concurrency: 4 });
      expect(value).toBe("att_busy");
      expect({ creates, completes, peak, retryPeak }).toEqual({ creates: 1, completes: 1, peak: 2, retryPeak: 1 });
      expect(attempts).toEqual([[0, 1], [1, 2, 3]]);
      expect(accepted.size).toBe(4);
    } finally { vi.unstubAllGlobals(); }
  });

  test.each([new Error("native_request_too_large"), new HubHttpError(403, "native_helper_busy")])(
    "a permanent error stays terminal during a desktop upload: %s", async error => {
      vi.stubGlobal("window", { tarobotDesktop: {} });
      const http = vi.fn().mockRejectedValueOnce(error).mockRejectedValue(new Error("unexpected retry"));
      const connection = {
        state: { status: "online" }, isClosed: false, subscribe: () => () => undefined,
        beginFileTransfer: () => () => undefined, http,
      };
      try {
        await expect(uploadFile(connection as never, "conv_1", makeUploadSource(randomBytes(12)), () => {})).rejects.toBe(error);
        expect(http).toHaveBeenCalledOnce();
      } finally { vi.unstubAllGlobals(); }
    },
  );

  test.each([64 * 1024, 0])("uploadFile falls back to one chunk on a shared %i B/s link and bounds outages", async bytesPerSecond => {
    vi.useFakeTimers();
    const accepted = new Set<number>();
    const inFlight = new Map<number, { sent: number; accept: () => void }>();
    const attempts: number[] = [];
    const progress: number[] = [];
    let serialRetries = 0;
    const sample = new Blob([new Uint8Array(CHUNK_BYTES)]);
    const file: UploadSource = {
      name: "slow.bin", type: sample.type, size: CHUNK_BYTES * 3,
      stagedSha256: "0".repeat(64), readChunk: async () => sample,
    };
    const connection = {
      state: { status: "online" },
      isClosed: false,
      subscribe: () => () => undefined,
      resume: () => undefined,
      beginFileTransfer: () => () => undefined,
      async http(url: string, init?: RequestInit) {
        if (url === "/api/uploads") return { id: "att_slow", chunkBytes: CHUNK_BYTES };
        if (!init?.method) return { complete: false, chunks: [...accepted] };
        if (url.endsWith("/complete")) {
          expect(accepted.size).toBe(3);
          return {};
        }
        const index = Number(url.split("/").at(-1));
        attempts.push(index);
        if (attempts.length > UPLOAD_CONCURRENCY && !inFlight.size) serialRetries++;
        return new Promise((resolve, reject) => {
          const remove = () => {
            inFlight.delete(index);
            clearTimeout(timer);
            init.signal?.removeEventListener("abort", abort);
          };
          const abort = () => { remove(); reject(new DOMException("Aborted", "AbortError")); };
          const timer = setTimeout(() => {
            remove();
            reject(new DOMException("Request timed out", "AbortError"));
          }, 300_000);
          init.signal?.addEventListener("abort", abort, { once: true });
          inFlight.set(index, { sent: 0, accept: () => { remove(); accepted.add(index); resolve({}); } });
        });
      },
    };
    const tick = setInterval(() => {
      if (!inFlight.size) return;
      const share = bytesPerSecond / inFlight.size;
      for (const transfer of inFlight.values()) {
        transfer.sent += share;
        if (transfer.sent >= CHUNK_BYTES) transfer.accept();
      }
    }, 1000);
    try {
      let result: { id: string } | { error: string } | undefined;
      void uploadFile(connection as never, "conv_1", file, value => progress.push(value))
        .then(id => { result = { id }; }, (error: Error) => { result = { error: error.message }; });
      await vi.advanceTimersByTimeAsync(700_000);
      if (bytesPerSecond > 0) {
        expect(result).toEqual({ id: "att_slow" });
        expect(attempts).toEqual([0, 1, 2, 0, 1, 2]);
        expect(serialRetries).toBe(3);
        expect(progress).toEqual([1 / 3, 2 / 3, 1]);
      } else {
        expect(result).toEqual({ error: "连接恢复超时，请重试上传。" });
        expect(attempts).toEqual([0, 1, 2, 0]);
        expect(progress).toEqual([]);
      }
      expect(inFlight.size).toBe(0);
    } finally {
      clearInterval(tick);
      vi.useRealTimers();
    }
  });

  test("uploadFile respects explicit AbortSignal across concurrent workers and never calls complete", async () => {
    const chunkBytes = 1024;
    const payload = randomBytes(chunkBytes * 4);
    const controller = new AbortController();
    let completeCalled = false;

    const connection = {
      state: { status: "online" as const, maxFileBytes: 64 * 1024 * 1024, audioRecordingMarkerAvailable: false },
      isClosed: false,
      subscribe: () => () => undefined,
      resume: () => undefined,
      beginFileTransfer: () => () => undefined,
      async http<T>(url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
        if (url === "/api/uploads" && init?.method === "POST") return { id: "att_abort", chunkBytes } as T;
        if (url === "/api/uploads/att_abort" && (!init?.method || init.method === "GET")) return { complete: false, chunks: [] } as T;
        if (url.startsWith("/api/uploads/att_abort/") && init?.method === "PUT") {
          return await new Promise<T>((_resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            init.signal?.addEventListener("abort", onAbort, { once: true });
            setTimeout(() => controller.abort(), 15);
          });
        }
        if (url === "/api/uploads/att_abort/complete") { completeCalled = true; return { ok: true } as T; }
        throw new Error(`unexpected ${url}`);
      },
    };

    await expect(uploadFile(connection as never, "conv_1", makeUploadSource(payload), () => undefined, { signal: controller.signal }))
      .rejects.toThrow();
    expect(completeCalled).toBe(false);
  });

  test("HubAttachments.putChunk supports parallel chunks and concurrent duplicate retries without temp-file collisions", async () => {
    const store = await HubStore.open(path.join(root, "hub"));
    const attachments = new HubAttachments(store, path.join(root, "hub"));
    await attachments.initialize();
    try {
      await store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','Alpha','fixture')");
      const conv = await store.createConversation("owner", ["alpha"], "Parallel Upload", "parallel-upload");
      const totalSize = CHUNK_BYTES * 3 + 12345;
      const full = randomBytes(totalSize);
      const chunks = [
        full.subarray(0, CHUNK_BYTES),
        full.subarray(CHUNK_BYTES, CHUNK_BYTES * 2),
        full.subarray(CHUNK_BYTES * 2, CHUNK_BYTES * 3),
        full.subarray(CHUNK_BYTES * 3),
      ];
      const created = await attachments.create("owner", {
        conversationId: conv.id,
        name: "large.bin",
        mime: "application/octet-stream",
        size: totalSize,
        sha256: sha256Hex(full),
      });

      // Upload all 4 chunks in parallel PLUS concurrent identical retries of chunk 0 and chunk 2.
      await Promise.all([
        attachments.putChunk("owner", created.id, 3, chunks[3]!),
        attachments.putChunk("owner", created.id, 0, chunks[0]!),
        attachments.putChunk("owner", created.id, 0, chunks[0]!),
        attachments.putChunk("owner", created.id, 2, chunks[2]!),
        attachments.putChunk("owner", created.id, 1, chunks[1]!),
        attachments.putChunk("owner", created.id, 2, chunks[2]!),
      ]);

      // Conflicting bytes for an already-accepted chunk must still be rejected with 409.
      const tampered = Buffer.from(chunks[1]!);
      tampered[0] ^= 0xff;
      await expect(attachments.putChunk("owner", created.id, 1, tampered)).rejects.toMatchObject({ status: 409, message: "chunk_conflict" });

      const completed = await attachments.complete("owner", created.id);
      expect(completed.complete).toBe(1);
      expect(completed.sha256).toBe(sha256Hex(full));

      // No orphan .tmp files remain after parallel staging + completion.
      const files = await readdir(attachments.directory);
      expect(files.filter(name => name.endsWith(".tmp"))).toEqual([]);
      expect(files).toContain(`${created.id}.blob`);

      // GC filename matcher recognizes unique per-write temp chunk filenames.
      expect(attachmentFileId(`${created.id}.0.chunk.123e4567-e89b-12d3-a456-426614174000.tmp`)).toBe(created.id);
      expect(attachmentFileId(`${created.id}.0.chunk.tmp`)).toBe(created.id);
      expect(attachmentFileId(`${created.id}.blob`)).toBe(created.id);
    } finally {
      await store.db.close();
    }
  });

  test("HubServer listener configures keepAliveTimeout >= 65s with headersTimeout > keepAliveTimeout", async () => {
    const hub = await HubServer.start({ stateDir: path.join(root, "hub-keepalive") });
    try {
      const server = (hub as unknown as { http: { keepAliveTimeout: number; headersTimeout: number } }).http;
      expect(server.keepAliveTimeout).toBeGreaterThanOrEqual(65_000);
      expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
    } finally {
      await hub.close();
    }
  });
});
