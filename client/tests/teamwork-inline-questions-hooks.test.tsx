import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardElement, ClientFrame, Message } from "../../src/client-protocol/index.js";
import type { TeamworkNode } from "../../src/client-protocol/teamwork.js";
import { deliverCoreResponse } from "../../src/core/delivery.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import type { CoreChannelLike } from "../../src/core/types.js";
import { translateCard } from "../../src/gateway/card-translator.js";
import type { AdhdHost } from "../src/AdhdBoard.js";
import type { HubConnection } from "../src/connection.js";
import type { OutboxEntry } from "../src/storage.js";
import {
  extractWaitingTeamworkNodes,
  inspectTeamworkPendingMessage,
  submissionGuardKey,
  TeamworkInlineSubmissionGuard,
  type TeamworkPendingCardState,
  type TeamworkWaitingNode,
} from "../src/teamwork/inline-questions.js";

vi.mock("../src/Avatar.js", () => ({
  Avatar: () => null,
  AvatarProvider: ({ children }: { children: unknown }) => children,
}));

vi.mock("../src/Content.js", () => {
  const collectButtons = (elements: readonly CardElement[]): CardElement[] => {
    const out: CardElement[] = [];
    for (const el of elements) {
      if (el.type === "button") out.push(el);
      if (el.children?.length) out.push(...collectButtons(el.children));
    }
    return out;
  };
  return {
    MessageContent: ({
      message,
      connection,
    }: {
      message: Message;
      connection: HubConnection;
    }) => {
      const buttons = message.blocks.flatMap(block =>
        block.type === "card" ? collectButtons(block.elements) : [],
      );
      return createElement(
        "div",
        { "data-testid": "mock-card-surface" },
        ...buttons.map((btn, idx) =>
          createElement(
            "button",
            {
              key: btn.actionId ?? idx,
              type: "button",
              disabled: !!btn.disabled,
              onClick: () => {
                void connection
                  .send({
                    v: 1,
                    type: "interaction.submit",
                    conversationId: message.conversationId,
                    messageId: message.id,
                    actionId: btn.actionId ?? "act_default",
                    values: {},
                    clientActionId: `action_${btn.actionId ?? idx}`,
                  } as ClientFrame)
                  .catch(() => undefined);
              },
            },
            btn.text ?? "确认",
          ),
        ),
      );
    },
  };
});

import {
  TeamworkInlineQuestionsDrawer,
  useTeamworkWaitingCards,
} from "../src/teamwork/TeamworkInlineQuestionsDrawer.js";

function makeApprovalMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg_appr_1",
    conversationId: "conv_uncached",
    authorId: "bot_claude",
    authorType: "bot",
    status: "complete",
    version: 1,
    createdAt: 1_700_000_000_000,
    blocks: [
      {
        type: "card",
        title: "确认发布操作",
        elements: [
          { type: "markdown", text: "是否立即发布？" },
          {
            type: "buttonGroup",
            children: [
              {
                type: "button",
                text: "允许此次",
                style: "primary",
                actionId: "act_allow_once",
                value: { cctb_lark: "approval", requestId: "req_pub_1", decision: "allow_once" },
              },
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
    ...overrides,
  };
}

function makeResolvedMessage(overrides: Partial<Message> = {}): Message {
  return makeApprovalMessage({
    version: 2,
    blocks: [
      {
        type: "card",
        title: "✅ 已提交",
        summary: "已提交",
        elements: [{ type: "markdown", text: "已完成确认" }],
      },
    ],
    ...overrides,
  });
}

function makeNode(overrides: Partial<TeamworkNode> = {}): TeamworkNode {
  return {
    id: "node_a",
    kind: "conversation",
    hostId: "host_win",
    hostPublicKey: "pk_win",
    hostName: "Build PC",
    botId: "bot_claude",
    botName: "Claude 构建审阅",
    conversationId: "conv_uncached",
    conversationTitle: "Windows 编译测试",
    role: "执行构建并确认发布",
    x: 100,
    y: 120,
    ...overrides,
  };
}

interface MockConnectionController {
  host: AdhdHost;
  connection: HubConnection;
  notify: () => void;
  setOnline: (online: boolean) => void;
  setReadOnly: (readOnly: boolean) => void;
  outbox: OutboxEntry[];
  bumpOutbox: () => void;
  http: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  retryFailed: ReturnType<typeof vi.fn>;
  discardFailed: ReturnType<typeof vi.fn>;
}

function createMockHost(options: {
  id?: string;
  publicKey?: string;
  name?: string;
  online?: boolean;
  readOnly?: boolean;
  cachedMessages?: Record<string, Message[]>;
  httpImpl?: (route: string, init?: { signal?: AbortSignal }) => Promise<unknown>;
  sendEnqueuesOutbox?: boolean;
} = {}): MockConnectionController {
  const id = options.id ?? "host_win";
  const publicKey = options.publicKey ?? "pk_win";
  const name = options.name ?? "Build PC";
  const listeners = new Set<() => void>();
  const outbox: OutboxEntry[] = [];
  let order = 1;
  let outboxRevision = 0;

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  const bumpOutbox = () => {
    outboxRevision += 1;
    notify();
  };

  const http = vi.fn(
    options.httpImpl ?? (async () => ({ messages: [] })),
  );

  const send = vi.fn(async (frame: ClientFrame) => {
    if (options.sendEnqueuesOutbox && "clientActionId" in frame && frame.clientActionId) {
      outbox.push({
        id: frame.clientActionId,
        order: order++,
        frame,
      });
      bumpOutbox();
    } else {
      // Even without outbox population, real HubConnection.send() fires conn.subscribe().
      notify();
    }
  });

  const retryFailed = vi.fn(async (entryId: string) => {
    const entry = outbox.find(item => item.id === entryId);
    if (entry) {
      entry.error = undefined;
      bumpOutbox();
    }
  });

  const discardFailed = vi.fn(async (entryId: string) => {
    const idx = outbox.findIndex(item => item.id === entryId);
    if (idx >= 0) {
      outbox.splice(idx, 1);
      bumpOutbox();
    }
  });

  const state: { status: "online" | "offline" } = {
    status: (options.online ?? true) ? "online" : "offline",
  };

  const connection = {
    identity: { hubPublicKey: publicKey },
    isReadOnly: options.readOnly ?? false,
    isClosed: false,
    state,
    get outboxRevision() {
      return outboxRevision;
    },
    cache: {
      messages: vi.fn(async (convId: string) => [...(options.cachedMessages?.[convId] ?? [])]),
      outbox: vi.fn(async () => outbox.map(entry => ({ ...entry }))),
      questionDraft: vi.fn(async () => undefined),
      saveQuestionDraft: vi.fn(async () => undefined),
    },
    http,
    send,
    retryFailed,
    discardFailed,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as HubConnection;

  const host = {
    host: { id, registrationId: `reg_${id}`, name, publicKey, state: "ready" },
    connection,
    blocked: false,
    local: false,
  } as unknown as AdhdHost;

  return {
    host,
    connection,
    notify,
    setOnline: online => {
      state.status = online ? "online" : "offline";
      notify();
    },
    setReadOnly: readOnly => {
      (connection as unknown as { isReadOnly: boolean }).isReadOnly = readOnly;
      notify();
    },
    outbox,
    bumpOutbox,
    http,
    send,
    retryFailed,
    discardFailed,
  };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe("useTeamworkWaitingCards & TeamworkInlineQuestionsDrawer regressions", () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("HTMLElement", dom.HTMLElement);
    vi.stubGlobal("Node", dom.Node);
    container = dom.document.getElementById("root") as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = undefined;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function renderTextReply(options: {
    termination?: "stopped" | "failed";
    onTextReply: (item: TeamworkWaitingNode, text?: string) => Promise<void>;
    onMarkResolved?: (itemKey: string) => void;
  }) {
    const mock = createMockHost();
    const node = makeNode();
    const waitingNodes = extractWaitingTeamworkNodes([node], {
      id: "twr_text", workflowId: "tw_text", goal: "Draft", triggerMode: "manual",
      questionPolicy: "pause_branch", status: "running", startedAt: 1, edgeStates: {},
      resolvedQuestions: [],
      nodeStates: {
        [node.id]: {
          status: "blocked", roundsCompleted: 1,
          pendingApproval: { kind: "text_reply", messageId: "msg_text", detail: "Which draft?" },
        },
      },
    }, [mock.host]);
    const item = waitingNodes[0]!;
    const termination = options.termination;
    await act(async () => {
      root!.render(createElement(TeamworkInlineQuestionsDrawer, {
        waitingNodes: termination ? [] : waitingNodes,
        cardStates: {},
        submissionGuard: new TeamworkInlineSubmissionGuard(),
        submissionTick: 0,
        focusedNodeId: node.id,
        transitionNotice: "",
        nodes: [node],
        edges: [],
        drafts: { [item.key]: { text: "Use the second draft." } },
        ...(termination ? { frozenSession: { runId: "twr_text", item, termination } } : {}),
        onSelectNode: () => undefined,
        onOpenConversation: () => undefined,
        onRetryLoad: () => undefined,
        onRefreshAfterSubmit: () => undefined,
        onMarkResolved: options.onMarkResolved ?? (() => undefined),
        onTextReply: options.onTextReply,
        onClose: () => undefined,
      }));
    });
    const input = container!.querySelector<HTMLTextAreaElement>("textarea")!;
    const submit = container!.querySelector<HTMLButtonElement>(".teamwork-focus-submit-btn")!;
    return { item, input, submit };
  }

  it.each(["stopped", "failed"] as const)("keeps a text reply draft after the run is %s", async termination => {
    const onTextReply = vi.fn();
    const { input, submit } = await renderTextReply({ termination, onTextReply });
    // linkedom does not reflect a textarea defaultValue into value on mount.
    expect(input.defaultValue).toBe("Use the second draft.");
    expect(input.hasAttribute("readOnly") || input.hasAttribute("readonly")).toBe(true);
    expect(submit.disabled).toBe(true);
    expect(onTextReply).not.toHaveBeenCalled();
  });

  it("admits only one text reply when two submits land before React renders the busy state", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const onTextReply = vi.fn(() => pending);
    const onMarkResolved = vi.fn();
    const { item, submit } = await renderTextReply({ onTextReply, onMarkResolved });
    expect(submit.disabled).toBe(false);
    await act(async () => {
      submit.click();
      submit.click();
    });
    expect(onTextReply).toHaveBeenCalledExactlyOnceWith(item, "Use the second draft.");
    expect(onMarkResolved).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(onMarkResolved).toHaveBeenCalledExactlyOnceWith(item.key);
  });

  it("shows the option names on focus buttons and submits the second choice by name", async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "teamwork-choice-labels-"));
    const spec = {
      name: "send.choice",
      payload: { title: "[本人确认] Review the draft", prompt: "Review step", options: [
        { title: "Approve the sample", label: "Approve", value: "example_approve" },
        { title: "Keep the draft", label: "Wait", value: "example_keep", description: "The draft remains available." },
      ] },
    };
    let rawCard: unknown;
    const channel: CoreChannelLike = {
      profile: "gateway",
      send: async (_to, content) => {
        rawCard = (content as { card?: unknown }).card ?? rawCard;
        return { messageId: "msg_appr_1" };
      },
      stream: vi.fn(),
      downloadResource: vi.fn(),
    };
    try {
      await writeFile(path.join(stateDir, "config.json"), JSON.stringify({ locale: "en" }));
      const result = await deliverCoreResponse({
        channel, stateDir, runtime: createCoreServiceRuntime(), chatId: "conv_uncached",
        conversationKey: "example", text: `[tool:${JSON.stringify(spec)}]`,
      });
      expect(result.ok).toBe(true);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
    const card = translateCard(rawCard);
    const secondPanel = card.elements.filter(element => element.type === "collapsible")[1];
    const secondButton = secondPanel?.children?.find(element => element.type === "button");
    expect(secondButton?.value).toMatchObject({ cctb_lark: "choice", value: "example_keep" });
    expect(secondButton?.actionId).toBeTruthy();
    const message = makeApprovalMessage({ blocks: [card] });
    const host = createMockHost({ cachedMessages: { [message.conversationId]: [message] } });
    const node = makeNode();
    const key = "review";
    const focus = inspectTeamworkPendingMessage(message);
    if (focus.status !== "pending") throw new Error("expected pending choice");
    await act(async () => {
      root!.render(createElement(TeamworkInlineQuestionsDrawer, {
        waitingNodes: [{ key, node, pendingApproval: { messageId: message.id }, host: host.host,
          hostOnline: true, readOnly: false, conversationId: message.conversationId }],
        cardStates: { [key]: { ...focus, status: "ready", fromCache: true } },
        submissionGuard: new TeamworkInlineSubmissionGuard(),
        submissionTick: 0,
        focusedNodeId: node.id,
        transitionNotice: "",
        onSelectNode: () => undefined,
        onOpenConversation: () => undefined,
        onRetryLoad: () => undefined,
        onRefreshAfterSubmit: () => undefined,
        onMarkResolved: () => undefined,
        onClose: () => undefined,
      }));
    });

    const choices = [...container!.querySelectorAll<HTMLButtonElement>(".teamwork-focus-approval-actions button")];
    expect(choices.map(button => button.textContent)).toEqual(["Approve the sample", "Keep the draft"]);
    expect(container!.textContent).toContain("The draft remains available.");
    expect(container!.textContent).not.toMatch(/Click the button below|example_approve|example_keep/);

    await act(async () => {
      choices.find(button => button.textContent === "Keep the draft")!.click();
      await flushMicrotasks();
    });
    expect(host.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "interaction.submit", conversationId: message.conversationId, messageId: message.id,
      actionId: secondButton!.actionId, values: {},
    }));
  });

  it("keeps uncached HTTP-loaded cards ready across conn.subscribe() notifications and Submit (P0)", async () => {
    const pendingMsg = makeApprovalMessage();
    let currentServerMessage: Message = pendingMsg;
    const mock = createMockHost({
      cachedMessages: {}, // Completely uncached conversation!
      sendEnqueuesOutbox: true,
      httpImpl: async () => ({ messages: [currentServerMessage] }),
    });

    const node = makeNode();
    const waitingNodes = extractWaitingTeamworkNodes(
      [node],
      {
        id: "twr_1",
        workflowId: "tw_1",
        goal: "test",
        triggerMode: "manual",
        questionPolicy: "pause_branch",
        status: "running",
        startedAt: 1,
        nodeStates: {
          node_a: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: pendingMsg.id } },
        },
        edgeStates: {},
        resolvedQuestions: [],
      },
      [mock.host],
    );
    const key = waitingNodes[0]!.key;

    let latestStates: Record<string, TeamworkPendingCardState> = {};

    function Harness() {
      const hook = useTeamworkWaitingCards(waitingNodes, true);
      latestStates = hook.cardStates;
      return createElement(TeamworkInlineQuestionsDrawer, {
        waitingNodes,
        cardStates: hook.cardStates,
        submissionGuard: hook.submissionGuard,
        submissionTick: hook.submissionTick,
        focusedNodeId: node.id,
        transitionNotice: "",
        onSelectNode: () => undefined,
        onOpenConversation: () => undefined,
        onRetryLoad: hook.retryLoad,
        onRefreshAfterSubmit: hook.refreshQuietly,
        onMarkResolved: hook.markResolved,
        onClose: () => undefined,
      });
    }

    await act(async () => {
      root!.render(createElement(Harness));
      await flushMicrotasks();
    });

    expect(latestStates[key]?.status).toBe("ready");
    expect(container!.textContent).toContain("允许此次");
    expect(container!.textContent).not.toContain("暂时无法在此加载完整提问卡片");

    // Multiple conn.subscribe() notifications (e.g. another bot streaming on the same Host)
    // must NOT wipe the uncached HTTP-loaded card to unavailable: not_found!
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        mock.notify();
        await vi.advanceTimersByTimeAsync(70);
        await flushMicrotasks();
      });
      expect(latestStates[key]?.status).toBe("ready");
      expect(container!.textContent).toContain("允许此次");
      expect(container!.textContent).not.toContain("暂时无法在此加载完整提问卡片");
    }

    // Clicking Submit fires conn.subscribe() synchronously inside send() before HTTP polls the update.
    // The card must stay mounted & submitted (NOT flicker to unavailable)!
    const allowBtn = [...container!.querySelectorAll("button")].find(
      b => b.textContent?.trim() === "允许此次",
    )!;
    expect(allowBtn).toBeTruthy();

    await act(async () => {
      allowBtn.click();
      await flushMicrotasks();
    });

    expect(mock.send).toHaveBeenCalledTimes(1);
    expect(latestStates[key]?.status).toBe("ready");
    expect(container!.textContent).toContain("已提交，正在等待节点继续执行…");
    expect(container!.textContent).not.toContain("暂时无法在此加载完整提问卡片");

    // Once the Hub updates the card to resolved and the 2.5s HTTP poll fetches it,
    // subsequent conn.subscribe() events must keep it resolved monotonically.
    currentServerMessage = makeResolvedMessage();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
      await flushMicrotasks();
    });
    expect(latestStates[key]?.status).toBe("resolved");

    await act(async () => {
      mock.notify();
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
    });
    expect(latestStates[key]?.status).toBe("resolved");
  });

  it("never starves slower HTTP refreshes or launches duplicate HTTP storms during conn.subscribe() bursts (P1)", async () => {
    const pendingMsg = makeApprovalMessage();
    const resolvedMsg = makeResolvedMessage();
    const resolvers: Array<(payload: { messages: Message[] }) => void> = [];

    const mock = createMockHost({
      cachedMessages: {},
      httpImpl: () =>
        new Promise(resolve => {
          resolvers.push(resolve);
        }),
    });

    const node = makeNode();
    const waitingNodes: TeamworkWaitingNode[] = extractWaitingTeamworkNodes(
      [node],
      {
        id: "twr_stream",
        workflowId: "tw_1",
        goal: "test",
        triggerMode: "manual",
        questionPolicy: "pause_branch",
        status: "running",
        startedAt: 1,
        nodeStates: {
          node_a: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: pendingMsg.id } },
        },
        edgeStates: {},
        resolvedQuestions: [],
      },
      [mock.host],
    );
    const key = waitingNodes[0]!.key;

    let latestStates: Record<string, TeamworkPendingCardState> = {};

    function Harness() {
      const hook = useTeamworkWaitingCards(waitingNodes, true);
      latestStates = hook.cardStates;
      return null;
    }

    await act(async () => {
      root!.render(createElement(Harness));
      await flushMicrotasks();
    });

    // Initial HTTP request is in flight.
    expect(mock.http).toHaveBeenCalledTimes(1);
    expect(resolvers).toHaveLength(1);

    // Fire a burst of 15 streaming conn.subscribe() ticks while initial HTTP is still in flight.
    for (let i = 0; i < 15; i++) {
      await act(async () => {
        mock.notify();
        await vi.advanceTimersByTimeAsync(20);
        await flushMicrotasks();
      });
    }

    // Must NOT have triggered a storm of duplicate concurrent HTTP requests!
    expect(mock.http).toHaveBeenCalledTimes(1);

    // Resolve the initial HTTP request -> result must NOT have been discarded by conn.subscribe()!
    await act(async () => {
      resolvers.shift()!({ messages: [pendingMsg] });
      await flushMicrotasks();
    });
    expect(latestStates[key]?.status).toBe("ready");

    // Advance to the 2.5s drawer poll -> launches a 2nd HTTP request.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
      await flushMicrotasks();
    });
    expect(mock.http).toHaveBeenCalledTimes(2);
    expect(resolvers).toHaveLength(1);

    // While the 2.5s HTTP poll is in flight, stream conn.subscribe() events every 50ms.
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        mock.notify();
        await vi.advanceTimersByTimeAsync(50);
        await flushMicrotasks();
      });
    }
    expect(mock.http).toHaveBeenCalledTimes(2);

    // Now the slower HTTP poll returns the externally-resolved card -> must commit "resolved"!
    await act(async () => {
      resolvers.shift()!({ messages: [resolvedMsg] });
      await flushMicrotasks();
    });
    expect(latestStates[key]?.status).toBe("resolved");
  });

  it("surfaces async outbox failure with Retry/Discard, unlocks after discard, and restores lock on remount (P1)", async () => {
    const pendingMsg = makeApprovalMessage();
    const mock = createMockHost({
      cachedMessages: { conv_uncached: [pendingMsg] },
      sendEnqueuesOutbox: true,
    });
    const node = makeNode();
    const waitingNodes = extractWaitingTeamworkNodes(
      [node],
      {
        id: "twr_outbox",
        workflowId: "tw_1",
        goal: "test",
        triggerMode: "manual",
        questionPolicy: "pause_branch",
        status: "running",
        startedAt: 1,
        nodeStates: {
          node_a: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: pendingMsg.id } },
        },
        edgeStates: {},
        resolvedQuestions: [],
      },
      [mock.host],
    );
    const key = waitingNodes[0]!.key;
    const readyState: Record<string, TeamworkPendingCardState> = {
      [key]: {
        status: "ready",
        kind: "approval",
        message: pendingMsg,
        cardMessage: pendingMsg,
        approvalActions: [],
        fromCache: true,
      },
    };

    const guard = new TeamworkInlineSubmissionGuard();
    let tick = 0;
    const renderDrawer = (activeGuard: TeamworkInlineSubmissionGuard) =>
      createElement(TeamworkInlineQuestionsDrawer, {
        waitingNodes,
        cardStates: readyState,
        submissionGuard: activeGuard,
        submissionTick: tick,
        focusedNodeId: node.id,
        transitionNotice: "",
        onSelectNode: () => undefined,
        onOpenConversation: () => undefined,
        onRetryLoad: () => undefined,
        onRefreshAfterSubmit: () => undefined,
        onMarkResolved: () => undefined,
        onClose: () => undefined,
      });

    const unsub = guard.subscribe(() => {
      tick++;
      root!.render(renderDrawer(guard));
    });

    await act(async () => {
      root!.render(renderDrawer(guard));
      await flushMicrotasks();
    });

    const findBtn = (label: string) =>
      [...container!.querySelectorAll("button")].find(b => b.textContent?.trim() === label);

    // Click Approve -> enters "submitted" with disabled buttons.
    await act(async () => {
      findBtn("允许此次")!.click();
      await flushMicrotasks();
    });
    expect(container!.textContent).toContain("已提交，正在等待节点继续执行…");
    expect(findBtn("允许此次")!.disabled).toBe(true);
    expect(mock.outbox).toHaveLength(1);

    // Hub rejects the outbox entry asynchronously -> spinner clears, error & Retry/Discard appear!
    await act(async () => {
      mock.outbox[0]!.error = "hub_timeout";
      mock.bumpOutbox();
      await flushMicrotasks();
    });
    expect(container!.textContent).not.toContain("已提交，正在等待节点继续执行…");
    expect(container!.textContent).toContain("发送失败：hub_timeout");
    expect(findBtn("重试")).toBeTruthy();
    expect(findBtn("移除待发送项")).toBeTruthy();

    // Clicking Retry clears error and returns to submitted waiting state.
    await act(async () => {
      findBtn("重试")!.click();
      await flushMicrotasks();
    });
    expect(mock.retryFailed).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain("已提交，正在等待节点继续执行…");

    // Fail again, then click Discard -> card unlocks and Approve button re-enables!
    await act(async () => {
      mock.outbox[0]!.error = "hub_timeout_2";
      mock.bumpOutbox();
      await flushMicrotasks();
    });
    expect(container!.textContent).toContain("发送失败：hub_timeout_2");

    await act(async () => {
      findBtn("移除待发送项")!.click();
      await flushMicrotasks();
    });
    expect(mock.discardFailed).toHaveBeenCalledTimes(1);
    expect(guard.status(submissionGuardKey("pk_win", "conv_uncached", pendingMsg.id, 1))).toBe("idle");
    expect(findBtn("允许此次")!.disabled).toBe(false);
    expect(container!.textContent).not.toContain("已提交，正在等待节点继续执行…");

    unsub();

    // Remount with a fresh guard while an unfailed interaction.submit is queued in cache.outbox():
    // must restore "submitted" lock immediately to prevent double-submitting approval cards.
    mock.outbox.push({
      id: "action_preexisting",
      order: 99,
      frame: {
        v: 1,
        type: "interaction.submit",
        conversationId: "conv_uncached",
        messageId: pendingMsg.id,
        actionId: "act_allow_once",
        values: {},
        clientActionId: "action_preexisting",
      },
    });
    const freshGuard = new TeamworkInlineSubmissionGuard();
    const unsubFresh = freshGuard.subscribe(() => {
      tick++;
      root!.render(renderDrawer(freshGuard));
    });

    await act(async () => {
      root!.render(renderDrawer(freshGuard));
      await flushMicrotasks();
    });
    expect(
      freshGuard.status(submissionGuardKey("pk_win", "conv_uncached", pendingMsg.id, 1)),
    ).toBe("submitted");
    expect(findBtn("允许此次")!.disabled).toBe(true);
    expect(container!.textContent).toContain("已提交，正在等待节点继续执行…");

    unsubFresh();
  });

  it("labels online read-only Hosts as Read-only mode (never Disconnected) and keeps notice during transitions (P2)", async () => {
    const msgA = makeApprovalMessage({ id: "msg_a", conversationId: "conv_a" });
    const msgB = makeApprovalMessage({ id: "msg_b", conversationId: "conv_b" });
    const hostOnline = createMockHost({
      id: "host_mac",
      publicKey: "pk_mac",
      name: "Studio Mac",
      online: true,
      readOnly: false,
      cachedMessages: { conv_a: [msgA] },
    });
    const hostReadOnly = createMockHost({
      id: "host_ro",
      publicKey: "pk_ro",
      name: "ReadOnly Node",
      online: true,
      readOnly: true,
      cachedMessages: { conv_b: [msgB] },
    });

    const nodeA = makeNode({
      id: "node_a",
      hostId: "host_mac",
      hostPublicKey: "pk_mac",
      hostName: "Studio Mac",
      conversationId: "conv_a",
      conversationTitle: "可写节点",
    });
    const nodeB = makeNode({
      id: "node_b",
      hostId: "host_ro",
      hostPublicKey: "pk_ro",
      hostName: "ReadOnly Node",
      conversationId: "conv_b",
      conversationTitle: "只读节点",
    });

    const waitingNodes = extractWaitingTeamworkNodes(
      [nodeA, nodeB],
      {
        id: "twr_ro",
        workflowId: "tw_1",
        goal: "test",
        triggerMode: "manual",
        questionPolicy: "pause_branch",
        status: "running",
        startedAt: 1,
        nodeStates: {
          node_a: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: "msg_a" } },
          node_b: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: "msg_b" } },
        },
        edgeStates: {},
        resolvedQuestions: [],
      },
      [hostOnline.host, hostReadOnly.host],
    );

    const guard = new TeamworkInlineSubmissionGuard();
    // Simulate state transition where node_b cardState is still "ready" while live connection is read-only.
    const transitionCardStates: Record<string, TeamworkPendingCardState> = {
      [waitingNodes[0]!.key]: {
        status: "ready",
        kind: "approval",
        message: msgA,
        cardMessage: msgA,
        approvalActions: [],
        fromCache: true,
      },
      [waitingNodes[1]!.key]: {
        status: "ready",
        kind: "approval",
        message: msgB,
        cardMessage: msgB,
        approvalActions: [],
        fromCache: true,
      },
    };

    await act(async () => {
      root!.render(
        createElement(TeamworkInlineQuestionsDrawer, {
          waitingNodes,
          cardStates: transitionCardStates,
          submissionGuard: guard,
          submissionTick: 0,
          focusedNodeId: "node_b",
          transitionNotice: "",
          onSelectNode: () => undefined,
          onOpenConversation: () => undefined,
          onRetryLoad: () => undefined,
          onRefreshAfterSubmit: () => undefined,
          onMarkResolved: () => undefined,
          onClose: () => undefined,
        }),
      );
      await flushMicrotasks();
    });

    const tabs = [...container!.querySelectorAll('[role="tab"]')];
    const roTab = tabs.find(tab => tab.textContent?.includes("只读节点"))!;
    expect(roTab.textContent).toContain("只读模式");
    expect(roTab.textContent).not.toContain("已断开");
    expect(roTab.className).not.toContain("is-offline");

    // Node header badge & body notice must BOTH show "只读模式" even when cardState is "ready".
    const headerStatus = container!.querySelector(".teamwork-node-status")!;
    expect(headerStatus.textContent).toContain("只读模式");
    expect(headerStatus.textContent).not.toContain("已断开");
    expect(container!.textContent).toContain("当前主机为只读模式，无法提交回答。");

    const allowBtn = [...container!.querySelectorAll("button")].find(
      b => b.textContent?.trim() === "允许此次",
    )!;
    expect(allowBtn.disabled).toBe(true);

    // Also verify when cardState has settled to { status: "offline", reason: "read_only" }.
    const settledCardStates: Record<string, TeamworkPendingCardState> = {
      ...transitionCardStates,
      [waitingNodes[1]!.key]: {
        status: "offline",
        reason: "read_only",
        kind: "approval",
        message: msgB,
        cardMessage: msgB,
      },
    };

    await act(async () => {
      root!.render(
        createElement(TeamworkInlineQuestionsDrawer, {
          waitingNodes,
          cardStates: settledCardStates,
          submissionGuard: guard,
          submissionTick: 0,
          focusedNodeId: "node_b",
          transitionNotice: "",
          onSelectNode: () => undefined,
          onOpenConversation: () => undefined,
          onRetryLoad: () => undefined,
          onRefreshAfterSubmit: () => undefined,
          onMarkResolved: () => undefined,
          onClose: () => undefined,
        }),
      );
      await flushMicrotasks();
    });

    const roTabAfter = [...container!.querySelectorAll('[role="tab"]')].find(tab =>
      tab.textContent?.includes("只读节点"),
    )!;
    expect(roTabAfter.textContent).toContain("只读模式");
    expect(roTabAfter.textContent).not.toContain("已断开");
    expect(container!.querySelector(".teamwork-node-status")!.textContent).toContain("只读模式");
    expect(container!.textContent).toContain("当前主机为只读模式，无法提交回答。");
  });

  it("renders Scheme C 2-column side-by-side questions, owner-confirm badge, downstream subtitle, and preserves drafts on stopped/failed run (m1)", async () => {
    const qMsg: Message = {
      id: "msg_scheme_c",
      conversationId: "conv_video",
      authorId: "bot_claude",
      authorType: "bot",
      status: "complete",
      version: 1,
      createdAt: 1_700_000_000_000,
      blocks: [
        {
          type: "card",
          title: "视频方案与发布确认",
          elements: [
            {
              type: "form",
              extra: {
                tarocub_questions: {
                  version: 1,
                  requestId: "req_scheme_c",
                  questions: [
                    {
                      header: "成片时长",
                      question: "成片时长与节奏选哪一档？",
                      multiSelect: false,
                      required: true,
                      allowFreeText: true,
                      options: [
                        { label: "60 秒快节奏" },
                        { label: "3 分钟深度拆解" },
                      ],
                    },
                    {
                      header: "[本人确认] 发布方式",
                      question: "成片完成后是否自动进入发布？",
                      multiSelect: false,
                      required: true,
                      allowFreeText: false,
                      options: [
                        { label: "先看成片再手动确认" },
                        { label: "确认直接发布" },
                      ],
                    },
                  ],
                },
              },
              children: [
                {
                  type: "button",
                  name: "askq_submit",
                  text: "提交",
                  actionId: "act_scheme_c_submit",
                  extra: { form_action_type: "submit" },
                },
              ],
            },
          ],
        },
      ],
    };

    const mock = createMockHost({
      id: "host_mac",
      publicKey: "pk_mac",
      name: "macmini",
      cachedMessages: { conv_video: [qMsg] },
    });
    const videoNode = makeNode({
      id: "node_video",
      hostId: "host_mac",
      hostPublicKey: "pk_mac",
      hostName: "macmini",
      conversationId: "conv_video",
      conversationTitle: "视频制作",
    });
    const coverNode = makeNode({
      id: "node_cover",
      conversationId: "conv_cover",
      conversationTitle: "封面设计",
    });
    const publishNode = makeNode({
      id: "node_publish",
      conversationId: "conv_publish",
      conversationTitle: "发布准备",
    });
    const edges = [
      {
        id: "e1",
        fromNodeId: "node_video",
        toNodeId: "node_cover",
        relation: "handoff" as const,
        taskPrompt: "",
        mergePolicy: "all" as const,
        maxRounds: 2,
        payloadMode: "full_reply" as const,
        curveStyle: "auto" as const,
      },
      {
        id: "e2",
        fromNodeId: "node_cover",
        toNodeId: "node_publish",
        relation: "handoff" as const,
        taskPrompt: "",
        mergePolicy: "all" as const,
        maxRounds: 2,
        payloadMode: "full_reply" as const,
        curveStyle: "auto" as const,
      },
    ];

    const waitingNodes = extractWaitingTeamworkNodes(
      [videoNode, coverNode, publishNode],
      {
        id: "twr_sc",
        workflowId: "tw_sc",
        goal: "test",
        triggerMode: "manual",
        questionPolicy: "pause_branch",
        status: "running",
        startedAt: 1,
        nodeStates: {
          node_video: { status: "blocked", roundsCompleted: 0, pendingApproval: { messageId: qMsg.id } },
        },
        edgeStates: {},
        resolvedQuestions: [],
      },
      [mock.host],
    );
    const inspected = inspectTeamworkPendingMessage(qMsg);
    expect(inspected.status).toBe("pending");
    if (inspected.status !== "pending") return;

    const item = waitingNodes[0]!;
    const cardState: TeamworkPendingCardState = {
      status: "ready",
      kind: inspected.kind,
      message: inspected.message,
      cardMessage: inspected.cardMessage,
      questionData: inspected.questionData,
      questionActionId: inspected.questionActionId,
      approvalActions: inspected.approvalActions,
      fromCache: true,
    };
    const guard = new TeamworkInlineSubmissionGuard();
    const onOpenConversation = vi.fn();
    const onClose = vi.fn();
    const drafts: Record<string, Record<string, string | string[]>> = {
      [item.key]: { q0: "1", q0_other: "保留开场 5 秒原声" },
    };

    await act(async () => {
      root!.render(
        createElement(TeamworkInlineQuestionsDrawer, {
          waitingNodes,
          cardStates: { [item.key]: cardState },
          submissionGuard: guard,
          submissionTick: 0,
          focusedNodeId: videoNode.id,
          transitionNotice: "",
          nodes: [videoNode, coverNode, publishNode],
          edges,
          drafts,
          onSelectNode: () => undefined,
          onOpenConversation,
          onRetryLoad: () => undefined,
          onRefreshAfterSubmit: () => undefined,
          onMarkResolved: () => undefined,
          onClose,
        }),
      );
      await flushMicrotasks();
    });

    // Both questions are rendered side-by-side in 2-col grid with no "下一题" stepper.
    expect(container!.querySelector(".teamwork-focus-questions.is-two-col")).toBeTruthy();
    expect(container!.textContent).toContain("视频制作 (macmini) 正在等你回答 · 共 2 题");
    expect(container!.textContent).toContain("下游「封面设计」「发布准备」已暂停，等待你提交后自动继续");
    expect(container!.textContent).toContain("1. 成片时长与节奏选哪一档？");
    expect(container!.textContent).toContain("2. 成片完成后是否自动进入发布？");
    expect(container!.textContent).toContain("单选");
    expect(container!.textContent).toContain("本人确认 · 永不代答");
    expect(container!.textContent).toContain("以你的本人身份记入原对话，提交后继续下游节点");
    expect(container!.textContent).toContain("提交并继续");
    expect(container!.textContent).not.toContain("下一题");

    // Simulate run stopped while card is open (waitingNodes becomes empty, frozenSession preserves state!).
    await act(async () => {
      root!.render(
        createElement(TeamworkInlineQuestionsDrawer, {
          waitingNodes: [],
          cardStates: {},
          submissionGuard: guard,
          submissionTick: 0,
          focusedNodeId: videoNode.id,
          transitionNotice: "",
          nodes: [videoNode, coverNode, publishNode],
          edges,
          frozenSession: {
            runId: "twr_sc",
            item,
            cardState,
            termination: "stopped",
          },
          drafts,
          onSelectNode: () => undefined,
          onOpenConversation,
          onRetryLoad: () => undefined,
          onRefreshAfterSubmit: () => undefined,
          onMarkResolved: () => undefined,
          onClose,
        }),
      );
      await flushMicrotasks();
    });

    // Must show stopped banner, NEVER "已处理" / "工作流正在继续", and keep drafts visible!
    expect(container!.textContent).toContain("本次运行已停止，答案未提交，你填写的内容已保留");
    expect(container!.textContent).not.toContain("已处理");
    expect(container!.textContent).not.toContain("工作流正在继续");
    const noteEl = container!.querySelector('textarea[name="q0_other"]') as HTMLTextAreaElement;
    expect(noteEl.value).toBe("保留开场 5 秒原声");
    const submitBtn = [...container!.querySelectorAll("button")].find(b =>
      b.textContent?.includes("提交并继续"),
    )!;
    expect(submitBtn.disabled).toBe(true);

    // Open original conversation and Collapse buttons remain usable.
    const openConvBtn = [...container!.querySelectorAll("button")].find(b =>
      b.getAttribute("aria-label") === "打开原对话",
    )!;
    const collapseBtn = [...container!.querySelectorAll("button")].find(b =>
      b.getAttribute("aria-label") === "先收起",
    )!;
    expect(openConvBtn.disabled).toBe(false);
    expect(collapseBtn.disabled).toBe(false);
    openConvBtn.click();
    collapseBtn.click();
    expect(onOpenConversation).toHaveBeenCalledWith("host_mac", "conv_video");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mock.send).not.toHaveBeenCalled();

    // Also verify failed run banner preserves drafts without marking handled.
    await act(async () => {
      root!.render(
        createElement(TeamworkInlineQuestionsDrawer, {
          waitingNodes: [],
          cardStates: {},
          submissionGuard: guard,
          submissionTick: 0,
          focusedNodeId: videoNode.id,
          transitionNotice: "",
          nodes: [videoNode, coverNode, publishNode],
          edges,
          frozenSession: {
            runId: "twr_sc",
            item,
            cardState,
            termination: "failed",
          },
          drafts,
          onSelectNode: () => undefined,
          onOpenConversation,
          onRetryLoad: () => undefined,
          onRefreshAfterSubmit: () => undefined,
          onMarkResolved: () => undefined,
          onClose,
        }),
      );
      await flushMicrotasks();
    });
    expect(container!.textContent).toContain("本次运行失败，答案未提交，你填写的内容已保留");
    expect(container!.textContent).not.toContain("已处理");
    expect((container!.querySelector('textarea[name="q0_other"]') as HTMLTextAreaElement).value).toBe(
      "保留开场 5 秒原声",
    );
  });
});
