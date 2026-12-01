import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, readFileSync, statSync } from "node:fs";
import { open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import {
  customAgentArgSchema,
  customAgentCapabilitiesSchema,
  customAgentIdSchema,
  customAgentPathSchema,
  type CustomAgentCapabilities,
  type CustomAgentProbeInput,
  type CustomAgentProbeResult,
} from "../client-protocol/custom-agents.js";
import { killProcessTree } from "../codex/process-tree.js";
import { resolveEngineExecutable } from "./engine-process.js";

export class CustomAgentsReadError extends Error {
  constructor(message = "custom_agents_unavailable") {
    super(message);
    this.name = "CustomAgentsReadError";
  }
}

export const storedCustomAgentSchema = z.object({
  id: customAgentIdSchema,
  name: z.string().trim().min(1).max(80),
  protocol: z.literal("acp-stdio"),
  executable: customAgentPathSchema,
  args: z.array(customAgentArgSchema).max(32),
  cwd: z.string().trim().max(4096).optional(),
  verifiedAt: z.number().int().nonnegative().nullable(),
  capabilities: customAgentCapabilitiesSchema.nullable(),
}).strict();

export type StoredCustomAgent = z.infer<typeof storedCustomAgentSchema>;

export const storedCustomAgentsFileSchema = z.object({
  version: z.literal(1),
  agents: z.array(storedCustomAgentSchema).max(64),
  receipt: z.object({
    requestId: z.string(),
    revision: z.string(),
    fingerprint: z.string().optional(),
  }).nullable().default(null),
}).strict();

export type StoredCustomAgentsFile = z.infer<typeof storedCustomAgentsFileSchema>;

export function customAgentsFile(hostDir: string): string {
  return path.join(hostDir, "custom-agents.json");
}

export function customAgentsRevision(agents: readonly StoredCustomAgent[]): string {
  const canonical = [...agents]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((a) => ({
      id: a.id,
      name: a.name,
      protocol: a.protocol,
      executable: a.executable,
      args: a.args,
      cwd: a.cwd ?? "",
      verifiedAt: a.verifiedAt,
      capabilities: a.capabilities,
    }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 24);
}

export function readCustomAgentsFile(hostDir: string): StoredCustomAgentsFile {
  const file = customAgentsFile(hostDir);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, agents: [], receipt: null };
    }
    throw new CustomAgentsReadError();
  }
  try {
    return storedCustomAgentsFileSchema.parse(JSON.parse(raw));
  } catch {
    throw new CustomAgentsReadError();
  }
}

export function readCustomAgentById(hostDir: string, agentId: string): StoredCustomAgent | undefined {
  const stored = readCustomAgentsFile(hostDir);
  return stored.agents.find((agent) => agent.id === agentId);
}

export async function writeCustomAgentsFileAtomic(hostDir: string, data: StoredCustomAgentsFile): Promise<void> {
  const file = customAgentsFile(hostDir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const serialized = JSON.stringify(data, null, 2) + "\n";
  let handle;
  try {
    handle = await open(tmp, "wx", 0o600);
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmp, file);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

function sanitizeText(raw: string, max = 800): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim().slice(0, max);
}

export const SUPPORTED_ACP_PROTOCOL_VERSION = 1;
export const SUPPORTED_ACP_PROTOCOL_VERSIONS = new Set<number>([SUPPORTED_ACP_PROTOCOL_VERSION]);

/**
 * Stateful UTF-8 NDJSON line decoder safe across arbitrary stdout chunk
 * boundaries (including mid-codepoint CJK and 4-byte emoji splits).
 */
export function createUtf8LineDecoder(): {
  push(chunk: Buffer | string): string[];
  flush(): string[];
} {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  const drain = (flushRemaining: boolean): string[] => {
    const lines: string[] = [];
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) lines.push(line);
      nl = buf.indexOf("\n");
    }
    if (flushRemaining) {
      const tail = buf.trim();
      buf = "";
      if (tail) lines.push(tail);
    }
    return lines;
  };
  return {
    push(chunk: Buffer | string): string[] {
      buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
      return drain(false);
    },
    flush(): string[] {
      buf += decoder.end();
      return drain(true);
    },
  };
}

export function isValidAcpJsonRpcEnvelope(parsed: Record<string, unknown>): boolean {
  if (parsed.jsonrpc !== "2.0") return false;
  if ("result" in parsed && "error" in parsed) return false;
  return true;
}

/**
 * Strict JSON-RPC 2.0 §5 response validation: a response object MUST have
 * `jsonrpc: "2.0"` and MUST contain EITHER `result` OR a well-formed `error`
 * (`{ code: integer, message: string }`), never both and never neither.
 */
