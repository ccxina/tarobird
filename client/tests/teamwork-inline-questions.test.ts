import { describe, expect, it, vi } from "vitest";
import type { Message } from "../../src/client-protocol/index.js";
import type { TeamworkNode, TeamworkRun } from "../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../src/AdhdBoard.js";
import type { HubConnection } from "../src/connection.js";
import {
  buildInlineCardMessage,
  buildInlineInteractionFrame,
  buildInlineQuestionSubmitValues,
  classifyTeamworkFocusTermination,
  countUnresolvedWaitingNodes,
  downstreamNodeLabels,
  extractWaitingTeamworkNodes,
  inspectTeamworkPendingMessage,
  isOwnerConfirmationQuestion,
  loadTeamworkPendingMessage,
  mergeTeamworkPendingCardState,
  pickNextWaitingNodeId,
  selectSupplementaryNoteQuestionIndex,
  submissionGuardKey,
  TeamworkInlineSubmissionGuard,
  validateInlineQuestionValues,
  type TeamworkPendingCardState,
} from "../src/teamwork/inline-questions.js";
import { TEAMWORK_STOPPED, type TeamworkEdge } from "../../src/client-protocol/teamwork.js";
import { UNAVAILABLE_CARD_ACTION } from "../src/outbox-failure.js";

function makeNode(overrides: Partial<TeamworkNode> = {}): TeamworkNode {
  return {
    id: "node_a",
    kind: "conversation",
    hostId: "host_mac",
    hostPublicKey: "pk_mac",
    hostName: "Studio Mac",
    botId: "bot_codex",
    botName: "Codex 架构师",
    conversationId: "conv_a",
    conversationTitle: "视频策划",
    role: "生成脚本与选项",
    x: 100,
    y: 120,
    ...overrides,
  };
}

function makeHost(
  id: string,
  publicKey: string,
  options: {
    online?: boolean;
    blocked?: boolean;
    readOnly?: boolean;
    closed?: boolean;
    messages?: Record<string, Message[]>;
    http?: ReturnType<typeof vi.fn>;
    send?: ReturnType<typeof vi.fn>;
  } = {},
): AdhdHost {
  const messagesByConv = options.messages ?? {};
  const connection = {
    identity: { hubPublicKey: publicKey },
    isReadOnly: options.readOnly ?? false,
    isClosed: options.closed ?? false,
    state: { status: (options.online ?? true) ? "online" : "offline" },
    cache: {
      messages: vi.fn(async (convId: string) => [...(messagesByConv[convId] ?? [])]),
    },
    http: options.http ?? vi.fn(async () => ({ messages: [] })),
    send: options.send ?? vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => undefined),
  } as unknown as HubConnection;

  return {
    host: { id, registrationId: `reg_${id}`, name: id, publicKey, state: "ready" },
    connection,
    blocked: options.blocked ?? false,
    local: id === "host_mac",
  } as unknown as AdhdHost;
}

function makeRun(
  nodeStates: TeamworkRun["nodeStates"],
  status: TeamworkRun["status"] = "running",
): TeamworkRun {
  return {
    id: "twr_1",
    workflowId: "tw_1",
    goal: "制作并发布视频",
    triggerMode: "manual",
    questionPolicy: "pause_branch",
    status,
    startedAt: 1_700_000_000_000,
    nodeStates,
    edgeStates: {},
    resolvedQuestions: [],
  };
}

function makeMultiQuestionMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_q_multi",
    conversationId: "conv_a",
    authorId: "bot_codex",
    authorType: "bot",
    status: "complete",
    version: 1,
    createdAt: 1_700_000_001_000,
    blocks: [
      {
        type: "card",
        title: "视频方案确认",
        elements: [
          {
            type: "form",
            extra: {
              tarocub_questions: {
                version: 1,
                requestId: "req_video_plan",
                questions: [
                  {
                    header: "视频时长",
                    question: "主视频希望多长？",
                    multiSelect: false,
                    required: true,
                    allowFreeText: true,
                    options: [
                      { label: "60 秒精剪版", description: "适合短视频平台" },
                      { label: "3 分钟深度版", description: "完整展开论点" },
                    ],
                  },
                  {
                    header: "画面风格",
                    question: "需要包含哪些画面风格？（可多选）",
                    multiSelect: true,
                    required: true,
                    allowFreeText: true,
                    minSelections: 1,
                    maxSelections: 3,
                    options: [
                      { label: "信息图动画" },
                      { label: "实拍穿插" },
                      { label: "手绘分镜" },
                    ],
                  },
                  {
                    header: "补充要求",
                    question: "还有哪些特别注意的细节？",
                    multiSelect: false,
                    required: false,
                    allowFreeText: true,
                    input: { kind: "multiline", placeholder: "输入补充说明" },
                    options: [],
                  },
                ],
              },
            },
            children: [
              {
                type: "button",
                name: "askq_submit",
                text: "提交",
                actionId: "act_submit_video",
                extra: { form_action_type: "submit" },
              },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeApprovalMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_appr_publish",
    conversationId: "conv_b",
    authorId: "bot_claude",
    authorType: "bot",
    status: "complete",
    version: 2,
    createdAt: 1_700_000_002_000,
    blocks: [
      {
        type: "card",
        title: "确认执行发布操作",
        template: "orange",
        elements: [
          { type: "markdown", text: "即将向公开渠道发布视频成片，请确认是否继续。" },
          {
            type: "columns",
            children: [
              {
                type: "column",
                children: [
                  {
                    type: "button",
                    text: "允许此次",
                    style: "primary",
                    actionId: "act_allow_once",
                    value: { cctb_lark: "approval", requestId: "req_pub_1", decision: "allow_once" },
                  },
                ],
              },
              {
                type: "column",
                children: [
                  {
                    type: "button",
                    text: "本会话允许",
                    style: "default",
                    actionId: "act_allow_session",
                    value: { cctb_lark: "approval", requestId: "req_pub_1", decision: "allow_session" },
                  },
                ],
              },
              {
                type: "column",
                children: [
                  {
                    type: "button",
                    text: "拒绝",
                    style: "danger",
                    actionId: "act_deny",
                    value: { cctb_lark: "approval", requestId: "req_pub_1", decision: "deny" },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("Team work inline questions extraction & counting", () => {
  it("extracts waiting nodes across multiple Hosts only for active runs", () => {
    const nodeA = makeNode({ id: "node_a", hostId: "host_mac", hostPublicKey: "pk_mac", conversationId: "conv_a" });
    const nodeB = makeNode({ id: "node_b", hostId: "host_win", hostPublicKey: "pk_win", hostName: "Build PC", botId: "bot_claude", botName: "Claude", conversationId: "conv_b" });
    const nodeC = makeNode({ id: "node_c", hostId: "host_srv", hostPublicKey: "pk_srv", hostName: "Cloud", conversationId: "conv_c" });

    const hosts = [
      makeHost("host_mac", "pk_mac", { online: true }),
      makeHost("host_win", "pk_win", { online: false }),
      makeHost("host_srv", "pk_srv", { online: true, readOnly: true }),
    ];

    const run = makeRun({
      node_a: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: "msg_q_multi", title: "视频时长" } },
      node_b: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: "msg_appr_publish", title: "确认发布" } },
      node_c: { status: "completed", roundsCompleted: 1, pendingApproval: { messageId: "stale_msg" } },
    });

    const waiting = extractWaitingTeamworkNodes([nodeA, nodeB, nodeC], run, hosts);
    expect(waiting).toHaveLength(2);
    expect(waiting[0]).toMatchObject({
      node: { id: "node_a" },
      hostOnline: true,
      readOnly: false,
      conversationId: "conv_a",
    });
    expect(waiting[1]).toMatchObject({
      node: { id: "node_b" },
      hostOnline: false,
      readOnly: false,
      conversationId: "conv_b",
    });

    // Watch runs also expose waiting nodes; stopped/completed/failed runs do not.
    expect(extractWaitingTeamworkNodes([nodeA], makeRun(run.nodeStates, "watching"), hosts)).toHaveLength(1);
    expect(extractWaitingTeamworkNodes([nodeA], makeRun(run.nodeStates, "stopped"), hosts)).toHaveLength(0);
    expect(extractWaitingTeamworkNodes([nodeA], makeRun(run.nodeStates, "completed"), hosts)).toHaveLength(0);
    expect(extractWaitingTeamworkNodes([nodeA], makeRun(run.nodeStates, "failed"), hosts)).toHaveLength(0);
  });

  it("extracts multi-question, multi-select, free-text, and confirmation/approval cards faithfully", () => {
    const qInspection = inspectTeamworkPendingMessage(makeMultiQuestionMessage());
    expect(qInspection.status).toBe("pending");
    if (qInspection.status === "pending") {
      expect(qInspection.kind).toBe("question");
      expect(qInspection.questionActionId).toBe("act_submit_video");
      expect(qInspection.questionData?.questions).toHaveLength(3);
      expect(qInspection.questionData?.questions[0]?.multiSelect).toBe(false);
      expect(qInspection.questionData?.questions[1]?.multiSelect).toBe(true);
      expect(qInspection.questionData?.questions[2]?.allowFreeText).toBe(true);
      expect(qInspection.questionData?.questions[2]?.options).toHaveLength(0);
    }

    const apprInspection = inspectTeamworkPendingMessage(makeApprovalMessage());
    expect(apprInspection.status).toBe("pending");
    if (apprInspection.status === "pending") {
      expect(apprInspection.kind).toBe("approval");
      expect(apprInspection.approvalActions.map(a => ({ id: a.actionId, label: a.label, decision: a.decision }))).toEqual([
        { id: "act_allow_once", label: "允许此次", decision: "allow_once" },
        { id: "act_allow_session", label: "本会话允许", decision: "allow_session" },
        { id: "act_deny", label: "拒绝", decision: "deny" },
      ]);
    }

    // Disabled / already-answered / deleted / historyContext messages classify as resolved.
    const answeredMsg = makeMultiQuestionMessage({
      blocks: [{ type: "card", title: "✅ 已提交", summary: "已提交", elements: [{ type: "markdown", text: "视频时长：60 秒精剪版" }] }],
    });
    expect(inspectTeamworkPendingMessage(answeredMsg).status).toBe("resolved");
    expect(inspectTeamworkPendingMessage(makeMultiQuestionMessage({ status: "deleted" })).status).toBe("resolved");
    expect(inspectTeamworkPendingMessage(makeMultiQuestionMessage({ historyContext: { excludedBy: "op_1" } })).status).toBe("resolved");

    const disabledCopy = buildInlineCardMessage(makeApprovalMessage(), { disabled: true });
    expect(inspectTeamworkPendingMessage(disabledCopy).status).toBe("resolved");
  });

  it("updates waiting count and auto-advances multi-node queue as nodes are answered", () => {
    const nodeA = makeNode({ id: "node_a", conversationId: "conv_a" });
    const nodeB = makeNode({ id: "node_b", hostId: "host_win", hostPublicKey: "pk_win", conversationId: "conv_b" });
    const hosts = [makeHost("host_mac", "pk_mac"), makeHost("host_win", "pk_win")];
    const run = makeRun({
      node_a: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: "msg_q_multi" } },
      node_b: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: "msg_appr_publish" } },
    });
    const waiting = extractWaitingTeamworkNodes([nodeA, nodeB], run, hosts);
    const keyA = waiting[0]!.key;
    const keyB = waiting[1]!.key;

    const states: Record<string, TeamworkPendingCardState> = {
      [keyA]: {
        status: "ready",
        kind: "question",
        message: makeMultiQuestionMessage(),
        cardMessage: makeMultiQuestionMessage(),
        approvalActions: [],
        fromCache: true,
      },
      [keyB]: {
        status: "ready",
        kind: "approval",
        message: makeApprovalMessage(),
        cardMessage: makeApprovalMessage(),
        approvalActions: [],
        fromCache: true,
      },
    };

    expect(countUnresolvedWaitingNodes(waiting, states)).toBe(2);
    expect(pickNextWaitingNodeId(waiting, states, "node_a")).toBe("node_a");

    // Once node_a resolves, count drops to 1 and queue auto-advances to node_b.
    const afterA: Record<string, TeamworkPendingCardState> = {
      ...states,
      [keyA]: { status: "resolved" },
    };
    expect(countUnresolvedWaitingNodes(waiting, afterA)).toBe(1);
    expect(pickNextWaitingNodeId(waiting, afterA, "node_a")).toBe("node_b");

    // Once node_b also resolves, count drops to 0 and queue clears.
    const afterBoth: Record<string, TeamworkPendingCardState> = {
      ...afterA,
      [keyB]: { status: "resolved" },
    };
    expect(countUnresolvedWaitingNodes(waiting, afterBoth)).toBe(0);
    expect(pickNextWaitingNodeId(waiting, afterBoth, "node_b")).toBeUndefined();
  });

  it("loads pending messages from cache first and paginates Hub HTTP fallback when uncached", async () => {
    const qMsg = makeMultiQuestionMessage();
    const cachedHost = makeHost("host_mac", "pk_mac", { messages: { conv_a: [qMsg] } });
    const cachedRes = await loadTeamworkPendingMessage(cachedHost.connection!, "conv_a", "msg_q_multi");
    expect(cachedRes).toEqual({ message: qMsg, fromCache: true });
    expect(cachedHost.connection!.http).not.toHaveBeenCalled();

    const http = vi
      .fn()
      .mockResolvedValueOnce({ messages: [], nextBefore: "cursor_1" })
      .mockResolvedValueOnce({ messages: [qMsg], nextBefore: undefined });
    const uncachedHost = makeHost("host_win", "pk_win", { messages: { conv_a: [] }, http });
    const fetchedRes = await loadTeamworkPendingMessage(uncachedHost.connection!, "conv_a", "msg_q_multi");
    expect(fetchedRes).toEqual({ message: qMsg, fromCache: false });
    expect(http).toHaveBeenCalledTimes(2);
    expect(http.mock.calls[0]![0]).toBe("/api/conversations/conv_a/messages");
    expect(http.mock.calls[1]![0]).toBe("/api/conversations/conv_a/messages?before=cursor_1");

    // Offline host skips HTTP fallback safely.
    const offlineHttp = vi.fn();
    const offlineHost = makeHost("host_win", "pk_win", { online: false, http: offlineHttp });
    const offlineRes = await loadTeamworkPendingMessage(offlineHost.connection!, "conv_a", "msg_q_multi");
    expect(offlineRes).toEqual({ message: undefined, fromCache: false });
    expect(offlineHttp).not.toHaveBeenCalled();
  });
});

describe("Team work inline interaction submission & safety guards", () => {
  it("submits exact interaction.submit payload and prevents double-submit on the same card version", async () => {
    let releaseSend!: () => void;
    const send = vi.fn(
      () =>
        new Promise<void>(resolve => {
          releaseSend = resolve;
        }),
    );
    const qMsg = makeMultiQuestionMessage();
    const host = makeHost("host_mac", "pk_mac", { messages: { conv_a: [qMsg] }, send });
    const guard = new TeamworkInlineSubmissionGuard();
    const key = submissionGuardKey("pk_mac", "conv_a", qMsg.id, qMsg.version);

    const frame = buildInlineInteractionFrame({
      conversationId: "conv_a",
      messageId: qMsg.id,
      actionId: "act_submit_video",
      values: {
        q0: "0",
        q0_other: "",
        q1: ["0", "2"],
        q1_other: "霓虹配色",
        q2_other: "片尾保留 3 秒品牌定版",
      },
      clientActionId: "action_owner_1",
    });

    const firstAttempt = guard.submit({ key, connection: host.connection!, frame });
    expect(guard.status(key)).toBe("submitting");

    // Synchronous second click must be rejected without invoking connection.send again.
    await expect(guard.submit({ key, connection: host.connection!, frame })).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      v: 1,
      type: "interaction.submit",
      conversationId: "conv_a",
      messageId: "msg_q_multi",
      actionId: "act_submit_video",
      values: {
        q0: "0",
        q0_other: "",
        q1: ["0", "2"],
        q1_other: "霓虹配色",
        q2_other: "片尾保留 3 秒品牌定版",
      },
      clientActionId: "action_owner_1",
    });

    releaseSend();
    await firstAttempt;
    expect(guard.status(key)).toBe("submitted");

    // Subsequent duplicate click after completion is also rejected.
    await expect(guard.submit({ key, connection: host.connection!, frame })).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);

    // A new message version (e.g. re-prompt with validation notice) gets a fresh guard key.
    const nextVersionKey = submissionGuardKey("pk_mac", "conv_a", qMsg.id, qMsg.version + 1);
    expect(guard.status(nextVersionKey)).toBe("idle");
  });

  it("unlocks cleanly for retry when connection.send fails", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient_socket_reset"))
      .mockResolvedValueOnce(undefined);
    const apprMsg = makeApprovalMessage();
    const host = makeHost("host_win", "pk_win", { messages: { conv_b: [apprMsg] }, send });
    const guard = new TeamworkInlineSubmissionGuard();
    const key = submissionGuardKey("pk_win", "conv_b", apprMsg.id, apprMsg.version);
    const frame = buildInlineInteractionFrame({
      conversationId: "conv_b",
      messageId: apprMsg.id,
      actionId: "act_allow_once",
      values: {},
    });

    await expect(guard.submit({ key, connection: host.connection!, frame })).rejects.toThrow("transient_socket_reset");
    expect(guard.status(key)).toBe("idle");

    await guard.submit({ key, connection: host.connection!, frame });
    expect(guard.status(key)).toBe("submitted");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("blocks submission cleanly when host is offline, read-only, or card was already answered elsewhere", async () => {
    const offlineSend = vi.fn();
    const offlineHost = makeHost("host_win", "pk_win", { online: false, send: offlineSend });
    const guard = new TeamworkInlineSubmissionGuard();
    const frame = buildInlineInteractionFrame({
      conversationId: "conv_b",
      messageId: "msg_appr_publish",
      actionId: "act_allow_once",
    });

    await expect(
      guard.submit({
        key: submissionGuardKey("pk_win", "conv_b", "msg_appr_publish", 1),
        connection: offlineHost.connection!,
        frame,
      }),
    ).rejects.toThrow();
    expect(offlineSend).not.toHaveBeenCalled();

    const roSend = vi.fn();
    const roHost = makeHost("host_win", "pk_win", { online: true, readOnly: true, send: roSend });
    await expect(
      guard.submit({
        key: submissionGuardKey("pk_win", "conv_b", "msg_appr_publish", 1),
        connection: roHost.connection!,
        frame,
      }),
    ).rejects.toThrow();
    expect(roSend).not.toHaveBeenCalled();

    // Already answered from another device/chat -> cache now contains resolved card.
    const answeredSend = vi.fn();
    const onAlreadyResolved = vi.fn();
    const resolvedMsg = makeApprovalMessage({
      blocks: [{ type: "card", title: "✅ 已批准", elements: [{ type: "markdown", text: "已在另一台设备处理" }] }],
    });
    const answeredHost = makeHost("host_win", "pk_win", {
      messages: { conv_b: [resolvedMsg] },
      send: answeredSend,
    });

    await expect(
      guard.submit({
        key: submissionGuardKey("pk_win", "conv_b", "msg_appr_publish", 2),
        connection: answeredHost.connection!,
        frame,
        onAlreadyResolved,
      }),
    ).rejects.toThrow();
    expect(onAlreadyResolved).toHaveBeenCalledTimes(1);
    expect(answeredSend).not.toHaveBeenCalled();
  });

  it("reconciles async outbox failure, retry, discard unlock, and remount restoration", async () => {
    const apprMsg = makeApprovalMessage();
    const outboxEntries: Array<{
      id: string;
      frame: ReturnType<typeof buildInlineInteractionFrame>;
      error?: string;
    }> = [];
    const send = vi.fn(async (frame: ReturnType<typeof buildInlineInteractionFrame>) => {
      outboxEntries.push({ id: frame.clientActionId, frame });
    });
    const host = makeHost("host_win", "pk_win", { messages: { conv_b: [apprMsg] }, send });
    (host.connection!.cache as unknown as { outbox: () => Promise<typeof outboxEntries> }).outbox =
      vi.fn(async () => outboxEntries.map(entry => ({ ...entry })));

    const guard = new TeamworkInlineSubmissionGuard();
    const key = submissionGuardKey("pk_win", "conv_b", apprMsg.id, apprMsg.version);
    const frame = buildInlineInteractionFrame({
      conversationId: "conv_b",
      messageId: apprMsg.id,
      actionId: "act_allow_once",
      clientActionId: "action_outbox_1",
    });

    await guard.submit({ key, connection: host.connection!, frame });
    expect(guard.record(key)).toEqual({ status: "submitted", clientActionId: "action_outbox_1" });

    // Async Hub rejection records entry.error -> guard transitions to "failed" with error details.
    outboxEntries[0]!.error = "hub_rejected_timeout";
    guard.reconcileOutbox(key, {
      conversationId: "conv_b",
      messageId: apprMsg.id,
      entries: outboxEntries,
    });
    expect(guard.record(key)).toEqual({
      status: "failed",
      clientActionId: "action_outbox_1",
      error: "hub_rejected_timeout",
      expired: false,
    });
    expect(guard.isLocked(key)).toBe(true);

    // Retry clears entry.error -> guard returns to "submitted".
    outboxEntries[0]!.error = undefined;
    guard.reconcileOutbox(key, {
      conversationId: "conv_b",
      messageId: apprMsg.id,
      entries: outboxEntries,
    });
    expect(guard.record(key)).toEqual({ status: "submitted", clientActionId: "action_outbox_1" });

    // Terminal action_unavailable failure marks expired: true.
    outboxEntries[0]!.error = UNAVAILABLE_CARD_ACTION;
    guard.reconcileOutbox(key, {
      conversationId: "conv_b",
      messageId: apprMsg.id,
      entries: outboxEntries,
    });
    expect(guard.record(key)).toEqual({
      status: "failed",
      clientActionId: "action_outbox_1",
      error: UNAVAILABLE_CARD_ACTION,
      expired: true,
    });

    // Discarding the failed entry removes it from outbox -> guard unlocks back to "idle"!
    outboxEntries.length = 0;
    guard.reconcileOutbox(key, {
      conversationId: "conv_b",
      messageId: apprMsg.id,
      entries: outboxEntries,
    });
    expect(guard.status(key)).toBe("idle");
    expect(guard.isLocked(key)).toBe(false);

    // Remount restoration: a fresh guard locks immediately if an unfailed interaction.submit is already queued.
    const remountedGuard = new TeamworkInlineSubmissionGuard();
    remountedGuard.reconcileOutbox(key, {
      conversationId: "conv_b",
      messageId: apprMsg.id,
      entries: [{ id: "action_queued_2", frame: { ...frame, clientActionId: "action_queued_2" } }],
    });
    expect(remountedGuard.record(key)).toEqual({
      status: "submitted",
      clientActionId: "action_queued_2",
    });
    expect(remountedGuard.isLocked(key)).toBe(true);
  });

  it("preserves HTTP-loaded ready/resolved cards on cache misses and enforces resolved monotonicity", () => {
    const qMsgV1 = makeMultiQuestionMessage({ version: 1 });
    const qMsgV2 = makeMultiQuestionMessage({ version: 2 });
    const readyV1: TeamworkPendingCardState = {
      status: "ready",
      kind: "question",
      message: qMsgV1,
      cardMessage: qMsgV1,
      approvalActions: [],
      fromCache: false,
    };

    // Cache-only miss while online & writable must keep HTTP-loaded ready state intact.
    expect(
      mergeTeamworkPendingCardState(readyV1, {
        status: "cache_miss",
        liveOnline: true,
        liveReadOnly: false,
      }),
    ).toBe(readyV1);

    // Cache-only miss when host goes offline or read-only preserves the loaded message under offline state.
    expect(
      mergeTeamworkPendingCardState(readyV1, {
        status: "cache_miss",
        liveOnline: false,
        liveReadOnly: false,
      }),
    ).toMatchObject({ status: "offline", reason: "offline", kind: "question", message: qMsgV1 });

    expect(
      mergeTeamworkPendingCardState(readyV1, {
        status: "cache_miss",
        liveOnline: true,
        liveReadOnly: true,
      }),
    ).toMatchObject({ status: "offline", reason: "read_only", kind: "question", message: qMsgV1 });

    // Resolved remains monotonic against cache misses, unavailable states, and same-version pending replays.
    const resolvedV1: TeamworkPendingCardState = { status: "resolved", message: qMsgV1 };
    expect(
      mergeTeamworkPendingCardState(resolvedV1, {
        status: "cache_miss",
        liveOnline: true,
        liveReadOnly: false,
      }),
    ).toBe(resolvedV1);
    expect(
      mergeTeamworkPendingCardState(resolvedV1, { status: "unavailable", reason: "not_found" }),
    ).toBe(resolvedV1);
    expect(mergeTeamworkPendingCardState(resolvedV1, readyV1)).toBe(resolvedV1);

    // A genuinely newer pending message version (re-prompt) is allowed to transition out of resolved.
    const readyV2: TeamworkPendingCardState = { ...readyV1, message: qMsgV2, cardMessage: qMsgV2 };
    expect(mergeTeamworkPendingCardState(resolvedV1, readyV2)).toBe(readyV2);

    // Older message versions never overwrite a newer ready message.
    expect(mergeTeamworkPendingCardState(readyV2, readyV1)).toBe(readyV2);
  });
});

describe("Scheme C helpers: downstream paused nodes, owner confirmation badges, multi-question submit, and m1 termination", () => {
  it("computes reachable downstream node labels via BFS without duplicates or self-loops", () => {
    const nodes = [
      makeNode({ id: "n1", conversationTitle: "需求整理" }),
      makeNode({ id: "n2", conversationTitle: "视频制作" }),
      makeNode({ id: "n3", conversationTitle: "封面设计" }),
      makeNode({ id: "n4", conversationTitle: "发布准备" }),
    ];
    const edge = (id: string, fromNodeId: string, toNodeId: string): TeamworkEdge => ({
      id,
      fromNodeId,
      toNodeId,
      relation: "handoff",
      taskPrompt: "",
      mergePolicy: "all",
      maxRounds: 2,
      payloadMode: "full_reply",
      curveStyle: "auto",
    });
    const edges = [
      edge("e1", "n1", "n2"),
      edge("e2", "n2", "n3"),
      edge("e3", "n3", "n4"),
      edge("e4", "n4", "n2"), // bounded review back-edge should not loop or include n2
    ];

    expect(downstreamNodeLabels("n2", nodes, edges)).toEqual(["封面设计", "发布准备"]);
    expect(downstreamNodeLabels("n4", nodes, [edge("e2", "n2", "n3"), edge("e3", "n3", "n4")])).toEqual([]);
  });

  it("identifies owner-confirmation questions accurately while keeping routine questions unmarked", () => {
    expect(
      isOwnerConfirmationQuestion({
        header: "[本人确认] 发布方式",
        question: "成片完成后是否自动进入发布？",
        options: [{ label: "先看成片再手动确认" }, { label: "确认直接发布" }],
      }),
    ).toBe(true);

    expect(
      isOwnerConfirmationQuestion({
        header: "Publish",
        question: "Proceed with public release?",
        options: [{ label: "Review first" }, { label: "Confirm publish now" }],
      }),
    ).toBe(true);

    expect(
      isOwnerConfirmationQuestion({
        header: "公開確認",
        question: "完成後に自動で公開しますか？",
        options: [{ label: "確認してから判断" }, { label: "今すぐ公開する" }],
      }),
    ).toBe(true);

    expect(
      isOwnerConfirmationQuestion({
        header: "MCP Tool",
        question: "Allow tool execution?",
        options: [{ label: "允许本次" }, { label: "拒绝" }],
      }),
    ).toBe(true);

    expect(
      isOwnerConfirmationQuestion({
        header: "成片时长",
        question: "成片时长与节奏选哪一档？",
        options: [{ label: "60 秒快节奏" }, { label: "3 分钟深度拆解" }],
      }),
    ).toBe(false);
  });

  it("picks supplementary note target, validates all questions together, and builds exact submit values", () => {
    const qData = inspectTeamworkPendingMessage(makeMultiQuestionMessage());
    expect(qData.status).toBe("pending");
    if (qData.status !== "pending" || !qData.questionData) return;

    const questions = qData.questionData.questions;
    // Prefers multiSelect option-bearing allowFreeText question (index 1).
    expect(selectSupplementaryNoteQuestionIndex(questions)).toBe(1);

    // Missing Q1 fails validation cleanly.
    expect(validateInlineQuestionValues(questions, { q1: ["0"] })).toMatchObject({ index: 0 });
    // Missing Q2 fails validation cleanly.
    expect(validateInlineQuestionValues(questions, { q0: "0" })).toMatchObject({ index: 1 });
    // Valid Q1 + Q2 + optional Q3 note passes validation and builds exact payload.
    const valid = {
      q0: "0",
      q1: ["0", "2"],
      q1_other: "霓虹字幕",
      q2_other: "片尾 3 秒定版",
    };
    expect(validateInlineQuestionValues(questions, valid)).toBeUndefined();
    expect(buildInlineQuestionSubmitValues(questions, valid)).toEqual({
      q0: "0",
      q0_other: "",
      q1: ["0", "2"],
      q1_other: "霓虹字幕",
      q2_other: "片尾 3 秒定版",
    });
    // Core drops a single-select question's free text next to a pick, so a note typed
    // there is sent together with the picked label as the free-text answer.
    expect(buildInlineQuestionSubmitValues(questions, { ...valid, q0: "1", q0_other: " 开场保留原声 " })).toEqual({
      q0: "",
      q0_other: "3 分钟深度版, 开场保留原声",
      q1: ["0", "2"],
      q1_other: "霓虹字幕",
      q2_other: "片尾 3 秒定版",
    });
  });

  it("classifies stopped/failed runs and stopped/failed nodes for m1 draft preservation", () => {
    const runningRun = makeRun(
      { node_a: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: "m1" } } },
      "running",
    );
    expect(classifyTeamworkFocusTermination(runningRun, "node_a")).toBeUndefined();

    const stoppedRun = makeRun(
      { node_a: { status: "failed", error: TEAMWORK_STOPPED, roundsCompleted: 0 } },
      "stopped",
    );
    expect(classifyTeamworkFocusTermination(stoppedRun, "node_a")).toBe("stopped");

    const failedRun = makeRun(
      { node_a: { status: "failed", error: "bot_turn_failed", roundsCompleted: 0 } },
      "failed",
    );
    expect(classifyTeamworkFocusTermination(failedRun, "node_a")).toBe("failed");

    // Node-level failure inside an otherwise still-running multi-branch workflow.
    const branchFailedRun = makeRun(
      {
        node_a: { status: "failed", error: "timeout", roundsCompleted: 0 },
        node_b: { status: "running", roundsCompleted: 0 },
      },
      "running",
    );
    expect(classifyTeamworkFocusTermination(branchFailedRun, "node_a")).toBe("failed");

    // Node-level stopped error inside an otherwise active run.
    const branchStoppedRun = makeRun(
      { node_a: { status: "failed", error: TEAMWORK_STOPPED, roundsCompleted: 0 } },
      "running",
    );
    expect(classifyTeamworkFocusTermination(branchStoppedRun, "node_a")).toBe("stopped");
  });
});
