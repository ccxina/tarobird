import type { TeamworkRun } from "../../src/client-protocol/teamwork.js";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { jsonSchema, type Message } from "../../src/client-protocol/index.js";
import { teamworkPendingApprovalSchema, teamworkRunSchema, teamworkWorkflowConfigSchema } from "../../src/client-protocol/teamwork.js";
import { applyCoreEngineEvent, initialCoreRunState, renderCoreRunCard, renderCoreRunCardCompact } from "../../src/core/card-renderer.js";
import { withChannelProfile } from "../../src/core/channel-profile.js";
import { createRunRecord, recordRunEvent } from "../../src/core/run-record.js";
import { deferred } from "../../tests/helpers/deferred.js";
import { translateCard } from "../../src/gateway/card-translator.js";
import { TeamworkOrchestrator, type TeamworkOrchestratorCallbacks } from "../src/teamwork/orchestrator.js";

function fixture(mode: "watch" | "manual" = "watch", reverse = false) {
  vi.useFakeTimers();
  const nodes = ["a", "b"].map(id => ({
    id, kind: "conversation", hostId: "host", hostPublicKey: "pk", hostName: "Host",
    botId: "bot_" + id, botName: id, conversationId: "conv_" + id, x: 0, y: 0,
  }));
  const edges = [{ id: "ab", fromNodeId: "a", toNodeId: "b" }];
  if (reverse) edges.push({ id: "ba", fromNodeId: "b", toNodeId: "a" });
  const workflow = teamworkWorkflowConfigSchema.parse({ name: "Delivery", triggerMode: mode, nodes, edges });
  const messages: Record<string, Message[]> = { conv_a: [], conv_b: [] };
  const send = vi.fn(async (payload: { clientMsgId: string; conversationId: string; text: string }) => {
    messages[payload.conversationId]!.push(message("user_" + payload.clientMsgId, payload.conversationId, {
      authorType: "user", authorId: "owner", clientMsgId: payload.clientMsgId,
    }));
  });
  const host = {
    host: { id: "host", publicKey: "pk" },
    directory: { conversations: [
      { id: "conv_a", title: "Opus 样例视频" },
      { id: "conv_b", title: "M4 科普样例" },
      { id: "conv_unrelated", title: "Outside the canvas" },
    ] },
    connection: {
      state: { status: "online" },
      cache: { messages: async (id: string) => [...messages[id]!] },
      http: vi.fn(async (_path: string) => ({ state: "inactive" })),
      send, subscribe: () => () => undefined,
      createConversation: vi.fn(),
    },
  };
  const callbacks: TeamworkOrchestratorCallbacks = {
    getHosts: () => [host] as unknown as ReturnType<TeamworkOrchestratorCallbacks["getHosts"]>,
    onNodeConversationBound: vi.fn(),
    onRunUpdate: vi.fn(),
  };
  const orchestrator = new TeamworkOrchestrator();
  const start = (goal = "") => orchestrator.start({ workflowId: "workflow", workflow, goal, callbacks });
  return { orchestrator, workflow, messages, send, host, callbacks, start };
}

function message(id: string, conversationId: string, overrides: Partial<Message> = {}): Message {
  return {
    id, conversationId, authorId: "bot_a", authorType: "bot", status: "complete", version: 1,
    createdAt: Date.now(), blocks: [{ type: "text", text: id }], ...overrides,
  };
}

function input(id: string, clientMsgId: string): Message {
  return message(id, "conv_a", { authorType: "user", authorId: "owner", clientMsgId });
}

function nativeReplyCard(state: ReturnType<typeof initialCoreRunState>, render = renderCoreRunCard) {
  const source = withChannelProfile("gateway", () => render(state, "en"));
  const { appRun, ...fallback } = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  const card = translateCard(fallback);
  card.extra = { ...card.extra, nativeRun: z.object({ summary: jsonSchema }).parse(appRun).summary };
  return card;
}

afterEach(() => vi.useRealTimers());

it("rejects a cycle of ordinary edges even beside a valid bounded review edge", () => {
  const { workflow } = fixture();
  const review = { id: "review", fromNodeId: "b", toNodeId: "a", relation: "review_loop" };
  expect(teamworkWorkflowConfigSchema.safeParse({ ...workflow, edges: [...workflow.edges, review] }).success).toBe(true);
  const third = { ...workflow.nodes[0]!, id: "c" };
  const cyclic = { ...workflow, nodes: [...workflow.nodes, third], edges: [
    ...workflow.edges, review, { id: "bc", fromNodeId: "b", toNodeId: "c", relation: "broadcast" },
    { id: "ca", fromNodeId: "c", toNodeId: "a", relation: "merge" },
  ] };
  expect(teamworkWorkflowConfigSchema.safeParse(cyclic).success).toBe(false);
});