export function isValidAcpJsonRpcResponse(parsed: Record<string, unknown>): boolean {
  if (parsed.jsonrpc !== "2.0") return false;
  const hasResult = Object.prototype.hasOwnProperty.call(parsed, "result");
  const hasError = Object.prototype.hasOwnProperty.call(parsed, "error");
  if (hasResult === hasError) return false;
  if (hasError) {
    const err = parsed.error;
    if (!err || typeof err !== "object" || Array.isArray(err)) return false;
    const rec = err as Record<string, unknown>;
    if (typeof rec.code !== "number" || !Number.isInteger(rec.code)) return false;
    if (typeof rec.message !== "string") return false;
  }
  return true;
}

export function parseAcpInitializeCapabilities(result: Record<string, unknown>): CustomAgentCapabilities | null {
  const pv = result.protocolVersion;
  const protocolVersion = typeof pv === "number" && Number.isInteger(pv) && SUPPORTED_ACP_PROTOCOL_VERSIONS.has(pv)
    ? pv
    : null;
  if (protocolVersion === null) return null;

  const caps = (result.agentCapabilities && typeof result.agentCapabilities === "object"
    ? result.agentCapabilities
    : {}) as Record<string, unknown>;
  const sessionCaps = (caps.sessionCapabilities && typeof caps.sessionCapabilities === "object"
    ? caps.sessionCapabilities
    : {}) as Record<string, unknown>;
  const promptCaps = (caps.promptCapabilities && typeof caps.promptCapabilities === "object"
    ? caps.promptCapabilities
    : {}) as Record<string, unknown>;
  const permCaps = (caps.permissionCapabilities && typeof caps.permissionCapabilities === "object"
    ? caps.permissionCapabilities
    : {}) as Record<string, unknown>;
  const info = (result.agentInfo && typeof result.agentInfo === "object"
    ? result.agentInfo
    : {}) as Record<string, unknown>;

  const rawModels = Array.isArray(caps.models)
    ? caps.models
    : Array.isArray(result.models)
      ? result.models
      : [];
  const models: Array<{ id: string; label?: string }> = [];
  for (const item of rawModels) {
    if (typeof item === "string" && item.trim()) {
      models.push({ id: item.trim() });
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : typeof rec.modelId === "string" ? rec.modelId.trim() : "";
      if (!id) continue;
      const label = typeof rec.label === "string" ? rec.label.trim() : typeof rec.name === "string" ? rec.name.trim() : undefined;
      models.push({ id, ...(label ? { label } : {}) });
    }
    if (models.length >= 128) break;
  }

  return customAgentCapabilitiesSchema.parse({
    protocolVersion,
    ...(typeof info.name === "string" && info.name.trim() ? { agentName: info.name.trim().slice(0, 128) } : {}),
    ...(typeof info.title === "string" && info.title.trim() ? { agentTitle: info.title.trim().slice(0, 128) } : {}),
    ...(typeof info.version === "string" && info.version.trim() ? { agentVersion: info.version.trim().slice(0, 64) } : {}),
    loadSession: caps.loadSession === true,
    listSessions: sessionCaps.list === true || (typeof sessionCaps.list === "object" && sessionCaps.list !== null),
    toolApprovals: caps.toolApprovals === true || permCaps.requestPermission === true,
    modelSelection: caps.modelSelection === true || models.length > 0,
    models,
    imagePrompt: promptCaps.image === true,
    audioPrompt: promptCaps.audio === true,
    embeddedContext: promptCaps.embeddedContext === true,
  });
}

