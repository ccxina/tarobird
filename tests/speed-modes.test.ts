import { deferred } from "./helpers/deferred.js";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeCodexServiceTier,
  normalizeOmpServiceTier,
  SPEED_SETTINGS_CAPABILITY,
  speedSettingsSchema,
} from "../src/client-protocol/speed.js";
import { CodexAppServerAdapter } from "../src/codex/app-server-adapter.js";
import { ProcessCodexAdapter } from "../src/codex/process-adapter.js";
import { ClaudeStreamAdapter } from "../src/codex/claude-stream-adapter.js";
import { ProcessClaudeAdapter } from "../src/codex/claude-adapter.js";
import { OmpRpcAdapter } from "../src/codex/omp-rpc-adapter.js";
import { OmpSessionStore } from "../src/codex/omp-session-store.js";
import {
  parseClaudeModels,
  parseCodexModels,
  resetModelDiscoveryCacheForTest,
} from "../src/runtime/cli-model-discovery.js";
import { resetOmpModelDiscoveryForTest } from "../src/runtime/omp-model-discovery.js";
import { speedSettings, type SpeedSessionBridge } from "../src/runtime/speed-settings.js";
import { withFileMutex } from "../src/state/file-mutex.js";
import { HubServer } from "../src/hub/server.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { attachGateway } from "../src/gateway/service.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { applyCoreConfigCardAction } from "../src/core/config-card.js";
import { bootstrapTrusted } from "./helpers/pairing-invite.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeExecutableScript(dir: string, name: string, source: string): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, source, "utf8");
  await chmod(file, 0o755);
  return file;
}

afterEach(async () => {
  resetModelDiscoveryCacheForTest();
  resetOmpModelDiscoveryForTest();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createFakeProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.pid = 90000 + Math.floor(Math.random() * 5000);
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = vi.fn(() => {
    setImmediate(() => {
      proc.emit("exit", 0, null);
      proc.emit("close", 0, null);
    });
    return true;
  });
  return proc;
}

async function connectHubOwner(hub: HubServer) {
  const keypair = generateKeyPairSync("ed25519");
  const publicKey = keypair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const device = { deviceId: "speed-test-device", name: "Speed Test", platform: "web" as const, publicKey };
  await bootstrapTrusted(hub.auth, device);

  const ws = new WebSocket(hub.url.replace("http", "ws") + "/ws");
  const frames: Array<Record<string, unknown>> = [];
  ws.on("message", (raw) => {
    frames.push(JSON.parse(raw.toString()) as Record<string, unknown>);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const next = async (type: string): Promise<Record<string, unknown>> => {
    const until = Date.now() + 5_000;
    for (;;) {
      const idx = frames.findIndex(f => f.type === type);
      if (idx >= 0) return frames.splice(idx, 1)[0]!;
      if (Date.now() > until) throw new Error(`Missing WS frame ${type}`);
      await new Promise(r => setTimeout(r, 5));
    }
  };
  const clientNonce = randomBytes(32).toString("base64url");
  ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: device.deviceId, nonce: clientNonce, protocolVersions: [1], capabilities: ["cards.v1"], cursors: {} }));
  const challenge = await next("challenge");
  ws.send(JSON.stringify({
    v: 1,
    type: "auth",
    signature: sign(null, deviceProof(device.deviceId, String(challenge.nonce), clientNonce), keypair.privateKey).toString("base64"),
  }));
  const ready = await next("ready");
  await next("sync.complete");
  return {
    ws,
    token: String(ready.sessionToken),
    serverCapabilities: (ready.serverCapabilities ?? []) as string[],
  };
}

describe("CLI speed capability parsing and tier normalization", () => {
  it("normalizes Codex legacy fast and native tier identifiers", () => {
    expect(normalizeCodexServiceTier("fast")).toBe("priority");
    expect(normalizeCodexServiceTier("priority")).toBe("priority");
    expect(normalizeCodexServiceTier("ultrafast")).toBe("ultrafast");
    expect(normalizeCodexServiceTier("flex")).toBe("flex");
    expect(normalizeCodexServiceTier("default")).toBe("default");
    expect(normalizeCodexServiceTier("bogus")).toBeUndefined();
    expect(normalizeOmpServiceTier("slow")).toBe("flex");
    expect(normalizeOmpServiceTier("none")).toBe("default");
  });

  it("parses Codex 0.172.0 per-model serviceTiers and distinguishes older Codex CLI rows", () => {
    const modern = parseCodexModels([
      {
        id: "gpt-6.2-sol",
        model: "gpt-6.2-sol",
        displayName: "gpt-6.2-sol",
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        serviceTiers: [
          { id: "priority", name: "Fast", description: "2x speed, increased usage" },
          { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses." },
        ],
        defaultServiceTier: null,
      },
      {
        id: "gpt-6.2-astra",
        model: "gpt-6.2-astra",
        displayName: "gpt-6.2-astra",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
        defaultServiceTier: null,
      },
    ]);
    expect(modern.hasSpeedMetadata).toBe(true);
    expect(modern.defaultModel).toBe("gpt-6.2-sol");
    expect(modern.models[0]!.serviceTiers?.map(t => [t.id, t.name])).toEqual([
      ["priority", "Fast"],
      ["ultrafast", "Ultrafast"],
    ]);
    expect(modern.models[1]!.serviceTiers?.map(t => t.id)).toEqual(["priority"]);

    const legacy = parseCodexModels([
      { id: "gpt-5.4", model: "gpt-5.4", displayName: "gpt-5.4", supportedReasoningEfforts: ["high"] },
    ]);
    expect(legacy.hasSpeedMetadata).toBeUndefined();
    expect(legacy.models[0]!.serviceTiers).toBeUndefined();
  });

  it("parses Claude 2.1.334 initialize fast_mode_state, disabled reason, and per-model supportsFastMode", () => {
    const modern = parseClaudeModels({
      fast_mode_state: "off",
      fast_mode_disabled_reason: "sdk_opt_in_required",
      models: [
        { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
        { value: "opus", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
        { value: "sonnet", displayName: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5", supportedEffortLevels: ["high"] },
      ],
    });
    expect(modern.hasSpeedMetadata).toBe(true);
    expect(modern.fastModeState).toBe("off");
    expect(modern.fastModeDisabledReason).toBe("sdk_opt_in_required");
    expect(modern.defaultSupportsFastMode).toBe(true);
    expect(modern.models.find(m => m.id === "opus")?.supportsFastMode).toBe(true);
    expect(modern.models.find(m => m.id === "sonnet")?.supportsFastMode).toBeUndefined();

    const legacy = parseClaudeModels({
      models: [{ value: "opus", displayName: "Opus", supportedEffortLevels: ["high"] }],
    });
    expect(legacy.hasSpeedMetadata).toBeUndefined();
  });
});

describe("Codex adapters native speed mode delivery", () => {
  it("delivers priority, ultrafast, default turn-off, unsupported fallback, and older CLI retry via CodexAppServerAdapter", async () => {
    const dir = await makeTempDir("codex-speed-appserver-");
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", effort: "high" }), "utf8");

    const spawns: Array<{ args: string[]; requests: Array<{ method: string; params: Record<string, unknown> }> }> = [];
    let rejectServiceTierOnce = false;
    let simulateUnsupportedModelFallback = false;

    const adapter = new CodexAppServerAdapter(
      "codex",
      dir,
      process.env,
      ((_cmd: string, args: string[]) => {
        const proc = createFakeProcess();
        const record = { args: [...args], requests: [] as Array<{ method: string; params: Record<string, unknown> }> };
        spawns.push(record);
        let buf = "";
        proc.stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
            if (!msg.method) continue;
            record.requests.push({ method: msg.method, params: msg.params ?? {} });
            if (msg.method === "initialize") {
              proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-test" } }) + "\n");
            } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
              if (rejectServiceTierOnce && "serviceTier" in (msg.params ?? {})) {
                rejectServiceTierOnce = false;
                proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params: unknown field `serviceTier`" } }) + "\n");
                continue;
              }
              const requested = typeof msg.params?.serviceTier === "string" ? msg.params.serviceTier : "default";
              const effective = simulateUnsupportedModelFallback && requested === "ultrafast" ? "default" : requested;
              const threadId = typeof msg.params?.threadId === "string" ? msg.params.threadId : "thr_speed_1";
              proc.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { thread: { id: threadId }, model: simulateUnsupportedModelFallback ? "gpt-6.2-astra" : "gpt-6.2-sol", serviceTier: effective },
              }) + "\n");
            } else if (msg.method === "turn/start") {
              if ("serviceTier" in (msg.params ?? {})) {
                proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params: unknown field `serviceTier`" } }) + "\n");
                continue;
              }
              const turnId = `turn_${record.requests.length}`;
              const threadId = String(msg.params?.threadId ?? "thr_speed_1");
              proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } }) + "\n");
              setImmediate(() => {
                proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId } } }) + "\n");
                proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, delta: "ok" } }) + "\n");
                proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } }) + "\n");
              });
            }
          }
        });
        return proc;
      }) as never,
      undefined,
      undefined,
      configPath,
    );

    try {
      // 1. Default config: no speed flags, no serviceTier param.
      const r0 = await adapter.sendUserMessage("tarobot-1", { text: "hello", files: [] });
      expect(r0.sessionId).toBe("thr_speed_1");
      expect(spawns[0]!.args).not.toContain("--enable");
      expect(spawns[0]!.requests.find(r => r.method === "thread/start")?.params.serviceTier).toBeUndefined();

      // 2. Enable Ultrafast on gpt-6.2-sol -> relaunches app-server with ultrafast_mode, resumes thread with serviceTier="ultrafast".
      await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", effort: "high", codexServiceTier: "ultrafast" }), "utf8");
      await adapter.sendUserMessage("thr_speed_1", { text: "go ultrafast", files: [] });
      expect(spawns).toHaveLength(2);
      expect(spawns[1]!.args).toEqual(expect.arrayContaining(["--enable", "fast_mode", "--enable", "ultrafast_mode", "-c", 'service_tier="ultrafast"']));
      expect(spawns[1]!.requests.find(r => r.method === "thread/resume")?.params.serviceTier).toBe("ultrafast");
      expect(spawns[1]!.requests.find(r => r.method === "turn/start")?.params.serviceTier).toBeUndefined();
      expect(await adapter.getSpeedState("thr_speed_1")).toMatchObject({
        live: true,
        model: "gpt-6.2-sol",
        configured: "ultrafast",
        effective: "ultrafast",
        effectiveStatus: "active",
      });

      // 3. Switch to unsupported model gpt-6.2-astra -> Codex falls back to "default" on resume.
      simulateUnsupportedModelFallback = true;
      await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.2-astra", effort: "high", codexServiceTier: "ultrafast" }), "utf8");
      await adapter.sendUserMessage("thr_speed_1", { text: "model switched", files: [] });
      expect(await adapter.getSpeedState("thr_speed_1")).toMatchObject({
        live: true,
        model: "gpt-6.2-astra",
        configured: "ultrafast",
        effective: "default",
        effectiveStatus: "fallback",
        reasonCode: "session_fallback",
      });

      // 4. Turn off explicitly ("default") -> resumes thread with serviceTier="default" (clearing prior paid tier).
      simulateUnsupportedModelFallback = false;
      await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", effort: "high", codexServiceTier: "default" }), "utf8");
      await adapter.sendUserMessage("thr_speed_1", { text: "turn off", files: [] });
      expect(spawns[3]!.args).toEqual(expect.arrayContaining(["-c", 'service_tier="default"']));
      expect(spawns[3]!.requests.find(r => r.method === "thread/resume")?.params.serviceTier).toBe("default");
      expect(await adapter.getSpeedState("thr_speed_1")).toMatchObject({
        live: true,
        effective: "default",
        effectiveStatus: "off",
      });

      // 5. Older Codex CLI rejecting serviceTier param -> graceful retry without serviceTier succeeds.
      rejectServiceTierOnce = true;
      await writeFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", effort: "high", codexServiceTier: "priority" }), "utf8");
      await adapter.sendUserMessage("thr_speed_1", { text: "legacy cli", files: [] });
      const resumeCalls = spawns[4]!.requests.filter(r => r.method === "thread/resume");
      expect(resumeCalls).toHaveLength(2);
      expect(resumeCalls[0]!.params.serviceTier).toBe("priority");
      expect(resumeCalls[1]!.params.serviceTier).toBeUndefined();
    } finally {
      adapter.destroy();
    }
  });

  it("passes ultrafast, priority, flex, default, and omitted flags in ProcessCodexAdapter", async () => {
    const dir = await makeTempDir("codex-speed-proc-");
    const configPath = path.join(dir, "config.json");
    const observedArgs: string[][] = [];
    const adapter = new ProcessCodexAdapter(
      "codex",
      process.env,
      ((_cmd: string, args: string[]) => {
        observedArgs.push([...args]);
        const proc = createFakeProcess();
        setImmediate(() => {
          proc.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_p1" }) + "\n");
          proc.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }) + "\n");
          proc.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\n");
          proc.emit("close", 0, null);
        });
        return proc;
      }) as never,
      undefined,
      configPath,
      undefined,
      dir,
    );

    await writeFile(configPath, JSON.stringify({ engine: "codex", approvalMode: "full-auto" }), "utf8");
    await adapter.sendUserMessage("tarobot-p1", { text: "a", files: [] });
    expect(observedArgs[0]).not.toContain("--enable");

    await writeFile(configPath, JSON.stringify({ engine: "codex", approvalMode: "full-auto", codexServiceTier: "ultrafast" }), "utf8");
    await adapter.sendUserMessage("thr_p1", { text: "b", files: [] });
    expect(observedArgs[1]).toEqual(expect.arrayContaining(["--enable", "fast_mode", "--enable", "ultrafast_mode", "-c", 'service_tier="ultrafast"']));

    await writeFile(configPath, JSON.stringify({ engine: "codex", approvalMode: "full-auto", codexServiceTier: "default" }), "utf8");
    await adapter.sendUserMessage("thr_p1", { text: "c", files: [] });
    expect(observedArgs[2]).toEqual(expect.arrayContaining(["-c", 'service_tier="default"']));
  });
});