it.each(["manual", "watch"] as const)("uses the %s run's canvas titles and includes a late binding at dispatch", async mode => {
  const { orchestrator, workflow, messages, send, host, callbacks, start } = fixture(mode);
  const target = workflow.nodes[1]!;
  target.kind = "bot";
  target.conversationId = undefined;
  target.conversationTitle = "";
  host.connection.createConversation.mockResolvedValue({ id: "conv_b", title: "M4 科普样例", archived: false });

  const running = start("做完给 M4");
  try {
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].text).toContain('\n- "Opus 样例视频"\n');
    expect(send.mock.calls[0]![0].text).toContain(mode === "watch" ? '\n- "M4 科普样例"\n' : '\n- "b"\n');

    host.directory.conversations[0]!.title = "Changed during this run";
    workflow.nodes[0]!.conversationTitle = "Edited canvas";
    messages.conv_a!.push(message("synthetic_output", "conv_a", { replyTo: messages.conv_a![0]!.id }));
    await vi.waitFor(() => {
      expect(send.mock.calls.map(([payload]) => payload.conversationId)).toEqual(["conv_a", "conv_b"]);
    }, { timeout: 10_000 });
    const downstream = send.mock.calls[1]![0].text;
    expect(downstream).toContain('\n- "Opus 样例视频"\n- "M4 科普样例"\n');
    expect(downstream).toContain("synthetic_output");
    for (const [payload] of send.mock.calls) {
      expect(payload.text).not.toMatch(/Outside the canvas|Changed during this run|Edited canvas/);
    }
    expect(callbacks.onNodeConversationBound).toHaveBeenCalledExactlyOnceWith("b", "conv_b", "M4 科普样例");
  } finally {
    orchestrator.stop();
    await running;
  }
});

it("forwards the owning Bot's final reply, queues busy handoffs and excludes consultation replies", async () => {
  const { orchestrator, messages, start } = fixture();
  const complete: Array<() => void> = [];
  const execute = vi.spyOn(orchestrator as unknown as { executeNodeTurn: (input: { prompt: () => string }) => Promise<{ output: string; artifacts: [] }> }, "executeNodeTurn")
    .mockImplementation(() => new Promise(resolve => complete.push(() => resolve({ output: "", artifacts: [] }))));
  await start();
  messages.conv_a!.push(
    input("request1", "ordinary1"),
    message("wrong_bot", "conv_a", { authorId: "bot_intruder", replyTo: "request1" }),
    message("intermediate", "conv_a", { replyTo: "request1" }),
    message("final_first", "conv_a", { replyTo: "request1", status: "streaming" }),
    input("ask", "twupq_a1"),
    message("consultation", "conv_a", { replyTo: "ask" }),
  );
  await vi.advanceTimersByTimeAsync(2500);
  expect(execute).not.toHaveBeenCalled();
  messages.conv_a![3]!.status = "complete";
  await vi.advanceTimersByTimeAsync(2500);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[0]![0].prompt()).toContain("final_first");
  expect(execute.mock.calls[0]![0].prompt()).not.toMatch(/wrong_bot|intermediate|consultation/);
  messages.conv_a!.push(input("request2", "ordinary2"), message("final_second", "conv_a", { replyTo: "request2" }));
  await vi.advanceTimersByTimeAsync(2500);
  expect(execute).toHaveBeenCalledTimes(1);
  complete.shift()!();
  await vi.advanceTimersByTimeAsync(2500);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(execute.mock.calls[1]![0].prompt()).toContain("final_second");
  orchestrator.stop();
  complete.shift()!();
});

it.each([
  ["full", renderCoreRunCard],
  ["compact", renderCoreRunCardCompact],
] as const)("hands off the final answer from a real Core run card (%s)", async (_kind, render) => {
  const { orchestrator, messages, start, send } = fixture();
  await start();
  const state = initialCoreRunState("conv_a");
  state.nativeRun = createRunRecord();
  state.status = "done";
  state.resultText = "canonical native answer";
  state.goalObjective = "native goal banner";
  state.reasoning = { active: false, content: "private intermediate thinking" };
  messages.conv_a!.push(input("request_native", "native"), message("reply_native", "conv_a", {
    replyTo: "request_native", blocks: [nativeReplyCard(state, render)],
  }), message("native-intermediate-last-in-cache", "conv_a", { replyTo: "request_native" }));
  await vi.advanceTimersByTimeAsync(2500);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    text: expect.stringContaining("canonical native answer"),
  }));
  expect(send.mock.calls[0]![0]).toEqual(expect.objectContaining({
    text: expect.not.stringMatching(/private intermediate thinking|native goal banner|native-intermediate-last-in-cache|\*\*Done\*\*/),
  }));
  orchestrator.stop();
});

it.each(["text", "tool output"] as const)("keeps a node streaming %s alive past fifteen minutes", async activity => {
  const { workflow, messages, send, start } = fixture("manual");
  workflow.nodes = workflow.nodes.slice(0, 1);
  workflow.edges = [];
  const started = start("initial task");
  const finished = vi.fn();
  void started.then(finished);
  await vi.advanceTimersByTimeAsync(0);
  const reply = message("live_reply", "conv_a", { replyTo: messages.conv_a![0]!.id, status: "streaming" });
  messages.conv_a!.push(reply);
  const nativeRun = createRunRecord();
  const tool = { type: "tool_use", toolUseId: "tool", toolName: "Agent" } as const;
  let nativeState = applyCoreEngineEvent({ ...initialCoreRunState("conv_a"), nativeRun }, tool);
  recordRunEvent(nativeRun, tool);

  for (let minute = 1; minute <= 16; minute++) {
    reply.version++;
    const text = `Progress ${minute}`;
    if (activity === "text") {
      reply.blocks = [{ type: "text", text }];
    } else {
      const update = { type: "tool_progress", toolUseId: tool.toolUseId, text, delta: false } as const;
      recordRunEvent(nativeRun, update);
      nativeState = applyCoreEngineEvent(nativeState, update);
      reply.blocks = [nativeReplyCard(nativeState)];
    }
    await vi.advanceTimersByTimeAsync(60_000);
  }
  expect(finished).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);

  reply.version++;
  reply.status = "complete";
  reply.blocks = [{ type: "text", text: "Final answer" }];
  await vi.advanceTimersByTimeAsync(1200);
  expect(await started).toMatchObject({
    status: "completed",
    nodeStates: { a: { status: "completed", outputExcerpt: "Final answer" } },
  });
});

