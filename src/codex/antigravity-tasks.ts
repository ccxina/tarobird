import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import type {
  EngineTask,
  EngineTaskDetail,
  EngineTaskDetailEntry,
  EngineTaskDetailUsage,
  EngineTaskDetailWorkflowAgent,
  EngineTaskDetailWorkflowPhase,
} from "../client-protocol/engine-tasks.js";
import { redactSecrets } from "../runtime/secret-redaction.js";

const MAX_SUBAGENT_FILES = 64;
const MAX_SUBAGENT_FILE_BYTES = 32 * 1024;
const MAX_MESSAGE_FILES = 128;
const MAX_MESSAGE_FILE_BYTES = 64 * 1024;
const MAX_PARENT_TRANSCRIPT_BYTES = 512 * 1024;
const MAX_CHILD_TRANSCRIPT_LIST_BYTES = 64 * 1024;
const MAX_CHILD_TRANSCRIPT_DETAIL_BYTES = 512 * 1024;
const MAX_WORKFLOW_LOG_BYTES = 256 * 1024;
const MAX_SHELL_LOG_BYTES = 128 * 1024;
const MAX_STEP_OUTPUT_BYTES = 64 * 1024;
const MAX_DETAIL_ENTRIES = 120;
const MAX_DETAIL_LOGS_CHARS = 48_000;
const MAX_DETAIL_OUTPUT_CHARS = 32_000;
const MAX_DETAIL_SCRIPT_CHARS = 32_000;
const MAX_DETAIL_ENTRY_TEXT_CHARS = 8_000;
const MAX_DETAIL_ENTRY_OUTPUT_CHARS = 6_000;
const MAX_WORKFLOW_CHILD_HEAD_BYTES = 64 * 1024;
export const WORKFLOW_CHILD_CLOCK_SKEW_MS = 5_000;
/**
 * Total margin when the workflow start is only known from a time observed after the
 * workflow was already running (task-N.log birthtime, or the run_workflow completion
 * notification without an earlier launch record). Real agy runs created task-N.log up
 * to ~10 s after the first child folders; 60 s leaves 6x headroom over that while still
 * rejecting conversations that were opened well before the workflow.
 */
export const WORKFLOW_CHILD_LATE_START_MARGIN_MS = 60_000;
const MAX_PASSED_WORKFLOW_CHILD_HEADS = 512;
/** Transcript heads that already passed the post-start check, keyed by cutoff, inode and real path. */
const passedWorkflowChildHeads = new Set<string>();
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type TaskStatus = EngineTask["status"];

type BoundedRead = {
  text: string;
  truncated: boolean;
  mtimeMs: number;
  size: number;
};

export type TranscriptToolCall = {
  name: string;
  args?: Record<string, unknown>;
};

export type TranscriptStep = {
  stepIndex: number;
  type: string;
  source?: string;
  status: string;
  createdAt?: number;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  thinking?: string;
  content?: string;
  toolCalls: TranscriptToolCall[];
};

export type ParentMessage = {
  sender: string;
  timestamp: number;
  content: string;
  title?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  stepIndex?: number;
};

export type SubagentMeta = {
  conversationId: string;
  typeName?: string;
  role?: string;
  state: string;
  spawnStepIndex?: number;
  mtimeMs: number;
};

export type ParsedWorkflowAgent = {
  key: string;
  conversationId?: string;
  typeName?: string;
  role: string;
  phase: string;
  status: TaskStatus;
  resultPreview?: string;
};

export type ParsedWorkflowPhase = {
  name: string;
  agents: ParsedWorkflowAgent[];
};

export type ParsedWorkflowLog = {
  phases: ParsedWorkflowPhase[];
  agents: ParsedWorkflowAgent[];
  logs: string;
  output?: string;
  truncated: boolean;
  mtimeMs: number;
};

type BackgroundStepRecord = {
  taskKey: string; // e.g. "task-2"
  stepIndex?: number;
  kind: "workflow" | "shell";
  label: string;
  commandLine?: string;
  script?: string;
  startedAt?: number;
  updatedAt: number;
  logPath?: string;
  outputPath?: string;
  completionMessage?: ParentMessage;
  transcriptStatus?: string;
  transcriptContent?: string;
};

export type AntigravityDiscoveredTasks = {
  tasks: EngineTask[];
  /** Raw subagent conversation IDs discovered in this session (for deduplication). */
  subagentRoles: Set<string>;
  workflowLabels: Set<string>;
  shellCommands: Set<string>;
};

export type ReadAntigravityTasksOptions = {
  workerLive: boolean;
  /** Start time of the live agy worker. Entries with no activity since then belong to an earlier process. */
  workerStartedAt?: number;
  excludeConversationIds?: ReadonlySet<string>;
  excludeSwarm?: boolean;
};

/** A live worker only vouches for entries active since it started; older ones were left behind by an exited agy process. */
function liveSince(options: ReadAntigravityTasksOptions, lastActivityAt: number): boolean {
  return options.workerLive && (options.workerStartedAt === undefined || lastActivityAt >= options.workerStartedAt);
}

export function isSafeSegment(value: string): boolean {
  return Boolean(value) && value !== "." && value !== ".." && SAFE_SEGMENT_RE.test(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function cleanSingleLine(value: string, max: number): string {
  return redactSecrets(value)
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function cleanMultiline(value: string, max: number): string {
  const cleaned = redactSecrets(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, " ")
    .trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

function cleanMultilineTail(value: string, max: number): { text: string; truncated: boolean } {
  const cleaned = redactSecrets(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, " ")
    .trim();
  if (cleaned.length <= max) return { text: cleaned, truncated: false };
  return { text: cleaned.slice(cleaned.length - max), truncated: true };
}

function nonEmptyLine(value: unknown, max = 500): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = cleanSingleLine(value, max);
  return cleaned || undefined;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber >= 0) {
      return asNumber < 1e12 ? Math.round(asNumber * 1000) : Math.round(asNumber);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

export function resolveSessionDir(brainDir: string, sessionId: string): string | null {
  if (!isSafeSegment(sessionId)) return null;
  const root = path.resolve(brainDir);
  const target = path.resolve(root, sessionId);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return target;
}

export function resolveSystemPath(sessionDir: string, ...segments: string[]): string | null {
  for (const seg of segments) {
    if (!isSafeSegment(seg)) return null;
  }
  const sysRoot = path.resolve(sessionDir, ".system_generated");
  const target = path.resolve(sysRoot, ...segments);
  const rel = path.relative(sysRoot, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return target;
}

function resolveWithin(baseDir: string, ...segments: string[]): string | null {
  for (const seg of segments) {
    if (!isSafeSegment(seg)) return null;
  }
  const root = path.resolve(baseDir);
  const target = path.resolve(root, ...segments);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return target;
}

export async function readBoundedText(filePath: string, maxBytes: number, fromTail = false): Promise<BoundedRead | null> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.size === 0) return { text: "", truncated: false, mtimeMs: info.mtimeMs, size: 0 };
    const truncated = info.size > maxBytes;
    const length = truncated ? maxBytes : info.size;
    const offset = truncated && fromTail ? info.size - length : 0;
    const buffer = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    let text = buffer.subarray(0, total).toString("utf8");
    if (truncated && fromTail) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0 && firstNewline < text.length - 1) {
        text = text.slice(firstNewline + 1);
      }
    }
    return { text, truncated, mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function antigravitySubagentTaskId(sessionId: string, childConversationId: string): string {
  return `agysub_${createHash("sha256").update(`${sessionId}\0subagent\0${childConversationId}`).digest("hex").slice(0, 24)}`;
}

export function antigravityWorkflowTaskId(sessionId: string, taskKey: string): string {
  return `agywf_${createHash("sha256").update(`${sessionId}\0workflow\0${taskKey}`).digest("hex").slice(0, 24)}`;
}

export function antigravityWorkflowAgentTaskId(sessionId: string, taskKey: string, agentKey: string): string {
  return `agywfa_${createHash("sha256").update(`${sessionId}\0wfagent\0${taskKey}\0${agentKey}`).digest("hex").slice(0, 24)}`;
}

export function antigravityShellTaskId(sessionId: string, taskKey: string): string {
  return `agysh_${createHash("sha256").update(`${sessionId}\0shell\0${taskKey}`).digest("hex").slice(0, 24)}`;
}

function decodeTranscriptToolArgValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  const isJsonContainer =
    (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2)
    || (trimmed.startsWith("{") && trimmed.endsWith("}"))
    || (trimmed.startsWith("[") && trimmed.endsWith("]"));
  if (isJsonContainer) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return value;
}

function decodeTranscriptToolArgs(raw: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rec)) {
    decoded[key] = decodeTranscriptToolArgValue(value);
  }
  return decoded;
}

function unwrapJsonStringLiteral(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Keep original text when not a valid JSON string literal.
    }
  }
  return raw;
}

function parseTranscriptJsonl(raw: string): TranscriptStep[] {
  const steps: TranscriptStep[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const rec = asRecord(parsed);
    if (!rec) continue;
    const stepIndex = typeof rec.step_index === "number" && Number.isFinite(rec.step_index)
      ? rec.step_index
      : steps.length;
    const type = typeof rec.type === "string" ? rec.type : "";
    const status = typeof rec.status === "string" ? rec.status.toUpperCase() : "";
    const toolCalls: TranscriptToolCall[] = [];
    if (Array.isArray(rec.tool_calls)) {
      for (const item of rec.tool_calls) {
        const tc = asRecord(item);
        const name = typeof tc?.name === "string" ? tc.name.trim() : "";
        if (!name) continue;
        toolCalls.push({ name, args: decodeTranscriptToolArgs(tc?.args) });
      }
    }
    steps.push({
      stepIndex,
      type,
      source: typeof rec.source === "string" ? rec.source : undefined,
      status,
      createdAt: parseTimestamp(rec.created_at ?? rec.createdAt),
      model: typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : undefined,
      inputTokens: typeof rec.input_tokens === "number" && Number.isFinite(rec.input_tokens) ? rec.input_tokens : undefined,
      outputTokens: typeof rec.output_tokens === "number" && Number.isFinite(rec.output_tokens) ? rec.output_tokens : undefined,
      cachedTokens: typeof rec.cache_read_tokens === "number" && Number.isFinite(rec.cache_read_tokens) ? rec.cache_read_tokens : undefined,
      thinking: typeof rec.thinking === "string" && rec.thinking.trim() ? rec.thinking : undefined,
      content: typeof rec.content === "string" ? rec.content : undefined,
      toolCalls,
    });
  }
  return steps;
}

