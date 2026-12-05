import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AntigravityAcpAdapter,
  type AgyAcpChildProcess,
  type SpawnAgyAcp,
} from "../src/codex/antigravity-acp-adapter.js";
import {
  ProcessAntigravityAdapter,
  type SpawnAntigravity,
} from "../src/codex/antigravity-adapter.js";
import { classifyCoreTurnTermination } from "../src/core/message-handler.js";
import { renderRuntimeTimeoutMessage } from "../src/runtime/runtime-timeout-message.js";

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

class FakeReadable extends EventEmitter {
  emitData(chunk: string): void { this.emit("data", chunk); }
  end(): void { this.emit("end"); }
}

class FakeWritable extends EventEmitter {
  ended = false;
  readonly writes: string[] = [];
  constructor(private readonly onWrite?: (chunk: string) => void, private readonly onEnd?: () => void) { super(); }
  write(chunk: string | Uint8Array, callback?: (error?: Error | null) => void): boolean {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    this.writes.push(text);
    this.onWrite?.(text);
    callback?.(null);
    return true;
  }
  end(chunkOrCb?: string | Uint8Array | (() => void), cb?: () => void): void {
    if (typeof chunkOrCb === "string" || chunkOrCb instanceof Uint8Array) this.write(chunkOrCb);
    this.ended = true;
    this.onEnd?.();
    (typeof chunkOrCb === "function" ? chunkOrCb : cb)?.();
  }
  destroy(): void {}
}

class FakeAcpServer {
  readonly prompts: JsonRpcMessage[] = [];
  readonly pendingPrompts = new Map<number | string, JsonRpcMessage>();
  readonly clientResponses = new Map<number | string, JsonRpcMessage>();
  readonly notifications: JsonRpcMessage[] = [];
  private buffer = "";
  private nextReqId = 1;

  constructor(private readonly stdout: FakeReadable, public readonly sessionId: string) {}

  receive(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) this.handle(JSON.parse(line) as JsonRpcMessage);
  }

  sendRaw(line: string): void { this.stdout.emitData(line); }

  send(msg: JsonRpcMessage): void { this.stdout.emitData(`${JSON.stringify(msg)}\n`); }

  sendUpdate(update: Record<string, unknown>, sessionId = this.sessionId): void {
    this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  text(text: string): void {
    this.sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  }

  requestPermission(toolCallId = "call_perm", toolInput: Record<string, unknown> = { CommandLine: "echo hi" }): string {
    const id = String(this.nextReqId++);
    this.send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId: this.sessionId,
        toolCall: { sessionUpdate: "tool_call", toolCallId, name: "run_command", kind: "execute", title: "run_command", status: "pending", rawInput: toolInput },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return id;
  }

  respondPrompt(stopReason = "end_turn"): void {
    const entry = [...this.pendingPrompts.entries()].at(-1);
    if (!entry) throw new Error("no pending prompt");
    this.pendingPrompts.delete(entry[0]);
    this.send({ jsonrpc: "2.0", id: entry[0], result: { stopReason } });
  }

  private handle(msg: JsonRpcMessage): void {
    if (msg.id !== undefined && msg.method === undefined) {
      this.clientResponses.set(msg.id, msg);
      return;
    }
    if (msg.id === undefined) {
      this.notifications.push(msg);
      if (msg.method === "session/cancel") {
        for (const [id] of [...this.pendingPrompts]) {
          this.pendingPrompts.delete(id);
          this.send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
        }
      }
      return;
    }
    if (msg.method === "initialize") {
      this.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } });
      return;
    }
    if (msg.method === "session/new") {
      this.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: this.sessionId, configOptions: [], modes: { currentModeId: "default" } } });
      return;
    }
    if (msg.method === "session/resume") {
      this.send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [], modes: { currentModeId: "default" } } });
      return;
    }
    if (msg.method === "session/close") {
      this.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "session/prompt") {
      this.prompts.push(msg);
      this.pendingPrompts.set(msg.id, msg);
    }
  }
}