it("seeds a Watch goal upstream of a saved forward review edge", async () => {
  const { orchestrator, workflow, messages, start } = fixture();
  workflow.nodes.push({ ...workflow.nodes[1]!, id: "review", botId: "bot_review", conversationId: "conv_review" });
  messages.conv_review = [];
  workflow.edges.push({ ...workflow.edges[0]!, id: "br", fromNodeId: "b", toNodeId: "review", relation: "review_loop" });
  const execute = vi.spyOn(orchestrator as unknown as {
    executeNodeTurn(input: { node: { id: string }; prompt: () => string }): Promise<{ output: string; artifacts: [] }>;
  }, "executeNodeTurn").mockImplementation(async ({ node }) => ({ output: `Output from ${node.id}`, artifacts: [] }));
  try {
    await start("Watch goal");
    expect(execute.mock.calls.map(([turn]) => turn.node.id)).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(execute.mock.calls.map(([turn]) => turn.node.id)).toEqual(["a", "b", "review"]);
    expect(execute.mock.calls[2]?.[0].prompt()).toContain("Output from b");
  } finally {
    orchestrator.stop();
  }
});

it("keeps Watch active after using the feedback budget and delivers the last version to its reviewer", async () => {
  const { orchestrator, workflow, start } = fixture();
  workflow.edges[0]!.relation = "review_loop";
  workflow.edges.push({ ...workflow.edges[0]!, id: "ba", fromNodeId: "b", toNodeId: "a" });
  const execute = vi.spyOn(orchestrator as unknown as {
    executeNodeTurn(input: { node: { id: string } }): Promise<{ output: string; artifacts: [] }>;
  }, "executeNodeTurn").mockImplementation(async ({ node }) => ({
    output: node.id === "a" ? "Updated result" : "Needs changes", artifacts: [],
  }));
  try {
    const run = await start("Watch goal");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(execute.mock.calls.map(([turn]) => turn.node.id)).toEqual(["a", "b", "a", "b", "a", "b"]);
    expect(run.status).toBe("watching");
    expect(run.edgeStates.ab?.transfers).toBe(3);
    expect(run.edgeStates.ba).toMatchObject({ status: "failed", transfers: 2, error: "teamwork_review_rounds_exhausted" });
  } finally {
    orchestrator.stop();
  }
});

it.each([["LGTM", "completed"], ["Needs changes", "failed"]] as const)(
  "resumes a one-way reviewer after retry and preserves a %s assessment",
  async (review, status) => {
  const { orchestrator, workflow, callbacks, start } = fixture("manual");
  workflow.edges[0]!.relation = "review_loop";
  const execute = vi.spyOn(orchestrator as unknown as {
    executeNodeTurn(input: { node: { id: string }; prompt: () => string }): Promise<{ output: string; artifacts: [] }>;
  }, "executeNodeTurn").mockRejectedValueOnce(new Error("fixture_author_failure"))
    .mockResolvedValueOnce({ output: "Recovered author output", artifacts: [] })
    .mockResolvedValueOnce({ output: review, artifacts: [] });
  const run = await start("Initial goal");
  expect(run.nodeStates.b?.status).toBe("idle");
  run.snapshotSequence = 1;
  await orchestrator.retryNode({ workflow, run, nodeId: "a", callbacks });
  expect(execute.mock.calls.map(([turn]) => turn.node.id)).toEqual(["a", "a", "b"]);
  for (const [turn] of execute.mock.calls.slice(1)) {
    expect(turn.prompt()).toContain('\n- "Opus 样例视频"\n- "M4 科普样例"\n');
    expect(turn.prompt()).not.toContain("Outside the canvas");
  }
  expect(execute.mock.calls[2]?.[0].prompt()).toContain("Recovered author output");
  expect(run.edgeStates.ab?.transfers).toBe(1);
  expect(run.status).toBe(status);
  expect(run.error).toBe(status === "failed" ? "teamwork_review_no_return" : undefined);
});

it("accepts a final status with unchanged text on the inactivity deadline", async () => {
  const { workflow, messages, start } = fixture("manual");
  workflow.nodes = workflow.nodes.slice(0, 1);
  workflow.edges = [];
  const started = start("initial task");
  await vi.advanceTimersByTimeAsync(0);
  const reply = message("last_reply", "conv_a", {
    replyTo: messages.conv_a![0]!.id, status: "streaming", blocks: [{ type: "text", text: "Final answer" }],
  });
  messages.conv_a!.push(reply);
  await vi.advanceTimersByTimeAsync(1200);
  await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
  reply.version++;
  reply.status = "complete";
  await vi.advanceTimersByTimeAsync(1);
  expect(await started).toMatchObject({
    status: "completed",
    nodeStates: { a: { status: "completed", outputExcerpt: "Final answer" } },
  });
});