export async function readSessionTranscript(brainDir: string, sessionId: string, maxBytes: number): Promise<{ steps: TranscriptStep[]; truncated: boolean; mtimeMs: number; size: number } | null> {
  const dir = resolveSessionDir(brainDir, sessionId);
  if (!dir) return null;
  const txPath = resolveSystemPath(dir, "logs", "transcript.jsonl");
  if (!txPath) return null;
  const read = await readBoundedText(txPath, maxBytes, true);
  if (!read) return null;
  return { steps: parseTranscriptJsonl(read.text), truncated: read.truncated, mtimeMs: read.mtimeMs, size: read.size };
}

export async function readParentMessages(sessionDir: string): Promise<ParentMessage[]> {
  const messagesDir = resolveSystemPath(sessionDir, "messages");
  if (!messagesDir) return [];
  let entries: string[];
  try {
    entries = await readdir(messagesDir);
  } catch {
    return [];
  }
  const candidates = entries.filter((name) => name.endsWith(".json") && name !== "read.json" && isSafeSegment(name));
  const withStats: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const name of candidates) {
    const fullPath = resolveWithin(messagesDir, name);
    if (!fullPath) continue;
    try {
      const info = await stat(fullPath);
      if (info.isFile()) withStats.push({ name, fullPath, mtimeMs: info.mtimeMs });
    } catch {
      continue;
    }
  }
  withStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = withStats.slice(0, MAX_MESSAGE_FILES);
  const messages: ParentMessage[] = [];
  for (const item of selected) {
    const read = await readBoundedText(item.fullPath, MAX_MESSAGE_FILE_BYTES, false);
    if (!read) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      continue;
    }
    const rec = asRecord(parsed);
    if (!rec || typeof rec.sender !== "string" || !rec.sender.trim()) continue;
    const sourceMeta = asRecord(rec.sourceMetadata);
    const toolMeta = asRecord(sourceMeta?.tool);
    const toolCall = asRecord(toolMeta?.toolCall);
    let toolArgs: Record<string, unknown> | undefined;
    if (typeof toolCall?.argumentsJson === "string" && toolCall.argumentsJson.trim()) {
      try {
        toolArgs = asRecord(JSON.parse(toolCall.argumentsJson));
      } catch {
        toolArgs = undefined;
      }
    } else if (toolCall?.args) {
      toolArgs = asRecord(toolCall.args);
    }
    const renderDetails = asRecord(rec.renderDetails);
    messages.push({
      sender: rec.sender.trim(),
      timestamp: parseTimestamp(rec.timestamp ?? rec.createdAt ?? rec.created_at) ?? item.mtimeMs,
      content: typeof rec.content === "string" ? rec.content : "",
      title: nonEmptyLine(renderDetails?.messageTitle, 300),
      toolName: typeof toolCall?.name === "string" ? toolCall.name.trim() : undefined,
      toolArgs,
      stepIndex: typeof sourceMeta?.stepIndex === "number" && Number.isFinite(sourceMeta.stepIndex) ? sourceMeta.stepIndex : undefined,
    });
  }
  messages.sort((a, b) => a.timestamp - b.timestamp);
  return messages;
}

export async function readSubagentMetaFiles(sessionDir: string): Promise<SubagentMeta[]> {
  const subagentsDir = resolveSystemPath(sessionDir, "subagents");
  if (!subagentsDir) return [];
  let entries: string[];
  try {
    entries = await readdir(subagentsDir);
  } catch {
    return [];
  }
  const candidates = entries.filter((name) => name.endsWith(".json") && isSafeSegment(name));
  const withStats: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const name of candidates) {
    const fullPath = resolveWithin(subagentsDir, name);
    if (!fullPath) continue;
    try {
      const info = await stat(fullPath);
      if (info.isFile()) withStats.push({ name, fullPath, mtimeMs: info.mtimeMs });
    } catch {
      continue;
    }
  }
  withStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = withStats.slice(0, MAX_SUBAGENT_FILES);
  const metas: SubagentMeta[] = [];
  for (const item of selected) {
    const read = await readBoundedText(item.fullPath, MAX_SUBAGENT_FILE_BYTES, false);
    if (!read) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      continue;
    }
    const rec = asRecord(parsed);
    const conversationId = typeof rec?.conversationId === "string" && isSafeSegment(rec.conversationId.trim())
      ? rec.conversationId.trim()
      : undefined;
    if (!conversationId) continue;
    const descriptor = asRecord(rec?.subagentDescriptor);
    metas.push({
      conversationId,
      typeName: nonEmptyLine(descriptor?.typeName, 128),
      role: nonEmptyLine(descriptor?.role, 64),
      state: typeof rec?.state === "string" ? rec.state.trim().toUpperCase() : "",
      spawnStepIndex: typeof rec?.spawnStepIndex === "number" && Number.isFinite(rec.spawnStepIndex)
        ? rec.spawnStepIndex
        : undefined,
      mtimeMs: read.mtimeMs,
    });
  }
  metas.sort((a, b) => (a.spawnStepIndex ?? Number.MAX_SAFE_INTEGER) - (b.spawnStepIndex ?? Number.MAX_SAFE_INTEGER) || a.mtimeMs - b.mtimeMs);
  return metas;
}

function summarizeToolCall(tc: TranscriptToolCall): string {
  const args = tc.args;
  if (!args) return tc.name;
  const candidate = nonEmptyLine(args.toolSummary, 180)
    ?? nonEmptyLine(args.Description, 180)
    ?? nonEmptyLine(args.Role, 120)
    ?? nonEmptyLine(args.CommandLine, 180)
    ?? nonEmptyLine(args.Path, 180)
    ?? nonEmptyLine(args.Query, 180)
    ?? nonEmptyLine(args.query, 180)
    ?? nonEmptyLine(args.Url, 180)
    ?? nonEmptyLine(args.Message, 180);
  return candidate ? `${tc.name}: ${candidate}` : tc.name;
}

export function stripStepTimestamps(content: string): string {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let idx = 0;
  while (idx < lines.length && /^(?:Created At|Completed At):\s*/i.test(lines[idx]!)) {
    idx++;
  }
  return lines.slice(idx).join("\n").trim();
}

const TRIVIAL_SUBAGENT_CLOSING_RE = /^(?:done|ok|completed|finished|sent(?:\s+[^.!\n]{0,80})?)\.?$/i;

function extractUserRequestEntry(content: string): { text: string; isDelegatedMessage: boolean } {
  const match = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match?.[1]?.trim()) {
    const rawReq = match[1].trim();
    const unwrapped = rawReq.match(/^<user_message>\s*([\s\S]*?)\s*<\/user_message>$/i);
    return { text: (unwrapped?.[1] ?? rawReq).trim(), isDelegatedMessage: false };
  }
  // Match the innermost <SYSTEM_MESSAGE>...</SYSTEM_MESSAGE> so preamble prose
  // ("The following is a <SYSTEM_MESSAGE> not actually sent by the user...") is never captured.
  const sysMatch = content.match(/<SYSTEM_MESSAGE>(?![\s\S]*<SYSTEM_MESSAGE>)\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i);
  if (sysMatch?.[1]?.trim()) {
    const inner = sysMatch[1].trim();
    const delegated = inner.match(/^\[Message\]\s+[^\n]*?\bcontent=([\s\S]+)$/i);
    if (delegated?.[1]?.trim()) {
      return { text: delegated[1].trim(), isDelegatedMessage: true };
    }
    return { text: inner, isDelegatedMessage: false };
  }
  return { text: content.trim(), isDelegatedMessage: false };
}

function normalizeStepStatus(raw: string | undefined): "running" | "done" | "error" | "unknown" {
  const upper = (raw ?? "").toUpperCase();
  if (upper === "RUNNING" || upper === "IN_PROGRESS" || upper === "PENDING") return "running";
  if (upper === "DONE" || upper === "COMPLETED" || upper === "SUCCESS") return "done";
  if (upper === "ERROR" || upper === "FAILED" || upper === "CANCELLED" || upper === "CANCELED") return "error";
  return "unknown";
}

export function deriveChildSummary(steps: TranscriptStep[]): {
  model?: string;
  currentStep?: string;
  output?: string;
  startedAt?: number;
  updatedAt?: number;
  lastStep?: TranscriptStep;
  latestInputAt?: number;
  usage?: EngineTaskDetailUsage;
} {
  let model: string | undefined;
  let startedAt: number | undefined;
  let updatedAt: number | undefined;
  let latestInputAt: number | undefined;
  let lastSentMessage: string | undefined;
  let lastAssistantText: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let hasUsage = false;

  for (const step of steps) {
    if (step.createdAt !== undefined) {
      if (startedAt === undefined || step.createdAt < startedAt) startedAt = step.createdAt;
      if (updatedAt === undefined || step.createdAt > updatedAt) updatedAt = step.createdAt;
    }
    if (step.model) model = step.model;
    if (step.type === "USER_INPUT" || step.type === "SYSTEM_MESSAGE") {
      if (step.createdAt !== undefined) latestInputAt = step.createdAt;
    }
    if (step.type === "PLANNER_RESPONSE") {
      for (const tc of step.toolCalls) {
        if (tc.name === "send_message" && typeof tc.args?.Message === "string" && tc.args.Message.trim()) {
          lastSentMessage = tc.args.Message.trim();
        }
      }
      if (step.content?.trim()) {
        lastAssistantText = step.content.trim();
      }
    }
    if (step.inputTokens !== undefined || step.outputTokens !== undefined || step.cachedTokens !== undefined) {
      hasUsage = true;
      inputTokens += step.inputTokens ?? 0;
      outputTokens += step.outputTokens ?? 0;
      cachedTokens += step.cachedTokens ?? 0;
    }
  }

  let currentStep: string | undefined;
  const lastStep = steps.length > 0 ? steps[steps.length - 1] : undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    if (step.type === "PLANNER_RESPONSE") {
      if (step.toolCalls.length > 0) {
        const lastTool = step.toolCalls[step.toolCalls.length - 1]!;
        if (lastTool.name === "finish" && lastTool.args && "result" in lastTool.args) {
          const preview = typeof lastTool.args.result === "string"
            ? lastTool.args.result
            : JSON.stringify(lastTool.args.result);
          currentStep = cleanSingleLine(preview, 500);
        } else {
          currentStep = cleanSingleLine(summarizeToolCall(lastTool), 500);
        }
        break;
      }
      if (step.content?.trim()) {
        const cleanedText = cleanSingleLine(step.content, 500);
        if (lastSentMessage && TRIVIAL_SUBAGENT_CLOSING_RE.test(cleanedText)) {
          continue;
        }
        currentStep = cleanedText;
        break;
      }
      if (step.thinking?.trim()) {
        currentStep = cleanSingleLine(step.thinking, 500);
        break;
      }
    } else if (step.type === "GENERIC" && step.status === "RUNNING") {
      // Find its invoking planner tool call if available.
      const prevPlanner = steps.slice(0, i).reverse().find((candidate) => candidate.type === "PLANNER_RESPONSE" && candidate.toolCalls.length > 0);
      const offset = prevPlanner ? step.stepIndex - prevPlanner.stepIndex - 1 : -1;
      const matched = prevPlanner && offset >= 0 ? prevPlanner.toolCalls[offset] : undefined;
      if (matched) {
        currentStep = cleanSingleLine(summarizeToolCall(matched), 500);
        break;
      }
    }
  }

  const rawOutput = lastSentMessage ?? lastAssistantText;
  return {
    model,
    currentStep,
    ...(rawOutput ? { output: cleanMultiline(rawOutput, MAX_DETAIL_OUTPUT_CHARS) } : {}),
    startedAt,
    updatedAt,
    lastStep,
    latestInputAt,
    usage: hasUsage ? { inputTokens, outputTokens, cachedTokens } : undefined,
  };
}

