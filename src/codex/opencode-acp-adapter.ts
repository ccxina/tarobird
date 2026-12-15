import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  client as acpClient,
  CreateElicitationRequest as CreateElicitationRequestGuard,
  methods as acpMethods,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type ElicitationContentValue,
  type ElicitationPropertySchema,
  type InitializeResponse,
  type McpServer,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type Stream,
} from "@agentclientprotocol/sdk/unstable";

import { raceAbort } from "../runtime/abort-race.js";
import { spawnEngine } from "../runtime/engine-process.js";
import { isLogicalSessionId } from "../runtime/logical-session.js";
import {
  fromOpenCodeEffort,
  toOpenCodeEffort,
} from "../runtime/opencode-model-discovery.js";
import { resolveSearchRoutingSync, SEARCH_CREDENTIAL_KEYS } from "../runtime/search-routing.js";
import { bindEngineTask, taskEventInput } from "../runtime/task-input.js";
import { APP_STOP_PROCESS_GRACE_MS, appStopKillOptions } from "../runtime/turn-cancellation.js";
import type { EngineTask, EngineTaskControlResult, EngineTaskSnapshot } from "../client-protocol/engine-tasks.js";
import type { RunScope } from "../client-protocol/run.js";
import { resolveApprovalModeForEngine, type ApprovalMode } from "../state/approval-mode.js";
import {
  readValidatedConfigFile,
  resolveEngineOverride,
  unsupportedEngineEffortError,
} from "../state/instance-config.js";
import { resolveSearchMcpServerInvocation } from "../../deepseek-harness-plugin/src/search-mcp-server.js";
import { RECORDED_DIFF_MAX_CHARS, unifiedPatchFromTexts } from "../core/recorded-diff.js";
import { AcpHistoryReplay } from "./acp-history-replay.js";
import { createAcpReadable } from "./acp-jsonl-stream.js";
import {
  EngineIncompleteResponseError,
  EngineSteeringRejectedError,
  EngineTurnCancelledError,
  withFailedTurnUsage,
  type AdapterUsage,
  type CodexAdapter,
  type CodexAdapterResponse,
  type CodexSessionHandle,
  type CodexUserMessageInput,
  type EngineApprovalDecision,
  type EngineApprovalRequest,
  type EngineContextUsage,
  type EngineSessionRestartOptions,
  type EngineSessionRestartResult,
  type EngineSideSession,
  type EngineStreamEvent,
  type ExternalSessionInfo,
  type NativeHistoryRejection,
  type NativeHistoryResult,
  type NativeHistoryState,
  type ScopedEngineEvent,
  type SideCapability,
} from "./adapter.js";
import { EngineSessionRestarts, observeEngineProcessExit } from "./engine-session-restart.js";
import type { SteeringApplication } from "../client-protocol/steering-outcome.js";
import {
  ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS,
  ENGINE_DEFAULT_TURN_TIMEOUT_MS,
} from "./engine-timeouts.js";
import { killProcessTree } from "./process-tree.js";
import { sideAttachmentPrompt } from "./side-attachments.js";
import { renderPrivateTurnInstructions } from "./turn-instructions.js";

type SpawnOptions = {
  stdio: ["pipe", "pipe", "pipe"];
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  windowsHide?: boolean;
};

type OpenCodeReadable = {
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

type OpenCodeWritable = {
  write(chunk: string, callback?: (error?: Error | null) => void): boolean;
  end?(callback?: () => void): void;
  destroy?(error?: Error): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
};

export type OpenCodeAcpChildProcess = {
  pid?: number;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  stdin?: OpenCodeWritable;
  stdout?: OpenCodeReadable;
  stderr?: OpenCodeReadable;
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "exit" | "close", listener: (code: number | null, signal?: NodeJS.Signals | null) => void): void;
};

export type SpawnOpenCodeAcp = (command: string, args: string[], options: SpawnOptions) => OpenCodeAcpChildProcess;

export type OpenCodeAcpAdapterOptions = {
  childEnv?: NodeJS.ProcessEnv;
  configPath?: string;
  workspacePath: string;
  mcpServers?: McpServer[];
  spawnFn?: SpawnOpenCodeAcp;
  killProcessTreeFn?: (pid: number | undefined, options?: { graceMs: number }) => void;
  initializeTimeoutMs?: number;
  closeTimeoutMs?: number;
  cancelGraceMs?: number;
  steerTimeoutMs?: number;
  wakeQuietMs?: number;
  idleWorkerTtlMs?: number;
  idleSweepIntervalMs?: number;
  turnTimeoutMs?: number | null;
  inactivityTimeoutMs?: number | null;
};

type OpenCodeGoalState = {
  id?: string;
  objective: string;
  status: string;
  reason?: string;
  rounds?: number;
  maxRounds?: number;
  updatedAt?: number;
};

type OpenCodeWakeState = {
  text: string;
  openTools: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  owner?: CodexUserMessageInput["onEngineEvent"];
  startedAt: number;
  launchedSubagents: Set<string>;
};

type OpenCodeSubagentStatus = "running" | "done" | "error" | "stopped" | "unknown";

type ChildSessionMeta = {
  childSessionId: string;
  parentSessionId?: string;
  parentToolCallId?: string;
  depth?: number;
  title?: string;
  status?: string;
  explicitObject: boolean;
};

type PendingSubagentTool = {
  toolCallId: string;
  label?: string;
  rawInput?: unknown;
  background: boolean;
  startedAt: number;
  turn?: Turn;
};

type OpenCodeSubagent = {
  childSessionId: string;
  taskId: string;
  scope: RunScope;
  rootScope?: RunScope;
  parentSubagentId?: string;
  parentToolCallId?: string;
  turn?: Turn;
  owner?: CodexUserMessageInput["onEngineEvent"];
  ownerBound: boolean;
  sourceInputId?: string;
  label: string;
  hasExplicitLabel: boolean;
  background: boolean;
  detached: boolean;
  status: OpenCodeSubagentStatus;
  closed: boolean;
  userStopped: boolean;
  stoppedLaunches?: Set<string>;
  stoppedWithoutParent?: boolean;
  pendingResumeId?: string;
  stopping: boolean;
  activation: number;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  lastChildUpdateAt: number;
  hadToolCall: boolean;
  emittedAssistantText: boolean;
  launchParentMessageId?: string;
  parentProgressedAfterAnswer: boolean;
  assistantProgress: string;
  progress?: string;
  tools: Map<string, ToolState>;
  finishedTools: Set<string>;
  emitChain: Promise<void>;
};

type SelectOption = { value: string; name?: string };
type ConfigSelect = { id: string; category?: string | null; currentValue?: string; options: SelectOption[] };

type CapturedAcpDiff = {
  path: string;
  oldText?: string | null;
  newText: string;
};

type ToolState = {
  id: string;
  name: string;
  kind?: string;
  title?: string;
  rawInput?: unknown;
  status: string;
  emittedUse: boolean;
  emittedResult: boolean;
  emittedPermission: boolean;
  lastOutput?: string;
  locationPath?: string;
  diffs?: CapturedAcpDiff[];
};

type Turn = {
  worker: Worker;
  text: string;
  usage: AdapterUsage | undefined;
  costBaselineUsd: number | undefined;
  latestCostUsd: number | undefined;
  toolSeen: boolean;
  lastParentMessageId?: string;
  locale?: CodexUserMessageInput["locale"];
  onProgress?: CodexUserMessageInput["onProgress"];
  onEngineEvent?: CodexUserMessageInput["onEngineEvent"];
  onApprovalRequest?: CodexUserMessageInput["onApprovalRequest"];
  approvals: AbortController;
  eventChain: Promise<void>;
  stopRequested: boolean;
  stopReason?: Error;
  goalAction?: "set" | "pause" | "resume" | "clear";
  goalObjective?: string;
  stopKillOptions?: { graceMs: number };
  stopTimer?: ReturnType<typeof setTimeout>;
  totalTimer?: ReturnType<typeof setTimeout>;
  inactivityTimer?: ReturnType<typeof setTimeout>;
  abortCleanup?: () => void;
  timeoutsDisabled: boolean;
  done: boolean;
  resolve: (response: CodexAdapterResponse) => void;
  reject: (error: Error) => void;
};

type Worker = {
  child: OpenCodeAcpChildProcess;
  connection: ClientConnection;
  initialized?: InitializeResponse;
  sessionId: string | null;
  workspacePath: string;
  approvalMode: ApprovalMode;
  launchKey: string;
  configOptions: ConfigSelect[];
  defaultModel?: string;
  currentModeId?: string;
  goal?: OpenCodeGoalState | null;
  appliedInstructions?: string;
  announceSession: boolean;
  turn: Turn | null;
  lastTurnHandler?: CodexUserMessageInput["onEngineEvent"];
  wake: OpenCodeWakeState | null;
  reserved: boolean;
  // A cancelled caller can leave a config write in flight on this shared ACP session.
  configDrain?: Promise<void>;
  tools: Map<string, ToolState>;
  finishedTools: Set<string>;
  subagents: Map<string, OpenCodeSubagent>;
  subagentByTaskId: Map<string, OpenCodeSubagent>;
  subagentByParentToolId: Map<string, OpenCodeSubagent>;
  pendingSubagentTools: Map<string, PendingSubagentTool>;
  pendingPermissions: number;
  contextUsage?: { used: number; size: number };
  sessionCostUsd?: number;
  stderrTail: string;
  lastActivityAt: number;
  removed: boolean;
  rejectStart?: (error: Error) => void;
  closing?: Promise<void>;
  exited: boolean;
  failure?: Error;
};

type ElicitationOption = { label: string; value: string; description?: string };

class AcpTimeoutError extends Error {}

class OpenCodeHistoryError extends Error {
  constructor(readonly reason: NativeHistoryRejection) {
    super(`OpenCode history ${reason}`);
  }
}

const MAX_ACP_LINE_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_TAIL_CHARS = 8_000;
const MAX_INSTRUCTIONS_CHARS = 16_000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const DEFAULT_CANCEL_GRACE_MS = 10_000;
const DEFAULT_STEER_TIMEOUT_MS = 8_000;
const DEFAULT_WAKE_QUIET_MS = 2_000;
const DEFAULT_IDLE_WORKER_TTL_MS = 2 * 60 * 60_000;
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60_000;
const MAX_NATIVE_COMMANDS = 500;
const MAX_FINISHED_TOOLS_PER_WORKER = 512;
const MAX_FINISHED_TOOLS_PER_SUBAGENT = 256;
const MAX_SUBAGENTS_PER_WORKER = 128;
const MAX_PENDING_SUBAGENT_TOOLS = 128;
const STOPPED_BY_USER = "Task was stopped by user";
const NATIVE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const NORMAL_MODE_PERMISSION_POLICY = Object.freeze({
  "*": "ask",
  read: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
  question: "allow",
  todowrite: "allow",
  todoread: "allow",
});

const READ_ONLY_PERMISSION_POLICY = Object.freeze({
  "*": "deny",
  read: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
});

function formatTimeoutMinutes(timeoutMs: number): string {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AcpTimeoutError(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

function createAcpStream(
  stdout: OpenCodeReadable,
  stdin: OpenCodeWritable,
  onActivity: () => void,
  onFailure: (error: Error) => void,
): Stream {
  const readable = createAcpReadable(stdout, {
    maxFrameBytes: MAX_ACP_LINE_BYTES,
    overflowMessage: "OpenCode ACP output exceeded the maximum line size",
    invalidJsonMessage: () => "OpenCode ACP emitted invalid JSON",
    onActivity,
    onFailure,
  });
  const writable = new WritableStream<unknown>({
    write(message) {
      onActivity();
      return new Promise<void>((resolve, reject) => {
        stdin.write(`${JSON.stringify(message)}\n`, (error) => (error ? reject(error) : resolve()));
      });
    },
    close() { stdin.end?.(); },
    abort(reason) { stdin.destroy?.(reason instanceof Error ? reason : new Error(String(reason))); },
  });
  return { readable, writable } as Stream;
}

export function resolveDefaultOpenCodeMcpServers(
  env: NodeJS.ProcessEnv,
  resolveInvocation = resolveSearchMcpServerInvocation,
): McpServer[] {
  const routing = resolveSearchRoutingSync(env);
  if (!routing.enabled) return [];
  try {
    const invocation = resolveInvocation();
    return [{
      name: "cctb_search",
      command: invocation.command,
      args: invocation.args,
      env: [...SEARCH_CREDENTIAL_KEYS, "TAROBOT_SEARCH_CREDENTIAL_FALLBACK", "HOME", "USERPROFILE", "CODEX_HOME"]
        .flatMap((name) => (routing.env[name] === undefined ? [] : [{ name, value: routing.env[name]! }])),
    }];
  } catch {
    console.error("[search] Managed Search MCP entrypoint unavailable; keeping native search.");
    return [];
  }
}

export function buildOpenCodeConfigContent(
  approvalMode: ApprovalMode | "read-only",
  existingRaw?: string,
): string {
  let base: Record<string, unknown> = {};
  if (existingRaw?.trim()) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Malformed inherited OPENCODE_CONFIG_CONTENT: start from clean object so permissions stay enforced.
    }
  }
  base.permission = approvalMode === "bypass"
    ? "allow"
    : approvalMode === "read-only"
      ? { ...READ_ONLY_PERMISSION_POLICY }
      : { ...NORMAL_MODE_PERMISSION_POLICY };
  return JSON.stringify(base);
}

function normalizeConfigOptions(raw: unknown): ConfigSelect[] {
  if (!Array.isArray(raw)) return [];
  const options: ConfigSelect[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.id !== "string" || !rec.id) continue;
    const rawChoices = Array.isArray(rec.options) ? rec.options : [];
    const choices: SelectOption[] = [];
    for (const choice of rawChoices) {
      const c = asRecord(choice);
      if (c && typeof c.value === "string") {
        choices.push({ value: c.value, ...(typeof c.name === "string" ? { name: c.name } : {}) });
      }
    }
    options.push({
      id: rec.id,
      category: typeof rec.category === "string" ? rec.category : null,
      currentValue: typeof rec.currentValue === "string" ? rec.currentValue : undefined,
      options: choices,
    });
  }
  return options;
}

function findConfigOption(options: readonly ConfigSelect[], id: string, category?: string): ConfigSelect | undefined {
  return options.find((opt) => opt.id === id) ?? (category ? options.find((opt) => opt.category === category) : undefined);
}

function readAcpErrorMessage(error: unknown): string {
  if (error instanceof RequestError) {
    const data = asRecord(error.data);
    const details = typeof data?.details === "string" ? data.details.trim() : "";
    return details && !error.message.includes(details) ? `${error.message}: ${details}` : error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function asAcpError(error: unknown): Error {
  if (error instanceof Error && !(error instanceof RequestError)) return error;
  return new Error(readAcpErrorMessage(error), { cause: error });
}

function isMissingSessionError(error: unknown): boolean {
  const msg = readAcpErrorMessage(error);
  if (error instanceof RequestError && error.code === -32002) {
    const data = asRecord(error.data);
    if (data && (data.sessionId || data.resourceType === "session" || data.resource === "session")) return true;
  }
  return /\b(session\s+not\s+found|unknown\s+session|no\s+such\s+session|session\s+does\s+not\s+exist)\b/i.test(msg);
}

function historyRejection(error: unknown): NativeHistoryRejection {
  if (error instanceof OpenCodeHistoryError) return error.reason;
  if (asRecord(error)?.code === -32601) return "unsupported";
  if (isMissingSessionError(error)) return "source_missing";
  return "not_ready";
}

function extractTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.type === "content") {
      const inner = asRecord(rec.content);
      if (inner?.type === "text" && typeof inner.text === "string") parts.push(inner.text);
    } else if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n").trim();
}

function extractDiffsFromContent(content: unknown, fallbackPath?: string): CapturedAcpDiff[] {
  if (!Array.isArray(content)) return [];
  const diffs: CapturedAcpDiff[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (!rec || rec.type !== "diff") continue;
    const diffPath = typeof rec.path === "string" && rec.path.trim() ? rec.path.trim() : fallbackPath;
    if (!diffPath || typeof rec.newText !== "string") continue;
    diffs.push({
      path: diffPath,
      oldText: typeof rec.oldText === "string" ? rec.oldText : rec.oldText === null ? null : undefined,
      newText: rec.newText,
    });
  }
  return diffs;
}

function extractLocationPath(locations: unknown): string | undefined {
  if (!Array.isArray(locations)) return undefined;
  for (const loc of locations) {
    const rec = asRecord(loc);
    if (rec && typeof rec.path === "string" && rec.path.trim()) return rec.path.trim();
  }
  return undefined;
}

function extractToolUsage(raw: unknown): AdapterUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const inputTokens = typeof rec.inputTokens === "number" && Number.isFinite(rec.inputTokens) ? rec.inputTokens : 0;
  const outputTokens = typeof rec.outputTokens === "number" && Number.isFinite(rec.outputTokens) ? rec.outputTokens : 0;
  const cachedTokens = typeof rec.cachedReadTokens === "number" && Number.isFinite(rec.cachedReadTokens)
    ? rec.cachedReadTokens
    : typeof rec.cachedTokens === "number" && Number.isFinite(rec.cachedTokens)
      ? rec.cachedTokens
      : undefined;
  if (inputTokens <= 0 && outputTokens <= 0 && (cachedTokens ?? 0) <= 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedTokens !== undefined && cachedTokens > 0 ? { cachedTokens } : {}),
  };
}

function isProbablyUtf8Text(buf: Buffer): boolean {
  if (buf.length === 0) return true;
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (const byte of sample) {
    if (byte === 0) return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample);
    return true;
  } catch {
    return false;
  }
}

function mapPlanStatus(status: unknown): "pending" | "in_progress" | "completed" {
  const value = typeof status === "string" ? status.toLowerCase() : "";
  if (value === "completed" || value === "done") return "completed";
  if (value === "in_progress" || value === "in-progress" || value === "active") return "in_progress";
  return "pending";
}

function resolveCompanionOtherFields(entries: Array<[string, ElicitationPropertySchema]>): {
  companionByChoice: Map<string, string>;
  consumedOtherKeys: Set<string>;
} {
  const companionByChoice = new Map<string, string>();
  const consumedOtherKeys = new Set<string>();
  const byKey = new Map(entries);
  for (const [key, schema] of entries) {
    const isConstrainedChoice =
      (schema.type === "string" && (Array.isArray(schema.oneOf) || Array.isArray(schema.enum)))
      || (schema.type === "array" && Boolean(schema.items && typeof schema.items === "object"));
    if (!isConstrainedChoice) continue;
    for (const suffix of ["_custom", "_other"]) {
      const candidate = `${key}${suffix}`;
      const other = byKey.get(candidate);
      if (other && other.type === "string" && !Array.isArray(other.oneOf) && !Array.isArray(other.enum)) {
        companionByChoice.set(key, candidate);
        consumedOtherKeys.add(candidate);
        break;
      }
    }
  }
  return { companionByChoice, consumedOtherKeys };
}