export async function probeCustomAcpAgent(
  input: CustomAgentProbeInput,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; fallbackCwd?: string } = {},
): Promise<CustomAgentProbeResult> {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 8000;

  // 1. Validate executable exists and is runnable on this Host.
  const resolved = resolveEngineExecutable(input.executable, env);
  if (!resolved) {
    if (path.isAbsolute(input.executable)) {
      try {
        const info = statSync(input.executable);
        if (!info.isFile()) {
          return { ok: false, code: "executable_not_executable", message: "The specified path is not an executable file." };
        }
        try {
          accessSync(input.executable, fsConstants.X_OK);
        } catch {
          return { ok: false, code: "executable_not_executable", message: "The file exists on this Host but does not have execute permission." };
        }
      } catch {
        return { ok: false, code: "executable_not_found", message: "Executable was not found on this Host." };
      }
    }
    return { ok: false, code: "executable_not_found", message: "Executable was not found in Host PATH or at the specified path." };
  }

  // 2. Validate optional working directory on this Host.
  let effectiveCwd = options.fallbackCwd ?? process.cwd();
  if (input.cwd && input.cwd.trim()) {
    const trimmedCwd = input.cwd.trim();
    if (!path.isAbsolute(trimmedCwd)) {
      return { ok: false, code: "cwd_not_found", message: "Working directory must be an absolute path on this Host." };
    }
    const okDir = await stat(trimmedCwd).then((s) => s.isDirectory(), () => false);
    if (!okDir) {
      return { ok: false, code: "cwd_not_found", message: "Working directory does not exist on this Host." };
    }
    effectiveCwd = trimmedCwd;
  }

  // 3. Spawn child directly (shell: false) and run ACP JSON-RPC 2.0 `initialize` handshake.
  return new Promise<CustomAgentProbeResult>((resolvePromise) => {
    let settled = false;
    let stderrBuf = "";
    const stderrDecoder = new StringDecoder("utf8");
    const stdoutDecoder = createUtf8LineDecoder();
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (result: CustomAgentProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child?.pid) void killProcessTree(child.pid, { graceMs: 150 }).catch(() => undefined);
      else try { child?.kill(); } catch {}
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        code: "handshake_timeout",
        message: "The process started, but did not respond to ACP initialize within the timeout.",
        ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
      });
    }, timeoutMs);
    timer.unref();

    try {
      child = spawn(resolved, input.args, {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        env,
        cwd: effectiveCwd,
        windowsHide: true,
      });
    } catch (error) {
      finish({
        ok: false,
        code: "spawn_failed",
        message: sanitizeText(error instanceof Error ? error.message : "Failed to start process."),
      });
      return;
    }

    child.once("error", (error) => {
      finish({
        ok: false,
        code: "spawn_failed",
        message: sanitizeText(error.message || "Failed to start process."),
        ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
      });
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const decoded = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      stderrBuf = (stderrBuf + decoded).slice(-2048);
    });
    child.stderr?.on("end", () => {
      const tail = stderrDecoder.end();
      if (tail) stderrBuf = (stderrBuf + tail).slice(-2048);
    });

    const handleStdoutLines = (lines: string[]) => {
      for (const line of lines) {
        if (settled) return;
        let parsed: Record<string, unknown>;
        try {
          const val = JSON.parse(line);
          if (!val || typeof val !== "object" || Array.isArray(val)) throw new Error("non_object");
          parsed = val as Record<string, unknown>;
        } catch {
          finish({
            ok: false,
            code: "protocol_incompatible",
            message: "Output on stdout is not valid ACP JSON-RPC 2.0 NDJSON.",
            ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
          });
          return;
        }
        if (!isValidAcpJsonRpcEnvelope(parsed)) {
          finish({
            ok: false,
            code: "protocol_incompatible",
            message: "ACP stdout message is not a valid JSON-RPC 2.0 envelope.",
            ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
          });
          return;
        }
        if (parsed.id !== 1) continue;
        if (!isValidAcpJsonRpcResponse(parsed)) {
          finish({
            ok: false,
            code: "protocol_incompatible",
            message: "ACP initialize response must contain either a result or a valid JSON-RPC 2.0 error object.",
            ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
          });
          return;
        }
        if (parsed.error && typeof parsed.error === "object") {
          const errMsg = typeof (parsed.error as Record<string, unknown>).message === "string"
            ? String((parsed.error as Record<string, unknown>).message)
            : "ACP initialize returned a JSON-RPC error.";
          finish({
            ok: false,
            code: "protocol_incompatible",
            message: sanitizeText(errMsg),
            ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
          });
          return;
        }
        if (!parsed.result || typeof parsed.result !== "object" || Array.isArray(parsed.result)) {
          finish({
            ok: false,
            code: "protocol_incompatible",
            message: "ACP initialize response did not contain a valid result object.",
            ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
          });
          return;
        }
        const capabilities = parseAcpInitializeCapabilities(parsed.result as Record<string, unknown>);
        if (!capabilities) {
          finish({
            ok: false,
            code: "protocol_incompatible",
            message: `ACP initialize response returned an unsupported protocolVersion (supported: ${[...SUPPORTED_ACP_PROTOCOL_VERSIONS].join(", ")}).`,
            ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
          });
          return;
        }
        finish({
          ok: true,
          resolvedExecutable: resolved,
          capabilities,
          elapsedMs: Math.max(0, Date.now() - startedAt),
        });
        return;
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      handleStdoutLines(stdoutDecoder.push(chunk));
    });
    child.stdout?.on("end", () => {
      handleStdoutLines(stdoutDecoder.flush());
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      finish({
        ok: false,
        code: "process_exited",
        message: `Process exited before completing ACP initialize (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
        ...(stderrBuf ? { stderrTail: sanitizeText(stderrBuf) } : {}),
      });
    });

    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "tarobird", version: "1.7.0" },
      },
    }) + "\n";
    try {
      child.stdin?.write(request);
    } catch (error) {
      finish({
        ok: false,
        code: "spawn_failed",
        message: sanitizeText(error instanceof Error ? error.message : "Failed to write ACP initialize request."),
      });
    }
  });
}