export function resolveSubagentStatus(
  meta: SubagentMeta,
  summary: ReturnType<typeof deriveChildSummary>,
  latestParentMessageAt: number | undefined,
  workerLive: boolean,
): TaskStatus {
  const rawState = meta.state;
  if (rawState.includes("KILL") || rawState.includes("STOP") || rawState.includes("DEAD") || rawState.includes("CANCEL")) {
    return "stopped";
  }
  if (rawState.includes("ERROR") || rawState.includes("FAIL")) {
    return "error";
  }
  if (rawState.includes("DONE") || rawState.includes("COMPLETE") || rawState.includes("FINISH")) {
    return "done";
  }

  const last = summary.lastStep;
  if (last) {
    if ((last.status === "ERROR" || last.status === "FAILED") && (last.type === "PLANNER_RESPONSE" || !workerLive)) {
      return "error";
    }
    if (last.type === "PLANNER_RESPONSE" && last.status === "DONE" && last.toolCalls.length === 0) {
      return "done";
    }
    if (last.type === "GENERIC" && last.status === "DONE") {
      // Check if finish tool completed.
      const cleaned = stripStepTimestamps(last.content ?? "");
      if (/^Task is complete\./i.test(cleaned)) return "done";
    }
    const hasPendingToolCalls = last.type === "PLANNER_RESPONSE" && last.toolCalls.length > 0;
    const noNewerTranscriptSteps = latestParentMessageAt !== undefined
      && (summary.updatedAt === undefined || latestParentMessageAt >= summary.updatedAt - 1000);
    if (
      latestParentMessageAt !== undefined
      && (summary.latestInputAt === undefined || latestParentMessageAt >= summary.latestInputAt)
      && !hasPendingToolCalls
      && noNewerTranscriptSteps
      && last.status !== "RUNNING"
      && last.status !== "PENDING"
      && last.status !== "ERROR"
      && last.status !== "FAILED"
    ) {
      return "done";
    }
  } else if (latestParentMessageAt !== undefined) {
    return "done";
  }

  return workerLive ? "running" : "stopped";
}

function buildTranscriptEntries(steps: TranscriptStep[]): EngineTaskDetailEntry[] {
  const stepByIndex = new Map<number, TranscriptStep>();
  for (const step of steps) stepByIndex.set(step.stepIndex, step);

  const consumedGeneric = new Set<number>();
  const entries: EngineTaskDetailEntry[] = [];

  for (const step of steps) {
    if (step.type === "USER_INPUT") {
      const extracted = extractUserRequestEntry(step.content ?? "");
      const prompt = cleanMultiline(extracted.text, MAX_DETAIL_ENTRY_TEXT_CHARS);
      if (prompt) {
        entries.push({
          id: `s${step.stepIndex}_prompt`,
          kind: "system",
          title: "Prompt",
          text: prompt,
          status: normalizeStepStatus(step.status),
          createdAt: step.createdAt,
        });
      }
      continue;
    }

    if (step.type === "SYSTEM_MESSAGE") {
      const extracted = extractUserRequestEntry(step.content ?? "");
      const body = cleanMultiline(extracted.text, MAX_DETAIL_ENTRY_TEXT_CHARS);
      if (body && !/^The following is a <SYSTEM_MESSAGE>/i.test(body)) {
        entries.push({
          id: `s${step.stepIndex}_sys`,
          kind: "system",
          title: extracted.isDelegatedMessage ? (step.stepIndex === 0 ? "Prompt" : "Message") : "System",
          text: body,
          status: normalizeStepStatus(step.status),
          createdAt: step.createdAt,
        });
      }
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      if (step.thinking) {
        const thought = cleanMultiline(step.thinking, MAX_DETAIL_ENTRY_TEXT_CHARS);
        if (thought) {
          entries.push({
            id: `s${step.stepIndex}_think`,
            kind: "thinking",
            title: "Thinking",
            text: thought,
            status: normalizeStepStatus(step.status),
            createdAt: step.createdAt,
          });
        }
      }

      for (let i = 0; i < step.toolCalls.length; i++) {
        const tc = step.toolCalls[i]!;
        const paired = stepByIndex.get(step.stepIndex + 1 + i);
        const pairedIsGeneric = paired && paired.type === "GENERIC";
        if (pairedIsGeneric) consumedGeneric.add(paired.stepIndex);
        let output: string | undefined;
        if (pairedIsGeneric && paired.content) {
          const stripped = stripInternalLogUriLines(stripStepTimestamps(paired.content));
          const cleaned = cleanMultiline(stripped, MAX_DETAIL_ENTRY_OUTPUT_CHARS);
          if (cleaned) output = cleaned;
        }
        if (tc.name === "finish" && tc.args && "result" in tc.args && (!output || /^Task is complete\./i.test(output))) {
          const rawResult = typeof tc.args.result === "string" ? tc.args.result : JSON.stringify(tc.args.result, null, 2);
          const cleaned = cleanMultiline(rawResult, MAX_DETAIL_ENTRY_OUTPUT_CHARS);
          if (cleaned) output = cleaned;
        }
        if (tc.name === "send_message" && typeof tc.args?.Message === "string" && (!output || /^Message sent(?:\s+to\b.*)?$/i.test(output))) {
          const cleaned = cleanMultiline(tc.args.Message, MAX_DETAIL_ENTRY_OUTPUT_CHARS);
          if (cleaned) output = cleaned;
        }
        entries.push({
          id: `s${step.stepIndex}_t${i}`,
          kind: "tool",
          toolName: tc.name.slice(0, 128),
          title: cleanSingleLine(summarizeToolCall(tc), 300),
          status: pairedIsGeneric ? normalizeStepStatus(paired.status) : normalizeStepStatus(step.status),
          ...(output ? { output } : {}),
          createdAt: pairedIsGeneric ? (paired.createdAt ?? step.createdAt) : step.createdAt,
        });
      }

      if (step.content?.trim()) {
        const text = cleanMultiline(step.content, MAX_DETAIL_ENTRY_TEXT_CHARS);
        if (text) {
          entries.push({
            id: `s${step.stepIndex}_msg`,
            kind: step.status === "ERROR" || step.status === "FAILED" ? "error" : "message",
            title: step.status === "ERROR" || step.status === "FAILED" ? "Error" : "Output",
            text,
            status: normalizeStepStatus(step.status),
            createdAt: step.createdAt,
          });
        }
      }
      continue;
    }

    if (step.type === "GENERIC" && !consumedGeneric.has(step.stepIndex)) {
      const stripped = stripInternalLogUriLines(stripStepTimestamps(step.content ?? ""));
      const text = cleanMultiline(stripped, MAX_DETAIL_ENTRY_TEXT_CHARS);
      if (text) {
        const isErr = step.status === "ERROR" || step.status === "FAILED";
        entries.push({
          id: `s${step.stepIndex}_gen`,
          kind: isErr ? "error" : "system",
          title: isErr ? "Error" : "Step",
          text,
          status: normalizeStepStatus(step.status),
          createdAt: step.createdAt,
        });
      }
    }
  }

  return entries.slice(-MAX_DETAIL_ENTRIES);
}

function normalizeWorkflowAgentStatus(raw: string): TaskStatus {
  const lower = raw.trim().toLowerCase();
  if (["running", "in_progress", "pending", "active", "working", "started"].includes(lower)) return "running";
  if (["done", "completed", "finished", "complete", "succeeded", "success"].includes(lower)) return "done";
  if (["error", "failed", "exception", "timeout", "timed_out"].includes(lower)) return "error";
  if (["stopped", "killed", "cancelled", "canceled", "aborted"].includes(lower)) return "stopped";
  return "unknown";
}