class FakeAcpChild extends EventEmitter implements AgyAcpChildProcess {
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  readonly stdin: FakeWritable;
  readonly server: FakeAcpServer;
  constructor(public readonly pid: number, sessionId: string) {
    super();
    this.server = new FakeAcpServer(this.stdout, sessionId);
    this.stdin = new FakeWritable((chunk) => this.server.receive(chunk));
  }
  close(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

class FakeProcessChild extends EventEmitter {
  readonly pid = 12345;
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  readonly stdin = new FakeWritable();
  close(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

const jsonLine = (v: unknown) => `${JSON.stringify(v)}\n`;
const SESSION_1 = "11111111-1111-4111-8111-111111111111";
const SESSION_2 = "22222222-2222-4222-8222-222222222222";

const tempDirs: string[] = [];
const adapters: Array<{ destroy(): Promise<void> }> = [];

async function makeTempConfig(approvalMode = "bypass"): Promise<{ dir: string; configPath: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-policy-"));
  tempDirs.push(dir);
  const configPath = path.join(dir, "config.json");
  await writeFile(configPath, JSON.stringify({ engine: "antigravity", approvalMode }));
  return { dir, configPath };
}

const FAKE_TIMERS: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
};

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  // Worker startup uses real filesystem I/O while the adapter clock is faked.
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

afterEach(async () => {
  vi.useRealTimers();
  for (const adapter of adapters.splice(0)) await adapter.destroy();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("Antigravity ACP default runtime policy (#371)", () => {
  it("keeps an active ordinary turn with verifiable progress running past 6 hours under default safeguards and completes in the same session", async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { dir, configPath } = await makeTempConfig();
    const children: FakeAcpChild[] = [];
    const kills: number[] = [];
    const spawnFn: SpawnAgyAcp = () => {
      const child = new FakeAcpChild(900 + children.length, SESSION_1);
      children.push(child);
      return child;
    };
    // Default safeguards ON: turnTimeoutMs omitted (default null), inactivityTimeoutMs omitted (default 30m).
    const adapter = new AntigravityAcpAdapter("agy", {
      workspacePath: dir,
      configPath,
      brainDir: path.join(dir, "brain"),
      spawnFn,
      killProcessTreeFn: (pid) => { if (pid !== undefined) kills.push(pid); },
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(adapter);

    const turnPromise = adapter.sendUserMessage("tarobot-long", { text: "Run long verifiable task", files: [] });
    await waitUntil(() => children[0]?.server.prompts.length === 1);
    const server = children[0]!.server;

    // Advance 7 hours (21 intervals x 20 minutes > old 6-hour / 360-minute ceiling),
    // emitting verifiable tool results and model progress every 20 minutes (within 30m inactivity).
    for (let step = 1; step <= 21; step++) {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      server.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: `call_${step}`,
        name: "run_command",
        kind: "execute",
        title: `step ${step}`,
        status: "in_progress",
        rawInput: { CommandLine: `echo step-${step}` },
      });
      server.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: `call_${step}`,
        status: "completed",
        rawOutput: { output: `step-${step}-ok`, exit_code: 0 },
      });
      server.text(`Completed step ${step}. `);
    }

    expect(kills).toEqual([]);
    expect(children).toHaveLength(1);
    expect(server.prompts).toHaveLength(1);

    server.text("All 21 steps finished.");
    server.respondPrompt("end_turn");
    await flushMicrotasks();

    await expect(turnPromise).resolves.toMatchObject({
      sessionId: SESSION_1,
      text: expect.stringContaining("All 21 steps finished."),
    });
    expect(kills).toEqual([]);
  });

  it("rejects genuinely idle turns and ignores non-progress heartbeats, empty chunks, unchanged in_progress flags, and identical usage/plan", async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { dir, configPath } = await makeTempConfig();
    const children: FakeAcpChild[] = [];
    const kills: number[] = [];
    const spawnFn: SpawnAgyAcp = () => {
      const child = new FakeAcpChild(910 + children.length, SESSION_1);
      children.push(child);
      return child;
    };
    const adapter = new AntigravityAcpAdapter("agy", {
      workspacePath: dir,
      configPath,
      brainDir: path.join(dir, "brain"),
      spawnFn,
      killProcessTreeFn: (pid) => { if (pid !== undefined) kills.push(pid); },
      inactivityTimeoutMs: 60_000,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(adapter);

    const turnPromise = adapter.sendUserMessage("tarobot-hb", { text: "Stalled with heartbeats", files: [] });
    const settled = turnPromise.then(() => undefined, (err) => err as Error);
    await waitUntil(() => children[0]?.server.prompts.length === 1);
    const server = children[0]!.server;

    // Initial LLM step reports usage and starts one foreground tool, then emits repeated non-progress signals past the 60s inactivity interval.
    server.sendUpdate({ sessionUpdate: "usage_update", used: 1000, size: 200_000 });
    server.sendUpdate({ sessionUpdate: "tool_call", toolCallId: "call_wedged", name: "run_command", kind: "execute", title: "hang", status: "in_progress" });
    server.sendUpdate({ sessionUpdate: "plan", entries: [{ content: "Step 1", status: "in_progress" }] });
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      if (kills.length) break;
      server.sendRaw("   \n"); // blank transport heartbeat
      server.sendUpdate({ sessionUpdate: "usage_update", used: 1000, size: 200_000 }); // repeating usage heartbeat
      server.sendUpdate({ sessionUpdate: "current_mode_update", currentModeId: "default" }); // repeating mode heartbeat
      server.sendUpdate({ sessionUpdate: "available_commands_update", availableCommands: [] }); // repeating command list
      server.sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "   \n" } }); // whitespace-only chunk
      server.sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call_wedged", status: "in_progress" }); // stale unchanged running flag
      server.sendUpdate({ sessionUpdate: "plan", entries: [{ content: "Step 1", status: "in_progress" }] }); // identical plan
    }

    const err = await settled;
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/Antigravity ACP turn became inactive after 1 minutes/);
    await waitUntil(() => kills.includes(910));
    expect(kills).toContain(910);
  });

  it("does not pause inactivity on first usage_update after a plain foreground tool and deduplicates repeated/late tool completions", async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { dir, configPath } = await makeTempConfig();
    const children: FakeAcpChild[] = [];
    const kills: number[] = [];
    const spawnFn: SpawnAgyAcp = () => {
      const child = new FakeAcpChild(912 + children.length, SESSION_1);
      children.push(child);
      return child;
    };
    const adapter = new AntigravityAcpAdapter("agy", {
      workspacePath: dir,
      configPath,
      brainDir: path.join(dir, "brain"),
      spawnFn,
      killProcessTreeFn: (pid) => { if (pid !== undefined) kills.push(pid); },
      inactivityTimeoutMs: 60_000,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(adapter);

    // Case 1 (P2-1): Plain foreground run_command followed by the turn's FIRST usage_update MUST NOT pause inactivity.
    const fgTurn = adapter.sendUserMessage("tarobot-fg-first-usage", { text: "foreground then usage", files: [] });
    const fgSettled = fgTurn.then(() => undefined, (err) => err as Error);
    await waitUntil(() => children[0]?.server.prompts.length === 1);
    const fgServer = children[0]!.server;
    fgServer.sendUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_plain_fg",
      name: "run_command",
      kind: "execute",
      title: "sleep 9999",
      status: "in_progress",
      rawInput: { CommandLine: "sleep 9999" },
    });
    // First usage_update of the turn arrives right after the foreground tool starts.
    fgServer.sendUpdate({ sessionUpdate: "usage_update", used: 1000, size: 200_000 });
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      if (kills.length) break;
      fgServer.sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call_plain_fg", status: "in_progress" });
      fgServer.sendUpdate({ sessionUpdate: "usage_update", used: 1000, size: 200_000 });
    }
    const fgErr = await fgSettled;
    expect(fgErr?.message).toMatch(/Antigravity ACP turn became inactive after 1 minutes/);
    await waitUntil(() => kills.includes(912));

    // Case 2 (P2-2): Repeated identical (or late stale) completion updates for the SAME toolCallId MUST NOT re-emit tool_result or extend inactivity,
    // while a genuinely new toolCallId DOES count as real progress.
    const toolResults: string[] = [];
    const dupTurn = adapter.sendUserMessage("tarobot-dup-complete", {
      text: "duplicate completion test",
      files: [],
      onEngineEvent: (ev) => {
        if (ev.type === "tool_result" && ev.toolUseId) toolResults.push(ev.toolUseId);
      },
    });
    const dupSettled = dupTurn.then(() => undefined, (err) => err as Error);
    await waitUntil(() => children.length === 2 && children[1]!.server.prompts.length === 1);
    const dupServer = children[1]!.server;
    dupServer.sendUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_done_1",
      name: "run_command",
      kind: "execute",
      title: "echo once",
      status: "in_progress",
      rawInput: { CommandLine: "echo once" },
    });
    dupServer.sendUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_done_1",
      status: "completed",
      rawOutput: { output: "once-ok", exit_code: 0 },
    });
    // Genuine new tool at 30s extends inactivity normally.
    await vi.advanceTimersByTimeAsync(30_000);
    dupServer.sendUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_done_2",
      name: "run_command",
      kind: "execute",
      title: "echo twice",
      status: "in_progress",
      rawInput: { CommandLine: "echo twice" },
    });
    dupServer.sendUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_done_2",
      status: "completed",
      rawOutput: { output: "twice-ok", exit_code: 0 },
    });
    // Now repeat completion + late stale in_progress for the ALREADY finished call_done_2 every 15s for 90s.
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      if (kills.includes(913)) break;
      dupServer.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_done_2",
        status: "completed",
        rawOutput: { output: "twice-ok", exit_code: 0 },
      });
      dupServer.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_done_2",
        status: "in_progress",
      });
    }
    const dupErr = await dupSettled;
    expect(dupErr?.message).toMatch(/Antigravity ACP turn became inactive after 1 minutes/);
    await waitUntil(() => kills.includes(913));
    expect(toolResults).toEqual(["call_done_1", "call_done_2"]);

    // Case 3 (P3): Deduplication retains only bounded toolCallIds (Set<string>), never multi-KiB tool output bodies.
    const memTurn = adapter.sendUserMessage("tarobot-dedup-id-only", { text: "large outputs", files: [] });
    await waitUntil(() => children.length === 3 && children[2]!.server.prompts.length === 1);
    const memServer = children[2]!.server;
    const bigPayload = "X".repeat(256 * 1024);
    for (let i = 1; i <= 8; i++) {
      memServer.sendUpdate({ sessionUpdate: "tool_call", toolCallId: `call_big_${i}`, name: "run_command", kind: "execute", title: `big ${i}`, status: "in_progress" });
      memServer.sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: `call_big_${i}`, status: "completed", rawOutput: { output: bigPayload } });
    }
    memServer.text("Large outputs done.");
    memServer.respondPrompt("end_turn");
    await expect(memTurn).resolves.toMatchObject({ sessionId: SESSION_1, text: "Large outputs done." });
    const internalWorkers = (adapter as unknown as { workers: Map<string, { finishedTools: Set<string> }> }).workers;
    const activeWorker = [...internalWorkers.values()].find((w) => w.finishedTools.size === 8);
    expect(activeWorker?.finishedTools).toBeInstanceOf(Set);
    expect([...(activeWorker?.finishedTools ?? [])].reduce((sum, id) => sum + id.length, 0)).toBeLessThan(256);
  });

  it("separates current-turn delegated/background work and approval waits from prior-turn leftover background tasks, and re-arms inactivity when waits end", async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { dir, configPath } = await makeTempConfig("normal");
    const children: FakeAcpChild[] = [];
    const kills: number[] = [];
    const spawnFn: SpawnAgyAcp = () => {
      const child = new FakeAcpChild(915 + children.length, SESSION_1);
      children.push(child);
      return child;
    };
    const adapter = new AntigravityAcpAdapter("agy", {
      workspacePath: dir,
      configPath,
      brainDir: path.join(dir, "brain"),
      spawnFn,
      killProcessTreeFn: (pid) => { if (pid !== undefined) kills.push(pid); },
      inactivityTimeoutMs: 60_000,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(adapter);

    // Turn 1: has a delegated subagent (`invoke_subagent`) + a background command that stays open when Turn 1 finishes.
    const turn1 = adapter.sendUserMessage("tarobot-owner", {
      text: "turn 1 with subagent and leftover background tool",
      files: [],
      onApprovalRequest: async () => ({ behavior: "allow", scope: "once" }),
    });
    await waitUntil(() => children[0]?.server.prompts.length === 1);
    const server = children[0]!.server;

    // Delegated subagent belongs to turn 1: silence longer than 60s MUST NOT kill turn 1.
    server.sendUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_subagent_1",
      name: "invoke_subagent",
      kind: "other",
      title: "invoke_subagent",
      status: "in_progress",
    });
    await vi.advanceTimersByTimeAsync(150_000);
    expect(kills).toEqual([]);

    // Complete the subagent, also start a background tool left open when Turn 1 finishes.
    server.sendUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_subagent_1",
      status: "completed",
      rawOutput: { result: "subagent done" },
    });
    // After subagent completes, inactivity is re-armed (still alive within 60s if progress continues).
    await vi.advanceTimersByTimeAsync(30_000);
    expect(kills).toEqual([]);
    server.sendUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_bg_from_turn1",
      name: "run_command",
      kind: "execute",
      title: "background dev server",
      status: "in_progress",
      rawInput: { CommandLine: "npm run dev", IsDaemon: true },
    });
    server.text("Turn 1 complete while background server stays up.");
    server.respondPrompt("end_turn");
    await expect(turn1).resolves.toMatchObject({ sessionId: SESSION_1 });

    // Turn 2 on the SAME session goes silent: Turn 1's leftover background tool MUST NOT suppress Turn 2's watchdog!
    const turn2 = adapter.sendUserMessage(SESSION_1, {
      text: "turn 2 goes silent despite turn 1 leftover background tool",
      files: [],
      onApprovalRequest: async () => ({ behavior: "allow", scope: "once" }),
    });
    const turn2Settled = turn2.then(() => undefined, (err) => err as Error);
    await waitUntil(() => server.prompts.length === 2);
    await vi.advanceTimersByTimeAsync(65_000);
    const turn2Err = await turn2Settled;
    expect(turn2Err?.message).toMatch(/Antigravity ACP turn became inactive after 1 minutes/);
    await waitUntil(() => kills.length === 1);
    expect(kills).toEqual([915]);
  });

  const longWaitMs = 6 * 60 * 60_000;
  const eightDaysMs = 8 * 24 * 60 * 60_000;

  async function waitForSilentWaitFixture(predicate: () => boolean): Promise<void> {
    // Startup performs real I/O even under fake timers.
    const deadline = performance.now() + 2_000;
    while (!predicate()) {
      if (performance.now() >= deadline) throw new Error("silent_wait_fixture_timeout");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  async function startSilentWait(input: {
    kind?: "background command" | "delegation" | "reactive wakeup";
    onApprovalRequest?: Parameters<AntigravityAcpAdapter["sendUserMessage"]>[1]["onApprovalRequest"];
    disableRuntimeTimeout?: boolean;
    turnTimeoutMs?: number;
    abortSignal?: AbortSignal;
  } = {}) {
    vi.useFakeTimers(FAKE_TIMERS);
    const { dir, configPath } = await makeTempConfig("normal");
    const child = new FakeAcpChild(919, SESSION_1);
    const killed = vi.fn();
    const adapter = new AntigravityAcpAdapter("agy", {
      workspacePath: dir,
      configPath,
      brainDir: path.join(dir, "brain"),
      spawnFn: () => child,
      killProcessTreeFn: killed,
      turnTimeoutMs: input.turnTimeoutMs,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(adapter);
    const turn = adapter.sendUserMessage("tarobot-fixture-silent-wait", {
      text: "Check the background work",
      files: [],
      onApprovalRequest: input.onApprovalRequest ?? (async () => ({ behavior: "allow", scope: "once" })),
      disableRuntimeTimeout: input.disableRuntimeTimeout,
      abortSignal: input.abortSignal,
    });
    const settled = turn.then(response => ({ response }), error => ({ error }));
    const server = child.server;
    await waitForSilentWaitFixture(() => server.prompts.length === 1);
    const start = {
      sessionUpdate: "tool_call",
      toolCallId: "fixture-delegation",
      name: input.kind === "background command" ? "run_command" : "invoke_subagent",
      kind: input.kind === "background command" ? "execute" : "other",
      title: "Background fixture",
      status: input.kind === "reactive wakeup" ? "completed" : "in_progress",
      ...(input.kind === "background command" ? { rawInput: { CommandLine: "echo fixture", IsDaemon: true } } : {}),
    };
    server.sendUpdate(start);
    const heartbeat = () => server.sendUpdate({ sessionUpdate: "usage_update", used: 10, size: 200 });
    heartbeat();
    await flushMicrotasks();
    return { killed, server, settled, start, heartbeat };
  }

  it.each(["background command", "delegation", "reactive wakeup"] as const)(
    "times out a silent %s despite duplicate parent notifications",
    async kind => {
      const { killed, server, settled, start, heartbeat } = await startSilentWait({ kind });
      await vi.advanceTimersByTimeAsync(longWaitMs - 1);
      expect(killed).not.toHaveBeenCalled();
      server.sendUpdate(start);
      heartbeat();
      await vi.advanceTimersByTimeAsync(1);
      await waitForSilentWaitFixture(() => killed.mock.calls.length === 1);
      const outcome = await settled;
      expect(outcome).toMatchObject({ error: { message: expect.stringContaining("360 minutes without progress during background or delegated work") } });
      if ("error" in outcome) expect(classifyCoreTurnTermination(outcome.error, undefined)).toEqual({ kind: "idle_timeout", minutes: 360 });
    },
  );

  it("restarts the silent-wait budget on real tool output across a long delegation", async () => {
    const { killed, server, settled, start } = await startSilentWait();
    for (let index = 1; index <= 4; index++) {
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      server.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: start.toolCallId,
        status: "in_progress",
        rawOutput: { output: `Completed fixture chunk ${index}` },
      });
      await flushMicrotasks();
      expect(killed).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(longWaitMs - 1);
    expect(killed).not.toHaveBeenCalled();
    server.text("Completed the delegated work.");
    server.respondPrompt();
    await expect(settled).resolves.toMatchObject({ response: { text: "Completed the delegated work." } });
  });

  it("excludes time awaiting the owner and gives resumed silent work a fresh budget", async () => {
    const approval = Promise.withResolvers<{ behavior: "allow"; scope: "once" }>();
    const seen = vi.fn(() => approval.promise);
    const { killed, server, settled } = await startSilentWait({ onApprovalRequest: seen });
    await vi.advanceTimersByTimeAsync(longWaitMs - 10_000);
    const permissionId = server.requestPermission("fixture-approval");
    await waitForSilentWaitFixture(() => seen.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(eightDaysMs);
    expect(killed).not.toHaveBeenCalled();
    approval.resolve({ behavior: "allow", scope: "once" });
    await waitForSilentWaitFixture(() => server.clientResponses.has(permissionId));
    await vi.advanceTimersByTimeAsync(longWaitMs - 1);
    expect(killed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(killed).toHaveBeenCalled());
    await expect(settled).resolves.toMatchObject({ error: { message: expect.stringContaining("360 minutes without progress") } });
  });

  it("keeps timeout off and explicit total timeout semantics for delegated waits", async () => {
    const disabled = await startSilentWait({ disableRuntimeTimeout: true });
    await vi.advanceTimersByTimeAsync(eightDaysMs);
    expect(disabled.killed).not.toHaveBeenCalled();
    disabled.server.text("Finished with timeout off.");
    disabled.server.respondPrompt();
    await expect(disabled.settled).resolves.toMatchObject({ response: { text: "Finished with timeout off." } });

    const explicit = await startSilentWait({ turnTimeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(explicit.killed).toHaveBeenCalled());
    await expect(explicit.settled).resolves.toMatchObject({ error: { message: "Antigravity ACP turn timed out after 1 minutes" } });
  });

  it("clears the silent-wait watchdog when the user stops the delegated turn", async () => {
    const stop = new AbortController();
    const { killed, server, settled } = await startSilentWait({ abortSignal: stop.signal });
    await vi.advanceTimersByTimeAsync(longWaitMs - 1);
    stop.abort();
    await expect(settled).resolves.toMatchObject({ error: { message: "Task was stopped by user" } });
    expect(server.notifications.some(message => message.method === "session/cancel")).toBe(true);
    await vi.advanceTimersByTimeAsync(eightDaysMs);
    expect(killed).not.toHaveBeenCalled();
  });

  it("isolates parallel sessions, preserves manual cancellation with session reuse, preserves approval & swarm lifetime, and detects disconnected workers", async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { dir, configPath } = await makeTempConfig("normal");
    const children: FakeAcpChild[] = [];
    const kills: number[] = [];
    const sessions = [SESSION_1, SESSION_2, SESSION_1, SESSION_2];
    const spawnFn: SpawnAgyAcp = () => {
      const child = new FakeAcpChild(920 + children.length, sessions[children.length] ?? SESSION_1);
      children.push(child);
      return child;
    };
    const adapter = new AntigravityAcpAdapter("agy", {
      workspacePath: dir,
      configPath,
      brainDir: path.join(dir, "brain"),
      spawnFn,
      killProcessTreeFn: (pid) => { if (pid !== undefined) kills.push(pid); },
      supportsSwarmFn: async () => true,
      inactivityTimeoutMs: 60_000,
      swarmMaxDurationMs: 120_000,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(adapter);

    // 1. Parallel session isolation: active progress on session A does NOT keep idle session B alive.
    let resolveApprovalA!: (d: { behavior: "allow"; scope: "once" }) => void;
    const approvalSeenA = new Promise<void>((resolve) => {
      void adapter.sendUserMessage("tarobot-a", {
        text: "session A",
        files: [],
        onApprovalRequest: () => { resolve(); return new Promise((done) => { resolveApprovalA = done; }); },
      }).catch(() => undefined);
    });
    await waitUntil(() => children.length === 1 && children[0]!.server.prompts.length === 1);

    const turnB = adapter.sendUserMessage("tarobot-b", {
      text: "session B idle",
      files: [],
      onApprovalRequest: async () => ({ behavior: "allow", scope: "once" }),
    });
    const settledB = turnB.then(() => undefined, (err) => err as Error);
    await waitUntil(() => children.length === 2 && children[1]!.server.prompts.length === 1);

    // Put session A into approval wait (pauses A's inactivity), while B sits idle.
    children[0]!.server.requestPermission("call_a_perm");
    await approvalSeenA;
    await vi.advanceTimersByTimeAsync(70_000);
    const errB = await settledB;
    expect(errB?.message).toMatch(/Antigravity ACP turn became inactive/);
    await waitUntil(() => kills.length === 1);
    expect(kills).toEqual([921]); // Only B killed; A is still alive waiting for approval!

    // Resolve A's approval -> A's inactivity countdown re-arms from zero and completes cleanly in its original session.
    resolveApprovalA({ behavior: "allow", scope: "once" });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(kills).toEqual([921]);
    children[0]!.server.text("Session A done after approval");
    children[0]!.server.respondPrompt("end_turn");
    await flushMicrotasks();

    // 1b. After approval resolves, if the model goes completely silent, inactivity IS re-armed and fires.
    let resolveApprovalPost!: (d: { behavior: "allow"; scope: "once" }) => void;
    let postApprovalSeen!: () => void;
    const postApprovalWait = new Promise<void>((r) => { postApprovalSeen = r; });
    const postApprovalTurn = adapter.sendUserMessage(SESSION_1, {
      text: "stall after approval resolves",
      files: [],
      onApprovalRequest: () => { postApprovalSeen(); return new Promise((done) => { resolveApprovalPost = done; }); },
    });
    const postApprovalSettled = postApprovalTurn.then(() => undefined, (err) => err as Error);
    await waitUntil(() => children[0]!.server.prompts.length === 2);
    children[0]!.server.requestPermission("call_post_perm");
    await postApprovalWait;
    await vi.advanceTimersByTimeAsync(120_000); // Paused during approval
    expect(kills).toEqual([921]);
    resolveApprovalPost({ behavior: "allow", scope: "once" });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(65_000); // Re-armed after approval -> times out when silent!
    const postApprovalErr = await postApprovalSettled;
    expect(postApprovalErr?.message).toMatch(/Antigravity ACP turn became inactive after 1 minutes/);
    await waitUntil(() => kills.length === 2);
    expect(kills).toEqual([921, 920]);

    // 2. Manual cancellation on a live worker reuses the exact same session on the next turn.
    const abort = new AbortController();
    const cancelledTurn = adapter.sendUserMessage(SESSION_1, {
      text: "cancel me",
      files: [],
      abortSignal: abort.signal,
      onApprovalRequest: async () => ({ behavior: "allow", scope: "once" }),
    });
    await waitUntil(() => children.length === 3 && children[2]!.server.prompts.length === 1);
    abort.abort();
    await expect(cancelledTurn).rejects.toThrow("Task was stopped by user");

    const nextTurn = adapter.sendUserMessage(SESSION_1, {
      text: "continue same session",
      files: [],
      onApprovalRequest: async () => ({ behavior: "allow", scope: "once" }),
    });
    await waitUntil(() => children[2]!.server.prompts.length === 2);
    children[2]!.server.text("Resumed on same worker");
    children[2]!.server.respondPrompt("end_turn");
    await expect(nextTurn).resolves.toMatchObject({ sessionId: SESSION_1, text: "Resumed on same worker" });

    // 3. Disconnected worker fails immediately even during active approval wait.
    const disconnectTurn = adapter.sendUserMessage(SESSION_1, {
      text: "worker dies",
      files: [],
      onApprovalRequest: () => new Promise(() => {}),
    });
    await waitUntil(() => children[2]!.server.prompts.length === 3);
    children[2]!.server.requestPermission("call_drop");
    await flushMicrotasks();
    children[2]!.close(1);
    await expect(disconnectTurn).rejects.toThrow();
  });

  it("keeps the separate swarm lifetime ceiling enforced even when ordinary turns have no elapsed cap", async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { dir, configPath } = await makeTempConfig("bypass");
    const children: FakeAcpChild[] = [];
    const kills: number[] = [];
    const spawnFn: SpawnAgyAcp = () => {
      const child = new FakeAcpChild(930 + children.length, SESSION_2);
      children.push(child);
      return child;
    };
    // Ordinary turnTimeoutMs is omitted (default null = no 6h cap); swarmMaxDurationMs is independently enforced.
    const adapter = new AntigravityAcpAdapter("agy", {
      workspacePath: dir,
      configPath,
      brainDir: path.join(dir, "brain"),
      spawnFn,
      killProcessTreeFn: (pid) => { if (pid !== undefined) kills.push(pid); },
      supportsSwarmFn: async () => true,
      inactivityTimeoutMs: 60_000,
      swarmMaxDurationMs: 120_000,
      idleSweepIntervalMs: 0,
      commandsAdvertiseTimeoutMs: 0,
    });
    adapters.push(adapter);

    const swarmTurn = adapter.sendUserMessage("tarobot-swarm", {
      text: "/swarm audit modules",
      files: [],
      onApprovalRequest: async () => ({ behavior: "allow", scope: "once" }),
    });
    const swarmSettled = swarmTurn.then(() => undefined, (err) => err as Error);
    await waitUntil(() => children.length === 1 && children[0]!.server.prompts.length === 1);
    children[0]!.server.sendUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "swarm", description: "Start a multi-agent swarm" }],
    });
    const swarmDir = path.join(dir, "brain", SESSION_2, ".system_generated", "swarm");
    await mkdir(swarmDir, { recursive: true });
    await writeFile(path.join(swarmDir, "members.json"), JSON.stringify({
      title: "Parallel audit",
      members: [{ name: "worker-1", role: "worker", state: "working", model: "gemini-4-neon" }],
    }));
    await writeFile(path.join(swarmDir, "board.jsonl"), `${JSON.stringify({ id: "b1", author: "worker-1", content: "auditing", createdAt: Date.now() })}\n`);

    // Past 1-minute inactivity while swarm worker is actively working -> stays alive!
    await vi.advanceTimersByTimeAsync(65_000);
    await flushMicrotasks();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(kills).toEqual([]);

    // Past 2-minute swarm hard ceiling -> terminated as runtime_limit (2 minutes), NOT inactivity!
    await vi.advanceTimersByTimeAsync(60_000);
    const swarmErr = await swarmSettled;
    expect(swarmErr?.message).toMatch(/Antigravity ACP swarm timed out after 2 minutes/);
    expect(classifyCoreTurnTermination(swarmErr, undefined)).toEqual({ kind: "runtime_limit", minutes: 2 });
    await waitUntil(() => kills.includes(930));
  });
});