function matchElicitationOption(options: readonly ElicitationOption[], input: string): ElicitationOption | undefined {
  const normalized = input.trim().toLowerCase();
  if (!normalized) return undefined;
  return options.find((opt) => opt.value.trim().toLowerCase() === normalized)
    ?? options.find((opt) => opt.label.trim().toLowerCase() === normalized);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isSubagentToolName(name: string | undefined): boolean {
  if (!name) return false;
  const normalized = name.trim().toLowerCase();
  return normalized === "subagent" || normalized === "task" || normalized === "agent";
}

function extractSubagentLabel(rawInput: unknown, fallbackTitle?: string): string | undefined {
  const input = asRecord(rawInput);
  const direct = [input?.description, input?.title, input?.label, input?.name]
    .map((v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""))
    .find(Boolean);
  if (direct) return direct.slice(0, 500);
  const role = [input?.role, input?.subagent_type, input?.agent]
    .map((v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""))
    .find(Boolean);
  const promptRaw = typeof input?.prompt === "string" ? input.prompt.replace(/\s+/g, " ").trim() : "";
  if (promptRaw) {
    const excerpt = promptRaw.length > 80 ? `${promptRaw.slice(0, 77)}...` : promptRaw;
    return (role ? `${role}: ${excerpt}` : excerpt).slice(0, 500);
  }
  const fallback = typeof fallbackTitle === "string" ? fallbackTitle.replace(/\s+/g, " ").trim() : "";
  if (fallback && !isSubagentToolName(fallback)) return fallback.slice(0, 500);
  if (role) return role.slice(0, 500);
  return undefined;
}

function extractChildSessionMeta(
  worker: Worker,
  notification: SessionNotification,
  update: Record<string, unknown>,
): ChildSessionMeta | undefined {
  const meta = asRecord(update._meta);
  const childObj = asRecord(meta?.["opencode/child-session"] ?? meta?.childSession);
  const explicitParentToolCallId = nonEmptyString(
    meta?.parentToolCallId ?? meta?.["opencode/parentToolCallId"] ?? childObj?.parentToolCallId,
  );
  if (childObj) {
    const id = nonEmptyString(childObj.id ?? childObj.sessionId ?? childObj.sessionID);
    if (id && id !== worker.sessionId) {
      const depth = typeof childObj.depth === "number" && Number.isFinite(childObj.depth) ? childObj.depth : undefined;
      return {
        childSessionId: id,
        parentSessionId: nonEmptyString(childObj.parentID ?? childObj.parentId),
        ...(explicitParentToolCallId ? { parentToolCallId: explicitParentToolCallId } : {}),
        ...(depth !== undefined ? { depth } : {}),
        title: nonEmptyString(childObj.title ?? childObj.label),
        status: nonEmptyString(childObj.status),
        explicitObject: true,
      };
    }
  }
  const metaChildId = nonEmptyString(meta?.["opencode/childSessionId"] ?? meta?.childSessionId);
  if (metaChildId && metaChildId !== worker.sessionId) {
    return {
      childSessionId: metaChildId,
      parentSessionId: nonEmptyString(meta?.parentSessionId ?? meta?.parentID),
      ...(explicitParentToolCallId ? { parentToolCallId: explicitParentToolCallId } : {}),
      title: nonEmptyString(meta?.title ?? meta?.label),
      status: nonEmptyString(meta?.status),
      explicitObject: false,
    };
  }
  if (notification.sessionId && worker.sessionId && notification.sessionId !== worker.sessionId) {
    return {
      childSessionId: notification.sessionId,
      parentSessionId: nonEmptyString(meta?.parentSessionId ?? meta?.parentID),
      ...(explicitParentToolCallId ? { parentToolCallId: explicitParentToolCallId } : {}),
      title: nonEmptyString(meta?.title ?? meta?.label),
      status: nonEmptyString(meta?.status),
      explicitObject: false,
    };
  }
  return undefined;
}

function extractChildSessionIdFromParentTool(
  worker: Worker,
  tool: ToolState,
  update: Record<string, unknown>,
  textOutput?: string,
): string | undefined {
  const rawOutput = asRecord(update.rawOutput);
  const metadata = asRecord(rawOutput?.metadata);
  const rawInput = asRecord(tool.rawInput);
  const meta = asRecord(update._meta);
  const childObj = asRecord(meta?.["opencode/child-session"] ?? meta?.childSession);
  const candidates = [
    nonEmptyString(metadata?.sessionID ?? metadata?.sessionId ?? metadata?.childSessionId),
    nonEmptyString(rawOutput?.sessionID ?? rawOutput?.sessionId ?? rawOutput?.childSessionId),
    nonEmptyString(childObj?.id ?? meta?.["opencode/childSessionId"] ?? meta?.childSessionId),
    nonEmptyString(rawInput?.sessionID ?? rawInput?.sessionId),
  ];
  for (const candidate of candidates) {
    if (candidate && candidate !== worker.sessionId) return candidate;
  }
  const text = textOutput || tool.lastOutput;
  if (text) {
    const match = /\bsession(?:ID|_id):\s*([A-Za-z0-9_-]+)/i.exec(text);
    if (match?.[1] && match[1] !== worker.sessionId) return match[1];
  }
  return undefined;
}

function isBackgroundSubagentLaunch(
  rawInput: unknown,
  update: Record<string, unknown>,
  textOutput?: string,
): boolean {
  const input = asRecord(rawInput);
  if (input?.run_in_background === true || input?.background === true || input?.async === true) return true;
  const rawOutput = asRecord(update.rawOutput);
  const metadata = asRecord(rawOutput?.metadata);
  const metaStatus = nonEmptyString(metadata?.status ?? rawOutput?.status)?.toLowerCase() ?? "";
  if (metaStatus === "running" || metaStatus === "started" || metaStatus === "queued" || metaStatus === "pending") return true;
  if (textOutput && /\bworking in the background\b/i.test(textOutput)) return true;
  return false;
}

function mapChildTerminalStatus(status: string | undefined): Exclude<OpenCodeSubagentStatus, "running"> | undefined {
  const normalized = status?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "completed" || normalized === "done" || normalized === "idle" || normalized === "finished" || normalized === "succeeded" || normalized === "success") {
    return "done";
  }
  if (normalized === "failed" || normalized === "error" || normalized === "errored" || normalized === "timeout" || normalized === "timed_out") {
    return "error";
  }
  if (normalized === "stopped" || normalized === "cancelled" || normalized === "canceled" || normalized === "aborted" || normalized === "killed" || normalized === "interrupted") {
    return "stopped";
  }
  return undefined;
}

function extractToolResultPayload(tool: ToolState, update: Record<string, unknown>): {
  output?: string;
  isError: boolean;
  exitCode?: number;
  truncated?: true;
  changes?: Array<{ path: string; diff: string }>;
} {
  const rawOutput = asRecord(update.rawOutput);
  const metadata = asRecord(rawOutput?.metadata);
  const exitCode = typeof metadata?.exit === "number"
    ? metadata.exit
    : typeof metadata?.exitCode === "number"
      ? metadata.exitCode
      : typeof rawOutput?.exitCode === "number"
        ? rawOutput.exitCode
        : undefined;
  const truncated = metadata?.truncated === true || rawOutput?.truncated === true ? true : undefined;
  const changes = tool.diffs?.map((d) => ({
    path: d.path,
    diff: unifiedPatchFromTexts(d.oldText, d.newText, RECORDED_DIFF_MAX_CHARS) ?? "",
  })).filter((c) => c.diff.length > 0);
  const output = tool.lastOutput ?? (typeof rawOutput?.output === "string" ? rawOutput.output : undefined);
  const isError = tool.status === "failed" || (exitCode !== undefined && exitCode !== 0);
  return {
    ...(output !== undefined ? { output } : {}),
    isError,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(changes && changes.length > 0 ? { changes } : {}),
  };
}

function formatChildToolProgress(tool: ToolState, scopeLabel: string): string {
  const rawTitle = tool.title?.replace(/\s+/g, " ").trim() ?? "";
  const prefix = `${scopeLabel}: `;
  const stripped = rawTitle.startsWith(prefix) ? rawTitle.slice(prefix.length).trim() : rawTitle;
  const summary = stripped && stripped.toLowerCase() !== tool.name.toLowerCase()
    ? `${tool.name}: ${stripped}`
    : tool.name;
  return summary.slice(0, 500);
}

function extractBaseMessageId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const colonIdx = trimmed.indexOf(":");
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

/**
 * First-class OpenCode CLI adapter built on `opencode acp` (ACP JSON-RPC 2.0 over stdio).
 * Supports streaming text/thinking/tools/diffs/plan/compaction, dynamic model & effort
 * selection, interactive permissions and question cards (`elicitation/create`), native
 * mid-turn steering (`_session/steering`), multimodal attachments, managed Search MCP,
 * external session listing/resuming, whole-session fork, and native side conversations.
 */
export class OpenCodeAcpAdapter implements CodexAdapter {
  readonly bridgeInstructionMode = "generic-file-blocks" as const;
  readonly supportsTurnScopedEnv = false;
  readonly canInterruptHistorySnapshot = true as const;
  readonly inFlightSendBehavior = "steer" as const;
  readonly reportsSteerOutcome = true as const;
  readonly turnRuntimeLimitMs: number | null;

  private readonly executable: string;
  private readonly childEnv: NodeJS.ProcessEnv;
  private readonly configPath?: string;
  private readonly workspacePath: string;
  private readonly mcpServers?: McpServer[];
  private readonly spawnFn: SpawnOpenCodeAcp;
  private readonly killProcessTreeFn: (pid: number | undefined, options?: { graceMs: number }) => void;
  private readonly initializeTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly steerTimeoutMs: number;
  private readonly wakeQuietMs: number;
  private readonly idleWorkerTtlMs: number;
  private readonly inactivityTimeoutMs: number | null;

  private readonly workers = new Map<string, Worker>();
  private readonly pendingWorkers = new Map<string, Promise<Worker>>();
  private readonly restarts = new EngineSessionRestarts();
  private readonly sideDisposers = new Set<() => Promise<void>>();
  private cachedCommands: Array<{ name: string; description: string }> = [];
  private receivedCommands = false;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private reaping = false;
  private destroyed = false;
  private destroyPromise?: Promise<void>;

  constructor(executable: string, options: OpenCodeAcpAdapterOptions) {
    this.executable = executable;
    const env = { ...(options.childEnv ?? process.env) };
    delete env.TELEGRAM_BOT_TOKEN;
    this.childEnv = env;
    this.configPath = options.configPath;
    this.workspacePath = options.workspacePath;
    this.mcpServers = options.mcpServers;
    this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawnEngine(cmd, args, opts) as unknown as OpenCodeAcpChildProcess);
    this.killProcessTreeFn = options.killProcessTreeFn ?? ((pid, opts) => killProcessTree(pid, opts));
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.steerTimeoutMs = options.steerTimeoutMs ?? DEFAULT_STEER_TIMEOUT_MS;
    this.wakeQuietMs = options.wakeQuietMs ?? DEFAULT_WAKE_QUIET_MS;
    this.idleWorkerTtlMs = options.idleWorkerTtlMs ?? DEFAULT_IDLE_WORKER_TTL_MS;
    this.turnRuntimeLimitMs = options.turnTimeoutMs === undefined ? ENGINE_DEFAULT_TURN_TIMEOUT_MS : options.turnTimeoutMs;
    this.inactivityTimeoutMs = options.inactivityTimeoutMs === undefined ? ENGINE_DEFAULT_INACTIVITY_TIMEOUT_MS : options.inactivityTimeoutMs;

