import { afterEach, expect, it, vi } from "vitest";
import type { Block, Message } from "../../src/client-protocol/index.js";
import { teamworkWorkflowConfigSchema, type TeamworkRun } from "../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../src/AdhdBoard.js";
import type { HubConnection } from "../src/connection.js";
import { uploadFile } from "../src/files.js";
import { TeamworkOrchestrator, type TeamworkOrchestratorCallbacks } from "../src/teamwork/orchestrator.js";

vi.mock("../src/files.js", () => ({ uploadFile: vi.fn() }));
vi.mock("../src/teamwork/permissions.js", () => ({
  checkTeamworkCrossHostPermissions: async () => [{ status: "allowed" }],
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(uploadFile).mockReset();
});

const fileBlock = (index: number, size = 1): Block => ({
  type: "file", attachmentId: "file_" + index, name: "file-" + index + ".txt", mime: "text/plain", size,
});

function fixture(options: { sameConversation?: boolean; remote?: boolean; disconnectSource?: boolean } = {}) {
  vi.useFakeTimers();
  const messages: Record<string, Message[]> = { source: [], target: [] };
  const targetConversation = options.sameConversation ? "source" : "target";
  const endpoint = (key: string) => {
    const calls = vi.fn(async (frame: { conversationId: string; clientMsgId: string; mentions: string[]; attachments: string[] }) => {
      messages[frame.conversationId]!.push({
        id: "input_" + frame.clientMsgId, authorId: "owner", authorType: "user", status: "complete", version: 1,
        conversationId: frame.conversationId, clientMsgId: frame.clientMsgId, blocks: [], createdAt: Date.now(),
      });
    });
    const state = { status: "online" };
    const file = vi.fn();
    const http = vi.fn(async (_route: string): Promise<unknown> => ({}));
    const connection = { state, send: calls, file, http, subscribe: () => () => undefined,
      cache: { messages: async (id: string) => [...messages[id]!] },
    } as unknown as HubConnection;
    const host: AdhdHost = {
      host: { id: key, publicKey: key, name: "Host " + key, state: "ready", deviceId: "device",
        databaseName: "db_" + key, registrationId: "registration_" + key, createdAt: 1 },
      connection,
    };
    return { host, state, calls, file, http };
  };
  const source = endpoint("host_a");
  const target = options.remote ? endpoint("host_b") : source;
  const common = { kind: "conversation", x: 0, y: 0, hostName: "Host", botName: "Bot" };
  const workflow = teamworkWorkflowConfigSchema.parse({
    name: "Attachment handoff",
    nodes: [
      { ...common, id: "a", hostId: "host_a", hostPublicKey: "host_a", botId: "bot_a", conversationId: "source" },
      { ...common, id: "b", hostId: target.host.host.id, hostPublicKey: target.host.host.publicKey, botId: "bot_b", conversationId: targetConversation },
    ],
    edges: [{ id: "handoff", fromNodeId: "a", toNodeId: "b" }],
  });
  const orchestrator = new TeamworkOrchestrator();
  const callbacks: TeamworkOrchestratorCallbacks = {
    getHosts: () => options.remote ? [source.host, target.host] : [source.host],
    onNodeConversationBound: vi.fn(),
    onRunUpdate: run => {
      if (options.disconnectSource && run.nodeStates.a?.status === "completed") source.state.status = "offline";
    },
  };
  const start = () => orchestrator.start({ workflowId: "workflow", workflow, goal: "Use the files", callbacks });
  function reply(conversationId: string, bot: "bot_a" | "bot_b", blocks: Block[]) {
    const conversation = messages[conversationId]!;
    const input = [...conversation].reverse().find(message => message.authorType === "user")!;
    conversation.push({
      id: "reply_" + bot, authorId: bot, authorType: "bot", conversationId, replyTo: input.id,
      status: "complete", version: 1, blocks, createdAt: Date.now(),
    });
  }
  return { start, reply, source, target, targetConversation, orchestrator, workflow, messages, callbacks };
}

it.each([
  ["source offline", "来源主机离线"],
  ["download failure", "附件下载失败"],
  ["upload failure after a successful copy", "附件上传失败"],
  ["zero-length copy", "上传接口不支持复制空文件"],
  ["over the message limit", "最多"],
  ["over the signed handoff limit", "最多"],
] as const)("fails the target before it receives incomplete input for %s", async (scenario, error) => {
  const remote = scenario === "source offline" || scenario === "over the signed handoff limit";
  const f = fixture({ remote, disconnectSource: scenario === "source offline" });
  const release = vi.fn(async () => {});
  f.source.file.mockResolvedValue({ blob: new Blob(["x"]), dispose: release });
  vi.mocked(uploadFile).mockResolvedValue("copied_first");
  if (scenario === "download failure") f.source.file.mockRejectedValueOnce(new Error("read fixture"));
  if (scenario === "upload failure after a successful copy") {
    vi.mocked(uploadFile).mockResolvedValueOnce("copied_first").mockRejectedValueOnce(new Error("write fixture"));
  }
  if (scenario === "zero-length copy") f.source.file.mockResolvedValueOnce({ blob: new Blob(), dispose: release });

  const run = f.start();
  await vi.advanceTimersByTimeAsync(0);
  const count = scenario === "over the message limit" ? 65 : scenario === "over the signed handoff limit" ? 17 : 2;
  const blocks = Array.from({ length: count }, (_, i) => fileBlock(i, scenario === "zero-length copy" && i === 0 ? 0 : 1));
  f.reply("source", "bot_a", [{ type: "text", text: "Review these files" }, ...blocks]);
  await vi.advanceTimersByTimeAsync(1200);
  if (scenario === "upload failure after a successful copy") expect(release).toHaveBeenCalledTimes(2);
  expect(f.target.calls.mock.calls.filter(([frame]) => frame.mentions.includes("bot_b"))).toEqual([]);
  expect(f.target.http).not.toHaveBeenCalled();
  await expect(run).resolves.toMatchObject({ status: "failed", nodeStates: { b: { error: expect.stringContaining(error) } } });
});

it("copies every attachment within the message limit even if a successful copy's cleanup fails", async () => {
  const f = fixture();
  const dispose = vi.fn(async () => { throw new Error("cleanup fixture"); });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  f.source.file.mockResolvedValue({ blob: new Blob(["x"]), dispose });
  vi.mocked(uploadFile).mockImplementation(async (_connection, _target, file) => file.name.replace(".txt", ""));
  const run = f.start();
  await vi.advanceTimersByTimeAsync(0);
  const blocks = Array.from({ length: 9 }, (_, i) => fileBlock(i));
  f.reply("source", "bot_a", blocks);
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.target.calls.mock.lastCall?.[0].attachments).toEqual(Array.from({ length: 9 }, (_, i) => "file-" + i));
  expect(dispose).toHaveBeenCalledTimes(9);
  f.reply(f.targetConversation, "bot_b", [{ type: "text", text: "Reviewed" }]);
  await vi.advanceTimersByTimeAsync(1200);
  await expect(run).resolves.toMatchObject({ status: "completed" });
});