it.each(["matching input", "different input"] as const)("checks the owning Host when an App node goes quiet (%s)", async ownership => {
  const { workflow, messages, host, send, start } = fixture("manual");
  workflow.nodes = workflow.nodes.slice(0, 1);
  workflow.edges = [];
  host.connection.http.mockImplementation(async path => {
    const url = new URL(path, "http://fixture");
    const currentInput = ownership === "matching input" ? messages.conv_a![0]!.clientMsgId : "other_input";
    return { state: url.pathname === "/api/teamworks/input-status"
      && url.searchParams.get("conversationId") === "conv_a" && url.searchParams.get("botId") === "bot_a"
      && url.searchParams.get("clientMsgId") === currentInput ? "running" : "inactive" };
  });
  const started = start("Render the video");
  await vi.advanceTimersByTimeAsync(0);
  const quietWindow = 15 * 60_000;
  await vi.advanceTimersByTimeAsync(quietWindow - 1);
  expect(host.connection.http).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(host.connection.http).toHaveBeenCalledTimes(1);
  if (ownership === "different input") {
    expect((await started).nodeStates.a?.error).toBe("node_reply_timeout");
    return;
  }
  await vi.advanceTimersByTimeAsync(quietWindow * 9);
  expect(host.connection.http).toHaveBeenCalledTimes(10);
  messages.conv_a!.push(message("video_done", "conv_a", { replyTo: messages.conv_a![0]!.id }));
  await vi.advanceTimersByTimeAsync(1200);
  expect((await started).nodeStates.a).toMatchObject({ status: "completed", outputExcerpt: "video_done" });
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps the same queued App input when a status read briefly loses its connection", async () => {
  const { workflow, host, messages, start, send } = fixture("manual");
  workflow.nodes = workflow.nodes.slice(0, 1);
  workflow.edges = [];
  host.connection.http.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce({ state: "queued" });
  const started = start("Render the video");
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(host.connection.http).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(host.connection.http).toHaveBeenCalledTimes(2);
  messages.conv_a!.push(message("video_done", "conv_a", { replyTo: messages.conv_a![0]!.id }));
  await vi.advanceTimersByTimeAsync(1200);
  expect((await started).status).toBe("completed");
  expect(send).toHaveBeenCalledTimes(1);
});

it("accepts the final reply that reaches the App during the deadline probe", async () => {
  const { workflow, messages, host, start } = fixture("manual");
  workflow.nodes = workflow.nodes.slice(0, 1);
  workflow.edges = [];
  const probe = deferred<{ state: string }>();
  host.connection.http.mockReturnValue(probe.promise);
  const started = start("Render the video");
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(host.connection.http).toHaveBeenCalledTimes(1);
  messages.conv_a!.push(message("video_done", "conv_a", { replyTo: messages.conv_a![0]!.id }));
  probe.resolve({ state: "inactive" });
  await vi.advanceTimersByTimeAsync(0);
  expect((await started).nodeStates.a).toMatchObject({ status: "completed", outputExcerpt: "video_done" });
});

it.each([true, false])("keeps an expired approval blocked only when its input is still active (%s)", async active => {
  const { orchestrator, workflow, messages, host, callbacks, start } = fixture("manual");
  workflow.nodes = workflow.nodes.slice(0, 1);
  workflow.edges = [];
  host.connection.http.mockResolvedValue({ state: active ? "running" : "inactive" });
  const started = start("Render the video");
  await vi.advanceTimersByTimeAsync(0);
  messages.conv_a!.push(message("permission", "conv_a", {
    replyTo: messages.conv_a![0]!.id,
    blocks: [{ type: "card", elements: [{ type: "button", actionId: "approve", text: "Allow once",
      value: { cctb_lark: "approval", requestId: "render_permission", decision: "allow_once" } }] }],
  }));
  await vi.advanceTimersByTimeAsync(16 * 60_000);
  expect(host.connection.http).toHaveBeenCalledTimes(1);
  if (active) {
    expect(callbacks.onRunUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
      nodeStates: expect.objectContaining({ a: expect.objectContaining({ status: "blocked" }) }),
    }));
    orchestrator.stop();
    expect((await started).status).toBe("stopped");
  } else {
    expect((await started).nodeStates.a?.error).toBe("node_reply_timeout");
  }
});

it.each(["before", "during", "stalled"] as const)("settles the deadline with a slow cache read (%s)", async timing => {
  const { workflow, messages, start, callbacks, send } = fixture("manual");
  workflow.nodes = workflow.nodes.slice(0, 1);
  workflow.edges = [];
  const cache = callbacks.getHosts()[0]!.connection!.cache;
  const read = cache.messages.bind(cache);
  let slow = false;
  vi.spyOn(cache, "messages").mockImplementation(async id => {
    const snapshot = structuredClone(await read(id));
    if (slow) {
      if (timing === "stalled") return new Promise<Message[]>(() => {});
      await new Promise(resolve => setTimeout(resolve, 1600));
    }
    return snapshot;
  });
  const started = start("initial task");
  await vi.advanceTimersByTimeAsync(0);
  const reply = message("slow_reply", "conv_a", { replyTo: messages.conv_a![0]!.id, status: "streaming" });
  messages.conv_a!.push(reply);
  await vi.advanceTimersByTimeAsync(1200);
  await vi.advanceTimersByTimeAsync(15 * 60_000 - 2400);
  slow = true;
  if (timing === "during") await vi.advanceTimersByTimeAsync(1400);
  reply.status = "complete";
  reply.version++;
  await vi.advanceTimersByTimeAsync(timing === "stalled" ? 20_000 : 6000);
  const node = (await started).nodeStates.a;
  if (timing === "stalled") expect(node?.error).toBe("node_reply_timeout");
  else expect(node?.status).toBe("completed");
  expect(send).toHaveBeenCalledTimes(1);
});