describe("Claude Code adapters native fastMode delivery", () => {
  it("omits --settings by default, passes --settings fastMode=true/false with session resume, and observes system/init state", async () => {
    const dir = await makeTempDir("claude-speed-stream-");
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "claude", model: "opus", effort: "high", approvalMode: "bypass" }), "utf8");

    const spawns: string[][] = [];
    let emitFastState: "on" | "off" = "off";
    let emitDisabledReason: string | undefined = "sdk_opt_in_required";
    let emitModel = "claude-opus-5-5";

    const adapter = new ClaudeStreamAdapter("claude", {
      workspacePath: dir,
      configPath,
      idleSweepIntervalMs: 0,
      historyHelper: null,
      spawnFn: ((_cmd: string, args: string[]) => {
        spawns.push([...args]);
        const proc = createFakeProcess();
        let buf = "";
        proc.stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const frame = JSON.parse(line) as { type?: string };
            if (frame.type === "user") {
              proc.stdout.write(JSON.stringify({
                type: "system",
                subtype: "init",
                session_id: "claude_sess_1",
                model: emitModel,
                fast_mode_state: emitFastState,
                ...(emitDisabledReason ? { fast_mode_disabled_reason: emitDisabledReason } : {}),
              }) + "\n");
              proc.stdout.write(JSON.stringify({
                type: "assistant",
                session_id: "claude_sess_1",
                message: { id: "m1", role: "assistant", model: emitModel, content: [{ type: "text", text: "ok" }] },
              }) + "\n");
              proc.stdout.write(JSON.stringify({
                type: "result",
                subtype: "success",
                session_id: "claude_sess_1",
                result: "ok",
              }) + "\n");
            }
          }
        });
        return proc;
      }) as never,
    });

    try {
      // 1. Default untouched: NO --settings flag.
      const r0 = await adapter.sendUserMessage("tarobot-c1", { text: "hi", files: [] });
      expect(r0.sessionId).toBe("claude_sess_1");
      expect(spawns[0]).not.toContain("--settings");
      expect(await adapter.getSpeedState("claude_sess_1")).toMatchObject({
        live: true,
        model: "claude-opus-5-5",
        fastModeState: "off",
        fastModeDisabledReason: "sdk_opt_in_required",
        effective: "default",
        effectiveStatus: "off",
      });

      // 2. Enable Fast: relaunches worker with -r claude_sess_1 and --settings '{"fastMode":true}'.
      emitFastState = "on";
      emitDisabledReason = undefined;
      await writeFile(configPath, JSON.stringify({ engine: "claude", model: "opus", effort: "high", approvalMode: "bypass", claudeFastMode: true }), "utf8");
      await adapter.sendUserMessage("claude_sess_1", { text: "fast turn", files: [] });
      expect(spawns).toHaveLength(2);
      expect(spawns[1]).toEqual(expect.arrayContaining(["-r", "claude_sess_1", "--settings", '{"fastMode":true}']));
      expect(await adapter.getSpeedState("claude_sess_1")).toMatchObject({
        live: true,
        configured: "fast",
        effective: "fast",
        effectiveStatus: "active",
      });

      // 3. Switch to unsupported model sonnet: Claude reports fast_mode_state="off" -> fallback!
      emitModel = "claude-sonnet-5-5";
      emitFastState = "off";
      await writeFile(configPath, JSON.stringify({ engine: "claude", model: "sonnet", effort: "high", approvalMode: "bypass", claudeFastMode: true }), "utf8");
      await adapter.sendUserMessage("claude_sess_1", { text: "sonnet turn", files: [] });
      expect(spawns).toHaveLength(3);
      expect(spawns[2]).toEqual(expect.arrayContaining(["--model", "sonnet", "--settings", '{"fastMode":true}']));
      expect(await adapter.getSpeedState("claude_sess_1")).toMatchObject({
        live: true,
        model: "claude-sonnet-5-5",
        configured: "fast",
        effective: "default",
        effectiveStatus: "fallback",
      });

      // 4. Explicitly turn off (claudeFastMode: false): passes --settings '{"fastMode":false}'.
      emitModel = "claude-opus-5-5";
      emitFastState = "off";
      emitDisabledReason = "sdk_opt_in_required";
      await writeFile(configPath, JSON.stringify({ engine: "claude", model: "opus", effort: "high", approvalMode: "bypass", claudeFastMode: false }), "utf8");
      await adapter.sendUserMessage("claude_sess_1", { text: "off turn", files: [] });
      expect(spawns).toHaveLength(4);
      expect(spawns[3]).toEqual(expect.arrayContaining(["-r", "claude_sess_1", "--settings", '{"fastMode":false}']));
      expect(await adapter.getSpeedState("claude_sess_1")).toMatchObject({
        live: true,
        configured: "default",
        effective: "default",
        effectiveStatus: "off",
      });
    } finally {
      adapter.destroy();
    }
  });

  it("follows result-frame Fast state after system/init, keeps it when a result omits it, and keeps an opted-in refusal after the process ends", async () => {
    const dir = await makeTempDir("claude-speed-result-");
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "claude", model: "opus", approvalMode: "bypass", claudeFastMode: true }), "utf8");

    // Per-turn native frames: [init fast state, init reason, result fast state, result reason]; undefined = field absent.
    type Turn = { init?: string; initReason?: string; result?: string; resultReason?: string };
    let turn: Turn = {};
    let sessionCounter = 0;
    const adapter = new ClaudeStreamAdapter("claude", {
      workspacePath: dir,
      configPath,
      idleSweepIntervalMs: 0,
      historyHelper: null,
      spawnFn: ((_cmd: string, args: string[]) => {
        const resumed = args.indexOf("-r");
        const sessionId = resumed >= 0 ? args[resumed + 1]! : `claude_fast_${++sessionCounter}`;
        const proc = createFakeProcess();
        let buf = "";
        proc.stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line || (JSON.parse(line) as { type?: string }).type !== "user") continue;
            proc.stdout.write(JSON.stringify({
              type: "system", subtype: "init", session_id: sessionId, model: "claude-opus-5-5",
              ...(turn.init ? { fast_mode_state: turn.init } : {}),
              ...(turn.initReason ? { fast_mode_disabled_reason: turn.initReason } : {}),
            }) + "\n");
            proc.stdout.write(JSON.stringify({
              type: "assistant", session_id: sessionId,
              message: { id: `m${Math.random()}`, role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "OK" }] },
            }) + "\n");
            proc.stdout.write(JSON.stringify({
              type: "result", subtype: "success", session_id: sessionId, result: "OK",
              usage: { speed: turn.result === "on" ? "fast" : "standard", service_tier: "standard" },
              ...(turn.result ? { fast_mode_state: turn.result } : {}),
              ...(turn.resultReason ? { fast_mode_disabled_reason: turn.resultReason } : {}),
            }) + "\n");
          }
        });
        return proc;
      }) as never,
    });

    try {
      // Native evidence from the 2.1.337 report: init answered "on" before the account check, the result said off.
      turn = { init: "on", result: "off", resultReason: "extra_usage_disabled" };
      const first = await adapter.sendUserMessage("tarobot-fast-a", { text: "hi", files: [] });
      expect(await adapter.getSpeedState(first.sessionId)).toMatchObject({
        live: true, configured: "fast", fastModeState: "off", fastModeDisabledReason: "extra_usage_disabled", effective: "default", effectiveStatus: "fallback",
      });

      // A result without the fields does not erase the earlier answer.
      turn = {};
      await adapter.sendUserMessage(first.sessionId!, { text: "again", files: [] });
      expect(await adapter.getSpeedState(first.sessionId)).toMatchObject({ fastModeState: "off", fastModeDisabledReason: "extra_usage_disabled", effectiveStatus: "fallback" });

      // A conversation with no running process sees the kept refusal, not a confirmation.
      expect(await adapter.getSpeedState("claude_conversation_without_process")).toEqual({
        live: false, model: "claude-opus-5-5", configured: "fast", fastModeState: "off", fastModeDisabledReason: "extra_usage_disabled",
      });
      expect(await adapter.getSpeedState(undefined)).toMatchObject({ live: false, fastModeState: "off" });

      // An unsettled init answer is not kept as the account's answer.
      turn = { init: "off", initReason: "pending" };
      const pending = await adapter.sendUserMessage("tarobot-fast-b", { text: "hi", files: [] });
      expect(await adapter.getSpeedState(pending.sessionId)).toMatchObject({ fastModeState: "off", fastModeDisabledReason: "pending" });
      expect(await adapter.getSpeedState(undefined)).toMatchObject({ fastModeDisabledReason: "extra_usage_disabled" });

      // Recovery: a turn whose result reports Fast on replaces the kept refusal.
      turn = { init: "off", initReason: "extra_usage_disabled", result: "on" };
      await adapter.sendUserMessage(pending.sessionId!, { text: "credits on", files: [] });
      expect(await adapter.getSpeedState(pending.sessionId)).toMatchObject({ fastModeState: "on", effective: "fast", effectiveStatus: "active" });
      expect(await adapter.getSpeedState(undefined)).toEqual({ live: false, model: "claude-opus-5-5", configured: "fast", fastModeState: "on" });

      // The kept answer expires instead of outliving a login or plan change.
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5 * 60_000);
      try {
        expect(await adapter.getSpeedState(undefined)).toBeNull();
      } finally {
        clock.mockRestore();
      }
    } finally {
      adapter.destroy();
    }
  });

  it("leaves an active Fast reading when Claude reports cooldown, shows the cooldown fallback, and returns to active after it", async () => {
    const dir = await makeTempDir("claude-speed-cooldown-");
    const configPath = path.join(dir, "config.json");
    // Full model id: with discovery off there is no catalog to resolve an alias against the observed model.
    await writeFile(configPath, JSON.stringify({ engine: "claude", model: "claude-opus-5-5", approvalMode: "bypass", claudeFastMode: true }), "utf8");
    let resultState: string | undefined = "on";
    const adapter = new ClaudeStreamAdapter("claude", {
      workspacePath: dir,
      configPath,
      idleSweepIntervalMs: 0,
      historyHelper: null,
      spawnFn: (() => {
        const proc = createFakeProcess();
        proc.stdin.on("data", (chunk: Buffer) => {
          if (!chunk.toString("utf8").includes('"type":"user"')) return;
          proc.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude_cool", model: "claude-opus-5-5", fast_mode_state: "on" }) + "\n");
          proc.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "claude_cool", result: "OK", ...(resultState ? { fast_mode_state: resultState } : {}) }) + "\n");
        });
        return proc;
      }) as never,
    });
    const live = async () => (await adapter.getSpeedState("claude_cool"))!;
    const menu = async () => {
      const read = await speedSettings(dir, "claude", 0, { env: { TAROBOT_MODEL_DISCOVERY: "0" }, sessionBridge: { getSpeedState: live } });
      if (!read.ok) throw new Error(read.error);
      return read.settings;
    };
    try {
      await adapter.sendUserMessage("tarobot-cool", { text: "hi", files: [] });
      expect(await menu()).toMatchObject({ effective: "fast", effectiveStatus: "active", liveObserved: true });

      // Native on -> cooldown (rate-limit pause): the menu must leave "Fast in effect" and reuse the cooldown text.
      resultState = "cooldown";
      await adapter.sendUserMessage("claude_cool", { text: "again", files: [] });
      expect(await live()).toMatchObject({ live: true, fastModeState: "off", fastModeDisabledReason: "cooldown", effective: "default", effectiveStatus: "fallback" });
      expect(await menu()).toMatchObject({ configured: "fast", effective: "default", effectiveStatus: "fallback", reasonCode: "cooldown", reason: "cooldown" });
      // A temporary pause is not kept as the account's answer for conversations without a process.
      expect(await adapter.getSpeedState(undefined)).toMatchObject({ live: false, fastModeState: "on" });

      // Cooldown over: the next result reports on again.
      resultState = "on";
      await adapter.sendUserMessage("claude_cool", { text: "later", files: [] });
      expect(await menu()).toMatchObject({ effective: "fast", effectiveStatus: "active" });
    } finally {
      adapter.destroy();
    }
  });

  it("does not keep the Fast answer of a process launched without the Fast opt-in", async () => {
    const dir = await makeTempDir("claude-speed-no-optin-");
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "claude", model: "opus", approvalMode: "bypass" }), "utf8");
    const adapter = new ClaudeStreamAdapter("claude", {
      workspacePath: dir,
      configPath,
      idleSweepIntervalMs: 0,
      historyHelper: null,
      spawnFn: (() => {
        const proc = createFakeProcess();
        proc.stdin.on("data", (chunk: Buffer) => {
          if (!chunk.toString("utf8").includes('"type":"user"')) return;
          proc.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude_std", model: "claude-opus-5-5", fast_mode_state: "off", fast_mode_disabled_reason: "free" }) + "\n");
          proc.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "claude_std", result: "OK", fast_mode_state: "off", fast_mode_disabled_reason: "free" }) + "\n");
        });
        return proc;
      }) as never,
    });
    try {
      await adapter.sendUserMessage("tarobot-std", { text: "hi", files: [] });
      expect(await adapter.getSpeedState("claude_std")).toMatchObject({ live: true, configured: "", fastModeState: "off" });
      expect(await adapter.getSpeedState(undefined)).toBeNull();
    } finally {
      adapter.destroy();
    }
  });

  it("passes --settings fastMode in ProcessClaudeAdapter only when explicitly configured", async () => {
    const dir = await makeTempDir("claude-speed-proc-");
    const configPath = path.join(dir, "config.json");
    const seenArgs: string[][] = [];
    const adapter = new ProcessClaudeAdapter("claude", {
      workspacePath: dir,
      configPath,
      spawnFn: ((_cmd: string, args: string[]) => {
        seenArgs.push([...args]);
        const proc = createFakeProcess();
        setImmediate(() => {
          proc.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "c_p1", result: "ok" }) + "\n");
          proc.emit("close", 0, null);
        });
        return proc;
      }) as never,
    });

    await writeFile(configPath, JSON.stringify({ engine: "claude", approvalMode: "bypass" }), "utf8");
    await adapter.sendUserMessage("tarobot-cp1", { text: "default", files: [] });
    expect(seenArgs[0]).not.toContain("--settings");

    await writeFile(configPath, JSON.stringify({ engine: "claude", approvalMode: "bypass", claudeFastMode: true }), "utf8");
    await adapter.sendUserMessage("c_p1", { text: "fast", files: [] });
    expect(seenArgs[1]).toEqual(expect.arrayContaining(["--settings", '{"fastMode":true}']));

    await writeFile(configPath, JSON.stringify({ engine: "claude", approvalMode: "bypass", claudeFastMode: false }), "utf8");
    await adapter.sendUserMessage("c_p1", { text: "off", files: [] });
    expect(seenArgs[2]).toEqual(expect.arrayContaining(["--settings", '{"fastMode":false}']));
  });
});

