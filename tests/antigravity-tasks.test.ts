import { generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  ENGINE_TASK_DETAILS_CAPABILITY,
  SWARM_TASKS_CAPABILITY,
  engineTaskDetailResponseSchema,
  engineTaskSnapshotSchema,
  stripSwarmTaskFields,
  stripTaskDetailFields,
  type EngineTask,
} from "../src/client-protocol/engine-tasks.js";
import { nodeFrameReader } from "../src/client-protocol/fragments-node.js";
import type { Json } from "../src/client-protocol/index.js";
import { AntigravityAcpAdapter } from "../src/codex/antigravity-acp-adapter.js";
import {
  antigravityShellTaskId,
  antigravitySubagentTaskId,
  antigravityWorkflowAgentTaskId,
  antigravityWorkflowTaskId,
  boundAntigravityTasks,
  parseWorkflowLog,
  readAntigravityTaskDetail,
  readAntigravityTasks,
  readSubagentMetaFiles,
  stripInternalLogUriLines,
  validateWorkflowChild,
} from "../src/codex/antigravity-tasks.js";
import { AntigravityScopedMonitor } from "../src/codex/antigravity-scoped-events.js";
import type { EngineStreamEvent } from "../src/codex/adapter.js";
import { createScopedRunPresentation } from "../src/core/scoped-run-presentation.js";
import type { CoreChannelLike } from "../src/core/types.js";
import type { GatewayChannel } from "../src/gateway/channel.js";
import { gatewayEngineTasks } from "../src/gateway/engine-tasks.js";
import { deviceProof, hashSecret, parsePublicKey, serverProof } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { bootstrapTrusted } from "./helpers/pairing-invite.js";

async function writeJsonl(filePath: string, rows: unknown[]): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

async function writeText(filePath: string, value: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, value, "utf8");
}

/** Writes a child transcript and backdates the child folder + transcript (mtime, and birthtime on APFS) to `atMs`. */
async function writeBackdatedChild(brainDir: string, childId: string, atMs: number, marker: string, model = "gemini-3.5-flash"): Promise<void> {
  const txPath = path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl");
  await writeJsonl(txPath, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(atMs).toISOString(), content: `<USER_REQUEST>${marker}</USER_REQUEST>` },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(atMs + 500).toISOString(), model, content: marker },
  ]);
  await utimes(txPath, new Date(atMs), new Date(atMs));
  await utimes(path.join(brainDir, childId), new Date(atMs), new Date(atMs));
}

/** Parent transcript whose run_workflow step is followed by >512 KB of later steps, so the tail read no longer sees it. */
async function writeParentWithWorkflowStepOutOfWindow(sysDir: string, sessionId: string, taskKey: string, startMs: number): Promise<void> {
  const filler = "later step ".repeat(100);
  await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(startMs - 2_000).toISOString(), content: "<USER_REQUEST>Run workflow</USER_REQUEST>" },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: new Date(startMs - 1_000).toISOString(),
      tool_calls: [{ name: "run_workflow", args: { Description: "Out of window workflow", Script: 'phase("Build")' } }],
    },
    {
      step_index: 2,
      type: "GENERIC",
      status: "RUNNING",
      created_at: new Date(startMs).toISOString(),
      content: `Tool is running as a background task with task id: ${sessionId}/${taskKey}`,
    },
    ...Array.from({ length: 600 }, (_, i) => ({
      step_index: 3 + i,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: new Date(startMs + 60_000).toISOString(),
      content: filler,
    })),
  ]);
}

