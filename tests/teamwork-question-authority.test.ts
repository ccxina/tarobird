import { describe, expect, it, vi } from "vitest";
import { clientFrameSchema } from "../src/client-protocol/index.js";
import { requestCoreApproval } from "../src/core/card-actions.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { getTeamworkAutonomousTurn, registerTeamworkAutonomousTurn, TEAMWORK_AUTO_RESOLVE_ANSWER_NOTE } from "../src/core/teamwork-question.js";
import { TEAMWORK_OWNER_CONFIRMATION_MARKER } from "../src/client-protocol/teamwork.js";

function fakeChannel() {
  return {
    send: vi.fn(async () => ({ messageId: "card_msg_1" })),
    stream: vi.fn(),
    downloadResource: vi.fn(),
  };
}

describe("Team work question authority", () => {
  it("keeps a normal client message on the interactive question path", () => {
    const turn = { runId: "sample_run", nodeId: "sample_node", goal: "Organize notes", policy: "auto_resolve" as const };
    const frame = clientFrameSchema.parse({ v: 1, type: "message.send", conversationId: "chat", clientMsgId: "note",
      text: "Example run instructions", attachments: [], teamworkTurn: turn, teamworkBackground: true });
    expect(frame).not.toHaveProperty("teamworkTurn");
    expect(frame).not.toHaveProperty("teamworkBackground");
    const done = registerTeamworkAutonomousTurn("chat", "workflow_input", { ...turn, startedAt: 1 });
    try {
      expect(getTeamworkAutonomousTurn("chat", "workflow_input")?.runId).toBe("sample_run");
      expect(getTeamworkAutonomousTurn("chat", "note")).toBeUndefined();
      expect(getTeamworkAutonomousTurn("other_chat", "workflow_input")).toBeUndefined();
    } finally { done(); }
    expect(getTeamworkAutonomousTurn("chat", "workflow_input")).toBeUndefined();
  });

  // Claude reads answers as free text, so it is told the workflow picked the answer.
  // Label-matched engines keep the exact option label so the native selection still applies.
  it.each([
    ["claude", `SQLite (Recommended) [${TEAMWORK_AUTO_RESOLVE_ANSWER_NOTE}]`],
    ["codex", "SQLite (Recommended)"],
  ] as const)("auto-resolves ordinary non-side-effect choice cards under auto_resolve (%s) and marks the workflow as the source", async (engine, answer) => {
    const runtime = createCoreServiceRuntime();
    const channel = fakeChannel();
    const done = registerTeamworkAutonomousTurn("conv_1", "turn_msg_1", {
      runId: "run_1",
      nodeId: "node_1",
      policy: "auto_resolve",
      startedAt: Date.now(),
    });
    try {
      const decision = await requestCoreApproval({
        channel,
        runtime,
        chatId: "chat_1",
        conversationKey: "conv_1",
        replyTo: "turn_msg_1",
        locale: "zh",
        request: {
          engine,
          toolName: "AskUserQuestion",
          toolInput: {
            questions: [{
              header: "Storage",
              question: "Which persistence backend should we use?",
              options: [
                { label: "In-memory only" },
                { label: "SQLite (Recommended)" },
              ],
            }],
          },
        },
      });
      expect(decision).toEqual({
        behavior: "allow",
        updatedInput: expect.objectContaining({
          answers: { "Which persistence backend should we use?": answer },
        }),
      });
      expect(runtime.pendingApprovals.size).toBe(0);
    } finally {
      done();
    }
  });

  it("tells an async question's turn that the workflow, not the owner, picked the answer", async () => {
    const runtime = createCoreServiceRuntime();
    const answerActiveTurn = vi.fn(async (_text: string) => true);
    const done = registerTeamworkAutonomousTurn("conv_async", "turn_async", {
      runId: "run_async",
      nodeId: "node_async",
      policy: "auto_resolve",
      startedAt: Date.now(),
    });
    try {
      await requestCoreApproval({
        channel: fakeChannel(),
        runtime,
        chatId: "chat_async",
        conversationKey: "conv_async",
        replyTo: "turn_async",
        locale: "en",
        asyncQuestion: { answerActiveTurn, nativeRequestId: "req_1" },
        request: {
          engine: "codex",
          toolName: "AskUserQuestion",
          toolInput: { questions: [{ header: "Format", question: "Which format?", options: [{ label: "MP4 (Recommended)" }, { label: "MOV" }] }] },
        },
      });
      expect(answerActiveTurn).toHaveBeenCalledTimes(1);
      const text = answerActiveTurn.mock.calls[0]![0];
      expect(text).toContain(TEAMWORK_AUTO_RESOLVE_ANSWER_NOTE);
      expect(text).not.toMatch(/^User answers/);
      expect(text).toContain('"answer":"MP4 (Recommended)"');
    } finally {
      done();
    }
  });

  it.each(["auto_resolve", "upstream_resolve"] as const)(
    "never auto-answers side-effect confirmation cards under %s policy",
    async (policy) => {
      const sideEffectInputs = [
        // The structured signal: a Bot-marked card is never auto-answered, whatever it asks.
        {
          questions: [{
            header: `${TEAMWORK_OWNER_CONFIRMATION_MARKER}Git`,
            question: "Push the commits to origin/main?",
            options: [{ label: "Push (Recommended)" }, { label: "Hold" }],
          }],
        },
        {
          questions: [{
            header: "Visibility",
            question: `${TEAMWORK_OWNER_CONFIRMATION_MARKER} Make the GitHub repo public now?`,
            options: [{ label: "Yes (Recommended)" }, { label: "Not yet" }],
          }],
        },
        // The conservative fallback: options that themselves confirm a side effect.
        {
          questions: [{
            header: "发布确认",
            question: "确认发布到小红书吗？",
            options: [{ label: "确认发布（推荐）" }, { label: "先不发" }],
          }],
        },
        {
          questions: [{
            header: "Send email",
            question: "Send this email to all customers?",
            options: [{ label: "Send now (Recommended)" }, { label: "Keep draft" }],
          }],
        },
        {
          questions: [{
            header: "删除确认",
            question: "确定要删除生产表中的旧数据吗？",
            options: [{ label: "确认删除（推荐）" }, { label: "取消" }],
          }],
        },
        {
          questions: [{
            header: "Payment",
            question: "Confirm payment of $49.00?",
            options: [{ label: "Pay $49.00 (Recommended)" }, { label: "Cancel" }],
          }],
        },
      ];

      for (const toolInput of sideEffectInputs) {
        const runtime = createCoreServiceRuntime();
        const channel = fakeChannel();
        const abort = new AbortController();
        const done = registerTeamworkAutonomousTurn("conv_se", "turn_se", {
          runId: "run_se",
          nodeId: "node_se",
          policy,
          startedAt: Date.now(),
        });
        try {
          let settled = false;
          const decisionPromise = requestCoreApproval({
            channel,
            runtime,
            chatId: "chat_se",
            conversationKey: "conv_se",
            replyTo: "turn_se",
            locale: "zh",
            abortSignal: abort.signal,
            request: {
              engine: "claude",
              toolName: "AskUserQuestion",
              toolInput,
            },
          }).then(result => {
            settled = true;
            return result;
          });

          await new Promise(resolve => setImmediate(resolve));
          expect(settled).toBe(false);
          expect(runtime.pendingApprovals.size).toBe(1);
          expect(channel.send).toHaveBeenCalledTimes(1);

          abort.abort();
          expect(await decisionPromise).toEqual({ behavior: "deny" });
          expect(runtime.pendingApprovals.size).toBe(0);
        } finally {
          done();
        }
      }
    },
  );
});