describe("OMP adapter native speed tiers, conversation isolation, and session resume", () => {
  it("does not persist a cancelled cold-session tier queued behind another state write", async () => {
    const stateDir = await makeTempDir("omp-speed-expired-");
    const store = new OmpSessionStore({ stateDir, childEnv: {} });
    await store.setServiceTier(["session_a", "conversation_a"], "priority");
    const gate = Promise.withResolvers<void>();
    (store as unknown as { writeChain: Promise<void> }).writeChain = gate.promise;
    const cancel = new AbortController();
    const pending = store.setServiceTier(["session_a", "conversation_a"], "flex", { signal: cancel.signal });
    const fail = expect(pending).rejects.toThrow("gateway_call_timeout");
    cancel.abort(new Error("gateway_call_timeout"));
    gate.resolve();
    await fail;
    const reopened = new OmpSessionStore({ stateDir, childEnv: {} });
    for (const key of ["session_a", "conversation_a"]) {
      expect(await store.getRecord(key)).toMatchObject({ serviceTier: "priority" });
      expect(await reopened.getRecord(key)).toMatchObject({ serviceTier: "priority" });
    }
  });

  it("applies pre-session --service-tier, live RPC priority/ultrafast/flex/off, model rejection, resume, and conversation isolation", async () => {
    const dir = await makeTempDir("omp-speed-rpc-");
    const configPath = path.join(dir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "omp", approvalMode: "bypass" }), "utf8");

    let holdState: ((respond: () => void) => void) | undefined;
    const spawns: Array<{ args: string[]; rpcLog: string[] }> = [];

    const makeSpawn = () => ((_cmd: string, args: string[]) => {
      const proc = createFakeProcess();
      const log: string[] = [];
      spawns.push({ args: [...args], rpcLog: log });
      const tierArg = args.find(a => a.startsWith("--service-tier="))?.split("=")[1];
      let fastModeEnabled = tierArg === "priority" || tierArg === "ultrafast";
      let fastTier: "priority" | "ultrafast" | null = tierArg === "ultrafast" ? "ultrafast" : tierArg === "priority" ? "priority" : null;
      let slowModeEnabled = tierArg === "flex";
      let currentModel = {
        provider: "openai-codex",
        id: "gpt-6.2-sol",
        name: "gpt-6.2-sol",
        reasoning: true,
        input: ["text"],
        contextWindow: 200000,
        maxTokens: 16384,
        serviceTiers: ["priority", "ultrafast"],
        serviceTierCost: { flex: 0.5, priority: 2, ultrafast: 6 } as Record<string, number>,
      };
      let sessionFile = path.join(dir, "omp", "sessions", `fake-${spawns.length}.jsonl`);
      let buf = "";

      proc.stdin.on("end", () => {
        proc.kill();
      });

      queueMicrotask(() => {
        proc.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] }) + "\n");
      });

      proc.stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const cmd = JSON.parse(line) as { id?: string; type: string; [key: string]: unknown };
          log.push(cmd.type);
          const reply = (success: boolean, data?: unknown, error?: string) => {
            proc.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success, ...(data !== undefined ? { data } : {}), ...(error ? { error } : {}) }) + "\n");
          };
          const isFastActive = () => fastModeEnabled && fastTier !== null && currentModel.serviceTiers.includes(fastTier);
          if (cmd.type === "negotiate_protocol") {
            reply(true, { protocolVersion: 2 });
          } else if (cmd.type === "get_state") {
            const respond = () => reply(true, {
              sessionId: "omp_s1",
              sessionFile,
              model: currentModel,
              thinkingLevel: "high",
              isStreaming: false,
              isCompacting: false,
              isSettled: true,
              hasPendingAsyncWork: false,
              steeringMode: "one-at-a-time",
              followUpMode: "one-at-a-time",
              interruptMode: "immediate",
              autoCompactionEnabled: true,
              messageCount: 0,
              pendingMessageCount: 0,
              fastModeEnabled,
              fastModeActive: isFastActive(),
              slowModeSupported: currentModel.provider !== "deepseek",
              slowModeEnabled,
              slowModeScope: "session",
            });
            const hold = holdState;
            holdState = undefined;
            if (hold) hold(respond);
            else respond();
          } else if (cmd.type === "get_entries") {
            reply(true, { entries: [], leafId: null });
          } else if (cmd.type === "open_session" || cmd.type === "switch_session") {
            if (typeof cmd.sessionDir === "string") sessionFile = path.join(cmd.sessionDir, "session.jsonl");
            if (typeof cmd.sessionPath === "string") sessionFile = cmd.sessionPath;
            reply(true, { cancelled: false, resumed: cmd.type === "switch_session", sessionId: "omp_s1", sessionFile });
          } else if (cmd.type === "set_subagent_subscription" || cmd.type === "set_ask_dialog") {
            reply(true, {});
          } else if (cmd.type === "get_available_commands") {
            reply(true, {
              commands: [
                { name: "fast", source: "builtin", description: "Toggle fast" },
                { name: "ultrafast", source: "builtin", description: "Toggle ultrafast" },
                { name: "slow", source: "builtin", description: "Toggle slow" },
              ],
            });
          } else if (cmd.type === "set_model") {
            const provider = String(cmd.provider);
            const modelId = String(cmd.modelId);
            currentModel = provider === "deepseek"
              ? { ...currentModel, provider, id: modelId, name: modelId, serviceTiers: [], serviceTierCost: {} }
              : { ...currentModel, provider, id: modelId, name: modelId, serviceTiers: modelId === "gpt-6.2-sol" ? ["priority", "ultrafast"] : ["priority"], serviceTierCost: { flex: 0.5, priority: 2, ultrafast: 6 } };
            reply(true, currentModel);
          } else if (cmd.type === "set_fast_mode") {
            if (cmd.enabled) {
              if (!currentModel.serviceTiers.includes("priority")) {
                reply(false, undefined, "Fast mode is unavailable for the current model.");
              } else {
                fastModeEnabled = true;
                fastTier = "priority";
                slowModeEnabled = false;
                reply(true, { enabled: true, active: true });
              }
            } else {
              fastModeEnabled = false;
              fastTier = null;
              reply(true, { enabled: false, active: false });
            }
          } else if (cmd.type === "set_slow_mode") {
            if (cmd.enabled) {
              if (currentModel.provider === "deepseek") {
                reply(false, undefined, "Slow mode is unavailable for the current model.");
              } else {
                slowModeEnabled = true;
                fastModeEnabled = false;
                fastTier = null;
                reply(true, { enabled: true });
              }
            } else {
              slowModeEnabled = false;
              reply(true, { enabled: false });
            }
          } else if (cmd.type === "prompt") {
            const text = String(cmd.message ?? "");
            if (text === "/ultrafast on") {
              fastModeEnabled = true;
              fastTier = "ultrafast";
              slowModeEnabled = false;
              proc.stdout.write(JSON.stringify({ type: "command_output", text: "Ultrafast mode enabled." }) + "\n");
              reply(true, { agentInvoked: false });
              proc.stdout.write(JSON.stringify({ type: "prompt_result", id: cmd.id, agentInvoked: false, status: "completed", sessionSettled: true }) + "\n");
            } else if (text === "/fast") {
              fastModeEnabled = !fastModeEnabled;
              fastTier = fastModeEnabled ? "priority" : null;
              slowModeEnabled = false;
              proc.stdout.write(JSON.stringify({ type: "command_output", text: fastModeEnabled ? "Fast mode enabled." : "Fast mode disabled." }) + "\n");
              reply(true, { agentInvoked: false });
              proc.stdout.write(JSON.stringify({ type: "prompt_result", id: cmd.id, agentInvoked: false, status: "completed", sessionSettled: true }) + "\n");
            } else {
              reply(true, { agentInvoked: true });
              setImmediate(() => {
                proc.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "omp reply" }] } }) + "\n");
                proc.stdout.write(JSON.stringify({ type: "prompt_result", id: cmd.id, agentInvoked: true, status: "completed", sessionSettled: true }) + "\n");
              });
            }
          } else {
            reply(true, {});
          }
        }
      });
      return proc as never;
    });

    const adapter = new OmpRpcAdapter({
      launch: { command: "omp", args: [] },
      workspacePath: dir,
      stateDir: dir,
      configPath,
      childEnv: {},
      bridgeExtensionPath: null,
      spawnFn: makeSpawn(),
      killProcessTreeFn: () => undefined,
    });

    try {
      // 1. Pre-first-message conversation A picks priority; conversation B stays untouched.
      const preSet = await adapter.setSpeedState(undefined, { conversationKey: "lark:gw_convA", tier: "priority" });
      expect(preSet).toMatchObject({ ok: true, state: { live: false, configured: "priority" } });
      expect(await adapter.getSpeedState(undefined, { conversationKey: "lark:gw_convB" })).toBeNull();

      // Starting convA passes --service-tier=priority; starting convB passes NO --service-tier!
      await adapter.sendUserMessage("sessA", { text: "hello A", files: [], conversationKey: "lark:gw_convA" });
      await adapter.sendUserMessage("sessB", { text: "hello B", files: [], conversationKey: "lark:gw_convB" });
      expect(spawns[0]!.args).toContain("--service-tier=priority");
      expect(spawns[1]!.args.some(a => a.startsWith("--service-tier="))).toBe(false);
      expect(await adapter.getSpeedState("sessA", { conversationKey: "lark:gw_convA" })).toMatchObject({
        live: true, configured: "priority", effective: "priority", effectiveStatus: "active",
      });
      expect(await adapter.getSpeedState("sessB", { conversationKey: "lark:gw_convB" })).toMatchObject({
        live: true, effective: "default", effectiveStatus: "off",
      });

      // A stale model or cancelled live preflight must never send a speed mutation.
      const logBefore = spawns[0]!.rpcLog.length;
      expect(await adapter.setSpeedState("sessA", {
        conversationKey: "lark:gw_convA", tier: "flex", expectedModel: "openai-codex/gpt-6.2-astra",
      })).toMatchObject({ ok: false, error: "speed_conflict" });
      const captured = Promise.withResolvers<() => void>();
      holdState = captured.resolve;
      const stop = new AbortController();
      const commit = vi.fn();
      const late = adapter.setSpeedState("sessA", {
        conversationKey: "lark:gw_convA", tier: "flex", cancel: { signal: stop.signal, onCommitStart: commit },
      });
      const expired = expect(late).rejects.toThrow("gateway_call_timeout");
      const replyToState = await captured.promise;
      stop.abort(new Error("gateway_call_timeout"));
      replyToState();
      await expired;
      expect(commit).not.toHaveBeenCalled();
      expect(spawns[0]!.rpcLog.slice(logBefore)).toEqual(["get_state", "get_state"]);
      expect(JSON.parse(await readFile(configPath, "utf8")).ompServiceTier).toBeUndefined();

      // 2. Live change on convA: priority -> ultrafast -> flex -> off!
      const toUltra = await adapter.setSpeedState("sessA", { conversationKey: "lark:gw_convA", tier: "ultrafast" });
      expect(toUltra).toMatchObject({ ok: true, state: { configured: "ultrafast", effective: "ultrafast", effectiveStatus: "active" } });

      const toFlex = await adapter.setSpeedState("sessA", { conversationKey: "lark:gw_convA", tier: "flex" });
      expect(toFlex).toMatchObject({ ok: true, state: { configured: "flex", effective: "flex", effectiveStatus: "active" } });

      const toOff = await adapter.setSpeedState("sessA", { conversationKey: "lark:gw_convA", tier: "default" });
      expect(toOff).toMatchObject({ ok: true, state: { configured: "default", effective: "default", effectiveStatus: "off" } });

      // 3. Native /fast command still works and syncs tracked state!
      const fastCmd = await adapter.sendUserMessage("sessA", { text: "/fast", authoredText: "/fast", files: [], conversationKey: "lark:gw_convA" });
      expect(fastCmd.text).toContain("Fast mode enabled.");
      expect(await adapter.getSpeedState("sessA", { conversationKey: "lark:gw_convA" })).toMatchObject({
        live: true, configured: "priority", effective: "priority", effectiveStatus: "active",
      });

      // 4. Switch Bot model to unsupported deepseek/deepseek-v4-pro -> convA falls back and rejects enabling Fast!
      await writeFile(configPath, JSON.stringify({ engine: "omp", approvalMode: "bypass", model: "deepseek/deepseek-v4-pro" }), "utf8");
      await adapter.sendUserMessage("sessA", { text: "after switch", files: [], conversationKey: "lark:gw_convA" });
      expect(await adapter.getSpeedState("sessA", { conversationKey: "lark:gw_convA" })).toMatchObject({
        live: true,
        model: "deepseek/deepseek-v4-pro",
        effective: "default",
        effectiveStatus: "fallback",
        reasonCode: "model_unsupported",
      });
      const rejected = await adapter.setSpeedState("sessA", { conversationKey: "lark:gw_convA", tier: "priority" });
      expect(rejected).toMatchObject({ ok: false, error: "speed_model_unsupported" });
    } finally {
      await adapter.destroy();
    }

    // 5. Session resume on a fresh adapter instance re-applies persisted --service-tier=priority for sessA!
    await writeFile(configPath, JSON.stringify({ engine: "omp", approvalMode: "bypass" }), "utf8");
    const resumedAdapter = new OmpRpcAdapter({
      launch: { command: "omp", args: [] },
      workspacePath: dir,
      stateDir: dir,
      configPath,
      childEnv: {},
      bridgeExtensionPath: null,
      spawnFn: makeSpawn(),
      killProcessTreeFn: () => undefined,
    });
    try {
      await resumedAdapter.sendUserMessage("sessA", { text: "resumed turn", files: [], conversationKey: "lark:gw_convA" });
      expect(spawns.at(-1)!.args).toContain("--service-tier=priority");
    } finally {
      await resumedAdapter.destroy();
    }
  });
});