export function parseWorkflowLog(raw: string, truncated: boolean, mtimeMs: number): ParsedWorkflowLog {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let outputStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^Output:\s*$/.test(lines[i]!)) {
      outputStart = i;
      break;
    }
  }
  const logLines = outputStart >= 0 ? lines.slice(0, outputStart) : lines;
  const outputRaw = outputStart >= 0 ? lines.slice(outputStart + 1).join("\n").trim() : undefined;

  const phases: ParsedWorkflowPhase[] = [];
  const phaseByName = new Map<string, ParsedWorkflowPhase>();
  const ensurePhase = (name: string): ParsedWorkflowPhase => {
    const cleanName = cleanSingleLine(name, 200) || "Workflow";
    let existing = phaseByName.get(cleanName);
    if (!existing) {
      existing = { name: cleanName, agents: [] };
      phaseByName.set(cleanName, existing);
      phases.push(existing);
    }
    return existing;
  };

  let currentPhaseName = "";
  const agentByKey = new Map<string, ParsedWorkflowAgent>();
  const orderedAgents: ParsedWorkflowAgent[] = [];

  // Examples from real agy 1.5.28:
  //   - [phase] Gather
  //   - [agent:self] Lane A: running (77337552-cc76-4620-a7ed-e2714359d1b0)
  //   - [agent:self] Lane A: done (77337552-cc76-4620-a7ed-e2714359d1b0): "A"
  const phaseRe = /^-\s*\[phase\]\s+(.+)$/i;
  const workflowAgentStatusPattern = "running|in_progress|pending|active|working|started|done|completed|finished|complete|succeeded|success|error|failed|exception|timeout|timed_out|stopped|killed|cancelled|canceled|aborted";
  const agentWithIdRe = new RegExp(
    `^-\\s*\\[agent(?::([^\\]]+))?\\]\\s+(.+?):\\s*(${workflowAgentStatusPattern})\\s*\\(([^)]+)\\)(?::\\s*(.*))?$`,
    "i",
  );
  const agentNoIdRe = new RegExp(
    `^-\\s*\\[agent(?::([^\\]]+))?\\]\\s+(.+?):\\s*(${workflowAgentStatusPattern})(?::\\s*(.*))?$`,
    "i",
  );

  for (const rawLine of logLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const phaseMatch = line.match(phaseRe);
    if (phaseMatch?.[1]) {
      currentPhaseName = cleanSingleLine(phaseMatch[1], 200);
      if (currentPhaseName) ensurePhase(currentPhaseName);
      continue;
    }
    const idMatch = line.match(agentWithIdRe);
    const noIdMatch = idMatch ? null : line.match(agentNoIdRe);
    if (idMatch || noIdMatch) {
      const typeName = nonEmptyLine((idMatch ?? noIdMatch)![1], 128);
      const role = cleanSingleLine((idMatch ?? noIdMatch)![2] ?? "Agent", 64) || "Agent";
      const status = normalizeWorkflowAgentStatus((idMatch ?? noIdMatch)![3] ?? "");
      const rawChildId = idMatch?.[4]?.trim();
      // Reject malformed or path-traversal IDs in free-text workflow logs outright.
      if (idMatch && (!rawChildId || !isSafeSegment(rawChildId) || rawChildId.includes(".."))) continue;
      const conversationId = rawChildId;
      const rawPreview = idMatch ? idMatch[5] : noIdMatch?.[4];
      const resultPreview = rawPreview?.trim()
        ? cleanSingleLine(unwrapJsonStringLiteral(rawPreview), 2000)
        : undefined;
      const phaseObj = ensurePhase(currentPhaseName || "Workflow");
      const noIdKey = `${phaseObj.name}::${typeName ?? ""}::${role}`;
      const key = conversationId ?? noIdKey;
      let existing = agentByKey.get(key);
      if (!existing && conversationId) {
        // An agent first logged without an id gets its id on a later line: attach it instead of adding a duplicate.
        const pendingNoId = agentByKey.get(noIdKey);
        if (pendingNoId && !pendingNoId.conversationId) {
          existing = pendingNoId;
          agentByKey.delete(noIdKey);
          agentByKey.set(conversationId, pendingNoId);
        }
      }
      if (existing) {
        existing.status = status;
        if (resultPreview) existing.resultPreview = resultPreview;
        if (typeName && !existing.typeName) existing.typeName = typeName;
        if (conversationId && !existing.conversationId) existing.conversationId = conversationId;
      } else {
        const record: ParsedWorkflowAgent = {
          key,
          ...(conversationId ? { conversationId } : {}),
          ...(typeName ? { typeName } : {}),
          role,
          phase: phaseObj.name,
          status,
          ...(resultPreview ? { resultPreview } : {}),
        };
        agentByKey.set(key, record);
        phaseObj.agents.push(record);
        orderedAgents.push(record);
      }
    }
  }

  return {
    phases,
    agents: orderedAgents,
    logs: cleanMultiline(logLines.join("\n"), MAX_DETAIL_LOGS_CHARS),
    ...(outputRaw ? { output: cleanMultiline(outputRaw, MAX_DETAIL_OUTPUT_CHARS) } : {}),
    truncated,
    mtimeMs,
  };
}

export function stripInternalLogUriLines(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !/^(?:Log|Task logs are available at):\s*file:\/\/.*[\\/]\.system_generated[\\/]/i.test(line.trim()))
    .join("\n")
    .trim();
}

export function isBackgroundTaskStartNotice(text: string): boolean {
  const head = text.slice(0, 500);
  if (!/running as a background task/i.test(head)) return false;
  if (/Command exited with code\s+-?\d+/i.test(head)) return false;
  if (/Workflow\s+"[^"]*"\s+(?:completed|failed|cancelled|canceled|stopped|killed)\b/i.test(head)) return false;
  return true;
}

function extractEmbeddedWorkflowLogs(text: string): string | undefined {
  const normalized = stripInternalLogUriLines(text);
  const idx = normalized.search(/(?:^|\n)Logs:\s*\n/i);
  if (idx < 0) return undefined;
  const start = normalized.indexOf("\n", idx + 1);
  if (start < 0) return undefined;
  const body = normalized.slice(start + 1).trim();
  return body || undefined;
}

function derivePhaseStatus(agents: ReadonlyArray<{ status: TaskStatus }>, workflowStatus: TaskStatus, isLatestPhase: boolean): TaskStatus {
  if (agents.length === 0) {
    if (workflowStatus === "running") return isLatestPhase ? "running" : "done";
    return workflowStatus;
  }
  if (agents.some((a) => a.status === "running")) return "running";
  if (agents.some((a) => a.status === "error")) return "error";
  if (agents.some((a) => a.status === "stopped")) return "stopped";
  if (agents.every((a) => a.status === "done")) return "done";
  return workflowStatus;
}

export function inferCompletionStatus(kind: "workflow" | "shell", text: string): TaskStatus {
  if (kind === "shell") {
    const exitMatch = text.match(/Command exited with code\s+(-?\d+)/i);
    if (exitMatch?.[1]) {
      return Number(exitMatch[1]) === 0 ? "done" : "error";
    }
    if (/\b(?:killed|terminated|stopped|cancelled|canceled)\b/i.test(text)) return "stopped";
    if (/\b(?:failed|error)\b/i.test(text.slice(0, 300))) return "error";
    return "done";
  }
  const head = text.slice(0, 500);
  if (/Workflow\s+"[^"]*"\s+completed\b/i.test(head)) return "done";
  if (/Workflow\s+"[^"]*"\s+(?:cancelled|canceled|stopped|killed)\b/i.test(head)) return "stopped";
  if (/Workflow\s+"[^"]*"\s+failed\b/i.test(head) || /Traceback \(most recent call last\):/i.test(text) || /failed with error/i.test(head)) {
    return "error";
  }
  return "done";
}

function mapSpawnStepToPlannerBatch(steps: TranscriptStep[]): Map<number, number> {
  const map = new Map<number, number>();
  let currentPlannerStep: number | undefined;
  let remainingToolSteps = 0;
  for (const step of steps) {
    if (step.type === "PLANNER_RESPONSE" && step.toolCalls.length > 0) {
      currentPlannerStep = step.stepIndex;
      remainingToolSteps = step.toolCalls.length;
      continue;
    }
    if (step.type === "GENERIC" && currentPlannerStep !== undefined && remainingToolSteps > 0) {
      map.set(step.stepIndex, currentPlannerStep);
      remainingToolSteps--;
    } else if (step.type !== "GENERIC") {
      remainingToolSteps = 0;
    }
  }
  return map;
}