describe("Antigravity parallel subagents, workflows and background shell reader", () => {
  let tmpDir: string;
  let brainDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "agy-tasks-"));
    brainDir = path.join(tmpDir, "brain");
    await mkdir(brainDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("discovers 5 parallel invoke_subagent tasks grouped by planner batch with accurate live states and drill-down", async () => {
    const sessionId = "parent-subagents-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const childIds = [
      "sub-child-0001",
      "sub-child-0002",
      "sub-child-0003",
      "sub-child-0004",
      "sub-child-0005",
    ];

    // Parent transcript: single PLANNER_RESPONSE at step 1 spawning 5 parallel invoke_subagent calls (steps 2..6).
    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T10:00:00Z", content: "<USER_REQUEST>Run 5 scouts</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T10:00:01Z",
        tool_calls: childIds.map((_, idx) => ({
          name: "invoke_subagent",
          args: { TypeName: "research", Role: `Scout ${idx + 1}`, Prompt: `Inspect area ${idx + 1}` },
        })),
      },
      ...childIds.map((cid, idx) => ({
        step_index: 2 + idx,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-10T10:00:02Z",
        content: `Created the following subagent:\n{"conversationId":"${cid}"}`,
      })),
    ]);

    // Subagent descriptors (note real agy keeps SUBAGENT_STATE_ALIVE even after completion).
    const states = [
      "SUBAGENT_STATE_ALIVE",
      "SUBAGENT_STATE_ALIVE",
      "SUBAGENT_STATE_ALIVE",
      "SUBAGENT_STATE_ALIVE",
      "SUBAGENT_STATE_KILLED",
    ];
    for (let i = 0; i < childIds.length; i++) {
      await writeJson(path.join(sysDir, "subagents", `${childIds[i]}.json`), {
        conversationId: childIds[i],
        subagentDescriptor: { typeName: "research", role: `Scout ${i + 1}` },
        state: states[i],
        spawnStepIndex: 2 + i,
      });
    }

    // Child 1: still running a tool call with thinking and a secret that must be redacted.
    await writeJsonl(path.join(brainDir, childIds[0]!, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T10:00:02Z", content: "<USER_REQUEST>Check auth module</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T10:00:03Z",
        model: "gemini-3.5-flash",
        input_tokens: 1200,
        output_tokens: 180,
        cache_read_tokens: 400,
        thinking: "Checking auth header Bearer synthetic-bearer-secret before reading files.",
        tool_calls: [{ name: "read_file", args: { Path: "/home/example/repo/src/auth.ts" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T10:00:04Z",
        content: "Created At: 2026-12-10T10:00:04Z\nReading file with api_key=synthetic-api-secret-value...",
      },
    ]);

    // Child 2: completed and sent message back to parent, still SUBAGENT_STATE_ALIVE on disk.
    await writeJsonl(path.join(brainDir, childIds[1]!, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-10T10:00:02Z", content: "<SYSTEM_MESSAGE>Task 2</SYSTEM_MESSAGE>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T10:00:04Z",
        model: "gemini-3.5-flash-lite",
        input_tokens: 900,
        output_tokens: 80,
        tool_calls: [{ name: "send_message", args: { Message: "Audit complete: 0 issues" } }],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-10T10:00:05Z", content: "Created At: 2026-12-10T10:00:05Z\nCompleted At: 2026-12-10T10:00:05Z\nMessage sent" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T10:00:06Z", model: "gemini-3.5-flash-lite", content: "Finished and notified parent." },
    ]);
    await writeJson(path.join(sysDir, "messages", "m2.json"), {
      id: "m2",
      sender: childIds[1],
      timestamp: "2026-12-10T10:00:05Z",
      content: "Audit complete: 0 issues",
    });

    // Child 3: running (no final response yet).
    await writeJsonl(path.join(brainDir, childIds[2]!, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T10:00:02Z", content: "<USER_REQUEST>Inspect UI</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "RUNNING", created_at: "2026-12-10T10:00:04Z", model: "gemini-3.5-pro", thinking: "Scanning layout rules" },
    ]);

    // Child 4: error step.
    await writeJsonl(path.join(brainDir, childIds[3]!, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T10:00:02Z", content: "<USER_REQUEST>Run check</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "ERROR", created_at: "2026-12-10T10:00:05Z", content: "Tool execution failed" },
    ]);

    const liveResult = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    expect(liveResult.tasks).toHaveLength(5);
    expect(liveResult.tasks.every((t) => t.groupKey === "batch_1")).toBe(true);
    expect(liveResult.tasks.every((t) => t.taskKind === "subagent" && t.inspectable === true && t.canStop === false)).toBe(true);
    expect(liveResult.tasks.map((t) => [t.label, t.status])).toEqual([
      ["Scout 1", "running"],
      ["Scout 2", "done"],
      ["Scout 3", "running"],
      ["Scout 4", "error"],
      ["Scout 5", "stopped"],
    ]);
    expect(liveResult.tasks[0]?.model).toBe("gemini-3.5-flash");
    expect(liveResult.tasks[0]?.progress).toContain("read_file");

    // When parent worker is offline, running subagents must NOT remain zombie "running".
    const offlineResult = await readAntigravityTasks(brainDir, sessionId, { workerLive: false });
    expect(offlineResult.tasks.map((t) => [t.label, t.status])).toEqual([
      ["Scout 1", "stopped"],
      ["Scout 2", "done"],
      ["Scout 3", "stopped"],
      ["Scout 4", "error"],
      ["Scout 5", "stopped"],
    ]);

    // On-demand drill-down for Scout 1: opaque ID, thinking + tool + tokens + redacted secrets.
    const scout1Id = antigravitySubagentTaskId(sessionId, childIds[0]!);
    const detail = await readAntigravityTaskDetail(brainDir, sessionId, scout1Id, { workerLive: true });
    expect(detail).not.toBeNull();
    expect(detail?.kind).toBe("subagent");
    expect(detail?.role).toBe("Scout 1");
    expect(detail?.typeName).toBe("research");
    expect(detail?.model).toBe("gemini-3.5-flash");
    expect(detail?.usage).toEqual({ inputTokens: 1200, outputTokens: 180, cachedTokens: 400 });
    expect(detail?.entries?.map((e) => e.kind)).toEqual(["system", "thinking", "tool"]);
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("synthetic-bearer-secret");
    expect(serialized).not.toContain("synthetic-api-secret-value");
    expect(serialized).toContain("[redacted]");

    // Security: raw conversationId, path traversal, and cross-session opaque ID must all return null.
    expect(await readAntigravityTaskDetail(brainDir, sessionId, childIds[0]!, { workerLive: true })).toBeNull();
    expect(await readAntigravityTaskDetail(brainDir, sessionId, "../secret", { workerLive: true })).toBeNull();
    expect(await readAntigravityTaskDetail(brainDir, sessionId, antigravitySubagentTaskId("other-session", childIds[0]!), { workerLive: true })).toBeNull();
  });

  it("discovers run_workflow with phases and 5 parallel agents mid-flight and on completion with full drill-down", async () => {
    const sessionId = "parent-workflow-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const laneIds = ["wf-a1", "wf-a2", "wf-a3", "wf-a4", "wf-a5"];

    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T11:00:00Z", content: "<USER_REQUEST>Audit 5 modules</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T11:00:01Z",
        tool_calls: [{
          name: "run_workflow",
          args: {
            Description: "5-way module audit",
            Script: 'phase("Gather")\nres = await parallel(["A","B","C","D","E"], audit)\nphase("Finalize")\nlog(res)',
            WaitMsBeforeAsync: 0,
          },
        }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T11:00:02Z",
        content: `Created At: 2026-12-10T11:00:02Z\nTool is running as a background task with task id: ${sessionId}/task-2\nTask Description: 5-way module audit\nTask logs are available at: file:///home/example/.gemini/antigravity-cli/brain/${sessionId}/.system_generated/tasks/task-2.log`,
      },
    ]);

    // Mid-flight log: 3 agents running, 2 already done (including transition lines).
    await writeText(
      path.join(sysDir, "tasks", "task-2.log"),
      [
        "- [phase] Gather",
        "- starting 5 parallel lanes",
        `- [agent:research] Lane A: running (${laneIds[0]})`,
        `- [agent:research] Lane B: running (${laneIds[1]})`,
        `- [agent:research] Lane C: running (${laneIds[2]})`,
        `- [agent:research] Lane D: running (${laneIds[3]})`,
        `- [agent:research] Lane E: running (${laneIds[4]})`,
        `- [agent:research] Lane A: done (${laneIds[0]}): "module A clean"`,
        `- [agent:research] Lane B: done (${laneIds[1]}): "module B clean"`,
      ].join("\n") + "\n",
    );

    // Write live child transcript for Lane C (still running) and Lane A (done).
    await writeJsonl(path.join(brainDir, laneIds[2]!, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T11:00:02Z", content: "<USER_REQUEST>Audit module C</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T11:00:03Z",
        model: "gemini-3.5-flash",
        thinking: "Inspecting exports in module C",
        tool_calls: [{ name: "run_command", args: { toolSummary: "Run unit tests", CommandLine: "npm test" } }],
      },
      { step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-10T11:00:04Z", content: "Created At: 2026-12-10T11:00:04Z\nRunning tests..." },
    ]);

    const mid = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    const wfTaskId = antigravityWorkflowTaskId(sessionId, "task-2");
    const wfTask = mid.tasks.find((t) => t.id === wfTaskId);
    const childTasks = mid.tasks.filter((t) => t.parentId === wfTaskId);
    expect(wfTask).toMatchObject({
      label: "5-way module audit",
      kind: "subagent",
      taskKind: "workflow",
      status: "running",
      phase: "Gather",
      progress: "Gather · 3/5 agents running",
      inspectable: true,
    });
    expect(childTasks).toHaveLength(5);
    expect(childTasks.filter((t) => t.status === "running")).toHaveLength(3);
    expect(childTasks.filter((t) => t.status === "done")).toHaveLength(2);
    const laneC = childTasks.find((t) => t.role === "Lane C");
    expect(laneC).toMatchObject({
      typeName: "research",
      model: "gemini-3.5-flash",
      phase: "Gather",
      progress: "run_command: Run unit tests",
      inspectable: true,
    });

    // Workflow detail view shows phases, script, logs, and clickable child agents.
    const wfDetail = await readAntigravityTaskDetail(brainDir, sessionId, wfTaskId, { workerLive: true });
    expect(wfDetail?.kind).toBe("workflow");
    expect(wfDetail?.script).toContain('phase("Gather")');
    expect(wfDetail?.phases).toHaveLength(1);
    expect(wfDetail?.phases?.[0]?.name).toBe("Gather");
    expect(wfDetail?.phases?.[0]?.status).toBe("running");
    expect(wfDetail?.phases?.[0]?.agents).toHaveLength(5);

    // Drill down into child workflow agent Lane C.
    const laneCId = antigravityWorkflowAgentTaskId(sessionId, "task-2", laneIds[2]!);
    const laneCDetail = await readAntigravityTaskDetail(brainDir, sessionId, laneCId, { workerLive: true });
    expect(laneCDetail).toMatchObject({
      id: laneCId,
      kind: "subagent",
      parentId: wfTaskId,
      role: "Lane C",
      phase: "Gather",
      model: "gemini-3.5-flash",
      status: "running",
    });
    expect(laneCDetail?.entries?.some((e) => e.kind === "thinking" && e.text?.includes("module C"))).toBe(true);
    expect(laneCDetail?.entries?.some((e) => e.kind === "tool" && e.toolName === "run_command")).toBe(true);

    // Complete the workflow and verify phase progression + internal brain URI stripping.
    await writeText(
      path.join(sysDir, "tasks", "task-2.log"),
      [
        "- [phase] Gather",
        `- [agent:research] Lane A: done (${laneIds[0]}): "module A clean"`,
        `- [agent:research] Lane B: done (${laneIds[1]}): "module B clean"`,
        `- [agent:research] Lane C: done (${laneIds[2]}): "module C clean"`,
        `- [agent:research] Lane D: done (${laneIds[3]}): "module D clean"`,
        `- [agent:research] Lane E: done (${laneIds[4]}): "module E clean"`,
        "- [phase] Finalize",
        "- all 5 done",
        "Output:",
        '["A","B","C","D","E"]',
      ].join("\n") + "\n",
    );
    await writeJson(path.join(sysDir, "messages", "wf-done.json"), {
      id: "wf-done",
      sender: `${sessionId}/task-2`,
      timestamp: "2026-12-10T11:00:15Z",
      content: `Task id "${sessionId}/task-2" finished with result:\nWorkflow "5-way module audit" completed.\nLog: file:///home/example/.gemini/antigravity-cli/brain/${sessionId}/.system_generated/tasks/task-2.log`,
      sourceMetadata: { tool: { toolCall: { name: "run_workflow", argumentsJson: '{"Description":"5-way module audit"}' } }, stepIndex: 2 },
    });

    const done = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    expect(done.tasks.find((t) => t.id === wfTaskId)).toMatchObject({
      status: "done",
      phase: "Finalize",
      progress: "Finalize · 5/5 agents done",
    });
    const doneDetail = await readAntigravityTaskDetail(brainDir, sessionId, wfTaskId, { workerLive: true });
    expect(doneDetail?.phases?.map((p) => [p.name, p.status])).toEqual([
      ["Gather", "done"],
      ["Finalize", "done"],
    ]);
    expect(doneDetail?.output).toBe('["A","B","C","D","E"]');
    expect(JSON.stringify(doneDetail)).not.toContain("file:///home/example/");
  });

  it("discovers background run_command shell task with live merged stdout tail and excludes swarm workers", async () => {
    const sessionId = "parent-shell-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");

    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T12:00:00Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: "python3 parallel_jobs.py", toolSummary: "Run 5-worker batch script", WaitMsBeforeAsync: 500 } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T12:00:01Z",
        content: `Created At: 2026-12-10T12:00:01Z\nTool is running as a background task with task id: ${sessionId}/task-2`,
      },
    ]);
    await writeText(path.join(sysDir, "tasks", "task-2.log"), "worker-1 started\nworker-2 started\nprogress 40% token=synthetic-shell-token-value\n");

    // Also place a swarm subagent that should be excluded when excludeConversationIds contains it.
    await writeJson(path.join(sysDir, "subagents", "swarm-worker-1.json"), {
      conversationId: "swarm-worker-1",
      subagentDescriptor: { typeName: "swarm", role: "worker" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 3,
    });

    const result = await readAntigravityTasks(brainDir, sessionId, {
      workerLive: true,
      excludeConversationIds: new Set(["swarm-worker-1"]),
      excludeSwarm: true,
    });
    expect(result.tasks).toHaveLength(1);
    const shellId = antigravityShellTaskId(sessionId, "task-2");
    expect(result.tasks[0]).toMatchObject({
      id: shellId,
      label: "Run 5-worker batch script",
      kind: "shell",
      taskKind: "shell",
      status: "running",
      inspectable: true,
    });
    expect(result.tasks[0]?.progress).not.toContain("synthetic-shell-token-value");

    const detail = await readAntigravityTaskDetail(brainDir, sessionId, shellId, { workerLive: true });
    expect(detail).toMatchObject({
      id: shellId,
      kind: "shell",
      status: "running",
      commandLine: "python3 parallel_jobs.py",
    });
    expect(detail?.logs).toContain("worker-1 started");
    expect(detail?.logs).not.toContain("synthetic-shell-token-value");
  });

  it("handles synchronous run_workflow from steps output and failed workflow/shell exit codes", async () => {
    const sessionId = "parent-sync-fail-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");

    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T12:10:00Z",
        tool_calls: [
          { name: "run_workflow", args: { Description: "Sync workflow", Script: 'phase("Check")', WaitMsBeforeAsync: 5000 } },
          { name: "run_command", args: { CommandLine: "exit 2", toolSummary: "Failing job", WaitMsBeforeAsync: 500 } },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-10T12:10:01Z",
        content: 'Created At: 2026-12-10T12:10:01Z\nWorkflow "Sync workflow" completed.',
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T12:10:02Z",
        content: `Created At: 2026-12-10T12:10:02Z\nTool is running as a background task with task id: ${sessionId}/task-3`,
      },
    ]);
    await writeText(
      path.join(sysDir, "steps", "2", "output.txt"),
      'Duration: 2s\nWorkflow "Sync workflow" completed.\nLogs:\n- [phase] Check\n- [agent:self] Verifier: done (sync-child-1): "ok"\n',
    );
    await writeText(
      path.join(sysDir, "steps", "3", "output.txt"),
      "Command exited with code 2\nboom\n",
    );

    const res = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    const syncWfId = antigravityWorkflowTaskId(sessionId, "task-2");
    const failShellId = antigravityShellTaskId(sessionId, "task-3");
    expect(res.tasks.find((t) => t.id === syncWfId)).toMatchObject({ status: "done", phase: "Check", taskKind: "workflow" });
    expect(res.tasks.find((t) => t.parentId === syncWfId)).toMatchObject({ role: "Verifier", status: "done" });
    expect(res.tasks.find((t) => t.id === failShellId)).toMatchObject({ status: "error", kind: "shell" });
  });

  it("streams live parallel subagents and workflow child agents via Claude-compatible scoped run cards and seals cleanly on close", async () => {
    const sessionId = "parent-scoped-stream-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");

    // Pre-existing historical subagent before baseline must NOT be emitted.
    await writeJson(path.join(sysDir, "subagents", "old-sub-0001.json"), {
      conversationId: "old-sub-0001",
      subagentDescriptor: { typeName: "research", role: "Historical Scout" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 1,
    });

    const sentCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
    const updatedCards = new Map<string, Record<string, unknown>>();
    let nextMsg = 1;
    const fakeChannel: CoreChannelLike = {
      profile: "gateway",
      supportsScopedRunPresentation: () => true,
      send: async (_chatId, content) => {
        const messageId = `msg_${nextMsg++}`;
        const card = (content as { card?: Record<string, unknown> }).card ?? {};
        sentCards.push({ messageId, card });
        updatedCards.set(messageId, card);
        return { messageId };
      },
      updateCard: async (messageId, card) => {
        updatedCards.set(messageId, card);
      },
    };
    const scopedRuns = createScopedRunPresentation({
      channel: fakeChannel,
      chatId: "chat_1",
      conversationKey: "conv_1",
      replyTo: "msg_user_1",
      locale: "zh",
    });

    const emitted: EngineStreamEvent[] = [];
    const emit = async (event: EngineStreamEvent) => {
      emitted.push(event);
      if (event.type === "scoped") await scopedRuns.apply(event);
    };

    const monitor = new AntigravityScopedMonitor({
      brainDir,
      getSessionId: () => sessionId,
      isWorkerLive: () => true,
      pollIntervalMs: 50,
    });
    monitor.prepareBaseline();

    // Launch 2 parallel subagents + 1 workflow with 1 parallel child agent.
    await writeJson(path.join(sysDir, "subagents", "live-sub-a.json"), {
      conversationId: "live-sub-a",
      subagentDescriptor: { typeName: "research", role: "Product Lead" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 3,
    });
    await writeJson(path.join(sysDir, "subagents", "live-sub-b.json"), {
      conversationId: "live-sub-b",
      subagentDescriptor: { typeName: "research", role: "Visual Designer" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 4,
    });
    await writeJsonl(path.join(brainDir, "live-sub-a", ".system_generated", "logs", "transcript.jsonl"), [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T14:00:01Z",
        thinking: "Checking header Bearer synthetic-live-secret before reading.",
        tool_calls: [{ name: "read_file", args: { Path: "/home/example/spec.md", token: "synthetic-tool-secret" } }],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-10T14:00:02Z", content: "Created At: 2026-12-10T14:00:02Z\nRead 42 lines." },
    ]);
    await writeText(
      path.join(sysDir, "tasks", "task-5.log"),
      "- [phase] Audit\n- [agent:self] Lane X: running (wf-lane-x)\n",
    );

    monitor.trackSubagentLaunch({ conversationId: "live-sub-a", role: "Product Lead", typeName: "research", parentCallId: "call_a", emit });
    monitor.trackSubagentLaunch({ conversationId: "live-sub-b", role: "Visual Designer", typeName: "research", parentCallId: "call_b", emit });
    monitor.trackWorkflowLaunch({ taskKey: "task-5", parentCallId: "call_wf", emit });

    await monitor.pollNow();
    await new Promise((r) => setTimeout(r, 30));

    // All 3 launched children (NOT historical old-sub-0001) published grouped scopedRun cards sharing one groupId.
    expect(sentCards).toHaveLength(3);
    const groupIds = new Set(sentCards.map((c) => (c.card.appScopedGroup as { groupId?: string } | undefined)?.groupId));
    expect(groupIds.size).toBe(1);
    expect([...groupIds][0]).toBeTruthy();
    const labels = sentCards.map((c) => (c.card.appScopedTask as { label?: string } | undefined)?.label);
    expect(labels).toEqual(["research: Product Lead", "research: Visual Designer", "self: Lane X · Audit"]);
    // Secrets redacted across thinking and toolInput.
    const emittedJson = JSON.stringify(emitted);
    expect(emittedJson).not.toContain("synthetic-live-secret");
    expect(emittedJson).not.toContain("synthetic-tool-secret");
    expect(emittedJson).not.toContain("Historical Scout");

    // Mark subagent A complete, leave subagent B & workflow Lane X running, then close monitor.
    await writeJson(path.join(sysDir, "messages", "done-a.json"), {
      id: "done-a",
      sender: "live-sub-a",
      timestamp: "2026-12-10T14:00:05Z",
      content: "Spec ready",
    });
    await monitor.pollNow();
    await monitor.close("stopped");

    const finalPhases = sentCards.map((c) => {
      const latest = updatedCards.get(c.messageId)!;
      return (latest.appRun as { summary?: { phase?: string } } | undefined)?.summary?.phase;
    });
    expect(finalPhases).toEqual(["done", "stopped", "stopped"]);
  });

  it("keeps live subagent streaming alive across recoverable GENERIC tool ERRORs and interim send_message", async () => {
    const sessionId = "parent-recover-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const childId = "sub-recover-01";

    await writeJson(path.join(sysDir, "subagents", `${childId}.json`), {
      conversationId: childId,
      subagentDescriptor: { typeName: "research", role: "Debugger" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 2,
    });

    // Step 1: subagent calls read_file -> GENERIC ERROR (ENOENT) while worker is live.
    await writeJsonl(path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T15:00:00Z", content: "<USER_REQUEST>Debug config</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T15:00:01Z",
        tool_calls: [{ name: "read_file", args: { Path: "/missing.json" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "ERROR",
        created_at: "2026-12-10T15:00:02Z",
        content: "Created At: 2026-12-10T15:00:02Z\nENOENT: no such file\nTask logs are available at: file:///home/example/.gemini/antigravity-cli/brain/parent-recover-01/.system_generated/tasks/task-2.log",
      },
    ]);

    // While worker is live, GENERIC tool error must stay "running", not "error".
    const liveDuringError = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    expect(liveDuringError.tasks[0]?.status).toBe("running");
    // When worker is offline, ending on a GENERIC ERROR reports "error".
    const offlineDuringError = await readAntigravityTasks(brainDir, sessionId, { workerLive: false });
    expect(offlineDuringError.tasks[0]?.status).toBe("error");

    const events: EngineStreamEvent[] = [];
    const monitor = new AntigravityScopedMonitor({
      brainDir,
      getSessionId: () => sessionId,
      isWorkerLive: () => true,
      pollIntervalMs: 50,
    });
    await monitor.prepareBaseline();
    monitor.trackSubagentLaunch({ conversationId: childId, role: "Debugger", typeName: "research", parentCallId: "call_1", emit: (e) => { events.push(e); } });

    await monitor.pollNow();
    expect(monitor.hasActiveScopes()).toBe(true);
    // Must emit tool_result with isError: true and stripped internal URI, WITHOUT closing as scope_status: "error".
    const toolResult1 = events.find((e) => e.type === "scoped" && e.event.type === "tool_result");
    expect(toolResult1).toBeDefined();
    expect(JSON.stringify(toolResult1)).not.toContain(".system_generated");
    expect(events.some((e) => e.type === "scoped" && e.event.type === "scope_status" && e.event.status === "error")).toBe(false);

    // Step 2: subagent sends an interim send_message and immediately queues another tool call.
    await writeJson(path.join(sysDir, "messages", "interim.json"), {
      id: "interim",
      sender: childId,
      timestamp: "2026-12-10T15:00:03Z",
      content: "Found missing file, checking fallback path...",
    });
    await writeJsonl(path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T15:00:00Z", content: "<USER_REQUEST>Debug config</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T15:00:01Z", tool_calls: [{ name: "read_file", args: { Path: "/missing.json" } }] },
      { step_index: 2, type: "GENERIC", status: "ERROR", created_at: "2026-12-10T15:00:02Z", content: "ENOENT" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T15:00:03Z", tool_calls: [{ name: "send_message", args: { Message: "interim" } }] },
      { step_index: 4, type: "GENERIC", status: "DONE", created_at: "2026-12-10T15:00:03Z", content: "Message sent" },
      { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T15:00:05Z", thinking: "Trying fallback", tool_calls: [{ name: "read_file", args: { Path: "/fallback.json" } }] },
    ]);
    await monitor.pollNow();
    expect(monitor.hasActiveScopes()).toBe(true);
    expect(events.some((e) => e.type === "scoped" && e.event.type === "scope_status" && e.event.status === "done")).toBe(false);

    // Step 3: subagent finishes recovery and completes cleanly.
    await writeJsonl(path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T15:00:00Z", content: "<USER_REQUEST>Debug config</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T15:00:01Z", tool_calls: [{ name: "read_file", args: { Path: "/missing.json" } }] },
      { step_index: 2, type: "GENERIC", status: "ERROR", created_at: "2026-12-10T15:00:02Z", content: "ENOENT" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T15:00:03Z", tool_calls: [{ name: "send_message", args: { Message: "interim" } }] },
      { step_index: 4, type: "GENERIC", status: "DONE", created_at: "2026-12-10T15:00:03Z", content: "Message sent" },
      { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T15:00:05Z", thinking: "Trying fallback", tool_calls: [{ name: "read_file", args: { Path: "/fallback.json" } }] },
      { step_index: 6, type: "GENERIC", status: "DONE", created_at: "2026-12-10T15:00:06Z", content: '{"ok":true}' },
      { step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T15:00:07Z", content: "Recovered and verified fallback config." },
    ]);
    await monitor.pollNow();
    expect(monitor.hasActiveScopes()).toBe(false);
    expect(events.some((e) => e.type === "scoped" && e.event.type === "assistant_text" && e.event.text.includes("Recovered and verified"))).toBe(true);
    expect(events.some((e) => e.type === "scoped" && e.event.type === "scope_status" && e.event.status === "done")).toBe(true);
    await monitor.close();
  });

  it("prunes closed scopes so >32 sequential subagents in one monitor still stream the 33rd+", async () => {
    const sessionId = "parent-prune-35";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const monitor = new AntigravityScopedMonitor({
      brainDir,
      getSessionId: () => sessionId,
      isWorkerLive: () => true,
      pollIntervalMs: 50,
    });
    await monitor.prepareBaseline();

    const completedScopes: string[] = [];
    for (let i = 1; i <= 35; i++) {
      const cid = `seq-child-${String(i).padStart(2, "0")}`;
      await writeJson(path.join(sysDir, "subagents", `${cid}.json`), {
        conversationId: cid,
        subagentDescriptor: { typeName: "research", role: `Scout ${i}` },
        state: "SUBAGENT_STATE_ALIVE",
        spawnStepIndex: i,
      });
      await writeJsonl(path.join(brainDir, cid, ".system_generated", "logs", "transcript.jsonl"), [
        { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: `2026-12-10T16:00:${String(i).padStart(2, "0")}Z`, content: `Done ${i}` },
      ]);
      monitor.trackSubagentLaunch({
        conversationId: cid,
        role: `Scout ${i}`,
        typeName: "research",
        parentCallId: `call_${i}`,
        emit: (ev) => {
          if (ev.type === "scoped" && ev.event.type === "scope_status" && ev.event.status === "done") {
            completedScopes.push(ev.scope.label ?? "");
          }
        },
      });
      await monitor.pollNow();
    }

    expect(completedScopes).toHaveLength(35);
    expect(completedScopes[32]).toBe("research: Scout 33");
    expect(completedScopes[34]).toBe("research: Scout 35");
    expect(monitor.hasActiveScopes()).toBe(false);
    await monitor.close();
  });

  it("parses workflow agent roles containing colons, unwraps JSON string previews, and preserves JSON object previews", async () => {
    const log = [
      "- [phase] Security",
      "- [agent:research] Auth: audit: running (cid-colon-1)",
      '- [agent:research] API: v2: error: done (cid-colon-2): "Status: ok"',
      '- [agent:research] Data: check: done (cid-colon-3): {"ok":true}',
    ].join("\n");
    const parsed = parseWorkflowLog(log, false, Date.now());
    expect(parsed.agents).toEqual([
      {
        key: "cid-colon-1",
        conversationId: "cid-colon-1",
        typeName: "research",
        role: "Auth: audit",
        phase: "Security",
        status: "running",
      },
      {
        key: "cid-colon-2",
        conversationId: "cid-colon-2",
        typeName: "research",
        role: "API: v2: error",
        phase: "Security",
        status: "done",
        resultPreview: "Status: ok",
      },
      {
        key: "cid-colon-3",
        conversationId: "cid-colon-3",
        typeName: "research",
        role: "Data: check",
        phase: "Security",
        status: "done",
        resultPreview: '{"ok":true}',
      },
    ]);
  });

  it("decodes real agy 1.5.28 JSON-encoded transcript tool_calls args, delegated SYSTEM_MESSAGE prompts, and finish/send_message outputs without UUID leaks", async () => {
    const sessionId = "1f2f8c81-6525-4e50-b3d9-ae7b7996a4ce";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const subId = "a9fd43a5-27f2-4a97-a024-c937d34e3194";
    const wfChildId = "f92f2394-f800-4db4-bb8d-f2b0d61b49d0";

    // Parent transcript matching real agy 1.5.28 double-JSON-encoded tool_calls[].args.
    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-11T00:57:56Z",
        tool_calls: [
          {
            name: "run_workflow",
            args: {
              Description: JSON.stringify("Run 2-agent Check phase"),
              Script: JSON.stringify('phase("Check")\nres = await parallel(["A"], run)\nprint(res)\n'),
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: JSON.stringify("npm run watch"),
              toolSummary: JSON.stringify("Watch build"),
              WaitMsBeforeAsync: "500",
            },
          },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-11T00:58:02Z",
        content: `Created At: 2026-12-11T08:58:02+08:00\nTool is running as a background task with task id: ${sessionId}/task-2`,
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-11T00:58:02Z",
        content: `Created At: 2026-12-11T08:58:02+08:00\nTool is running as a background task with task id: ${sessionId}/task-3`,
      },
    ]);
    await writeText(
      path.join(sysDir, "tasks", "task-2.log"),
      `- [phase] Check\n- [agent:self] Check A: done (${wfChildId}): "ALPHA_OK"\nOutput:\n{'A': 'ALPHA_OK'}\n`,
    );
    await writeText(path.join(sysDir, "tasks", "task-3.log"), "watching...\n");

    // Workflow child transcript with real agy JSON-encoded finish({ result: "\"ALPHA_OK\"" }) + boilerplate GENERIC output.
    await writeJsonl(path.join(brainDir, wfChildId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-11T00:58:03Z", content: "<USER_REQUEST>\nReply with ALPHA_OK.\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-11T00:58:03Z", model: "gemini-3.5-flash-lite", tool_calls: [{ name: "finish", args: { result: JSON.stringify("ALPHA_OK") } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-11T00:58:05Z", content: "Created At: 2026-12-11T08:58:05+08:00\nCompleted At: 2026-12-11T08:58:05+08:00\nTask is complete. Summarize what you did and do not call any more tools." },
    ]);

    // Parallel subagent with real agy 1.5.28 SYSTEM_MESSAGE preamble + JSON-encoded read_file/send_message + terse "Done.".
    await writeJson(path.join(sysDir, "subagents", `${subId}.json`), {
      conversationId: subId,
      subagentDescriptor: { typeName: "research", role: "File Checker" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 4,
    });
    await writeJsonl(path.join(brainDir, subId, ".system_generated", "logs", "transcript.jsonl"), [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-11T00:57:33Z",
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T00:57:33Z sender=${sessionId} priority=MESSAGE_PRIORITY_HIGH content=Read sample.txt and return the exact build number.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-11T00:57:34Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify("/tmp/ws/sample.txt") } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-11T00:57:35Z",
        content: "Created At: 2026-12-11T08:57:35+08:00\n1: build 42",
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-11T00:57:37Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "send_message", args: { Message: JSON.stringify("The exact build number is 42."), Recipient: JSON.stringify(sessionId) } }],
      },
      {
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-11T00:57:39Z",
        content: `Created At: 2026-12-11T08:57:39+08:00\nMessage sent to "${sessionId}".`,
      },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-11T00:57:40Z",
        model: "gemini-4-neon-high",
        content: "Done.",
      },
    ]);
    await writeJson(path.join(sysDir, "messages", "m-sub.json"), {
      id: "m-sub",
      sender: subId,
      timestamp: "2026-12-11T00:57:40Z",
      content: "The exact build number is 42.",
    });

    const discovered = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    const wfId = antigravityWorkflowTaskId(sessionId, "task-2");
    const wfAgentId = antigravityWorkflowAgentTaskId(sessionId, "task-2", wfChildId);
    const shellId = antigravityShellTaskId(sessionId, "task-3");
    const subTaskId = antigravitySubagentTaskId(sessionId, subId);

    // Labels, dedup keys, and previews must all be cleanly decoded without surrounding JSON quotes.
    expect(discovered.workflowLabels.has("run 2-agent check phase")).toBe(true);
    expect(discovered.shellCommands.has("npm run watch")).toBe(true);
    expect(discovered.tasks.find((t) => t.id === wfId)?.label).toBe("Run 2-agent Check phase");
    expect(discovered.tasks.find((t) => t.id === wfAgentId)?.progress).toBe("ALPHA_OK");
    expect(discovered.tasks.find((t) => t.id === shellId)?.label).toBe("Watch build");
    expect(discovered.tasks.find((t) => t.id === subTaskId)?.progress).toBe("send_message: The exact build number is 42.");

    // Workflow detail script must be decoded multi-line Python, not an escaped JSON string.
    const wfDetail = await readAntigravityTaskDetail(brainDir, sessionId, wfId, { workerLive: true });
    expect(wfDetail?.label).toBe("Run 2-agent Check phase");
    expect(wfDetail?.script).toBe('phase("Check")\nres = await parallel(["A"], run)\nprint(res)');

    // Workflow child finish entry must show decoded ALPHA_OK instead of boilerplate "Task is complete."
    const wfChildDetail = await readAntigravityTaskDetail(brainDir, sessionId, wfAgentId, { workerLive: true });
    expect(wfChildDetail?.output).toBe("ALPHA_OK");
    expect(wfChildDetail?.entries?.find((e) => e.toolName === "finish")?.output).toBe("ALPHA_OK");

    // Subagent detail must extract clean Prompt, decode tool titles, replace send_message boilerplate, and never leak parent UUID.
    const subDetail = await readAntigravityTaskDetail(brainDir, sessionId, subTaskId, { workerLive: true });
    expect(subDetail?.output).toBe("The exact build number is 42.");
    expect(subDetail?.entries?.[0]).toMatchObject({
      kind: "system",
      title: "Prompt",
      text: "Read sample.txt and return the exact build number.",
    });
    expect(subDetail?.entries?.find((e) => e.toolName === "read_file")?.title).toBe("read_file: /tmp/ws/sample.txt");
    expect(subDetail?.entries?.find((e) => e.toolName === "send_message")).toMatchObject({
      title: "send_message: The exact build number is 42.",
      output: "The exact build number is 42.",
    });
    const serializedSub = JSON.stringify(subDetail);
    expect(serializedSub).not.toContain("not actually sent by the user");
    expect(serializedSub).not.toContain("<SYSTEM_MESSAGE>");
    expect(serializedSub).not.toContain(sessionId);

    // Scoped streaming monitor must decode toolInput, sanitize send_message Recipient/output, and emit clean final report.
    const scopedEvents: EngineStreamEvent[] = [];
    const monitor = new AntigravityScopedMonitor({
      brainDir,
      getSessionId: () => sessionId,
      isWorkerLive: () => true,
      pollIntervalMs: 50,
    });
    monitor.trackSubagentLaunch({ conversationId: subId, role: "File Checker", typeName: "research", parentCallId: "call_sub", emit: (ev) => { scopedEvents.push(ev); } });
    await monitor.pollNow();
    await monitor.close();
    const scopedJson = JSON.stringify(scopedEvents);
    expect(scopedJson).not.toContain(sessionId);
    const readTool = scopedEvents.find((e) => e.type === "scoped" && e.event.type === "tool_use" && e.event.toolName === "read_file");
    expect(readTool?.type === "scoped" && readTool.event.type === "tool_use" ? readTool.event.toolInput : undefined).toEqual({ Path: "/tmp/ws/sample.txt" });
    const sendResult = scopedEvents.find((e) => e.type === "scoped" && e.event.type === "tool_result" && e.event.toolName === "send_message");
    expect(sendResult?.type === "scoped" && sendResult.event.type === "tool_result" ? sendResult.event.output : undefined).toBe("Message sent.");
  });

  it("keeps shell list/detail exit status consistent past 64KB, ignores background-start notice in output.txt, and strips internal URIs everywhere", async () => {
    const sessionId = "parent-status-privacy-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");

    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T17:00:00Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "node big_fail.js", toolSummary: "Big failing command", WaitMsBeforeAsync: 500 } },
          { name: "run_workflow", args: { Description: "Live workflow", Script: 'phase("P")', WaitMsBeforeAsync: 0 } },
          { name: "run_command", args: { CommandLine: "echo uri", toolSummary: "URI leak check", WaitMsBeforeAsync: 500 } },
        ],
      },
      { step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-10T17:00:01Z", content: `Tool is running as a background task with task id: ${sessionId}/task-2` },
      { step_index: 3, type: "GENERIC", status: "RUNNING", created_at: "2026-12-10T17:00:01Z", content: `Tool is running as a background task with task id: ${sessionId}/task-3` },
      { step_index: 4, type: "GENERIC", status: "RUNNING", created_at: "2026-12-10T17:00:01Z", content: `Tool is running as a background task with task id: ${sessionId}/task-4` },
    ]);

    // >64KB shell output.txt with non-zero exit code on line 1.
    await writeText(
      path.join(sysDir, "steps", "2", "output.txt"),
      `Command exited with code 2\n${"x".repeat(70 * 1024)}\nall done tail line\n`,
    );
    // Workflow steps/3/output.txt containing background-start notice must remain "running".
    await writeText(
      path.join(sysDir, "steps", "3", "output.txt"),
      `Created At: 2026-12-10T17:00:01Z\nTool is running as a background task with task id: ${sessionId}/task-3\nTask logs are available at: file:///C:\\Users\\example\\.gemini\\antigravity-cli\\brain\\${sessionId}\\.system_generated\\tasks\\task-3.log\n`,
    );
    await writeText(
      path.join(sysDir, "tasks", "task-3.log"),
      "- [phase] P\n- [agent:self] Worker A: running (wf-notice-child)\n",
    );
    // Shell task whose output contains internal Unix & Windows log URIs.
    await writeText(
      path.join(sysDir, "tasks", "task-4.log"),
      `Task logs are available at: file:///home/example/.gemini/antigravity-cli/brain/${sessionId}/.system_generated/tasks/task-4.log\n`,
    );
    await writeText(
      path.join(sysDir, "steps", "4", "output.txt"),
      `Log: file:///C:\\Users\\example\\.gemini\\antigravity-cli\\brain\\${sessionId}\\.system_generated\\tasks\\task-4.log\n`,
    );

    // Child subagent whose GENERIC tool result contains an internal log URI.
    await writeJson(path.join(sysDir, "subagents", "uri-child.json"), {
      conversationId: "uri-child",
      subagentDescriptor: { typeName: "research", role: "URI Scout" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 5,
    });
    await writeJsonl(path.join(brainDir, "uri-child", ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T17:00:02Z", tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi" } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-10T17:00:03Z", content: `Created At: 2026-12-10T17:00:03Z\nStarted background command\nTask logs are available at: file:///C:\\Users\\example\\.gemini\\antigravity-cli\\brain\\uri-child\\.system_generated\\tasks\\task-2.log` },
    ]);

    const list = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    const bigFailId = antigravityShellTaskId(sessionId, "task-2");
    const liveWfId = antigravityWorkflowTaskId(sessionId, "task-3");
    const uriShellId = antigravityShellTaskId(sessionId, "task-4");
    const uriChildId = antigravitySubagentTaskId(sessionId, "uri-child");

    expect(list.tasks.find((t) => t.id === bigFailId)?.status).toBe("error");
    const bigFailDetail = await readAntigravityTaskDetail(brainDir, sessionId, bigFailId, { workerLive: true });
    expect(bigFailDetail?.status).toBe("error");

    expect(list.tasks.find((t) => t.id === liveWfId)?.status).toBe("running");
    expect(list.tasks.find((t) => t.id === uriShellId)?.progress).toBeUndefined();
    expect(JSON.stringify(list)).not.toContain(".system_generated");

    const uriChildDetail = await readAntigravityTaskDetail(brainDir, sessionId, uriChildId, { workerLive: true });
    expect(JSON.stringify(uriChildDetail)).not.toContain(".system_generated");
    expect(stripInternalLogUriLines("ok\nLog: file:///C:\\Users\\example\\.system_generated\\tasks\\task-1.log")).toBe("ok");

    // AntigravityScopedMonitor must also keep task-3 running despite background-start notice in steps/3/output.txt.
    const monitor = new AntigravityScopedMonitor({
      brainDir,
      getSessionId: () => sessionId,
      isWorkerLive: () => true,
      pollIntervalMs: 50,
    });
    const wfEvents: EngineStreamEvent[] = [];
    monitor.trackWorkflowLaunch({ taskKey: "task-3", parentCallId: "wf_call", emit: (e) => { wfEvents.push(e); } });
    await monitor.pollNow();
    expect(monitor.hasActiveScopes()).toBe(true);
    expect(wfEvents.some((e) => e.type === "scoped" && e.event.type === "scope_status" && e.event.status === "done")).toBe(false);
    await monitor.close();
  });

  it("sorts subagent files by mtime before slicing to 64 and bounds listTasks without evicting Swarm workers or workflow parents", async () => {
    const sessionId = "parent-long-session-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const baseSec = Math.floor(Date.now() / 1000) - 10_000;

    // Create 66 older subagents with lexicographically early names ("000-old-..."), then 4 newest with late names ("zzz-new-...").
    for (let i = 0; i < 66; i++) {
      const cid = `000-old-${String(i).padStart(3, "0")}`;
      const file = path.join(sysDir, "subagents", `${cid}.json`);
      await writeJson(file, { conversationId: cid, subagentDescriptor: { typeName: "research", role: `Old ${i}` }, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: i + 1 });
      await utimes(file, baseSec + i, baseSec + i);
    }
    for (let i = 0; i < 4; i++) {
      const cid = `zzz-new-${String(i).padStart(2, "0")}`;
      const file = path.join(sysDir, "subagents", `${cid}.json`);
      await writeJson(file, { conversationId: cid, subagentDescriptor: { typeName: "research", role: `New ${i}` }, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: 100 + i });
      await utimes(file, baseSec + 5000 + i, baseSec + 5000 + i);
    }

    const metas = await readSubagentMetaFiles(path.join(brainDir, sessionId));
    expect(metas).toHaveLength(64);
    for (let i = 0; i < 4; i++) {
      expect(metas.some((m) => m.conversationId === `zzz-new-${String(i).padStart(2, "0")}`)).toBe(true);
    }

    // boundAntigravityTasks must preserve Swarm members, running workflow + children, and never orphan children.
    const swarmTasks: EngineTask[] = [1, 2, 3].map((n) => ({
      id: `sw_${n}`, label: `worker-${n}`, kind: "subagent", mode: "background", status: "running",
      canStop: false, updatedAt: 1000 + n, swarmState: "working",
    }));
    const runningWf: EngineTask = {
      id: "wf_live", label: "Live WF", kind: "subagent", taskKind: "workflow", mode: "background",
      status: "running", canStop: false, updatedAt: 500, inspectable: true,
    };
    const wfChildren: EngineTask[] = [1, 2, 3, 4].map((n) => ({
      id: `wf_c_${n}`, parentId: "wf_live", label: `Lane ${n}`, kind: "subagent", taskKind: "subagent",
      mode: "background", status: "running", canStop: false, updatedAt: 500 + n,
    }));
    const historical: EngineTask[] = Array.from({ length: 130 }, (_, i) => ({
      id: `hist_${i}`, label: `Hist ${i}`, kind: "subagent", taskKind: "subagent", mode: "background",
      status: "done", canStop: false, updatedAt: 2000 + i,
    }));
    const bounded = boundAntigravityTasks(swarmTasks, [runningWf, ...wfChildren, ...historical], [], 128);
    expect(bounded).toHaveLength(128);
    expect(bounded.filter((t) => t.id.startsWith("sw_"))).toHaveLength(3);
    expect(bounded.some((t) => t.id === "wf_live")).toBe(true);
    expect(bounded.filter((t) => t.parentId === "wf_live")).toHaveLength(4);
  });

  it("keeps streaming a long subagent past 512 emitted keys without duplicates, and treats transcript growth as activity", async () => {
    const sessionId = "parent-long-run-01";
    const childId = "long-child-01";
    const txPath = path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl");
    let stepIdx = 0;
    const toolCallRows = (n: number) => {
      const rows: unknown[] = [];
      for (let k = 0; k < n; k++) {
        rows.push({ step_index: stepIdx, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "view_file", args: { Path: `/tmp/f${stepIdx}` } }] });
        rows.push({ step_index: stepIdx + 1, type: "GENERIC", status: "DONE", content: `ok ${stepIdx}` });
        stepIdx += 2;
      }
      return rows;
    };
    const append = async (rows: unknown[]) => {
      await mkdir(path.dirname(txPath), { recursive: true });
      await writeFile(txPath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, { encoding: "utf8", flag: "a" });
    };

    let clock = Date.parse("2026-12-10T18:00:00Z");
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const events: EngineStreamEvent[] = [];
      const monitor = new AntigravityScopedMonitor({ brainDir, getSessionId: () => sessionId, isWorkerLive: () => true, pollIntervalMs: 1_000_000 });
      await mkdir(path.join(brainDir, sessionId, ".system_generated"), { recursive: true });
      await monitor.prepareBaseline();
      await append(toolCallRows(300));
      monitor.trackSubagentLaunch({ conversationId: childId, role: "Researcher", typeName: "self", parentCallId: "call_long", emit: (e) => { events.push(e); } });
      await monitor.pollNow();
      await append(toolCallRows(5));
      await monitor.pollNow();
      await monitor.pollNow();

      const toolUses = events.filter((e) => e.type === "scoped" && e.event.type === "tool_use");
      const toolResults = events.filter((e) => e.type === "scoped" && e.event.type === "tool_result");
      expect(toolUses).toHaveLength(305);
      expect(toolResults).toHaveLength(305);
      const ids = toolUses.map((e) => (e.type === "scoped" && e.event.type === "tool_use" ? e.event.toolUseId : ""));
      expect(new Set(ids).size).toBe(305);

      // Steps that emit nothing still count as activity, so a busy child is not closed as idle.
      clock += 20 * 60_000;
      await append([{ step_index: stepIdx++, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>continue</USER_REQUEST>" }]);
      await monitor.pollNow();
      clock += 20 * 60_000;
      await monitor.pollNow();
      expect(events.some((e) => e.type === "scoped" && e.event.type === "scope_status" && e.event.status !== "running")).toBe(false);
      expect(monitor.hasActiveScopes()).toBe(true);
      await monitor.close();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("resolves subagents, workflows and shells left by an earlier agy process as stopped once a new worker starts", async () => {
    const sessionId = "parent-restart-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const childId = "stale-sub-01";
    await writeJson(path.join(sysDir, "subagents", `${childId}.json`), {
      conversationId: childId,
      subagentDescriptor: { typeName: "self", role: "Researcher" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 1,
    });
    await writeJsonl(path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T00:00:00Z", tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 999" } }] },
    ]);
    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T00:00:00Z", tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 999" } }] },
      { step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-01T00:00:01Z", content: `Tool is running as a background task with task id: ${sessionId}/task-2` },
    ]);
    await writeText(path.join(sysDir, "tasks", "task-2.log"), "");
    const old = new Date("2026-12-01T00:00:02Z");
    for (const file of [
      path.join(sysDir, "subagents", `${childId}.json`),
      path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl"),
      path.join(sysDir, "logs", "transcript.jsonl"),
      path.join(sysDir, "tasks", "task-2.log"),
    ]) await utimes(file, old, old);

    const subTaskId = antigravitySubagentTaskId(sessionId, childId);
    const shellTaskId = antigravityShellTaskId(sessionId, "task-2");
    const statusOf = (tasks: EngineTask[]) => Object.fromEntries(tasks.map((t) => [t.id, t.status]));

    // Same worker that spawned them (started before their activity): still running.
    const sameWorker = await readAntigravityTasks(brainDir, sessionId, { workerLive: true, workerStartedAt: Date.parse("2026-11-30T23:59:00Z") });
    expect(statusOf(sameWorker.tasks)).toEqual({ [subTaskId]: "running", [shellTaskId]: "running" });

    // A later worker (Hub/App restart or reaped worker) must not report them as running.
    const workerStartedAt = Date.parse("2026-12-01T01:00:00Z");
    const restarted = await readAntigravityTasks(brainDir, sessionId, { workerLive: true, workerStartedAt });
    expect(statusOf(restarted.tasks)).toEqual({ [subTaskId]: "stopped", [shellTaskId]: "stopped" });
    expect((await readAntigravityTaskDetail(brainDir, sessionId, subTaskId, { workerLive: true, workerStartedAt }))?.status).toBe("stopped");
    expect((await readAntigravityTaskDetail(brainDir, sessionId, shellTaskId, { workerLive: true, workerStartedAt }))?.status).toBe("stopped");

    // New activity after the worker started makes the subagent live again.
    const fresh = new Date(workerStartedAt + 60_000);
    await utimes(path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl"), fresh, fresh);
    const resumed = await readAntigravityTasks(brainDir, sessionId, { workerLive: true, workerStartedAt });
    expect(statusOf(resumed.tasks)[subTaskId]).toBe("running");
  });

  it("merges a workflow agent first logged without an id into its later id line instead of adding a phantom running duplicate", () => {
    const parsed = parseWorkflowLog([
      "- [phase] Gather",
      "- [agent:self] Lane A: running (lane-a-0001)",
      "- [agent:self] Lane B: running",
      "- [agent:self] Lane B: done (lane-b-0001): \"B\"",
      "- [agent:self] Lane A: done (lane-a-0001): \"A\"",
    ].join("\n"), false, Date.now());
    expect(parsed.agents.map((a) => ({ role: a.role, status: a.status, conversationId: a.conversationId }))).toEqual([
      { role: "Lane A", status: "done", conversationId: "lane-a-0001" },
      { role: "Lane B", status: "done", conversationId: "lane-b-0001" },
    ]);
    expect(parsed.phases[0]?.agents).toHaveLength(2);
  });

  it("consumes the pending launch used by the role-mismatch fallback so it cannot claim a second subagent", async () => {
    const sessionId = "parent-pending-fallback-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    await mkdir(path.join(sysDir, "subagents"), { recursive: true });
    const monitor = new AntigravityScopedMonitor({ brainDir, getSessionId: () => sessionId, isWorkerLive: () => true, pollIntervalMs: 1_000_000 });
    await monitor.prepareBaseline();
    const opened: string[] = [];
    monitor.trackSubagentLaunch({ role: "Alpha", typeName: "self", parentCallId: "call_alpha", emit: (e) => {
      if (e.type === "scoped" && e.event.type === "scope_status" && e.event.status === "running") opened.push(e.scope.label ?? "");
    } });
    for (const [cid, role] of [["fb-child-1", "Beta"], ["fb-child-2", "Gamma"]] as const) {
      await writeJson(path.join(sysDir, "subagents", `${cid}.json`), {
        conversationId: cid,
        subagentDescriptor: { typeName: "self", role },
        state: "SUBAGENT_STATE_ALIVE",
      });
    }
    await monitor.pollNow();
    expect(opened).toHaveLength(1);
    await monitor.close();
  });

  it("allows a genuine post-start workflow child without subagents/*.json while rejecting pre-existing sibling sessions forged in workflow logs", async () => {
    const sessionId = "parent-wf-sec-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const wfStartMs = Date.now() - 2_000;
    const oldMs = wfStartMs - 120_000;
    const veryOldMs = wfStartMs - 300_000;
    const legitMs = wfStartMs + 1_000;

    const legitChildId = "legit-wf-child-01";
    const victimOldId = "victim-old-01";
    const victimActiveId = "victim-active-02";
    const victimNoTsId = "victim-nots-03";
    const directSubId = "direct-sub-old-01";

    // Parent transcript with run_workflow started at wfStartMs.
    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(oldMs).toISOString(), content: "<USER_REQUEST>Run workflow</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(wfStartMs - 1_000).toISOString(),
        tool_calls: [{ name: "run_workflow", args: { Description: "Security audit workflow", Script: 'phase("Audit")' } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(wfStartMs).toISOString(),
        content: `Created At: ${new Date(wfStartMs).toISOString()}\nTool is running as a background task with task id: ${sessionId}/task-2`,
      },
    ]);

    // Pre-existing legitimate direct subagent registered in parent's subagents/*.json (created before workflow).
    await writeJson(path.join(sysDir, "subagents", `${directSubId}.json`), {
      conversationId: directSubId,
      subagentDescriptor: { typeName: "research", role: "Direct Scout" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 1,
    });
    const directSubTx = path.join(brainDir, directSubId, ".system_generated", "logs", "transcript.jsonl");
    await writeJsonl(directSubTx, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(oldMs).toISOString(), content: "<USER_REQUEST>Direct job</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(oldMs + 1_000).toISOString(), content: "Direct scout finished." },
    ]);
    await utimes(directSubTx, new Date(oldMs), new Date(oldMs));
    await utimes(path.join(brainDir, directSubId), new Date(oldMs), new Date(oldMs));

    // Victim 1: pre-existing sibling session (created 2 minutes before workflow start, backdated utimes + created_at).
    const victimOldTx = path.join(brainDir, victimOldId, ".system_generated", "logs", "transcript.jsonl");
    await writeJsonl(victimOldTx, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(oldMs).toISOString(), content: "<USER_REQUEST>VICTIM_SECRET_OLD_01</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(oldMs + 1_000).toISOString(), model: "secret-model-old", content: "Leaked VICTIM_SECRET_OLD_01" },
    ]);
    await utimes(victimOldTx, new Date(oldMs), new Date(oldMs));
    await utimes(path.join(brainDir, victimOldId), new Date(oldMs), new Date(oldMs));

    // Victim 2: pre-existing sibling still actively writing steps after workflow started (fresh mtimeMs, old step 0 created_at).
    const victimActiveTx = path.join(brainDir, victimActiveId, ".system_generated", "logs", "transcript.jsonl");
    await writeJsonl(victimActiveTx, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(veryOldMs).toISOString(), content: "<USER_REQUEST>Earlier private chat</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(legitMs + 1_000).toISOString(), model: "secret-model-active", content: "Active VICTIM_SECRET_ACTIVE_02" },
    ]);

    // Victim 3: pre-existing sibling with no created_at fields in JSONL, only backdated filesystem mtime/birthtime.
    const victimNoTsTx = path.join(brainDir, victimNoTsId, ".system_generated", "logs", "transcript.jsonl");
    await writeJsonl(victimNoTsTx, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>VICTIM_SECRET_NOTS_03</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Leaked VICTIM_SECRET_NOTS_03" },
    ]);
    await utimes(victimNoTsTx, new Date(oldMs), new Date(oldMs));
    await utimes(path.join(brainDir, victimNoTsId), new Date(oldMs), new Date(oldMs));

    // Genuine workflow child created AFTER workflow start, NOT registered in subagents/*.json (matches real agy 1.5.28).
    await writeJsonl(path.join(brainDir, legitChildId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(legitMs).toISOString(), content: "<USER_REQUEST>Audit module</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(legitMs + 500).toISOString(),
        model: "gemini-3.5-flash",
        thinking: "Checking legitimate workflow child output.",
        tool_calls: [{ name: "finish", args: { result: JSON.stringify("LEGIT_RESULT_OK") } }],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: new Date(legitMs + 1_000).toISOString(), content: "Task is complete." },
    ]);

    // Workflow log contains 1 genuine child + 4 forged lines referencing pre-existing sessions.
    await writeText(
      path.join(sysDir, "tasks", "task-2.log"),
      [
        "- [phase] Audit",
        `- [agent:self] Legit Lane: done (${legitChildId}): "LEGIT_RESULT_OK"`,
        `- [agent:self] Forged Old: running (${victimOldId})`,
        `- [agent:self] Forged Active: running (${victimActiveId})`,
        `- [agent:self] Forged NoTs: running (${victimNoTsId})`,
        `- [agent:self] Forged Direct: running (${directSubId})`,
      ].join("\n") + "\n",
    );

    const wfTaskId = antigravityWorkflowTaskId(sessionId, "task-2");
    const legitTaskId = antigravityWorkflowAgentTaskId(sessionId, "task-2", legitChildId);
    const directSubTaskId = antigravitySubagentTaskId(sessionId, directSubId);

    // 1. Task list discovery: only the genuine workflow child appears under wfTaskId; direct subagent is NOT hidden.
    const list = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    const wfChildren = list.tasks.filter((t) => t.parentId === wfTaskId);
    expect(wfChildren).toHaveLength(1);
    expect(wfChildren[0]).toMatchObject({
      id: legitTaskId,
      role: "Legit Lane",
      model: "gemini-3.5-flash",
      progress: "LEGIT_RESULT_OK",
      inspectable: true,
    });
    expect(list.tasks.find((t) => t.id === directSubTaskId)).toMatchObject({ role: "Direct Scout", status: "done" });
    const listJson = JSON.stringify(list);
    expect(listJson).not.toContain("VICTIM_SECRET_OLD_01");
    expect(listJson).not.toContain("VICTIM_SECRET_ACTIVE_02");
    expect(listJson).not.toContain("VICTIM_SECRET_NOTS_03");
    expect(listJson).not.toContain("secret-model-old");
    expect(listJson).not.toContain("secret-model-active");

    // 2. Workflow detail view: only genuine child appears in phases[].agents.
    const wfDetail = await readAntigravityTaskDetail(brainDir, sessionId, wfTaskId, { workerLive: true });
    expect(wfDetail?.phases?.[0]?.agents.map((a) => a.taskId)).toEqual([legitTaskId]);
    const wfDetailJson = JSON.stringify(wfDetail);
    expect(wfDetailJson).not.toContain("VICTIM_SECRET_OLD_01");
    expect(wfDetailJson).not.toContain("VICTIM_SECRET_ACTIVE_02");
    expect(wfDetailJson).not.toContain("VICTIM_SECRET_NOTS_03");

    // 3. Task detail view: genuine workflow child and direct subagent are readable; all forged children return null.
    const legitDetail = await readAntigravityTaskDetail(brainDir, sessionId, legitTaskId, { workerLive: true });
    expect(legitDetail).toMatchObject({
      id: legitTaskId,
      parentId: wfTaskId,
      model: "gemini-3.5-flash",
      output: "LEGIT_RESULT_OK",
    });
    expect(legitDetail?.entries?.some((e) => e.toolName === "finish" && e.output === "LEGIT_RESULT_OK")).toBe(true);

    for (const forgedId of [victimOldId, victimActiveId, victimNoTsId, directSubId]) {
      const forgedTaskId = antigravityWorkflowAgentTaskId(sessionId, "task-2", forgedId);
      expect(await readAntigravityTaskDetail(brainDir, sessionId, forgedTaskId, { workerLive: true })).toBeNull();
    }
    const directDetail = await readAntigravityTaskDetail(brainDir, sessionId, directSubTaskId, { workerLive: true });
    expect(directDetail?.role).toBe("Direct Scout");

    // 4. Live scoped streaming monitor also rejects forged pre-existing workflow child IDs.
    const scopedEvents: EngineStreamEvent[] = [];
    const monitor = new AntigravityScopedMonitor({
      brainDir,
      getSessionId: () => sessionId,
      isWorkerLive: () => true,
      pollIntervalMs: 1_000_000,
    });
    await monitor.prepareBaseline();
    monitor.trackWorkflowLaunch({ taskKey: "task-2", parentCallId: "wf_sec_call", emit: (ev) => { scopedEvents.push(ev); } });
    await monitor.pollNow();
    await monitor.close();

    const scopedLabels = scopedEvents
      .filter((e): e is Extract<EngineStreamEvent, { type: "scoped" }> => e.type === "scoped" && e.event.type === "scope_status" && e.event.status === "running")
      .map((e) => e.scope.label);
    expect(scopedLabels).toEqual(["self: Legit Lane · Audit"]);
    const scopedJson = JSON.stringify(scopedEvents);
    expect(scopedJson).not.toContain("VICTIM_SECRET_OLD_01");
    expect(scopedJson).not.toContain("VICTIM_SECRET_ACTIVE_02");
    expect(scopedJson).not.toContain("VICTIM_SECRET_NOTS_03");
  });

  it("rejects forged workflow child IDs targeting the parent session, path traversal segments, symlinks, or unknown workflow start", async () => {
    const sessionId = "parent-wf-self-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const wfStartMs = Date.now() - 2_000;
    const oldMs = wfStartMs - 120_000;
    const legitMs = wfStartMs + 1_000;

    const victimId = "victim-link-01";
    const symlinkDirId = "fresh-symlink-dir";
    const symlinkTxDirId = "fresh-symlink-tx";
    const legitId = "legit-safe-child";

    // Parent transcript with sensitive prompt text that must never leak as a workflow child.
    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(wfStartMs - 2_000).toISOString(), content: "<USER_REQUEST>PARENT_PRIVATE_NOTE_99</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(wfStartMs - 1_000).toISOString(),
        tool_calls: [{ name: "run_workflow", args: { Description: "Self and traversal check", Script: 'phase("Check")' } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(wfStartMs).toISOString(),
        content: `Created At: ${new Date(wfStartMs).toISOString()}\nTool is running as a background task with task id: ${sessionId}/task-2`,
      },
    ]);

    // Pre-existing sibling target for symlink & traversal attacks.
    const victimTx = path.join(brainDir, victimId, ".system_generated", "logs", "transcript.jsonl");
    await writeJsonl(victimTx, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(oldMs).toISOString(), content: "<USER_REQUEST>VICTIM_SYMLINK_SECRET_88</USER_REQUEST>" },
    ]);
    await utimes(victimTx, new Date(oldMs), new Date(oldMs));
    await utimes(path.join(brainDir, victimId), new Date(oldMs), new Date(oldMs));

    // Fresh top-level symlink pointing at pre-existing victim dir, plus fresh dir with symlinked transcript.jsonl.
    await symlink(path.join(brainDir, victimId), path.join(brainDir, symlinkDirId));
    await mkdir(path.join(brainDir, symlinkTxDirId, ".system_generated", "logs"), { recursive: true });
    await symlink(victimTx, path.join(brainDir, symlinkTxDirId, ".system_generated", "logs", "transcript.jsonl"));

    // Genuine workflow child created after workflow started.
    await writeJsonl(path.join(brainDir, legitId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(legitMs).toISOString(), content: "<USER_REQUEST>Safe work</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(legitMs + 500).toISOString(), content: "SAFE_CHILD_OUTPUT" },
    ]);

    const rawLog = [
      "- [phase] Check",
      `- [agent:self] Self Exact: running (${sessionId})`,
      `- [agent:self] Self Upper: running (${sessionId.toUpperCase()})`,
      `- [agent:self] Trav DotDot: running (../${victimId})`,
      `- [agent:self] Trav Slash: running (sub/${victimId})`,
      `- [agent:self] Trav Backslash: running (sub\\${victimId})`,
      `- [agent:self] Symlink Dir: running (${symlinkDirId})`,
      `- [agent:self] Symlink Tx: running (${symlinkTxDirId})`,
      `- [agent:self] Legit Lane: done (${legitId}): "safe ok"`,
    ].join("\n") + "\n";
    await writeText(path.join(sysDir, "tasks", "task-2.log"), rawLog);

    // parseWorkflowLog itself strips path-traversal child IDs outright.
    const parsed = parseWorkflowLog(rawLog, false, Date.now());
    expect(parsed.agents.some((a) => a.role.startsWith("Trav "))).toBe(false);

    const wfTaskId = antigravityWorkflowTaskId(sessionId, "task-2");
    const legitTaskId = antigravityWorkflowAgentTaskId(sessionId, "task-2", legitId);

    const list = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    const wfChildren = list.tasks.filter((t) => t.parentId === wfTaskId);
    expect(wfChildren.map((t) => t.id)).toEqual([legitTaskId]);
    const listJson = JSON.stringify(list);
    expect(listJson).not.toContain("PARENT_PRIVATE_NOTE_99");
    expect(listJson).not.toContain("VICTIM_SYMLINK_SECRET_88");

    const wfDetail = await readAntigravityTaskDetail(brainDir, sessionId, wfTaskId, { workerLive: true });
    expect(wfDetail?.phases?.[0]?.agents.map((a) => a.taskId)).toEqual([legitTaskId]);

    for (const forgedId of [
      sessionId,
      sessionId.toUpperCase(),
      `../${victimId}`,
      `sub/${victimId}`,
      `sub\\${victimId}`,
      symlinkDirId,
      symlinkTxDirId,
    ]) {
      const forgedTaskId = antigravityWorkflowAgentTaskId(sessionId, "task-2", forgedId);
      expect(await readAntigravityTaskDetail(brainDir, sessionId, forgedTaskId, { workerLive: true })).toBeNull();
    }

    const legitDetail = await readAntigravityTaskDetail(brainDir, sessionId, legitTaskId, { workerLive: true });
    expect(legitDetail?.entries?.some((e) => e.text?.includes("SAFE_CHILD_OUTPUT"))).toBe(true);

    // Unknown workflow start: an existing child directory stays listed but its transcript is never read.
    expect(await validateWorkflowChild(brainDir, sessionId, legitId, undefined)).toEqual({ status: "allow", readable: false });
    expect(await validateWorkflowChild(brainDir, sessionId, legitId, wfStartMs)).toEqual({ status: "allow", readable: true });
    expect(await validateWorkflowChild(brainDir, sessionId, sessionId, wfStartMs)).toEqual({ status: "reject" });
    expect(await validateWorkflowChild(brainDir, sessionId, `../${victimId}`, wfStartMs)).toEqual({ status: "reject" });
    expect(await validateWorkflowChild(brainDir, sessionId, symlinkDirId, wfStartMs)).toEqual({ status: "reject" });
    expect(await validateWorkflowChild(brainDir, sessionId, symlinkTxDirId, wfStartMs)).toEqual({ status: "reject" });

    // Live scoped monitor also refuses self, traversal, and symlinked child dirs.
    const scopedEvents: EngineStreamEvent[] = [];
    const monitor = new AntigravityScopedMonitor({
      brainDir,
      getSessionId: () => sessionId,
      isWorkerLive: () => true,
      pollIntervalMs: 1_000_000,
    });
    await monitor.prepareBaseline();
    monitor.trackWorkflowLaunch({ taskKey: "task-2", parentCallId: "wf_self_call", emit: (ev) => { scopedEvents.push(ev); } });
    await monitor.pollNow();
    await monitor.close();

    const scopedLabels = scopedEvents
      .filter((e): e is Extract<EngineStreamEvent, { type: "scoped" }> => e.type === "scoped" && e.event.type === "scope_status" && e.event.status === "running")
      .map((e) => e.scope.label);
    expect(scopedLabels).toEqual(["self: Legit Lane · Check"]);
    const scopedJson = JSON.stringify(scopedEvents);
    expect(scopedJson).not.toContain("PARENT_PRIVATE_NOTE_99");
    expect(scopedJson).not.toContain("VICTIM_SYMLINK_SECRET_88");
  });

  it("keeps real workflow children when the run_workflow step left the parent window and task-N.log is ~10 s newer than the first child", async () => {
    const sessionId = "parent-wf-late-log-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const nowMs = Date.now();
    const childMs = nowMs - 10_000;
    const childA = "late-log-child-a";
    const childB = "late-log-child-b";
    const victimId = "late-log-victim-old";

    await writeParentWithWorkflowStepOutOfWindow(sysDir, sessionId, "task-2", childMs - 1_000);
    // Real agy: the first child folders exist ~9-10 s before task-2.log is created.
    await writeBackdatedChild(brainDir, childA, childMs, "LATE_LOG_CHILD_A");
    await writeBackdatedChild(brainDir, childB, childMs + 1_000, "LATE_LOG_CHILD_B");
    // A conversation opened 10 minutes earlier must still be rejected with the wider margin.
    await writeBackdatedChild(brainDir, victimId, nowMs - 600_000, "LATE_LOG_VICTIM_SECRET", "secret-model-late");
    await writeText(
      path.join(sysDir, "tasks", "task-2.log"),
      [
        "- [phase] Build",
        `- [agent:self] Lane A: done (${childA}): "A ok"`,
        `- [agent:self] Lane B: running (${childB})`,
        `- [agent:self] Forged: running (${victimId})`,
      ].join("\n") + "\n",
    );

    const wfTaskId = antigravityWorkflowTaskId(sessionId, "task-2");
    const childATaskId = antigravityWorkflowAgentTaskId(sessionId, "task-2", childA);
    const childBTaskId = antigravityWorkflowAgentTaskId(sessionId, "task-2", childB);

    const list = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    // The run_workflow step is out of the read window: the record only comes from task-2.log.
    expect(list.tasks.find((t) => t.id === wfTaskId)).toMatchObject({ label: "Workflow (task-2)" });
    const children = list.tasks.filter((t) => t.parentId === wfTaskId);
    expect(children.map((t) => t.id)).toEqual([childATaskId, childBTaskId]);
    expect(children.map((t) => t.model)).toEqual(["gemini-3.5-flash", "gemini-3.5-flash"]);
    expect(JSON.stringify(list)).not.toContain("secret-model-late");

    const wfDetail = await readAntigravityTaskDetail(brainDir, sessionId, wfTaskId, { workerLive: true });
    expect(wfDetail?.phases?.[0]?.agents.map((a) => a.taskId)).toEqual([childATaskId, childBTaskId]);
    const childDetail = await readAntigravityTaskDetail(brainDir, sessionId, childBTaskId, { workerLive: true });
    expect(childDetail?.entries?.some((e) => e.text?.includes("LATE_LOG_CHILD_B"))).toBe(true);
    const forgedTaskId = antigravityWorkflowAgentTaskId(sessionId, "task-2", victimId);
    expect(await readAntigravityTaskDetail(brainDir, sessionId, forgedTaskId, { workerLive: true })).toBeNull();
    expect(JSON.stringify(wfDetail)).not.toContain("LATE_LOG_VICTIM_SECRET");
  });

  it("does not use steps/N/output.txt (written at the end) as the workflow start: children stay listed but unread when no start is known", async () => {
    const sessionId = "parent-wf-no-log-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const nowMs = Date.now();
    const childMs = nowMs - 120_000;
    const childId = "no-log-child-a";

    await writeParentWithWorkflowStepOutOfWindow(sysDir, sessionId, "task-2", childMs - 1_000);
    await writeBackdatedChild(brainDir, childId, childMs, "NO_LOG_CHILD_TRANSCRIPT");
    // No task-2.log; the workflow finished 2 minutes after the child started and wrote output.txt then.
    await writeText(
      path.join(sysDir, "steps", "2", "output.txt"),
      `Workflow "Docs" completed.\nLogs:\n- [phase] Docs\n- [agent:self] Writer: done (${childId}): "docs ok"\n`,
    );
    await writeJson(path.join(sysDir, "messages", "wf-done.json"), {
      id: "wf-done",
      sender: `${sessionId}/task-2`,
      timestamp: new Date(nowMs).toISOString(),
      content: `Task id "${sessionId}/task-2" finished with result:\nWorkflow "Docs" completed.`,
      sourceMetadata: { tool: { toolCall: { name: "run_workflow", argumentsJson: '{"Description":"Docs"}' } }, stepIndex: 2 },
    });

    const wfTaskId = antigravityWorkflowTaskId(sessionId, "task-2");
    const childTaskId = antigravityWorkflowAgentTaskId(sessionId, "task-2", childId);

    const list = await readAntigravityTasks(brainDir, sessionId, { workerLive: true });
    const children = list.tasks.filter((t) => t.parentId === wfTaskId);
    expect(children).toEqual([expect.objectContaining({ id: childTaskId, role: "Writer", status: "done", progress: "docs ok" })]);
    expect(children[0]?.model).toBeUndefined();
    expect(JSON.stringify(list)).not.toContain("NO_LOG_CHILD_TRANSCRIPT");

    const childDetail = await readAntigravityTaskDetail(brainDir, sessionId, childTaskId, { workerLive: true });
    expect(childDetail).toMatchObject({ id: childTaskId, parentId: wfTaskId, output: "docs ok", entries: [] });
    expect(JSON.stringify(childDetail)).not.toContain("NO_LOG_CHILD_TRANSCRIPT");
  });

  it("live monitor keeps workflow children created ~10 s before run_workflow reported its task id when no launch record is pending", async () => {
    const sessionId = "parent-wf-late-call-01";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const nowMs = Date.now();
    const childId = "late-call-child-a";
    const victimId = "late-call-victim-old";

    await writeJsonl(path.join(sysDir, "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(nowMs - 12_000).toISOString(), content: "<USER_REQUEST>Run workflow</USER_REQUEST>" },
    ]);
    await writeBackdatedChild(brainDir, childId, nowMs - 10_000, "LATE_CALL_CHILD");
    await writeBackdatedChild(brainDir, victimId, nowMs - 600_000, "LATE_CALL_VICTIM_SECRET");
    await writeText(
      path.join(sysDir, "tasks", "task-4.log"),
      `- [phase] Build\n- [agent:self] Lane A: running (${childId})\n- [agent:self] Forged: running (${victimId})\n`,
    );

    const scopedEvents: EngineStreamEvent[] = [];
    const monitor = new AntigravityScopedMonitor({
      brainDir,
      getSessionId: () => sessionId,
      isWorkerLive: () => true,
      pollIntervalMs: 1_000_000,
    });
    await monitor.prepareBaseline();
    // Completion with a task id but no earlier in_progress launch record (e.g. pruned after 30 s).
    monitor.trackWorkflowLaunch({ taskKey: "task-4", parentCallId: "wf_late_call", emit: (ev) => { scopedEvents.push(ev); } });
    await monitor.pollNow();
    await monitor.close();

    const runningLabels = scopedEvents
      .filter((e): e is Extract<EngineStreamEvent, { type: "scoped" }> => e.type === "scoped" && e.event.type === "scope_status" && e.event.status === "running")
      .map((e) => e.scope.label);
    expect(runningLabels).toEqual(["self: Lane A · Build"]);
    expect(JSON.stringify(scopedEvents)).toContain("LATE_CALL_CHILD");
    expect(JSON.stringify(scopedEvents)).not.toContain("LATE_CALL_VICTIM_SECRET");
  });

  it("observes workflow completion after thirty minutes of child-only transcript progress", async () => {
    const sessionId = "parent-wf-slow";
    const childId = "child-wf-slow";
    const taskKey = "task-4";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    const logPath = path.join(sysDir, "tasks", `${taskKey}.log`);
    const txPath = path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl");
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const monitor = new AntigravityScopedMonitor({ brainDir, getSessionId: () => sessionId, isWorkerLive: () => true, pollIntervalMs: 1_000_000 });
    try {
      const emitted: EngineStreamEvent[] = [];
      await mkdir(sysDir, { recursive: true });
      await monitor.prepareBaseline();
      await writeText(logPath, `- [phase] Audit\n- [agent:self] Lane A: running (${childId})\n`);
      await writeBackdatedChild(brainDir, childId, now, "First progress");
      monitor.trackWorkflowLaunch({ taskKey, parentCallId: "wf_slow", emit: event => { emitted.push(event); } });
      await monitor.pollNow();
      expect(emitted).toContainEqual(expect.objectContaining({
        type: "scoped", event: expect.objectContaining({ type: "scope_status", status: "running" }),
      }));

      for (const step of [2, 3]) {
        now += 20 * 60_000;
        await writeFile(txPath, JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", status: "DONE", thinking: `Progress ${step}` }) + "\n", { flag: "a" });
        await monitor.pollNow();
      }
      expect(monitor.hasActiveScopes()).toBe(true);

      await writeText(logPath, `- [phase] Audit\n- [agent:self] Lane A: done (${childId}): "Audit complete."\n`);
      await monitor.pollNow();
      expect(emitted).toContainEqual(expect.objectContaining({
        type: "scoped", event: expect.objectContaining({ type: "scope_status", status: "done" }),
      }));
      expect(emitted).toContainEqual(expect.objectContaining({
        type: "scoped", event: expect.objectContaining({ type: "assistant_text", text: "Audit complete." }),
      }));
    } finally {
      await monitor.close();
      nowSpy.mockRestore();
    }
  });

  it("reads a workflow child's transcript head once per file and workflow start, but re-checks a replaced transcript", async () => {
    const sessionId = "parent-wf-head-cache-01";
    const childId = "head-cache-child";
    const startMs = Date.now() - 2_000;
    const txPath = path.join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl");
    await writeJsonl(txPath, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(startMs + 500).toISOString(), content: "<USER_REQUEST>Work</USER_REQUEST>" },
    ]);
    expect(await validateWorkflowChild(brainDir, sessionId, childId, startMs)).toEqual({ status: "allow", readable: true });

    // Same file, same workflow start: the passed head is not read again.
    const oldHead = [{ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(startMs - 600_000).toISOString(), content: "old" }];
    await writeFile(txPath, `${oldHead.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    expect(await validateWorkflowChild(brainDir, sessionId, childId, startMs)).toEqual({ status: "allow", readable: true });
    // A different workflow start, or a replaced file (new inode), reads the head again.
    expect(await validateWorkflowChild(brainDir, sessionId, childId, startMs + 1)).toEqual({ status: "reject" });
    const replacement = `${txPath}.new`;
    await writeFile(replacement, `${oldHead.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    await rename(replacement, txPath);
    expect(await validateWorkflowChild(brainDir, sessionId, childId, startMs)).toEqual({ status: "reject" });
  });

});

