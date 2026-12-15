import { expect, it, vi } from "vitest";
import { z } from "zod";
import { jsonSchema, type Message } from "../../src/client-protocol/index.js";
import { teamworkWorkflowConfigSchema, type TeamworkRun } from "../../src/client-protocol/teamwork.js";
import { initialCoreRunState, renderCoreRunCard } from "../../src/core/card-renderer.js";
import { withChannelProfile } from "../../src/core/channel-profile.js";
import { createRunRecord } from "../../src/core/run-record.js";
import { translateCard } from "../../src/gateway/card-translator.js";
import { TeamworkOrchestrator, type TeamworkOrchestratorCallbacks } from "../src/teamwork/orchestrator.js";

const ASK = "草稿已经填好：视频已 Ready。点 Post 会用你的账号公开发帖，发之前要你确认。回我一个「发」我就点 Post。";

function fixture(options: { canPause?: boolean; watch?: boolean } = {}) {
  const nodes = ["a", "b"].map(id => ({
    id, kind: "conversation", hostId: "host", hostPublicKey: "pk", hostName: "Host",
    botId: "bot_" + id, botName: id, conversationId: "conv_" + id, x: 0, y: 0,
  }));
  const workflow = teamworkWorkflowConfigSchema.parse({
    name: "Publish then summarize", triggerMode: options.watch ? "watch" : "manual", nodes, edges: [{ id: "ab", fromNodeId: "a", toNodeId: "b" }],
  });
  const messages: Record<string, Message[]> = { conv_a: [], conv_b: [] };
  const listeners = new Set<() => void>();
  let clock = 1_000;
  const push = (message: Message) => {
    messages[message.conversationId]!.push({ ...message, createdAt: clock++ });
    for (const listener of listeners) listener();
  };
  const send = vi.fn(async (payload: { clientMsgId: string; conversationId: string; text: string }) => {
    push(message("user_" + payload.clientMsgId, payload.conversationId, {
      authorType: "user", authorId: "owner", clientMsgId: payload.clientMsgId, blocks: [{ type: "text", text: payload.text }],
    }));
  });
  const host = {
    host: { id: "host", publicKey: "pk" },
    directory: { conversations: [] },
    connection: {
      state: { status: "online" },
      cache: { messages: async (id: string) => [...messages[id]!] },
      http: vi.fn(async () => ({ state: "inactive" })),
      send,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      createConversation: vi.fn(),
    },
  };
  let latest: TeamworkRun | undefined;
  const callbacks: TeamworkOrchestratorCallbacks = {
    getHosts: () => [host] as unknown as ReturnType<TeamworkOrchestratorCallbacks["getHosts"]>,
    onNodeConversationBound: vi.fn(),
    onRunUpdate: run => { latest = run; },
    ...(options.canPause === false ? {} : { canPauseForTextReply: () => true }),
  };
  const orchestrator = new TeamworkOrchestrator();
  const running = orchestrator.start({ workflowId: "workflow", workflow, goal: "Publish the video", callbacks });
  /** Reply as the node's Bot to the latest owner input in its conversation. */
  const reply = async (node: "a" | "b", text: string) => {
    const conversationId = `conv_${node}`;
    const unanswered = () => {
      const latest = messages[conversationId]!.filter(item => item.authorType === "user").at(-1);
      return latest && !messages[conversationId]!.some(item => item.replyTo === latest.id) ? latest : undefined;
    };
    await vi.waitFor(() => expect(unanswered()).toBeDefined(), { timeout: 5_000 });
    const input = unanswered()!;
    const id = `reply_${node}_${messages[conversationId]!.length}`;
    push(message(id, conversationId, { authorId: `bot_${node}`, replyTo: input.id, blocks: [{ type: "text", text }] }));
    return { id, input };
  };
  const touch = () => { for (const listener of listeners) listener(); };
  return { orchestrator, running, messages, send, push, touch, reply, state: () => latest };
}

function message(id: string, conversationId: string, overrides: Partial<Message> = {}): Message {
  return {
    id, conversationId, authorId: "bot_a", authorType: "bot", status: "complete", version: 1,
    createdAt: 0, blocks: [{ type: "text", text: id }], ...overrides,
  };
}

/** A finished native run card whose answer text is `answer`. */
function finishedReplyCard(answer: string) {
  const state = initialCoreRunState("test", "private");
  state.status = "done";
  state.nativeRun = createRunRecord();
  state.nativeRun.phase = "done";
  state.nativeRun.endedAt = Date.now();
  state.blocks = [{ kind: "text", content: answer, streaming: false }];
  const source = withChannelProfile("gateway", () => renderCoreRunCard(state, "en"));
  const { appRun, ...fallback } = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  const card = translateCard(fallback);
  card.extra = { ...card.extra, nativeRun: z.object({ summary: jsonSchema }).parse(appRun).summary };
  return card;
}