async function discoverBackgroundSteps(
  sessionDir: string,
  sessionId: string,
  parentSteps: TranscriptStep[],
  messages: ParentMessage[],
): Promise<BackgroundStepRecord[]> {
  const byTaskKey = new Map<string, BackgroundStepRecord>();
  const stepByIndex = new Map<number, TranscriptStep>();
  for (const step of parentSteps) stepByIndex.set(step.stepIndex, step);

  // 1. Pair PLANNER_RESPONSE tool_calls (run_workflow / run_command) with their GENERIC steps.
  for (const step of parentSteps) {
    if (step.type !== "PLANNER_RESPONSE" || step.toolCalls.length === 0) continue;
    for (let i = 0; i < step.toolCalls.length; i++) {
      const tc = step.toolCalls[i]!;
      if (tc.name !== "run_workflow" && tc.name !== "run_command") continue;
      const genericStepIndex = step.stepIndex + 1 + i;
      const generic = stepByIndex.get(genericStepIndex);
      const content = generic?.content ?? "";
      const taskIdMatch = content.match(/task id:\s*[^\s/]+\/(task-\d+)/i)
        ?? content.match(/\/\.system_generated\/tasks\/(task-\d+)\.log/i);
      const taskKey = taskIdMatch?.[1] ?? `task-${genericStepIndex}`;
      const isBackground = Boolean(taskIdMatch) || (tc.name === "run_workflow");
      // For run_command, only include commands that were actually backgrounded (have a task-N log or background notice).
      if (tc.name === "run_command" && !taskIdMatch) continue;

      const kind: "workflow" | "shell" = tc.name === "run_workflow" ? "workflow" : "shell";
      const args = tc.args;
      const commandLine = kind === "shell" ? nonEmptyLine(args?.CommandLine, 4000) : undefined;
      const script = kind === "workflow" && typeof args?.Script === "string" ? args.Script : undefined;
      const label = kind === "workflow"
        ? (nonEmptyLine(args?.Description, 500) ?? nonEmptyLine(args?.ScriptPath, 500) ?? `Workflow (${taskKey})`)
        : (nonEmptyLine(args?.toolSummary, 500) ?? nonEmptyLine(args?.CommandLine, 500) ?? `Shell (${taskKey})`);
      if (!isBackground) continue;

      byTaskKey.set(taskKey, {
        taskKey,
        stepIndex: genericStepIndex,
        kind,
        label,
        ...(commandLine ? { commandLine } : {}),
        ...(script ? { script } : {}),
        startedAt: generic?.createdAt ?? step.createdAt,
        updatedAt: generic?.createdAt ?? step.createdAt ?? Date.now(),
        transcriptStatus: generic?.status,
        transcriptContent: generic?.content,
      });
    }
  }

  // 2. Match parent completion messages whose sender is `<sessionId>/task-<N>`.
  const prefix = `${sessionId}/`;
  for (const msg of messages) {
    if (!msg.sender.startsWith(prefix)) continue;
    const taskKey = msg.sender.slice(prefix.length);
    if (!/^task-\d+$/.test(taskKey)) continue;
    const stepIndex = msg.stepIndex ?? Number(taskKey.slice("task-".length));
    const existing = byTaskKey.get(taskKey);
    const kind: "workflow" | "shell" = existing?.kind
      ?? (msg.toolName === "run_workflow" || /Workflow\s+"[^"]*"/i.test(msg.content) ? "workflow" : "shell");
    const commandLine = existing?.commandLine ?? (kind === "shell" ? nonEmptyLine(msg.toolArgs?.CommandLine, 4000) : undefined);
    const script = existing?.script ?? (kind === "workflow" && typeof msg.toolArgs?.Script === "string" ? msg.toolArgs.Script : undefined);
    const label = existing?.label
      ?? (kind === "workflow"
        ? (nonEmptyLine(msg.toolArgs?.Description, 500) ?? msg.title ?? `Workflow (${taskKey})`)
        : (nonEmptyLine(msg.toolArgs?.toolSummary, 500) ?? commandLine ?? msg.title ?? `Shell (${taskKey})`));

    byTaskKey.set(taskKey, {
      ...(existing ?? {}),
      taskKey,
      stepIndex: existing?.stepIndex ?? (Number.isFinite(stepIndex) ? stepIndex : undefined),
      kind,
      label,
      ...(commandLine ? { commandLine } : {}),
      ...(script ? { script } : {}),
      startedAt: existing?.startedAt,
      updatedAt: Math.max(existing?.updatedAt ?? 0, msg.timestamp),
      completionMessage: msg,
    });
  }

  // 3. Scan `.system_generated/tasks/task-*.log` for any task not yet seen in truncated parent transcript.
  const tasksDir = resolveSystemPath(sessionDir, "tasks");
  if (tasksDir) {
    try {
      const files = await readdir(tasksDir);
      for (const name of files) {
        const match = name.match(/^(task-\d+)\.log$/);
        if (!match?.[1]) continue;
        const taskKey = match[1];
        const logPath = resolveWithin(tasksDir, name);
        if (!logPath) continue;
        const existing = byTaskKey.get(taskKey);
        if (existing) {
          existing.logPath = logPath;
        } else {
          let mtimeMs = Date.now();
          try {
            const info = await stat(logPath);
            if (!info.isFile()) continue;
            mtimeMs = info.mtimeMs;
          } catch {
            continue;
          }
          const preview = await readBoundedText(logPath, 4096, false);
          const looksLikeWorkflow = Boolean(preview && /^-\s*\[(?:phase|agent(?::[^\]]+)?)\]/im.test(preview.text));
          const stepIndex = Number(taskKey.slice("task-".length));
          byTaskKey.set(taskKey, {
            taskKey,
            stepIndex: Number.isFinite(stepIndex) ? stepIndex : undefined,
            kind: looksLikeWorkflow ? "workflow" : "shell",
            label: looksLikeWorkflow ? `Workflow (${taskKey})` : `Shell (${taskKey})`,
            updatedAt: mtimeMs,
            logPath,
          });
        }
      }
    } catch {
      // No tasks directory yet.
    }
  }

  // Attach logPath and outputPath where they exist.
  for (const rec of byTaskKey.values()) {
    if (!rec.logPath) {
      const candidateLog = resolveSystemPath(sessionDir, "tasks", `${rec.taskKey}.log`);
      if (candidateLog) rec.logPath = candidateLog;
    }
    if (rec.stepIndex !== undefined) {
      const candidateOut = resolveSystemPath(sessionDir, "steps", String(rec.stepIndex), "output.txt");
      if (candidateOut) rec.outputPath = candidateOut;
    }
  }

  return [...byTaskKey.values()].sort((a, b) => (a.startedAt ?? a.updatedAt) - (b.startedAt ?? b.updatedAt));
}

function summarizeWorkflowProgress(
  parsedLog: ParsedWorkflowLog | undefined,
  status: TaskStatus,
): { phase?: string; progress?: string } {
  if (!parsedLog) return {};
  const activePhase = parsedLog.phases.length > 0 ? parsedLog.phases[parsedLog.phases.length - 1] : undefined;
  const totalAgents = parsedLog.agents.length;
  const runningAgents = parsedLog.agents.filter((a) => a.status === "running").length;
  const doneAgents = parsedLog.agents.filter((a) => a.status === "done").length;
  const errorAgents = parsedLog.agents.filter((a) => a.status === "error").length;

  const phaseName = activePhase?.name;
  if (totalAgents > 0) {
    const scopeAgents = activePhase && activePhase.agents.length > 0 ? activePhase.agents : parsedLog.agents;
    const scopeRunning = scopeAgents.filter((a) => a.status === "running").length;
    const scopeDone = scopeAgents.filter((a) => a.status === "done").length;
    const scopeError = scopeAgents.filter((a) => a.status === "error").length;
    const countPart = status === "running" && scopeRunning > 0
      ? `${scopeRunning}/${scopeAgents.length} agents running`
      : scopeError > 0
        ? `${scopeDone}/${scopeAgents.length} done, ${scopeError} failed`
        : `${doneAgents}/${totalAgents} agents done`;
    return {
      phase: phaseName,
      progress: cleanSingleLine(phaseName ? `${phaseName} · ${countPart}` : countPart, 2000),
    };
  }
  const lastLogLine = parsedLog.logs
    .split("\n")
    .map((line) => line.replace(/^-\s*/, "").trim())
    .filter(Boolean)
    .pop();
  return {
    phase: phaseName,
    progress: lastLogLine ? cleanSingleLine(lastLogLine, 2000) : undefined,
  };
}

function resolveBackgroundStepStatus(
  rec: BackgroundStepRecord,
  stepOutput: BoundedRead | null,
  parsedWorkflow: ParsedWorkflowLog | undefined,
  workerLive: boolean,
): TaskStatus {
  if (rec.completionMessage) {
    return inferCompletionStatus(rec.kind, rec.completionMessage.content);
  }
  if (stepOutput && stepOutput.text.trim() && !isBackgroundTaskStartNotice(stepOutput.text)) {
    return inferCompletionStatus(rec.kind, stepOutput.text);
  }
  if (rec.transcriptStatus === "ERROR" || rec.transcriptStatus === "FAILED") {
    return "error";
  }
  if (rec.transcriptStatus === "DONE" && !isBackgroundTaskStartNotice(rec.transcriptContent ?? "")) {
    return rec.transcriptContent ? inferCompletionStatus(rec.kind, rec.transcriptContent) : "done";
  }
  if (parsedWorkflow?.output) {
    return "done";
  }
  return workerLive ? "running" : "stopped";
}

export type WorkflowChildValidation =
  | { status: "allow"; readable: true }
  | { status: "allow"; readable: false }
  | { status: "reject" };

function hasValidBirthtime(info: { birthtimeMs: number }): boolean {
  return Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0;
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT");
}

function earliestStepTimestamp(steps: readonly TranscriptStep[]): number | undefined {
  let earliest: number | undefined;
  for (const step of steps) {
    if (step.createdAt !== undefined && (earliest === undefined || step.createdAt < earliest)) {
      earliest = step.createdAt;
    }
  }
  return earliest;
}

/**
 * Validates a workflow child conversation ID parsed from free-text workflow logs
 * before exposing it or reading `<brainDir>/<childId>`.
 *
 * Real `agy 1.5.28` workflow agents do not register in `subagents/*.json`, so
 * ownership is enforced by rejecting unsafe/self/excluded/symlink IDs and requiring
 * any existing child directory & transcript to have been created at or after
 * `workflowStartedAt - WORKFLOW_CHILD_CLOCK_SKEW_MS`. With an unknown start an
 * existing child is allowed but not readable.
 */