describe("speedSettings runtime with mocked Codex/Claude/OMP CLI catalogs", () => {
  it("retains the native observation on GET past the write-only deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const dir = await makeTempDir("speed-read-observation-");
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", codexServiceTier: "priority" }));
      const ready = Promise.withResolvers<void>();
      const live = Promise.withResolvers<{
        live: true; model: string; configured: "priority"; effective: "priority"; effectiveStatus: "active";
      }>();
      const read = speedSettings(dir, "codex", 0, {
        env: { TAROBOT_MODEL_DISCOVERY: "0", CODEX_HOME: dir },
        sessionBridge: { getSpeedState: () => { ready.resolve(); return live.promise; } },
      });
      await ready.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      live.resolve({ live: true, model: "gpt-6.2-sol", configured: "priority", effective: "priority", effectiveStatus: "active" });
      await expect(read).resolves.toMatchObject({ ok: true, settings: { liveObserved: true, effectiveStatus: "active" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an expired observation after waiting for the config lock with an unchanged revision", async () => {
    const dir = await makeTempDir("speed-observation-lock-");
    const file = path.join(dir, "config.json");
    const initial = JSON.stringify({ engine: "codex", model: "gpt-6.2-sol" });
    const env = { TAROBOT_MODEL_DISCOVERY: "0", CODEX_HOME: dir };
    await writeFile(file, initial);
    const read = await speedSettings(dir, "codex", 0, { env });
    if (!read.ok) throw new Error("unexpected fixture read failure");
    const locked = deferred<void>();
    const release = deferred<void>();
    const holder = withFileMutex(file, async () => { locked.resolve(); await release.promise; });
    await locked.promise;
    const observed = deferred<void>();
    const commit = vi.fn();
    const patch = { revision: read.settings.revision, tier: "default" };
    const write = () => speedSettings(dir, "codex", 0, {
      env, patch, cancel: { onCommitStart: commit },
      sessionBridge: { getSpeedState: async () => { observed.resolve(); return null; } },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const pending = write();
      await observed.promise;
      // Let the observation finish and the write join the held mutex queue.
      await new Promise<void>(resolve => setImmediate(resolve));
      vi.setSystemTime(Date.now() + 4_001);
      release.resolve();
      await expect(pending).resolves.toEqual({ ok: false, error: "speed_session_unavailable" });
      expect(await readFile(file, "utf8")).toBe(initial);
      expect(commit).not.toHaveBeenCalled();
      await expect(write()).resolves.toMatchObject({ ok: true, settings: { configured: "default" } });
      expect(commit).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await holder;
      vi.useRealTimers();
    }
  });

  it("rejects a model edit made during observation and drops cancelled observations", async () => {
    const dir = await makeTempDir("speed-observation-conflict-");
    const file = path.join(dir, "config.json");
    const env = { TAROBOT_MODEL_DISCOVERY: "0", CODEX_HOME: dir };
    const initial = { engine: "codex", model: "gpt-6.2-sol" };
    await writeFile(file, JSON.stringify(initial));
    const read = await speedSettings(dir, "codex", 0, { env });
    if (!read.ok) throw new Error("unexpected fixture read failure");
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<null>();
    const patch = { revision: read.settings.revision, tier: "priority" };
    const write = speedSettings(dir, "codex", 0, {
      env, patch, sessionBridge: { getSpeedState: () => { started.resolve(); return hold.promise; } },
    });
    await started.promise;
    await withFileMutex(file, () => writeFile(file, JSON.stringify({ ...initial, model: "gpt-6.2-astra" })));
    hold.resolve(null);
    await expect(write).resolves.toMatchObject({ ok: false, error: "speed_conflict" });

    const waiting = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<null>();
    const cancel = new AbortController();
    const commit = vi.fn();
    const second = speedSettings(dir, "codex", 0, {
      env, patch, cancel: { signal: cancel.signal, onCommitStart: commit },
      sessionBridge: { getSpeedState: () => { waiting.resolve(); return delayed.promise; } },
    });
    const expired = expect(second).rejects.toThrow("gateway_call_timeout");
    await waiting.promise;
    cancel.abort(new Error("gateway_call_timeout"));
    await expired;
    delayed.resolve(null);
    expect(commit).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ...initial, model: "gpt-6.2-astra" });
  });

  it("handles Codex 0.172.0 per-model tiers, model-switch fallback, and older Codex CLI", async () => {
    const dir = await makeTempDir("speed-codex-catalog-");
    const fakeCodex = await writeExecutableScript(dir, "fake-codex.mjs", `#!/usr/bin/env node
import readline from "node:readline";
const legacy = process.env.FAKE_CODEX_LEGACY === "1";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-fake" } }));
  } else if (msg.method === "model/list") {
    const data = legacy
      ? [{ id: "gpt-5.4", model: "gpt-5.4", displayName: "gpt-5.4", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }]
      : [
          {
            id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "gpt-6.2-sol", isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            serviceTiers: [
              { id: "priority", name: "Fast", description: "2x speed, increased usage" },
              { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses." },
            ],
            defaultServiceTier: null,
          },
          {
            id: "gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "gpt-6.2-astra",
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
            defaultServiceTier: null,
          },
        ];
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data } }));
  }
});
`);

    const env = { ...process.env, TAROBOT_MODEL_DISCOVERY: "1", CODEX_EXECUTABLE: fakeCodex };
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", effort: "high" }), "utf8");

    const solRead = await speedSettings(dir, "codex", 0, { env });
    expect(solRead.ok).toBe(true);
    if (!solRead.ok) throw new Error("unexpected");
    expect(solRead.settings.capabilitySource).toBe("cli_catalog");
    expect(solRead.settings.tiers.map(t => [t.id, t.label, t.eligible])).toEqual([
      ["default", "Standard", true],
      ["priority", "Fast", true],
      ["ultrafast", "Ultrafast", true],
    ]);

    // An observation from an attached conversation must not own the Bot config mutex.
    const observe = Promise.withResolvers<null>();
    const entered = Promise.withResolvers<void>();
    const inFlight = speedSettings(dir, "codex", 0, {
      env, patch: { revision: solRead.settings.revision, tier: "ultrafast" },
      sessionBridge: { getSpeedState: () => { entered.resolve(); return observe.promise; } },
    });
    await entered.promise;
    const competingWriter = vi.fn();
    const competing = withFileMutex(path.join(dir, "config.json"), async () => { competingWriter(); });
    try {
      await vi.waitFor(() => expect(competingWriter).toHaveBeenCalledOnce(), { timeout: 500 });
    } finally {
      observe.resolve(null);
      await competing;
      await inFlight;
    }
    const ultraOn = await inFlight;
    expect(ultraOn.ok).toBe(true);
    if (!ultraOn.ok) throw new Error("unexpected");
    expect(ultraOn.settings).toMatchObject({ configured: "ultrafast", effective: "ultrafast", effectiveStatus: "active" });

    // Switch model to gpt-6.2-astra while a previous live session had reported gpt-6.2-sol -> IMMEDIATELY shows fallback!
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-astra", effort: "high", codexServiceTier: "ultrafast" }), "utf8");
    const astraFallback = await speedSettings(dir, "codex", 0, {
      env,
      sessionBridge: {
        getSpeedState: async () => ({ live: true, model: "gpt-6.2-sol", configured: "ultrafast", effective: "ultrafast", effectiveStatus: "active" }),
      },
    });
    expect(astraFallback.ok).toBe(true);
    if (!astraFallback.ok) throw new Error("unexpected");
    expect(astraFallback.settings).toMatchObject({
      model: "gpt-6.2-astra",
      configured: "ultrafast",
      effective: "default",
      effectiveStatus: "fallback",
      reasonCode: "tier_unsupported_for_model",
    });
    expect(astraFallback.settings.tiers.find(t => t.id === "ultrafast")?.eligible).toBe(false);
    expect(astraFallback.settings.tiers.find(t => t.id === "priority")?.eligible).toBe(true);

    // Attempting to select Ultrafast on gpt-6.2-astra is rejected cleanly.
    const rejectUltra = await speedSettings(dir, "codex", 0, {
      env,
      patch: { revision: astraFallback.settings.revision, tier: "ultrafast" },
    });
    expect(rejectUltra).toMatchObject({ ok: false, error: "speed_tier_unsupported" });

    // Older Codex CLI without serviceTiers preserves Fast without fabricating Ultrafast.
    resetModelDiscoveryCacheForTest();
    const legacyEnv = { ...env, FAKE_CODEX_LEGACY: "1" };
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-5.4", effort: "high" }), "utf8");
    const legacyRead = await speedSettings(dir, "codex", 0, { env: legacyEnv });
    expect(legacyRead.ok).toBe(true);
    if (!legacyRead.ok) throw new Error("unexpected");
    expect(legacyRead.settings.tiers.map(t => t.id)).toEqual(["default", "priority"]);

    // Inherited CODEX_HOME/config.toml service_tier="fast" can be explicitly turned off to "default" without editing config.toml!
    resetModelDiscoveryCacheForTest();
    const codexHome = path.join(dir, "codex-home");
    await mkdir(codexHome, { recursive: true });
    const tomlPath = path.join(codexHome, "config.toml");
    const originalToml = 'model = "gpt-6.2-sol"\nservice_tier = "fast"\n';
    await writeFile(tomlPath, originalToml, "utf8");
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", effort: "high" }), "utf8");
    const inheritedEnv = { ...env, CODEX_HOME: codexHome };
    const inheritedRead = await speedSettings(dir, "codex", 0, { env: inheritedEnv });
    expect(inheritedRead.ok).toBe(true);
    if (!inheritedRead.ok) throw new Error("unexpected");
    expect(inheritedRead.settings).toMatchObject({
      configured: "",
      effective: "priority",
      effectiveStatus: "active",
    });
    const turnOffInherited = await speedSettings(dir, "codex", 0, {
      env: inheritedEnv,
      patch: { revision: inheritedRead.settings.revision, tier: "default" },
    });
    expect(turnOffInherited.ok).toBe(true);
    if (!turnOffInherited.ok) throw new Error("unexpected");
    expect(turnOffInherited.settings).toMatchObject({
      configured: "default",
      effective: "default",
      effectiveStatus: "off",
    });
    expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")).codexServiceTier).toBe("default");
    expect(await readFile(tomlPath, "utf8")).toBe(originalToml);
  });

  it("handles Claude 2.1.334 [1m] eligibility, sonnet ineligibility, org_disabled, model-switch fallback, and older Claude CLI", async () => {
    const dir = await makeTempDir("speed-claude-catalog-");
    const fakeClaude = await writeExecutableScript(dir, "fake-claude.mjs", `#!/usr/bin/env node
import readline from "node:readline";
const mode = process.env.FAKE_CLAUDE_MODE || "modern";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    const response = mode === "legacy"
      ? { models: [{ value: "opus", displayName: "Opus", supportedEffortLevels: ["high"] }] }
      : {
          fast_mode_state: "off",
          fast_mode_disabled_reason: mode === "org_disabled" ? "org_disabled" : "sdk_opt_in_required",
          models: [
            { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
            { value: "opus", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
            { value: "sonnet", displayName: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5", supportedEffortLevels: ["high"] },
          ],
        };
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response } }));
  }
});
`);

    const env = { ...process.env, TAROBOT_MODEL_DISCOVERY: "1", CLAUDE_EXECUTABLE: fakeClaude };

    // 1. claude-opus-5-5[1m] matches resolvedModel -> Fast eligible!
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "claude-opus-5-5[1m]", effort: "high" }), "utf8");
    const opus1m = await speedSettings(dir, "claude", 0, { env });
    expect(opus1m.ok).toBe(true);
    if (!opus1m.ok) throw new Error("unexpected");
    expect(opus1m.settings.tiers.find(t => t.id === "fast")?.eligible).toBe(true);
    expect(opus1m.settings.reasonCode).toBe("sdk_opt_in_required");

    // 2. sonnet -> Fast ineligible (model_unsupported), write rejected!
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "sonnet", effort: "high" }), "utf8");
    const sonnetRead = await speedSettings(dir, "claude", 0, { env });
    expect(sonnetRead.ok).toBe(true);
    if (!sonnetRead.ok) throw new Error("unexpected");
    expect(sonnetRead.settings.reasonCode).toBe("model_unsupported");
    expect(sonnetRead.settings.tiers.find(t => t.id === "fast")?.eligible).toBe(false);
    const sonnetWrite = await speedSettings(dir, "claude", 0, {
      env,
      patch: { revision: sonnetRead.settings.revision, tier: "fast" },
    });
    expect(sonnetWrite).toMatchObject({ ok: false, error: "speed_model_unsupported" });

    // 3. Model switched from opus (live Fast active) to sonnet with claudeFastMode=true -> immediate fallback!
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "sonnet", effort: "high", claudeFastMode: true }), "utf8");
    const switchedFallback = await speedSettings(dir, "claude", 0, {
      env,
      sessionBridge: {
        getSpeedState: async () => ({ live: true, model: "claude-opus-5-5", configured: "fast", effective: "fast", effectiveStatus: "active", fastModeState: "on" }),
      },
    });
    expect(switchedFallback.ok).toBe(true);
    if (!switchedFallback.ok) throw new Error("unexpected");
    expect(switchedFallback.settings).toMatchObject({
      model: "sonnet",
      configured: "fast",
      effective: "default",
      effectiveStatus: "fallback",
      reasonCode: "model_unsupported",
    });

    // 4. org_disabled blocks enabling Fast, but turning OFF still works!
    resetModelDiscoveryCacheForTest();
    const orgEnv = { ...env, FAKE_CLAUDE_MODE: "org_disabled" };
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "opus", claudeFastMode: true }), "utf8");
    const orgRead = await speedSettings(dir, "claude", 0, { env: orgEnv });
    expect(orgRead.ok).toBe(true);
    if (!orgRead.ok) throw new Error("unexpected");
    expect(orgRead.settings.effectiveStatus).toBe("fallback");
    expect(orgRead.settings.reasonCode).toBe("org_disabled");
    expect(orgRead.settings.tiers.find(t => t.id === "fast")?.eligible).toBe(false);
    const orgTurnOff = await speedSettings(dir, "claude", 0, {
      env: orgEnv,
      patch: { revision: orgRead.settings.revision, tier: "default" },
    });
    expect(orgTurnOff.ok).toBe(true);

    // 4b. extra_usage_disabled (real Claude 2.1.334 billing gate) classifies as billing_unavailable and falls back cleanly.
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "opus", claudeFastMode: true }), "utf8");
    const billingObserved = await speedSettings(dir, "claude", 0, {
      env,
      sessionBridge: {
        getSpeedState: async () => ({
          live: true,
          model: "claude-opus-5-5",
          configured: "fast",
          effective: "default",
          effectiveStatus: "fallback",
          fastModeState: "off",
          fastModeDisabledReason: "extra_usage_disabled",
          reasonCode: "session_fallback",
        }),
      },
    });
    expect(billingObserved.ok).toBe(true);
    if (!billingObserved.ok) throw new Error("unexpected");
    expect(billingObserved.settings).toMatchObject({
      effective: "default",
      effectiveStatus: "fallback",
      reasonCode: "billing_unavailable",
      reason: "extra_usage_disabled",
    });

    // 5. Older Claude CLI without fast_mode metadata -> supported: false, turning off still allowed.
    resetModelDiscoveryCacheForTest();
    const legacyEnv = { ...env, FAKE_CLAUDE_MODE: "legacy" };
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "opus", claudeFastMode: true }), "utf8");
    const legacyRead = await speedSettings(dir, "claude", 0, { env: legacyEnv });
    expect(legacyRead.ok).toBe(true);
    if (!legacyRead.ok) throw new Error("unexpected");
    expect(legacyRead.settings.supported).toBe(false);
    expect(legacyRead.settings.reasonCode).toBe("cli_capability_unavailable");
    const legacyTurnOff = await speedSettings(dir, "claude", 0, {
      env: legacyEnv,
      patch: { revision: legacyRead.settings.revision, tier: "default" },
    });
    expect(legacyTurnOff.ok).toBe(true);
  });

  it("never reports cold Claude Fast as active: available stays unverified, a native refusal disables it with a readable reason", async () => {
    const dir = await makeTempDir("speed-claude-cold-");
    const fakeClaude = await writeExecutableScript(dir, "fake-claude.mjs", `#!/usr/bin/env node
import readline from "node:readline";
const reason = process.env.FAKE_CLAUDE_REASON || "sdk_opt_in_required";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {
      fast_mode_state: "off",
      fast_mode_disabled_reason: reason,
      models: [
        { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
        { value: "opus", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
        { value: "sonnet", displayName: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5", supportsFastMode: true, supportedEffortLevels: ["high"] },
      ],
    } } }));
  }
});
`);
    const env = { ...process.env, TAROBOT_MODEL_DISCOVERY: "1", CLAUDE_EXECUTABLE: fakeClaude };
    const config = (value: Record<string, unknown>) => writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "opus", ...value }), "utf8");
    const read = async (sessionBridge?: SpeedSessionBridge, readEnv: NodeJS.ProcessEnv = env) => {
      const result = await speedSettings(dir, "claude", 0, { env: readEnv, ...(sessionBridge ? { sessionBridge } : {}) });
      if (!result.ok) throw new Error(result.error);
      return result.settings;
    };

    // Available path: Fast selected, no running process -> saved but unverified, never "active"; still selectable.
    await config({ claudeFastMode: true });
    const cold = await read();
    expect(cold).toMatchObject({ configured: "fast", effective: "fast", effectiveStatus: "unverified", reasonCode: "no_live_session", capabilitySource: "cli_catalog" });
    expect(cold.liveObserved).toBeUndefined();
    expect(cold.tiers.find(t => t.id === "fast")).toMatchObject({ eligible: true });
    // A kept native acceptance from another conversation is not this conversation's confirmation either.
    const keptOn = await read({ getSpeedState: async () => ({ live: false, model: "claude-opus-5-5", configured: "fast", fastModeState: "on" }) });
    expect(keptOn).toMatchObject({ effectiveStatus: "unverified", reasonCode: "no_live_session" });
    // Only this conversation's running process confirms it.
    const live = await read({ getSpeedState: async () => ({ live: true, model: "claude-opus-5-5", configured: "fast", effective: "fast", effectiveStatus: "active", fastModeState: "on" }) });
    expect(live).toMatchObject({ effectiveStatus: "active", liveObserved: true, capabilitySource: "live_session" });

    // Disabled path: Claude refused Fast on a real turn (extra_usage_disabled) and that process has ended.
    const refusal = { live: false as const, model: "claude-opus-5-5", configured: "fast" as const, fastModeState: "off" as const, fastModeDisabledReason: "extra_usage_disabled" };
    const refused = await read({ getSpeedState: async () => refusal });
    expect(refused).toMatchObject({ configured: "fast", effective: "default", effectiveStatus: "fallback", reasonCode: "billing_unavailable", reason: "extra_usage_disabled" });
    expect(refused.tiers.find(t => t.id === "fast")).toMatchObject({ eligible: false, reason: "extra_usage_disabled" });
    // Re-enabling from Standard is refused with the native reason; turning Fast off still works.
    await config({ claudeFastMode: false });
    const standard = await read({ getSpeedState: async () => refusal });
    expect(standard).toMatchObject({ effectiveStatus: "off", reasonCode: "billing_unavailable" });
    await expect(speedSettings(dir, "claude", 0, { env, sessionBridge: { getSpeedState: async () => refusal }, patch: { revision: standard.revision, tier: "fast" } }))
      .resolves.toEqual({ ok: false, error: "speed_unsupported", detail: "extra_usage_disabled" });
    expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")).claudeFastMode).toBe(false);
    // A refusal kept for another model does not decide this one.
    await config({ claudeFastMode: true });
    const otherModel = await read({ getSpeedState: async () => ({ ...refusal, model: "claude-sonnet-5-5" }) });
    expect(otherModel).toMatchObject({ effectiveStatus: "unverified", reasonCode: "no_live_session" });

    // The handshake's own native account answers block Fast with their native meaning.
    for (const [reason, reasonCode] of [["free", "billing_unavailable"], ["preference", "org_disabled"], ["model_not_allowed", "model_unsupported"]] as const) {
      resetModelDiscoveryCacheForTest();
      const blocked = await read(undefined, { ...env, FAKE_CLAUDE_REASON: reason });
      expect(blocked, reason).toMatchObject({ effective: "default", effectiveStatus: "fallback", reasonCode });
      expect(blocked.tiers.find(t => t.id === "fast")?.eligible, reason).toBe(false);
    }
  });

  it("handles OMP 19.4.1 catalog cost multipliers, conversation scoping, and unsupported DeepSeek models", async () => {
    const dir = await makeTempDir("speed-omp-catalog-");
    const fakeOmp = await writeExecutableScript(dir, "fake-omp.mjs", `#!/usr/bin/env node
import readline from "node:readline";
console.log(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  const reply = (data) => console.log(JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data }));
  if (cmd.type === "negotiate_protocol") reply({ protocolVersion: 2 });
  else if (cmd.type === "get_available_models") {
    reply({
      models: [
        { provider: "openai-codex", id: "gpt-6.2-sol", name: "gpt-6.2-sol", reasoning: true, serviceTiers: ["priority", "ultrafast"], serviceTierCost: { flex: 0.5, priority: 2, ultrafast: 6 } },
        { provider: "deepseek", id: "deepseek-v4-pro", name: "deepseek-v4-pro", reasoning: true },
      ],
    });
  } else if (cmd.type === "get_state") {
    reply({
      model: { provider: "openai-codex", id: "gpt-6.2-sol", serviceTiers: ["priority", "ultrafast"], serviceTierCost: { flex: 0.5, priority: 2, ultrafast: 6 } },
      thinkingLevel: "high",
      fastModeEnabled: false,
      fastModeActive: false,
      slowModeSupported: true,
      slowModeEnabled: false,
      slowModeScope: "session",
    });
  } else {
    reply({});
  }
});
`);

    const env = { ...process.env, TAROBOT_MODEL_DISCOVERY: "1", OMP_EXECUTABLE: fakeOmp };
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "omp", model: "openai-codex/gpt-6.2-sol", effort: "high" }), "utf8");

    const solConv = await speedSettings(dir, "omp", 0, {
      env,
      conversationScoped: true,
      sessionBridge: {
        getSpeedState: async () => null,
        setSpeedState: async (tier) => ({ ok: true, state: { live: false, configured: tier } }),
      },
    });
    expect(solConv.ok).toBe(true);
    if (!solConv.ok) throw new Error("unexpected");
    expect(solConv.settings.scope).toBe("conversation");
    expect(solConv.settings.tiers.map(t => [t.id, t.costMultiplier, t.eligible])).toEqual([
      ["default", undefined, true],
      ["priority", 2, true],
      ["ultrafast", 6, true],
      ["flex", 0.5, true],
    ]);

    // DeepSeek model in OMP has no service tiers -> model_unsupported!
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "omp", model: "deepseek/deepseek-v4-pro", effort: "high" }), "utf8");
    const dsConv = await speedSettings(dir, "omp", 0, { env, conversationScoped: true });
    expect(dsConv.ok).toBe(true);
    if (!dsConv.ok) throw new Error("unexpected");
    expect(dsConv.settings.reasonCode).toBe("model_unsupported");
    expect(dsConv.settings.tiers.find(t => t.id === "priority")?.eligible).toBe(false);
    expect(dsConv.settings.tiers.find(t => t.id === "ultrafast")?.eligible).toBe(false);
  });
});