function text(message: Message | undefined): string {
  return message?.blocks.map(block => block.type === "text" ? block.text : "").join("") ?? "";
}

it("pauses on a plain-text question and hands the answer after the owner's reply downstream", async () => {
  const f = fixture();
  try {
    const asked = await f.reply("a", ASK);
    await vi.waitFor(() => expect(f.state()?.nodeStates.a).toMatchObject({
      status: "blocked", pendingApproval: { messageId: asked.id, kind: "text_reply" },
    }), { timeout: 5_000 });
    expect(f.messages.conv_b).toHaveLength(0);

    await expect(f.orchestrator.answerTextQuestion("a", { messageId: "stale", text: "发" })).rejects.toThrow("teamwork_text_reply_not_waiting");
    await f.orchestrator.answerTextQuestion("a", { messageId: asked.id, text: "发" });
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: "conv_a", text: "发" }));
    expect(f.state()?.nodeStates.a?.status).toBe("running");

    await f.reply("a", "Posted: the video is public.");
    await f.reply("b", "Summary done");
    const run = await f.running;
    expect(run.status).toBe("completed");
    expect(run.nodeStates.a?.fullOutput).toBe("Posted: the video is public.");
    const handoff = text(f.messages.conv_b!.find(item => item.authorType === "user"));
    expect(handoff).toContain("Posted: the video is public.");
    expect(handoff).not.toContain("回我一个");
  } finally {
    f.orchestrator.stop();
    await f.running.catch(() => undefined);
  }
});

it("uses the current reply as the output when the owner continues without replying", async () => {
  const f = fixture();
  try {
    const asked = await f.reply("a", ASK);
    await vi.waitFor(() => expect(f.state()?.nodeStates.a?.status).toBe("blocked"), { timeout: 5_000 });
    await f.orchestrator.answerTextQuestion("a", { messageId: asked.id });
    await f.reply("b", "Summary done");
    const run = await f.running;
    expect(run.status).toBe("completed");
    expect(text(f.messages.conv_b!.find(item => item.authorType === "user"))).toContain("回我一个「发」");
    expect(f.send.mock.calls.filter(([payload]) => payload.conversationId === "conv_a")).toHaveLength(1);
  } finally {
    f.orchestrator.stop();
    await f.running.catch(() => undefined);
  }
});

it("resumes when the owner replies in the node's own conversation", async () => {
  const f = fixture();
  try {
    await f.reply("a", ASK);
    await vi.waitFor(() => expect(f.state()?.nodeStates.a?.status).toBe("blocked"), { timeout: 5_000 });
    f.push(message("owner_typed", "conv_a", { authorType: "user", authorId: "owner", clientMsgId: "owner_typed_client",
      blocks: [{ type: "text", text: "发" }] }));
    await vi.waitFor(() => expect(f.state()?.nodeStates.a?.status).toBe("running"), { timeout: 5_000 });
    await f.reply("a", "Posted after the owner's reply.");
    await f.reply("b", "Summary done");
    const run = await f.running;
    expect(run.nodeStates.a?.fullOutput).toBe("Posted after the owner's reply.");
  } finally {
    f.orchestrator.stop();
    await f.running.catch(() => undefined);
  }
});

it.each([
  ["run storage cannot keep the pause", { canPause: false }, ASK],
  ["a status report about an absent card", {}, "没有弹 [本人确认] 卡，即便你确认了也没法上传。"],
  ["a courtesy ending", {}, "视频已经剪好并导出。如需调整请告诉我。"],
] as const)("completes as before for %s", async (_name, options, reply) => {
  const f = fixture(options);
  try {
    await f.reply("a", reply);
    await f.reply("b", "Summary done");
    const run = await f.running;
    expect(run.status).toBe("completed");
    expect(run.nodeStates.a?.pendingApproval).toBeUndefined();
  } finally {
    f.orchestrator.stop();
    await f.running.catch(() => undefined);
  }
});