it("does not resend the timed-out turn while it is active and admits one retry after terminal evidence", async () => {
  const { orchestrator, workflow, messages, send, callbacks, start } = fixture("manual");
  const started = start("initial task");
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(1);
  const original = messages.conv_a![0]!;
  const reply = message("prior_reply", "conv_a", { replyTo: original.id, status: "streaming" });
  messages.conv_a!.push(reply);
  const finished = vi.fn();
  void started.then(finished);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  reply.version++;
  reply.blocks = [{ type: "text", text: "New progress" }];
  await vi.advanceTimersByTimeAsync(1200);
  for (let minute = 0; minute < 14; minute++) {
    reply.version++;
    reply.createdAt = Date.now();
    const otherTurn = input(`other_${minute}`, `outside_${minute}`);
    messages.conv_a!.push(otherTurn,
      message(`wrong_input_${minute}`, "conv_a", { replyTo: otherTurn.id }),
      message(`wrong_bot_${minute}`, "conv_a", { authorId: "other_bot", replyTo: original.id }));
    await vi.advanceTimersByTimeAsync(60_000);
  }
  await vi.advanceTimersByTimeAsync(60_000 - 1);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const run = await started;
  expect(run.nodeStates.a?.error).toBe("node_reply_timeout");
  const receipt = deferred<TeamworkRun | undefined>();
  const admit = vi.fn(() => receipt.promise);
  const retry = () => orchestrator.retryNode({ workflow, run, nodeId: "a", callbacks, admit });
  const rejected = expect(retry()).rejects.toThrow("teamwork_previous_turn_unconfirmed");
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(1);
  await rejected;
  expect(admit).not.toHaveBeenCalled();
  reply.status = "complete";
  const first = retry();
  const second = retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(admit).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  receipt.resolve({ ...run, status: "running", snapshotSequence: 1, finishedAt: undefined });
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(2);
  orchestrator.stop();
  await Promise.all([first, second]);
});


it("settles parallel App nodes on stop and discards a late result after a new run starts", async () => {
  const { orchestrator, workflow, callbacks, start } = fixture("manual");
  const [a, b] = workflow.nodes;
  workflow.nodes.push({ ...b!, id: "c", conversationId: "conv_c" }, { ...b!, id: "join", conversationId: "conv_join" });
  for (const [fromNodeId, toNodeId] of [["a", "c"], ["b", "join"], ["c", "join"]]) {
    workflow.edges.push({ ...workflow.edges[0]!, id: `${fromNodeId}${toNodeId}`, fromNodeId: fromNodeId!, toNodeId: toNodeId! });
  }
  const late = deferred<{ output: string; artifacts: [] }>();
  const execute = vi.spyOn(orchestrator as unknown as {
    executeNodeTurn(input: { node: { id: string }; run: TeamworkRun }): Promise<{ output: string; artifacts: [] }>;
  }, "executeNodeTurn").mockImplementation(async ({ node, run }) => {
    if (run.goal === "First" && node.id === "b") return late.promise;
    return { output: `${run.goal}: Output from ${node.id}`, artifacts: [] };
  });

  const first = start("First");
  await vi.advanceTimersByTimeAsync(0);
  expect(orchestrator.currentRun?.nodeStates.c?.status).toBe("completed");
  expect(orchestrator.currentRun?.nodeStates.b?.status).toBe("running");
  orchestrator.stop();
  const stopped = structuredClone(orchestrator.currentRun);
  const second = await start("Second");
  expect(second.status).toBe("completed");
  late.resolve({ output: "Obsolete result", artifacts: [] });
  expect(await first).toEqual(stopped);
  expect(stopped).toMatchObject({
    status: "stopped",
    nodeStates: {
      a: { status: "completed" }, b: { status: "idle", error: "teamwork_stopped" },
      c: { status: "completed", fullOutput: "First: Output from c" }, join: { status: "idle" },
    },
    edgeStates: { ab: { status: "idle", error: "teamwork_stopped" }, ac: { status: "completed" } },
  });
  expect(second.id).not.toBe(stopped?.id);
  expect(orchestrator.currentRun).toEqual(second);
  expect(execute.mock.calls.filter(([input]) => input.run.goal === "First").map(([input]) => input.node.id)).toEqual([a!.id, "b", "c"]);
  expect(vi.mocked(callbacks.onRunUpdate).mock.calls.at(-1)?.[0].id).toBe(second.id);
});

