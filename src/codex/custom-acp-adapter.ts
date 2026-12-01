import { spawn, type ChildProcess } from "node:child_process";
import type { CustomAgentCapabilities } from "../client-protocol/custom-agents.js";
import { parseAcpInitializeCapabilities } from "../runtime/custom-acp-agents.js";
import { resolveEngineExecutable } from "../runtime/engine-process.js";
import { readValidatedConfigFile } from "../state/instance-config.js";
import { resolveApprovalModeForEngine, type ApprovalMode } from "../state/approval-mode.js";
import { killProcessTree } from "./process-tree.js";
import { prependPrivateTurnInstructions } from "./turn-instructions.js";
import {
  EngineTurnCancelledError,
  type CodexAdapter,
  type CodexAdapterResponse,
  type CodexSessionHandle,
  type CodexUserMessageInput,
  type EngineApprovalDecision,
  type EngineApprovalRequest,
  type EngineStreamEvent,
} from "./adapter.js";
import { ENGINE_DEFAULT_TURN_TIMEOUT_MS } from "./engine-timeouts.js";

export type CustomAcpAgentRuntimeSpec = {
  id: string;
  name: string;
  executable: string;
  args: string[];
  cwd?: string;
  capabilities?: CustomAgentCapabilities | null;
};

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type ActiveTurn = {
  acpSessionId: string;
  text: string;
  onProgress?: (partialText: string) => void;
  onEngineEvent?: (event: EngineStreamEvent) => void | Promise<void>;
  onApprovalRequest?: (request: EngineApprovalRequest) => Promise<EngineApprovalDecision>;
  approvalMode: ApprovalMode;
  abortSignal?: AbortSignal;
};

/**
 * Host-local generic ACP stdio adapter (#339).
 * Speaks JSON-RPC 2.0 NDJSON over stdio (`initialize`, `session/new`,
 * `session/load`, `session/prompt`, `session/update`, `session/cancel`,
 * `session/request_permission`) without requiring a built-in engine adapter.
 */
export class CustomAcpAdapter implements CodexAdapter {
  private child: ChildProcess | null = null;
  private stdoutBuf = "";
  private stderrTail = "";
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private initialized: Promise<CustomAgentCapabilities> | null = null;
  private liveCapabilities: CustomAgentCapabilities | null = null;
  private readonly liveSessions = new Map<string, string>();
  private readonly appliedSessionModels = new Map<string, string>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private destroyed = false;

  constructor(
    private readonly agent: CustomAcpAgentRuntimeSpec,
    private readonly options: {
      childEnv?: NodeJS.ProcessEnv;
      configPath?: string;
      workspacePath?: string;
      turnTimeoutMs?: number;
      model?: string;
    } = {},
  ) {
    this.liveCapabilities = agent.capabilities ?? null;
  }

  async createSession(chatId: number): Promise<CodexSessionHandle> {
    return { sessionId: `tarobot-${chatId}` };
  }

  private resolveEnv(): NodeJS.ProcessEnv {
    return this.options.childEnv ?? process.env;
  }