it("reuses an existing zero-length attachment in its own conversation", async () => {
  const f = fixture({ sameConversation: true });
  const run = f.start();
  await vi.advanceTimersByTimeAsync(0);
  f.reply("source", "bot_a", [fileBlock(0, 0)]);
  await vi.advanceTimersByTimeAsync(1200);
  expect(f.target.calls.mock.lastCall?.[0].attachments).toEqual(["file_0"]);
  expect(f.source.file).not.toHaveBeenCalled();
  expect(uploadFile).not.toHaveBeenCalled();
  f.reply("source", "bot_b", [{ type: "text", text: "Read" }]);
  await vi.advanceTimersByTimeAsync(1200);
  await expect(run).resolves.toMatchObject({ status: "completed" });
});


it.each(["available", "Host history only", "Host history on legacy WebKit", "unavailable"] as const)(
  "retries an all-input join when the completed sibling's attachment reply is %s",
  async siblingState => {
    const legacyWebKit = siblingState === "Host history on legacy WebKit";
    const usesHostHistory = siblingState === "Host history only" || legacyWebKit;
    if (legacyWebKit) {
      vi.stubGlobal("AbortSignal", new Proxy(AbortSignal, {
        get(target, property, receiver) {
          if (property === "any" || property === "timeout") return undefined;
          return Reflect.get(target, property, receiver);
        },
      }));
    }
    const f = fixture();
    f.workflow.nodes.push({ ...f.workflow.nodes[0]!, id: "sibling", botId: "bot_sibling", conversationId: "sibling" });
    f.workflow.edges.push({ ...f.workflow.edges[0]!, id: "sibling_join", fromNodeId: "sibling" });
    const siblingReply = {
      authorId: "bot_sibling", authorType: "bot" as const, conversationId: "sibling", replyTo: "previous_input",
      status: "complete" as const, version: 1, createdAt: Date.now(),
    };
    const siblingInput: Message = {
      ...siblingReply, id: "previous_input", authorType: "user", authorId: "owner", replyTo: undefined, blocks: [],
    };
    const firstReply = { ...siblingReply, id: "sibling_first", blocks: [fileBlock(1)] };
    const finalReply = { ...siblingReply, id: "sibling_final", blocks: [fileBlock(2)] };
    const unrelated = { ...siblingReply, id: "unrelated_reply", replyTo: "unrelated_input", blocks: [fileBlock(3)] };
    f.messages.sibling = siblingState === "available" ? [siblingInput, firstReply, finalReply, unrelated] : [];
    if (usesHostHistory) {
      f.source.http.mockImplementation(async (route: string) => route.endsWith("?before=sibling_final")
        ? { messages: [firstReply, siblingInput] }
        : { messages: [unrelated, finalReply], nextBefore: "sibling_final" });
    }
    const run: TeamworkRun = {
      id: "retry_run", workflowId: "workflow", goal: "Join all three files", triggerMode: "manual",
      questionPolicy: "auto_resolve", status: "failed", startedAt: 1, finishedAt: 2, snapshotSequence: 7,
      nodeStates: {
        a: { status: "failed", roundsCompleted: 0 },
        b: { status: "idle", roundsCompleted: 0 },
        sibling: { status: "completed", roundsCompleted: 1, lastMessageId: "sibling_final", fullOutput: "" },
      },
      edgeStates: {
        handoff: { status: "idle", transfers: 0 },
        sibling_join: { status: "idle", transfers: 0 },
      },
      resolvedQuestions: [],
    };
    f.source.file.mockResolvedValue({ blob: new Blob(["x"]), dispose: async () => {} });
    vi.mocked(uploadFile).mockImplementation(async (_connection, _target, file) => file.name.replace(".txt", ""));
    const retry = f.orchestrator.retryNode({ workflow: f.workflow, run, nodeId: "a", callbacks: f.callbacks });
    // The fake timers may settle the retry before the downstream assertions.
    void retry.catch(() => undefined);
    const rejected = siblingState === "unavailable"
      ? expect(retry).rejects.toThrow("teamwork_retry_source_reply_unavailable") : undefined;
    await vi.advanceTimersByTimeAsync(0);
    f.reply("source", "bot_a", [fileBlock(0)]);
    await vi.advanceTimersByTimeAsync(1200);
    let completion = retry;
    if (rejected) {
      await rejected;
      expect(f.target.calls.mock.calls.filter(([frame]) => frame.mentions.includes("bot_b"))).toEqual([]);
      expect(run.status).toBe("failed");
      expect(run.nodeStates.b).toMatchObject({ status: "failed", error: "teamwork_retry_source_reply_unavailable" });
      f.messages.sibling!.push(siblingInput, firstReply, finalReply, unrelated);
      completion = f.orchestrator.retryNode({ workflow: f.workflow, run, nodeId: "b", callbacks: f.callbacks });
      await vi.advanceTimersByTimeAsync(0);
    }
    if (usesHostHistory) {
      expect(f.source.http.mock.calls.map(([route]) => route)).toEqual([
        "/api/conversations/sibling/messages", "/api/conversations/sibling/messages?before=sibling_final",
      ]);
    }
    const joinInput = f.target.calls.mock.lastCall?.[0];
    expect(joinInput?.mentions).toEqual(["bot_b"]);
    expect(joinInput?.attachments).toEqual(["file-0", "file-1", "file-2"]);
    f.reply(f.targetConversation, "bot_b", [{ type: "text", text: "All files received" }]);
    await vi.advanceTimersByTimeAsync(1200);
    await completion;
    expect(run.status).toBe("completed");
    expect(f.source.calls.mock.calls.filter(([frame]) => frame.mentions.includes("bot_a"))).toHaveLength(1);
    expect(run.nodeStates.sibling?.lastMessageId).toBe("sibling_final");
  },
);