it("resumes after a text question that follows an answered confirmation card", async () => {
  const f = fixture();
  try {
    await vi.waitFor(() => expect(f.messages.conv_a!.some(item => item.authorType === "user")).toBe(true), { timeout: 5_000 });
    const original = f.messages.conv_a!.find(item => item.authorType === "user")!.id;
    f.push(message("confirmation", "conv_a", {
      replyTo: original,
      blocks: [{ type: "card", title: "[本人确认] Publish?", elements: [
        { type: "button", text: "Wait", actionId: "wait", value: { cctb_lark: "choice", conversationKey: "example", label: "Wait" } },
      ] }],
    }));
    await vi.waitFor(() => expect(f.state()?.nodeStates.a?.pendingApproval?.messageId).toBe("confirmation"), { timeout: 5_000 });
    const gate = f.messages.conv_a!.find(item => item.id === "confirmation")!;
    gate.blocks = [{ type: "card", title: "✅ Choice received", summary: "Choice received", elements: [] }];
    gate.version++;
    const card = finishedReplyCard(ASK);
    card.extra = { ...card.extra, teamworkConfirmedBy: ["confirmation"] };
    f.push(message("asked_after_card", "conv_a", { replyTo: "confirmation", blocks: [card] }));
    await vi.waitFor(() => expect(f.state()?.nodeStates.a).toMatchObject({
      status: "blocked", pendingApproval: { messageId: "asked_after_card", kind: "text_reply" },
    }), { timeout: 5_000 });

    await f.orchestrator.answerTextQuestion("a", { messageId: "asked_after_card", text: "发" });
    await f.reply("a", "Posted after the card and the reply.");
    await f.reply("b", "Summary done");
    const run = await f.running;
    expect(run.nodeStates.a?.fullOutput).toBe("Posted after the card and the reply.");
  } finally {
    f.orchestrator.stop();
    await f.running.catch(() => undefined);
  }
}, 30_000);

it("ignores collaboration and other runs while waiting for a direct owner reply", async () => {
  const f = fixture();
  try {
    const asked = await f.reply("a", ASK);
    await vi.waitFor(() => expect(f.state()?.nodeStates.a?.status).toBe("blocked"));
    const inputs: Partial<Message>[] = [
      { clientMsgId: "twmsg_another" },
      { clientMsgId: "twreply_another" },
      { clientMsgId: "twupq_other" },
      { authorId: "other" },
      { replyTo: "a_different_message" },
      { botSource: { hostId: "hub", hostName: "Host", botId: "bot_b", botName: "Writer", requestId: "another", hops: 1 } },
    ];
    for (const [index, extra] of inputs.entries()) {
      f.push(message("other_" + index, "conv_a", { authorType: "user", authorId: "owner", clientMsgId: "other_" + index, ...extra }));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(f.state()?.nodeStates.a?.pendingApproval?.messageId).toBe(asked.id);
    }
    f.push(message("manual", "conv_a", { authorType: "user", authorId: "owner", clientMsgId: "manual_input", replyTo: asked.id }));
    await vi.waitFor(() => expect(f.state()?.nodeStates.a?.lastInputMessageId).toBe("manual"));
    await f.reply("a", "Owner result");
    await f.reply("b", "Summary done");
    expect((await f.running).nodeStates.a?.fullOutput).toBe("Owner result");
  } finally {
    f.orchestrator.stop();
    await f.running.catch(() => undefined);
  }
});

it("hands an adopted conversation reply downstream only once in watch mode", async () => {
  const f = fixture({ watch: true });
  try {
    await f.reply("a", ASK);
    await vi.waitFor(() => expect(f.state()?.nodeStates.a?.status).toBe("blocked"), { timeout: 5_000 });
    f.push(message("owner_typed", "conv_a", { authorType: "user", authorId: "owner", clientMsgId: "owner_typed_client",
      blocks: [{ type: "text", text: "发" }] }));
    await vi.waitFor(() => expect(f.state()?.nodeStates.a?.status).toBe("running"), { timeout: 5_000 });
    await f.reply("a", "Posted after the owner's reply.");
    await f.reply("b", "Summary done");
    await new Promise(resolve => setTimeout(resolve, 3_200));
    expect(f.send.mock.calls.filter(([payload]) => payload.conversationId === "conv_b")).toHaveLength(1);
    f.push(message("owner_later", "conv_a", { authorType: "user", authorId: "owner", clientMsgId: "manual_later",
      blocks: [{ type: "text", text: "Another" }] }));
    await f.reply("a", "New independent answer.");
    await vi.waitFor(() => expect(f.send.mock.calls.filter(([payload]) => payload.conversationId === "conv_b")).toHaveLength(2),
      { timeout: 5_000 });
  } finally {
    f.orchestrator.stop();
    await f.running.catch(() => undefined);
  }
}, 15_000);