function questionCardMessage(
  id: string,
  conversationId: string,
  replyTo: string,
  botId: string,
  title: string,
  questions: Array<{ header: string; question: string; options: Array<{ label: string; description?: string }> }>,
): Message {
  return message(id, conversationId, {
    authorId: botId,
    replyTo,
    blocks: [{
      type: "card",
      title,
      elements: [{
        type: "form",
        name: "askq_form",
        extra: {
          tarocub_questions: {
            version: 1,
            requestId: `req_${id}`,
            questions: questions.map(q => ({
              ...q,
              multiSelect: false,
              required: true,
              allowFreeText: true,
            })),
          },
        },
        children: [{
          type: "button",
          name: "askq_submit",
          text: "Submit",
          actionId: `act_${id}`,
          extra: { form_action_type: "submit" },
        }],
      }],
    }],
  });
}

it.each(["auto_resolve", "upstream_resolve"] as const)(
  "pauses side-effect confirmation cards in the App runner under %s without submitting or consulting upstream",
  async (questionPolicy) => {
    const { orchestrator, workflow, messages, send, start } = fixture("manual");
    workflow.questionPolicy = questionPolicy;
    const running = start("Produce and publish");
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const inputA = messages.conv_a![0]!;
      messages.conv_a!.push(message("reply_a", "conv_a", { authorId: "bot_a", replyTo: inputA.id }));

      await vi.advanceTimersByTimeAsync(1_500);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      const inputB = messages.conv_b![0]!;
      messages.conv_b!.push(questionCardMessage(
        "confirm_pub",
        "conv_b",
        inputB.id,
        "bot_b",
        "发布确认",
        [{
          header: "发布确认",
          question: "是否立即发布到小红书？",
          options: [{ label: "确认发布（推荐）" }, { label: "先不发" }],
        }],
      ));

      await vi.advanceTimersByTimeAsync(2_500);
      expect(orchestrator.currentRun?.nodeStates.b).toMatchObject({
        status: "blocked",
        pendingApproval: { messageId: "confirm_pub", title: "发布确认" },
      });
      // Must neither auto-submit interaction.submit nor consult upstream node A.
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls.some(([frame]) => (frame as { type?: string }).type === "interaction.submit")).toBe(false);
    } finally {
      orchestrator.stop();
      await running;
    }
  },
);

it("still auto-resolves routine choice cards in the App runner under auto_resolve", async () => {
  const { orchestrator, workflow, messages, send, start } = fixture("manual");
  workflow.questionPolicy = "auto_resolve";
  const running = start("Choose backend");
  try {
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const inputA = messages.conv_a![0]!;
    messages.conv_a!.push(questionCardMessage(
      "routine_q",
      "conv_a",
      inputA.id,
      "bot_a",
      "Storage",
      [{
        header: "Storage",
        question: "Which persistence backend should we use?",
        options: [{ label: "In-memory only" }, { label: "SQLite (Recommended)" }],
      }],
    ));

    await vi.advanceTimersByTimeAsync(1_500);
    await vi.waitFor(() => expect(
      send.mock.calls.some(([frame]) => (frame as { type?: string }).type === "interaction.submit"),
    ).toBe(true));
    const submitCall = send.mock.calls.find(([frame]) => (frame as { type?: string }).type === "interaction.submit")![0] as unknown as {
      messageId: string;
      values: Record<string, unknown>;
    };
    expect(submitCall).toMatchObject({ messageId: "routine_q", values: { q0: "1" } });
    expect(orchestrator.currentRun?.resolvedQuestions).toHaveLength(1);
    expect(orchestrator.currentRun?.resolvedQuestions[0]!.chosenAnswer).toBe("SQLite (Recommended)");
  } finally {
    orchestrator.stop();
    await running;
  }
});