describe("speedSettings runtime, Hub routes, and older worker degradation", () => {
  it("keeps speed independent of model/effort, enforces eligibility, and handles unsupported engines", async () => {
    const dir = await makeTempDir("speed-settings-unit-");
    const env = { ...process.env, TAROBOT_MODEL_DISCOVERY: "0" };

    // 1. Kimi (unsupported engine)
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "kimi", model: "kimi-k2.6", effort: "high" }), "utf8");
    const kimiRead = await speedSettings(dir, "kimi", 0, { env });
    expect(kimiRead.ok).toBe(true);
    if (kimiRead.ok) {
      expect(kimiRead.settings.supported).toBe(false);
      expect(kimiRead.settings.reasonCode).toBe("engine_unsupported");
      expect(kimiRead.settings.tiers).toEqual([]);
    }
    const kimiWrite = await speedSettings(dir, "kimi", 0, { env, patch: { revision: kimiRead.ok ? kimiRead.settings.revision : "0".repeat(64), tier: "priority" } });
    expect(kimiWrite).toEqual({ ok: false, error: "speed_unsupported" });

    // 2. Claude with model=opus & effort=xhigh -> changing speed never mutates model or effort, and rejects ultrafast!
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "opus", effort: "xhigh" }), "utf8");
    const claudeBefore = await speedSettings(dir, "claude", 0, { env });
    expect(claudeBefore.ok).toBe(true);
    if (!claudeBefore.ok) throw new Error("unexpected");
    expect(claudeBefore.settings.effectiveStatus).toBe("off");
    expect(claudeBefore.settings.tiers.map(t => t.id)).toEqual(["default", "fast"]);

    const claudeUltra = await speedSettings(dir, "claude", 0, {
      env,
      patch: { revision: claudeBefore.settings.revision, tier: "ultrafast" },
    });
    expect(claudeUltra).toEqual({ ok: false, error: "speed_tier_unsupported" });

    const claudeOn = await speedSettings(dir, "claude", 0, {
      env,
      patch: { revision: claudeBefore.settings.revision, tier: "fast" },
    });
    expect(claudeOn.ok).toBe(true);
    const savedCfg = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"));
    expect(savedCfg).toMatchObject({ engine: "claude", model: "opus", effort: "xhigh", claudeFastMode: true });

    // Stale revision rejected!
    const stale = await speedSettings(dir, "claude", 0, {
      env,
      patch: { revision: claudeBefore.settings.revision, tier: "default" },
    });
    expect(stale).toEqual({ ok: false, error: "speed_conflict" });

    // Explicit turn-off persists claudeFastMode: false!
    if (!claudeOn.ok) throw new Error("unexpected");
    const claudeOff = await speedSettings(dir, "claude", 0, {
      env,
      patch: { revision: claudeOn.settings.revision, tier: "default" },
    });
    expect(claudeOff.ok).toBe(true);
    expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")).claudeFastMode).toBe(false);

    // Legacy /config card action "fast: on" for Claude MUST NOT write claudeFastMode without cost confirmation!
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "opus", effort: "xhigh" }), "utf8");
    const cardNotice = await applyCoreConfigCardAction(
      dir,
      { cctb_lark: "config", action: "fast", value: "on", conversationKey: "lark:gw_cfg_1" },
      "en",
    );
    expect(cardNotice).toContain("No setting was changed yet");
    expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")).claudeFastMode).toBeUndefined();

    // /config form submission defaults fast="keep" so changing only locale/approval preserves inherited & explicit multi-tier speeds!
    const prevCodexHome = process.env.CODEX_HOME;
    const codexHome = path.join(dir, "cfg-codex-home");
    await mkdir(codexHome, { recursive: true });
    const tomlPath = path.join(codexHome, "config.toml");
    const originalToml = 'model = "gpt-6.2-sol"\nservice_tier = "ultrafast"\n';
    await writeFile(tomlPath, originalToml, "utf8");
    process.env.CODEX_HOME = codexHome;
    try {
      // 1. New /config form (fast_keep_v1): inherited Codex Ultrafast preserved when saving only locale & approval
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", locale: "zh" }), "utf8");
      await applyCoreConfigCardAction(
        dir,
        { cctb_lark: "config", action: "submit", value: "fast_keep_v1", conversationKey: "lark:gw_cfg_1" },
        "zh",
        { engine: "codex", fast: "keep", yolo: "off", locale: "en" },
      );
      const savedInherited = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"));
      expect(savedInherited.locale).toBe("en");
      expect(savedInherited.approvalMode).toBe("normal");
      expect(savedInherited.codexServiceTier).toBeUndefined();
      expect(await readFile(tomlPath, "utf8")).toBe(originalToml);

      // 2. New /config form (fast_keep_v1): explicit Codex ultrafast & flex preserved when saving only locale
      for (const tier of ["ultrafast", "flex"] as const) {
        await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", codexServiceTier: tier, locale: "zh" }), "utf8");
        await applyCoreConfigCardAction(
          dir,
          { cctb_lark: "config", action: "submit", value: "fast_keep_v1", conversationKey: "lark:gw_cfg_1" },
          "zh",
          { engine: "codex", fast: "keep", yolo: "on", locale: "ja" },
        );
        const savedExplicit = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"));
        expect(savedExplicit).toMatchObject({ locale: "ja", approvalMode: "full-auto", codexServiceTier: tier });
      }

      // 3. New /config form (fast_keep_v1): explicitly choosing fast="off" still turns off inherited Codex Ultrafast to "default"
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", locale: "zh" }), "utf8");
      await applyCoreConfigCardAction(
        dir,
        { cctb_lark: "config", action: "submit", value: "fast_keep_v1", conversationKey: "lark:gw_cfg_1" },
        "zh",
        { engine: "codex", fast: "off", yolo: "off", locale: "en" },
      );
      expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"))).toMatchObject({
        locale: "en",
        codexServiceTier: "default",
      });
      expect(await readFile(tomlPath, "utf8")).toBe(originalToml);

      // 4. New /config form (fast_keep_v1): explicit Claude Fast preserved when fast="keep", turned off when fast="off"
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "opus", claudeFastMode: true, locale: "zh" }), "utf8");
      await applyCoreConfigCardAction(
        dir,
        { cctb_lark: "config", action: "submit", value: "fast_keep_v1", conversationKey: "lark:gw_cfg_1" },
        "zh",
        { engine: "claude", fast: "keep", yolo: "off", locale: "en" },
      );
      expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"))).toMatchObject({
        locale: "en",
        claudeFastMode: true,
      });
      await applyCoreConfigCardAction(
        dir,
        { cctb_lark: "config", action: "submit", value: "fast_keep_v1", conversationKey: "lark:gw_cfg_1" },
        "en",
        { engine: "claude", fast: "off", yolo: "off", locale: "en" },
      );
      expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"))).toMatchObject({
        locale: "en",
        claudeFastMode: false,
      });

      // 5. Historical pre-upgrade /config card (NO fast_keep_v1 marker, prefilled fast="off"):
      // saving only locale MUST NEVER turn off Claude Fast or Codex Ultrafast!
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "claude", model: "opus", claudeFastMode: true, locale: "zh" }), "utf8");
      await applyCoreConfigCardAction(
        dir,
        { cctb_lark: "config", action: "submit", conversationKey: "lark:gw_cfg_1" },
        "zh",
        { engine: "claude", fast: "off", yolo: "off", locale: "en" },
      );
      expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"))).toMatchObject({
        locale: "en",
        claudeFastMode: true,
      });

      await writeFile(path.join(dir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", codexServiceTier: "ultrafast", locale: "zh" }), "utf8");
      await applyCoreConfigCardAction(
        dir,
        { cctb_lark: "config", action: "submit", conversationKey: "lark:gw_cfg_1" },
        "zh",
        { engine: "codex", fast: "off", yolo: "off", locale: "en" },
      );
      expect(JSON.parse(await readFile(path.join(dir, "config.json"), "utf8"))).toMatchObject({
        locale: "en",
        codexServiceTier: "ultrafast",
      });
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it("exposes GET/PUT /api/bots/:id/speed on Hub, advertises capability, and degrades cleanly on older Bot workers", async () => {
    const prevDiscovery = process.env.TAROBOT_MODEL_DISCOVERY;
    process.env.TAROBOT_MODEL_DISCOVERY = "0";
    const root = await makeTempDir("hub-speed-route-");
    const botDir = path.join(root, "bot");
    await mkdir(botDir, { recursive: true });
    await writeFile(path.join(botDir, "config.json"), JSON.stringify({ engine: "codex", model: "gpt-6.2-sol", effort: "high" }), "utf8");

    const hub = await HubServer.start({ stateDir: path.join(root, "hub") });
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,engine,model,effort,secret_hash) VALUES('alpha','Alpha','codex','gpt-6.2-sol','high',?)", [hashSecret(secret)]);
    const channel = await attachGateway({
      stateDir: botDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      botId: "alpha",
      secret,
      engine: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      runtime: createCoreServiceRuntime(),
      bridge: { handleAuthorizedMessage: async () => ({ text: "ok" }) },
    });
    let ownerWs: WebSocket | undefined;
    try {
      const conv = await hub.store.createConversation("owner", ["alpha"], "Speed chat", "speed");
      const owner = await connectHubOwner(hub);
      ownerWs = owner.ws;
      expect(owner.serverCapabilities).toContain(SPEED_SETTINGS_CAPABILITY);

      const getRes = await fetch(`${hub.url}/api/bots/alpha/speed?conversationId=${encodeURIComponent(conv.id)}`, {
        headers: { Authorization: `Bearer ${owner.token}` },
      });
      expect(getRes.status).toBe(200);
      const before = speedSettingsSchema.parse(await getRes.json());
      expect(before.engine).toBe("codex");
      expect(before.scope).toBe("bot");
      expect(before.effectiveStatus).toBe("off");

      const putRes = await fetch(`${hub.url}/api/bots/alpha/speed`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ revision: before.revision, tier: "priority", conversationId: conv.id }),
      });
      expect(putRes.status).toBe(200);
      const after = speedSettingsSchema.parse(await putRes.json());
      expect(after.configured).toBe("priority");
      expect(JSON.parse(await readFile(path.join(botDir, "config.json"), "utf8"))).toMatchObject({
        model: "gpt-6.2-sol",
        effort: "high",
        codexServiceTier: "priority",
      });

      // Exercise the real gateway deadline with no live bridge RPC at all.
      const file = path.join(botDir, "config.json");
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const held = withFileMutex(file, async () => { locked.resolve(); await release.promise; });
      await locked.promise;
      const rpc = hub as unknown as {
        callBot(id: string, method: string, params: unknown, timeout?: number): Promise<unknown>;
      };
      const originalCall = rpc.callBot.bind(rpc);
      const callBot = vi.spyOn(rpc, "callBot").mockImplementation((id, method, params, timeout) =>
        originalCall(id, method, params, method === "speed.set" ? 600 : timeout));

      try {
        const timedOut = await fetch(`${hub.url}/api/bots/alpha/speed`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ revision: after.revision, tier: "default", conversationId: conv.id }),
        });
        expect(timedOut.status).toBe(504);
      } finally {
        release.resolve();
        await held;
        callBot.mockRestore();
      }
      // Drain the same mutex so a timed-out write cannot race past the readback.
      await withFileMutex(file, async () => undefined);
      const reread = await fetch(`${hub.url}/api/bots/alpha/speed`, { headers: { Authorization: `Bearer ${owner.token}` } });
      expect(await reread.json()).toMatchObject({ configured: "priority", revision: after.revision });
      expect(JSON.parse(await readFile(file, "utf8")).codexServiceTier).toBe("priority");

      // Unknown conversationId rejected cleanly
      const badConv = await fetch(`${hub.url}/api/bots/alpha/speed?conversationId=nonexistent`, {
        headers: { Authorization: `Bearer ${owner.token}` },
      });
      expect(badConv.status).toBe(404);

      // Simulate an older worker that did not advertise speed.settings.v1 -> Hub returns 404 speed_unsupported!
      const workerEntry = (hub as unknown as { bots: Map<string, { speedSettings: boolean }> }).bots.get("alpha");
      expect(workerEntry?.speedSettings).toBe(true);
      workerEntry!.speedSettings = false;
      const legacyRes = await fetch(`${hub.url}/api/bots/alpha/speed`, {
        headers: { Authorization: `Bearer ${owner.token}` },
      });
      expect(legacyRes.status).toBe(404);

      // Non-owner member is rejected with 403!
      workerEntry!.speedSettings = true;
      await hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
      const memberRes = await fetch(`${hub.url}/api/bots/alpha/speed`, {
        headers: { Authorization: `Bearer ${owner.token}` },
      });
      expect(memberRes.status).toBe(403);
    } finally {
      ownerWs?.terminate();
      await channel.disconnect();
      await hub.close();
      if (prevDiscovery === undefined) delete process.env.TAROBOT_MODEL_DISCOVERY;
      else process.env.TAROBOT_MODEL_DISCOVERY = prevDiscovery;
    }
  });
});