export async function validateWorkflowChild(
  brainDir: string,
  parentSessionId: string,
  childId: string | undefined,
  workflowStartedAt: number | undefined,
  excludeConversationIds?: ReadonlySet<string>,
): Promise<WorkflowChildValidation> {
  if (!childId) return { status: "allow", readable: false };
  if (!isSafeSegment(childId) || childId.includes("..")) return { status: "reject" };
  if (childId.toLowerCase() === parentSessionId.toLowerCase()) return { status: "reject" };
  if (excludeConversationIds?.has(childId)) return { status: "reject" };

  const childDir = resolveSessionDir(brainDir, childId);
  if (!childDir) return { status: "reject" };

  let dirStat;
  try {
    dirStat = await lstat(childDir);
  } catch (err) {
    if (isEnoent(err)) return { status: "allow", readable: false };
    return { status: "reject" };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { status: "reject" };

  let realBrainDir: string;
  let realChildDir: string;
  try {
    [realBrainDir, realChildDir] = await Promise.all([realpath(brainDir), realpath(childDir)]);
  } catch {
    return { status: "reject" };
  }
  const relDir = path.relative(realBrainDir, realChildDir);
  if (!relDir || relDir.startsWith("..") || path.isAbsolute(relDir)) return { status: "reject" };

  const parentDir = resolveSessionDir(brainDir, parentSessionId);
  if (parentDir) {
    try {
      const realParentDir = await realpath(parentDir);
      if (realChildDir === realParentDir) return { status: "reject" };
    } catch {
      // Parent dir may not exist in minimal fixtures; case-insensitive self-check ran above.
    }
  }

  // Existing directory under brainDir: without a trustworthy workflow start the age
  // check cannot run, so keep the row visible (data from the log only) but never read
  // the child transcript. Otherwise require the child directory/transcript to be
  // created at or after workflow start.
  if (workflowStartedAt === undefined || !Number.isFinite(workflowStartedAt)) {
    return { status: "allow", readable: false };
  }
  const cutoff = workflowStartedAt - WORKFLOW_CHILD_CLOCK_SKEW_MS;

  if (hasValidBirthtime(dirStat) && dirStat.birthtimeMs < cutoff) return { status: "reject" };
  if (dirStat.mtimeMs < cutoff) return { status: "reject" };

  const txPath = resolveSystemPath(childDir, "logs", "transcript.jsonl");
  if (!txPath) return { status: "reject" };

  let txStat;
  try {
    txStat = await lstat(txPath);
  } catch (err) {
    if (isEnoent(err)) return { status: "allow", readable: false };
    return { status: "reject" };
  }
  if (txStat.isSymbolicLink() || !txStat.isFile()) return { status: "reject" };

  let realTxPath: string;
  try {
    realTxPath = await realpath(txPath);
  } catch {
    return { status: "reject" };
  }
  const relTx = path.relative(realChildDir, realTxPath);
  if (!relTx || relTx.startsWith("..") || path.isAbsolute(relTx)) return { status: "reject" };

  if (hasValidBirthtime(txStat) && txStat.birthtimeMs < cutoff) return { status: "reject" };
  if (txStat.mtimeMs < cutoff) return { status: "reject" };

  // The head check reads up to 64 KB; once a transcript passed it for this cutoff its
  // first steps do not change, so skip the read for the same file (inode) afterwards.
  const headKey = `${cutoff}\0${txStat.ino}\0${realTxPath}`;
  if (!passedWorkflowChildHeads.has(headKey)) {
    const headRead = await readBoundedText(realTxPath, MAX_WORKFLOW_CHILD_HEAD_BYTES, false);
    const firstStepAt = headRead ? earliestStepTimestamp(parseTranscriptJsonl(headRead.text)) : undefined;
    if (firstStepAt !== undefined && firstStepAt < cutoff) {
      return { status: "reject" };
    }
    if (firstStepAt !== undefined) {
      passedWorkflowChildHeads.add(headKey);
      if (passedWorkflowChildHeads.size > MAX_PASSED_WORKFLOW_CHILD_HEADS) {
        const oldest = passedWorkflowChildHeads.values().next().value;
        if (oldest !== undefined) passedWorkflowChildHeads.delete(oldest);
      }
    }
  }

  return { status: "allow", readable: true };
}

/**
 * Turns a start time observed only after the workflow was already running into the
 * value passed to validateWorkflowChild, so the total margin becomes
 * WORKFLOW_CHILD_LATE_START_MARGIN_MS instead of WORKFLOW_CHILD_CLOCK_SKEW_MS.
 */
export function lateWorkflowStartedAt(observedAt: number): number {
  return observedAt - (WORKFLOW_CHILD_LATE_START_MARGIN_MS - WORKFLOW_CHILD_CLOCK_SKEW_MS);
}

async function resolveWorkflowStartedAt(rec: BackgroundStepRecord): Promise<number | undefined> {
  if (rec.startedAt !== undefined && Number.isFinite(rec.startedAt)) return rec.startedAt;
  // The run_workflow step has dropped out of the parent transcript window. task-N.log
  // can be created several seconds after the first child folders, so its birthtime only
  // gives a late start. steps/N/output.txt is written when the workflow finishes and is
  // not a start time at all; with no log, children stay visible but unread.
  if (!rec.logPath) return undefined;
  try {
    const info = await stat(rec.logPath);
    if (info.isFile() && hasValidBirthtime(info)) return lateWorkflowStartedAt(info.birthtimeMs);
  } catch {
    // No task log.
  }
  return undefined;
}

async function filterValidatedWorkflowLog(
  brainDir: string,
  sessionId: string,
  parsedLog: ParsedWorkflowLog,
  workflowStartedAt: number | undefined,
  excludeConversationIds?: ReadonlySet<string>,
): Promise<{ parsedLog: ParsedWorkflowLog; readableChildIds: Set<string> }> {
  const decisionByKey = new Map<string, WorkflowChildValidation>();
  const readableChildIds = new Set<string>();
  const validateAgent = async (agent: ParsedWorkflowAgent): Promise<WorkflowChildValidation> => {
    const cacheKey = agent.conversationId ?? `\0noid\0${agent.key}`;
    let decision = decisionByKey.get(cacheKey);
    if (!decision) {
      decision = await validateWorkflowChild(
        brainDir,
        sessionId,
        agent.conversationId,
        workflowStartedAt,
        excludeConversationIds,
      );
      decisionByKey.set(cacheKey, decision);
      if (decision.status === "allow" && decision.readable && agent.conversationId) {
        readableChildIds.add(agent.conversationId);
      }
    }
    return decision;
  };

  const agents: ParsedWorkflowAgent[] = [];
  for (const agent of parsedLog.agents) {
    const decision = await validateAgent(agent);
    if (decision.status === "allow") agents.push(agent);
  }
  const phases: ParsedWorkflowPhase[] = [];
  for (const phase of parsedLog.phases) {
    const phaseAgents: ParsedWorkflowAgent[] = [];
    for (const agent of phase.agents) {
      const decision = await validateAgent(agent);
      if (decision.status === "allow") phaseAgents.push(agent);
    }
    phases.push({ name: phase.name, agents: phaseAgents });
  }

  return {
    parsedLog: { ...parsedLog, phases, agents },
    readableChildIds,
  };
}

type ResolvedDetailTarget =
  | { kind: "subagent"; meta: SubagentMeta; latestParentMessageAt?: number }
  | { kind: "workflow"; record: BackgroundStepRecord }
  | { kind: "workflow_agent"; record: BackgroundStepRecord; agent: ParsedWorkflowAgent; workflowTaskId: string; workflowStatus: TaskStatus; readable: boolean }
  | { kind: "shell"; record: BackgroundStepRecord };

export async function readAntigravityTasks(
  brainDir: string,
  sessionId: string,
  options: ReadAntigravityTasksOptions,
): Promise<AntigravityDiscoveredTasks> {
  const empty: AntigravityDiscoveredTasks = {
    tasks: [],
    subagentRoles: new Set(),
    workflowLabels: new Set(),
    shellCommands: new Set(),
  };
  const sessionDir = resolveSessionDir(brainDir, sessionId);
  if (!sessionDir) return empty;

  const [parentTx, messages, subagentMetas] = await Promise.all([
    readSessionTranscript(brainDir, sessionId, MAX_PARENT_TRANSCRIPT_BYTES),
    readParentMessages(sessionDir),
    readSubagentMetaFiles(sessionDir),
  ]);

  const parentSteps = parentTx?.steps ?? [];
  const plannerBatchBySpawnStep = mapSpawnStepToPlannerBatch(parentSteps);
  const latestMessageBySender = new Map<string, number>();
  for (const msg of messages) {
    const prev = latestMessageBySender.get(msg.sender);
    if (prev === undefined || msg.timestamp > prev) latestMessageBySender.set(msg.sender, msg.timestamp);
  }

  const bgSteps = await discoverBackgroundSteps(sessionDir, sessionId, parentSteps, messages);
  const workflowChildIds = new Set<string>();
  const tasks: EngineTask[] = [];
  const subagentRoles = new Set<string>();
  const workflowLabels = new Set<string>();
  const shellCommands = new Set<string>();

  // 1. Dynamic workflows and background shell commands.
  for (const rec of bgSteps) {
    const [logRead, outputRead] = await Promise.all([
      rec.logPath ? readBoundedText(rec.logPath, rec.kind === "workflow" ? MAX_WORKFLOW_LOG_BYTES : MAX_SHELL_LOG_BYTES, rec.kind === "shell") : Promise.resolve(null),
      rec.outputPath ? readBoundedText(rec.outputPath, MAX_STEP_OUTPUT_BYTES, false) : Promise.resolve(null),
    ]);

    if (rec.kind === "workflow") {
      const fallbackLogText = !logRead
        ? extractEmbeddedWorkflowLogs(outputRead?.text ?? rec.completionMessage?.content ?? rec.transcriptContent ?? "")
        : undefined;
      const parsedLog = logRead
        ? parseWorkflowLog(logRead.text, logRead.truncated, logRead.mtimeMs)
        : fallbackLogText
          ? parseWorkflowLog(fallbackLogText, false, outputRead?.mtimeMs ?? rec.updatedAt)
          : undefined;
      const updatedAt = Math.max(rec.updatedAt, logRead?.mtimeMs ?? 0, outputRead?.mtimeMs ?? 0);
      const workflowStartedAt = await resolveWorkflowStartedAt(rec);
      const validated = parsedLog
        ? await filterValidatedWorkflowLog(brainDir, sessionId, parsedLog, workflowStartedAt, options.excludeConversationIds)
        : undefined;
      const safeParsedLog = validated?.parsedLog;
      const wfStatus = resolveBackgroundStepStatus(rec, outputRead, safeParsedLog, liveSince(options, updatedAt));
      const wfTaskId = antigravityWorkflowTaskId(sessionId, rec.taskKey);
      workflowLabels.add(rec.label.toLowerCase());

      // Enrich workflow child agents with live transcript info (model + currentStep).
      const childTasks: EngineTask[] = [];
      let childRunningCount = 0;
      if (safeParsedLog) {
        for (const agent of safeParsedLog.agents) {
          if (agent.conversationId) workflowChildIds.add(agent.conversationId);
          const childTx = agent.conversationId && validated?.readableChildIds.has(agent.conversationId)
            ? await readSessionTranscript(brainDir, agent.conversationId, MAX_CHILD_TRANSCRIPT_LIST_BYTES)
            : null;
          const summary = childTx ? deriveChildSummary(childTx.steps) : undefined;
          let agentStatus = agent.status;
          if (agentStatus === "running" && wfStatus !== "running") {
            agentStatus = wfStatus === "error" ? "error" : wfStatus === "done" ? "done" : "stopped";
          } else if (agentStatus === "running" && !options.workerLive) {
            agentStatus = "stopped";
          }
          if (agentStatus === "running") childRunningCount++;
          const progress = agentStatus === "done" && agent.resultPreview
            ? agent.resultPreview
            : (summary?.currentStep ?? agent.resultPreview);
          childTasks.push({
            id: antigravityWorkflowAgentTaskId(sessionId, rec.taskKey, agent.key),
            label: agent.role,
            kind: "subagent",
            taskKind: "subagent",
            mode: "background",
            status: agentStatus,
            canStop: false,
            startedAt: summary?.startedAt ?? rec.startedAt,
            updatedAt: Math.max(summary?.updatedAt ?? 0, childTx?.mtimeMs ?? 0, updatedAt),
            ...(progress ? { progress } : {}),
            parentId: wfTaskId,
            owner: "bound",
            role: agent.role,
            ...(agent.typeName ? { typeName: agent.typeName } : {}),
            ...(summary?.model ? { model: summary.model } : {}),
            ...(agent.phase ? { phase: agent.phase } : {}),
            inspectable: Boolean(agent.conversationId),
          });
        }
      }

      const wfSummary = summarizeWorkflowProgress(safeParsedLog, wfStatus);
      // Adjust progress if live child status was updated when parent workflow stopped.
      const fallbackOutput = outputRead?.text ? stripInternalLogUriLines(outputRead.text) : "";
      const progress = wfSummary.progress
        ?? (fallbackOutput ? nonEmptyLine(fallbackOutput, 2000) : undefined);

      tasks.push({
        id: wfTaskId,
        label: rec.label,
        kind: "subagent",
        taskKind: "workflow",
        mode: "background",
        status: wfStatus,
        canStop: false,
        startedAt: rec.startedAt,
        updatedAt,
        ...(progress ? { progress } : {}),
        ...(wfSummary.phase ? { phase: wfSummary.phase } : {}),
        owner: "bound",
        inspectable: true,
      });
      void childRunningCount;
      tasks.push(...childTasks);
      continue;
    }

    // Background shell command (`run_command`).
    const updatedAt = Math.max(rec.updatedAt, logRead?.mtimeMs ?? 0, outputRead?.mtimeMs ?? 0);
    const shellStatus = resolveBackgroundStepStatus(rec, outputRead, undefined, liveSince(options, updatedAt));
    if (rec.commandLine) shellCommands.add(rec.commandLine.toLowerCase());
    shellCommands.add(rec.label.toLowerCase());
    const sanitizedProgressText = stripInternalLogUriLines(logRead?.text || "")
      || stripInternalLogUriLines(outputRead?.text || "");
    const lastLine = sanitizedProgressText
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .pop();

    tasks.push({
      id: antigravityShellTaskId(sessionId, rec.taskKey),
      label: rec.label,
      kind: "shell",
      taskKind: "shell",
      mode: "background",
      status: shellStatus,
      canStop: false,
      startedAt: rec.startedAt,
      updatedAt,
      ...(lastLine ? { progress: cleanSingleLine(lastLine, 2000) } : {}),
      owner: "bound",
      inspectable: true,
    });
  }

  // 2. Parallel subagents (`invoke_subagent`).
  for (const meta of subagentMetas) {
    if (options.excludeConversationIds?.has(meta.conversationId)) continue;
    if (workflowChildIds.has(meta.conversationId)) continue;
    if (options.excludeSwarm && meta.typeName?.toLowerCase() === "swarm") continue;

    const childTx = await readSessionTranscript(brainDir, meta.conversationId, MAX_CHILD_TRANSCRIPT_LIST_BYTES);
    const summary = childTx ? deriveChildSummary(childTx.steps) : {};
    const latestMsgAt = latestMessageBySender.get(meta.conversationId);
    const updatedAt = Math.max(summary.updatedAt ?? 0, latestMsgAt ?? 0, childTx?.mtimeMs ?? 0, meta.mtimeMs);
    const status = resolveSubagentStatus(meta, summary, latestMsgAt, liveSince(options, updatedAt));
    const label = meta.role || meta.typeName || "Subagent";
    if (meta.role) subagentRoles.add(meta.role.toLowerCase());
    const batchStep = meta.spawnStepIndex !== undefined
      ? (plannerBatchBySpawnStep.get(meta.spawnStepIndex) ?? meta.spawnStepIndex)
      : undefined;

    tasks.push({
      id: antigravitySubagentTaskId(sessionId, meta.conversationId),
      label,
      kind: "subagent",
      taskKind: "subagent",
      mode: "background",
      status,
      canStop: false,
      startedAt: summary.startedAt ?? meta.mtimeMs,
      updatedAt,
      ...(summary.currentStep ? { progress: summary.currentStep } : {}),
      owner: "bound",
      ...(meta.role ? { role: meta.role } : {}),
      ...(meta.typeName ? { typeName: meta.typeName } : {}),
      ...(summary.model ? { model: summary.model } : {}),
      ...(batchStep !== undefined ? { groupKey: `batch_${batchStep}` } : {}),
      inspectable: true,
    });
  }

  return { tasks, subagentRoles, workflowLabels, shellCommands };
}

/**
 * Bound combined Antigravity tasks to `limit` (128) while prioritizing active
 * Swarm members, live in-flight tools, running tasks, and keeping workflow
 * parents together with their child agents instead of slicing off the front.
 */
export function boundAntigravityTasks(
  swarmTasks: readonly EngineTask[],
  discoveredTasks: readonly EngineTask[],
  liveToolTasks: readonly EngineTask[],
  limit = 128,
): EngineTask[] {
  const total = swarmTasks.length + discoveredTasks.length + liveToolTasks.length;
  if (total <= limit) return [...swarmTasks, ...discoveredTasks, ...liveToolTasks];

  const keptFront = [...swarmTasks, ...liveToolTasks].slice(0, limit);
  const remaining = Math.max(0, limit - keptFront.length);
  if (remaining === 0 || discoveredTasks.length === 0) return keptFront;

  const workflowIds = new Set(
    discoveredTasks.filter((task) => task.taskKind === "workflow").map((task) => task.id),
  );
  const childrenByWorkflow = new Map<string, Array<{ idx: number; task: EngineTask }>>();
  for (let i = 0; i < discoveredTasks.length; i++) {
    const task = discoveredTasks[i]!;
    if (task.parentId && workflowIds.has(task.parentId)) {
      let list = childrenByWorkflow.get(task.parentId);
      if (!list) {
        list = [];
        childrenByWorkflow.set(task.parentId, list);
      }
      list.push({ idx: i, task });
    }
  }

  type Unit = {
    parentIdx: number;
    parent: EngineTask;
    children: Array<{ idx: number; task: EngineTask }>;
    running: boolean;
    sortTs: number;
  };
  const units: Unit[] = [];
  for (let i = 0; i < discoveredTasks.length; i++) {
    const task = discoveredTasks[i]!;
    if (task.parentId && workflowIds.has(task.parentId)) continue;
    const children = task.taskKind === "workflow" ? (childrenByWorkflow.get(task.id) ?? []) : [];
    const running = task.status === "running" || children.some((c) => c.task.status === "running");
    let sortTs = task.updatedAt;
    for (const c of children) if (c.task.updatedAt > sortTs) sortTs = c.task.updatedAt;
    units.push({ parentIdx: i, parent: task, children, running, sortTs });
  }

  // Running units first (most recently updated first), then historical units by recency.
  units.sort((a, b) => Number(b.running) - Number(a.running) || b.sortTs - a.sortTs || b.parentIdx - a.parentIdx);

  const selectedIndices = new Set<number>();
  let budget = remaining;
  for (const unit of units) {
    if (budget <= 0) break;
    const unitSize = 1 + unit.children.length;
    if (unitSize <= budget) {
      selectedIndices.add(unit.parentIdx);
      for (const c of unit.children) selectedIndices.add(c.idx);
      budget -= unitSize;
    } else if (unit.children.length > 0 && budget >= 1) {
      // Keep the workflow parent and prioritize its running / most recent children.
      selectedIndices.add(unit.parentIdx);
      budget -= 1;
      const prioritizedChildren = [...unit.children].sort(
        (a, b) => Number(b.task.status === "running") - Number(a.task.status === "running")
          || b.task.updatedAt - a.task.updatedAt
          || b.idx - a.idx,
      );
      for (const c of prioritizedChildren) {
        if (budget <= 0) break;
        selectedIndices.add(c.idx);
        budget -= 1;
      }
    }
  }

  const selectedDiscovered = discoveredTasks.filter((_, idx) => selectedIndices.has(idx));
  return [...swarmTasks.slice(0, limit), ...selectedDiscovered, ...liveToolTasks].slice(0, limit);
}

export async function readAntigravityTaskDetail(
  brainDir: string,
  sessionId: string,
  taskId: string,
  options: ReadAntigravityTasksOptions,
): Promise<EngineTaskDetail | null> {
  if (!taskId || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) return null;
  const sessionDir = resolveSessionDir(brainDir, sessionId);
  if (!sessionDir) return null;

  const [parentTx, messages, subagentMetas] = await Promise.all([
    readSessionTranscript(brainDir, sessionId, MAX_PARENT_TRANSCRIPT_BYTES),
    readParentMessages(sessionDir),
    readSubagentMetaFiles(sessionDir),
  ]);
  const parentSteps = parentTx?.steps ?? [];
  const latestMessageBySender = new Map<string, number>();
  for (const msg of messages) {
    const prev = latestMessageBySender.get(msg.sender);
    if (prev === undefined || msg.timestamp > prev) latestMessageBySender.set(msg.sender, msg.timestamp);
  }
  const bgSteps = await discoverBackgroundSteps(sessionDir, sessionId, parentSteps, messages);

  let target: ResolvedDetailTarget | null = null;

  for (const meta of subagentMetas) {
    if (options.excludeConversationIds?.has(meta.conversationId)) continue;
    if (antigravitySubagentTaskId(sessionId, meta.conversationId) === taskId) {
      target = { kind: "subagent", meta, latestParentMessageAt: latestMessageBySender.get(meta.conversationId) };
      break;
    }
  }

  if (!target) {
    for (const rec of bgSteps) {
      if (rec.kind === "workflow") {
        const wfTaskId = antigravityWorkflowTaskId(sessionId, rec.taskKey);
        if (wfTaskId === taskId) {
          target = { kind: "workflow", record: rec };
          break;
        }
        const logRead = rec.logPath ? await readBoundedText(rec.logPath, MAX_WORKFLOW_LOG_BYTES, false) : null;
        const outputReadForMatch = !logRead && rec.outputPath ? await readBoundedText(rec.outputPath, MAX_STEP_OUTPUT_BYTES, false) : null;
        const fallbackLogText = !logRead
          ? extractEmbeddedWorkflowLogs(outputReadForMatch?.text ?? rec.completionMessage?.content ?? rec.transcriptContent ?? "")
          : undefined;
        const parsedLog = logRead
          ? parseWorkflowLog(logRead.text, logRead.truncated, logRead.mtimeMs)
          : fallbackLogText
            ? parseWorkflowLog(fallbackLogText, false, outputReadForMatch?.mtimeMs ?? rec.updatedAt)
            : undefined;
        if (parsedLog) {
          const matchedAgent = parsedLog.agents.find((agent) => antigravityWorkflowAgentTaskId(sessionId, rec.taskKey, agent.key) === taskId);
          if (matchedAgent) {
            const workflowStartedAt = await resolveWorkflowStartedAt(rec);
            const validation = await validateWorkflowChild(
              brainDir,
              sessionId,
              matchedAgent.conversationId,
              workflowStartedAt,
              options.excludeConversationIds,
            );
            if (validation.status !== "allow") {
              break;
            }
            const outputRead = outputReadForMatch ?? (rec.outputPath ? await readBoundedText(rec.outputPath, MAX_STEP_OUTPUT_BYTES, false) : null);
            const wfUpdatedAt = Math.max(rec.updatedAt, logRead?.mtimeMs ?? 0, outputRead?.mtimeMs ?? 0);
            const wfStatus = resolveBackgroundStepStatus(rec, outputRead, parsedLog, liveSince(options, wfUpdatedAt));
            target = {
              kind: "workflow_agent",
              record: rec,
              agent: matchedAgent,
              workflowTaskId: wfTaskId,
              workflowStatus: wfStatus,
              readable: validation.readable,
            };
            break;
          }
        }
      } else if (antigravityShellTaskId(sessionId, rec.taskKey) === taskId) {
        target = { kind: "shell", record: rec };
        break;
      }
    }
  }

  if (!target) return null;

  if (target.kind === "subagent") {
    const childTx = await readSessionTranscript(brainDir, target.meta.conversationId, MAX_CHILD_TRANSCRIPT_DETAIL_BYTES);
    const steps = childTx?.steps ?? [];
    const summary = deriveChildSummary(steps);
    const updatedAt = Math.max(summary.updatedAt ?? 0, target.latestParentMessageAt ?? 0, childTx?.mtimeMs ?? 0, target.meta.mtimeMs);
    const status = resolveSubagentStatus(target.meta, summary, target.latestParentMessageAt, liveSince(options, updatedAt));
    const entries = buildTranscriptEntries(steps);
    return {
      id: taskId,
      label: target.meta.role || target.meta.typeName || "Subagent",
      kind: "subagent",
      status,
      ...(target.meta.role ? { role: target.meta.role } : {}),
      ...(target.meta.typeName ? { typeName: target.meta.typeName } : {}),
      ...(summary.model ? { model: summary.model } : {}),
      ...(summary.currentStep ? { currentStep: summary.currentStep } : {}),
      ...(summary.output ? { output: summary.output } : {}),
      startedAt: summary.startedAt ?? target.meta.mtimeMs,
      updatedAt,
      ...(childTx?.truncated ? { truncated: true } : {}),
      ...(summary.usage ? { usage: summary.usage } : {}),
      entries,
    };
  }

  if (target.kind === "workflow_agent") {
    const childTx = target.readable && target.agent.conversationId
      ? await readSessionTranscript(brainDir, target.agent.conversationId, MAX_CHILD_TRANSCRIPT_DETAIL_BYTES)
      : null;
    const steps = childTx?.steps ?? [];
    const summary = deriveChildSummary(steps);
    let status = target.agent.status;
    if (status === "running" && target.workflowStatus !== "running") {
      status = target.workflowStatus === "error" ? "error" : target.workflowStatus === "done" ? "done" : "stopped";
    } else if (status === "running" && !options.workerLive) {
      status = "stopped";
    }
    const entries = buildTranscriptEntries(steps);
    const output = target.agent.resultPreview ? cleanMultiline(target.agent.resultPreview, MAX_DETAIL_OUTPUT_CHARS) : undefined;
    return {
      id: taskId,
      label: target.agent.role,
      kind: "subagent",
      status,
      role: target.agent.role,
      ...(target.agent.typeName ? { typeName: target.agent.typeName } : {}),
      ...(summary.model ? { model: summary.model } : {}),
      ...(target.agent.phase ? { phase: target.agent.phase } : {}),
      parentId: target.workflowTaskId,
      ...(summary.currentStep ? { currentStep: summary.currentStep } : {}),
      startedAt: summary.startedAt ?? target.record.startedAt,
      updatedAt: Math.max(summary.updatedAt ?? 0, childTx?.mtimeMs ?? 0, target.record.updatedAt),
      ...(output ? { output } : {}),
      ...(childTx?.truncated ? { truncated: true } : {}),
      ...(summary.usage ? { usage: summary.usage } : {}),
      entries,
    };
  }

  if (target.kind === "workflow") {
    const rec = target.record;
    const [logRead, outputRead] = await Promise.all([
      rec.logPath ? readBoundedText(rec.logPath, MAX_WORKFLOW_LOG_BYTES, false) : Promise.resolve(null),
      rec.outputPath ? readBoundedText(rec.outputPath, MAX_STEP_OUTPUT_BYTES, false) : Promise.resolve(null),
    ]);
    const fallbackLogText = !logRead
      ? extractEmbeddedWorkflowLogs(outputRead?.text ?? rec.completionMessage?.content ?? rec.transcriptContent ?? "")
      : undefined;
    const parsedLog = logRead
      ? parseWorkflowLog(logRead.text, logRead.truncated, logRead.mtimeMs)
      : fallbackLogText
        ? parseWorkflowLog(fallbackLogText, false, outputRead?.mtimeMs ?? rec.updatedAt)
        : undefined;
    const updatedAt = Math.max(rec.updatedAt, logRead?.mtimeMs ?? 0, outputRead?.mtimeMs ?? 0);
    const workflowStartedAt = await resolveWorkflowStartedAt(rec);
    const validated = parsedLog
      ? await filterValidatedWorkflowLog(brainDir, sessionId, parsedLog, workflowStartedAt, options.excludeConversationIds)
      : undefined;
    const safeParsedLog = validated?.parsedLog;
    const wfStatus = resolveBackgroundStepStatus(rec, outputRead, safeParsedLog, liveSince(options, updatedAt));
    const wfSummary = summarizeWorkflowProgress(safeParsedLog, wfStatus);
    const phases: EngineTaskDetailWorkflowPhase[] = [];

    if (safeParsedLog) {
      for (let pi = 0; pi < safeParsedLog.phases.length && phases.length < 32; pi++) {
        const phase = safeParsedLog.phases[pi]!;
        const detailAgents: EngineTaskDetailWorkflowAgent[] = [];
        for (const agent of phase.agents.slice(0, 64)) {
          const childTx = agent.conversationId && validated?.readableChildIds.has(agent.conversationId)
            ? await readSessionTranscript(brainDir, agent.conversationId, MAX_CHILD_TRANSCRIPT_LIST_BYTES)
            : null;
          const summary = childTx ? deriveChildSummary(childTx.steps) : undefined;
          let agentStatus = agent.status;
          if (agentStatus === "running" && wfStatus !== "running") {
            agentStatus = wfStatus === "error" ? "error" : wfStatus === "done" ? "done" : "stopped";
          } else if (agentStatus === "running" && !options.workerLive) {
            agentStatus = "stopped";
          }
          detailAgents.push({
            taskId: antigravityWorkflowAgentTaskId(sessionId, rec.taskKey, agent.key),
            label: agent.role,
            role: agent.role,
            ...(agent.typeName ? { typeName: agent.typeName } : {}),
            ...(summary?.model ? { model: summary.model } : {}),
            status: agentStatus,
            ...(summary?.currentStep ? { currentStep: summary.currentStep } : {}),
            ...(agent.resultPreview ? { resultPreview: agent.resultPreview } : {}),
            inspectable: Boolean(agent.conversationId),
          });
        }
        phases.push({
          name: phase.name,
          status: derivePhaseStatus(detailAgents, wfStatus, pi === safeParsedLog.phases.length - 1),
          agents: detailAgents,
        });
      }
    }

    const rawOutputCandidate = safeParsedLog?.output
      ?? (outputRead?.text ? stripInternalLogUriLines(outputRead.text) : undefined)
      ?? (rec.completionMessage?.content ? stripInternalLogUriLines(rec.completionMessage.content) : undefined);
    const outputText = rawOutputCandidate ? cleanMultiline(rawOutputCandidate, MAX_DETAIL_OUTPUT_CHARS) : undefined;

    return {
      id: taskId,
      label: rec.label,
      kind: "workflow",
      status: wfStatus,
      ...(wfSummary.phase ? { phase: wfSummary.phase } : {}),
      ...(wfSummary.progress ? { currentStep: wfSummary.progress.slice(0, 500) } : {}),
      startedAt: rec.startedAt,
      updatedAt,
      ...(rec.script ? { script: cleanMultiline(rec.script, MAX_DETAIL_SCRIPT_CHARS) } : {}),
      ...(safeParsedLog?.logs ? { logs: safeParsedLog.logs } : {}),
      ...(outputText ? { output: outputText } : {}),
      ...(logRead?.truncated || outputRead?.truncated ? { truncated: true } : {}),
      ...(phases.length > 0 ? { phases } : {}),
    };
  }

  // Background shell task (`run_command`).
  const rec = target.record;
  const [logRead, outputRead] = await Promise.all([
    rec.logPath ? readBoundedText(rec.logPath, MAX_SHELL_LOG_BYTES, true) : Promise.resolve(null),
    rec.outputPath ? readBoundedText(rec.outputPath, MAX_STEP_OUTPUT_BYTES, true) : Promise.resolve(null),
  ]);
  const outputHeadRead = outputRead?.truncated && rec.outputPath
    ? await readBoundedText(rec.outputPath, 4096, false)
    : null;
  const updatedAt = Math.max(rec.updatedAt, logRead?.mtimeMs ?? 0, outputRead?.mtimeMs ?? 0);
  const shellStatus = resolveBackgroundStepStatus(rec, outputHeadRead ?? outputRead, undefined, liveSince(options, updatedAt));
  const logsTail = logRead?.text ? cleanMultilineTail(stripInternalLogUriLines(logRead.text), MAX_DETAIL_LOGS_CHARS) : undefined;
  const outputRaw = stripInternalLogUriLines(outputRead?.text || rec.completionMessage?.content || "");
  const outputTail = outputRaw ? cleanMultilineTail(outputRaw, MAX_DETAIL_OUTPUT_CHARS) : undefined;

  return {
    id: taskId,
    label: rec.label,
    kind: "shell",
    status: shellStatus,
    startedAt: rec.startedAt,
    updatedAt,
    ...(rec.commandLine ? { commandLine: rec.commandLine } : {}),
    ...(logsTail?.text ? { logs: logsTail.text } : {}),
    ...(outputTail?.text ? { output: outputTail.text } : {}),
    ...(logRead?.truncated || outputRead?.truncated || logsTail?.truncated || outputTail?.truncated ? { truncated: true } : {}),
  };
}