it("pauses Codex MCP consent cards under upstream_resolve without consulting upstream or submitting", async () => {
  const { orchestrator, workflow, messages, send, start } = fixture("manual");
  workflow.questionPolicy = "upstream_resolve";
  const running = start("Send customer summary");
  try {
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const inputA = messages.conv_a![0]!;
    messages.conv_a!.push(message("reply_a", "conv_a", { authorId: "bot_a", replyTo: inputA.id }));

    await vi.advanceTimersByTimeAsync(1_500);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    const inputB = messages.conv_b![0]!;
    messages.conv_b!.push(questionCardMessage(
      "mcp_consent",
      "conv_b",
      inputB.id,
      "bot_b",
      "Gmail · 确认",
      [{
        header: "Gmail · 确认",
        question: "是否允许调用工具？\n\nMCP 服务: gmail\n\n工具: send_email",
        options: [{ label: "允许本次" }, { label: "本会话允许" }, { label: "始终允许" }, { label: "拒绝" }],
      }],
    ));

    await vi.advanceTimersByTimeAsync(2_500);
    expect(orchestrator.currentRun?.nodeStates.b).toMatchObject({
      status: "blocked",
      pendingApproval: { messageId: "mcp_consent", title: "Gmail · 确认" },
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.some(([frame]) => (frame as { type?: string }).type === "interaction.submit")).toBe(false);
  } finally {
    orchestrator.stop();
    await running;
  }
});

it.each([
  ["header", "H".repeat(260), "Short title"],
  ["title", "   ", "T".repeat(260)],
] as const)("clamps pausedQuestionApproval.title to schema-valid <=200 chars for overlong %s", async (_source, header, title) => {
  const { orchestrator, workflow, messages, send, start } = fixture("manual");
  workflow.questionPolicy = "pause_branch";
  const running = start("Review long header");
  try {
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const inputA = messages.conv_a![0]!;
    messages.conv_a!.push(questionCardMessage(
      "long_q",
      "conv_a",
      inputA.id,
      "bot_a",
      title,
      [{
        header,
        question: "Q".repeat(450),
        options: [{ label: "Continue" }, { label: "Cancel" }],
      }],
    ));

    await vi.advanceTimersByTimeAsync(2_500);
    const approval = orchestrator.currentRun?.nodeStates.a?.pendingApproval;
    expect(approval).toBeDefined();
    expect(approval!.title!.length).toBeLessThanOrEqual(180);
    expect(approval!.title!.length).toBeGreaterThan(0);
    expect(approval!.detail!.length).toBeLessThanOrEqual(320);
    expect(() => teamworkPendingApprovalSchema.parse(approval)).not.toThrow();
    expect(() => teamworkRunSchema.parse(orchestrator.currentRun)).not.toThrow();
  } finally {
    orchestrator.stop();
    await running;
  }
});

it.each(["pause_branch", "auto_resolve"] as const)(
  "waits for the Bot's resumed final reply after an owner submits a paused question card (%s)",
  async (questionPolicy) => {
    const { orchestrator, workflow, messages, send, start } = fixture("manual");
    workflow.questionPolicy = questionPolicy;
    workflow.nodes = [workflow.nodes[0]!];
    workflow.edges = [];
    const running = start("Confirm before proceeding");
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const inputA = messages.conv_a![0]!;
      const qMsg = questionCardMessage(
        `paused_q_${questionPolicy}`,
        "conv_a",
        inputA.id,
        "bot_a",
        "发布确认",
        [{
          header: "发布确认",
          question: "是否立即发布到公开渠道？",
          options: [{ label: "确认发布 (Recommended)" }, { label: "先不发" }],
        }],
      );
      messages.conv_a!.push(qMsg);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(orchestrator.currentRun?.nodeStates.a).toMatchObject({
        status: "blocked",
        pendingApproval: { messageId: qMsg.id },
      });

      // Owner submits -> Core flips card in place to "✅ 已提交" while Bot is still generating.
      qMsg.version = 2;
      qMsg.status = "complete";
      qMsg.blocks = [{
        type: "card",
        title: "✅ 已提交",
        summary: "已提交",
        elements: [{ type: "markdown", text: "**发布确认**: 先不发\n答案已收到，无需重复提交。" }],
      }];
      await vi.advanceTimersByTimeAsync(2_500);
      expect(orchestrator.currentRun?.status).toBe("running");
      expect(orchestrator.currentRun?.nodeStates.a?.status).toBe("running");
      expect(orchestrator.currentRun?.nodeStates.a?.pendingApproval).toBeUndefined();

      // A reply on the original input alone is insufficient. The Host binds
      // the final continuation to the action that answered this exact card.
      const state = initialCoreRunState("test", "private");
      state.status = "done";
      state.nativeRun = createRunRecord();
      state.nativeRun.phase = "done";
      state.nativeRun.endedAt = Date.now();
      state.blocks = [{ kind: "text", content: "PUBLISH_DECISION=先不发", streaming: false }];
      const resumed = nativeReplyCard(state);
      resumed.extra = { ...resumed.extra, teamworkConfirmedBy: [qMsg.id] };
      messages.conv_a!.push(message("resumed_reply", "conv_a", {
        replyTo: inputA.id,
        blocks: [resumed],
      }));
      await vi.advanceTimersByTimeAsync(1_500);
      const done = await running;
      expect(done.status).toBe("completed");
      expect(done.resolvedQuestions).toEqual([]);
      expect(done.nodeStates.a).toMatchObject({
        status: "completed",
        lastMessageId: "resumed_reply",
        fullOutput: "PUBLISH_DECISION=先不发",
      });
    } finally {
      orchestrator.stop();
      await running.catch(() => undefined);
    }
  },
);