  private async loadApprovalMode(): Promise<ApprovalMode> {
    if (!this.options.configPath) return "normal";
    try {
      const cfg = await readValidatedConfigFile(this.options.configPath, { forExecution: true });
      return resolveApprovalModeForEngine("custom-acp", cfg.approvalMode);
    } catch {
      return "normal";
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const child = this.child;
    if (!child || !child.stdin || child.killed) {
      throw new Error(`Custom ACP agent "${this.agent.name}" is not running.`);
    }
    child.stdin.write(JSON.stringify(payload) + "\n");
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== null && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingRpcs.delete(id);
          reject(new Error(`Custom ACP agent "${this.agent.name}" timed out on ${method}.`));
        }, timeoutMs);
        timer.unref();
      }
      this.pendingRpcs.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private failAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRpcs) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingRpcs.delete(id);
    }
  }

  private resetProcess(): void {
    this.child = null;
    this.initialized = null;
    this.liveCapabilities = null;
    this.stdoutBuf = "";
    this.liveSessions.clear();
    this.appliedSessionModels.clear();
    this.activeTurns.clear();
  }

  private async ensureReady(cwd: string): Promise<CustomAgentCapabilities> {
    if (this.destroyed) throw new Error("Custom ACP adapter has been closed.");
    if (this.initialized && this.child && !this.child.killed && this.child.exitCode === null) {
      return this.initialized;
    }

    const env = this.resolveEnv();
    const resolved = resolveEngineExecutable(this.agent.executable, env);
    if (!resolved) {
      throw new Error(`Custom ACP agent "${this.agent.name}" executable not found: ${this.agent.executable}`);
    }
    const spawnCwd = this.agent.cwd || cwd || this.options.workspacePath || process.cwd();
    const child = spawn(resolved, this.agent.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env,
      cwd: spawnCwd,
      windowsHide: true,
    });
    this.child = child;
    this.stdoutBuf = "";
    this.stderrTail = "";

    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-2048);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.handleStdout(String(chunk));
    });
    child.once("error", (error) => {
      const err = new Error(`Custom ACP agent "${this.agent.name}" failed to start: ${error.message}`);
      this.failAllPending(err);
      if (this.child === child) this.resetProcess();
    });
    child.once("close", (code, signal) => {
      const tail = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-240)})` : "";
      const err = new Error(`Custom ACP agent "${this.agent.name}" exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail}`);
      this.failAllPending(err);
      if (this.child === child) this.resetProcess();
    });

    this.initialized = this.sendRpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "tarobird", version: "1.7.0" },
    }, 15_000).then((res) => {
      if (!res || typeof res !== "object") {
        throw new Error(`Custom ACP agent "${this.agent.name}" returned an invalid initialize response.`);
      }
      const caps = parseAcpInitializeCapabilities(res as Record<string, unknown>);
      if (!caps) {
        throw new Error(`Custom ACP agent "${this.agent.name}" returned an unsupported ACP protocolVersion.`);
      }
      this.liveCapabilities = caps;
      return caps;
    }).catch((error) => {
      if (this.child === child) this.resetProcess();
      if (child.pid) void killProcessTree(child.pid, { graceMs: 150 }).catch(() => undefined);
      throw error;
    });

    return this.initialized;
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let nl = this.stdoutBuf.indexOf("\n");
    while (nl !== -1) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      nl = this.stdoutBuf.indexOf("\n");
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        msg = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      // Response to one of our outgoing RPC calls
      if (typeof msg.id === "number" && !("method" in msg)) {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending) continue;
        this.pendingRpcs.delete(msg.id);
        if (pending.timer) clearTimeout(pending.timer);
        if (msg.error && typeof msg.error === "object") {
          const errMsg = typeof (msg.error as Record<string, unknown>).message === "string"
            ? String((msg.error as Record<string, unknown>).message)
            : "ACP JSON-RPC error";
          pending.reject(new Error(errMsg));
        } else {
          pending.resolve(msg.result);
        }
        continue;
      }

      // Inbound server-initiated request (e.g. session/request_permission)
      if ("id" in msg && typeof msg.method === "string") {
        void this.handleInboundRequest(msg.id as string | number, msg.method, (msg.params ?? {}) as Record<string, unknown>);
        continue;
      }

      // Notification (e.g. session/update)
      if (typeof msg.method === "string") {
        this.handleNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>);
      }
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const turn = this.activeTurns.get(sessionId);
    if (!turn) return;
    const update = (params.update && typeof params.update === "object" ? params.update : {}) as Record<string, unknown>;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    const extractText = (): string => {
      if (typeof update.text === "string") return update.text;
      const content = update.content;
      if (content && typeof content === "object" && typeof (content as Record<string, unknown>).text === "string") {
        return String((content as Record<string, unknown>).text);
      }
      if (Array.isArray(content)) {
        return content
          .map((block) => (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string"
            ? String((block as Record<string, unknown>).text)
            : ""))
          .join("");
      }
      return "";
    };

    if (kind === "agent_message_chunk") {
      const delta = extractText();
      if (delta) {
        turn.text += delta;
        turn.onProgress?.(turn.text);
        void turn.onEngineEvent?.({ type: "assistant_text", text: delta, sessionId });
      }
    } else if (kind === "agent_thought_chunk") {
      const thought = extractText();
      if (thought) {
        void turn.onEngineEvent?.({ type: "thinking", text: thought, sessionId });
      }
    } else if (kind === "tool_call") {
      const toolName = typeof update.title === "string" && update.title.trim()
        ? update.title.trim()
        : typeof update.toolCallId === "string" ? update.toolCallId : "tool";
      void turn.onEngineEvent?.({
        type: "tool_use",
        toolName,
        toolInput: update.rawInput ?? update.locations ?? {},
        toolUseId: typeof update.toolCallId === "string" ? update.toolCallId : undefined,
        sessionId,
      });
    } else if (kind === "tool_call_update") {
      const status = typeof update.status === "string" ? update.status : "";
      if (status === "completed" || status === "failed") {
        const output = typeof update.rawOutput === "string"
          ? update.rawOutput
          : update.rawOutput !== undefined
            ? JSON.stringify(update.rawOutput)
            : extractText();
        void turn.onEngineEvent?.({
          type: "tool_result",
          toolName: typeof update.title === "string" ? update.title : "tool",
          toolUseId: typeof update.toolCallId === "string" ? update.toolCallId : undefined,
          output: output || status,
          isError: status === "failed",
          sessionId,
        });
      }
    }
  }

  private async handleInboundRequest(id: string | number, method: string, params: Record<string, unknown>): Promise<void> {
    if (method !== "session/request_permission") {
      try {
        this.sendRaw({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported client method: ${method}` } });
      } catch {}
      return;
    }

    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const turn = this.activeTurns.get(sessionId);
    const options = Array.isArray(params.options)
      ? params.options.filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
      : [];
    const pickOption = (kinds: string[]) =>
      options.find((opt) => typeof opt.kind === "string" && kinds.includes(opt.kind))?.optionId;
    const allowOnce = pickOption(["allow_once", "allow_always"]) ?? options[0]?.optionId;
    const allowAlways = pickOption(["allow_always", "allow_once"]) ?? allowOnce;
    const rejectOnce = pickOption(["reject_once", "reject_always"]);

    let outcome: Record<string, unknown>;
    if (!turn) {
      outcome = rejectOnce ? { outcome: "selected", optionId: rejectOnce } : { outcome: "cancelled" };
    } else if (turn.approvalMode === "bypass" && allowOnce) {
      outcome = { outcome: "selected", optionId: allowOnce };
    } else if (turn.onApprovalRequest) {
      const toolCall = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
      const toolName = typeof toolCall.title === "string" && toolCall.title.trim()
        ? toolCall.title.trim()
        : typeof toolCall.kind === "string" ? toolCall.kind : this.agent.name;
      try {
        const decision = await turn.onApprovalRequest({
          engine: "custom-acp",
          toolName,
          toolInput: toolCall.rawInput ?? toolCall,
          sessionId,
          abortSignal: turn.abortSignal,
        });
        if (decision.behavior === "allow" && (decision.scope === "session" ? allowAlways : allowOnce)) {
          outcome = { outcome: "selected", optionId: decision.scope === "session" ? allowAlways : allowOnce };
        } else {
          outcome = rejectOnce ? { outcome: "selected", optionId: rejectOnce } : { outcome: "cancelled" };
        }
      } catch {
        outcome = { outcome: "cancelled" };
      }
    } else {
      // Fail closed when normal mode has no interactive owner approval handler.
      outcome = rejectOnce ? { outcome: "selected", optionId: rejectOnce } : { outcome: "cancelled" };
    }

    try {
      this.sendRaw({ jsonrpc: "2.0", id, result: { outcome } });
    } catch {}
  }

  private async resolveAcpSession(sessionId: string, cwd: string, caps: CustomAgentCapabilities): Promise<string> {
    const existing = this.liveSessions.get(sessionId);
    if (existing) return existing;

    const isPlaceholder = !sessionId || sessionId.startsWith("tarobot-") || sessionId.startsWith("telegram-");
    if (!isPlaceholder && caps.loadSession) {
      try {
        await this.sendRpc("session/load", { sessionId, cwd, mcpServers: [] }, 15_000);
        this.liveSessions.set(sessionId, sessionId);
        return sessionId;
      } catch {
        // Fall back to starting a fresh session if the old session is no longer available.
      }
    }

    const created = await this.sendRpc("session/new", { cwd, mcpServers: [] }, 15_000) as Record<string, unknown> | undefined;
    const acpSessionId = created && typeof created.sessionId === "string" && created.sessionId.trim()
      ? created.sessionId.trim()
      : "";
    if (!acpSessionId) {
      throw new Error(`Custom ACP agent "${this.agent.name}" did not return a sessionId from session/new.`);
    }
    this.liveSessions.set(sessionId, acpSessionId);
    this.liveSessions.set(acpSessionId, acpSessionId);
    return acpSessionId;
  }

  async sendUserMessage(sessionId: string, input: CodexUserMessageInput): Promise<CodexAdapterResponse> {
    const cwd = input.workspaceOverride || this.options.workspacePath || this.agent.cwd || process.cwd();
    const caps = await this.ensureReady(cwd);
    const approvalMode = await this.loadApprovalMode();
    const acpSessionId = await this.resolveAcpSession(sessionId, cwd, caps);
    const desiredModel = (this.options.model ?? "").trim();
    if (desiredModel && caps.modelSelection && this.appliedSessionModels.get(acpSessionId) !== desiredModel) {
      await this.sendRpc("session/set_model", { sessionId: acpSessionId, modelId: desiredModel }, 15_000);
      this.appliedSessionModels.set(acpSessionId, desiredModel);
    }
    await input.onEngineEvent?.({ type: "session", sessionId: acpSessionId });

    const parts: string[] = [];
    if (input.instructions) {
      parts.push(`[System Instructions]\n${input.instructions}\n[End Instructions]`);
    }
    parts.push(prependPrivateTurnInstructions(input.text, input.turnInstructions));
    for (const file of input.files) {
      parts.push(`Attachment: ${file}`);
    }
    const promptText = parts.join("\n");

    const turn: ActiveTurn = {
      acpSessionId,
      text: "",
      onProgress: input.onProgress,
      onEngineEvent: input.onEngineEvent,
      onApprovalRequest: input.onApprovalRequest,
      approvalMode,
      abortSignal: input.abortSignal,
    };
    this.activeTurns.set(acpSessionId, turn);

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try {
        this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSessionId } });
      } catch {}
    };
    if (input.abortSignal) {
      if (input.abortSignal.aborted) {
        this.activeTurns.delete(acpSessionId);
        throw new EngineTurnCancelledError("Turn cancelled before prompt dispatch.");
      }
      input.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const timeoutMs = input.disableRuntimeTimeout ? null : (this.options.turnTimeoutMs ?? ENGINE_DEFAULT_TURN_TIMEOUT_MS);
      const response = await this.sendRpc("session/prompt", {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: promptText }],
      }, timeoutMs) as Record<string, unknown> | undefined;

      if (aborted || response?.stopReason === "cancelled") {
        throw new EngineTurnCancelledError("Custom ACP turn cancelled.");
      }
      const fallbackText = response && typeof response.text === "string" ? response.text : "";
      const finalText = (turn.text || fallbackText).trim() || `Session ${acpSessionId} completed.`;
      return {
        text: finalText,
        sessionId: acpSessionId !== sessionId ? acpSessionId : undefined,
      };
    } finally {
      input.abortSignal?.removeEventListener("abort", onAbort);
      if (this.activeTurns.get(acpSessionId) === turn) {
        this.activeTurns.delete(acpSessionId);
      }
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    const child = this.child;
    this.failAllPending(new Error("Custom ACP adapter destroyed."));
    this.resetProcess();
    if (child?.pid) {
      await killProcessTree(child.pid, { graceMs: 150 }).catch(() => undefined);
    } else {
      try { child?.kill(); } catch {}
    }
  }
}