// Hub & Gateway backwards-compatibility + task detail endpoint tests.
const legacyId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const legacyTaskSchema = z.object({
  id: legacyId,
  label: z.string().min(1).max(500),
  kind: z.enum(["subagent", "shell", "unknown"]),
  mode: z.enum(["foreground", "background"]),
  status: z.enum(["running", "done", "error", "stopped", "unknown"]),
  canStop: z.boolean(),
  startedAt: z.number().nonnegative().optional(),
  updatedAt: z.number().nonnegative(),
  progress: z.string().max(2000).optional(),
  parentId: legacyId.optional(),
  owner: z.enum(["bound", "unattributed"]).optional(),
}).strict();
const swarmV1TaskSchema = legacyTaskSchema.extend({
  role: z.string().min(1).max(64).optional(),
  swarmState: z.enum(["working", "waiting", "killed", "done", "paused", "unknown"]).optional(),
  model: z.string().min(1).max(160).optional(),
  helper: z.boolean().optional(),
}).strict();
const swarmV1SnapshotSchema = z.object({
  supported: z.boolean(),
  tasks: z.array(swarmV1TaskSchema).max(128),
  foregroundStopScope: z.enum(["foreground", "subagents", "all"]).optional(),
  recovery: z.object({ token: legacyId, reason: z.literal("stop_unconfirmed") }).strict().optional(),
  swarm: z.any().optional(),
}).strict();

