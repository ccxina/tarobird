import { answerFakeCodexModelList } from "./helpers/codex-fake-catalog.js";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectEngineCli } from "../src/runtime/engine-cli-fingerprint.js";
import { EngineCliWatcher } from "../src/runtime/engine-cli-watcher.js";
import { withBridgeTurnLock } from "../src/runtime/turn-lock.js";
import { Bridge } from "../src/runtime/bridge.js";
import { SessionManager } from "../src/runtime/session-manager.js";
import { SessionStore } from "../src/state/session-store.js";
import { CronStore } from "../src/state/cron-store.js";
import { CronScheduler } from "../src/runtime/cron-scheduler.js";
import { CodexAppServerAdapter } from "../src/codex/app-server-adapter.js";
import { ClaudeStreamAdapter } from "../src/codex/claude-stream-adapter.js";
import type { CodexAdapter } from "../src/codex/adapter.js";
import { ReceiptDeferredError } from "../src/core/types.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { attachGateway } from "../src/gateway/service.js";
import { GatewayChannel } from "../src/gateway/channel.js";
import { GatewayReceipts } from "../src/gateway/receipts.js";
import type { GatewayTransport } from "../src/gateway/transport.js";
import { JsonStore } from "../src/state/json-store.js";
import { hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { BotManager } from "../src/hub/bot-manager.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function until(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 25_000,
  label = "condition_timeout",
  onTimeout?: () => Promise<string> | string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) {
      const detail = onTimeout ? `\n${await onTimeout()}` : "";
      throw new Error(`${label}${detail}`);
    }
    await new Promise(resolve => setTimeout(resolve, 35));
  }
}

function fakeChild(pid = 10_000): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, { pid, exitCode: null, signalCode: null, connected: true });
  return child;
}

/** Writes an executable synthetic Codex app-server CLI script.
 * Keeps version string constant ("0.172.0") so same-path, same-version reinstalls
 * are genuinely tested; `gen` identifies which installed generation ran each turn. */
async function writeSyntheticCodexCli(
  filePath: string,
  options: { gen: string; logFile: string; gateFile?: string; stallThreadStartFile?: string; holdThreadStartFile?: string; atomicReplace?: boolean },
): Promise<void> {
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
import readline from "node:readline";

const GEN = ${JSON.stringify(options.gen)};
const LOG_FILE = ${JSON.stringify(options.logFile)};
const GATE_FILE = ${JSON.stringify(options.gateFile ?? "")};
const STALL_THREAD_START_FILE = ${JSON.stringify(options.stallThreadStartFile ?? "")};
const HOLD_THREAD_START_FILE = ${JSON.stringify(options.holdThreadStartFile ?? "")};

if (process.argv.includes("--version") || process.argv.includes("-V")) {
  process.stdout.write("codex-cli 0.172.0\\n");
  process.exit(0);
}

const log = (entry) => appendFileSync(LOG_FILE, JSON.stringify({ engine: "codex", gen: GEN, pid: process.pid, ...entry }) + "\\n");
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
let threadSeq = 0;
let turnSeq = 0;

function extractPrompt(params) {
  const input = Array.isArray(params?.input) ? params.input : [];
  return input.map((item) => typeof item?.text === "string" ? item.text : "").join("\\n").trim();
}

async function waitForGateIfNeeded(prompt) {
  if (!GATE_FILE || !prompt.includes("HOLD_TURN")) return;
  log({ event: "turn.held", prompt });
  while (existsSync(GATE_FILE)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  log({ event: "turn.released", prompt });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-cli/0.172.0" } });
    return;
  }
  if (msg.method === "model/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [{
          id: "gpt-6-astra",
          model: "gpt-6-astra",
          displayName: "GPT-6 Astra",
          description: "",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }],
        }],
        nextCursor: null,
      },
    });
    return;
  }
  if (msg.method === "thread/start") {
    if (STALL_THREAD_START_FILE && existsSync(STALL_THREAD_START_FILE)) {
      log({ event: "thread.start.stalled", id: msg.id });
      return;
    }
    const threadId = "thr_fixture_" + process.pid + "_" + (++threadSeq);
    if (HOLD_THREAD_START_FILE && existsSync(HOLD_THREAD_START_FILE)) {
      log({ event: "thread.start.held", id: msg.id, threadId });
      void (async () => {
        while (existsSync(HOLD_THREAD_START_FILE)) {
          await new Promise((r) => setTimeout(r, 25));
        }
        log({ event: "thread.start", threadId });
        send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
      })();
      return;
    }
    log({ event: "thread.start", threadId });
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
    return;
  }
  if (msg.method === "thread/resume") {
    const threadId = msg.params?.threadId;
    log({ event: "thread.resume", threadId });
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
    return;
  }
  if (msg.method === "turn/start") {
    const threadId = msg.params?.threadId ?? "thr_unknown";
    const turnId = "turn_" + (++turnSeq);
    const prompt = extractPrompt(msg.params);
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId } } });
    void (async () => {
      await waitForGateIfNeeded(prompt);
      const reply = \`CODEX_REPLY[\${GEN}|pid=\${process.pid}|thread=\${threadId}|prompt=\${prompt}]\`;
      log({ event: "turn.completed", threadId, turnId, prompt, reply });
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "msg_" + turnId, delta: reply } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    })();
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`;
  await mkdir(path.dirname(filePath), { recursive: true });
  if (options.atomicReplace) {
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await writeFile(tmp, script, "utf8");
    await chmod(tmp, 0o755);
    await rename(tmp, filePath);
  } else {
    await writeFile(filePath, script, "utf8");
    await chmod(filePath, 0o755);
  }
}

/** Writes an executable synthetic Claude stream-json CLI script.
 * Keeps version string constant ("2.1.333") so same-path, same-version reinstalls
 * are genuinely tested; preserves `-r <sessionId>` across restarts. */
async function writeSyntheticClaudeCli(
  filePath: string,
  options: { gen: string; logFile: string; gateFile?: string; atomicReplace?: boolean },
): Promise<void> {
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import readline from "node:readline";

const GEN = ${JSON.stringify(options.gen)};
const LOG_FILE = ${JSON.stringify(options.logFile)};
const GATE_FILE = ${JSON.stringify(options.gateFile ?? "")};

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  process.stdout.write("2.1.333 (Claude Code)\\n");
  process.exit(0);
}

const resumeIdx = process.argv.indexOf("-r");
const resumedId = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : undefined;
let sessionId = resumedId || randomUUID();
const log = (entry) => appendFileSync(LOG_FILE, JSON.stringify({ engine: "claude", gen: GEN, pid: process.pid, ...entry }) + "\\n");
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");

function extractText(msg) {
  const content = msg?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content.map((item) => (typeof item?.text === "string" ? item.text : "")).join("\\n").trim();
  }
  return "";
}