    const sweepInterval = options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS;
    if (sweepInterval > 0) {
      this.sweepTimer = setInterval(() => void this.reapIdleWorkers(), sweepInterval);
      this.sweepTimer.unref?.();
    }
  }

  async createSession(chatId: number): Promise<CodexSessionHandle> {
    return { sessionId: `tarobot-${chatId}-${randomUUID().slice(0, 8)}` };
  }

  advertisedCommands(): Array<{ name: string; description: string }> {
    return this.cachedCommands.map((cmd) => ({ ...cmd }));
  }

  hasReceivedAdvertisedCommands(): boolean {
    return this.receivedCommands;
  }

  supportsSessionSteering(sessionId: string): boolean {
    const worker = this.workers.get(sessionId);
    if (!worker || worker.removed || worker.closing || !worker.sessionId) return false;
    const meta = asRecord(worker.initialized?._meta);
    const steering = asRecord(meta?.steering);
    return steering?.supported !== false;
  }

  private hasActiveSubagents(worker: Worker): boolean {
    for (const sub of worker.subagents.values()) {
      if (sub.status === "running" && !sub.closed) return true;
    }
    return false;
  }

  hasPendingNativeWork(): boolean {
    for (const worker of new Set(this.workers.values())) {
      if (
        !worker.removed
        && (
          worker.turn
          || worker.reserved
          || worker.pendingPermissions > 0
          || worker.wake !== null
          || this.hasActiveSubagents(worker)
        )
      ) {
        return true;
      }
    }
    return false;
  }

  async listTasks(sessionId: string): Promise<EngineTaskSnapshot> {
    if (this.destroyed) return { supported: true, tasks: [], foregroundStopScope: "foreground" };
    const worker = this.workers.get(sessionId);
    if (!worker || worker.removed || worker.closing || worker.exited) {
      return { supported: true, tasks: [], foregroundStopScope: "foreground" };
    }
    this.pruneSubagents(worker);
    const all = [...worker.subagents.values()];
    const running = all
      .filter((sub) => sub.status === "running" && !sub.closed)
      .sort((a, b) => a.startedAt - b.startedAt);
    const ended = all
      .filter((sub) => sub.status !== "running" || sub.closed)
      .sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt));
    const keptRunning = running.slice(-MAX_SUBAGENTS_PER_WORKER);
    const room = Math.max(0, MAX_SUBAGENTS_PER_WORKER - keptRunning.length);
    const keptEnded = room > 0 ? ended.slice(0, room) : [];
    const selected = [...keptRunning, ...keptEnded];
    const visibleChildIds = new Set(selected.map((sub) => sub.childSessionId));

    const tasks: EngineTask[] = selected.map((sub) => {
      const parentSub = sub.parentSubagentId && visibleChildIds.has(sub.parentSubagentId)
        ? worker.subagents.get(sub.parentSubagentId)
        : undefined;
      return bindEngineTask<EngineTask>({
        id: sub.taskId,
        label: (sub.label || "Subagent").slice(0, 500),
        kind: "subagent",
        mode: sub.background ? "background" : "foreground",
        status: sub.status,
        canStop: sub.status === "running" && !sub.closed,
        startedAt: sub.startedAt,
        updatedAt: sub.updatedAt,
        ...(sub.progress ? { progress: sub.progress.slice(0, 2000) } : {}),
        ...(parentSub ? { parentId: parentSub.taskId } : {}),
        owner: sub.ownerBound ? "bound" : "unattributed",
      }, sub.sourceInputId);
    });

    return { supported: true, tasks, foregroundStopScope: "foreground" };
  }

  async stopTask(
    sessionId: string,
    input: { taskId: string; sourceInputId?: string },
  ): Promise<EngineTaskControlResult> {
    if (this.destroyed) return { outcome: "rejected", reason: "not_ready" };
    const worker = this.workers.get(sessionId);
    if (!worker || worker.removed || worker.closing || worker.exited || !worker.sessionId) {
      return { outcome: "rejected", reason: "not_ready" };
    }
    const sub = worker.subagentByTaskId.get(input.taskId);
    if (!sub || sub.closed || sub.status !== "running" || sub.stopping) {
      return { outcome: "rejected", reason: "stale" };
    }
    if (input.sourceInputId && sub.sourceInputId !== input.sourceInputId) {
      return { outcome: "rejected", reason: "stale" };
    }
    sub.stopping = true;
    try {
      try {
        await worker.connection.agent.notify(acpMethods.agent.session.cancel, { sessionId: sub.childSessionId });
      } catch {
        sub.stopping = false;
        return { outcome: "unknown", reason: "uncertain" };
      }

      const closeCap = worker.initialized?.agentCapabilities?.sessionCapabilities?.close;
      if (closeCap && !worker.exited && !worker.removed && !worker.closing) {
        try {
          await withTimeout(
            worker.connection.agent.request(acpMethods.agent.session.close, { sessionId: sub.childSessionId }),
            this.closeTimeoutMs,
            "OpenCode ACP child session/close timed out",
          );
        } catch (error) {
          const code = asRecord(error)?.code;
          if (code !== -32601 && !isMissingSessionError(error)) {
            sub.stopping = false;
            return { outcome: "unknown", reason: "uncertain" };
          }
        }
      }

      sub.userStopped = true;
      await this.finishSubagent(worker, sub, "stopped");
      return { outcome: "accepted" };
    } finally {
      sub.stopping = false;
    }
  }

  sessionRestartPending(sessionId: string): Promise<void> | undefined {
    return this.restarts.exiting(sessionId);
  }

  async getContextUsage(
    sessionId: string,
    _input?: { workspaceOverride?: string; passive?: boolean },
  ): Promise<EngineContextUsage | null> {
    const worker = this.workers.get(sessionId);
    if (!worker || worker.removed || !worker.contextUsage) return null;
    return {
      pressureTokens: worker.contextUsage.used,
      contextWindow: worker.contextUsage.size,
    };
  }

  private readConfiguredApprovalModeSync(): ApprovalMode {
    if (!this.configPath) return resolveApprovalModeForEngine("opencode", undefined);
    try {
      const parsed = asRecord(JSON.parse(readFileSync(this.configPath, "utf8")));
      return resolveApprovalModeForEngine("opencode", parsed?.approvalMode);
    } catch {
      // Fail closed to normal mode if config cannot be read synchronously.
      return "normal";
    }
  }

  sideCapability(input?: { workspaceOverride?: string; tools?: "inherited" }): SideCapability {
    const canInheritTools = input?.tools === "inherited" && this.readConfiguredApprovalModeSync() === "bypass";
    return {
      context: "native",
      concurrent: true,
      readOnly: canInheritTools ? "advisory" : "enforced",
      ...(canInheritTools ? { toolAccess: "inherited" as const } : {}),
      residue: "deleted-on-close",
      seesInProgressTurn: false,
      attachments: { images: true, files: "any", paths: true },
    };
  }

  private resolveMcpServers(env: NodeJS.ProcessEnv): McpServer[] {
    if (this.mcpServers !== undefined) return [...this.mcpServers];
    return resolveDefaultOpenCodeMcpServers(env);
  }

  private async loadRuntimeConfig(input?: Pick<CodexUserMessageInput, "committedConfig" | "engineOverride">): Promise<{
    approvalMode: ApprovalMode;
    model?: string;
    effort?: string;
  }> {
    let approvalMode: ApprovalMode = resolveApprovalModeForEngine("opencode", undefined);
    let model = input?.committedConfig?.model;
    let effort = input?.committedConfig?.effort;
    if (this.configPath) {
      const cfg = await readValidatedConfigFile(this.configPath, { forExecution: true });
      approvalMode = resolveApprovalModeForEngine("opencode", cfg.approvalMode);
      if (model === undefined && typeof cfg.model === "string" && cfg.model.trim()) model = cfg.model.trim();
      if (effort === undefined && typeof cfg.effort === "string" && cfg.effort.trim()) effort = cfg.effort.trim();
    }
    const resolved = resolveEngineOverride("opencode", { model, effort }, input?.engineOverride);
    return { approvalMode, model: resolved.model, effort: resolved.effort };
  }

  private buildSpawnEnv(approvalMode: ApprovalMode | "read-only", extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.childEnv, ...(extraEnv ?? {}) };
    env.OPENCODE_CONFIG_CONTENT = buildOpenCodeConfigContent(approvalMode, env.OPENCODE_CONFIG_CONTENT);
    return env;
  }

  async sendUserMessage(sessionId: string, input: CodexUserMessageInput): Promise<CodexAdapterResponse> {
    if (this.destroyed) throw new Error("OpenCode ACP adapter has been destroyed");
    const exiting = this.restarts.exiting(sessionId);
    if (exiting) await exiting;

    const runtimeConfig = await this.loadRuntimeConfig(input);
    input.onTurnConfigCaptured?.();

    const workspace = input.workspaceOverride?.trim() || this.workspacePath;
    const worker = await this.ensureWorkerWithAbort(sessionId, workspace, runtimeConfig.approvalMode, input);

    if (worker.removed || worker.closing || worker.exited) {
      throw worker.failure ?? new Error("OpenCode ACP worker is no longer available");
    }
    if (worker.turn || worker.reserved) {
      throw new Error("OpenCode session already has an active turn");
    }
    worker.reserved = true;
    try {
      const trimmedCommand = (input.authoredText ?? input.text).trim();
      const modeMatch = /^\/(plan|build)(?:\s+([\s\S]+))?$/i.exec(trimmedCommand);
      const mode = modeMatch?.[1]?.toLowerCase() as "plan" | "build" | undefined;
      const signal = input.abortSignal;
      const configure = async () => {
        if (worker.configDrain) await worker.configDrain;
        if (signal?.aborted) return;
        if (worker.removed || worker.closing || worker.exited) throw worker.failure ?? new Error("expired");
        await this.applyTurnConfig(worker, runtimeConfig, Boolean(input.engineOverride?.effort), signal);
        if (mode && !signal?.aborted) await this.applySessionMode(worker, mode);
      };
      const config = configure();
      // Do not let a late reply overwrite the next turn's model or effort.
      const drain = config.catch(() => undefined);
      worker.configDrain = drain;
      void drain.then(() => { if (worker.configDrain === drain) worker.configDrain = undefined; });
      if (signal) {
        await raceAbort(() => config, signal, () => undefined);
        if (signal.aborted) throw new EngineTurnCancelledError(STOPPED_BY_USER);
      } else {
        await config;
      }
      let effectiveInput = input;
      if (modeMatch && mode) {
        const targetMode = mode;
        const modeArgs = modeMatch[2]?.trim() ?? "";
        if (!modeArgs) {
          worker.reserved = false;
          const nativeId = worker.sessionId ?? sessionId;
          if (worker.announceSession && worker.sessionId) {
            worker.announceSession = false;
            await input.onEngineEvent?.({ type: "session", sessionId: worker.sessionId });
          }
          const confirmation = targetMode === "plan"
            ? (input.locale === "zh" ? "已切换到 Plan（只读规划）模式。" : input.locale === "ja" ? "Plan（読み取り専用プラン）モードに切り替えました。" : "Switched to Plan (read-only) mode.")
            : (input.locale === "zh" ? "已切换到 Build 模式。" : input.locale === "ja" ? "Build モードに切り替えました。" : "Switched to Build mode.");
          await input.onEngineEvent?.({ type: "assistant_text", text: confirmation, sessionId: nativeId });
          await input.onEngineEvent?.({ type: "result", text: confirmation, sessionId: nativeId });
          return { text: confirmation, sessionId: worker.sessionId ?? undefined };
        }
        effectiveInput = {
          ...input,
          text: input.text.trimStart().replace(/^\/(?:plan|build)\s+/i, ""),
          ...(input.authoredText !== undefined ? { authoredText: modeArgs } : {}),
        };
      }

      const goalMatch = /^\/goal(?:\s+([\s\S]+))?$/i.exec(effectiveInput.text.trim());
      let goalAction: Turn["goalAction"];
      let goalObjective: string | undefined;
      if (goalMatch) {
        const rest = goalMatch[1]?.trim() ?? "";
        if (!rest || /^status$/i.test(rest)) {
          worker.reserved = false;
          const nativeId = worker.sessionId ?? sessionId;
          if (worker.announceSession && worker.sessionId) {
            worker.announceSession = false;
            await input.onEngineEvent?.({ type: "session", sessionId: worker.sessionId });
          }
          const statusText = this.formatGoalStatus(worker.goal, input.locale);
          await input.onEngineEvent?.({ type: "assistant_text", text: statusText, sessionId: nativeId });
          await input.onEngineEvent?.({ type: "result", text: statusText, sessionId: nativeId });
          return { text: statusText, sessionId: worker.sessionId ?? undefined };
        }
        if (/^pause$/i.test(rest)) goalAction = "pause";
        else if (/^resume$/i.test(rest)) goalAction = "resume";
        else if (/^clear$/i.test(rest)) goalAction = "clear";
        else {
          goalAction = "set";
          goalObjective = rest;
        }
      }

      const { blocks, appliedInstructions } = await this.buildPromptBlocks(worker, effectiveInput);
      if (input.abortSignal?.aborted) throw new EngineTurnCancelledError(STOPPED_BY_USER);
      input.assertBeforeInputCommit?.();

      return await this.runTurn(worker, sessionId, blocks, effectiveInput, goalAction, goalObjective, appliedInstructions);
    } finally {
      worker.reserved = false;
    }
  }

  private async ensureWorkerWithAbort(
    sessionKey: string,
    workspace: string,
    approvalMode: ApprovalMode,
    input: CodexUserMessageInput,
  ): Promise<Worker> {
    const signal = input.abortSignal;
    if (signal?.aborted) {
      throw new EngineTurnCancelledError(STOPPED_BY_USER);
    }
    const ensurePromise = this.ensureWorker(sessionKey, workspace, approvalMode, input);
    if (!signal) return await ensurePromise;

    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        const cancelErr = new EngineTurnCancelledError(STOPPED_BY_USER);
        const starting = this.workers.get(sessionKey);
        if (starting?.rejectStart) {
          void this.closeWorker(
            starting,
            cancelErr,
            appStopKillOptions(signal) ?? { graceMs: APP_STOP_PROCESS_GRACE_MS },
          );
        }
        reject(cancelErr);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    void ensurePromise.catch(() => undefined);
    try {
      return await Promise.race([ensurePromise, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private async ensureWorker(
    sessionKey: string,
    workspace: string,
    approvalMode: ApprovalMode,
    input: CodexUserMessageInput,
  ): Promise<Worker> {
    const launchKey = `${workspace}\0${approvalMode}`;
    while (true) {
      const inflight = this.pendingWorkers.get(sessionKey);
      if (inflight) {
        let awaited: Worker;
        try {
          awaited = await inflight;
        } catch (error) {
          if (error instanceof EngineTurnCancelledError && !input.abortSignal?.aborted
            && this.pendingWorkers.get(sessionKey) !== inflight) continue;
          throw error;
        }
        if (!awaited.removed && !awaited.closing && !awaited.exited) {
          if (awaited.launchKey === launchKey) return awaited;
          if (awaited.turn || awaited.reserved) {
            throw new Error("OpenCode session is busy while updating runtime settings");
          }
          await this.closeWorker(awaited);
        }
        continue;
      }

      const existing = this.workers.get(sessionKey);
      if (existing && !existing.removed && !existing.closing && !existing.exited && !existing.rejectStart) {
        if (existing.launchKey === launchKey) return existing;
        if (existing.turn || existing.reserved) {
          throw new Error("OpenCode session is busy while updating runtime settings");
        }
        await this.closeWorker(existing);
        continue;
      }

      if (input.abortSignal?.aborted) {
        throw new EngineTurnCancelledError(STOPPED_BY_USER);
      }
      if (this.destroyed) {
        throw new Error("OpenCode ACP adapter has been destroyed");
      }

      const startPromise = this.startWorker(sessionKey, workspace, approvalMode, input);
      this.pendingWorkers.set(sessionKey, startPromise);
      try {
        return await startPromise;
      } finally {
        if (this.pendingWorkers.get(sessionKey) === startPromise) {
          this.pendingWorkers.delete(sessionKey);
        }
      }
    }
  }

  private async startWorker(
    sessionKey: string,
    workspace: string,
    approvalMode: ApprovalMode,
    input: CodexUserMessageInput,
  ): Promise<Worker> {
    if (this.destroyed) throw new Error("OpenCode ACP adapter has been destroyed");
    input.assertBeforeChildSpawn?.();
    const env = this.buildSpawnEnv(approvalMode, input.extraEnv);
    const mcpServers = this.resolveMcpServers(env);
    let child: OpenCodeAcpChildProcess;
    try {
      child = this.spawnFn(this.executable, ["acp"], {
        cwd: workspace,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error(String(error));
      input.onPreInputStartupFailure?.(wrapped);
      throw wrapped;
    }

    if (!child.stdout || !child.stdin) {
      const err = new Error("OpenCode ACP child process did not expose stdio pipes");
      this.killProcessTreeFn(child.pid, { graceMs: 500 });
      input.onPreInputStartupFailure?.(err);
      throw err;
    }

    let worker!: Worker;
    let rejectStart!: (error: Error) => void;
    const startFailure = new Promise<never>((_resolve, reject) => { rejectStart = reject; });
    void startFailure.catch(() => undefined);

    const stream = createAcpStream(
      child.stdout,
      child.stdin,
      () => { if (worker) worker.lastActivityAt = Date.now(); },
      (error) => { if (worker) this.failWorker(worker, error); },
    );

    const connection = acpClient()
      .onNotification(acpMethods.client.session.update, ({ params }) => {
        if (worker) this.handleUpdate(worker, params);
      })
      .onRequest(acpMethods.client.session.requestPermission, ({ params }) =>
        this.handlePermission(worker, params),
      )
      .onRequest(acpMethods.client.elicitation.create, ({ params }) =>
        this.handleElicitation(worker, params),
      )
      .connect(stream);

    worker = {
      child,
      connection,
      sessionId: null,
      workspacePath: workspace,
      approvalMode,
      launchKey: `${workspace}\0${approvalMode}`,
      configOptions: [],
      announceSession: false,
      turn: null,
      wake: null,
      reserved: false,
      tools: new Map(),
      finishedTools: new Set(),
      subagents: new Map(),
      subagentByTaskId: new Map(),
      subagentByParentToolId: new Map(),
      pendingSubagentTools: new Map(),
      pendingPermissions: 0,
      stderrTail: "",
      lastActivityAt: Date.now(),
      removed: false,
      rejectStart,
      exited: false,
    };

    this.workers.set(sessionKey, worker);

    child.stderr?.on("data", (chunk) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      worker.stderrTail = (worker.stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
    });
    child.stderr?.on("error", () => undefined);
    child.stdin.on?.("error", (error) => {
      if (!worker.removed && !worker.closing) {
        this.failWorker(worker, this.withStderr(worker, error));
      }
    });
    child.once("error", (error) => {
      worker.exited = true;
      this.failWorker(worker, this.withStderr(worker, error));
    });
    child.once("exit", (code, signal) => {
      worker.exited = true;
      if (!worker.removed && !worker.closing) {
        this.failWorker(
          worker,
          this.withStderr(worker, new Error(`OpenCode ACP exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`)),
        );
      }
    });

    try {
      const initialized = await withTimeout(
        Promise.race([
          connection.agent.request(acpMethods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "tarobot", version: "0.1.0" },
            clientCapabilities: {
              elicitation: { form: {} },
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          }),
          startFailure,
        ]),
        this.initializeTimeoutMs,
        "OpenCode ACP initialize timed out",
      );
      worker.initialized = initialized;

      const isLogical = isLogicalSessionId(sessionKey) || sessionKey.startsWith("tarobot-");
      if (isLogical) {
        const created = await withTimeout(
          Promise.race([
            connection.agent.request(acpMethods.agent.session.new, { cwd: workspace, mcpServers }),
            startFailure,
          ]),
          this.initializeTimeoutMs,
          "OpenCode ACP session/new timed out",
        );
        worker.sessionId = created.sessionId;
        worker.announceSession = true;
        worker.configOptions = normalizeConfigOptions((created as { configOptions?: unknown }).configOptions);
      } else {
        const supportsResume = Boolean(initialized.agentCapabilities?.sessionCapabilities?.resume);
        const supportsLoad = initialized.agentCapabilities?.loadSession !== false;
        const attachSession = async (): Promise<unknown> => {
          if (supportsResume) {
            try {
              return await withTimeout(
                Promise.race([
                  connection.agent.request(acpMethods.agent.session.resume, {
                    sessionId: sessionKey,
                    cwd: workspace,
                    mcpServers,
                  }),
                  startFailure,
                ]),
                this.initializeTimeoutMs,
                "OpenCode ACP session/resume timed out",
              );
            } catch (resumeError) {
              if (resumeError instanceof RequestError && resumeError.code === -32601 && supportsLoad) {
                return await withTimeout(
                  Promise.race([
                    connection.agent.request(acpMethods.agent.session.load, {
                      sessionId: sessionKey,
                      cwd: workspace,
                      mcpServers,
                    }),
                    startFailure,
                  ]),
                  this.initializeTimeoutMs,
                  "OpenCode ACP session/load timed out",
                );
              }
              throw resumeError;
            }
          }
          return await withTimeout(
            Promise.race([
              connection.agent.request(acpMethods.agent.session.load, {
                sessionId: sessionKey,
                cwd: workspace,
                mcpServers,
              }),
              startFailure,
            ]),
            this.initializeTimeoutMs,
            "OpenCode ACP session/load timed out",
          );
        };

        let loaded: unknown;
        try {
          loaded = await attachSession();
        } catch (loadError) {
          if (isMissingSessionError(loadError)) {
            const created = await withTimeout(
              Promise.race([
                connection.agent.request(acpMethods.agent.session.new, { cwd: workspace, mcpServers }),
                startFailure,
              ]),
              this.initializeTimeoutMs,
              "OpenCode ACP session/new timed out",
            );
            worker.sessionId = created.sessionId;
            worker.announceSession = true;
            worker.configOptions = normalizeConfigOptions((created as { configOptions?: unknown }).configOptions);
          } else {
            throw loadError;
          }
        }
        if (!worker.sessionId) {
          worker.sessionId = sessionKey;
          worker.configOptions = normalizeConfigOptions(asRecord(loaded)?.configOptions);
        }
      }

      if (worker.removed || this.destroyed) {
        throw worker.failure ?? new Error("OpenCode ACP worker is no longer available");
      }

      const modeOpt = findConfigOption(worker.configOptions, "mode", "mode");
      worker.currentModeId = modeOpt?.currentValue;
      worker.defaultModel = findConfigOption(worker.configOptions, "model", "model")?.currentValue;
      worker.rejectStart = undefined;

      this.workers.set(sessionKey, worker);
      if (worker.sessionId && worker.sessionId !== sessionKey) {
        this.workers.set(worker.sessionId, worker);
      }
      return worker;
    } catch (error) {
      worker.rejectStart = undefined;
      const base = asAcpError(error);
      const normalized = base instanceof EngineTurnCancelledError ? base : this.withStderr(worker, base);
      await this.closeWorker(worker, normalized);
      input.onPreInputStartupFailure?.(normalized);
      throw normalized;
    }
  }

  private applyConfigOptionsUpdate(
    worker: Worker,
    rawOptions: unknown,
    fallbackUpdate?: { id: string; value: string },
  ): void {
    const next = normalizeConfigOptions(rawOptions);
    if (next.length > 0) {
      worker.configOptions = next;
    } else if (fallbackUpdate) {
      worker.configOptions = worker.configOptions.map((opt) =>
        opt.id === fallbackUpdate.id ? { ...opt, currentValue: fallbackUpdate.value } : opt,
      );
    }
  }

  private async applyTurnConfig(
    worker: Worker,
    config: { model?: string; effort?: string },
    strictEffort: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!worker.sessionId) return;
    const modelOpt = findConfigOption(worker.configOptions, "model", "model");
    const targetModel = config.model || worker.defaultModel;
    if (targetModel && modelOpt && modelOpt.currentValue !== targetModel) {
      let res: unknown;
      try {
        res = await withTimeout(
          worker.connection.agent.request(acpMethods.agent.session.setConfigOption, {
            sessionId: worker.sessionId,
            configId: modelOpt.id,
            value: targetModel,
          }),
          this.initializeTimeoutMs,
          "OpenCode ACP model selection timed out",
        );
      } catch (error) {
        const detail = readAcpErrorMessage(error);
        if (config.model && /invalid|unknown|not found|unavailable|unsupported/i.test(detail)) {
          throw new Error(`Invalid model selection: ${config.model} is not available in OpenCode. (${detail})`, { cause: error });
        }
        if (config.model) throw error;
      }
      if (res) this.applyConfigOptionsUpdate(worker, asRecord(res)?.configOptions, { id: modelOpt.id, value: targetModel });
    }

    const effortOpt = findConfigOption(worker.configOptions, "effort", "thought_level");
    if (signal?.aborted) return;
    if (config.effort !== undefined) {
      const targetEffort = toOpenCodeEffort(config.effort);
      if (!effortOpt) {
        if (strictEffort && config.effort) {
          throw unsupportedEngineEffortError("opencode", config.effort, config.model);
        }
      } else {
        const supportedValues = new Set(effortOpt.options.map((opt) => opt.value));
        if (config.effort && supportedValues.size > 0 && !supportedValues.has(targetEffort)) {
          if (strictEffort) {
            throw unsupportedEngineEffortError("opencode", config.effort, config.model);
          }
        } else if (effortOpt.currentValue !== targetEffort && (supportedValues.size === 0 || supportedValues.has(targetEffort))) {
          const res = await withTimeout(
            worker.connection.agent.request(acpMethods.agent.session.setConfigOption, {
              sessionId: worker.sessionId,
              configId: effortOpt.id,
              value: targetEffort,
            }),
            this.initializeTimeoutMs,
            "OpenCode ACP effort selection timed out",
          );
          this.applyConfigOptionsUpdate(worker, asRecord(res)?.configOptions, { id: effortOpt.id, value: targetEffort });
        }
      }
    } else if (effortOpt && effortOpt.currentValue && effortOpt.currentValue !== "default") {
      if (effortOpt.options.some((opt) => opt.value === "default")) {
        const res = await withTimeout(
          worker.connection.agent.request(acpMethods.agent.session.setConfigOption, {
            sessionId: worker.sessionId,
            configId: effortOpt.id,
            value: "default",
          }),
          this.initializeTimeoutMs,
          "OpenCode ACP effort reset timed out",
        );
        this.applyConfigOptionsUpdate(worker, asRecord(res)?.configOptions, { id: effortOpt.id, value: "default" });
      }
    }
  }

  private async applySessionMode(worker: Worker, mode: "build" | "plan"): Promise<void> {
    if (!worker.sessionId) return;
    const modeOpt = findConfigOption(worker.configOptions, "mode", "mode");
    if (!modeOpt || modeOpt.currentValue === mode) return;
    if (modeOpt.options.length > 0 && !modeOpt.options.some((opt) => opt.value === mode)) return;
    const res = await withTimeout(
      worker.connection.agent.request(acpMethods.agent.session.setConfigOption, {
        sessionId: worker.sessionId,
        configId: modeOpt.id,
        value: mode,
      }),
      this.initializeTimeoutMs,
      "OpenCode ACP mode switch timed out",
    );
    this.applyConfigOptionsUpdate(worker, asRecord(res)?.configOptions, { id: modeOpt.id, value: mode });
    worker.currentModeId = findConfigOption(worker.configOptions, "mode", "mode")?.currentValue ?? mode;
  }

  private async buildPromptBlocks(
    worker: Worker,
    input: CodexUserMessageInput,
  ): Promise<{ blocks: ContentBlock[]; appliedInstructions?: string | null }> {
    const sections: string[] = [];
    const stableInstructions = input.instructions?.trim();
    let appliedInstructions: string | undefined;
    if (stableInstructions && stableInstructions !== worker.appliedInstructions) {
      sections.push(`<system_instructions>\n${stableInstructions.slice(0, MAX_INSTRUCTIONS_CHARS)}\n</system_instructions>`);
      appliedInstructions = stableInstructions;
    }
    const privateTurn = renderPrivateTurnInstructions(input.turnInstructions);
    if (privateTurn) sections.push(privateTurn);

    const promptCaps = worker.initialized?.agentCapabilities?.promptCapabilities;
    const imageSupported = promptCaps?.image === true;
    const embeddedSupported = promptCaps?.embeddedContext === true;

    const attachmentBlocks: ContentBlock[] = [];
    const referencedFiles: string[] = [];

    for (const filePath of input.files ?? []) {
      const ext = path.extname(filePath).toLowerCase();
      const imageMime = IMAGE_MIME[ext];
      try {
        const info = await stat(filePath);
        if (!info.isFile()) {
          referencedFiles.push(filePath);
          continue;
        }
        if (imageMime && imageSupported && info.size <= MAX_IMAGE_BYTES) {
          const data = (await readFile(filePath)).toString("base64");
          attachmentBlocks.push({
            type: "image",
            mimeType: imageMime,
            data,
            uri: pathToFileURL(filePath).href,
          });
          referencedFiles.push(filePath);
          continue;
        }
        if (embeddedSupported && info.size <= MAX_TEXT_ATTACHMENT_BYTES) {
          const buf = await readFile(filePath);
          if (isProbablyUtf8Text(buf)) {
            attachmentBlocks.push({
              type: "resource",
              resource: {
                uri: pathToFileURL(filePath).href,
                mimeType: "text/plain",
                text: buf.toString("utf8"),
              },
            });
            referencedFiles.push(filePath);
            continue;
          }
        }
      } catch {
        // Fall through to path reference.
      }
      referencedFiles.push(filePath);
    }

    let userBody = input.text;
    const trimmedUser = userBody.trimStart();
    const isSlashCommand = /^\/[A-Za-z0-9][A-Za-z0-9._:-]*(?:\s|$)/.test(trimmedUser);
    const missingFiles = referencedFiles.filter((f) => !userBody.includes(f));
    const attachedFilesSection = missingFiles.length > 0
      ? `Attached files:\n${missingFiles.map((f) => `- ${f}`).join("\n")}`
      : "";

    if (isSlashCommand) {
      // OpenCode ACP only expands native slash commands (`/compact`, `/goal`, `/review`, `/init`, skills)
      // when the command starts the very first prompt block without leading wrapper tags.
      const blocks: ContentBlock[] = [{ type: "text", text: trimmedUser }];
      const trailingContext = [...sections, ...(attachedFilesSection ? [attachedFilesSection] : [])].join("\n\n");
      if (trailingContext) blocks.push({ type: "text", text: trailingContext });
      blocks.push(...attachmentBlocks);
      // A native command may drop this trailing block (and `/compact` compacts it away);
      // null makes the next prompt send the instructions again.
      return { blocks, appliedInstructions: null };
    }

    if (attachedFilesSection) {
      userBody = `${userBody}\n\n${attachedFilesSection}`;
    }
    sections.push(userBody);

    return { blocks: [{ type: "text", text: sections.join("\n\n") }, ...attachmentBlocks], appliedInstructions };
  }

  private formatGoalStatus(goal: OpenCodeGoalState | null | undefined, locale: CodexUserMessageInput["locale"]): string {
    if (!goal || !goal.objective) {
      if (locale === "zh") return "当前没有进行中的 OpenCode 目标。用法：`/goal <目标>`、`/goal pause`、`/goal resume`、`/goal clear`。";
      if (locale === "ja") return "現在進行中の OpenCode 目標はありません。使い方：`/goal <目標>`、`/goal pause`、`/goal resume`、`/goal clear`。";
      return "No active OpenCode goal. Usage: `/goal <objective>`, `/goal pause`, `/goal resume`, `/goal clear`.";
    }
    const rounds = goal.rounds !== undefined
      ? (goal.maxRounds !== undefined ? `${goal.rounds}/${goal.maxRounds}` : String(goal.rounds))
      : undefined;
    if (locale === "zh") {
      return [
        `目标：${goal.objective}`,
        `状态：${goal.status}${goal.reason ? `（${goal.reason}）` : ""}`,
        ...(rounds ? [`轮次：${rounds}`] : []),
      ].join("\n");
    }
    if (locale === "ja") {
      return [
        `目標：${goal.objective}`,
        `状態：${goal.status}${goal.reason ? `（${goal.reason}）` : ""}`,
        ...(rounds ? [`ラウンド：${rounds}`] : []),
      ].join("\n");
    }
    return [
      `Goal: ${goal.objective}`,
      `Status: ${goal.status}${goal.reason ? ` (${goal.reason})` : ""}`,
      ...(rounds ? [`Rounds: ${rounds}`] : []),
    ].join("\n");
  }

  private formatGoalAck(
    action: NonNullable<Turn["goalAction"]>,
    goal: OpenCodeGoalState | null | undefined,
    objective: string | undefined,
    locale: CodexUserMessageInput["locale"],
  ): string {
    if (action === "clear") {
      if (locale === "zh") return "已清除 OpenCode 目标。";
      if (locale === "ja") return "OpenCode の目標をクリアしました。";
      return "Cleared the OpenCode goal.";
    }
    if (action === "pause") {
      if (locale === "zh") return goal ? `已暂停 OpenCode 目标：${goal.objective}` : "已暂停 OpenCode 目标。";
      if (locale === "ja") return goal ? `OpenCode の目標を一時停止しました：${goal.objective}` : "OpenCode の目標を一時停止しました。";
      return goal ? `Paused OpenCode goal: ${goal.objective}` : "Paused the OpenCode goal.";
    }
    if (action === "resume") {
      if (locale === "zh") return goal ? `已恢复 OpenCode 目标：${goal.objective}` : "已恢复 OpenCode 目标。";
      if (locale === "ja") return goal ? `OpenCode の目標を再開しました：${goal.objective}` : "OpenCode の目標を再開しました。";
      return goal ? `Resumed OpenCode goal: ${goal.objective}` : "Resumed the OpenCode goal.";
    }
    const target = goal?.objective || objective || "";
    if (locale === "zh") return target ? `已启动 OpenCode 目标：${target}` : "已启动 OpenCode 目标。";
    if (locale === "ja") return target ? `OpenCode の目標を開始しました：${target}` : "OpenCode の目標を開始しました。";
    return target ? `Started OpenCode goal: ${target}` : "Started the OpenCode goal.";
  }

  private runTurn(
    worker: Worker,
    sessionKey: string,
    blocks: ContentBlock[],
    input: CodexUserMessageInput,
    goalAction?: Turn["goalAction"],
    goalObjective?: string,
    appliedInstructions?: string | null,
  ): Promise<CodexAdapterResponse> {
    return new Promise<CodexAdapterResponse>((resolve, reject) => {
      const turn: Turn = {
        worker,
        text: "",
        usage: undefined,
        costBaselineUsd: worker.sessionCostUsd,
        latestCostUsd: worker.sessionCostUsd,
        toolSeen: false,
        locale: input.locale,
        onProgress: input.onProgress,
        onEngineEvent: input.onEngineEvent,
        onApprovalRequest: input.onApprovalRequest,
        approvals: new AbortController(),
        eventChain: Promise.resolve(),
        stopRequested: false,
        ...(goalAction ? { goalAction } : {}),
        ...(goalObjective ? { goalObjective } : {}),
        timeoutsDisabled: input.disableRuntimeTimeout === true,
        done: false,
        resolve,
        reject,
      };
      this.flushWake(worker);
      worker.turn = turn;
      worker.lastTurnHandler = input.onEngineEvent;

      if (worker.announceSession && worker.sessionId) {
        worker.announceSession = false;
        this.emit(turn, { type: "session", sessionId: worker.sessionId });
      }

      if (!turn.timeoutsDisabled && this.turnRuntimeLimitMs !== null && this.turnRuntimeLimitMs > 0) {
        const limitMs = this.turnRuntimeLimitMs;
        turn.totalTimer = setTimeout(() => {
          void this.requestTurnStop(
            worker,
            turn,
            new Error(`OpenCode turn timed out after ${formatTimeoutMinutes(limitMs)}`),
            { graceMs: 1_000 },
          );
        }, limitMs);
        turn.totalTimer.unref?.();
      }
      this.resetInactivityWatchdog(worker, turn);

      if (input.abortSignal) {
        const onAbort = () => {
          void this.requestTurnStop(
            worker,
            turn,
            new EngineTurnCancelledError(STOPPED_BY_USER),
            appStopKillOptions(input.abortSignal) ?? { graceMs: APP_STOP_PROCESS_GRACE_MS },
          );
        };
        if (input.abortSignal.aborted) {
          this.settleTurn(turn, new EngineTurnCancelledError(STOPPED_BY_USER));
          return;
        }
        input.abortSignal.addEventListener("abort", onAbort, { once: true });
        turn.abortCleanup = () => input.abortSignal?.removeEventListener("abort", onAbort);
      }

      input.onEngineEvent && void turn.eventChain;
      if (appliedInstructions !== undefined) {
        worker.appliedInstructions = appliedInstructions ?? undefined;
      }
      input.onEngineInputCommitted?.();

      const promptPromise = worker.connection.agent.request(acpMethods.agent.session.prompt, {
        sessionId: worker.sessionId!,
        prompt: blocks,
      });

      void promptPromise.then(
        async (response: PromptResponse) => {
          await turn.eventChain;
          if (turn.done) return;
          const usage = this.mergeTurnUsage(turn, extractToolUsage((response as { usage?: unknown }).usage));
          turn.usage = usage;
          if (turn.stopRequested) {
            const reason = turn.stopReason ?? new EngineTurnCancelledError(STOPPED_BY_USER);
            this.settleTurn(turn, withFailedTurnUsage(reason, usage));
            return;
          }
          if (response.stopReason === "cancelled") {
            this.settleTurn(
              turn,
              withFailedTurnUsage(
                new EngineIncompleteResponseError("OpenCode ACP cancelled the turn unexpectedly", "interrupted"),
                usage,
              ),
            );
            return;
          }
          let finalText = turn.text;
          const nativeId = worker.sessionId ?? sessionKey;
          if (turn.goalAction === "clear") {
            worker.goal = null;
          } else if (turn.goalAction === "set" && turn.goalObjective && !worker.goal) {
            worker.goal = { objective: turn.goalObjective, status: "active" };
          } else if (turn.goalAction === "pause" && worker.goal) {
            worker.goal = { ...worker.goal, status: "paused" };
          } else if (turn.goalAction === "resume" && worker.goal) {
            worker.goal = { ...worker.goal, status: "active" };
          }
          if (!finalText.trim() && turn.goalAction) {
            finalText = this.formatGoalAck(turn.goalAction, worker.goal, turn.goalObjective, turn.locale);
            this.emit(turn, { type: "assistant_text", text: finalText, sessionId: nativeId });
          }
          for (const sub of [...worker.subagents.values()]) {
            if (sub.turn === turn && !sub.closed && sub.status === "running") {
              if (!sub.background || (sub.parentProgressedAfterAnswer && sub.emittedAssistantText && sub.tools.size === 0)) {
                void this.finishSubagent(worker, sub, "done");
              }
            }
          }
          this.emit(turn, { type: "result", text: finalText, sessionId: nativeId });
          await turn.eventChain;
          this.settleTurn(turn, {
            text: finalText,
            sessionId: worker.sessionId ?? undefined,
            ...(usage ? { usage } : {}),
          });
        },
        async (error: unknown) => {
          await turn.eventChain;
          if (turn.done) return;
          const usage = this.mergeTurnUsage(turn, turn.usage);
          if (turn.stopRequested) {
            const reason = turn.stopReason ?? new EngineTurnCancelledError(STOPPED_BY_USER);
            this.settleTurn(turn, withFailedTurnUsage(reason, usage));
            return;
          }
          const base = asAcpError(error);
          const wrapped = turn.toolSeen || turn.text.trim()
            ? new EngineIncompleteResponseError(base.message, "interrupted")
            : this.withStderr(worker, base);
          this.settleTurn(turn, withFailedTurnUsage(wrapped, usage));
        },
      );
    });
  }

  private mergeTurnUsage(turn: Turn, reported: AdapterUsage | undefined): AdapterUsage | undefined {
    const costDelta = turn.latestCostUsd !== undefined
      ? Math.max(0, turn.latestCostUsd - (turn.costBaselineUsd ?? 0))
      : undefined;
    const validCost = costDelta !== undefined && Number.isFinite(costDelta) && costDelta > 0 ? costDelta : undefined;
    if (!reported && validCost === undefined) return undefined;
    return {
      inputTokens: reported?.inputTokens ?? 0,
      outputTokens: reported?.outputTokens ?? 0,
      ...(reported?.cachedTokens ? { cachedTokens: reported.cachedTokens } : {}),
      ...(validCost !== undefined ? { costUsd: validCost } : {}),
    };
  }

  private emit(turn: Turn, event: EngineStreamEvent): void {
    const handler = turn.onEngineEvent;
    if (!handler) return;
    turn.eventChain = turn.eventChain.then(async () => {
      try {
        await handler(event);
      } catch {
        // Never break ACP stream processing due to observer error.
      }
    });
  }

  private resetInactivityWatchdog(worker: Worker, turn: Turn): void {
    if (turn.inactivityTimer) {
      clearTimeout(turn.inactivityTimer);
      turn.inactivityTimer = undefined;
    }
    if (turn.done || turn.timeoutsDisabled || worker.pendingPermissions > 0) return;
    if (this.inactivityTimeoutMs === null || this.inactivityTimeoutMs <= 0) return;
    const inactivityMs = this.inactivityTimeoutMs;
    turn.inactivityTimer = setTimeout(() => {
      void this.requestTurnStop(
        worker,
        turn,
        new Error(`OpenCode turn became inactive after ${formatTimeoutMinutes(inactivityMs)}`),
        { graceMs: 1_000 },
      );
    }, inactivityMs);
    turn.inactivityTimer.unref?.();
  }

  private async requestTurnStop(
    worker: Worker,
    turn: Turn,
    reason: Error,
    killOptions?: { graceMs: number },
  ): Promise<void> {
    if (turn.done || turn.stopRequested) return;
    turn.stopRequested = true;
    turn.stopReason = reason;
    turn.stopKillOptions = killOptions;
    turn.approvals.abort(reason);
    if (worker.sessionId && !worker.removed && !worker.exited) {
      void worker.connection.agent.notify(acpMethods.agent.session.cancel, { sessionId: worker.sessionId }).catch(() => undefined);
    }
    turn.stopTimer = setTimeout(() => {
      if (turn.done) return;
      const usage = this.mergeTurnUsage(turn, turn.usage);
      this.settleTurn(turn, withFailedTurnUsage(reason, usage));
      void this.closeWorker(worker, reason, killOptions);
    }, this.cancelGraceMs);
    turn.stopTimer.unref?.();
  }

  private retireTool(worker: Worker, id: string): void {
    worker.tools.delete(id);
    worker.finishedTools.add(id);
    if (worker.finishedTools.size > MAX_FINISHED_TOOLS_PER_WORKER) {
      const oldest = worker.finishedTools.values().next().value;
      if (oldest !== undefined) worker.finishedTools.delete(oldest);
    }
  }

  private settleTurn(turn: Turn, outcome: CodexAdapterResponse | Error): void {
    if (turn.done) return;
    turn.done = true;
    if (turn.stopTimer) clearTimeout(turn.stopTimer);
    if (turn.totalTimer) clearTimeout(turn.totalTimer);
    if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
    turn.abortCleanup?.();
    turn.approvals.abort();
    const worker = turn.worker;
    if (worker.turn === turn) {
      worker.turn = null;
      for (const id of worker.tools.keys()) this.retireTool(worker, id);
    }
    for (const [toolId, pending] of worker.pendingSubagentTools) {
      if (pending.turn === turn) worker.pendingSubagentTools.delete(toolId);
    }
    const fgStatus: Exclude<OpenCodeSubagentStatus, "running"> = outcome instanceof Error
      ? (turn.stopRequested ? "stopped" : "error")
      : "done";
    for (const sub of [...worker.subagents.values()]) {
      if (sub.turn === turn) {
        sub.turn = undefined;
        if (!sub.closed && sub.status === "running") {
          if (!sub.background) {
            void this.finishSubagent(worker, sub, fgStatus);
          } else if (!(outcome instanceof Error) && sub.parentProgressedAfterAnswer && sub.emittedAssistantText && sub.tools.size === 0) {
            void this.finishSubagent(worker, sub, "done");
          }
        }
      }
    }
    worker.lastActivityAt = Date.now();
    if (outcome instanceof Error) turn.reject(outcome);
    else turn.resolve(outcome);
  }

  async steerActiveTurn(
    sessionId: string,
    input: {
      text: string;
      throwOnError?: boolean;
      onOutcome?: (outcome: SteeringApplication, meta?: { live?: boolean }) => void;
    },
  ): Promise<boolean> {
    const trimmed = input.text.trim();
    if (!trimmed) return false;
    const worker = this.workers.get(sessionId);
    if (!worker || worker.removed || worker.closing || !worker.sessionId) {
      if (input.throwOnError) throw new EngineSteeringRejectedError("not_ready");
      return false;
    }
    const turn = worker.turn;
    if (!turn || turn.done || turn.stopRequested) {
      if (input.throwOnError) throw new EngineSteeringRejectedError("stale");
      return false;
    }
    if (!this.supportsSessionSteering(sessionId)) {
      if (input.throwOnError) throw new EngineSteeringRejectedError("unsupported");
      return false;
    }

    try {
      const response = await withTimeout(
        (worker.connection.agent as unknown as {
          request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
        }).request("_session/steering", {
          sessionId: worker.sessionId,
          prompt: [{ type: "text", text: trimmed }],
          _meta: { steering: { idleBehavior: "promptRequired" } },
        }),
        this.steerTimeoutMs,
        "OpenCode steering request timed out",
      );
      const outcome = typeof response?.outcome === "string" ? response.outcome : "";
      if (outcome === "injected") {
        input.onOutcome?.({ status: "applied", via: "fold" }, { live: true });
        return true;
      }
      if (outcome === "promptRequired") {
        input.onOutcome?.({ status: "dropped", reason: "not_started" });
        if (input.throwOnError) throw new EngineSteeringRejectedError("stale");
        return false;
      }
      if (input.throwOnError) throw new Error(`Unexpected OpenCode steering outcome: ${outcome || "unknown"}`);
      return false;
    } catch (error) {
      if (error instanceof EngineSteeringRejectedError) throw error;
      if (error instanceof RequestError && error.code === -32601) {
        if (input.throwOnError) throw new EngineSteeringRejectedError("unsupported");
        return false;
      }
      if (input.throwOnError) throw asAcpError(error);
      return false;
    }
  }

  private handleUpdate(worker: Worker, notification: SessionNotification): void {
    worker.lastActivityAt = Date.now();
    const update = notification.update as Record<string, unknown>;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    if (kind === "available_commands_update") {
      const raw = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      const parsed: Array<{ name: string; description: string }> = [];
      for (const item of raw) {
        const rec = asRecord(item);
        const name = typeof rec?.name === "string" ? rec.name.trim() : "";
        if (!name || !NATIVE_COMMAND_NAME.test(name)) continue;
        parsed.push({
          name,
          description: typeof rec?.description === "string" ? rec.description.trim().slice(0, 240) : "",
        });
        if (parsed.length >= MAX_NATIVE_COMMANDS) break;
      }
      this.cachedCommands = parsed;
      this.receivedCommands = true;
      return;
    }

    // Ignore session notifications (such as session/load history replay) until the worker is bound to a session.
    if (!worker.sessionId) return;

    // Child-session updates carry `_meta["opencode/child-session"]`, `_meta["opencode/childSessionId"]`,
    // or a distinct `sessionId`. Route them into first-class `type: "scoped"` subagent streams both
    // during an active turn and after the turn finishes, without ever mutating parent state or trackWake.
    const childMeta = extractChildSessionMeta(worker, notification, update);
    if (childMeta) {
      if (worker.turn && !worker.turn.done) {
        this.resetInactivityWatchdog(worker, worker.turn);
      }
      this.handleChildUpdate(worker, kind, update, childMeta);
      return;
    }

    const meta = asRecord(update._meta);

    if (kind === "config_option_update") {
      this.applyConfigOptionsUpdate(worker, update.configOptions);
      return;
    }

    if (kind === "current_mode_update") {
      if (typeof update.currentModeId === "string") worker.currentModeId = update.currentModeId;
      return;
    }

    if (kind === "session_info_update" && meta && Object.prototype.hasOwnProperty.call(meta, "opencode/goal")) {
      const rawGoal = meta["opencode/goal"];
      if (rawGoal === null) {
        worker.goal = null;
      } else {
        const goalRec = asRecord(rawGoal);
        if (goalRec && typeof goalRec.objective === "string") {
          worker.goal = {
            ...(typeof goalRec.id === "string" ? { id: goalRec.id } : {}),
            objective: goalRec.objective,
            status: typeof goalRec.status === "string" ? goalRec.status : "active",
            ...(typeof goalRec.reason === "string" && goalRec.reason ? { reason: goalRec.reason } : {}),
            ...(typeof goalRec.rounds === "number" && Number.isFinite(goalRec.rounds) ? { rounds: goalRec.rounds } : {}),
            ...(typeof goalRec.maxRounds === "number" && Number.isFinite(goalRec.maxRounds) ? { maxRounds: goalRec.maxRounds } : {}),
            ...(typeof goalRec.updatedAt === "number" && Number.isFinite(goalRec.updatedAt) ? { updatedAt: goalRec.updatedAt } : {}),
          };
        }
      }
    }

    // Compaction summarizes away the prompt that carried <system_instructions>; send them again next prompt.
    if (kind === "session_info_update" && asRecord(meta?.["opencode/compaction"])?.status === "completed") {
      worker.appliedInstructions = undefined;
    }

    const turn = worker.turn;
    if (!turn || turn.done) {
      if (kind === "usage_update") this.recordUsageUpdate(worker, null, update);
      this.trackWake(worker, kind, update);
      return;
    }
    this.resetInactivityWatchdog(worker, turn);

    if (kind === "agent_message_chunk") {
      const msgBaseId = extractBaseMessageId(update.messageId);
      if (msgBaseId) {
        turn.lastParentMessageId = msgBaseId;
        this.markParentProgressedForSubagents(worker, turn, msgBaseId);
      }
      const content = asRecord(update.content);
      if (content?.type === "text" && typeof content.text === "string" && content.text.length > 0) {
        turn.text += content.text;
        turn.onProgress?.(turn.text);
        this.emit(turn, {
          type: "assistant_text",
          text: content.text,
          delta: true,
          sessionId: worker.sessionId ?? undefined,
        });
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const msgBaseId = extractBaseMessageId(update.messageId);
      if (msgBaseId) {
        turn.lastParentMessageId = msgBaseId;
        this.markParentProgressedForSubagents(worker, turn, msgBaseId);
      }
      const content = asRecord(update.content);
      if (content?.type === "text" && typeof content.text === "string" && content.text.length > 0) {
        this.emit(turn, {
          type: "thinking",
          text: content.text,
          delta: true,
          sessionId: worker.sessionId ?? undefined,
        });
      }
      return;
    }

    if (kind === "usage_update") {
      this.recordUsageUpdate(worker, turn, update);
      return;
    }

    if (kind === "session_info_update") {
      const compaction = asRecord(meta?.["opencode/compaction"]);
      if (compaction && typeof compaction.status === "string") {
        const status = compaction.status === "started" || compaction.status === "completed" || compaction.status === "failed"
          ? compaction.status
          : undefined;
        if (status) {
          const id = typeof compaction.messageId === "string" && compaction.messageId ? compaction.messageId : `compact-${randomUUID().slice(0, 8)}`;
          this.emit(turn, {
            type: "context_compaction",
            id,
            status,
            sessionId: worker.sessionId ?? undefined,
          });
        }
      }
      return;
    }

    if (kind === "plan") {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const todos = entries
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry.content === "string" && entry.content.trim()))
        .map((entry) => ({
          content: String(entry.content).trim(),
          status: mapPlanStatus(entry.status),
        }));
      if (todos.length > 0) {
        this.emit(turn, { type: "plan_update", todos, sessionId: worker.sessionId ?? undefined });
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      this.handleToolUpdate(worker, turn, update);
    }
  }

  private markParentProgressedForSubagents(worker: Worker, turn: Turn, msgBaseId: string): void {
    for (const sub of worker.subagents.values()) {
      if (
        sub.turn === turn
        && sub.background
        && !sub.closed
        && sub.status === "running"
        && sub.hadToolCall
        && sub.emittedAssistantText
        && sub.tools.size === 0
        && msgBaseId !== sub.launchParentMessageId
      ) {
        sub.parentProgressedAfterAnswer = true;
      }
    }
  }

  private emitSubagentEvent(worker: Worker, sub: OpenCodeSubagent, event: ScopedEngineEvent): Promise<void> {
    const turn = worker.turn;
    const handler = sub.owner ?? (turn && !turn.done ? turn.onEngineEvent : undefined) ?? worker.lastTurnHandler;
    if (!handler) return Promise.resolve();
    const detached = sub.detached || sub.background || !turn || turn.done || handler !== turn.onEngineEvent;
    if (detached) sub.detached = true;
    const wrapped: Extract<EngineStreamEvent, { type: "scoped" }> = {
      type: "scoped",
      scope: sub.scope,
      ...(sub.rootScope ? { rootScope: sub.rootScope } : {}),
      origin: "bound",
      taskId: sub.taskId,
      ...(detached ? { detached: true } : {}),
      event,
    };
    if (turn && !turn.done && handler === turn.onEngineEvent) {
      const delivered = turn.eventChain.then(async () => {
        try {
          await handler(wrapped);
        } catch {
          // Never break ACP stream processing due to observer error.
        }
      });
      turn.eventChain = delivered;
      sub.emitChain = sub.emitChain.then(() => delivered);
      return delivered;
    }
    const delivered = sub.emitChain.then(async () => {
      try {
        await handler(wrapped);
      } catch {
        // Never break ACP stream processing due to observer error.
      }
    });
    sub.emitChain = delivered;
    return delivered;
  }

  private matchPendingSubagentTool(worker: Worker, explicitParentToolId?: string, labelHint?: string): PendingSubagentTool | undefined {
    if (explicitParentToolId) {
      const direct = worker.pendingSubagentTools.get(explicitParentToolId);
      if (direct) return direct;
    }
    const unlinked = [...worker.pendingSubagentTools.values()].filter((p) => !worker.subagentByParentToolId.has(p.toolCallId));
    if (unlinked.length === 0) return undefined;
    if (labelHint) {
      const byLabel = unlinked.filter((p) => p.label && p.label === labelHint);
      if (byLabel.length === 1) return byLabel[0];
    }
    if (unlinked.length === 1) return unlinked[0];
    return undefined;
  }

  private stoppedLaunch(sub: OpenCodeSubagent | undefined, id: string | undefined, observed: boolean): boolean {
    if (!sub?.stoppedLaunches) return false;
    if (!id || sub.stoppedLaunches.has(id)) return true;
    // With no original call ID, a lone terminal update is not evidence
    // of a new launch. An observed start can legitimately reuse the child.
    return !!sub.stoppedWithoutParent && id !== sub.parentToolCallId && !observed;
  }

  private ensureSubagent(
    worker: Worker,
    childSessionId: string,
    opts: {
      parentToolCallId?: string;
      parentSessionId?: string;
      label?: string;
      background?: boolean;
      turn?: Turn;
      owner?: CodexUserMessageInput["onEngineEvent"];
      reopen?: boolean;
    } = {},
  ): OpenCodeSubagent {
    const now = Date.now();
    const pending = this.matchPendingSubagentTool(worker, opts.parentToolCallId, opts.label);
    const parentToolCallId = opts.parentToolCallId ?? pending?.toolCallId;
    const resolvedLabel = opts.label || pending?.label;
    const background = Boolean(opts.background || pending?.background);
    const turn = opts.turn ?? pending?.turn;
    const owner = opts.owner ?? turn?.onEngineEvent ?? worker.lastTurnHandler;

    if (pending && parentToolCallId === pending.toolCallId) {
      worker.pendingSubagentTools.delete(pending.toolCallId);
    }

    const parentSub = opts.parentSessionId && opts.parentSessionId !== worker.sessionId
      ? worker.subagents.get(opts.parentSessionId)
      : undefined;

    let sub = worker.subagents.get(childSessionId);
    if (!sub) {
      const taskId = `oc_sub_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const label = (resolvedLabel || "Subagent").slice(0, 500);
      const isBg = background || Boolean(parentSub?.background);
      const scope: RunScope = {
        id: taskId,
        kind: "subagent",
        label: label.slice(0, 512),
        ...(parentSub ? { parentId: parentSub.scope.id } : {}),
        ...(parentToolCallId ? { parentCallId: parentToolCallId.slice(0, 512) } : {}),
      };
      sub = {
        childSessionId,
        taskId,
        scope,
        ...(parentSub ? { rootScope: parentSub.rootScope ?? parentSub.scope, parentSubagentId: parentSub.childSessionId } : {}),
        ...(parentToolCallId ? { parentToolCallId } : {}),
        ...(turn ? { turn } : {}),
        ...(owner ? { owner } : {}),
        ownerBound: Boolean(owner),
        ...(taskEventInput(owner) ? { sourceInputId: taskEventInput(owner) } : {}),
        label,
        hasExplicitLabel: Boolean(resolvedLabel),
        background: isBg,
        detached: isBg || !worker.turn || worker.turn.done,
        status: "running",
        closed: false,
        userStopped: false,
        stopping: false,
        activation: 1,
        startedAt: now,
        updatedAt: now,
        lastChildUpdateAt: now,
        hadToolCall: false,
        emittedAssistantText: false,
        launchParentMessageId: turn?.lastParentMessageId,
        parentProgressedAfterAnswer: false,
        assistantProgress: "",
        tools: new Map(),
        finishedTools: new Set(),
        emitChain: Promise.resolve(),
      };
      worker.subagents.set(childSessionId, sub);
      worker.subagentByTaskId.set(taskId, sub);
      if (parentToolCallId) worker.subagentByParentToolId.set(parentToolCallId, sub);
      this.pruneSubagents(worker);
      void this.emitSubagentEvent(worker, sub, { type: "scope_status", status: "running" });
      return sub;
    }

    if (sub.closed) {
      // A delayed launch acknowledgement cannot undo /stop. A new parent
      // invocation may deliberately resume the same native child session.
      if (!opts.reopen || (sub.userStopped && (!opts.parentToolCallId || opts.parentToolCallId === sub.parentToolCallId))) return sub;
      sub.activation += 1;
      const nextLabel = (resolvedLabel || sub.label || "Subagent").slice(0, 500);
      const isBg = background || sub.background || Boolean(parentSub?.background);
      const nextParentCallId = parentToolCallId ?? sub.parentToolCallId;
      sub.label = nextLabel;
      sub.hasExplicitLabel = sub.hasExplicitLabel || Boolean(resolvedLabel);
      sub.background = isBg;
      sub.detached = isBg || !worker.turn || worker.turn.done;
      sub.status = "running";
      sub.closed = false;
      sub.userStopped = false;
      sub.stopping = false;
      sub.finishedAt = undefined;
      sub.assistantProgress = "";
      sub.progress = undefined;
      sub.updatedAt = now;
      sub.lastChildUpdateAt = now;
      sub.hadToolCall = false;
      sub.emittedAssistantText = false;
      sub.launchParentMessageId = turn?.lastParentMessageId;
      sub.parentProgressedAfterAnswer = false;
      sub.tools.clear();
      sub.finishedTools.clear();
      if (turn) sub.turn = turn;
      if (owner) {
        sub.owner = owner;
        sub.ownerBound = true;
        sub.sourceInputId = taskEventInput(owner);
      }
      if (nextParentCallId) {
        if (sub.parentToolCallId && worker.subagentByParentToolId.get(sub.parentToolCallId) === sub) {
          worker.subagentByParentToolId.delete(sub.parentToolCallId);
        }
        sub.parentToolCallId = nextParentCallId;
        worker.subagentByParentToolId.set(nextParentCallId, sub);
      }
      sub.scope = {
        id: `${sub.taskId}_r${sub.activation}`.slice(0, 128),
        kind: "subagent",
        label: nextLabel.slice(0, 512),
        ...(parentSub ? { parentId: parentSub.scope.id } : sub.scope.parentId ? { parentId: sub.scope.parentId } : {}),
        ...(nextParentCallId ? { parentCallId: nextParentCallId.slice(0, 512) } : {}),
      };
      void this.emitSubagentEvent(worker, sub, { type: "scope_status", status: "running" });
      return sub;
    }

    sub.updatedAt = now;
    if (resolvedLabel && (!sub.hasExplicitLabel || sub.label === "Subagent")) {
      sub.label = resolvedLabel.slice(0, 500);
      sub.hasExplicitLabel = true;
      sub.scope = { ...sub.scope, label: sub.label.slice(0, 512) };
    }
    if (parentToolCallId && !sub.parentToolCallId) {
      sub.parentToolCallId = parentToolCallId;
      sub.scope = { ...sub.scope, parentCallId: parentToolCallId.slice(0, 512) };
      worker.subagentByParentToolId.set(parentToolCallId, sub);
    }
    if (background && !sub.background) {
      sub.background = true;
      sub.detached = true;
    }
    if (turn && !sub.turn) sub.turn = turn;
    if (owner && !sub.owner) {
      sub.owner = owner;
      sub.ownerBound = true;
      sub.sourceInputId = taskEventInput(owner);
    }
    return sub;
  }

  private finishSubagent(
    worker: Worker,
    sub: OpenCodeSubagent,
    status: Exclude<OpenCodeSubagentStatus, "running">,
  ): Promise<void> {
    if (sub.closed) return sub.emitChain;
    if (sub.userStopped) {
      const stopped = sub.stoppedLaunches ??= new Set<string>();
      // A child may speak before the parent reports its session ID. With
      // parallel launches we cannot yet attribute that child to one call.
      // Explicit requests to resume a session can still be approved later.
      if (!sub.parentToolCallId) {
        sub.stoppedWithoutParent = true;
        for (const pending of worker.pendingSubagentTools.values()) {
          const input = asRecord(pending.rawInput);
          if (!input?.sessionID && !input?.sessionId && !input?.task_id) stopped.add(pending.toolCallId);
        }
      } else stopped.add(sub.parentToolCallId);
      while (stopped.size > MAX_FINISHED_TOOLS_PER_SUBAGENT) stopped.delete(stopped.values().next().value!);
    }
    const now = Date.now();
    sub.closed = true;
    sub.status = status;
    sub.stopping = false;
    sub.updatedAt = now;
    sub.finishedAt = now;
    sub.turn = undefined;
    sub.assistantProgress = "";
    sub.tools.clear();
    sub.finishedTools.clear();
    const delivery = this.emitSubagentEvent(worker, sub, { type: "scope_status", status });
    // Release the per-turn closure once terminal emission is queued so bounded finished
    // subagents never pin old turn callbacks or run-card controllers in memory.
    sub.owner = undefined;

    const descendants: Promise<void>[] = [];
    for (const child of [...worker.subagents.values()]) {
      if (child.parentSubagentId === sub.childSessionId && !child.closed && child.status === "running") {
        if (sub.userStopped) child.userStopped = true;
        descendants.push(this.finishSubagent(worker, child, status === "stopped" ? "stopped" : "unknown"));
      }
    }
    this.pruneSubagents(worker);
    return descendants.length > 0
      ? Promise.allSettled([delivery, ...descendants]).then(() => undefined)
      : delivery;
  }

  private pruneSubagents(worker: Worker): void {
    if (worker.subagents.size <= MAX_SUBAGENTS_PER_WORKER) return;
    const closed = [...worker.subagents.values()]
      .filter((sub) => sub.closed || sub.status !== "running")
      .sort((a, b) => (a.finishedAt ?? a.updatedAt) - (b.finishedAt ?? b.updatedAt));
    for (const sub of closed) {
      if (worker.subagents.size <= MAX_SUBAGENTS_PER_WORKER) break;
      worker.subagents.delete(sub.childSessionId);
      worker.subagentByTaskId.delete(sub.taskId);
      if (sub.parentToolCallId && worker.subagentByParentToolId.get(sub.parentToolCallId) === sub) {
        worker.subagentByParentToolId.delete(sub.parentToolCallId);
      }
    }
    while (worker.subagents.size > MAX_SUBAGENTS_PER_WORKER) {
      const oldest = worker.subagents.values().next().value;
      if (!oldest) break;
      worker.subagents.delete(oldest.childSessionId);
      worker.subagentByTaskId.delete(oldest.taskId);
      if (oldest.parentToolCallId && worker.subagentByParentToolId.get(oldest.parentToolCallId) === oldest) {
        worker.subagentByParentToolId.delete(oldest.parentToolCallId);
      }
    }
  }

  private sealAllOpenSubagents(
    worker: Worker,
    status: Exclude<OpenCodeSubagentStatus, "running">,
  ): Promise<void> {
    const deliveries: Promise<void>[] = [];
    for (const sub of [...worker.subagents.values()]) {
      if (!sub.closed && sub.status === "running") {
        deliveries.push(this.finishSubagent(worker, sub, status));
      }
    }
    return deliveries.length > 0 ? Promise.allSettled(deliveries).then(() => undefined) : Promise.resolve();
  }

  private handleChildUpdate(
    worker: Worker,
    kind: string,
    update: Record<string, unknown>,
    childMeta: ChildSessionMeta,
  ): void {
    if (kind === "config_option_update" || kind === "current_mode_update") return;
    const existing = worker.subagents.get(childMeta.childSessionId);

    if (kind === "usage_update") {
      if (existing && !existing.closed) {
        const now = Date.now();
        existing.updatedAt = now;
        existing.lastChildUpdateAt = now;
      }
      return;
    }

    if (kind === "session_info_update") {
      const meta = asRecord(update._meta);
      if (!existing && meta && Object.prototype.hasOwnProperty.call(meta, "opencode/goal") && !childMeta.explicitObject) {
        return;
      }
      if (!existing) return;
      const now = Date.now();
      existing.updatedAt = now;
      existing.lastChildUpdateAt = now;
      const title = nonEmptyString(update.title) ?? childMeta.title;
      if (title && (!existing.hasExplicitLabel || existing.label === "Subagent")) {
        existing.label = title.slice(0, 500);
        existing.hasExplicitLabel = true;
        existing.scope = { ...existing.scope, label: existing.label.slice(0, 512) };
      }
      const terminal = mapChildTerminalStatus(nonEmptyString(update.status) ?? childMeta.status);
      if (terminal && !existing.closed) {
        void this.finishSubagent(worker, existing, terminal);
      }
      return;
    }

    if (existing?.closed) return;

    const isChunk = kind === "agent_thought_chunk" || kind === "agent_message_chunk";
    const isTool = kind === "tool_call" || kind === "tool_call_update";
    if (!isChunk && !isTool) return;

    let chunkText: string | undefined;
    if (isChunk) {
      const content = asRecord(update.content);
      if (content?.type !== "text" || typeof content.text !== "string" || !content.text.length) return;
      chunkText = content.text;
    }
    if (isTool && (typeof update.toolCallId !== "string" || !update.toolCallId)) return;

    const activeTurn = worker.turn && !worker.turn.done ? worker.turn : undefined;
    const sub = this.ensureSubagent(worker, childMeta.childSessionId, {
      parentToolCallId: childMeta.parentToolCallId,
      parentSessionId: childMeta.parentSessionId,
      label: childMeta.title,
      background: !activeTurn,
      turn: activeTurn,
      owner: activeTurn?.onEngineEvent ?? worker.lastTurnHandler,
    });
    if (sub.closed) return;

    const now = Date.now();
    sub.updatedAt = now;
    sub.lastChildUpdateAt = now;
    sub.parentProgressedAfterAnswer = false;

    if (kind === "agent_thought_chunk" && chunkText) {
      void this.emitSubagentEvent(worker, sub, {
        type: "thinking",
        text: chunkText,
        delta: true,
        sessionId: sub.childSessionId,
      });
    } else if (kind === "agent_message_chunk" && chunkText) {
      sub.emittedAssistantText = true;
      sub.assistantProgress = (sub.assistantProgress + chunkText).slice(-600);
      const trimmed = sub.assistantProgress.replace(/\s+/g, " ").trim();
      if (trimmed) sub.progress = trimmed.slice(-500);
      void this.emitSubagentEvent(worker, sub, {
        type: "assistant_text",
        text: chunkText,
        delta: true,
        sessionId: sub.childSessionId,
      });
    } else if (isTool) {
      sub.hadToolCall = true;
      sub.emittedAssistantText = false;
      sub.assistantProgress = "";
      this.handleChildToolUpdate(worker, sub, update);
    }

    const terminal = mapChildTerminalStatus(childMeta.status);
    if (terminal && !sub.closed) {
      void this.finishSubagent(worker, sub, terminal);
    }
  }

  private handleChildToolUpdate(
    worker: Worker,
    sub: OpenCodeSubagent,
    update: Record<string, unknown>,
  ): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
    if (!id || sub.finishedTools.has(id)) return;

    let tool = sub.tools.get(id);
    if (!tool) {
      const name = (typeof update.name === "string" && update.name.trim())
        || (typeof update.title === "string" && update.title.trim())
        || (typeof update.kind === "string" && update.kind.trim())
        || "tool";
      tool = {
        id,
        name,
        kind: typeof update.kind === "string" ? update.kind : undefined,
        title: typeof update.title === "string" ? update.title : undefined,
        rawInput: update.rawInput,
        status: typeof update.status === "string" ? update.status : "pending",
        emittedUse: false,
        emittedResult: false,
        emittedPermission: false,
      };
      sub.tools.set(id, tool);
    }

    if (typeof update.name === "string" && update.name.trim()) tool.name = update.name.trim();
    if (typeof update.kind === "string" && update.kind.trim()) tool.kind = update.kind.trim();
    if (typeof update.title === "string" && update.title.trim()) tool.title = update.title.trim();
    if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
    if (typeof update.status === "string") tool.status = update.status;
    const locPath = extractLocationPath(update.locations);
    if (locPath) tool.locationPath = locPath;

    const textOutput = extractTextFromContent(update.content);
    if (textOutput) tool.lastOutput = textOutput;
    const diffs = extractDiffsFromContent(update.content, tool.locationPath);
    if (diffs.length > 0) tool.diffs = diffs;

    if (!tool.emittedUse && (tool.status === "in_progress" || tool.status === "completed" || tool.status === "failed")) {
      tool.emittedUse = true;
      sub.progress = formatChildToolProgress(tool, sub.label);
      void this.emitSubagentEvent(worker, sub, {
        type: "tool_use",
        toolName: tool.name,
        toolInput: tool.rawInput ?? (tool.title ? { title: tool.title } : undefined),
        toolUseId: id,
        sessionId: sub.childSessionId,
      });
    }

    if ((tool.status === "completed" || tool.status === "failed") && !tool.emittedResult) {
      tool.emittedResult = true;
      const result = extractToolResultPayload(tool, update);
      // A single tool failure inside a child subagent is recoverable: report tool_result(isError)
      // without sealing or terminating the child scope itself.
      void this.emitSubagentEvent(worker, sub, {
        type: "tool_result",
        toolUseId: id,
        toolName: tool.name,
        ...result,
        sessionId: sub.childSessionId,
      });
      sub.tools.delete(id);
      sub.finishedTools.add(id);
      if (sub.finishedTools.size > MAX_FINISHED_TOOLS_PER_SUBAGENT) {
        const oldest = sub.finishedTools.values().next().value;
        if (oldest !== undefined) sub.finishedTools.delete(oldest);
      }
    }
  }

  private trackWake(worker: Worker, kind: string, update: Record<string, unknown>): void {
    if (!worker.sessionId || worker.removed || worker.closing) return;
    if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk" && kind !== "tool_call" && kind !== "tool_call_update" && kind !== "usage_update") return;
    if (kind === "usage_update" && !worker.wake) return;
    if ((kind === "tool_call" || kind === "tool_call_update") && typeof update.toolCallId === "string"
      && worker.finishedTools.has(update.toolCallId)) return;
    const wake = worker.wake ??= {
      text: "",
      openTools: new Set(),
      owner: worker.lastTurnHandler,
      startedAt: Date.now(),
      launchedSubagents: new Set(),
    };
    if (wake.timer) clearTimeout(wake.timer);
    wake.timer = undefined;
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    const finished = update.status === "completed" || update.status === "failed";
    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolName = nonEmptyString(update.name) ?? nonEmptyString(update.title);
      const textOutput = extractTextFromContent(update.content);
      const pseudoTool: ToolState = {
        id: id ?? "",
        name: toolName ?? "",
        title: nonEmptyString(update.title),
        rawInput: update.rawInput,
        status: typeof update.status === "string" ? update.status : "pending",
        emittedUse: false,
        emittedResult: false,
        emittedPermission: false,
        lastOutput: textOutput || undefined,
      };
      const wakeChildId = extractChildSessionIdFromParentTool(worker, pseudoTool, update, textOutput);
      const wakeLabel = extractSubagentLabel(update.rawInput, nonEmptyString(update.title));
      if (id && !wakeChildId && isSubagentToolName(toolName) && update.status === "in_progress") {
        worker.pendingSubagentTools.set(id, {
          toolCallId: id,
          label: wakeLabel,
          rawInput: update.rawInput,
          background: true,
          startedAt: Date.now(),
        });
        if (worker.pendingSubagentTools.size > MAX_PENDING_SUBAGENT_TOOLS) {
          const oldest = worker.pendingSubagentTools.keys().next().value;
          if (oldest !== undefined) worker.pendingSubagentTools.delete(oldest);
        }
      } else if (wakeChildId && (isSubagentToolName(toolName) || isBackgroundSubagentLaunch(update.rawInput, update, textOutput) || (id ? worker.pendingSubagentTools.has(id) : false))) {
        const pendingTool = id ? worker.pendingSubagentTools.get(id) : undefined;
        if (id) worker.pendingSubagentTools.delete(id);
        const child = worker.subagents.get(wakeChildId);
        const started = kind === "tool_call" || update.status === "in_progress" || !!pendingTool
          || (!!id && (wake.openTools.has(id) || child?.pendingResumeId === id));
        wake.launchedSubagents.add(wakeChildId);
        if (!this.stoppedLaunch(child, id, started)) {
          const sub = this.ensureSubagent(worker, wakeChildId, {
            parentToolCallId: id,
            label: wakeLabel ?? pendingTool?.label,
            background: true,
            owner: wake.owner ?? worker.lastTurnHandler,
            reopen: update.status !== "failed",
          });
          // A resume can start while the previous activation is still live.
          // Keep its ID across a stop even if the wake timer fires first.
          if (id && !finished && id !== sub.parentToolCallId) sub.pendingResumeId = id;
          if (finished && sub.pendingResumeId === id) sub.pendingResumeId = undefined;
          if (update.status === "failed" && !sub.closed) void this.finishSubagent(worker, sub, "error");
        }
      }
    }
    if (kind === "agent_message_chunk") {
      const content = asRecord(update.content);
      if (content?.type === "text" && typeof content.text === "string") wake.text += content.text;
    } else if (kind === "usage_update") {
      wake.openTools.clear();
    } else if (id && finished) {
      wake.openTools.delete(id);
      worker.pendingSubagentTools.delete(id);
    } else if (kind === "tool_call" && id) {
      wake.openTools.add(id);
    }
    // Any update can cancel the previous timer, even a thought after the last
    // text chunk. Retire quiet tool-only wakes too, without emitting empty text.
    if (wake.openTools.size) return;
    const quietMs = kind === "usage_update" ? Math.min(this.wakeQuietMs, 500) : Math.max(this.wakeQuietMs, 100);
    wake.timer = setTimeout(() => this.flushWake(worker), quietMs);
    wake.timer.unref?.();
  }

  /** Deliver autonomous post-turn output (e.g. completed background subagents or /goal rounds)
   * as a follow-up task_notification rather than dropping it silently. */
  private flushWake(worker: Worker): void {
    const wake = worker.wake;
    if (!wake) return;
    worker.wake = null;
    if (wake.timer) clearTimeout(wake.timer);
    if (worker.removed || worker.closing) return;
    const text = wake.text.trim();
    const handler = wake.owner ?? worker.lastTurnHandler;
    if (!text || !handler || !worker.sessionId) return;

    // OpenCode v2.5.1 delivers background subagent completion by waking the parent session
    // autonomously without emitting a separate child idle frame. Seal an unambiguously
    // completed background subagent so its scoped card & /tasks status settle cleanly.
    if (worker.goal?.status !== "active") {
      const candidates = [...worker.subagents.values()].filter(
        (sub) => sub.background
          && sub.status === "running"
          && !sub.closed
          && !wake.launchedSubagents.has(sub.childSessionId)
          && sub.startedAt <= wake.startedAt
          && sub.lastChildUpdateAt <= wake.startedAt,
      );
      if (candidates.length === 1) {
        void this.finishSubagent(worker, candidates[0]!, "done");
      } else if (candidates.length > 1) {
        // Seal the ones the wake names and every one with no open child tool. OpenCode sends no
        // idle frame for them, so leaving them "running" would hold hasPendingNativeWork() true
        // forever (blocking drain and idle reaping). One still inside a child tool stays open.
        for (const sub of candidates) {
          if (text.includes(sub.childSessionId) || sub.tools.size === 0) void this.finishSubagent(worker, sub, "done");
        }
      }
    }

    const event: EngineStreamEvent = {
      type: "task_notification",
      text,
      sessionId: worker.sessionId,
      status: "completed",
      origin: "bound",
    };
    try {
      void Promise.resolve(handler(event)).catch(() => undefined);
    } catch {
      // Delivery is best-effort here.
    }
  }

  private recordUsageUpdate(worker: Worker, turn: Turn | null, update: Record<string, unknown>): void {
    const used = typeof update.used === "number" && Number.isFinite(update.used) ? update.used : undefined;
    const size = typeof update.size === "number" && Number.isFinite(update.size) ? update.size : undefined;
    if (used !== undefined && size !== undefined && size > 0) {
      worker.contextUsage = { used, size };
    }
    const cost = asRecord(update.cost);
    const amount = typeof cost?.amount === "number" && Number.isFinite(cost.amount) ? cost.amount : undefined;
    if (amount !== undefined && amount >= 0) {
      worker.sessionCostUsd = amount;
      if (turn) turn.latestCostUsd = amount;
    }
  }

  private handleToolUpdate(worker: Worker, turn: Turn, update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
    if (!id || worker.finishedTools.has(id)) return;
    turn.toolSeen = true;

    let tool = worker.tools.get(id);
    const started = !!tool || update.sessionUpdate === "tool_call" || update.status === "in_progress";
    if (!tool) {
      const name = (typeof update.name === "string" && update.name.trim())
        || (typeof update.title === "string" && update.title.trim())
        || (typeof update.kind === "string" && update.kind.trim())
        || "tool";
      tool = {
        id,
        name,
        kind: typeof update.kind === "string" ? update.kind : undefined,
        title: typeof update.title === "string" ? update.title : undefined,
        rawInput: update.rawInput,
        status: typeof update.status === "string" ? update.status : "pending",
        emittedUse: false,
        emittedResult: false,
        emittedPermission: false,
      };
      worker.tools.set(id, tool);
    }

    if (typeof update.name === "string" && update.name.trim()) tool.name = update.name.trim();
    if (typeof update.kind === "string" && update.kind.trim()) tool.kind = update.kind.trim();
    if (typeof update.title === "string" && update.title.trim()) tool.title = update.title.trim();
    if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
    if (typeof update.status === "string") tool.status = update.status;
    const locPath = extractLocationPath(update.locations);
    if (locPath) tool.locationPath = locPath;

    const textOutput = extractTextFromContent(update.content);
    if (textOutput) {
      tool.lastOutput = textOutput;
    }
    const diffs = extractDiffsFromContent(update.content, tool.locationPath);
    if (diffs.length > 0) tool.diffs = diffs;

    const isDelegate = isSubagentToolName(tool.name);
    const childSessionId = isDelegate ? extractChildSessionIdFromParentTool(worker, tool, update, textOutput) : undefined;
    const delegateLabel = isDelegate ? extractSubagentLabel(tool.rawInput, tool.title) : undefined;
    const delegateBg = isDelegate ? isBackgroundSubagentLaunch(tool.rawInput, update, textOutput) : false;

    // OpenCode emits an initial `pending` tool_call stub (often with only `{ cwd }` or `{}`),
    // followed by `in_progress` carrying the real command/args/title. Wait until the call leaves
    // `pending` before emitting `tool_use` so the run card shows real tool inputs.
    if (!tool.emittedUse && (tool.status === "in_progress" || tool.status === "completed" || tool.status === "failed")) {
      tool.emittedUse = true;
      this.emit(turn, {
        type: "tool_use",
        toolName: tool.name,
        toolInput: tool.rawInput ?? (tool.title ? { title: tool.title } : undefined),
        toolUseId: id,
        sessionId: worker.sessionId ?? undefined,
      });
    }

    const stopped = childSessionId && this.stoppedLaunch(worker.subagents.get(childSessionId), id, started);
    if (isDelegate && !stopped && tool.status !== "pending") {
      if (childSessionId) {
        worker.pendingSubagentTools.delete(id);
        this.ensureSubagent(worker, childSessionId, {
          parentToolCallId: id,
          label: delegateLabel,
          background: delegateBg,
          turn,
          owner: turn.onEngineEvent,
          reopen: tool.status === "in_progress" || (tool.status === "completed" && delegateBg),
        });
      } else if (tool.status === "in_progress" && !worker.subagentByParentToolId.has(id)) {
        worker.pendingSubagentTools.set(id, {
          toolCallId: id,
          label: delegateLabel,
          rawInput: tool.rawInput,
          background: delegateBg,
          startedAt: Date.now(),
          turn,
        });
        if (worker.pendingSubagentTools.size > MAX_PENDING_SUBAGENT_TOOLS) {
          const oldest = worker.pendingSubagentTools.keys().next().value;
          if (oldest !== undefined) worker.pendingSubagentTools.delete(oldest);
        }
      }
    }

    if ((tool.status === "completed" || tool.status === "failed") && !tool.emittedResult) {
      tool.emittedResult = true;
      const result = extractToolResultPayload(tool, update);

      this.emit(turn, {
        type: "tool_result",
        toolUseId: id,
        toolName: tool.name,
        ...result,
        sessionId: worker.sessionId ?? undefined,
      });

      if (isDelegate) {
        worker.pendingSubagentTools.delete(id);
        const linked = (childSessionId ? worker.subagents.get(childSessionId) : undefined)
          ?? worker.subagentByParentToolId.get(id);
        if (linked && !linked.closed && !stopped) {
          if (tool.status === "failed") {
            void this.finishSubagent(worker, linked, "error");
          } else if (delegateBg) {
            linked.background = true;
            linked.detached = true;
          } else {
            const rawMetaStatus = nonEmptyString(asRecord(asRecord(update.rawOutput)?.metadata)?.status);
            const terminalStatus = mapChildTerminalStatus(rawMetaStatus) ?? "done";
            void this.finishSubagent(worker, linked, terminalStatus);
          }
        }
      }

      this.retireTool(worker, id);
    }
  }

  private async handlePermission(worker: Worker, request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const toolCall = asRecord(request.toolCall) ?? {};
    const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined;
    const toolCallMeta = asRecord(toolCall._meta);
    const toolChildObj = asRecord(toolCallMeta?.["opencode/child-session"] ?? toolCallMeta?.childSession);
    const toolChildId = nonEmptyString(
      toolChildObj?.id ?? toolCallMeta?.["opencode/childSessionId"] ?? toolCallMeta?.childSessionId,
    );
    let childSub = request.sessionId && request.sessionId !== worker.sessionId
      ? worker.subagents.get(request.sessionId)
      : toolChildId
        ? worker.subagents.get(toolChildId)
        : undefined;
    if (!childSub && toolCallId) {
      for (const candidate of worker.subagents.values()) {
        if (!candidate.closed && candidate.tools.has(toolCallId)) {
          childSub = candidate;
          break;
        }
      }
    }
    if (!worker || worker.removed || !worker.sessionId || (request.sessionId !== worker.sessionId && !childSub)) {
      return { outcome: { outcome: "cancelled" } };
    }
    const options = Array.isArray(request.options) ? request.options : [];
    const allowOnce = options.find((opt) => opt.kind === "allow_once")?.optionId;
    const allowAlways = options.find((opt) => opt.kind === "allow_always")?.optionId;
    const reject = options.find((opt) => opt.kind === "reject_once" || opt.kind === "reject_always")?.optionId;

    if (worker.approvalMode === "bypass") {
      const selected = allowAlways ?? allowOnce;
      return selected ? { outcome: { outcome: "selected", optionId: selected } } : { outcome: { outcome: "cancelled" } };
    }

    const turn = worker.turn;
    const ask = turn?.onApprovalRequest;
    if (!turn || turn.done || turn.stopRequested || !ask) {
      return reject ? { outcome: { outcome: "selected", optionId: reject } } : { outcome: { outcome: "cancelled" } };
    }

    const toolName = (typeof toolCall.name === "string" && toolCall.name.trim())
      || (typeof toolCall.title === "string" && toolCall.title.trim())
      || (typeof toolCall.kind === "string" && toolCall.kind.trim())
      || "tool";
    const toolInput = toolCall.rawInput ?? (toolCall.title ? { title: toolCall.title } : {});

    if (toolCallId) {
      if (childSub && !childSub.closed) {
        const tracked = childSub.tools.get(toolCallId);
        if (tracked && !tracked.emittedUse) {
          tracked.name = toolName;
          tracked.rawInput = toolInput;
          tracked.emittedUse = true;
          void this.emitSubagentEvent(worker, childSub, {
            type: "tool_use",
            toolName,
            toolInput,
            toolUseId: toolCallId,
            sessionId: childSub.childSessionId,
          });
        }
        void this.emitSubagentEvent(worker, childSub, {
          type: "permission_request",
          toolName,
          toolInput,
          toolUseId: toolCallId,
          sessionId: childSub.childSessionId,
        });
      } else {
        const tracked = worker.tools.get(toolCallId);
        if (tracked && !tracked.emittedUse) {
          tracked.name = toolName;
          tracked.rawInput = toolInput;
          tracked.emittedUse = true;
          this.emit(turn, {
            type: "tool_use",
            toolName,
            toolInput,
            toolUseId: toolCallId,
            sessionId: worker.sessionId,
          });
        }
        this.emit(turn, {
          type: "permission_request",
          toolName,
          toolInput,
          toolUseId: toolCallId,
          sessionId: worker.sessionId,
        });
      }
    }

    const approval: EngineApprovalRequest = {
      engine: "opencode",
      toolName,
      toolInput,
      cwd: worker.workspacePath,
      sessionId: worker.sessionId,
      abortSignal: turn.approvals.signal,
      approvalScopes: {
        ...(allowOnce ? { once: "once" } : {}),
        ...(allowAlways ? { session: "always" } : {}),
      },
    };

    worker.pendingPermissions += 1;
    this.resetInactivityWatchdog(worker, turn);
    let decision: EngineApprovalDecision;
    try {
      decision = await raceAbort<EngineApprovalDecision>(() => ask(approval), turn.approvals.signal, () => ({ behavior: "deny" }));
    } catch {
      decision = { behavior: "deny" };
    } finally {
      worker.pendingPermissions = Math.max(0, worker.pendingPermissions - 1);
      if (worker.turn === turn && !turn.done) this.resetInactivityWatchdog(worker, turn);
    }

    if (turn.done || turn.stopRequested || worker.removed || worker.closing) {
      return { outcome: { outcome: "cancelled" } };
    }
    if (decision.behavior === "allow") {
      const selected = decision.scope === "session" ? (allowAlways ?? allowOnce) : (allowOnce ?? allowAlways);
      if (selected) return { outcome: { outcome: "selected", optionId: selected } };
    }
    return reject ? { outcome: { outcome: "selected", optionId: reject } } : { outcome: { outcome: "cancelled" } };
  }

  private async handleElicitation(worker: Worker, request: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    if (!worker || worker.removed || !CreateElicitationRequestGuard.isForm(request) || !("sessionId" in request) || request.sessionId !== worker.sessionId) {
      return { action: "cancel" };
    }
    const turn = worker.turn;
    const ask = turn?.onApprovalRequest;
    if (!turn || turn.done || turn.stopRequested || !ask) return { action: "decline" };

    worker.lastActivityAt = Date.now();
    const properties = request.requestedSchema.properties ?? {};
    const entries = Object.entries(properties) as Array<[string, ElicitationPropertySchema]>;
    if (!entries.length) return { action: "decline" };

    const required = new Set(request.requestedSchema.required ?? []);
    const { companionByChoice, consumedOtherKeys } = resolveCompanionOtherFields(entries);
    const isZh = turn.locale === "zh";
    const answerKeys = new Set<string>();
    const fieldMap: Array<{
      key: string;
      otherKey?: string;
      answerKey: string;
      type: "string" | "number" | "integer" | "boolean" | "array";
      required: boolean;
      constrained: boolean;
      options: ElicitationOption[];
    }> = [];
    const questions: Array<{
      question: string;
      header: string;
      multi_select: boolean;
      required: boolean;
      allowFreeText: boolean;
      options: Array<{ label: string; description?: string }>;
    }> = [];

    for (const [key, schema] of entries) {
      if (consumedOtherKeys.has(key)) continue;
      const schemaType = (schema as { type?: unknown }).type;
      if (schemaType !== "string" && schemaType !== "number" && schemaType !== "integer" && schemaType !== "boolean" && schemaType !== "array") {
        return { action: "decline" };
      }
      const otherKey = companionByChoice.get(key);
      const qIdx = questions.length;
      const header = (typeof schema.title === "string" && schema.title.trim())
        || request.requestedSchema.title?.trim()
        || `Question ${qIdx + 1}`;
      const baseQuestion = (typeof schema.description === "string" && schema.description.trim())
        || (!otherKey && entries.length === 1 ? request.message.trim() : "")
        || header;
      let answerKey = baseQuestion;
      if (answerKeys.has(answerKey)) answerKey = `${baseQuestion} (${qIdx + 1})`;
      while (answerKeys.has(answerKey)) answerKey = `${answerKey} (${key})`;
      answerKeys.add(answerKey);

      const options: ElicitationOption[] = [];
      let constrained = false;
      if (schema.type === "string") {
        if (Array.isArray(schema.oneOf)) {
          constrained = true;
          for (const opt of schema.oneOf) {
            options.push({
              label: opt.title.trim() || opt.const,
              value: opt.const,
              ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
            });
          }
        } else if (Array.isArray(schema.enum)) {
          constrained = true;
          for (const v of schema.enum) options.push({ label: v, value: v });
        }
      } else if (schema.type === "boolean") {
        constrained = true;
        options.push(
          { label: isZh ? "是" : "Yes", value: "true" },
          { label: isZh ? "否" : "No", value: "false" },
        );
      } else if (schema.type === "array") {
        if (!schema.items || typeof schema.items !== "object") return { action: "decline" };
        if ("anyOf" in schema.items && Array.isArray(schema.items.anyOf)) {
          constrained = true;
          for (const opt of schema.items.anyOf) {
            options.push({
              label: opt.title.trim() || opt.const,
              value: opt.const,
              ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
            });
          }
        } else if ("enum" in schema.items && Array.isArray(schema.items.enum)) {
          constrained = true;
          for (const v of schema.items.enum) options.push({ label: v, value: v });
        } else {
          return { action: "decline" };
        }
      }

      const renderedOptions = options.filter((opt) => opt.label.trim().length > 0);
      fieldMap.push({
        key,
        ...(otherKey ? { otherKey } : {}),
        answerKey,
        type: schemaType,
        required: required.has(key),
        constrained,
        options,
      });
      questions.push({
        question: answerKey,
        header,
        multi_select: schemaType === "array",
        required: required.has(key),
        allowFreeText: !constrained || Boolean(otherKey),
        options: renderedOptions.map(({ label, description }) => ({ label, ...(description ? { description } : {}) })),
      });
    }

    const approval: EngineApprovalRequest = {
      engine: "opencode",
      toolName: "AskUserQuestion",
      toolInput: { questions },
      cwd: worker.workspacePath,
      sessionId: worker.sessionId!,
      abortSignal: turn.approvals.signal,
    };

    worker.pendingPermissions += 1;
    this.resetInactivityWatchdog(worker, turn);
    let decision: EngineApprovalDecision;
    try {
      decision = await raceAbort<EngineApprovalDecision>(() => ask(approval), turn.approvals.signal, () => ({ behavior: "deny" }));
    } catch {
      decision = { behavior: "deny" };
    } finally {
      worker.pendingPermissions = Math.max(0, worker.pendingPermissions - 1);
      if (worker.turn === turn && !turn.done) this.resetInactivityWatchdog(worker, turn);
    }

    if (turn.done || turn.stopRequested || worker.removed || worker.closing) return { action: "cancel" };
    if (decision.behavior !== "allow") return { action: "decline" };

    const updatedInput = asRecord(decision.updatedInput);
    const answers = asRecord(updatedInput?.answers) ?? {};
    const content: Record<string, ElicitationContentValue> = {};

    for (const field of fieldMap) {
      const raw = Object.prototype.hasOwnProperty.call(answers, field.answerKey)
        ? answers[field.answerKey]
        : Object.prototype.hasOwnProperty.call(answers, field.key)
          ? answers[field.key]
          : undefined;
      if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
        if (field.required) return { action: "decline" };
        continue;
      }
      if (field.type === "boolean") {
        const text = String(raw).trim().toLowerCase();
        if (["true", "yes", "1", "是"].includes(text)) content[field.key] = true;
        else if (["false", "no", "0", "否"].includes(text)) content[field.key] = false;
        else return { action: "decline" };
      } else if (field.type === "number" || field.type === "integer") {
        const num = Number(raw);
        if (!Number.isFinite(num) || (field.type === "integer" && !Number.isInteger(num))) return { action: "decline" };
        content[field.key] = num;
      } else if (field.type === "array") {
        const parts = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
        const matched: string[] = [];
        const customParts: string[] = [];
        for (const item of parts) {
          const hit = matchElicitationOption(field.options, item);
          if (hit) matched.push(hit.value);
          else if (field.otherKey) customParts.push(item);
          else return { action: "decline" };
        }
        if (matched.length > 0) content[field.key] = matched;
        if (customParts.length > 0 && field.otherKey) content[field.otherKey] = customParts.join(", ");
      } else {
        const text = String(raw).trim();
        if (field.constrained) {
          const hit = matchElicitationOption(field.options, text);
          if (hit) content[field.key] = hit.value;
          else if (field.otherKey) content[field.otherKey] = text;
          else return { action: "decline" };
        } else {
          content[field.key] = text;
        }
      }
    }

    return { action: "accept", content };
  }

  private async withControlConnection<T>(
    workspace: string,
    operate: (connection: ClientConnection, initialized: InitializeResponse, setReplay: (replay?: AcpHistoryReplay) => void) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const env = this.buildSpawnEnv("normal");
    const child = this.spawnFn(this.executable, ["acp"], {
      cwd: workspace,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!child.stdout || !child.stdin) {
      this.killProcessTreeFn(child.pid, { graceMs: 500 });
      throw new Error("OpenCode ACP control process failed to expose stdio");
    }

    let rejectFail!: (error: Error) => void;
    const failed = new Promise<never>((_resolve, reject) => { rejectFail = reject; });
    void failed.catch(() => undefined);

    let replay: AcpHistoryReplay | undefined;
    const stream = createAcpStream(child.stdout, child.stdin, () => undefined, (err) => rejectFail(err));
    const connection = acpClient()
      .onNotification(acpMethods.client.session.update, ({ params }) => {
        if (replay && params.sessionId === replay.sessionId) {
          replay.add(params.update as { sessionUpdate: string });
        }
      })
      .onRequest(acpMethods.client.session.requestPermission, async () => ({ outcome: { outcome: "cancelled" } }))
      .onRequest(acpMethods.client.elicitation.create, async () => ({ action: "decline" }))
      .connect(stream);

    child.stderr?.on("data", () => undefined);
    child.stderr?.on("error", () => undefined);
    child.stdin.on?.("error", (err) => rejectFail(err));
    child.once("error", (err) => rejectFail(err));
    child.once("exit", () => rejectFail(new Error("OpenCode ACP control process exited")));

    const onAbort = () => {
      rejectFail(new Error("cancelled"));
      this.killProcessTreeFn(child.pid, { graceMs: 500 });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const initialized = await withTimeout(
        Promise.race([
          connection.agent.request(acpMethods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "tarobot-control", version: "0.1.0" },
            clientCapabilities: {},
          }),
          failed,
        ]),
        this.initializeTimeoutMs,
        "OpenCode ACP control initialize timed out",
      );
      return await Promise.race([
        operate(connection, initialized, (next) => { replay = next; }),
        failed,
      ]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try { child.stdin?.end?.(); } catch { /* ignore */ }
      this.killProcessTreeFn(child.pid, { graceMs: 500 });
    }
  }

  async listExternalSessions(input?: { cwd?: string; limit?: number }): Promise<ExternalSessionInfo[]> {
    const workspace = input?.cwd?.trim() || this.workspacePath;
    const limit = Math.max(1, Math.min(input?.limit ?? 20, 100));
    return this.withControlConnection(workspace, async (connection) => {
      const sessions: ExternalSessionInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5 && sessions.length < limit; page++) {
        const res = await withTimeout(
          connection.agent.request(acpMethods.agent.session.list, {
            ...(input?.cwd ? { cwd: input.cwd } : {}),
            ...(cursor ? { cursor } : {}),
          }),
          this.initializeTimeoutMs,
          "OpenCode ACP session/list timed out",
        );
        const list = Array.isArray(res.sessions) ? res.sessions : [];
        for (const item of list) {
          if (!item.sessionId || sessions.some((s) => s.sessionId === item.sessionId)) continue;
          sessions.push({
            sessionId: item.sessionId,
            cwd: item.cwd || workspace,
            ...(item.title ? { title: item.title } : {}),
            ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
          });
          if (sessions.length >= limit) break;
        }
        cursor = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
        if (!cursor || list.length === 0) break;
      }
      return sessions;
    });
  }

  async validateExternalSession(
    sessionId: string,
    input?: { workspaceOverride?: string },
  ): Promise<ExternalSessionInfo> {
    const workspace = input?.workspaceOverride?.trim() || this.workspacePath;
    const sessions = await this.listExternalSessions({ cwd: workspace, limit: 100 });
    const exact = sessions.find((s) => s.sessionId === sessionId);
    if (exact) return exact;
    const all = await this.listExternalSessions({ limit: 100 });
    const match = all.find((s) => s.sessionId === sessionId);
    if (match) return match;
    throw new Error(`OpenCode session "${sessionId}" was not found`);
  }

  async getHistoryState(
    sessionId: string,
    input?: { workspaceOverride?: string; signal?: AbortSignal },
  ): Promise<NativeHistoryState> {
    if (isLogicalSessionId(sessionId) || sessionId.startsWith("tarobot-")) {
      return { head: null, blocked: "not_ready" };
    }
    const existing = this.workers.get(sessionId);
    if (existing && (existing.turn || existing.reserved || existing.rejectStart)) {
      return { fork: { whole: true, anchored: false }, rewind: false, head: null, blocked: "busy" };
    }
    if (existing?.goal?.status === "active") {
      return { fork: { whole: true, anchored: false }, rewind: false, head: null, blocked: "goal_active" };
    }
    const workspace = input?.workspaceOverride?.trim() || existing?.workspacePath || this.workspacePath;
    try {
      const head = await this.withControlConnection(workspace, async (connection, initialized, setReplay) => {
        const caps = initialized.agentCapabilities?.sessionCapabilities;
        if (!initialized.agentCapabilities?.loadSession || !caps?.fork) {
          throw new OpenCodeHistoryError("unsupported");
        }
        const replay = new AcpHistoryReplay(sessionId, () => new OpenCodeHistoryError("not_ready"));
        setReplay(replay);
        try {
          await withTimeout(
            connection.agent.request(acpMethods.agent.session.load, { sessionId, cwd: workspace, mcpServers: [] }),
            this.initializeTimeoutMs,
            "OpenCode ACP history load timed out",
          );
          return replay.digest();
        } finally {
          setReplay(undefined);
          if (caps.close) {
            await withTimeout(
              connection.agent.request(acpMethods.agent.session.close, { sessionId }),
              this.closeTimeoutMs,
              "OpenCode ACP history close timed out",
            ).catch(() => undefined);
          }
        }
      }, input?.signal);
      return { fork: { whole: true, anchored: false }, rewind: false, head };
    } catch (error) {
      const reason = historyRejection(error);
      return {
        ...(reason !== "unsupported" ? { fork: { whole: true, anchored: false }, rewind: false } : {}),
        head: null,
        blocked: reason === "source_missing" ? "source_missing" : "not_ready",
      };
    }
  }

  async forkHistory(
    sessionId: string,
    input?: {
      anchor?: import("./adapter.js").NativeHistoryAnchor;
      expectedHead?: string | null;
      workspaceOverride?: string;
      signal?: AbortSignal;
    },
  ): Promise<NativeHistoryResult> {
    if (input?.anchor) return { outcome: "rejected", reason: "unsupported", detail: "OpenCode ACP supports whole-session fork only" };
    if (isLogicalSessionId(sessionId) || sessionId.startsWith("tarobot-")) {
      return { outcome: "rejected", reason: "not_ready" };
    }
    const existing = this.workers.get(sessionId);
    if (existing && (existing.turn || existing.reserved || existing.rejectStart)) {
      return { outcome: "rejected", reason: "busy" };
    }
    if (existing?.goal?.status === "active") {
      return { outcome: "rejected", reason: "goal_active" };
    }
    const workspace = input?.workspaceOverride?.trim() || existing?.workspacePath || this.workspacePath;
    let candidateSessionId: string | undefined;
    try {
      return await this.withControlConnection(workspace, async (connection, initialized, setReplay) => {
        const caps = initialized.agentCapabilities?.sessionCapabilities;
        if (!initialized.agentCapabilities?.loadSession || !caps?.fork) {
          throw new OpenCodeHistoryError("unsupported");
        }
        const replay = new AcpHistoryReplay(sessionId, () => new OpenCodeHistoryError("not_ready"));
        setReplay(replay);
        try {
          await withTimeout(
            connection.agent.request(acpMethods.agent.session.load, { sessionId, cwd: workspace, mcpServers: [] }),
            this.initializeTimeoutMs,
            "OpenCode ACP fork load timed out",
          );
          const head = replay.digest();
          if (input?.expectedHead !== undefined && input.expectedHead !== null && input.expectedHead !== head) {
            return { outcome: "rejected", reason: "source_changed" };
          }
          const forked = await withTimeout(
            connection.agent.request(acpMethods.agent.session.fork, { sessionId, cwd: workspace, mcpServers: [] }),
            this.initializeTimeoutMs,
            "OpenCode ACP session/fork timed out",
          );
          if (!forked.sessionId || forked.sessionId === sessionId) {
            return { outcome: "unknown", detail: "OpenCode ACP did not return a distinct forked session id" };
          }
          candidateSessionId = forked.sessionId;
          if (caps.close) {
            await withTimeout(
              connection.agent.request(acpMethods.agent.session.close, { sessionId: forked.sessionId }),
              this.closeTimeoutMs,
              "OpenCode ACP close forked session timed out",
            ).catch(() => undefined);
          }
          return {
            outcome: "applied",
            sessionId: forked.sessionId,
            head,
            boundary: "whole",
          };
        } finally {
          setReplay(undefined);
          if (caps.close) {
            await withTimeout(
              connection.agent.request(acpMethods.agent.session.close, { sessionId }),
              this.closeTimeoutMs,
              "OpenCode ACP close source session timed out",
            ).catch(() => undefined);
          }
        }
      }, input?.signal);
    } catch (error) {
      if (input?.signal?.aborted) return { outcome: "rejected", reason: "cancelled" };
      if (candidateSessionId) {
        return { outcome: "unknown", detail: readAcpErrorMessage(error), candidateSessionId };
      }
      return { outcome: "rejected", reason: historyRejection(error), detail: readAcpErrorMessage(error) };
    }
  }

  async openSideSession(input: {
    sourceSessionId: string;
    tools?: "inherited";
    workspaceOverride?: string;
    locale?: import("../runtime/locale.js").Locale;
    abortSignal?: AbortSignal;
  }): Promise<EngineSideSession> {
    if (this.destroyed) throw new Error("expired");
    if (isLogicalSessionId(input.sourceSessionId) || input.sourceSessionId.startsWith("tarobot-")) {
      throw new Error("no_main_session");
    }
    input.abortSignal?.throwIfAborted();

    const runtimeConfig = await this.loadRuntimeConfig();
    const workspace = input.workspaceOverride?.trim() || this.workspacePath;
    if (this.destroyed) throw new Error("expired");
    input.abortSignal?.throwIfAborted();
    const inheritedTools = input.tools === "inherited";
    const env = this.buildSpawnEnv(inheritedTools ? runtimeConfig.approvalMode : "read-only");
    const child = this.spawnFn(this.executable, ["acp"], {
      cwd: workspace,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!child.stdout || !child.stdin) {
      this.killProcessTreeFn(child.pid, { graceMs: 500 });
      throw new Error("OpenCode ACP side process failed to expose stdio");
    }

    let exited = false;
    let disposed = false;
    let forkId: string | undefined;
    let promptCaps: InitializeResponse["agentCapabilities"] | undefined;
    let activeSideTurn: {
      text: string;
      emit: (event: EngineStreamEvent) => void | Promise<void>;
      chain: Promise<void>;
      tools: Map<string, ToolState>;
    } | null = null;
    let rejectFailure!: (error: Error) => void;
    const failurePromise = new Promise<never>((_resolve, reject) => { rejectFailure = reject; });
    void failurePromise.catch(() => undefined);

    const stream = createAcpStream(child.stdout, child.stdin, () => undefined, (err) => rejectFailure(err));
    const connection = acpClient()
      .onNotification(acpMethods.client.session.update, ({ params }) => {
        const current = activeSideTurn;
        if (!current || params.sessionId !== forkId) return;
        const update = params.update as Record<string, unknown>;
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = asRecord(update.content);
          if (content?.type === "text" && typeof content.text === "string" && content.text) {
            current.text += content.text;
            current.chain = current.chain.then(() => current.emit({ type: "assistant_text", text: content.text as string, delta: true })).catch(() => undefined);
          }
        } else if (update.sessionUpdate === "agent_thought_chunk") {
          const content = asRecord(update.content);
          if (content?.type === "text" && typeof content.text === "string" && content.text) {
            current.chain = current.chain.then(() => current.emit({ type: "thinking", text: content.text as string, delta: true })).catch(() => undefined);
          }
        } else if (inheritedTools && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
          const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
          if (!id) return;
          let tool = current.tools.get(id);
          if (!tool) {
            const name = (typeof update.name === "string" && update.name.trim())
              || (typeof update.title === "string" && update.title.trim())
              || (typeof update.kind === "string" && update.kind.trim())
              || "tool";
            tool = {
              id,
              name,
              kind: typeof update.kind === "string" ? update.kind : undefined,
              title: typeof update.title === "string" ? update.title : undefined,
              rawInput: update.rawInput,
              status: typeof update.status === "string" ? update.status : "pending",
              emittedUse: false,
              emittedResult: false,
              emittedPermission: false,
            };
            current.tools.set(id, tool);
          }
          if (typeof update.name === "string" && update.name.trim()) tool.name = update.name.trim();
          if (typeof update.title === "string" && update.title.trim()) tool.title = update.title.trim();
          if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
          if (typeof update.status === "string") tool.status = update.status;
          const outputText = extractTextFromContent(update.content);
          if (outputText) tool.lastOutput = outputText;
          if (!tool.emittedUse && (tool.status === "in_progress" || tool.status === "completed" || tool.status === "failed")) {
            tool.emittedUse = true;
            const snap = { toolName: tool.name, toolInput: tool.rawInput ?? (tool.title ? { title: tool.title } : undefined), toolUseId: id, sessionId: forkId };
            current.chain = current.chain.then(() => current.emit({ type: "tool_use", ...snap })).catch(() => undefined);
          }
          if ((tool.status === "completed" || tool.status === "failed") && !tool.emittedResult) {
            tool.emittedResult = true;
            const rawOut = asRecord(update.rawOutput);
            const snap = {
              toolUseId: id,
              toolName: tool.name,
              output: tool.lastOutput ?? (typeof rawOut?.output === "string" ? rawOut.output : undefined),
              isError: tool.status === "failed",
              sessionId: forkId,
            };
            current.chain = current.chain.then(() => current.emit({ type: "tool_result", ...snap })).catch(() => undefined);
          }
        }
      })
      .onRequest(acpMethods.client.session.requestPermission, async ({ params }) => {
        if (!inheritedTools || runtimeConfig.approvalMode !== "bypass") {
          const reject = params.options?.find((opt) => opt.kind === "reject_once" || opt.kind === "reject_always");
          return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
        }
        const allow = params.options?.find((opt) => opt.kind === "allow_always")
          ?? params.options?.find((opt) => opt.kind === "allow_once");
        return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } };
      })
      .onRequest(acpMethods.client.elicitation.create, async () => ({ action: "decline" }))
      .connect(stream);

    child.stderr?.on("data", () => undefined);
    child.stderr?.on("error", () => undefined);
    child.stdin.on?.("error", (err) => { rejectFailure(err); });
    child.once("error", (err) => { exited = true; rejectFailure(err); });
    child.once("exit", () => { exited = true; rejectFailure(new Error("OpenCode side process exited")); });

    let disposal: Promise<void> | undefined;
    const dispose = (): Promise<void> => disposal ??= (async () => {
      disposed = true;
      try {
        if (forkId && !exited) {
          await withTimeout(
            connection.agent.request(acpMethods.agent.session.close, { sessionId: forkId }),
            this.closeTimeoutMs,
            "OpenCode side close timed out",
          ).catch(() => undefined);
          await withTimeout(
            connection.agent.request(acpMethods.agent.session.delete, { sessionId: forkId }),
            this.closeTimeoutMs,
            "OpenCode side delete timed out",
          ).catch(() => undefined);
        }
      } finally {
        try { child.stdin?.end?.(); } catch { /* ignore */ }
        this.killProcessTreeFn(child.pid, { graceMs: 500 });
        this.sideDisposers.delete(dispose);
      }
    })();
    this.sideDisposers.add(dispose);
    const abortStartup = () => rejectFailure(new EngineTurnCancelledError(STOPPED_BY_USER));
    input.abortSignal?.addEventListener("abort", abortStartup, { once: true });
    try {
      input.abortSignal?.throwIfAborted();
      const initialized = await withTimeout(
        Promise.race([
          connection.agent.request(acpMethods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "tarobot-side", version: "0.1.0" },
            clientCapabilities: {},
          }),
          failurePromise,
        ]),
        this.initializeTimeoutMs,
        "OpenCode side initialize timed out",
      );
      promptCaps = initialized.agentCapabilities ?? undefined;
      const caps = initialized.agentCapabilities?.sessionCapabilities;
      if (!caps?.fork || !caps.delete) throw new Error("unsupported");

      const forked = await withTimeout(
        Promise.race([
          connection.agent.request(acpMethods.agent.session.fork, {
            sessionId: input.sourceSessionId,
            cwd: workspace,
            mcpServers: inheritedTools ? this.resolveMcpServers(env) : [],
          }),
          failurePromise,
        ]),
        this.initializeTimeoutMs,
        "OpenCode side fork timed out",
      );
      if (!forked.sessionId || forked.sessionId === input.sourceSessionId) {
        throw new Error("OpenCode ACP did not return a distinct side session id");
      }
      forkId = forked.sessionId;
      let options = normalizeConfigOptions((forked as { configOptions?: unknown }).configOptions);

      if (runtimeConfig.model) {
        const modelOpt = findConfigOption(options, "model", "model");
        if (modelOpt && modelOpt.currentValue !== runtimeConfig.model) {
          const res = await withTimeout(
            Promise.race([connection.agent.request(acpMethods.agent.session.setConfigOption, {
              sessionId: forkId,
              configId: modelOpt.id,
              value: runtimeConfig.model,
            }), failurePromise]),
            this.initializeTimeoutMs,
            "OpenCode side model config timed out",
          );
          const nextOptions = normalizeConfigOptions(asRecord(res)?.configOptions);
          if (nextOptions.length > 0) options = nextOptions;
          else options = options.map((opt) => opt.id === modelOpt.id ? { ...opt, currentValue: runtimeConfig.model } : opt);
        }
      }
      if (runtimeConfig.effort) {
        const effortOpt = findConfigOption(options, "effort", "thought_level");
        const targetEffort = toOpenCodeEffort(runtimeConfig.effort);
        if (effortOpt && effortOpt.currentValue !== targetEffort && (!effortOpt.options.length || effortOpt.options.some((opt) => opt.value === targetEffort))) {
          const res = await withTimeout(
            Promise.race([connection.agent.request(acpMethods.agent.session.setConfigOption, {
              sessionId: forkId,
              configId: effortOpt.id,
              value: targetEffort,
            }), failurePromise]),
            this.initializeTimeoutMs,
            "OpenCode side effort config timed out",
          );
          const nextOptions = normalizeConfigOptions(asRecord(res)?.configOptions);
          if (nextOptions.length > 0) options = nextOptions;
          else options = options.map((opt) => opt.id === effortOpt.id ? { ...opt, currentValue: targetEffort } : opt);
        }
      }
      if (!inheritedTools) {
        const modeOpt = findConfigOption(options, "mode", "mode");
        if (modeOpt && modeOpt.options.some((opt) => opt.value === "plan")) {
          if (modeOpt.currentValue !== "plan") {
            await withTimeout(
              Promise.race([connection.agent.request(acpMethods.agent.session.setConfigOption, {
                sessionId: forkId,
                configId: modeOpt.id,
                value: "plan",
              }), failurePromise]),
              this.initializeTimeoutMs,
              "OpenCode side plan mode timed out",
            );
          }
        }
      }
      input.abortSignal?.throwIfAborted();
      if (disposed || exited || this.destroyed) throw new Error("expired");
    } catch (error) {
      await dispose().catch(() => undefined);
      if (isMissingSessionError(error)) throw new Error("no_main_session");
      throw error;
    } finally {
      input.abortSignal?.removeEventListener("abort", abortStartup);
    }

    const sideSessionId = forkId!;
    let draining: Promise<void> | undefined;
    return {
      nativeId: sideSessionId,
      send: async (request) => {
        if (disposed || exited) throw new Error("expired");
        if (activeSideTurn) throw new Error("busy");
        request.abortSignal.throwIfAborted();

        const files = request.attachments ?? [];
        const embedded = promptCaps?.promptCapabilities?.embeddedContext === true;
        const images = promptCaps?.promptCapabilities?.image === true;
        if (files.some((f) => f.kind === "image") && !images) throw new Error("attachment_unsupported");

        const body = sideAttachmentPrompt(request.text, files, { paths: true, native: embedded ? ["image", "text"] : ["image"] });
        const privateTurn = renderPrivateTurnInstructions(request.turnInstructions);
        const blocks: ContentBlock[] = [{ type: "text", text: privateTurn ? `${privateTurn}\n\n${body}` : body }];
        for (const file of files) {
          if (file.kind === "image") {
            blocks.push({
              type: "image",
              mimeType: file.mime,
              data: (await readFile(file.path)).toString("base64"),
              uri: pathToFileURL(file.path).href,
            });
          } else if (file.kind === "text" && embedded) {
            blocks.push({
              type: "resource",
              resource: {
                uri: pathToFileURL(file.path).href,
                mimeType: file.mime === "application/octet-stream" ? "text/plain" : file.mime,
                text: file.text ?? "",
              },
            });
          }
        }

        // ACP notifications identify the fork, not the individual prompt.
        // Leave the receiver empty until a cancelled prompt has terminated.
        const previous = draining;
        if (previous) {
          await raceAbort(() => withTimeout(previous, this.cancelGraceMs, "busy"), request.abortSignal, () => undefined);
        }
        request.abortSignal.throwIfAborted();
        if (disposed || exited) throw new Error("expired");
        if (activeSideTurn) throw new Error("busy");
        const current = { text: "", emit: request.onEngineEvent, chain: Promise.resolve(), tools: new Map<string, ToolState>() };
        activeSideTurn = current;
        let rejectAbort!: (error: Error) => void;
        const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
        void aborted.catch(() => undefined);
        const onAbort = () => {
          void connection.agent.notify(acpMethods.agent.session.cancel, { sessionId: sideSessionId }).catch(() => undefined);
          rejectAbort(new Error("cancelled"));
        };
        request.abortSignal.addEventListener("abort", onAbort, { once: true });

        let prompt: Promise<unknown> | undefined;
        try {
          prompt = Promise.race([
            connection.agent.request(acpMethods.agent.session.prompt, { sessionId: sideSessionId, prompt: blocks }),
            failurePromise,
          ]);
          const response = await Promise.race([prompt, aborted]);
          await current.chain;
          if (request.abortSignal.aborted) throw new Error("cancelled");
          const usage = extractToolUsage((response as { usage?: unknown }).usage);
          await request.onEngineEvent({ type: "result", text: current.text, sessionId: sideSessionId });
          return { text: current.text, sessionId: sideSessionId, ...(usage ? { usage } : {}) };
        } finally {
          request.abortSignal.removeEventListener("abort", onAbort);
          if (activeSideTurn === current) activeSideTurn = null;
          if (prompt && request.abortSignal.aborted && !disposed) {
            draining = prompt.then(() => undefined, () => undefined).finally(() => { draining = undefined; });
          }
        }
      },
      dispose,
    };
  }

  async restartSession(
    sessionId: string,
    options?: EngineSessionRestartOptions,
  ): Promise<EngineSessionRestartResult> {
    const worker = this.workers.get(sessionId);
    const proc = worker && !worker.removed
      ? {
          exited: observeEngineProcessExit(worker.child),
          stop: () => worker.exited ? undefined : worker.removed
            ? this.killProcessTreeFn(worker.child.pid, { graceMs: 1_000 })
            : this.closeWorker(worker, new Error("Session restarted"), { graceMs: 1_000 }),
        }
      : undefined;
    return this.restarts.close(sessionId, proc, options?.beforeStop);
  }

  private withStderr(worker: Worker, error: Error): Error {
    const stderr = worker.stderrTail.trim();
    return stderr && !error.message.includes(stderr) ? new Error(`${error.message}\n\nOpenCode stderr:\n${stderr}`) : error;
  }

  private failWorker(worker: Worker, error: Error): void {
    worker.failure ??= error;
    void this.sealAllOpenSubagents(worker, "stopped");
    worker.pendingSubagentTools.clear();
    const turn = worker.turn;
    if (turn && !turn.done) {
      const usage = this.mergeTurnUsage(turn, turn.usage);
      const failure = turn.stopRequested
        ? (turn.stopReason ?? new EngineTurnCancelledError(STOPPED_BY_USER))
        : turn.toolSeen || turn.text.trim()
          ? new EngineIncompleteResponseError(error.message, "interrupted")
          : error;
      this.settleTurn(turn, withFailedTurnUsage(failure, usage));
    }
    if (worker.removed) return;
    this.removeWorker(worker);
    this.killProcessTreeFn(worker.child.pid, { graceMs: 500 });
  }

  private removeWorker(worker: Worker): void {
    worker.removed = true;
    worker.rejectStart?.(worker.failure ?? new Error("OpenCode ACP worker is no longer available"));
    for (const [key, candidate] of this.workers) {
      if (candidate === worker) this.workers.delete(key);
    }
  }

  private closeWorker(worker: Worker, error?: Error, killOptions?: { graceMs: number }): Promise<void> {
    if (worker.closing) return worker.closing;
    worker.closing = (async () => {
      if (worker.wake?.timer) clearTimeout(worker.wake.timer);
      worker.wake = null;
      const sealed = this.sealAllOpenSubagents(worker, "stopped");
      worker.pendingSubagentTools.clear();
      const turn = worker.turn;
      if (error) worker.failure ??= error;
      this.removeWorker(worker);
      if (turn && !turn.done) {
        const usage = this.mergeTurnUsage(turn, turn.usage);
        const failure = turn.stopRequested
          ? (turn.stopReason ?? error ?? new EngineTurnCancelledError(STOPPED_BY_USER))
          : (error ?? new Error("OpenCode ACP worker was closed"));
        this.settleTurn(turn, withFailedTurnUsage(failure, usage));
      }
      await sealed;
      const closeCap = worker.initialized?.agentCapabilities?.sessionCapabilities?.close;
      if (worker.sessionId && closeCap && !worker.exited) {
        await withTimeout(
          worker.connection.agent.request(acpMethods.agent.session.close, { sessionId: worker.sessionId }),
          this.closeTimeoutMs,
          "OpenCode ACP session/close timed out",
        ).catch(() => undefined);
      }
      try { worker.child.stdin?.end?.(); } catch { /* ignore */ }
      if (!worker.exited) this.killProcessTreeFn(worker.child.pid, killOptions);
    })();
    return worker.closing;
  }

  private async reapIdleWorkers(): Promise<void> {
    if (this.reaping) return;
    this.reaping = true;
    try {
      const now = Date.now();
      for (const worker of new Set(this.workers.values())) {
        if (
          worker.removed
          || worker.rejectStart
          || worker.turn
          || worker.reserved
          || worker.pendingPermissions > 0
          || worker.wake !== null
          || this.hasActiveSubagents(worker)
        ) continue;
        if (now - worker.lastActivityAt < this.idleWorkerTtlMs) continue;
        void this.closeWorker(worker);
      }
    } finally {
      this.reaping = false;
    }
  }

  destroy(): Promise<void> {
    if (!this.destroyPromise) {
      this.destroyed = true;
      this.destroyPromise = this.destroyInternal();
    }
    return this.destroyPromise;
  }

  private async destroyInternal(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const worker of new Set(this.workers.values())) {
      if (worker.rejectStart) void this.closeWorker(worker, new Error("Adapter destroyed"));
    }
    const created = await Promise.allSettled([...this.pendingWorkers.values()]);
    const workers = new Set(this.workers.values());
    for (const result of created) if (result.status === "fulfilled") workers.add(result.value);
    await Promise.all([
      ...[...workers].map((worker) => this.closeWorker(worker, new Error("Adapter destroyed"))),
      ...[...this.sideDisposers].map((dispose) => dispose().catch(() => undefined)),
    ]);
    this.workers.clear();
    this.pendingWorkers.clear();
  }
}

export const OPENCODE_EFFORT_FROM_WIRE = fromOpenCodeEffort;