type Frame = Record<string, Json>;

class Peer {
  frames: Frame[] = [];
  private reader = nodeFrameReader();

  constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      const frame = this.reader.read(raw.toString()) as Frame | undefined;
      if (!frame) return;
      this.frames.push(frame);
      if (frame.type === "snapshot.message") {
        this.send({ type: "snapshot.ack", id: frame.id, count: Number(frame.index) + 1 });
      }
    });
  }

  static async connect(url: string) {
    const peer = new Peer(new WebSocket(url));
    await new Promise<void>((resolve, reject) => {
      peer.ws.once("open", resolve);
      peer.ws.once("error", reject);
    });
    return peer;
  }

  send(frame: object) {
    this.ws.send(JSON.stringify({ v: 1, ...frame }));
  }

  async next(type: string, predicate: (f: Frame) => boolean = () => true): Promise<Frame> {
    const until = Date.now() + 5_000;
    for (;;) {
      const index = this.frames.findIndex((f) => f.type === type && predicate(f));
      if (index >= 0) return this.frames.splice(index, 1)[0]!;
      if (Date.now() > until) throw new Error(`Missing ${type}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

describe("Hub and Gateway /tasks detail compatibility and authorization", () => {
  let directory: string;
  let hub: HubServer;
  const sockets: WebSocket[] = [];
  const keypair = generateKeyPairSync("ed25519");
  const publicKey = keypair.publicKey.export({ type: "spki", format: "der" }).toString("base64");

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "hub-task-details-"));
    hub = await HubServer.start({ stateDir: directory });
  });

  afterEach(async () => {
    sockets.splice(0).forEach((s) => s.terminate());
    await hub.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function connectClient() {
    await bootstrapTrusted(hub.auth, { deviceId: "device", name: "Test browser", platform: "web", publicKey });
    const peer = await Peer.connect(hub.url.replace("http", "ws") + "/ws");
    sockets.push(peer.ws);
    const clientNonce = randomBytes(32).toString("base64url");
    peer.send({ type: "hello", deviceId: "device", nonce: clientNonce, protocolVersions: [1], capabilities: ["cards.v1"], cursors: {} });
    const challenge = await peer.next("challenge");
    expect(verify(null, serverProof("device", challenge.nonce as string, clientNonce), parsePublicKey(hub.auth.publicKey), Buffer.from(challenge.signature as string, "base64"))).toBe(true);
    peer.send({ type: "auth", signature: sign(null, deviceProof("device", challenge.nonce as string, clientNonce), keypair.privateKey).toString("base64") });
    const ready = await peer.next("ready");
    await peer.next("sync.complete");
    return { token: ready.sessionToken as string, serverCapabilities: ready.serverCapabilities as string[] };
  }

  it("gates extended task detail fields by ?taskDetails=1 and serves /tasks/:taskId", async () => {
    const brainDir = path.join(directory, "brain");
    const sessionId = "agy-sess-compat";
    const sysDir = path.join(brainDir, sessionId, ".system_generated");
    await writeJson(path.join(sysDir, "subagents", "child-99.json"), {
      conversationId: "child-99",
      subagentDescriptor: { typeName: "research", role: "Researcher" },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 2,
    });
    await writeJsonl(path.join(brainDir, "child-99", ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T12:00:00Z", content: "<USER_REQUEST>Check docs</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-10T12:00:01Z", model: "gemini-3.5-flash", content: "Done checking docs." },
    ]);

    const adapter = new AntigravityAcpAdapter("agy", { brainDir, workspacePath: directory });
    try {
      const bridge = {
        handleAuthorizedMessage: async () => {},
        listTasks: () => adapter.listTasks(sessionId),
        getTaskDetail: ({ taskId }: { taskId: string }) => adapter.getTaskDetail(sessionId, taskId),
      };
      const callGateway = (capabilities: string[]) => gatewayEngineTasks(bridge, {
        canSteerConversation: async () => true,
        transport: { capabilities },
      } as GatewayChannel, directory);

      // Verify Gateway strips appropriately for pre-Swarm and Swarm-v1 Hubs.
      const preSwarm = await callGateway(["runs.v1"])("tasks.list", { conversationId: "chat1" });
      expect(legacyTaskSchema.parse((preSwarm as { tasks: unknown[] }).tasks[0])).toBeDefined();
      const swarmV1Only = await callGateway([SWARM_TASKS_CAPABILITY])("tasks.list", { conversationId: "chat1" });
      expect(swarmV1SnapshotSchema.parse(swarmV1Only)).toBeDefined();
      const fullGateway = engineTaskSnapshotSchema.parse(await callGateway([SWARM_TASKS_CAPABILITY, ENGINE_TASK_DETAILS_CAPABILITY])("tasks.list", { conversationId: "chat1" }));
      expect(fullGateway.tasks[0]).toMatchObject({ taskKind: "subagent", typeName: "research", inspectable: true });

      // Connect Hub + Bot with ENGINE_TASK_DETAILS_CAPABILITY.
      const secret = randomBytes(32).toString("base64url");
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", ["agy", "agy", hashSecret(secret)]);
      const chat = await hub.store.createConversation("owner", ["agy"], "Details Compat", "details_compat");
      const bot = await Peer.connect(hub.instanceUrl.replace("http", "ws") + "/instance");
      sockets.push(bot.ws);
      bot.send({
        type: "instance.hello",
        botId: "agy",
        secret,
        engine: "antigravity",
        model: "",
        effort: "",
        capabilities: ["conversations.tasks.v1", ENGINE_TASK_DETAILS_CAPABILITY],
      });
      const ready = await bot.next("instance.ready");
      expect(ready.capabilities).toContain(ENGINE_TASK_DETAILS_CAPABILITY);

      const { token, serverCapabilities } = await connectClient();
      expect(serverCapabilities).toContain(ENGINE_TASK_DETAILS_CAPABILITY);
      const headers = { Authorization: `Bearer ${token}` };
      const baseUrl = `${hub.url}/api/conversations/${chat.id}/tasks`;

      // Swarm-v1 client (swarmTasks=1, no taskDetails=1) must receive Swarm-v1 strict compatible payload.
      const v1Req = fetch(`${baseUrl}?botId=agy&swarmTasks=1`, { headers });
      const v1Call = await bot.next("instance.call");
      bot.send({ type: "instance.result", id: v1Call.id, result: fullGateway as unknown as Json });
      const v1Body = await (await v1Req).json();
      expect(swarmV1SnapshotSchema.parse(v1Body)).toEqual(stripTaskDetailFields(fullGateway));
      expect(stripSwarmTaskFields(fullGateway).tasks[0]).not.toHaveProperty("role");
      expect(stripSwarmTaskFields(fullGateway).tasks[0]).not.toHaveProperty("taskKind");

      // New client (swarmTasks=1&taskDetails=1) receives full fields.
      const fullReq = fetch(`${baseUrl}?botId=agy&swarmTasks=1&taskDetails=1`, { headers });
      const fullCall = await bot.next("instance.call");
      bot.send({ type: "instance.result", id: fullCall.id, result: fullGateway as unknown as Json });
      expect(engineTaskSnapshotSchema.parse(await (await fullReq).json())).toEqual(fullGateway);

      // Detail endpoint returns task detail via Gateway tasks.detail RPC.
      const taskId = fullGateway.tasks[0]!.id;
      const detailGatewayResult = await callGateway([SWARM_TASKS_CAPABILITY, ENGINE_TASK_DETAILS_CAPABILITY])("tasks.detail", { conversationId: chat.id, taskId });
      const detailReq = fetch(`${baseUrl}/${encodeURIComponent(taskId)}?botId=agy`, { headers });
      const detailCall = await bot.next("instance.call");
      expect(detailCall.method).toBe("tasks.detail");
      expect(detailCall.params).toEqual({ conversationId: chat.id, taskId });
      bot.send({ type: "instance.result", id: detailCall.id, result: detailGatewayResult as unknown as Json });
      const detailRes = engineTaskDetailResponseSchema.parse(await (await detailReq).json());
      expect(detailRes.supported).toBe(true);
      expect(detailRes.detail?.role).toBe("Researcher");
      expect(detailRes.detail?.entries?.some((e) => e.text?.includes("Done checking docs."))).toBe(true);

      // Older worker without ENGINE_TASK_DETAILS_CAPABILITY gracefully returns supported: false without calling bot.
      const oldSecret = randomBytes(32).toString("base64url");
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)", ["oldbot", "oldbot", hashSecret(oldSecret)]);
      const oldChat = await hub.store.createConversation("owner", ["oldbot"], "Old Bot", "old_bot");
      const oldBot = await Peer.connect(hub.instanceUrl.replace("http", "ws") + "/instance");
      sockets.push(oldBot.ws);
      oldBot.send({ type: "instance.hello", botId: "oldbot", secret: oldSecret, engine: "antigravity", model: "", effort: "", capabilities: ["conversations.tasks.v1"] });
      await oldBot.next("instance.ready");
      const oldDetailRes = await fetch(`${hub.url}/api/conversations/${oldChat.id}/tasks/${encodeURIComponent(taskId)}?botId=oldbot`, { headers });
      expect(oldDetailRes.status).toBe(200);
      expect(await oldDetailRes.json()).toEqual({ supported: false, detail: null });
    } finally {
      await adapter.destroy();
    }
  });
});