async function waitForGateIfNeeded(prompt) {
  if (!GATE_FILE || !prompt.includes("HOLD_TURN")) return;
  log({ event: "turn.held", sessionId, prompt });
  while (existsSync(GATE_FILE)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  log({ event: "turn.released", sessionId, prompt });
}

emit({ type: "system", subtype: "init", session_id: sessionId, capabilities: [], slash_commands: [] });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {
          commands: [],
          models: [{
            value: "default",
            resolvedModel: "claude-fable-5-2",
            displayName: "Default",
            description: "",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"],
          }],
          unavailable_models: [],
        },
      },
    });
    emit({
      type: "control_request",
      request_id: "mcp-tools-list-1",
      request: {
        subtype: "mcp_message",
        server_name: "tarocub_app",
        message: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      },
    });
    return;
  }
  if (msg.type === "user") {
    const prompt = extractText(msg);
    void (async () => {
      await waitForGateIfNeeded(prompt);
      const reply = \`CLAUDE_REPLY[\${GEN}|pid=\${process.pid}|session=\${sessionId}|resumed=\${Boolean(resumedId)}|prompt=\${prompt}]\`;
      log({ event: "turn.completed", sessionId, resumed: Boolean(resumedId), prompt, reply });
      emit({
        type: "assistant",
        session_id: sessionId,
        message: { id: "msg_" + Date.now(), role: "assistant", model: "claude-fable-5-2", content: [{ type: "text", text: reply }] },
      });
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: sessionId,
        result: reply,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    })();
  }
});
`;
  await mkdir(path.dirname(filePath), { recursive: true });
  if (options.atomicReplace) {
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await writeFile(tmp, script, "utf8");
    await chmod(tmp, 0o755);
    await rename(tmp, filePath);
  } else {
    await writeFile(filePath, script, "utf8");
    await chmod(filePath, 0o755);
  }
}

async function readEventLog(logFile: string): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await readFile(logFile, "utf8");
    return raw.split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function readPrimarySessionId(sessionFile: string): Promise<string | undefined> {
  const data = JSON.parse(await readFile(sessionFile, "utf8")) as { chats?: Array<{ codexSessionId?: string }> };
  return data.chats?.[0]?.codexSessionId;
}

async function botRepliesInConversation(hub: HubServer, conversationId: string): Promise<string[]> {
  const rows = await hub.store.db.all<{ status: string; blocks_json: string }>(
    "SELECT status, blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' AND status='complete' ORDER BY rowid ASC",
    [conversationId],
  );
  type BlockLike = { type?: string; text?: string; summary?: string; elements?: BlockLike[]; children?: BlockLike[] };
  const extract = (items: BlockLike[]): string[] => {
    const out: string[] = [];
    for (const item of items) {
      if (typeof item.text === "string" && item.text) out.push(item.text);
      if (Array.isArray(item.elements)) out.push(...extract(item.elements));
      if (Array.isArray(item.children)) out.push(...extract(item.children));
    }
    return out;
  };
  return rows.map(row => extract(JSON.parse(row.blocks_json) as BlockLike[]).join("\n"));
}

describe("engine CLI installation fingerprinting", () => {
  it("detects same-path, same-version, same-content reinstalls (atomic rename and in-place overwrite)", async () => {
    const dir = await makeTempDir("cli-fp-reinstall-");
    const bin = path.join(dir, "codex");
    const payload = "#!/bin/sh\necho codex-cli 0.172.0\n";
    await writeFile(bin, payload, "utf8");
    await chmod(bin, 0o755);
    const env = { PATH: dir, CODEX_EXECUTABLE: bin };

    const first = inspectEngineCli("codex", env);
    expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(first.installationId).toBe(`codex:${first.realPath}`);
    // Repeated inspection without disk changes stays 100% deterministic.
    expect(inspectEngineCli("codex", env).fingerprint).toBe(first.fingerprint);

    // 1) Atomic rename replacement with byte-identical content (same path, same version).
    const staged = path.join(dir, "codex.new");
    await writeFile(staged, payload, "utf8");
    await chmod(staged, 0o755);
    await rename(staged, bin);
    const afterAtomic = inspectEngineCli("codex", env);
    expect(afterAtomic.fingerprint).not.toBeNull();
    expect(afterAtomic.fingerprint).not.toBe(first.fingerprint);
    expect(afterAtomic.installationId).toBe(first.installationId);

    // 2) In-place overwrite keeping same inode/content but advancing mtime/ctime.
    const nextSec = Math.floor(Date.now() / 1000) + 10;
    await writeFile(bin, payload, "utf8");
    await utimes(bin, nextSec, nextSec);
    const afterOverwrite = inspectEngineCli("codex", env);
    expect(afterOverwrite.fingerprint).not.toBe(afterAtomic.fingerprint);

    // 3) Temporary ENOENT mid-reinstall returns null fingerprint (never triggers spurious restart).
    await unlink(bin);
    const missing = inspectEngineCli("codex", env);
    expect(missing.fingerprint).toBeNull();
  });

  it("detects symlink repoints, @openai/codex vendor binary swaps (nested and hoisted), and POSIX wrapper targets", async () => {
    const dir = await makeTempDir("cli-fp-layout-");
    const triple = process.platform === "darwin" && process.arch === "arm64"
      ? { pkg: "@openai/codex-darwin-arm64", triple: "aarch64-apple-darwin" }
      : process.platform === "darwin" && process.arch === "x64"
        ? { pkg: "@openai/codex-darwin-x64", triple: "x86_64-apple-darwin" }
        : process.platform === "linux" && process.arch === "arm64"
          ? { pkg: "@openai/codex-linux-arm64", triple: "aarch64-unknown-linux-musl" }
          : { pkg: "@openai/codex-linux-x64", triple: "x86_64-unknown-linux-musl" };

    // Nested npm/Homebrew layout: symlink -> @openai/codex/bin/codex.js -> nested vendor binaries.
    const pkgRoot = path.join(dir, "lib", "node_modules", "@openai", "codex");
    const entryJs = path.join(pkgRoot, "bin", "codex.js");
    const vendorBinDir = path.join(pkgRoot, "node_modules", ...triple.pkg.split("/"), "vendor", triple.triple, "bin");
    const vendorCodex = path.join(vendorBinDir, "codex");
    const vendorCodeMode = path.join(vendorBinDir, "codex-code-mode-host");
    await mkdir(path.dirname(entryJs), { recursive: true });
    await mkdir(vendorBinDir, { recursive: true });
    await writeFile(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.172.0" }));
    await writeFile(entryJs, "#!/usr/bin/env node\nconsole.log('v');\n");
    await chmod(entryJs, 0o755);
    await writeFile(vendorCodex, "binary-v1");
    await chmod(vendorCodex, 0o755);
    await writeFile(vendorCodeMode, "host-v1");
    await chmod(vendorCodeMode, 0o755);
    const linkBin = path.join(dir, "bin", "codex");
    await mkdir(path.dirname(linkBin), { recursive: true });
    await symlink(entryJs, linkBin);

    const env = { PATH: path.dirname(linkBin), CODEX_EXECUTABLE: linkBin };
    const snap1 = inspectEngineCli("codex", env);
    expect(snap1.watchDirs).toContain(path.dirname(linkBin));
    expect(snap1.watchDirs).toContain(vendorBinDir);

    // Replacing ONLY the nested vendor binary (leaving symlink + codex.js untouched) changes fingerprint.
    const tmpBin = path.join(vendorBinDir, "codex.next");
    await writeFile(tmpBin, "binary-v1");
    await chmod(tmpBin, 0o755);
    await rename(tmpBin, vendorCodex);
    const snap2 = inspectEngineCli("codex", env);
    expect(snap2.fingerprint).not.toBe(snap1.fingerprint);

    // Replacing ONLY codex-code-mode-host also changes fingerprint.
    const tmpHost = path.join(vendorBinDir, "host.next");
    await writeFile(tmpHost, "host-v1");
    await chmod(tmpHost, 0o755);
    await rename(tmpHost, vendorCodeMode);
    const snap3 = inspectEngineCli("codex", env);
    expect(snap3.fingerprint).not.toBe(snap2.fingerprint);

    // Hoisted optionalDependency sibling layout also detected.
    const hoistedBinDir = path.join(dir, "lib", "node_modules", ...triple.pkg.split("/"), "vendor", triple.triple, "bin");
    await mkdir(hoistedBinDir, { recursive: true });
    const hoistedCodex = path.join(hoistedBinDir, "codex");
    await writeFile(hoistedCodex, "hoisted-v1");
    await chmod(hoistedCodex, 0o755);
    const snap4 = inspectEngineCli("codex", env);
    expect(snap4.fingerprint).not.toBe(snap3.fingerprint);

    // POSIX shell wrapper delegating to `exec node "/abs/target.js"` detects target replacement.
    const wrapTarget = path.join(dir, "real-claude.mjs");
    const wrapper = path.join(dir, "claude-wrapper");
    await writeFile(wrapTarget, "console.log('1');\n");
    await writeFile(wrapper, `#!/bin/sh\nexec node "${wrapTarget}" "$@"\n`);
    await chmod(wrapper, 0o755);
    const claudeEnv = { PATH: dir, CLAUDE_EXECUTABLE: wrapper };
    const c1 = inspectEngineCli("claude", claudeEnv);
    const stagedTarget = path.join(dir, "real-claude.next.mjs");
    await writeFile(stagedTarget, "console.log('1');\n");
    await rename(stagedTarget, wrapTarget);
    const c2 = inspectEngineCli("claude", claudeEnv);
    expect(c2.fingerprint).not.toBe(c1.fingerprint);

    // Separate installation path has independent installationId and fingerprint.
    const otherBin = path.join(dir, "other-codex");
    await writeFile(otherBin, "#!/bin/sh\necho other\n");
    await chmod(otherBin, 0o755);
    const otherSnap = inspectEngineCli("codex", { PATH: dir, CODEX_EXECUTABLE: otherBin });
    expect(otherSnap.installationId).not.toBe(snap4.installationId);
  });
});

describe("EngineCliWatcher unit behavior", () => {
  it("debounces consecutive replacements into one restart on the latest version and ignores mid-reinstall ENOENT", async () => {
    const dir = await makeTempDir("cli-watch-coalesce-");
    const bin = path.join(dir, "codex");
    await writeFile(bin, "#!/bin/sh\necho v1\n");
    await chmod(bin, 0o755);
    let clock = 1_000;
    const triggered: Array<{ botId: string; fingerprint: string | null }> = [];
    const watcher = new EngineCliWatcher({
      pollIntervalMs: 60_000,
      settleMs: 500,
      now: () => clock,
      onUpdateDetected: async (ev) => {
        triggered.push({ botId: ev.botId, fingerprint: ev.current.fingerprint });
        return true;
      },
    });
    cleanups.push(async () => watcher.close());

    const child = fakeChild(4242);
    const env = { PATH: dir, CODEX_EXECUTABLE: bin };
    watcher.track("bot_1", child, "codex", env);

    // Mid-reinstall ENOENT never triggers.
    await unlink(bin);
    watcher.checkNow();
    expect(triggered).toHaveLength(0);

    // Write v2 -> observed at t=1000.
    await writeFile(bin, "#!/bin/sh\necho v2\n");
    await chmod(bin, 0o755);
    watcher.checkNow();
    expect(triggered).toHaveLength(0);

    // Before settle window expires (t=1300), overwrite with v3 -> timer resets to t=1300.
    clock = 1_300;
    const staged = path.join(dir, "codex.v3");
    await writeFile(staged, "#!/bin/sh\necho v3\n");
    await chmod(staged, 0o755);
    await rename(staged, bin);
    const v3Fp = inspectEngineCli("codex", env).fingerprint;
    watcher.checkNow();
    expect(triggered).toHaveLength(0);

    // Still within settle window for v3 (t=1600 -> elapsed 300 < 500).
    clock = 1_600;
    watcher.checkNow();
    expect(triggered).toHaveLength(0);

    // Past settle window for v3 (t=1850 -> elapsed 550 >= 500) -> fires ONCE with v3!
    clock = 1_850;
    watcher.checkNow();
    await until(() => triggered.length === 1, 2_000);
    expect(triggered).toEqual([{ botId: "bot_1", fingerprint: v3Fp }]);
  });

  it("refreshes directory watchers after parent directory replacement, respects pause/drain, retries unconfirmed IPC, and skips null baselines", async () => {
    const dir = await makeTempDir("cli-watch-edge-");
    const pkgDir = path.join(dir, "pkg");
    const bin = path.join(pkgDir, "codex");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(bin, "#!/bin/sh\necho v1\n");
    await chmod(bin, 0o755);

    let paused = false;
    let confirmNext = false;
    const calls: string[] = [];
    const watcher = new EngineCliWatcher({
      pollIntervalMs: 60_000,
      settleMs: 0,
      isPaused: () => paused,
      onUpdateDetected: async (ev) => {
        calls.push(ev.botId);
        return confirmNext;
      },
    });
    cleanups.push(async () => watcher.close());

    const childA = fakeChild(5001);
    const envA = { PATH: pkgDir, CODEX_EXECUTABLE: bin };
    watcher.track("bot_a", childA, "codex", envA);

    // Track a Bot whose CLI was absent at launch (null baseline) -> must not spuriously restart.
    const missingBin = path.join(dir, "not-installed-yet");
    const childB = fakeChild(5002);
    watcher.track("bot_b", childB, "codex", { PATH: dir, CODEX_EXECUTABLE: missingBin });
    await writeFile(missingBin, "#!/bin/sh\necho appeared\n");
    await chmod(missingBin, 0o755);
    watcher.checkNow();
    expect(calls).toHaveLength(0);

    // While paused (host draining), delete and recreate parent directory (npm i -g style directory swap).
    paused = true;
    await rm(pkgDir, { recursive: true, force: true });
    await mkdir(pkgDir, { recursive: true });
    await writeFile(bin, "#!/bin/sh\necho v1\n");
    await chmod(bin, 0o755);
    watcher.checkNow();
    expect(calls).toHaveLength(0);

    // Unpause with unconfirmed IPC -> fires once and refreshes stale dir watcher onto recreated pkgDir.
    paused = false;
    watcher.checkNow();
    await until(() => calls.length === 1, 2_000);
    // Flush microtasks so restartInFlight clears deterministically before confirming retry.
    await new Promise(resolve => setImmediate(resolve));
    confirmNext = true;
    watcher.checkNow();
    await until(() => calls.length === 2, 2_000);
    await new Promise(resolve => setImmediate(resolve));
    // Once confirmed, subsequent checks do not re-trigger on the same child.
    watcher.checkNow();
    await new Promise(resolve => setImmediate(resolve));
    expect(calls).toEqual(["bot_a", "bot_a"]);

    // Verify the refreshed fs.watch on the recreated pkgDir automatically detects a subsequent
    // replacement on a newly tracked child without any manual checkNow() or poll tick.
    const childA2 = fakeChild(5003);
    watcher.track("bot_a", childA2, "codex", envA);
    const staged = path.join(pkgDir, "codex.v2");
    await writeFile(staged, "#!/bin/sh\necho v2\n");
    await chmod(staged, 0o755);
    await rename(staged, bin);
    await until(() => calls.length === 3, 5_000, "refreshed_dir_watcher_detected_update");
    expect(calls).toEqual(["bot_a", "bot_a", "bot_a"]);
  });

  it("treats wrappers and @openai/codex packages with temporarily missing required targets as incomplete installations until restored", async () => {
    const dir = await makeTempDir("cli-watch-missing-target-");

    // 1) POSIX shell wrapper whose explicit exec target is temporarily removed mid-reinstall.
    const wrapper = path.join(dir, "claude-launcher");
    const targetBin = path.join(dir, "libexec", "claude-real");
    await mkdir(path.dirname(targetBin), { recursive: true });
    await writeFile(targetBin, "#!/bin/sh\necho v1\n");
    await chmod(targetBin, 0o755);
    await writeFile(wrapper, `#!/bin/sh\nexec "${targetBin}" "$@"\n`);
    await chmod(wrapper, 0o755);

    let clock = 1_000;
    const triggered: Array<{ botId: string; fingerprint: string | null }> = [];
    const watcher = new EngineCliWatcher({
      pollIntervalMs: 60_000,
      settleMs: 1_000,
      now: () => clock,
      onUpdateDetected: async (ev) => {
        triggered.push({ botId: ev.botId, fingerprint: ev.current.fingerprint });
        return true;
      },
    });
    cleanups.push(async () => watcher.close());

    const wrapperEnv = { PATH: dir, CLAUDE_EXECUTABLE: wrapper };
    const initialWrapperSnap = inspectEngineCli("claude", wrapperEnv);
    expect(initialWrapperSnap.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    watcher.track("bot_wrap", fakeChild(6001), "claude", wrapperEnv, initialWrapperSnap);

    // Remove ONLY the delegated target while keeping the wrapper script intact; advance past 1.5s (> 1s settle).
    await unlink(targetBin);
    expect(inspectEngineCli("claude", wrapperEnv).fingerprint).toBeNull();
    watcher.checkNow();
    clock = 2_600;
    watcher.checkNow();
    await new Promise(resolve => setImmediate(resolve));
    expect(triggered).toHaveLength(0);

    // Restore a replacement target binary -> settles cleanly onto the new complete installation.
    await writeFile(targetBin, "#!/bin/sh\necho v2\n");
    await chmod(targetBin, 0o755);
    const restoredFp = inspectEngineCli("claude", wrapperEnv).fingerprint;
    expect(restoredFp).toMatch(/^[a-f0-9]{64}$/);
    expect(restoredFp).not.toBe(initialWrapperSnap.fingerprint);
    clock = 3_000;
    watcher.checkNow();
    expect(triggered).toHaveLength(0);
    clock = 4_100;
    watcher.checkNow();
    await until(() => triggered.length === 1, 2_000);
    expect(triggered[0]).toEqual({ botId: "bot_wrap", fingerprint: restoredFp });

    // 2) @openai/codex package declaring platform optionalDependencies whose vendor binary is temporarily absent.
    const triple = process.platform === "darwin" && process.arch === "arm64"
      ? { pkg: "@openai/codex-darwin-arm64", triple: "aarch64-apple-darwin" }
      : process.platform === "darwin" && process.arch === "x64"
        ? { pkg: "@openai/codex-darwin-x64", triple: "x86_64-apple-darwin" }
        : process.platform === "linux" && process.arch === "arm64"
          ? { pkg: "@openai/codex-linux-arm64", triple: "aarch64-unknown-linux-musl" }
          : { pkg: "@openai/codex-linux-x64", triple: "x86_64-unknown-linux-musl" };
    const pkgRoot = path.join(dir, "npm", "node_modules", "@openai", "codex");
    const entryJs = path.join(pkgRoot, "bin", "codex.js");
    const vendorBin = path.join(pkgRoot, "node_modules", ...triple.pkg.split("/"), "vendor", triple.triple, "bin", "codex");
    await mkdir(path.dirname(entryJs), { recursive: true });
    await mkdir(path.dirname(vendorBin), { recursive: true });
    await writeFile(path.join(pkgRoot, "package.json"), JSON.stringify({
      name: "@openai/codex",
      version: "0.172.0",
      optionalDependencies: { [triple.pkg]: "0.172.0" },
    }));
    await writeFile(entryJs, "#!/usr/bin/env node\nconsole.log('codex');\n");
    await chmod(entryJs, 0o755);
    await writeFile(vendorBin, "vendor-v1");
    await chmod(vendorBin, 0o755);

    const codexEnv = { PATH: path.dirname(entryJs), CODEX_EXECUTABLE: entryJs };
    const codexSnap1 = inspectEngineCli("codex", codexEnv);
    expect(codexSnap1.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    watcher.track("bot_codex_pkg", fakeChild(6002), "codex", codexEnv, codexSnap1);

    // Temporarily unlink the platform vendor binary while package.json + bin/codex.js stay on disk.
    await unlink(vendorBin);
    expect(inspectEngineCli("codex", codexEnv).fingerprint).toBeNull();
    clock = 5_000;
    watcher.checkNow();
    clock = 6_600;
    watcher.checkNow();
    await new Promise(resolve => setImmediate(resolve));
    expect(triggered).toHaveLength(1);

    // Restore the vendor binary -> triggers restart cleanly onto the new complete package.
    await writeFile(vendorBin, "vendor-v2");
    await chmod(vendorBin, 0o755);
    const codexSnap2 = inspectEngineCli("codex", codexEnv);
    expect(codexSnap2.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    clock = 7_000;
    watcher.checkNow();
    clock = 8_100;
    watcher.checkNow();
    await until(() => triggered.length === 2, 2_000);
    expect(triggered[1]).toEqual({ botId: "bot_codex_pkg", fingerprint: codexSnap2.fingerprint });
  });

  it("defers in-flight takeQueued and queued receiveMessage inputs on GatewayChannel once shouldDeferNewInput flips true", async () => {
    const stateDir = await makeTempDir("gw-defer-boundary-");
    let defer = false;
    let releaseTake!: (value: unknown) => void;
    const takePromise = new Promise(resolve => { releaseTake = resolve; });
    const acked: string[] = [];
    const transport = {
      options: { stateDir, botId: "bot_defer", url: "ws://127.0.0.1:1/instance", secret: "s", engine: "codex" },
      capabilities: [],
      isBusy: () => false,
      refreshStatus: async () => {},
      deliverySettled: () => {},
      reconnectAfterDeliveryFailure: () => {},
      request: async (method: string, params: { messageId?: string }) => {
        if (method === "ack" && params.messageId) acked.push(params.messageId);
        return null;
      },
      takeQueued: async () => takePromise,
    } as unknown as GatewayTransport & { onMessage: (...args: unknown[]) => Promise<void> };

    const channel = new GatewayChannel(transport);
    channel.shouldDeferNewInput = () => defer;

    const handled: string[] = [];
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>(resolve => { releaseTurn1 = resolve; });
    channel.on("message", async (msg) => {
      handled.push(msg.content);
      if (msg.content === "TURN_1") await turn1Gate;
    });

    const conv = { id: "conv_1", type: "direct", title: "Direct", updatedAt: Date.now() };
    const mkMsg = (id: string, text: string) => ({
      id,
      conversationId: conv.id,
      authorId: "owner",
      authorType: "user",
      blocks: [{ type: "text", text }],
      status: "complete",
      version: 1,
      createdAt: Date.now(),
    });

    // Start Turn 1 (already admitted) and enqueue a second pushed message behind Turn 1's admission slot.
    void transport.onMessage(mkMsg("msg_1", "TURN_1"), conv);
    await until(() => handled.includes("TURN_1"), 2_000);
    void transport.onMessage(mkMsg("msg_2", "PUSH_QUEUED_M2"), conv);

    // Start an in-flight takeQueued RPC before restart pauses admission.
    const inflightTake = channel.takeQueued(conv.id);

    // Flip shouldDeferNewInput (simulating restart.whenIdle arriving while Turn 1 runs and takeQueued is in flight).
    defer = true;

    // Complete the in-flight takeQueued RPC and a fresh push arrival AFTER admission paused.
    releaseTake({ message: mkMsg("msg_3", "INFLIGHT_TAKE_M3"), conversation: conv });
    expect(await inflightTake).toBe(false);
    await transport.onMessage(mkMsg("msg_4", "LATE_PUSH_M4"), conv);

    // Finish Turn 1 -> Turn 1 completes and acks normally; msg_2, msg_3, msg_4 are NEVER executed or acked!
    releaseTurn1();
    await until(() => acked.includes("msg_1"), 2_000);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(handled).toEqual(["TURN_1"]);
    expect(acked).toEqual(["msg_1"]);
    expect(channel.isBusy()).toBe(false);
  });

  it("defers without executing, consuming a receipt, or acking when admission pauses during receipt read or reply lookup, preserving replay and deduplication", async () => {
    const stateDir = await makeTempDir("gw-receipt-defer-");
    let defer = false;
    const acked: string[] = [];
    const failed: string[] = [];
    let releaseParentFetch!: () => void;
    const parentFetchGate = new Promise<void>(resolve => { releaseParentFetch = resolve; });
    let parentFetchReached!: () => void;
    const parentFetchSeen = new Promise<void>(resolve => { parentFetchReached = resolve; });

    const conv = { id: "conv_r", type: "direct", title: "Direct", updatedAt: Date.now() };
    const parentMsg = {
      id: "msg_parent",
      conversationId: conv.id,
      authorId: "owner",
      authorType: "user",
      blocks: [{ type: "text", text: "PARENT" }],
      status: "complete",
      version: 1,
      createdAt: Date.now(),
    };
    const mkMsg = (id: string, text: string, replyTo?: string) => ({
      id,
      conversationId: conv.id,
      authorId: "owner",
      authorType: "user",
      blocks: [{ type: "text", text }],
      ...(replyTo ? { replyTo } : {}),
      status: "complete",
      version: 1,
      createdAt: Date.now(),
    });

    const makeTransport = () => ({
      options: { stateDir, botId: "bot_r", url: "ws://127.0.0.1:1/instance", secret: "s", engine: "codex" },
      capabilities: [],
      isBusy: () => false,
      refreshStatus: async () => {},
      deliverySettled: () => {},
      reconnectAfterDeliveryFailure: () => {},
      request: async (method: string, params: { messageId?: string; id?: string }) => {
        if (method === "ack" && params.messageId) { acked.push(params.messageId); return null; }
        if (method === "delivery.fail" && params.messageId) { failed.push(params.messageId); return null; }
        if (method === "fetch" && params.messageId === "msg_parent") {
          parentFetchReached();
          await parentFetchGate;
          return parentMsg;
        }
        return null;
      },
      takeQueued: async () => null,
    }) as unknown as GatewayTransport & { onMessage: (...args: unknown[]) => Promise<void> };

    const t1 = makeTransport();
    const channel1 = new GatewayChannel(t1);
    channel1.shouldDeferNewInput = () => defer;
    const handled1: string[] = [];
    channel1.on("message", async (msg) => { handled1.push(msg.content); });

    // 1) Pause during initial JsonStore.read() inside GatewayReceipts.perform(), flip defer=true, then release!
    let readPaused!: () => void;
    const readPausedSeen = new Promise<void>(resolve => { readPaused = resolve; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    let interceptRead = true;
    const origRead = JsonStore.prototype.read;
    const readSpy = vi.spyOn(JsonStore.prototype, "read").mockImplementation(async function (this: JsonStore<unknown>, defaultValue: unknown) {
      if (interceptRead) {
        interceptRead = false;
        readPaused();
        await readGate;
      }
      return origRead.call(this, defaultValue);
    });
    cleanups.push(async () => { releaseRead(); releaseParentFetch(); readSpy.mockRestore(); });

    void t1.onMessage(mkMsg("msg_read_pause", "DEFER_ON_READ"), conv);
    await readPausedSeen;
    defer = true;
    releaseRead();
    await until(() => !channel1.isBusy(), 2_000);
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(handled1).toEqual([]);
    expect(acked).toEqual([]);
    expect(failed).toEqual([]);
    expect(await new GatewayReceipts(stateDir).inspect("message:msg_read_pause")).toBeNull();

    // 2) Pause during read-only replyTo parent fetch (after running receipt was written, BEFORE listener runs!).
    defer = false;
    void t1.onMessage(mkMsg("msg_reply_pause", "DEFER_ON_REPLY", "msg_parent"), conv);
    await parentFetchSeen;
    defer = true;
    releaseParentFetch();
    await until(() => !channel1.isBusy(), 2_000);
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(handled1).toEqual([]);
    expect(acked).toEqual([]);
    expect(failed).toEqual([]);
    // Running receipt was cleanly rolled back to null, never marked complete/failed!
    expect(await new GatewayReceipts(stateDir).inspect("message:msg_reply_pause")).toBeNull();

    // 3) Replacement worker replays both messages -> each executes ONCE, persists complete receipt, and acks;
    //    a subsequent replay of msg_read_pause hits the cached complete receipt without re-executing.
    defer = false;
    const t2 = makeTransport();
    const channel2 = new GatewayChannel(t2);
    channel2.shouldDeferNewInput = () => false;
    const handled2: string[] = [];
    channel2.on("message", async (msg) => { handled2.push(msg.content); });

    void t2.onMessage(mkMsg("msg_read_pause", "DEFER_ON_READ"), conv);
    await until(() => acked.includes("msg_read_pause"), 2_000);
    void t2.onMessage(mkMsg("msg_reply_pause", "DEFER_ON_REPLY", "msg_parent"), conv);
    await until(() => acked.includes("msg_reply_pause"), 2_000);
    expect(handled2).toEqual(["DEFER_ON_READ", "DEFER_ON_REPLY"]);
    expect(failed).toEqual([]);
    expect(await new GatewayReceipts(stateDir).inspect("message:msg_read_pause")).toMatchObject({ state: "complete", result: { ok: true } });

    // Replay msg_read_pause -> deduplicated (no second execution), still acks.
    void t2.onMessage(mkMsg("msg_read_pause", "DEFER_ON_READ"), conv);
    await until(() => acked.filter(id => id === "msg_read_pause").length === 2, 2_000);
    expect(handled2).toEqual(["DEFER_ON_READ", "DEFER_ON_REPLY"]);
  });

  it("parses POSIX wrappers with spaces in quoted/escaped/relative paths and treats temporarily missing targets as incomplete until restored", async () => {
    const dir = await makeTempDir("cli-wrapper-spaces-");
    const spacedDir = path.join(dir, "Application Support", "My Codex CLI");
    await mkdir(spacedDir, { recursive: true });
    const targetBin = path.join(spacedDir, "codex-real");
    await writeFile(targetBin, "#!/bin/sh\necho v1\n");
    await chmod(targetBin, 0o755);

    const doubleQuoted = path.join(dir, "wrap-double");
    const singleQuoted = path.join(dir, "wrap-single");
    const escapedSpace = path.join(dir, "wrap-escaped");
    const relCmdSub = path.join(dir, "wrap-rel-cmdsub");
    const relVar = path.join(dir, "wrap-rel-var");
    const dynamicWrapper = path.join(dir, "wrap-dynamic");

    await writeFile(doubleQuoted, `#!/bin/sh\nexec "${targetBin}" "$@"\n`);
    await writeFile(singleQuoted, `#!/bin/sh\nexec '${targetBin}' "$@"\n`);
    await writeFile(escapedSpace, `#!/bin/sh\nexec ${targetBin.replace(/ /g, "\\ ")} "$@"\n`);
    await writeFile(relCmdSub, '#!/bin/sh\nexec "$(dirname "$0")/Application Support/My Codex CLI/codex-real" "$@"\n');
    await writeFile(relVar, '#!/bin/sh\nDIR="$(cd "$(dirname "$0")" && pwd)"\nexec "$DIR/Application Support/My Codex CLI/codex-real" "$@"\n');
    await writeFile(dynamicWrapper, '#!/bin/sh\nexec "$RUNTIME_BIN" "$@"\n');
    for (const w of [doubleQuoted, singleQuoted, escapedSpace, relCmdSub, relVar, dynamicWrapper]) {
      await chmod(w, 0o755);
    }

    // Confirm real /bin/sh runs the spaced-path wrapper cleanly.
    expect(execFileSync("/bin/sh", [doubleQuoted], { encoding: "utf8" }).trim()).toBe("v1");
    expect(execFileSync("/bin/sh", [relCmdSub], { encoding: "utf8" }).trim()).toBe("v1");
    expect(execFileSync("/bin/sh", [relVar], { encoding: "utf8" }).trim()).toBe("v1");

    // All 5 static-target wrappers resolve a non-null fingerprint AND watch the real spaced target directory!
    const initialFps = new Map<string, string>();
    for (const w of [doubleQuoted, singleQuoted, escapedSpace, relCmdSub, relVar]) {
      const snap = inspectEngineCli("codex", { PATH: dir, CODEX_EXECUTABLE: w });
      expect(snap.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(snap.watchDirs).toContain(spacedDir);
      initialFps.set(w, snap.fingerprint!);
    }
    // Dynamic unresolvable wrapper does not produce a false null fingerprint.
    expect(inspectEngineCli("codex", { PATH: dir, CODEX_EXECUTABLE: dynamicWrapper }).fingerprint).toMatch(/^[a-f0-9]{64}$/);

    // Watch the double-quoted spaced wrapper through v1 -> v2 replacement, then missing -> restored v3!
    let clock = 1_000;
    const triggered: Array<{ botId: string; fingerprint: string | null }> = [];
    const watcher = new EngineCliWatcher({
      pollIntervalMs: 60_000,
      settleMs: 500,
      now: () => clock,
      onUpdateDetected: async (ev) => {
        triggered.push({ botId: ev.botId, fingerprint: ev.current.fingerprint });
        return true;
      },
    });
    cleanups.push(async () => watcher.close());
    const env = { PATH: dir, CODEX_EXECUTABLE: doubleQuoted };
    watcher.track("bot_spaced", fakeChild(7001), "codex", env);

    // Replace target in place at the exact same spaced path (v1 -> v2).
    const stagedV2 = path.join(spacedDir, "codex-real.v2");
    await writeFile(stagedV2, "#!/bin/sh\necho v2\n");
    await chmod(stagedV2, 0o755);
    await rename(stagedV2, targetBin);
    expect(execFileSync("/bin/sh", [doubleQuoted], { encoding: "utf8" }).trim()).toBe("v2");

    for (const w of [doubleQuoted, singleQuoted, escapedSpace, relCmdSub, relVar]) {
      const next = inspectEngineCli("codex", { PATH: dir, CODEX_EXECUTABLE: w });
      expect(next.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(next.fingerprint).not.toBe(initialFps.get(w));
    }

    const fpV2 = inspectEngineCli("codex", env).fingerprint;
    watcher.checkNow();
    clock = 1_600;
    watcher.checkNow();
    await until(() => triggered.length === 1, 2_000);
    expect(triggered[0]).toEqual({ botId: "bot_spaced", fingerprint: fpV2 });

    // Temporarily remove the spaced target -> incomplete (null fingerprint), zero restarts past settle window -> restore v3 -> restarts cleanly!
    watcher.track("bot_spaced", fakeChild(7002), "codex", env);
    await unlink(targetBin);
    expect(inspectEngineCli("codex", env).fingerprint).toBeNull();
    expect(inspectEngineCli("codex", { PATH: dir, CODEX_EXECUTABLE: relCmdSub }).fingerprint).toBeNull();
    clock = 2_000;
    watcher.checkNow();
    clock = 3_500;
    watcher.checkNow();
    await new Promise(resolve => setImmediate(resolve));
    expect(triggered).toHaveLength(1);

    await writeFile(targetBin, "#!/bin/sh\necho v3\n");
    await chmod(targetBin, 0o755);
    const fpV3 = inspectEngineCli("codex", env).fingerprint;
    expect(fpV3).toMatch(/^[a-f0-9]{64}$/);
    clock = 4_000;
    watcher.checkNow();
    clock = 4_600;
    watcher.checkNow();
    await until(() => triggered.length === 2, 2_000);
    expect(triggered[1]).toEqual({ botId: "bot_spaced", fingerprint: fpV3 });
  });

  it("resolves symlinked POSIX wrapper dirname $0 strictly against the invocation directory, ignoring unused same-name files in the target directory", async () => {
    const dir = await makeTempDir("cli-symlink-wrapper-");
    const linkDir = path.join(dir, "bin");
    const srcDir = path.join(dir, "src");
    await Promise.all([linkDir, srcDir].map(d => mkdir(d, { recursive: true })));

    const srcWrapper = path.join(srcDir, "codex-wrapper.sh");
    const linkWrapper = path.join(linkDir, "codex");
    const actualHelper = path.join(linkDir, "helper");
    const unusedDecoyHelper = path.join(srcDir, "helper");

    await writeFile(srcWrapper, '#!/bin/sh\nexec "$(dirname "$0")/helper" "$@"\n');
    await chmod(srcWrapper, 0o755);
    await symlink(srcWrapper, linkWrapper);
    await writeFile(actualHelper, "#!/bin/sh\necho link-v1\n");
    await chmod(actualHelper, 0o755);
    await writeFile(unusedDecoyHelper, "#!/bin/sh\necho decoy-v1\n");
    await chmod(unusedDecoyHelper, 0o755);

    // Confirm real /bin/sh invokes linkDir/helper (NEVER srcDir/helper).
    expect(execFileSync(linkWrapper, [], { encoding: "utf8" }).trim()).toBe("link-v1");

    let clock = 1_000;
    const triggered: Array<{ botId: string; fingerprint: string | null }> = [];
    const watcher = new EngineCliWatcher({
      pollIntervalMs: 60_000,
      settleMs: 500,
      now: () => clock,
      onUpdateDetected: async (ev) => {
        triggered.push({ botId: ev.botId, fingerprint: ev.current.fingerprint });
        return true;
      },
    });
    cleanups.push(async () => watcher.close());

    const env = { PATH: linkDir, CODEX_EXECUTABLE: linkWrapper };
    const snap1 = inspectEngineCli("codex", env);
    expect(snap1.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    watcher.track("bot_sym", fakeChild(8001), "codex", env, snap1);

    // 1) Replace ONLY the unused same-name file in srcDir -> shell output unchanged, fingerprint unchanged, ZERO restarts!
    const stagedDecoy = path.join(srcDir, "helper.v2");
    await writeFile(stagedDecoy, "#!/bin/sh\necho decoy-v2\n");
    await chmod(stagedDecoy, 0o755);
    await rename(stagedDecoy, unusedDecoyHelper);
    expect(execFileSync(linkWrapper, [], { encoding: "utf8" }).trim()).toBe("link-v1");
    expect(inspectEngineCli("codex", env).fingerprint).toBe(snap1.fingerprint);
    clock = 2_000;
    watcher.checkNow();
    clock = 3_000;
    watcher.checkNow();
    await new Promise(resolve => setImmediate(resolve));
    expect(triggered).toHaveLength(0);

    // 2) Temporarily remove the ACTUAL helper in linkDir while srcDir/helper still exists ->
    //    shell fails AND fingerprint MUST be null (never masked by srcDir/helper) -> ZERO restarts!
    await unlink(actualHelper);
    expect(() => execFileSync(linkWrapper, [], { stdio: "pipe" })).toThrow();
    expect(inspectEngineCli("codex", env).fingerprint).toBeNull();
    clock = 4_000;
    watcher.checkNow();
    clock = 5_500;
    watcher.checkNow();
    await new Promise(resolve => setImmediate(resolve));
    expect(triggered).toHaveLength(0);

    // 3) Restore linkDir/helper as link-v2 -> shell runs link-v2, watcher schedules ONE clean restart!
    await writeFile(actualHelper, "#!/bin/sh\necho link-v2\n");
    await chmod(actualHelper, 0o755);
    expect(execFileSync(linkWrapper, [], { encoding: "utf8" }).trim()).toBe("link-v2");
    const snap2 = inspectEngineCli("codex", env);
    expect(snap2.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(snap2.fingerprint).not.toBe(snap1.fingerprint);
    clock = 6_000;
    watcher.checkNow();
    clock = 6_600;
    watcher.checkNow();
    await until(() => triggered.length === 1, 2_000);
    expect(triggered[0]).toEqual({ botId: "bot_sym", fingerprint: snap2.fingerprint });
  });
});

describe("automatic idle restart on local engine CLI update (end-to-end Hub + BotManager + real gateway workers)", () => {
  const entrypoint = path.resolve("dist/src/index.js");

  it("restarts idle and busy Codex Bots sharing a replaced CLI (same path & same version), executes queued turns once on the new CLI, preserves sessions, and leaves other CLIs and Hosts untouched", async () => {
    const root = await makeTempDir("cli-update-e2e-codex-");
    const host1Dir = path.join(root, "host1");
    const host2Dir = path.join(root, "host2");
    const cliDir1 = path.join(root, "cli-host1");
    const cliDir2 = path.join(root, "cli-host2");
    const workspace = path.join(root, "workspace");
    await Promise.all([host1Dir, host2Dir, cliDir1, cliDir2, workspace].map(d => mkdir(d, { recursive: true })));

    const codexLog1 = path.join(root, "codex-host1.jsonl");
    const claudeLog1 = path.join(root, "claude-host1.jsonl");
    const codexLog2 = path.join(root, "codex-host2.jsonl");
    const gateFile = path.join(root, "hold-turn.gate");

    const codexBin1 = path.join(cliDir1, "codex");
    const claudeBin1 = path.join(cliDir1, "claude");
    const codexBin2 = path.join(cliDir2, "codex");

    await writeSyntheticCodexCli(codexBin1, { gen: "codex-gen1", logFile: codexLog1, gateFile });
    await writeSyntheticClaudeCli(claudeBin1, { gen: "claude-gen1", logFile: claudeLog1 });
    await writeSyntheticCodexCli(codexBin2, { gen: "host2-codex-gen1", logFile: codexLog2 });

    const baseEnv = {
      PATH: process.env.PATH,
      HOME: path.join(root, "home"),
      TAROBOT_MODEL_DISCOVERY: "0",
    };
    await mkdir(baseEnv.HOME, { recursive: true });

    const hub1 = await HubServer.start({
      stateDir: host1Dir,
      managedBots: {
        entrypoint,
        env: { ...baseEnv, CODEX_EXECUTABLE: codexBin1, CLAUDE_EXECUTABLE: claudeBin1 },
        cliWatch: { pollIntervalMs: 120, settleMs: 150 },
      },
    });
    cleanups.push(() => hub1.close());
    const hub2 = await HubServer.start({
      stateDir: host2Dir,
      managedBots: {
        entrypoint,
        env: { ...baseEnv, CODEX_EXECUTABLE: codexBin2 },
        cliWatch: { pollIntervalMs: 120, settleMs: 150 },
      },
    });
    cleanups.push(() => hub2.close());

    const mgr1 = hub1.dispatch.workers as BotManager;
    const mgr2 = hub2.dispatch.workers as BotManager;

    // Host 1: Bot A (Codex, will be idle), Bot B (Codex, sharing same CLI, will be busy + queued), Bot C (Claude, different CLI).
    const botA = await mgr1.create("owner", { requestId: "req-a", name: "Codex Idle", engine: "codex", model: "", effort: "", workspace });
    const botB = await mgr1.create("owner", { requestId: "req-b", name: "Codex Busy", engine: "codex", model: "", effort: "", workspace });
    const botC = await mgr1.create("owner", { requestId: "req-c", name: "Claude Other", engine: "claude", model: "", effort: "", workspace });
    // Host 2: Bot D (Codex on separate Host & separate CLI installation).
    const botD = await mgr2.create("owner", { requestId: "req-d", name: "Host2 Codex", engine: "codex", model: "", effort: "", workspace });

    await until(async () => {
      const bots1 = await hub1.store.bots("owner");
      const bots2 = await hub2.store.bots("owner");
      return bots1.filter(b => b.online === 1).length === 3 && bots2.filter(b => b.online === 1).length === 1;
    }, 20_000, "bots_initial_online");

    const convA = await hub1.store.createConversation("owner", [botA.id], "Conv A", "conv-a");
    const convB = await hub1.store.createConversation("owner", [botB.id], "Conv B", "conv-b");
    const convC = await hub1.store.createConversation("owner", [botC.id], "Conv C", "conv-c");
    const convD = await hub2.store.createConversation("owner", [botD.id], "Conv D", "conv-d");

    // Warm up every Bot so each spawns its real engine CLI process and saves its native session binding.
    await hub1.store.sendMessage("owner", { conversationId: convA.id, clientMsgId: "a0", text: "WARMUP_A", attachments: [] });
    await hub1.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: "b0", text: "WARMUP_B", attachments: [] });
    await hub1.store.sendMessage("owner", { conversationId: convC.id, clientMsgId: "c0", text: "WARMUP_C", attachments: [] });
    await hub2.store.sendMessage("owner", { conversationId: convD.id, clientMsgId: "d0", text: "WARMUP_D", attachments: [] });
    await Promise.all([
      (hub1 as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botA.id),
      (hub1 as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botB.id),
      (hub1 as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botC.id),
      (hub2 as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botD.id),
    ]);

    await until(async () => (
      (await botRepliesInConversation(hub1, convA.id)).some(t => t.includes("WARMUP_A"))
      && (await botRepliesInConversation(hub1, convB.id)).some(t => t.includes("WARMUP_B"))
      && (await botRepliesInConversation(hub1, convC.id)).some(t => t.includes("WARMUP_C"))
      && (await botRepliesInConversation(hub2, convD.id)).some(t => t.includes("WARMUP_D"))
    ), 20_000, "warmup_turns_completed");

    const initialPids1 = mgr1.childPids();
    const initialPids2 = mgr2.childPids();
    const pidA1 = initialPids1.get(botA.id)!;
    const pidB1 = initialPids1.get(botB.id)!;
    const pidC1 = initialPids1.get(botC.id)!;
    const pidD1 = initialPids2.get(botD.id)!;
    expect(pidA1).toBeGreaterThan(0);
    expect(pidB1).toBeGreaterThan(0);
    expect(pidC1).toBeGreaterThan(0);
    expect(pidD1).toBeGreaterThan(0);

    // Record saved native session IDs before CLI update.
    const sessionFileA = path.join(host1Dir, "bots", botA.id, "session.json");
    const sessionFileB = path.join(host1Dir, "bots", botB.id, "session.json");
    const threadA = await readPrimarySessionId(sessionFileA);
    const threadB = await readPrimarySessionId(sessionFileB);
    expect(threadA).toMatch(/^thr_fixture_/);
    expect(threadB).toMatch(/^thr_fixture_/);

    // Start a held busy turn on Bot B (Turn 1), then queue Message 2 behind it.
    await writeFile(gateFile, "hold", "utf8");
    await hub1.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: "b1", text: "HOLD_TURN_B1", attachments: [] });
    (hub1 as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botB.id);
    await until(async () => (await readEventLog(codexLog1)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_B1")), 15_000, "bot_b_turn_held");

    // Queue Message 2 while Bot B is busy in Turn 1.
    await hub1.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: "b2", text: "QUEUED_AFTER_UPDATE_B2", attachments: [] });
    (hub1 as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botB.id);

    // Replace Host 1's shared Codex CLI at the EXACT SAME PATH and SAME VERSION (0.172.0 -> 0.172.0).
    await writeSyntheticCodexCli(codexBin1, { gen: "codex-gen2", logFile: codexLog1, gateFile, atomicReplace: true });

    // 1. Idle Bot A restarts promptly onto a new worker PID without waiting for Bot B!
    await until(() => {
      const current = mgr1.childPids().get(botA.id);
      return current !== undefined && current !== pidA1;
    }, 15_000, "bot_a_idle_restarted");
    await until(async () => (await hub1.store.bots("owner")).find(b => b.id === botA.id)?.online === 1, 15_000, "bot_a_back_online");

    // 2. Busy Bot B has restart pending, has NOT been killed mid-turn, and still holds its original PID.
    await until(() => mgr1.isRestartPending(botB.id), 10_000, "bot_b_restart_pending");
    expect(mgr1.childPids().get(botB.id)).toBe(pidB1);

    // Verify Bot A already runs on codex-gen2 AND resumed its original thread!
    await hub1.store.sendMessage("owner", { conversationId: convA.id, clientMsgId: "a1", text: "POST_UPDATE_A1", attachments: [] });
    (hub1 as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botA.id);
    await until(async () => (await botRepliesInConversation(hub1, convA.id)).some(t => t.includes("POST_UPDATE_A1")), 15_000, "bot_a_post_update_reply");
    const repliesA = await botRepliesInConversation(hub1, convA.id);
    const replyA1 = repliesA.find(t => t.includes("POST_UPDATE_A1"))!;
    expect(replyA1).toContain("codex-gen2");
    expect(replyA1).toContain(`thread=${threadA}`);

    // 3. Release Bot B's active Turn 1 -> Turn 1 must finish cleanly on codex-gen1,
    //    then Bot B restarts onto a new PID, resumes threadB, and runs queued Message 2 ONCE on codex-gen2!
    await unlink(gateFile);

    await until(() => {
      const current = mgr1.childPids().get(botB.id);
      return current !== undefined && current !== pidB1;
    }, 15_000, "bot_b_restarted_after_idle");
    await until(async () => (await botRepliesInConversation(hub1, convB.id)).some(t => t.includes("QUEUED_AFTER_UPDATE_B2")), 20_000, "bot_b_queued_turn_completed");

    const repliesB = await botRepliesInConversation(hub1, convB.id);
    const replyB1 = repliesB.find(t => t.includes("HOLD_TURN_B1"))!;
    const replyB2List = repliesB.filter(t => t.includes("QUEUED_AFTER_UPDATE_B2"));
    expect(replyB1).toContain("codex-gen1");
    expect(replyB1).toContain(`thread=${threadB}`);
    expect(replyB2List).toHaveLength(1);
    expect(replyB2List[0]).toContain("codex-gen2");
    expect(replyB2List[0]).toContain(`thread=${threadB}`);

    // Also verify from the engine CLI event log that QUEUED_AFTER_UPDATE_B2 executed strictly ONCE, only on codex-gen2.
    const codexEvents = await readEventLog(codexLog1);
    const b2Executions = codexEvents.filter(e => e.event === "turn.completed" && String(e.prompt).includes("QUEUED_AFTER_UPDATE_B2"));
    expect(b2Executions).toHaveLength(1);
    expect(b2Executions[0]).toMatchObject({ gen: "codex-gen2", threadId: threadB });

    // Session bindings remain intact on disk.
    expect(await readPrimarySessionId(sessionFileB)).toBe(threadB);

    // 4. Bot C (different CLI on Host 1) and Bot D (separate Host 2) NEVER restarted.
    expect(mgr1.childPids().get(botC.id)).toBe(pidC1);
    expect(mgr2.childPids().get(botD.id)).toBe(pidD1);

    // 5. Audit log recorded CLI update restarts with zero raw file path leakage.
    const auditRows = await hub1.store.db.all<{ detail_json: string }>("SELECT detail_json FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    const auditBlob = JSON.stringify(auditRows);
    expect(auditBlob).not.toContain(codexBin1);
    expect(auditBlob).not.toContain(cliDir1);
  }, 60_000);

  it("handles consecutive CLI replacements while a Bot is busy and boots directly into the latest installation", async () => {
    const root = await makeTempDir("cli-update-e2e-consecutive-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    await Promise.all([hostDir, cliDir, workspace].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "v1", logFile, gateFile });

    const home = path.join(root, "home");
    await mkdir(home, { recursive: true });
    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 100, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-consec", name: "Consecutive", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner"))[0]?.online === 1, 20_000, "consec_bot_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "Consec Conv", "conv-consec");

    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "m1", text: "HOLD_TURN_M1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_M1")), 15_000, "m1_held");

    const pid1 = mgr.childPids().get(bot.id)!;
    // Queue M2 while busy.
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "m2", text: "RUN_ON_V3", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);

    // Replacement 1: v1 -> v2 while busy, wait until restart is pending.
    await writeSyntheticCodexCli(codexBin, { gen: "v2", logFile, gateFile, atomicReplace: true });
    await until(() => mgr.isRestartPending(bot.id), 10_000, "v2_restart_pending");

    // Replacement 2: v2 -> v3 while STILL busy in M1!
    await writeSyntheticCodexCli(codexBin, { gen: "v3", logFile, gateFile, atomicReplace: true });
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(mgr.childPids().get(bot.id)).toBe(pid1);

    // Release M1 -> Bot restarts straight onto v3 and executes queued M2 once on v3!
    await unlink(gateFile);
    await until(
      async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("RUN_ON_V3")),
      12_000,
      "m2_completed_on_v3",
      async () => JSON.stringify({
        pids: Object.fromEntries(mgr.childPids()),
        pending: mgr.isRestartPending(bot.id),
        status: mgr.serviceStatus(bot.id).text,
        events: await readEventLog(logFile),
        messages: await hub.store.db.all("SELECT id, author_type, status, blocks_json FROM messages WHERE conversation_id=?", [conv.id]),
        deliveries: await hub.store.db.all("SELECT message_id, status, dispatched FROM deliveries WHERE bot_id=?", [bot.id]),
      }, null, 2),
    );

    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.find(t => t.includes("HOLD_TURN_M1"))).toContain("CODEX_REPLY[v1|");
    const m2Replies = replies.filter(t => t.includes("RUN_ON_V3"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[v3|");
  }, 60_000);

  it("supports a second engine (Claude): same-path, same-version reinstall restarts busy Claude Bot when idle, preserves session resume, executes queued message once, and leaves Codex Bot untouched", async () => {
    const root = await makeTempDir("cli-update-e2e-claude-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    await Promise.all([hostDir, cliDir, workspace].map(d => mkdir(d, { recursive: true })));

    const claudeLog = path.join(root, "claude.jsonl");
    const codexLog = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "claude-hold.gate");
    const claudeBin = path.join(cliDir, "claude");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticClaudeCli(claudeBin, { gen: "claude-v1", logFile: claudeLog, gateFile });
    await writeSyntheticCodexCli(codexBin, { gen: "codex-v1", logFile: codexLog });

    const home = path.join(root, "home");
    await mkdir(home, { recursive: true });
    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TAROBOT_MODEL_DISCOVERY: "0", CLAUDE_EXECUTABLE: claudeBin, CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 120, settleMs: 150 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const claudeBot = await mgr.create("owner", { requestId: "req-cl", name: "Claude Bot", engine: "claude", model: "", effort: "", workspace });
    const codexBot = await mgr.create("owner", { requestId: "req-cx", name: "Codex Bystander", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).filter(b => b.online === 1).length === 2, 20_000, "claude_and_codex_online");

    const convCl = await hub.store.createConversation("owner", [claudeBot.id], "Claude Conv", "conv-cl");
    const convCx = await hub.store.createConversation("owner", [codexBot.id], "Codex Conv", "conv-cx");

    // Warmup turn to establish native Claude session ID.
    await hub.store.sendMessage("owner", { conversationId: convCl.id, clientMsgId: "cl0", text: "CLAUDE_WARMUP", attachments: [] });
    await hub.store.sendMessage("owner", { conversationId: convCx.id, clientMsgId: "cx0", text: "CODEX_WARMUP", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(claudeBot.id);
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(codexBot.id);
    await until(
      async () => (
        (await botRepliesInConversation(hub, convCl.id)).some(t => t.includes("CLAUDE_WARMUP"))
        && (await botRepliesInConversation(hub, convCx.id)).some(t => t.includes("CODEX_WARMUP"))
      ),
      12_000,
      "claude_warmup_done",
      async () => JSON.stringify({
        claudeStatus: mgr.serviceStatus(claudeBot.id).text,
        codexStatus: mgr.serviceStatus(codexBot.id).text,
        claudeEvents: await readEventLog(claudeLog),
        codexEvents: await readEventLog(codexLog),
        claudeMsgs: await hub.store.db.all("SELECT id, author_type, status, blocks_json FROM messages WHERE conversation_id=?", [convCl.id]),
        codexMsgs: await hub.store.db.all("SELECT id, author_type, status, blocks_json FROM messages WHERE conversation_id=?", [convCx.id]),
        deliveries: await hub.store.db.all("SELECT bot_id, message_id, status, dispatched FROM deliveries"),
      }, null, 2),
    );

    const claudePid1 = mgr.childPids().get(claudeBot.id)!;
    const codexPid1 = mgr.childPids().get(codexBot.id)!;
    const claudeSessionId = await readPrimarySessionId(path.join(hostDir, "bots", claudeBot.id, "session.json"));
    expect(claudeSessionId).toBeTruthy();

    // Hold Turn 1 on Claude Bot and queue Turn 2.
    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: convCl.id, clientMsgId: "cl1", text: "HOLD_TURN_CL1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(claudeBot.id);
    await until(async () => (await readEventLog(claudeLog)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_CL1")), 15_000, "claude_turn_held");

    await hub.store.sendMessage("owner", { conversationId: convCl.id, clientMsgId: "cl2", text: "CLAUDE_QUEUED_AFTER_REINSTALL", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(claudeBot.id);

    // Same-path, same-version reinstall of Claude CLI.
    await writeSyntheticClaudeCli(claudeBin, { gen: "claude-v2", logFile: claudeLog, gateFile, atomicReplace: true });
    await until(() => mgr.isRestartPending(claudeBot.id), 10_000, "claude_restart_pending");
    expect(mgr.childPids().get(claudeBot.id)).toBe(claudePid1);

    // Release Turn 1 -> finishes on claude-v1 -> restarts onto claude-v2 -> resumes session -> executes queued Turn 2 ONCE on claude-v2.
    await unlink(gateFile);
    await until(() => {
      const pid = mgr.childPids().get(claudeBot.id);
      return pid !== undefined && pid !== claudePid1;
    }, 15_000, "claude_restarted");
    await until(async () => (await botRepliesInConversation(hub, convCl.id)).some(t => t.includes("CLAUDE_QUEUED_AFTER_REINSTALL")), 20_000, "claude_queued_done");

    const claudeReplies = await botRepliesInConversation(hub, convCl.id);
    expect(claudeReplies.find(t => t.includes("HOLD_TURN_CL1"))).toContain("CLAUDE_REPLY[claude-v1|");
    const queuedReplies = claudeReplies.filter(t => t.includes("CLAUDE_QUEUED_AFTER_REINSTALL"));
    expect(queuedReplies).toHaveLength(1);
    expect(queuedReplies[0]).toContain("CLAUDE_REPLY[claude-v2|");
    expect(queuedReplies[0]).toContain(`session=${claudeSessionId}`);
    expect(queuedReplies[0]).toContain("resumed=true");

    // Codex bystander Bot was completely unaffected.
    expect(mgr.childPids().get(codexBot.id)).toBe(codexPid1);
  }, 60_000);

  it("isolates two Bots of the same engine bound to different CLI installation paths on the same Host", async () => {
    const root = await makeTempDir("cli-update-same-engine-paths-");
    const hostDir = path.join(root, "host");
    const dirAlpha = path.join(root, "codex-alpha");
    const dirBeta = path.join(root, "codex-beta");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, dirAlpha, dirBeta, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logAlpha = path.join(root, "alpha.jsonl");
    const logBeta = path.join(root, "beta.jsonl");
    const binAlpha = path.join(dirAlpha, "codex");
    const binBeta = path.join(dirBeta, "codex");
    await writeSyntheticCodexCli(binAlpha, { gen: "alpha-v1", logFile: logAlpha });
    await writeSyntheticCodexCli(binBeta, { gen: "beta-v1", logFile: logBeta });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: binAlpha },
        cliWatch: { pollIntervalMs: 100, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    // Launch Bot Alpha bound to binAlpha.
    const botAlpha = await mgr.create("owner", { requestId: "req-alpha", name: "Codex Alpha", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === botAlpha.id && b.online === 1), 20_000, "alpha_online");
    const pidAlpha1 = mgr.childPids().get(botAlpha.id)!;

    // Point host engine settings to binBeta (leaves running Bot Alpha untouched), then launch Bot Beta bound to binBeta.
    await hub.engineSettings.update({ engine: "codex", path: binBeta, revision: "default", requestId: "set-beta" }, apply => apply());
    const botBeta = await mgr.create("owner", { requestId: "req-beta", name: "Codex Beta", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === botBeta.id && b.online === 1), 20_000, "beta_online");
    const pidBeta1 = mgr.childPids().get(botBeta.id)!;
    expect(mgr.childPids().get(botAlpha.id)).toBe(pidAlpha1);

    // Replace ONLY binBeta -> Bot Beta restarts while Bot Alpha (same engine, different install path) stays untouched!
    await writeSyntheticCodexCli(binBeta, { gen: "beta-v2", logFile: logBeta, atomicReplace: true });
    await until(() => {
      const pid = mgr.childPids().get(botBeta.id);
      return pid !== undefined && pid !== pidBeta1;
    }, 15_000, "beta_restarted");
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === botBeta.id && b.online === 1), 15_000, "beta_back_online");

    expect(mgr.childPids().get(botAlpha.id)).toBe(pidAlpha1);
  }, 45_000);

  it("resumes withheld Hub dispatch admission when a worker fails to confirm an idle restart IPC", async () => {
    const root = await makeTempDir("cli-update-unconfirmed-ipc-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    await Promise.all([hostDir, cliDir].map(d => mkdir(d, { recursive: true })));
    const bin = path.join(cliDir, "codex");
    await writeFile(bin, "#!/bin/sh\necho v1\n");
    await chmod(bin, 0o755);

    const hub = await HubServer.start({ stateDir: hostDir });
    cleanups.push(() => hub.close());
    const resumed: string[] = [];
    const manager = new BotManager(
      hub.store,
      hostDir,
      {
        entrypoint: path.resolve("tests/fixtures/managed-bot-worker.mjs"),
        env: { PATH: process.env.PATH, CODEX_EXECUTABLE: bin, TAROCUB_FIXTURE_ACK: "none" },
        onRestartAdmissionResumed: (id) => { resumed.push(id); },
        cliWatch: { pollIntervalMs: 60_000, settleMs: 0 },
      },
      () => hub.instanceUrl,
      async () => {},
    );
    cleanups.push(() => manager.close());

    const bot = await manager.create("owner", { requestId: "req-noack", name: "NoAck", engine: "codex", model: "", effort: "", workspace: "" });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 15_000, "noack_online");

    // Replace binary and trigger check -> restartAdmissionPaused sets true during IPC wait,
    // then clears and fires onRestartAdmissionResumed after 3s IPC timeout!
    const next = path.join(cliDir, "codex.next");
    await writeFile(next, "#!/bin/sh\necho v2\n");
    await chmod(next, 0o755);
    await rename(next, bin);

    manager.checkCliUpdates();
    await until(() => manager.isRestartPending(bot.id), 2_000, "admission_paused");
    await until(() => resumed.includes(bot.id), 8_000, "admission_resumed");
    expect(manager.isRestartPending(bot.id)).toBe(false);
  }, 20_000);

  it("defers an already-claimed in-flight queue.take handoff when idle restart confirms and executes it once on the new CLI", async () => {
    const root = await makeTempDir("cli-update-inflight-take-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "loaded-old", logFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 100, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-take-race", name: "Take Race", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "take_race_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "Take Race Conv", "conv-take-race");

    // Warmup so the old Codex app-server process is live and session.json is persisted.
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "tr-w0", text: "WARMUP_RACE", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("WARMUP_RACE")), 20_000, "take_race_warmup");

    const pid1 = mgr.childPids().get(bot.id)!;
    const threadBefore = await readPrimarySessionId(path.join(hostDir, "bots", bot.id, "session.json"));
    expect(threadBefore).toMatch(/^thr_fixture_/);

    // Pause Hub's queue.take AFTER HubPromptQueue.take durably marked dispatched=1 and BEFORE returning to the old socket.
    let pausedReached!: () => void;
    const pausedPromise = new Promise<void>(resolve => { pausedReached = resolve; });
    let releasePause!: () => void;
    const releasePromise = new Promise<void>(resolve => { releasePause = resolve; });
    let interceptOnce = true;
    const originalConversationForBot = hub.store.conversationForBot.bind(hub.store);
    const spy = vi.spyOn(hub.store, "conversationForBot").mockImplementation(async (...args) => {
      const value = await originalConversationForBot(...args);
      if (interceptOnce) {
        interceptOnce = false;
        pausedReached();
        await releasePromise;
      }
      return value;
    });
    cleanups.push(async () => { releasePause(); spy.mockRestore(); });

    // Send M2 -> worker calls queue.take -> SQLite claims dispatched=1 -> pauses inside Hub before reply!
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "tr-m2", text: "INFLIGHT_TAKE_M2", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await pausedPromise;

    // Replace the CLI while queue.take is suspended mid-flight, and wait until idle restart is confirmed on the old worker.
    await writeSyntheticCodexCli(codexBin, { gen: "loaded-new", logFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "take_race_restart_confirmed");

    // Release the paused queue.take -> Hub withholds delivery & marks replayQueue, old worker exits 75,
    // new worker boots loaded-new and replays M2 exactly once on loaded-new!
    releasePause();

    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1;
    }, 15_000, "take_race_restarted");
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("INFLIGHT_TAKE_M2")), 20_000, "take_race_m2_done");

    const replies = await botRepliesInConversation(hub, conv.id);
    const m2Replies = replies.filter(t => t.includes("INFLIGHT_TAKE_M2"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[loaded-new|");
    expect(m2Replies[0]).toContain(`thread=${threadBefore}`);

    const events = await readEventLog(logFile);
    const m2Events = events.filter(e => e.event === "turn.completed" && String(e.prompt).includes("INFLIGHT_TAKE_M2"));
    expect(m2Events).toHaveLength(1);
    expect(m2Events[0]).toMatchObject({ gen: "loaded-new", threadId: threadBefore });
  }, 60_000);

  it("keeps a Pi Bot with per-Bot bot.env PI_EXECUTABLE stable across idle intervals and manual restart, ignores PATH pi changes, and restarts only when its bound Pi CLI changes", async () => {
    const root = await makeTempDir("cli-update-pi-per-bot-");
    const hostDir = path.join(root, "host");
    const pathBinDir = path.join(root, "path-bin");
    const customPiDir = path.join(root, "custom-pi");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, pathBinDir, customPiDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const pathPi = path.join(pathBinDir, "pi");
    const botPi = path.join(customPiDir, "pi");
    const piScript = (ver: string) => `#!/usr/bin/env node\nconsole.log(${JSON.stringify(ver)});\n`;
    await writeFile(pathPi, piScript("path-pi-v1"), "utf8");
    await chmod(pathPi, 0o755);
    await writeFile(botPi, piScript("bot-pi-v1"), "utf8");
    await chmod(botPi, 0o755);

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: `${pathBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: home, TAROBOT_MODEL_DISCOVERY: "0" },
        cliWatch: { pollIntervalMs: 80, settleMs: 100 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-pi-bot", name: "Pi Per-Bot", engine: "pi", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "pi_bot_initial_online");

    // Configure per-Bot PI_EXECUTABLE in bot.env (distinct from PATH pi) and perform one normal manual idle restart.
    await writeFile(path.join(hostDir, "bots", bot.id, "bot.env"), `PI_EXECUTABLE=${botPi}\n`, "utf8");
    const pidBeforeManual = mgr.childPids().get(bot.id)!;
    const manual = await mgr.restart(bot.id, "manual_apply_bot_env");
    expect(manual.ok).toBe(true);
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pidBeforeManual;
    }, 15_000, "pi_bot_manual_restarted");
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 15_000, "pi_bot_reonline");

    const stablePid = mgr.childPids().get(bot.id)!;

    // 1) With neither CLI changing, wait across many watcher poll intervals: ZERO automatic restarts!
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(mgr.childPids().get(bot.id)).toBe(stablePid);
    const zeroAudits = await hub.store.db.all("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
    expect(zeroAudits).toHaveLength(0);

    // 2) Replace the unused PATH pi binary: STILL zero restarts!
    const stagedPathPi = `${pathPi}.v2`;
    await writeFile(stagedPathPi, piScript("path-pi-v2"), "utf8");
    await chmod(stagedPathPi, 0o755);
    await rename(stagedPathPi, pathPi);
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(mgr.childPids().get(bot.id)).toBe(stablePid);
    expect(await hub.store.db.all("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'")).toHaveLength(0);

    // 3) Replace the Bot's bound per-Bot PI_EXECUTABLE -> restarts cleanly ONCE!
    const stagedBotPi = `${botPi}.v2`;
    await writeFile(stagedBotPi, piScript("bot-pi-v2"), "utf8");
    await chmod(stagedBotPi, 0o755);
    await rename(stagedBotPi, botPi);
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== stablePid;
    }, 15_000, "pi_bot_restarted_on_bound_cli_update");
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 15_000, "pi_bot_post_update_online");

    const updatedPid = mgr.childPids().get(bot.id)!;
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(mgr.childPids().get(bot.id)).toBe(updatedPid);
    expect(await hub.store.db.all("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'")).toHaveLength(1);
  }, 60_000);

  it("defers a Core-queued group-chat /q turn when idle restart confirms and executes it once on the new CLI after the active turn finishes", async () => {
    const root = await makeTempDir("cli-update-group-queue-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "group-hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "group-old", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 100, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-grp-q", name: "Group Queue", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "group_bot_online");
    const group = await hub.store.createConversation("owner", [bot.id], "Group Chat", "conv-group-q", { type: "group" });

    // Hold Turn 1 in the group chat on group-old.
    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "gq-1", text: "HOLD_TURN_GROUP_1", attachments: [], mentions: [bot.id] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_GROUP_1")), 15_000, "group_turn1_held");

    // Submit Turn 2 via /q so it is pushed into Core's chatQueue and logs engine.lock.waiting BEFORE CLI update!
    const msg2 = (await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "gq-2", text: "/q GROUP_QUEUED_M2", attachments: [], mentions: [bot.id] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    const timelinePath = path.join(hostDir, "bots", bot.id, "timeline.log.jsonl");
    await until(async () => {
      try {
        const raw = await readFile(timelinePath, "utf8");
        return raw.includes("engine.lock.waiting") && raw.includes(msg2.id);
      } catch {
        return false;
      }
    }, 15_000, "group_turn2_waiting_in_core_queue");

    // Confirm engine has NOT started Turn 2 yet.
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("GROUP_QUEUED_M2"))).toBe(false);
    const pid1 = mgr.childPids().get(bot.id)!;

    // Replace the CLI and wait until idle restart is scheduled & confirmed while old worker is still alive.
    await writeSyntheticCodexCli(codexBin, { gen: "group-new", logFile, gateFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "group_restart_confirmed");
    expect(mgr.childPids().get(bot.id)).toBe(pid1);

    // Release Turn 1 -> Turn 1 finishes on group-old -> Turn 2 defers out of Core queue,
    // rolls back its receipt, old worker exits 75, new worker replays Turn 2 ONCE on group-new!
    await unlink(gateFile);

    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1;
    }, 15_000, "group_bot_restarted");
    await until(async () => (await botRepliesInConversation(hub, group.id)).some(t => t.includes("GROUP_QUEUED_M2")), 20_000, "group_turn2_completed_on_new");

    const replies = await botRepliesInConversation(hub, group.id);
    expect(replies.find(t => t.includes("HOLD_TURN_GROUP_1"))).toContain("CODEX_REPLY[group-old|");
    const m2Replies = replies.filter(t => t.includes("GROUP_QUEUED_M2"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[group-new|");

    const events = await readEventLog(logFile);
    const m2Events = events.filter(e => e.event === "turn.completed" && String(e.prompt).includes("GROUP_QUEUED_M2"));
    expect(m2Events).toHaveLength(1);
    expect(m2Events[0]).toMatchObject({ gen: "group-new" });

    // Deferred Turn 2 must NOT appear as an interrupted startup-recovery failure in timeline.jsonl.
    const timelineFinal = await readFile(timelinePath, "utf8");
    const interruptedForM2 = timelineFinal.split("\n").filter(Boolean).some(line => line.includes(msg2.id) && line.includes('"outcome":"interrupted"'));
    expect(interruptedForM2).toBe(false);
  }, 60_000);

  it("defers a Core-queued group-chat /q turn even when idle restart confirms during async startup preparation (prepareConversation RPC)", async () => {
    const root = await makeTempDir("cli-update-prep-race-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "prep-hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "prep-old", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 100, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-prep-race", name: "Prep Race", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "prep_bot_online");
    const group = await hub.store.createConversation("owner", [bot.id], "Prep Group", "conv-prep-group", { type: "group" });

    // Hold Turn 1 in group chat on prep-old.
    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "pr-1", text: "HOLD_TURN_PREP_1", attachments: [], mentions: [bot.id] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_PREP_1")), 15_000, "prep_turn1_held");

    // Submit Turn 2 via /q and wait until it is waiting inside Core's chatQueue.
    const msg2 = (await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "pr-2", text: "/q PREP_RACE_M2", attachments: [], mentions: [bot.id] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    const timelinePath = path.join(hostDir, "bots", bot.id, "timeline.log.jsonl");
    await until(async () => {
      try {
        const raw = await readFile(timelinePath, "utf8");
        return raw.includes("engine.lock.waiting") && raw.includes(msg2.id);
      } catch {
        return false;
      }
    }, 15_000, "prep_turn2_waiting");

    // Intercept Turn 2's Hub `conversation` RPC inside runNormalizedCoreMessage -> prepareConversation.
    let prepareReached!: () => void;
    const prepareReachedPromise = new Promise<void>(resolve => { prepareReached = resolve; });
    let releasePrepare!: () => void;
    const releasePreparePromise = new Promise<void>(resolve => { releasePrepare = resolve; });
    let interceptNextConversationRpc = true;
    const originalConversationForBot = hub.store.conversationForBot.bind(hub.store);
    const spy = vi.spyOn(hub.store, "conversationForBot").mockImplementation(async (botId, conversationId) => {
      const value = await originalConversationForBot(botId, conversationId);
      if (interceptNextConversationRpc && botId === bot.id && conversationId === group.id) {
        interceptNextConversationRpc = false;
        prepareReached();
        await releasePreparePromise;
      }
      return value;
    });
    cleanups.push(async () => { releasePrepare(); spy.mockRestore(); });

    const pid1 = mgr.childPids().get(bot.id)!;

    // Release Turn 1 -> Turn 1 completes on prep-old -> Turn 2 acquires chatQueue slot, enters
    // runNormalizedCoreMessage, and suspends on its Hub `conversation` RPC before starting engine!
    await unlink(gateFile);
    await prepareReachedPromise;
    await until(async () => (await botRepliesInConversation(hub, group.id)).some(t => t.includes("HOLD_TURN_PREP_1")), 15_000, "prep_turn1_replied");
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("PREP_RACE_M2"))).toBe(false);

    // Replace the CLI while Turn 2 is paused mid-prepareConversation and wait until idle restart is confirmed.
    await writeSyntheticCodexCli(codexBin, { gen: "prep-new", logFile, gateFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "prep_restart_confirmed");
    expect(mgr.childPids().get(bot.id)).toBe(pid1);

    // Release prepareConversation -> Turn 2 must defer BEFORE any command/engine side effect,
    // old worker exits 75, and replacement worker runs Turn 2 strictly once on prep-new!
    releasePrepare();

    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1;
    }, 15_000, "prep_bot_restarted");
    await until(async () => (await botRepliesInConversation(hub, group.id)).some(t => t.includes("PREP_RACE_M2")), 20_000, "prep_turn2_completed");

    const replies = await botRepliesInConversation(hub, group.id);
    expect(replies.find(t => t.includes("HOLD_TURN_PREP_1"))).toContain("CODEX_REPLY[prep-old|");
    const m2Replies = replies.filter(t => t.includes("PREP_RACE_M2"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[prep-new|");

    const events = await readEventLog(logFile);
    const m2Events = events.filter(e => e.event === "turn.completed" && String(e.prompt).includes("PREP_RACE_M2"));
    expect(m2Events).toHaveLength(1);
    expect(m2Events[0]).toMatchObject({ gen: "prep-new" });

    const timelineFinal = await readFile(timelinePath, "utf8");
    const interruptedForM2 = timelineFinal.split("\n").filter(Boolean).some(line => line.includes(msg2.id) && line.includes('"outcome":"interrupted"'));
    expect(interruptedForM2).toBe(false);
  }, 60_000);

  it("holds replacement worker respawn when a second reinstall removes the CLI after idle restart was confirmed, preserving queued turns for the latest CLI", async () => {
    const root = await makeTempDir("cli-update-respawn-gap-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "gap-hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "gap-v1", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 80, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-gap", name: "Respawn Gap", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "gap_bot_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "Gap Conv", "conv-gap");

    // Hold Turn 1 on gap-v1 and queue Turn 2.
    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "gap-1", text: "HOLD_TURN_GAP_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_GAP_1")), 15_000, "gap_turn1_held");

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "gap-2", text: "MUST_RUN_ON_V3_AFTER_GAP", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);

    const pid1 = mgr.childPids().get(bot.id)!;

    // First reinstall (v1 -> v2) settles and confirms idle restart while Turn 1 is still active.
    await writeSyntheticCodexCli(codexBin, { gen: "gap-v2", logFile, gateFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "gap_v2_restart_confirmed");
    expect(mgr.childPids().get(bot.id)).toBe(pid1);

    // Second reinstall starts before Turn 1 finishes: CLI binary is temporarily absent (fingerprint === null).
    await unlink(codexBin);

    // Release Turn 1 -> finishes cleanly on gap-v1 and old worker exits 75.
    await unlink(gateFile);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("HOLD_TURN_GAP_1")), 15_000, "gap_turn1_replied");
    await until(() => mgr.childPids().get(bot.id) === undefined, 15_000, "gap_old_worker_exited");

    // Wait well past the normal 500ms respawn delay while the CLI is still absent:
    // replacement worker MUST NOT boot, ZERO error replies may be posted, and Turn 2 MUST remain pending!
    await new Promise(resolve => setTimeout(resolve, 1_200));
    expect(mgr.childPids().get(bot.id)).toBeUndefined();
    expect(mgr.serviceStatus(bot.id).text).toContain("等待引擎 CLI 安装完成");

    const errorMsgsDuringGap = await hub.store.db.all<{ id: string }>(
      "SELECT id FROM messages WHERE conversation_id=? AND status='error'",
      [conv.id],
    );
    expect(errorMsgsDuringGap).toHaveLength(0);

    const deliveryDuringGap = await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
      [bot.id, msg2.id],
    );
    expect(deliveryDuringGap?.status).toBe("pending");
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("MUST_RUN_ON_V3_AFTER_GAP"))).toBe(false);

    // Finish the second reinstall by installing gap-v3 -> replacement worker spawns after settle
    // and executes the preserved queued Turn 2 strictly once on gap-v3!
    await writeSyntheticCodexCli(codexBin, { gen: "gap-v3", logFile, gateFile, atomicReplace: true });

    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1;
    }, 15_000, "gap_replacement_spawned_on_v3");
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("MUST_RUN_ON_V3_AFTER_GAP")), 20_000, "gap_turn2_completed_on_v3");

    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.find(t => t.includes("HOLD_TURN_GAP_1"))).toContain("CODEX_REPLY[gap-v1|");
    const m2Replies = replies.filter(t => t.includes("MUST_RUN_ON_V3_AFTER_GAP"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[gap-v3|");

    const events = await readEventLog(logFile);
    const m2Events = events.filter(e => e.event === "turn.completed" && String(e.prompt).includes("MUST_RUN_ON_V3_AFTER_GAP"));
    expect(m2Events).toHaveLength(1);
    expect(m2Events[0]).toMatchObject({ gen: "gap-v3" });

    const errorMsgsFinal = await hub.store.db.all<{ id: string }>(
      "SELECT id FROM messages WHERE conversation_id=? AND status='error'",
      [conv.id],
    );
    expect(errorMsgsFinal).toHaveLength(0);
  }, 60_000);

  it("preserves CLI installation wait across Host drain and cancelDrain when CLI is absent", async () => {
    const root = await makeTempDir("cli-update-drain-cancel-gap-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "drain-gap-hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "drain-v1", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 80, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-drain-gap", name: "Drain Gap", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "drain_gap_bot_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "Drain Gap Conv", "conv-drain-gap");

    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "dg-1", text: "HOLD_TURN_DRAIN_GAP_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_DRAIN_GAP_1")), 15_000, "drain_gap_t1_held");

    // Confirm CLI update v1 -> v2 and queue Turn 2.
    await writeSyntheticCodexCli(codexBin, { gen: "drain-v2", logFile, gateFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "drain_gap_v2_confirmed");

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "dg-2", text: "SURVIVES_DRAIN_CANCEL_GAP", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    const pid1 = mgr.childPids().get(bot.id)!;

    // Begin Host drain before Turn 1 exits, remove CLI, release Turn 1, wait until fully drained.
    await mgr.drain("drain-r6-gap");
    await unlink(codexBin);
    await unlink(gateFile);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("HOLD_TURN_DRAIN_GAP_1")), 15_000, "drain_gap_t1_done");
    await until(() => mgr.drainStatus().drained, 15_000, "drain_gap_host_drained");

    // Cancel Host drain while CLI is STILL absent: Bot MUST hold respawn without booting or consuming Turn 2!
    await mgr.cancelDrain("drain-r6-gap");
    await new Promise(resolve => setTimeout(resolve, 1_000));

    expect(mgr.childPids().get(bot.id)).toBeUndefined();
    expect(mgr.serviceStatus(bot.id).text).toContain("等待引擎 CLI 安装完成");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    const deliveryDuringGap = await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
      [bot.id, msg2.id],
    );
    expect(deliveryDuringGap).toEqual({ status: "pending", dispatched: 0 });

    // Restore CLI as drain-v3 -> Bot spawns after settle and runs Turn 2 strictly once on drain-v3.
    await writeSyntheticCodexCli(codexBin, { gen: "drain-v3", logFile, gateFile, atomicReplace: true });
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1;
    }, 15_000, "drain_gap_respawned");
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("SURVIVES_DRAIN_CANCEL_GAP")), 20_000, "drain_gap_t2_done");

    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.find(t => t.includes("HOLD_TURN_DRAIN_GAP_1"))).toContain("CODEX_REPLY[drain-v1|");
    const m2Replies = replies.filter(t => t.includes("SURVIVES_DRAIN_CANCEL_GAP"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[drain-v3|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 60_000);

  it("preserves CLI installation wait when manual restart is clicked while CLI is absent", async () => {
    const root = await makeTempDir("cli-update-manual-restart-gap-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "man-gap-hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "man-v1", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 80, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-man-gap", name: "Manual Gap", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "man_gap_bot_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "Manual Gap Conv", "conv-man-gap");

    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "mg-1", text: "HOLD_TURN_MAN_GAP_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_MAN_GAP_1")), 15_000, "man_gap_t1_held");

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "mg-2", text: "SURVIVES_MANUAL_RESTART_GAP", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    const pid1 = mgr.childPids().get(bot.id)!;

    await writeSyntheticCodexCli(codexBin, { gen: "man-v2", logFile, gateFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "man_gap_v2_confirmed");

    await unlink(codexBin);
    await unlink(gateFile);
    await until(() => mgr.childPids().get(bot.id) === undefined && mgr.serviceStatus(bot.id).text.includes("等待引擎 CLI 安装完成"), 15_000, "man_gap_waiting_for_cli");

    // Click manual restart while CLI is STILL absent: MUST keep waiting, never boot broken worker or consume Turn 2!
    const manual = await mgr.restart(bot.id, "manual_click_while_missing");
    expect(manual.ok).toBe(true);
    if (manual.ok) expect(manual.result.text).toContain("等待引擎 CLI 安装完成");

    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(mgr.childPids().get(bot.id)).toBeUndefined();
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    const deliveryDuringGap = await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
      [bot.id, msg2.id],
    );
    expect(deliveryDuringGap).toEqual({ status: "pending", dispatched: 0 });

    // Restore CLI as man-v3 -> Bot auto-spawns and executes Turn 2 strictly once on man-v3.
    await writeSyntheticCodexCli(codexBin, { gen: "man-v3", logFile, gateFile, atomicReplace: true });
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1;
    }, 15_000, "man_gap_respawned");
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("SURVIVES_MANUAL_RESTART_GAP")), 20_000, "man_gap_t2_done");

    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.find(t => t.includes("HOLD_TURN_MAN_GAP_1"))).toContain("CODEX_REPLY[man-v1|");
    const m2Replies = replies.filter(t => t.includes("SURVIVES_MANUAL_RESTART_GAP"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[man-v3|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 60_000);

  it("defers back to CLI-install wait if CLI disappears after parent fork check and before replacement worker self-check", async () => {
    const root = await makeTempDir("cli-update-fork-toctou-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const turnGate = path.join(root, "toctou-turn.gate");
    const bootGate = path.join(root, "toctou-boot.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "toctou-v1", logFile, gateFile: turnGate });

    // Thin wrapper around the compiled dist/src/index.js that delays child startup while bootGate exists,
    // reproducing the exact TOCTOU window between parent fork() and worker CLI self-inspection.
    const delayedEntrypoint = path.join(root, "delayed-entrypoint.mjs");
    await writeFile(
      delayedEntrypoint,
      [
        `import { existsSync } from "node:fs";`,
        `import { pathToFileURL } from "node:url";`,
        `const gate = ${JSON.stringify(bootGate)};`,
        `while (existsSync(gate)) await new Promise((r) => setTimeout(r, 25));`,
        `await import(pathToFileURL(${JSON.stringify(entrypoint)}).href);`,
        "",
      ].join("\n"),
      "utf8",
    );

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint: delayedEntrypoint,
        env: { PATH: process.env.PATH, HOME: home, TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 80, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-toctou", name: "Fork TOCTOU", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "toctou_bot_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "TOCTOU Conv", "conv-toctou");

    await writeFile(turnGate, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "tc-1", text: "HOLD_TURN_TOCTOU_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_TOCTOU_1")), 15_000, "toctou_t1_held");

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "tc-2", text: "SURVIVES_FORK_TOCTOU_GAP", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    const pid1 = mgr.childPids().get(bot.id)!;

    // Install v2 and confirm idle restart on pid1.
    await writeSyntheticCodexCli(codexBin, { gen: "toctou-v2", logFile, gateFile: turnGate, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "toctou_v2_confirmed");

    // Arm bootGate BEFORE releasing Turn 1 so the replacement worker pauses right after parent fork().
    await writeFile(bootGate, "pause-replacement-boot", "utf8");
    await unlink(turnGate);

    // Wait until parent passes its pre-fork check and actually forks replacement pid2 (still paused at bootGate).
    let pid2: number | undefined;
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      if (pid !== undefined && pid !== pid1) { pid2 = pid; return true; }
      return false;
    }, 15_000, "toctou_replacement_forked");

    // Verify Turn 2 is still pending/dispatched=0, then delete CLI and release pid2 into worker startup!
    expect(await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
      [bot.id, msg2.id],
    )).toEqual({ status: "pending", dispatched: 0 });

    await unlink(codexBin);
    await unlink(bootGate);

    // Replacement pid2 MUST detect missing CLI before connecting to Hub, notify parent, exit 75 cleanly,
    // and return BotManager to CLI-install wait with zero error replies and Turn 2 still pending!
    await until(() => mgr.childPids().get(bot.id) === undefined && mgr.serviceStatus(bot.id).text.includes("等待引擎 CLI 安装完成"), 15_000, "toctou_returned_to_cli_wait");
    await new Promise(resolve => setTimeout(resolve, 1_000));

    expect(mgr.childPids().get(bot.id)).toBeUndefined();
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    expect(await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
      [bot.id, msg2.id],
    )).toEqual({ status: "pending", dispatched: 0 });
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_FORK_TOCTOU_GAP"))).toBe(false);

    // Restore CLI as toctou-v3 -> fresh replacement pid3 spawns after settle and runs Turn 2 strictly once on toctou-v3!
    await writeSyntheticCodexCli(codexBin, { gen: "toctou-v3", logFile, gateFile: turnGate, atomicReplace: true });
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1 && pid !== pid2;
    }, 15_000, "toctou_final_respawned");
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("SURVIVES_FORK_TOCTOU_GAP")), 20_000, "toctou_t2_done");

    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.find(t => t.includes("HOLD_TURN_TOCTOU_1"))).toContain("CODEX_REPLY[toctou-v1|");
    const m2Replies = replies.filter(t => t.includes("SURVIVES_FORK_TOCTOU_GAP"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[toctou-v3|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 60_000);

  it("defers back to CLI-install wait if CLI disappears while the replacement worker's first queue.take response is in flight", async () => {
    const root = await makeTempDir("cli-update-first-pull-gap-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "pull-hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "pull-v1", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 80, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-first-pull", name: "First Pull Gap", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "first_pull_bot_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "First Pull Conv", "conv-first-pull");

    // Hold Turn 1 on pull-v1, queue Turn 2, and confirm idle restart for pull-v2.
    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "fp-1", text: "HOLD_TURN_PULL_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_PULL_1")), 15_000, "first_pull_t1_held");

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "fp-2", text: "SURVIVES_FIRST_PULL_GAP", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    const pid1 = mgr.childPids().get(bot.id)!;

    await writeSyntheticCodexCli(codexBin, { gen: "pull-v2", logFile, gateFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "first_pull_v2_confirmed");

    // Suspend the replacement worker's FIRST queue.take response right after SQLite marks dispatched=1!
    let pullInterceptArmed = false;
    let pullPaused!: () => void;
    const pullPausedPromise = new Promise<void>(resolve => { pullPaused = resolve; });
    let releasePull!: () => void;
    const releasePullPromise = new Promise<void>(resolve => { releasePull = resolve; });
    const originalConversationForBot = hub.store.conversationForBot.bind(hub.store);
    const spy = vi.spyOn(hub.store, "conversationForBot").mockImplementation(async (botId, conversationId) => {
      const value = await originalConversationForBot(botId, conversationId);
      if (pullInterceptArmed && botId === bot.id && conversationId === conv.id) {
        const row = await hub.store.db.get<{ status: string; dispatched: number }>(
          "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
          [bot.id, msg2.id],
        );
        if (row?.status === "pending" && row.dispatched === 1) {
          pullInterceptArmed = false;
          pullPaused();
          await releasePullPromise;
        }
      }
      return value;
    });
    cleanups.push(async () => { releasePull(); spy.mockRestore(); });

    // Arm intercept right before releasing Turn 1 so pid1 exits cleanly and pid2's first queue.take pauses in flight.
    pullInterceptArmed = true;
    await unlink(gateFile);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("HOLD_TURN_PULL_1")), 15_000, "first_pull_t1_done");
    await pullPausedPromise;

    const pid2 = mgr.childPids().get(bot.id);
    expect(pid2).toBeDefined();
    expect(pid2).not.toBe(pid1);
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_FIRST_PULL_GAP"))).toBe(false);

    // Delete CLI while pid2's first queue.take response is in flight, then release the Hub response!
    await unlink(codexBin);
    releasePull();

    // pid2 MUST detect the missing CLI upon queue.take return, defer without acking or posting error replies,
    // notify parent via worker.cli_not_ready, exit 75 cleanly, and return BotManager to CLI-install wait!
    await until(() => mgr.childPids().get(bot.id) === undefined && mgr.serviceStatus(bot.id).text.includes("等待引擎 CLI 安装完成"), 15_000, "first_pull_returned_to_wait");
    await new Promise(resolve => setTimeout(resolve, 1_000));

    expect(mgr.childPids().get(bot.id)).toBeUndefined();
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    const deliveryDuringGap = await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
      [bot.id, msg2.id],
    );
    expect(deliveryDuringGap?.status).toBe("pending");
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_FIRST_PULL_GAP"))).toBe(false);

    // Restore CLI as pull-v3 -> fresh pid3 spawns after settle, replays Turn 2, and runs it strictly once on pull-v3!
    await writeSyntheticCodexCli(codexBin, { gen: "pull-v3", logFile, gateFile, atomicReplace: true });
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1 && pid !== pid2;
    }, 15_000, "first_pull_respawned_on_v3");
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("SURVIVES_FIRST_PULL_GAP")), 20_000, "first_pull_t2_done");

    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.find(t => t.includes("HOLD_TURN_PULL_1"))).toContain("CODEX_REPLY[pull-v1|");
    const m2Replies = replies.filter(t => t.includes("SURVIVES_FIRST_PULL_GAP"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[pull-v3|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 60_000);

  it("defers back to CLI-install wait if CLI disappears while the replacement worker is downloading turn attachments before engine start", async () => {
    const root = await makeTempDir("cli-update-attachment-gap-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "att-hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "att-v1", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 80, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-att-gap", name: "Attachment Gap", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "att_gap_bot_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "Attachment Gap Conv", "conv-att-gap");

    // Upload a verified attachment for Turn 2.
    const attBytes = Buffer.from("attachment-payload-r8", "utf8");
    const attCreated = await hub.attachments.create("owner", {
      conversationId: conv.id,
      name: "note.txt",
      size: attBytes.length,
      mime: "text/plain",
      sha256: createHash("sha256").update(attBytes).digest("hex"),
    });
    await hub.attachments.putChunk("owner", attCreated.id, 0, attBytes);
    await hub.attachments.complete("owner", attCreated.id);

    // Hold Turn 1 on att-v1, queue Turn 2 with the verified attachment, confirm att-v2.
    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "ag-1", text: "HOLD_TURN_ATT_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_ATT_1")), 15_000, "att_gap_t1_held");

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "ag-2", text: "SURVIVES_ATTACHMENT_GAP", attachments: [attCreated.id] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    const pid1 = mgr.childPids().get(bot.id)!;

    await writeSyntheticCodexCli(codexBin, { gen: "att-v2", logFile, gateFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "att_gap_v2_confirmed");

    // Suspend the replacement worker's FIRST attachment download on Hub.
    let downloadPaused!: () => void;
    const downloadPausedPromise = new Promise<void>(resolve => { downloadPaused = resolve; });
    let releaseDownload!: () => void;
    const releaseDownloadPromise = new Promise<void>(resolve => { releaseDownload = resolve; });
    let interceptOnce = true;
    const originalDownload = hub.attachments.download.bind(hub.attachments);
    const spy = vi.spyOn(hub.attachments, "download").mockImplementation(async (actor, id) => {
      const file = await originalDownload(actor, id);
      if (interceptOnce && id === attCreated.id) {
        interceptOnce = false;
        downloadPaused();
        await releaseDownloadPromise;
      }
      return file;
    });
    cleanups.push(async () => { releaseDownload(); spy.mockRestore(); });

    await unlink(gateFile);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("HOLD_TURN_ATT_1")), 15_000, "att_gap_t1_done");
    await downloadPausedPromise;

    const pid2 = mgr.childPids().get(bot.id);
    expect(pid2).toBeDefined();
    expect(pid2).not.toBe(pid1);
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_ATTACHMENT_GAP"))).toBe(false);

    // Delete CLI while attachment download is in flight, then release download!
    await unlink(codexBin);
    releaseDownload();

    // pid2 MUST defer after download before creating a run card / starting engine, roll back receipt,
    // keep Turn 2 pending, post zero error replies, and return BotManager to CLI-install wait!
    await until(() => mgr.childPids().get(bot.id) === undefined && mgr.serviceStatus(bot.id).text.includes("等待引擎 CLI 安装完成"), 15_000, "att_gap_returned_to_wait");
    await new Promise(resolve => setTimeout(resolve, 1_000));

    expect(mgr.childPids().get(bot.id)).toBeUndefined();
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    const deliveryDuringGap = await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
      [bot.id, msg2.id],
    );
    expect(deliveryDuringGap?.status).toBe("pending");
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_ATTACHMENT_GAP"))).toBe(false);

    // Restore CLI as att-v3 -> fresh pid3 spawns, downloads attachment, and executes Turn 2 strictly once on att-v3!
    await writeSyntheticCodexCli(codexBin, { gen: "att-v3", logFile, gateFile, atomicReplace: true });
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1 && pid !== pid2;
    }, 15_000, "att_gap_respawned_on_v3");
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("SURVIVES_ATTACHMENT_GAP")), 20_000, "att_gap_t2_done");

    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.find(t => t.includes("HOLD_TURN_ATT_1"))).toContain("CODEX_REPLY[att-v1|");
    const m2Replies = replies.filter(t => t.includes("SURVIVES_ATTACHMENT_GAP"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[att-v3|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 60_000);

  it("defers back to CLI-install wait if CLI disappears while the replacement worker is waiting on the Bridge session lock before engine start", async () => {
    const root = await makeTempDir("cli-update-bridge-lock-gap-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const gateFile = path.join(root, "lock-hold.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "lock-v1", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 80, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-lock-gap", name: "Bridge Lock Gap", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 20_000, "lock_gap_bot_online");
    const conv = await hub.store.createConversation("owner", [bot.id], "Bridge Lock Conv", "conv-lock-gap");

    // Warmup turn so session.json persists the real sessionId to lock externally.
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "lg-0", text: "LOCK_GAP_WARMUP", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("LOCK_GAP_WARMUP")), 20_000, "lock_gap_warmup_done");

    const sessionId = await readPrimarySessionId(path.join(hostDir, "bots", bot.id, "session.json"));
    expect(sessionId).toMatch(/^thr_fixture_/);

    // Hold Turn 1 on lock-v1, queue Turn 2, confirm lock-v2.
    await writeFile(gateFile, "hold", "utf8");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "lg-1", text: "HOLD_TURN_LOCK_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && String(e.prompt).includes("HOLD_TURN_LOCK_1")), 15_000, "lock_gap_t1_held");

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "lg-2", text: "SURVIVES_BRIDGE_LOCK_GAP", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    const pid1 = mgr.childPids().get(bot.id)!;

    await writeSyntheticCodexCli(codexBin, { gen: "lock-v2", logFile, gateFile, atomicReplace: true });
    await until(async () => {
      const audits = await hub.store.db.all<{ id: number }>("SELECT id FROM audit_log WHERE kind='bot.cli_update_restart_scheduled'");
      return audits.length >= 1 && mgr.isRestartPending(bot.id);
    }, 10_000, "lock_gap_v2_confirmed");

    // Release Turn 1, wait until old worker exits 75, and acquire the cross-process Bridge session lock
    // BEFORE replacement worker pid2 starts Turn 2 on the engine!
    await unlink(gateFile);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("HOLD_TURN_LOCK_1")), 15_000, "lock_gap_t1_done");
    await until(() => mgr.childPids().get(bot.id) === undefined, 15_000, "lock_gap_old_exited");

    let lockAcquired!: () => void;
    const lockAcquiredPromise = new Promise<void>(resolve => { lockAcquired = resolve; });
    let releaseLock!: () => void;
    const releaseLockPromise = new Promise<void>(resolve => { releaseLock = resolve; });
    const lockTask = withBridgeTurnLock(sessionId!, async () => {
      lockAcquired();
      await releaseLockPromise;
    });
    cleanups.push(async () => { releaseLock(); await lockTask.catch(() => undefined); });
    await lockAcquiredPromise;

    // Wait for replacement pid2 to reach the Bridge session lock and log engine.lock.waiting!
    const timelinePath = path.join(hostDir, "bots", bot.id, "timeline.log.jsonl");
    await until(async () => {
      try {
        const raw = await readFile(timelinePath, "utf8");
        return raw.includes("engine.lock.waiting") && raw.includes(msg2.id);
      } catch {
        return false;
      }
    }, 25_000, "lock_gap_turn2_waiting_on_bridge_lock");

    const pid2 = mgr.childPids().get(bot.id);
    expect(pid2).toBeDefined();
    expect(pid2).not.toBe(pid1);
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_BRIDGE_LOCK_GAP"))).toBe(false);

    // Delete CLI while pid2 is blocked on the Bridge session lock, then release the lock!
    await unlink(codexBin);
    releaseLock();
    await lockTask;

    // pid2 MUST detect missing CLI at assertBeforeEngineStart() synchronously before sendUserMessage(),
    // discard its placeholder run card, roll back its receipt, exit 75 cleanly, and return BotManager to wait!
    await until(() => mgr.childPids().get(bot.id) === undefined && mgr.serviceStatus(bot.id).text.includes("等待引擎 CLI 安装完成"), 15_000, "lock_gap_returned_to_wait");
    await new Promise(resolve => setTimeout(resolve, 1_000));

    expect(mgr.childPids().get(bot.id)).toBeUndefined();
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    const deliveryDuringGap = await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status, dispatched FROM deliveries WHERE bot_id=? AND message_id=?",
      [bot.id, msg2.id],
    );
    expect(deliveryDuringGap?.status).toBe("pending");
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_BRIDGE_LOCK_GAP"))).toBe(false);

    // Restore CLI as lock-v3 -> fresh pid3 spawns after settle, replays Turn 2, and runs it strictly once on lock-v3!
    await writeSyntheticCodexCli(codexBin, { gen: "lock-v3", logFile, gateFile, atomicReplace: true });
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1 && pid !== pid2;
    }, 15_000, "lock_gap_respawned_on_v3");
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("SURVIVES_BRIDGE_LOCK_GAP")), 20_000, "lock_gap_t2_done");

    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.find(t => t.includes("HOLD_TURN_LOCK_1"))).toContain("CODEX_REPLY[lock-v1|");
    const m2Replies = replies.filter(t => t.includes("SURVIVES_BRIDGE_LOCK_GAP"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[lock-v3|");
    expect(m2Replies[0]).toContain(`thread=${sessionId}`);
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);

    const timelineFinal = await readFile(timelinePath, "utf8");
    const interruptedForM2 = timelineFinal.split("\n").filter(Boolean).some(line => line.includes(msg2.id) && line.includes('"outcome":"interrupted"'));
    expect(interruptedForM2).toBe(false);
  }, 60_000);

  it("defers without consuming the queued turn when CodexAppServerAdapter rebuilds for changed effort while the CLI is absent (and on pre-input spawn ENOENT)", async () => {
    const root = await makeTempDir("cli-update-adapter-rebuild-gap-");
    const hubDir = path.join(root, "hub");
    const botDir = path.join(root, "bot");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    await Promise.all([hubDir, botDir, cliDir, workspace].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "adapter-v1", logFile });
    const configPath = path.join(botDir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "codex", workspacePath: workspace, locale: "en", effort: "low" }), "utf8");

    const hub = await HubServer.start({ stateDir: hubDir });
    cleanups.push(() => hub.close());
    const botId = "bot_adapter_gap";
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, "Adapter Gap", hashSecret(secret)]);
    const conv = await hub.store.createConversation("owner", [botId], "Adapter Gap Conv", "conv-adapter-gap");

    const adapter1 = new CodexAppServerAdapter(codexBin, workspace, { ...process.env }, undefined, undefined, undefined, configPath);
    cleanups.push(async () => { await adapter1.destroy?.(); });
    const sessionManager1 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter1);
    const allowAllAccess = {
      load: async () => ({ multiChat: true, policy: "allowlist" as const, allowlist: [] as number[], pendingPairs: [], pairedUsers: [] }),
      issuePairingCode: async () => ({ code: "0" }),
    };
    const bridge1 = new Bridge(allowAllAccess, sessionManager1, adapter1);
    vi.spyOn(bridge1, "checkAccess").mockResolvedValue({ kind: "allow" });
    const runtime1 = createCoreServiceRuntime();
    let cliNotReadyCount = 0;
    let committed = false;
    const checkCliLive = () => {
      const snap = inspectEngineCli("codex", { PATH: process.env.PATH, CODEX_EXECUTABLE: codexBin });
      if (!snap.fingerprint) { cliNotReadyCount++; return false; }
      return true;
    };
    const channel1 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge1,
      runtime: runtime1,
      engine: "codex",
      isQueueAdmissionPaused: () => (!committed && !checkCliLive()) || cliNotReadyCount > 0,
      assertCliReadyForChildSpawn: () => cliNotReadyCount === 0 && checkCliLive(),
      confirmEngineInputCommitted: () => { committed = true; },
    });
    cleanups.push(() => channel1.disconnect());

    // Turn 1 runs cleanly on adapter-v1 (child initialized and committed === true).
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === botId && b.online === 1), 10_000, "adapter_bot_online");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "ad-1", text: "ADAPTER_WARMUP_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);
    await until(
      async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("ADAPTER_WARMUP_1")),
      15_000,
      "adapter_t1_done",
      async () => JSON.stringify({
        committed,
        cliNotReadyCount,
        events: await readEventLog(logFile),
        messages: await hub.store.db.all("SELECT id, author_type, status, blocks_json FROM messages WHERE conversation_id=?", [conv.id]),
        deliveries: await hub.store.db.all("SELECT message_id, status, dispatched FROM deliveries WHERE bot_id=?", [botId]),
      }, null, 2),
    );
    expect(committed).toBe(true);

    // Pause CodexAppServerAdapter.loadRuntimeOptions on Turn 2, change effort to force child rebuild, and unlink CLI!
    let loadPaused!: () => void;
    const loadPausedPromise = new Promise<void>(resolve => { loadPaused = resolve; });
    let releaseLoad!: () => void;
    const releaseLoadPromise = new Promise<void>(resolve => { releaseLoad = resolve; });
    const origLoadRuntimeOptions = (adapter1 as unknown as { loadRuntimeOptions: () => Promise<unknown> }).loadRuntimeOptions.bind(adapter1);
    let interceptOnce = true;
    const loadSpy = vi.spyOn(adapter1 as unknown as { loadRuntimeOptions: () => Promise<unknown> }, "loadRuntimeOptions").mockImplementation(async () => {
      if (interceptOnce) {
        interceptOnce = false;
        loadPaused();
        await releaseLoadPromise;
      }
      return await origLoadRuntimeOptions();
    });
    cleanups.push(async () => { releaseLoad(); loadSpy.mockRestore(); });

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "ad-2", text: "SURVIVES_ADAPTER_REBUILD_GAP", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);
    await loadPausedPromise;

    // Save a new effort (forcing app-server rebuild!) and remove the CLI binary before releasing loadRuntimeOptions.
    await writeFile(configPath, JSON.stringify({ engine: "codex", workspacePath: workspace, locale: "en", effort: "high" }), "utf8");
    await unlink(codexBin);
    releaseLoad();

    await until(() => cliNotReadyCount >= 1 && !channel1.isBusy(), 15_000, "adapter_deferred_on_rebuild_gap");
    await channel1.disconnect();
    await adapter1.destroy?.();

    // Verify zero error replies, zero engine executions of msg2, receipt rolled back to null, and delivery still pending!
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_ADAPTER_REBUILD_GAP"))).toBe(false);
    expect(await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE bot_id=? AND message_id=?", [botId, msg2.id])).toEqual({ status: "pending" });
    const receiptPath = path.join(botDir, "gateway-receipts", `${createHash("sha256").update(`message:${msg2.id}`).digest("hex")}.json`);
    const receiptAfterDefer = await new JsonStore<unknown>(receiptPath, (value) => value).read(null);
    expect(receiptAfterDefer).toBeNull();

    // Also verify pre-input ENOENT fallback directly when spawnCodex fails before initialize while CLI is absent.
    const enoentAdapter = new CodexAppServerAdapter(codexBin, workspace, { ...process.env }, undefined, undefined, undefined, configPath);
    cleanups.push(async () => { await enoentAdapter.destroy?.(); });
    let preInputFailureCaught = false;
    await expect(enoentAdapter.sendUserMessage("thr_enoent", {
      text: "ENOENT_PRE_INPUT",
      files: [],
      onPreInputStartupFailure: () => {
        preInputFailureCaught = true;
        throw new ReceiptDeferredError();
      },
    })).rejects.toBeInstanceOf(ReceiptDeferredError);
    expect(preInputFailureCaught).toBe(true);

    // Restore CLI as adapter-v2 and attach replacement gateway -> Turn 2 replays and executes strictly once on adapter-v2!
    await writeSyntheticCodexCli(codexBin, { gen: "adapter-v2", logFile, atomicReplace: true });
    const adapter2 = new CodexAppServerAdapter(codexBin, workspace, { ...process.env }, undefined, undefined, undefined, configPath);
    cleanups.push(async () => { await adapter2.destroy?.(); });
    const sessionManager2 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter2);
    const bridge2 = new Bridge(allowAllAccess, sessionManager2, adapter2);
    vi.spyOn(bridge2, "checkAccess").mockResolvedValue({ kind: "allow" });
    const channel2 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge2,
      runtime: createCoreServiceRuntime(),
      engine: "codex",
      assertCliReadyForChildSpawn: () => Boolean(inspectEngineCli("codex", { PATH: process.env.PATH, CODEX_EXECUTABLE: codexBin }).fingerprint),
    });
    cleanups.push(() => channel2.disconnect());

    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("SURVIVES_ADAPTER_REBUILD_GAP")), 15_000, "adapter_t2_done_on_v2");
    const replies = await botRepliesInConversation(hub, conv.id);
    const m2Replies = replies.filter(t => t.includes("SURVIVES_ADAPTER_REBUILD_GAP"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[adapter-v2|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 45_000);

  it("lets an already-claimed one-shot cron job complete normally when queue admission pauses for idle restart", async () => {
    const root = await makeTempDir("cli-update-cron-claimed-");
    const hubDir = path.join(root, "hub");
    const botDir = path.join(root, "bot");
    await Promise.all([hubDir, botDir].map(d => mkdir(d, { recursive: true })));
    await writeFile(path.join(botDir, "config.json"), JSON.stringify({ engine: "codex", locale: "en", timezone: "UTC" }), "utf8");

    const hub = await HubServer.start({ stateDir: hubDir });
    cleanups.push(() => hub.close());
    const botId = "bot_cron_claim";
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, "Cron Bot", hashSecret(secret)]);
    const conv = await hub.store.createConversation("owner", [botId], "Cron Conv", "conv-cron-claim");

    let engineCalls = 0;
    const adapter: CodexAdapter = {
      createSession: async (chatId) => ({ sessionId: `cron-sess-${chatId}` }),
      sendUserMessage: async () => {
        engineCalls++;
        return { text: "CRON_CLAIMED_OK" };
      },
    };
    const sessionManager = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter);
    let sessionPaused!: () => void;
    const sessionPausedPromise = new Promise<void>(resolve => { sessionPaused = resolve; });
    let releaseSession!: () => void;
    const releaseSessionPromise = new Promise<void>(resolve => { releaseSession = resolve; });
    const origGetOrCreate = sessionManager.getOrCreateSession.bind(sessionManager);
    const sessionSpy = vi.spyOn(sessionManager, "getOrCreateSession").mockImplementation(async (scope) => {
      sessionPaused();
      await releaseSessionPromise;
      return await origGetOrCreate(scope);
    });
    cleanups.push(async () => { releaseSession(); sessionSpy.mockRestore(); });

    const bridge = new Bridge({
      load: async () => ({ multiChat: true, policy: "allowlist", allowlist: [2], pendingPairs: [], pairedUsers: [] }),
      issuePairingCode: async () => ({ code: "0" }),
    }, sessionManager, adapter);
    const runtime = createCoreServiceRuntime();
    let admissionPaused = false;
    const channel = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge,
      runtime,
      engine: "codex",
      isQueueAdmissionPaused: () => admissionPaused,
      assertCliReadyForChildSpawn: () => !admissionPaused,
    });
    cleanups.push(() => channel.disconnect());

    const cronStore = new CronStore(botDir, { defaultTimezone: "UTC" });
    const scheduler = new CronScheduler({
      store: cronStore,
      stateDir: botDir,
      instanceName: botId,
      executorManagesAdmission: true,
      executor: (job, signal, lifecycle) => channel.runCron!(job, signal, lifecycle),
    });
    await scheduler.start();
    runtime.cronRuntime = { store: cronStore, scheduler };
    cleanups.push(() => scheduler.stop());

    const job = await cronStore.add({
      channel: "lark",
      chatId: 1,
      userId: 2,
      larkChatId: conv.id,
      conversationKey: `lark:${conv.id}`,
      cronExpr: "0 9 * * *",
      targetAt: new Date(Date.now() + 86_400_000).toISOString(),
      runOnce: true,
      deliveryMode: "agent",
      sessionMode: "reuse",
      description: "One-shot claim",
      prompt: "Run one-shot report",
    });

    const triggerPromise = scheduler.runJobNow(job.id);
    await sessionPausedPromise;

    // Confirm durable one-shot execution claim is already persisted as "started" on disk,
    // then pause queue admission (simulating idle restart requested mid-cron).
    const claimed = await cronStore.get(job.id);
    expect(claimed?.runOnceExecution?.status).toBe("started");
    admissionPaused = true;
    channel.pauseQueueAdmission?.();
    scheduler.pauseAdmission();
    releaseSession();

    await triggerPromise;
    expect(engineCalls).toBe(1);
    const settled = await cronStore.get(job.id);
    expect(settled?.failureCount).toBe(0);
    expect(settled?.lastError).toBeUndefined();
    expect(settled?.lastRunAt).toBeTruthy();
    expect(settled?.runOnceExecution).toBeUndefined();
    const replies = await botRepliesInConversation(hub, conv.id);
    expect(replies.some(t => t.includes("CRON_CLAIMED_OK"))).toBe(true);
    expect(replies.some(t => t.includes("失败"))).toBe(false);
  }, 30_000);

  it("sets ReceiptDeferredError.name and records zero failure telemetry when Bridge defers before engine start", async () => {
    const root = await makeTempDir("cli-update-bridge-telemetry-");
    let sendCalls = 0;
    const adapter: CodexAdapter = {
      createSession: async (chatId) => ({ sessionId: `tel-sess-${chatId}` }),
      sendUserMessage: async () => { sendCalls++; return { text: "unused" }; },
    };
    const metrics: Array<{ name: string; value: number }> = [];
    const errors: unknown[] = [];
    const sessionManager = new SessionManager(new SessionStore(path.join(root, "session.json")), adapter);
    const bridge = new Bridge({
      load: async () => ({ multiChat: true, policy: "allowlist", allowlist: [1], pendingPairs: [], pairedUsers: [] }),
      issuePairingCode: async () => ({ code: "0" }),
    }, sessionManager, adapter, {
      telemetry: {
        recordMetric: async (name, value) => { metrics.push({ name, value }); },
        recordError: async (error) => { errors.push(error); },
      },
    });

    let caught: unknown;
    try {
      await bridge.handleAuthorizedMessage({
        chatId: 1,
        userId: 2,
        chatType: "private",
        text: "DEFERRED_TELEMETRY_CHECK",
        files: [],
        assertBeforeEngineStart: () => { throw new ReceiptDeferredError(); },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ReceiptDeferredError);
    expect((caught as Error).name).toBe("ReceiptDeferredError");
    expect(sendCalls).toBe(0);
    expect(metrics.some(m => m.name === "command_fail")).toBe(false);
    expect(errors).toHaveLength(0);
  });

  it("defers a queued turn on a warm reused CodexAppServerAdapter without rebuild when idle restart confirms during loadRuntimeOptions", async () => {
    const root = await makeTempDir("cli-update-warm-codex-reuse-");
    const hubDir = path.join(root, "hub");
    const botDir = path.join(root, "bot");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    await Promise.all([hubDir, botDir, cliDir, workspace].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex.jsonl");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "warm-old", logFile });
    const configPath = path.join(botDir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "codex", workspacePath: workspace, locale: "en", effort: "low" }), "utf8");

    const hub = await HubServer.start({ stateDir: hubDir });
    cleanups.push(() => hub.close());
    const botId = "bot_warm_codex";
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, "Warm Codex", hashSecret(secret)]);
    const conv = await hub.store.createConversation("owner", [botId], "Warm Codex Conv", "conv-warm-codex");

    const adapter1 = new CodexAppServerAdapter(codexBin, workspace, { ...process.env }, undefined, undefined, undefined, configPath);
    cleanups.push(async () => { await adapter1.destroy?.(); });
    const sessionManager1 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter1);
    const allowAllAccess = {
      load: async () => ({ multiChat: true, policy: "allowlist" as const, allowlist: [] as number[], pendingPairs: [], pairedUsers: [] }),
      issuePairingCode: async () => ({ code: "0" }),
    };
    const bridge1 = new Bridge(allowAllAccess, sessionManager1, adapter1);
    vi.spyOn(bridge1, "checkAccess").mockResolvedValue({ kind: "allow" });
    let restartRequested = false;
    let committedCount = 0;
    const channel1 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge1,
      runtime: createCoreServiceRuntime(),
      engine: "codex",
      isQueueAdmissionPaused: () => restartRequested,
      assertCliReadyForChildSpawn: () => !restartRequested,
      confirmEngineInputCommitted: () => { committedCount++; },
    });
    cleanups.push(() => channel1.disconnect());

    await until(async () => (await hub.store.bots("owner")).some(b => b.id === botId && b.online === 1), 10_000, "warm_codex_online");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "wc-1", text: "WARM_CODEX_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("WARM_CODEX_1")), 15_000, "warm_codex_t1_done");
    const committedAfterT1 = committedCount;
    expect(committedAfterT1).toBeGreaterThanOrEqual(1);

    // Pause Turn 2 inside loadRuntimeOptions with UNCHANGED config (warm child reuse — no rebuild!).
    let loadPaused!: () => void;
    const loadPausedPromise = new Promise<void>(resolve => { loadPaused = resolve; });
    let releaseLoad!: () => void;
    const releaseLoadPromise = new Promise<void>(resolve => { releaseLoad = resolve; });
    const origLoadRuntimeOptions = (adapter1 as unknown as { loadRuntimeOptions: () => Promise<unknown> }).loadRuntimeOptions.bind(adapter1);
    let interceptOnce = true;
    const loadSpy = vi.spyOn(adapter1 as unknown as { loadRuntimeOptions: () => Promise<unknown> }, "loadRuntimeOptions").mockImplementation(async () => {
      if (interceptOnce) {
        interceptOnce = false;
        loadPaused();
        await releaseLoadPromise;
      }
      return await origLoadRuntimeOptions();
    });
    cleanups.push(async () => { releaseLoad(); loadSpy.mockRestore(); });

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "wc-2", text: "WARM_CODEX_DEFERRED_2", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);
    await loadPausedPromise;

    // Replace CLI on the same path and confirm idle restart WITHOUT changing effort/config.
    await writeSyntheticCodexCli(codexBin, { gen: "warm-new", logFile, atomicReplace: true });
    restartRequested = true;
    channel1.pauseQueueAdmission?.();
    releaseLoad();

    await until(() => !channel1.isBusy(), 15_000, "warm_codex_idle_after_defer");
    await channel1.disconnect();
    await adapter1.destroy?.();

    // warm-old must have executed Turn 2 ZERO times, with zero error replies and rollback to pending.
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("WARM_CODEX_DEFERRED_2"))).toBe(false);
    expect(committedCount).toBe(committedAfterT1);
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    expect(await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE bot_id=? AND message_id=?", [botId, msg2.id])).toEqual({ status: "pending" });
    const receiptPath = path.join(botDir, "gateway-receipts", `${createHash("sha256").update(`message:${msg2.id}`).digest("hex")}.json`);
    expect(await new JsonStore<unknown>(receiptPath, (value) => value).read(null)).toBeNull();

    // Replacement gateway boots warm-new and executes Turn 2 strictly once on warm-new.
    const adapter2 = new CodexAppServerAdapter(codexBin, workspace, { ...process.env }, undefined, undefined, undefined, configPath);
    cleanups.push(async () => { await adapter2.destroy?.(); });
    const sessionManager2 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter2);
    const bridge2 = new Bridge(allowAllAccess, sessionManager2, adapter2);
    vi.spyOn(bridge2, "checkAccess").mockResolvedValue({ kind: "allow" });
    const channel2 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge2,
      runtime: createCoreServiceRuntime(),
      engine: "codex",
    });
    cleanups.push(() => channel2.disconnect());

    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("WARM_CODEX_DEFERRED_2")), 15_000, "warm_codex_t2_on_new");
    const replies = await botRepliesInConversation(hub, conv.id);
    const t2Replies = replies.filter(t => t.includes("WARM_CODEX_DEFERRED_2"));
    expect(t2Replies).toHaveLength(1);
    expect(t2Replies[0]).toContain("CODEX_REPLY[warm-new|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 45_000);

  it("defers a queued turn on a warm reused ClaudeStreamAdapter before stdin write when idle restart confirms", async () => {
    const root = await makeTempDir("cli-update-warm-claude-reuse-");
    const hubDir = path.join(root, "hub");
    const botDir = path.join(root, "bot");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    await Promise.all([hubDir, botDir, cliDir, workspace].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "claude.jsonl");
    const claudeBin = path.join(cliDir, "claude");
    await writeSyntheticClaudeCli(claudeBin, { gen: "claude-warm-old", logFile });
    const configPath = path.join(botDir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "claude", workspacePath: workspace, locale: "en", approvalMode: "bypass" }), "utf8");

    const hub = await HubServer.start({ stateDir: hubDir });
    cleanups.push(() => hub.close());
    const botId = "bot_warm_claude";
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, "Warm Claude", hashSecret(secret)]);
    const conv = await hub.store.createConversation("owner", [botId], "Warm Claude Conv", "conv-warm-claude");

    const adapter1 = new ClaudeStreamAdapter(claudeBin, { workspacePath: workspace, configPath, childEnv: { ...process.env }, idleSweepIntervalMs: 0 });
    cleanups.push(async () => { await adapter1.destroy?.(); });
    const sessionManager1 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter1);
    const allowAllAccess = {
      load: async () => ({ multiChat: true, policy: "allowlist" as const, allowlist: [] as number[], pendingPairs: [], pairedUsers: [] }),
      issuePairingCode: async () => ({ code: "0" }),
    };
    const bridge1 = new Bridge(allowAllAccess, sessionManager1, adapter1);
    vi.spyOn(bridge1, "checkAccess").mockResolvedValue({ kind: "allow" });
    let restartRequested = false;
    let committedCount = 0;
    const channel1 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge1,
      runtime: createCoreServiceRuntime(),
      engine: "claude",
      isQueueAdmissionPaused: () => restartRequested,
      assertCliReadyForChildSpawn: () => !restartRequested,
      confirmEngineInputCommitted: () => { committedCount++; },
    });
    cleanups.push(() => channel1.disconnect());

    await until(async () => (await hub.store.bots("owner")).some(b => b.id === botId && b.online === 1), 10_000, "warm_claude_online");
    await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "wcl-1", text: "WARM_CLAUDE_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);
    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("WARM_CLAUDE_1")), 15_000, "warm_claude_t1_done");
    const committedAfterT1 = committedCount;
    expect(committedAfterT1).toBeGreaterThanOrEqual(1);

    // Pause Turn 2 inside loadEngineOptions with UNCHANGED config (warm Claude worker reuse).
    let loadPaused!: () => void;
    const loadPausedPromise = new Promise<void>(resolve => { loadPaused = resolve; });
    let releaseLoad!: () => void;
    const releaseLoadPromise = new Promise<void>(resolve => { releaseLoad = resolve; });
    const origLoadEngineOptions = (adapter1 as unknown as { loadEngineOptions: () => Promise<unknown> }).loadEngineOptions.bind(adapter1);
    let interceptOnce = true;
    const loadSpy = vi.spyOn(adapter1 as unknown as { loadEngineOptions: () => Promise<unknown> }, "loadEngineOptions").mockImplementation(async () => {
      if (interceptOnce) {
        interceptOnce = false;
        loadPaused();
        await releaseLoadPromise;
      }
      return await origLoadEngineOptions();
    });
    cleanups.push(async () => { releaseLoad(); loadSpy.mockRestore(); });

    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "wcl-2", text: "WARM_CLAUDE_DEFERRED_2", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);
    await loadPausedPromise;

    await writeSyntheticClaudeCli(claudeBin, { gen: "claude-warm-new", logFile, atomicReplace: true });
    restartRequested = true;
    channel1.pauseQueueAdmission?.();
    releaseLoad();

    await until(() => !channel1.isBusy(), 15_000, "warm_claude_idle_after_defer");
    await channel1.disconnect();
    await adapter1.destroy?.();

    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("WARM_CLAUDE_DEFERRED_2"))).toBe(false);
    expect(committedCount).toBe(committedAfterT1);
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    expect(await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE bot_id=? AND message_id=?", [botId, msg2.id])).toEqual({ status: "pending" });

    const adapter2 = new ClaudeStreamAdapter(claudeBin, { workspacePath: workspace, configPath, childEnv: { ...process.env }, idleSweepIntervalMs: 0 });
    cleanups.push(async () => { await adapter2.destroy?.(); });
    const sessionManager2 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter2);
    const bridge2 = new Bridge(allowAllAccess, sessionManager2, adapter2);
    vi.spyOn(bridge2, "checkAccess").mockResolvedValue({ kind: "allow" });
    const channel2 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge2,
      runtime: createCoreServiceRuntime(),
      engine: "claude",
    });
    cleanups.push(() => channel2.disconnect());

    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("WARM_CLAUDE_DEFERRED_2")), 15_000, "warm_claude_t2_on_new");
    const replies = await botRepliesInConversation(hub, conv.id);
    const t2Replies = replies.filter(t => t.includes("WARM_CLAUDE_DEFERRED_2"));
    expect(t2Replies).toHaveLength(1);
    expect(t2Replies[0]).toContain("CLAUDE_REPLY[claude-warm-new|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 45_000);

  it("routes ClaudeStreamAdapter real Node async spawn ENOENT through onPreInputStartupFailure without committing input and replays once on Hub after CLI restore", async () => {
    const root = await makeTempDir("cli-update-claude-async-enoent-");
    const hubDir = path.join(root, "hub");
    const botDir = path.join(root, "bot");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    await Promise.all([hubDir, botDir, cliDir, workspace].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "claude-enoent.jsonl");
    const claudeBin = path.join(cliDir, "claude");
    const configPath = path.join(botDir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "claude", workspacePath: workspace, locale: "en", approvalMode: "bypass" }), "utf8");

    // Part (a): Direct ClaudeStreamAdapter with real Node spawn — remove CLI right inside assertBeforeChildSpawn
    // so the guard passes and real child_process.spawn emits async ENOENT.
    await writeSyntheticClaudeCli(claudeBin, { gen: "claude-direct-v1", logFile });
    const directAdapter = new ClaudeStreamAdapter(claudeBin, { workspacePath: workspace, configPath, childEnv: { ...process.env }, idleSweepIntervalMs: 0 });
    cleanups.push(async () => { await directAdapter.destroy?.(); });
    let startupFailureCalls = 0;
    let startupFailureCode: unknown;
    let committedCalls = 0;
    await expect(directAdapter.sendUserMessage("tarobot-enoent-direct", {
      text: "CLAUDE_ASYNC_ENOENT_DIRECT",
      files: [],
      assertBeforeChildSpawn: () => {
        unlinkSync(claudeBin);
      },
      onPreInputStartupFailure: (error) => {
        startupFailureCalls++;
        startupFailureCode = (error as NodeJS.ErrnoException)?.code;
        throw new ReceiptDeferredError();
      },
      onEngineInputCommitted: () => {
        committedCalls++;
      },
    })).rejects.toBeInstanceOf(ReceiptDeferredError);
    expect(startupFailureCalls).toBe(1);
    expect(startupFailureCode).toBe("ENOENT");
    expect(committedCalls).toBe(0);
    expect((directAdapter as unknown as { workers: Map<string, unknown> }).workers.size).toBe(0);

    // Part (b): Real Hub + attachGateway + Bridge + ClaudeStreamAdapter (real Node spawn).
    // Remove CLI right after assertCliReadyForChildSpawn passes, forcing async ENOENT on real spawn.
    await writeSyntheticClaudeCli(claudeBin, { gen: "claude-hub-v1", logFile });
    const hub = await HubServer.start({ stateDir: hubDir });
    cleanups.push(() => hub.close());
    const botId = "bot_claude_enoent";
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, "Claude Enoent", hashSecret(secret)]);
    const conv = await hub.store.createConversation("owner", [botId], "Claude Enoent Conv", "conv-claude-enoent");

    const adapter1 = new ClaudeStreamAdapter(claudeBin, { workspacePath: workspace, configPath, childEnv: { ...process.env }, idleSweepIntervalMs: 0 });
    cleanups.push(async () => { await adapter1.destroy?.(); });
    const sessionManager1 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter1);
    const allowAllAccess = {
      load: async () => ({ multiChat: true, policy: "allowlist" as const, allowlist: [] as number[], pendingPairs: [], pairedUsers: [] }),
      issuePairingCode: async () => ({ code: "0" }),
    };
    const bridge1 = new Bridge(allowAllAccess, sessionManager1, adapter1);
    vi.spyOn(bridge1, "checkAccess").mockResolvedValue({ kind: "allow" });
    let unlinkBeforeSpawnOnce = true;
    let hubCommitted = 0;
    let cliNotReady = false;
    const channel1 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge1,
      runtime: createCoreServiceRuntime(),
      engine: "claude",
      isQueueAdmissionPaused: () => cliNotReady,
      assertCliReadyForChildSpawn: () => {
        if (unlinkBeforeSpawnOnce) {
          unlinkBeforeSpawnOnce = false;
          // Simulate CLI disappearing in the race window between pre-spawn check and Node spawn().
          unlinkSync(claudeBin);
          return true;
        }
        const snap = inspectEngineCli("claude", { PATH: process.env.PATH, CLAUDE_EXECUTABLE: claudeBin });
        if (!snap.fingerprint) {
          cliNotReady = true;
          return false;
        }
        return true;
      },
      confirmEngineInputCommitted: () => { hubCommitted++; },
    });
    cleanups.push(() => channel1.disconnect());

    await until(async () => (await hub.store.bots("owner")).some(b => b.id === botId && b.online === 1), 10_000, "claude_enoent_bot_online");
    const msg = (await hub.store.sendMessage("owner", { conversationId: conv.id, clientMsgId: "ce-1", text: "SURVIVES_CLAUDE_ASYNC_ENOENT", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);

    await until(() => cliNotReady && !channel1.isBusy(), 15_000, "claude_enoent_deferred");
    await channel1.disconnect();
    await adapter1.destroy?.();

    expect(hubCommitted).toBe(0);
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
    expect(await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE bot_id=? AND message_id=?", [botId, msg.id])).toEqual({ status: "pending" });
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_CLAUDE_ASYNC_ENOENT"))).toBe(false);
    const receiptPath = path.join(botDir, "gateway-receipts", `${createHash("sha256").update(`message:${msg.id}`).digest("hex")}.json`);
    expect(await new JsonStore<unknown>(receiptPath, (value) => value).read(null)).toBeNull();

    // Restore CLI as claude-hub-v2 and attach replacement gateway -> message runs strictly once on claude-hub-v2.
    await writeSyntheticClaudeCli(claudeBin, { gen: "claude-hub-v2", logFile, atomicReplace: true });
    const adapter2 = new ClaudeStreamAdapter(claudeBin, { workspacePath: workspace, configPath, childEnv: { ...process.env }, idleSweepIntervalMs: 0 });
    cleanups.push(async () => { await adapter2.destroy?.(); });
    const sessionManager2 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter2);
    const bridge2 = new Bridge(allowAllAccess, sessionManager2, adapter2);
    vi.spyOn(bridge2, "checkAccess").mockResolvedValue({ kind: "allow" });
    const channel2 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge2,
      runtime: createCoreServiceRuntime(),
      engine: "claude",
      assertCliReadyForChildSpawn: () => Boolean(inspectEngineCli("claude", { PATH: process.env.PATH, CLAUDE_EXECUTABLE: claudeBin }).fingerprint),
    });
    cleanups.push(() => channel2.disconnect());

    await until(async () => (await botRepliesInConversation(hub, conv.id)).some(t => t.includes("SURVIVES_CLAUDE_ASYNC_ENOENT")), 15_000, "claude_enoent_replayed_on_v2");
    const replies = await botRepliesInConversation(hub, conv.id);
    const msgReplies = replies.filter(t => t.includes("SURVIVES_CLAUDE_ASYNC_ENOENT"));
    expect(msgReplies).toHaveLength(1);
    expect(msgReplies[0]).toContain("CLAUDE_REPLY[claude-hub-v2|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv.id])).toHaveLength(0);
  }, 45_000);

  it("defers instead of rebuilding a missing CLI when Codex thread/start times out before input commit, and replays once after CLI restore", async () => {
    const root = await makeTempDir("cli-update-codex-thread-timeout-");
    const hubDir = path.join(root, "hub");
    const botDir = path.join(root, "bot");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    await Promise.all([hubDir, botDir, cliDir, workspace].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex-thread-timeout.jsonl");
    const stallFile = path.join(root, "stall-thread-start.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeSyntheticCodexCli(codexBin, { gen: "thread-timeout-v1", logFile, stallThreadStartFile: stallFile });
    const configPath = path.join(botDir, "config.json");
    await writeFile(configPath, JSON.stringify({ engine: "codex", workspacePath: workspace, locale: "en", effort: "low" }), "utf8");

    const hub = await HubServer.start({ stateDir: hubDir });
    cleanups.push(() => hub.close());
    const botId = "bot_codex_thread_timeout";
    const secret = randomBytes(32).toString("base64url");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", [botId, "Codex Thread Timeout", hashSecret(secret)]);
    const conv1 = await hub.store.createConversation("owner", [botId], "Conv 1", "conv-tt-1");
    const conv2 = await hub.store.createConversation("owner", [botId], "Conv 2", "conv-tt-2");

    // Use short threadReadTimeoutMs (250ms) so stalled thread/start triggers retryThreadReadAfterTimeout deterministically.
    const adapter1 = new CodexAppServerAdapter(codexBin, workspace, { ...process.env }, undefined, undefined, undefined, configPath, undefined, undefined, 250);
    cleanups.push(async () => { await adapter1.destroy?.(); });
    const sessionManager1 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter1);
    const allowAllAccess = {
      load: async () => ({ multiChat: true, policy: "allowlist" as const, allowlist: [] as number[], pendingPairs: [], pairedUsers: [] }),
      issuePairingCode: async () => ({ code: "0" }),
    };
    const bridge1 = new Bridge(allowAllAccess, sessionManager1, adapter1);
    vi.spyOn(bridge1, "checkAccess").mockResolvedValue({ kind: "allow" });
    let cliNotReady = false;
    let committedCount = 0;
    const checkCliLive = () => {
      const snap = inspectEngineCli("codex", { PATH: process.env.PATH, CODEX_EXECUTABLE: codexBin });
      if (!snap.fingerprint) { cliNotReady = true; return false; }
      return true;
    };
    const channel1 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge1,
      runtime: createCoreServiceRuntime(),
      engine: "codex",
      isQueueAdmissionPaused: () => cliNotReady,
      assertCliReadyForChildSpawn: () => !cliNotReady && checkCliLive(),
      confirmEngineInputCommitted: () => { committedCount++; },
    });
    cleanups.push(() => channel1.disconnect());

    await until(async () => (await hub.store.bots("owner")).some(b => b.id === botId && b.online === 1), 10_000, "tt_bot_online");
    await hub.store.sendMessage("owner", { conversationId: conv1.id, clientMsgId: "tt-1", text: "THREAD_TIMEOUT_T1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);
    await until(async () => (await botRepliesInConversation(hub, conv1.id)).some(t => t.includes("THREAD_TIMEOUT_T1")), 15_000, "tt_t1_done");
    const committedAfterT1 = committedCount;
    expect(committedAfterT1).toBeGreaterThanOrEqual(1);

    // Stall thread/start on Conv 2, then unlink CLI while thread/start is stalled -> timeout rebuild must defer!
    await writeFile(stallFile, "1", "utf8");
    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv2.id, clientMsgId: "tt-2", text: "SURVIVES_THREAD_START_TIMEOUT", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(botId);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "thread.start.stalled"), 10_000, "tt_thread_start_stalled");

    // Confirm zero turn/start yet, then remove the CLI during the stalled thread/start!
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_THREAD_START_TIMEOUT"))).toBe(false);
    await unlink(codexBin);

    await until(() => cliNotReady && !channel1.isBusy(), 15_000, "tt_deferred_on_timeout_rebuild");
    await channel1.disconnect();
    await adapter1.destroy?.();

    expect(committedCount).toBe(committedAfterT1);
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_THREAD_START_TIMEOUT"))).toBe(false);
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv2.id])).toHaveLength(0);
    expect(await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE bot_id=? AND message_id=?", [botId, msg2.id])).toEqual({ status: "pending" });
    const receiptPath = path.join(botDir, "gateway-receipts", `${createHash("sha256").update(`message:${msg2.id}`).digest("hex")}.json`);
    expect(await new JsonStore<unknown>(receiptPath, (value) => value).read(null)).toBeNull();

    // Clear stall gate, restore CLI as thread-timeout-v2, attach replacement gateway -> executes strictly once on v2!
    await rm(stallFile, { force: true });
    await writeSyntheticCodexCli(codexBin, { gen: "thread-timeout-v2", logFile, atomicReplace: true });
    const adapter2 = new CodexAppServerAdapter(codexBin, workspace, { ...process.env }, undefined, undefined, undefined, configPath);
    cleanups.push(async () => { await adapter2.destroy?.(); });
    const sessionManager2 = new SessionManager(new SessionStore(path.join(botDir, "session.json")), adapter2);
    const bridge2 = new Bridge(allowAllAccess, sessionManager2, adapter2);
    vi.spyOn(bridge2, "checkAccess").mockResolvedValue({ kind: "allow" });
    const channel2 = await attachGateway({
      stateDir: botDir,
      botId,
      secret,
      url: hub.instanceUrl.replace(/^http/, "ws") + "/instance",
      bridge: bridge2,
      runtime: createCoreServiceRuntime(),
      engine: "codex",
      assertCliReadyForChildSpawn: () => Boolean(inspectEngineCli("codex", { PATH: process.env.PATH, CODEX_EXECUTABLE: codexBin }).fingerprint),
    });
    cleanups.push(() => channel2.disconnect());

    await until(async () => (await botRepliesInConversation(hub, conv2.id)).some(t => t.includes("SURVIVES_THREAD_START_TIMEOUT")), 15_000, "tt_replayed_on_v2");
    const replies = await botRepliesInConversation(hub, conv2.id);
    const m2Replies = replies.filter(t => t.includes("SURVIVES_THREAD_START_TIMEOUT"));
    expect(m2Replies).toHaveLength(1);
    expect(m2Replies[0]).toContain("CODEX_REPLY[thread-timeout-v2|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id=? AND status='error'", [conv2.id])).toHaveLength(0);
  }, 45_000);

  it("defers own-child writer-lock conflict recovery before turn/start when admission pauses, while keeping post-commit recovery uninterrupted", async () => {
    class MockAppServerChild extends EventEmitter {
      pid = 42424;
      stdin = {
        lines: [] as string[],
        write: (chunk: string, cb?: (error?: Error | null) => void) => {
          const text = chunk.toString().trim();
          if (text && !answerFakeCodexModelList(text, data => this.stdout.emit("data", data))) this.stdin.lines.push(text);
          cb?.(null);
          return true;
        },
        on: () => undefined,
      };
      stdout = new EventEmitter();
      stderr = new EventEmitter();
      killCalls = 0;
      kill() { this.killCalls++; }
    }
    const ownHolder = async () => ({ pid: 42424, command: "codex app-server", isOwnChild: true, appLabel: "this bot app-server" });

    // Case (a): Admission pauses during thread/resume own-child writer conflict (before any turn/start) -> defers BEFORE rebuilding child!
    {
      const children: MockAppServerChild[] = [];
      let paused = false;
      let committed = 0;
      const adapter = new CodexAppServerAdapter(
        "codex",
        process.cwd(),
        { ...process.env },
        (() => { const c = new MockAppServerChild(); children.push(c); return c; }) as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { findThreadWriterLockHolder: ownHolder },
      );
      cleanups.push(async () => { await adapter.destroy?.(); });

      const promise = adapter.sendUserMessage("thr-writer-a", {
        text: "DEFER_WRITER_A",
        files: [],
        assertBeforeInputCommit: () => { if (paused) throw new ReceiptDeferredError(); },
        assertBeforeChildSpawn: () => { if (paused) throw new ReceiptDeferredError(); },
        onEngineInputCommitted: () => { committed++; },
      });
      void promise.catch(() => undefined);

      await until(() => children.length === 1 && children[0]!.stdin.lines.length >= 1, 5_000, "writer_a_init");
      const initReq = JSON.parse(children[0]!.stdin.lines[0]!);
      children[0]!.stdout.emit("data", `{"id":${initReq.id},"result":{"platformOs":"macos"}}\n`);
      await until(() => children[0]!.stdin.lines.length >= 2, 5_000, "writer_a_resume");
      const resumeReq = JSON.parse(children[0]!.stdin.lines[1]!);
      expect(resumeReq.method).toBe("thread/resume");

      paused = true;
      children[0]!.stdout.emit("data", `{"id":${resumeReq.id},"error":{"code":-32600,"message":"thread thr-writer-a already has an active writer"}}\n`);

      await expect(promise).rejects.toBeInstanceOf(ReceiptDeferredError);
      expect(children).toHaveLength(1);
      expect(children[0]!.stdin.lines.map(l => JSON.parse(l).method)).toEqual(["initialize", "thread/resume"]);
      expect(committed).toBe(0);
    }

    // Case (b): Admission pauses AFTER child rebuild, DURING retry thread/resume (still before any turn/start) -> defers before turn/start!
    {
      const children: MockAppServerChild[] = [];
      let paused = false;
      let committed = 0;
      const adapter = new CodexAppServerAdapter(
        "codex",
        process.cwd(),
        { ...process.env },
        (() => { const c = new MockAppServerChild(); children.push(c); return c; }) as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { findThreadWriterLockHolder: ownHolder },
      );
      cleanups.push(async () => { await adapter.destroy?.(); });

      const promise = adapter.sendUserMessage("thr-writer-b", {
        text: "DEFER_WRITER_B",
        files: [],
        assertBeforeInputCommit: () => { if (paused) throw new ReceiptDeferredError(); },
        assertBeforeChildSpawn: () => { if (paused) throw new ReceiptDeferredError(); },
        onEngineInputCommitted: () => { committed++; },
      });
      void promise.catch(() => undefined);

      await until(() => children.length === 1 && children[0]!.stdin.lines.length >= 1, 5_000, "writer_b_init1");
      children[0]!.stdout.emit("data", `{"id":${JSON.parse(children[0]!.stdin.lines[0]!).id},"result":{"platformOs":"macos"}}\n`);
      await until(() => children[0]!.stdin.lines.length >= 2, 5_000, "writer_b_resume1");
      children[0]!.stdout.emit("data", `{"id":${JSON.parse(children[0]!.stdin.lines[1]!).id},"error":{"code":-32600,"message":"thread thr-writer-b already has an active writer"}}\n`);

      await until(() => children.length === 2 && children[1]!.stdin.lines.length >= 1, 5_000, "writer_b_init2");
      children[1]!.stdout.emit("data", `{"id":${JSON.parse(children[1]!.stdin.lines[0]!).id},"result":{"platformOs":"macos"}}\n`);
      await until(() => children[1]!.stdin.lines.length >= 2, 5_000, "writer_b_resume2");
      const resume2 = JSON.parse(children[1]!.stdin.lines[1]!);
      expect(resume2.method).toBe("thread/resume");

      paused = true;
      children[1]!.stdout.emit("data", `{"id":${resume2.id},"result":{"thread":{"id":"thr-writer-b"}}}\n`);

      await expect(promise).rejects.toBeInstanceOf(ReceiptDeferredError);
      expect(children[1]!.stdin.lines.map(l => JSON.parse(l).method)).toEqual(["initialize", "thread/resume"]);
      expect(committed).toBe(0);
    }

    // Case (c): Contrast — once turn/start WAS already submitted (inputCommitted === true), writer-lock recovery does NOT defer!
    {
      const children: MockAppServerChild[] = [];
      let paused = false;
      let committed = 0;
      const adapter = new CodexAppServerAdapter(
        "codex",
        process.cwd(),
        { ...process.env },
        (() => { const c = new MockAppServerChild(); children.push(c); return c; }) as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { findThreadWriterLockHolder: ownHolder },
      );
      cleanups.push(async () => { await adapter.destroy?.(); });

      const promise = adapter.sendUserMessage("thr-writer-c", {
        text: "POST_COMMIT_WRITER_C",
        files: [],
        assertBeforeInputCommit: () => { if (paused) throw new ReceiptDeferredError(); },
        assertBeforeChildSpawn: () => { if (paused) throw new ReceiptDeferredError(); },
        onEngineInputCommitted: () => { committed++; },
      });
      void promise.catch(() => undefined);

      await until(() => children.length === 1 && children[0]!.stdin.lines.length >= 1, 5_000, "writer_c_init1");
      children[0]!.stdout.emit("data", `{"id":${JSON.parse(children[0]!.stdin.lines[0]!).id},"result":{"platformOs":"macos"}}\n`);
      await until(() => children[0]!.stdin.lines.length >= 2, 5_000, "writer_c_resume1");
      children[0]!.stdout.emit("data", `{"id":${JSON.parse(children[0]!.stdin.lines[1]!).id},"result":{"thread":{"id":"thr-writer-c"}}}\n`);
      const turnRequests1 = () => children[0]!.stdin.lines.map(line => JSON.parse(line)).filter(frame => frame.method === "turn/start");
      await until(() => turnRequests1().length === 1, 5_000, "writer_c_turn1");
      const [turn1] = turnRequests1();
      expect(turn1.method).toBe("turn/start");
      expect(committed).toBe(1);

      // Pause admission AFTER turn/start was already sent -> writer recovery continues normally without deferring.
      paused = true;
      children[0]!.stdout.emit("data", `{"id":${turn1.id},"error":{"code":-32600,"message":"thread thr-writer-c already has an active writer"}}\n`);

      await until(() => children.length === 2 && children[1]!.stdin.lines.length >= 1, 5_000, "writer_c_init2");
      children[1]!.stdout.emit("data", `{"id":${JSON.parse(children[1]!.stdin.lines[0]!).id},"result":{"platformOs":"macos"}}\n`);
      await until(() => children[1]!.stdin.lines.length >= 2, 5_000, "writer_c_resume2");
      children[1]!.stdout.emit("data", `{"id":${JSON.parse(children[1]!.stdin.lines[1]!).id},"result":{"thread":{"id":"thr-writer-c"}}}\n`);
      const turnRequests2 = () => children[1]!.stdin.lines.map(line => JSON.parse(line)).filter(frame => frame.method === "turn/start");
      await until(() => turnRequests2().length === 1, 5_000, "writer_c_turn2");
      const [turn2] = turnRequests2();
      expect(turn2.method).toBe("turn/start");
      children[1]!.stdout.emit("data", `{"id":${turn2.id},"result":{"turn":{"id":"turn-c-recovered"}}}\n`);
      children[1]!.stdout.emit("data", `{"method":"item/agentMessage/delta","params":{"threadId":"thr-writer-c","turnId":"turn-c-recovered","delta":"RECOVERED_AFTER_COMMIT"}}\n`);
      children[1]!.stdout.emit("data", `{"method":"turn/completed","params":{"threadId":"thr-writer-c","turn":{"id":"turn-c-recovered","items":[],"status":"completed","error":null}}}\n`);

      await expect(promise).resolves.toEqual({ text: "RECOVERED_AFTER_COMMIT" });
    }
  }, 30_000);

  it("does not overwrite loaded CLI baseline when v3 replaces v2 while v2 app-server awaits thread/start, deferring queued work onto a fresh v3 worker", async () => {
    const root = await makeTempDir("cli-update-v2-v3-baseline-");
    const hostDir = path.join(root, "host");
    const cliDir = path.join(root, "cli");
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    await Promise.all([hostDir, cliDir, workspace, home].map(d => mkdir(d, { recursive: true })));

    const logFile = path.join(root, "codex-v123.jsonl");
    const gateFile = path.join(root, "turn1.gate");
    const holdThreadFile = path.join(root, "thread-start.gate");
    const codexBin = path.join(cliDir, "codex");
    await writeFile(gateFile, "1", "utf8");
    await writeSyntheticCodexCli(codexBin, { gen: "base-v1", logFile, gateFile });

    const hub = await HubServer.start({
      stateDir: hostDir,
      managedBots: {
        entrypoint,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), TAROBOT_MODEL_DISCOVERY: "0", CODEX_EXECUTABLE: codexBin },
        cliWatch: { pollIntervalMs: 80, settleMs: 120 },
      },
    });
    cleanups.push(() => hub.close());
    const mgr = hub.dispatch.workers as BotManager;

    const bot = await mgr.create("owner", { requestId: "req-v123-baseline", name: "Baseline Bot", engine: "codex", model: "", effort: "", workspace });
    await until(async () => (await hub.store.bots("owner")).some(b => b.id === bot.id && b.online === 1), 15_000, "v123_bot_online");
    const pid1 = mgr.childPids().get(bot.id)!;
    expect(pid1).toBeTypeOf("number");

    const conv1 = await hub.store.createConversation("owner", [bot.id], "Conv 1", "conv-v123-1");
    const conv2 = await hub.store.createConversation("owner", [bot.id], "Conv 2", "conv-v123-2");

    // Start Turn 1 on v1 and hold it so v2 triggers an idle restart.
    await hub.store.sendMessage("owner", { conversationId: conv1.id, clientMsgId: "v123-1", text: "HOLD_TURN_V123_1", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "turn.held" && e.gen === "base-v1"), 15_000, "v123_t1_held");

    // Atomically install v2 (which holds thread/start via holdThreadFile) and wait for idle restart to confirm.
    await writeFile(holdThreadFile, "1", "utf8");
    await writeSyntheticCodexCli(codexBin, { gen: "base-v2", logFile, gateFile, holdThreadStartFile: holdThreadFile, atomicReplace: true });
    await until(() => mgr.isRestartPending(bot.id), 15_000, "v123_v2_restart_pending");

    // Queue Turn 2 on Conv 2 while v1 is finishing Turn 1, then release Turn 1 so v2 boots.
    const msg2 = (await hub.store.sendMessage("owner", { conversationId: conv2.id, clientMsgId: "v123-2", text: "SURVIVES_V2_TO_V3_BASELINE", attachments: [] })).message;
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await rm(gateFile, { force: true });

    // Wait for v2 worker to boot and v2 app-server to hold Turn 2's thread/start!
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1;
    }, 15_000, "v123_v2_booted");
    const pid2 = mgr.childPids().get(bot.id)!;
    await until(async () => (await readEventLog(logFile)).some(e => e.event === "thread.start.held" && e.gen === "base-v2"), 15_000, "v123_v2_thread_start_held");

    // Verify Turn 2 has zero turn/start yet and delivery is still pending.
    expect((await readEventLog(logFile)).some(e => String(e.prompt ?? "").includes("SURVIVES_V2_TO_V3_BASELINE"))).toBe(false);
    expect((await hub.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE bot_id=? AND message_id=?", [bot.id, msg2.id]))?.status).toBe("pending");

    // Atomically replace same-path CLI with complete same-version v3 while v2 holds thread/start, then release thread/start!
    await writeSyntheticCodexCli(codexBin, { gen: "base-v3", logFile, atomicReplace: true });
    await rm(holdThreadFile, { force: true });

    // v2 worker must NOT overwrite its baseline with v3 or execute Turn 2; it must defer, exit, and hand off to a fresh v3 worker!
    await until(() => {
      const pid = mgr.childPids().get(bot.id);
      return pid !== undefined && pid !== pid1 && pid !== pid2;
    }, 15_000, "v123_v3_booted");
    await until(async () => (await botRepliesInConversation(hub, conv2.id)).some(t => t.includes("SURVIVES_V2_TO_V3_BASELINE")), 20_000, "v123_t2_done_on_v3");

    // Also verify a subsequent Turn 3 runs on base-v3 (no lingering v2 worker).
    await hub.store.sendMessage("owner", { conversationId: conv2.id, clientMsgId: "v123-3", text: "FOLLOWUP_AFTER_V3_BOOT", attachments: [] });
    (hub as unknown as { scheduleDispatch: (id: string) => void }).scheduleDispatch(bot.id);
    await until(async () => (await botRepliesInConversation(hub, conv2.id)).some(t => t.includes("FOLLOWUP_AFTER_V3_BOOT")), 15_000, "v123_t3_done_on_v3");

    const events = await readEventLog(logFile);
    expect(events.filter(e => e.event === "turn.completed" && String(e.prompt ?? "").includes("SURVIVES_V2_TO_V3_BASELINE")).map(e => e.gen)).toEqual(["base-v3"]);
    expect(events.filter(e => e.event === "turn.completed" && String(e.prompt ?? "").includes("FOLLOWUP_AFTER_V3_BOOT")).map(e => e.gen)).toEqual(["base-v3"]);
    expect(events.some(e => e.event === "turn.completed" && e.gen === "base-v2")).toBe(false);

    const conv2Replies = await botRepliesInConversation(hub, conv2.id);
    expect(conv2Replies.filter(t => t.includes("SURVIVES_V2_TO_V3_BASELINE"))).toHaveLength(1);
    expect(conv2Replies.find(t => t.includes("SURVIVES_V2_TO_V3_BASELINE"))).toContain("CODEX_REPLY[base-v3|");
    expect(conv2Replies.find(t => t.includes("FOLLOWUP_AFTER_V3_BOOT"))).toContain("CODEX_REPLY[base-v3|");
    expect(await hub.store.db.all("SELECT id FROM messages WHERE conversation_id IN (?,?) AND status='error'", [conv1.id, conv2.id])).toHaveLength(0);
  }, 60_000);
});