describe("ProcessAntigravityAdapter default runtime policy (#371)", () => {
  it("allows active persistent and one-shot turns to run past 6 hours under default safeguards while rejecting idle/heartbeat turns and preserving explicit turnTimeoutMs", async () => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { dir, configPath } = await makeTempConfig("bypass");
    const spawned: Array<{ args: string[]; child: FakeProcessChild }> = [];
    const spawnAntigravity: SpawnAntigravity = (_cmd, args) => {
      const child = new FakeProcessChild();
      spawned.push({ args, child });
      return child;
    };

    // Default constructor: turnTimeoutMs defaults to null (no 6h cap), inactivityTimeoutMs = 30m.
    const adapter = new ProcessAntigravityAdapter(
      "agy",
      { HOME: dir },
      spawnAntigravity,
      undefined,
      configPath,
      dir,
      undefined,
      undefined,
      0,
      0,
    );
    adapters.push(adapter);

    // 1. Persistent turn emitting verifiable progress across 7 hours completes in the same session.
    const longPersistent = adapter.sendUserMessage("telegram-1", { text: "long persistent work", files: [] });
    await waitUntil(() => spawned.length === 1);
    expect(spawned[0]!.args).toEqual(expect.arrayContaining(["--print-timeout", "168h"]));
    const pChild = spawned[0]!.child;
    pChild.stdout.emitData(jsonLine({ event: "init", conversation_id: SESSION_1, init: {} }));
    for (let i = 1; i <= 21; i++) {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      pChild.stdout.emitData(jsonLine({
        event: "step_update",
        step_update: {
          conversation_id: SESSION_1,
          step_index: i,
          state: "DONE",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: { name: "view_file", parameters: { AbsolutePath: `/f${i}.ts` }, output: `ok-${i}` },
        },
      }));
    }
    pChild.stdout.emitData(jsonLine({
      event: "result",
      result: { conversation_id: SESSION_1, status: "SUCCESS", response: "persistent 7h done" },
    }));
    await vi.advanceTimersByTimeAsync(300);
    await expect(longPersistent).resolves.toMatchObject({ sessionId: SESSION_1, text: "persistent 7h done" });

    // 2. One-shot (/goal) emitting verifiable progress across 7 hours also completes past 6 hours.
    const longGoal = adapter.sendUserMessage(SESSION_1, { text: "/goal long goal work", files: [] });
    await waitUntil(() => spawned.length === 2);
    expect(spawned[1]!.args).toEqual(expect.arrayContaining(["--print-timeout", "168h"]));
    const gChild = spawned[1]!.child;
    gChild.stdout.emitData(jsonLine({ event: "init", conversation_id: SESSION_1, init: {} }));
    for (let i = 1; i <= 21; i++) {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      gChild.stdout.emitData(jsonLine({
        event: "step_update",
        step_update: {
          conversation_id: SESSION_1,
          step_index: i,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: `Goal progress ${i}\n`,
        },
      }));
    }
    gChild.stdout.emitData(jsonLine({
      event: "result",
      result: { conversation_id: SESSION_1, status: "SUCCESS", response: "goal 7h done" },
    }));
    await vi.advanceTimersByTimeAsync(300);
    await expect(longGoal).resolves.toMatchObject({ sessionId: SESSION_1, text: "goal 7h done" });

    // 3. Repeating unchanged RUNNING tool updates and stderr noise do NOT defeat inactivity timeout.
    const hbAdapter = new ProcessAntigravityAdapter(
      "agy", { HOME: dir }, spawnAntigravity, undefined, configPath, dir, null, 60_000, 0, 0,
    );
    adapters.push(hbAdapter);
    const stalled = hbAdapter.sendUserMessage("telegram-hb", { text: "stalled heartbeat", files: [] });
    const stalledErr = stalled.then(() => undefined, (err) => err as Error);
    await waitUntil(() => spawned.length === 3);
    const hbChild = spawned[2]!.child;
    hbChild.stdout.emitData(jsonLine({ event: "init", conversation_id: SESSION_2, init: {} }));
    hbChild.stdout.emitData(jsonLine({
      event: "step_update",
      step_update: { conversation_id: SESSION_2, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { path: "/a" } } },
    }));
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      hbChild.stderr.emitData("heartbeat stderr noise\n");
      hbChild.stdout.emitData("\n");
      hbChild.stdout.emitData(jsonLine({
        event: "step_update",
        step_update: { conversation_id: SESSION_2, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { path: "/a" } } },
      }));
    }
    const err = await stalledErr;
    expect(err?.message).toMatch(/Antigravity process turn became inactive after 1 minutes/);
    expect(classifyCoreTurnTermination(err, undefined)).toEqual({ kind: "idle_timeout", minutes: 1 });

    // 4. Explicit shortened turnTimeoutMs is still enforced and preserves runtime_limit classification even after streamed text.
    const cappedAdapter = new ProcessAntigravityAdapter(
      "agy", { HOME: dir }, spawnAntigravity, undefined, configPath, dir, 120_000, 60_000, 0, 0,
    );
    adapters.push(cappedAdapter);
    const capped = cappedAdapter.sendUserMessage("telegram-cap", { text: "/goal capped", files: [] });
    const cappedErr = capped.then(() => undefined, (err) => err as Error);
    await waitUntil(() => spawned.length === 4);
    const capChild = spawned[3]!.child;
    capChild.stdout.emitData(jsonLine({ event: "init", conversation_id: SESSION_2, init: {} }));
    capChild.stdout.emitData(jsonLine({
      event: "step_update",
      step_update: { conversation_id: SESSION_2, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Partial progress before cap" },
    }));
    await vi.advanceTimersByTimeAsync(45_000);
    capChild.stdout.emitData(jsonLine({
      event: "step_update",
      step_update: { conversation_id: SESSION_2, step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "More progress" },
    }));
    await vi.advanceTimersByTimeAsync(45_000);
    capChild.stdout.emitData(jsonLine({
      event: "step_update",
      step_update: { conversation_id: SESSION_2, step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "Still progressing past 90s" },
    }));
    await vi.advanceTimersByTimeAsync(35_000);
    const capFailure = await cappedErr;
    expect(capFailure?.message).toMatch(/Antigravity process turn timed out after 2 minutes/);
    expect(classifyCoreTurnTermination(capFailure, undefined)).toEqual({ kind: "runtime_limit", minutes: 2 });

    // 5. Manual cancellation on legacy Process adapter reuses the same conversation_id on the next turn.
    const beforeCancelCount = spawned.length;
    const abort = new AbortController();
    const cancelTurn = adapter.sendUserMessage(SESSION_1, {
      text: "cancel process turn",
      files: [],
      abortSignal: abort.signal,
    });
    await waitUntil(() => spawned.length === beforeCancelCount + 1);
    abort.abort();
    await expect(cancelTurn).rejects.toThrow("Task was stopped by user");

    const beforeResumeCount = spawned.length;
    const resumeTurn = adapter.sendUserMessage(SESSION_1, { text: "continue process turn", files: [] });
    await waitUntil(() => spawned.length === beforeResumeCount + 1);
    const resumedSpawn = spawned.at(-1)!;
    expect(resumedSpawn.args).toEqual(expect.arrayContaining(["--conversation", SESSION_1]));
    resumedSpawn.child.stdout.emitData(jsonLine({ event: "init", conversation_id: SESSION_1, init: {} }));
    resumedSpawn.child.stdout.emitData(jsonLine({
      event: "result",
      result: { conversation_id: SESSION_1, status: "SUCCESS", response: "process resumed same session" },
    }));
    await vi.advanceTimersByTimeAsync(300);
    await expect(resumeTurn).resolves.toMatchObject({ sessionId: SESSION_1, text: "process resumed same session" });

    // 6. Timeout status/help copy accurately matches what Antigravity enforces across locales.
    expect(renderRuntimeTimeoutMessage("antigravity", true, "status", "en")).toContain("no 6-hour cap on active ordinary turns");
    expect(renderRuntimeTimeoutMessage("antigravity", true, "status", "en")).toContain("30-minute inactivity watchdog");
    expect(renderRuntimeTimeoutMessage("antigravity", true, "status", "zh")).toContain("活跃普通回合无 6 小时硬上限");
    expect(renderRuntimeTimeoutMessage("antigravity", true, "status", "zh")).toContain("30 分钟");
    expect(renderRuntimeTimeoutMessage("antigravity", true, "status", "ja")).toContain("進行中の通常ターンに 6 時間上限なし");
  });
});