it("does not complete prematurely when an owner-answered question or approval card flips in place before the Bot replies", async () => {
  const { orchestrator, workflow, messages, send, start } = fixture("manual");
  workflow.questionPolicy = "pause_branch";
  workflow.nodes = [workflow.nodes[0]!];
  workflow.edges = [];
  const running = start("Confirm environment");
  try {
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const inputA = messages.conv_a![0]!;

    // 1. Bot emits an AskUserQuestion card and pauses the node.
    const qMsg: Message = message("ask_env", "conv_a", {
      authorId: "bot_a",
      replyTo: inputA.id,
      blocks: [{
        type: "card",
        title: "选择环境",
        elements: [{
          type: "form",
          name: "askq_form",
          extra: {
            tarocub_questions: {
              version: 1,
              requestId: "req_env",
              questions: [{
                header: "Target Env",
                question: "Pick Staging or Production",
                multiSelect: false,
                required: true,
                allowFreeText: true,
                options: [{ label: "Staging" }, { label: "Production" }],
              }],
            },
          },
          children: [{
            type: "button",
            name: "askq_submit",
            text: "提交",
            actionId: "act_env",
            extra: { form_action_type: "submit" },
          }],
        }],
      }],
    });
    messages.conv_a!.push(qMsg);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(orchestrator.currentRun?.nodeStates.a).toMatchObject({
      status: "blocked",
      pendingApproval: { messageId: "ask_env" },
    });

    // 2. Owner answers inline -> Core flips ask_env in place to "✅ 已提交" while Bot is still generating.
    qMsg.version = 2;
    qMsg.status = "complete";
    qMsg.blocks = [{
      type: "card",
      title: "✅ 已提交",
      summary: "已提交",
      elements: [{ type: "markdown", text: "**Target Env**: Staging\n答案已收到，无需重复提交。" }],
    }];
    await vi.advanceTimersByTimeAsync(2_500);
    expect(orchestrator.currentRun?.status).toBe("running");
    expect(orchestrator.currentRun?.nodeStates.a?.status).toBe("running");
    expect(orchestrator.currentRun?.nodeStates.a?.pendingApproval).toBeUndefined();

    // 3. Bot requests a tool approval card, owner approves -> card flips in place before final reply.
    const apprMsg: Message = message("appr_tool", "conv_a", {
      authorId: "bot_a",
      replyTo: inputA.id,
      blocks: [{
        type: "card",
        summary: "请求审批：Bash",
        elements: [
          { type: "markdown", text: "**请求审批**\nBash" },
          {
            type: "button",
            text: "允许本次",
            actionId: "act_allow",
            style: "primary",
            value: { cctb_lark: "approval", requestId: "req_appr_1", decision: "allow_once" },
          },
        ],
      }],
    });
    messages.conv_a!.push(apprMsg);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(orchestrator.currentRun?.nodeStates.a).toMatchObject({
      status: "blocked",
      pendingApproval: { messageId: "appr_tool" },
    });

    apprMsg.version = 2;
    apprMsg.status = "complete";
    apprMsg.blocks = [{
      type: "card",
      summary: "已允许 — Bash",
      elements: [{ type: "markdown", text: "**请求审批**\nBash" }, { type: "markdown", text: "已允许" }],
    }];
    await vi.advanceTimersByTimeAsync(2_500);
    expect(orchestrator.currentRun?.status).toBe("running");
    expect(orchestrator.currentRun?.nodeStates.a?.status).toBe("running");

    // 4. Bot finally posts its resumed output -> node completes with CONFIRMED_ENV=Staging!
    messages.conv_a!.push(message("final_env", "conv_a", {
      authorId: "bot_a",
      replyTo: inputA.id,
      blocks: [{ type: "text", text: "CONFIRMED_ENV=Staging" }],
    }));
    await vi.advanceTimersByTimeAsync(1_500);
    const done = await running;
    expect(done.status).toBe("completed");
    expect(done.nodeStates.a).toMatchObject({
      status: "completed",
      lastMessageId: "final_env",
      fullOutput: "CONFIRMED_ENV=Staging",
    });
  } finally {
    orchestrator.stop();
    await running.catch(() => undefined);
  }
});


it.each(["manual", "watch"] as const)("hands off only the answer to a marked choice in %s mode", async mode => {
  const { orchestrator, messages, send, start } = fixture(mode);
  const running = start(mode === "manual" ? "Prepare an example" : "");
  try {
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "watch") messages.conv_a!.push(input("watched", "ordinary"));
    const original = messages.conv_a![0]!.id;
    const pending = message("confirmation", "conv_a", {
      replyTo: original,
      blocks: [{ type: "card", title: "[本人确认] Publish?", elements: [
        { type: "button", text: "Wait", actionId: "wait",
          value: { cctb_lark: "choice", conversationKey: "example", label: "Wait" } },
      ] }],
    });
    messages.conv_a!.push(pending, message("draft", "conv_a", {
      replyTo: original, blocks: [{ type: "text", text: "PRE_CONFIRMATION_DRAFT" },
        { type: "file", attachmentId: "old_attachment", mime: "text/plain", name: "draft.txt", size: 4 }],
    }));
    await vi.advanceTimersByTimeAsync(2_600);
    expect(orchestrator.currentRun?.nodeStates.a).toMatchObject({ status: "blocked", pendingApproval: { messageId: pending.id } });
    const downstream = () => send.mock.calls.filter(([frame]) => frame.conversationId === "conv_b");
    expect(downstream()).toHaveLength(0);

    pending.blocks = [{ type: "card", title: "✅ Choice received", summary: "Choice received", elements: [] }];
    pending.version++;
    await vi.advanceTimersByTimeAsync(2_600);
    expect(downstream()).toHaveLength(0);

    messages.conv_a!.push(message("unrelated", "conv_a", { replyTo: original }));
    await vi.advanceTimersByTimeAsync(2_600);
    expect(downstream()).toHaveLength(0);

    const state = initialCoreRunState("test", "private");
    state.status = "done";
    state.nativeRun = createRunRecord();
    state.nativeRun.phase = "done";
    state.nativeRun.endedAt = Date.now();
    state.blocks = [{ kind: "text", content: "OWNER_CHOSE_WAIT", streaming: false }];
    const reply = nativeReplyCard(state);
    reply.extra = { ...reply.extra, teamworkConfirmedBy: [pending.id] };
    messages.conv_a!.push(message("answer", "conv_a", { replyTo: pending.id, blocks: [reply] }));
    await vi.advanceTimersByTimeAsync(5_200);
    expect(downstream()).toHaveLength(1);
    expect(downstream()[0]![0]).toMatchObject({ text: expect.stringContaining("OWNER_CHOSE_WAIT"), attachments: [] });
    expect(downstream()[0]![0].text).not.toMatch(/PRE_CONFIRMATION_DRAFT|unrelated/);
  } finally {
    orchestrator.stop();
    await running;
  }
});
