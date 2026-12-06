import { TEAMWORK_STOP_CAPABILITY } from "../../../src/client-protocol/teamwork-stop.js";
import { lazy, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CrossHostMessageGrantsCommand } from "../../../src/client-protocol/bot-message-grants.js";
import type { Conversation } from "../../../src/client-protocol/index.js";
import type { TeamworkWorkflow, TeamworkWorkflowConfig } from "../../../src/client-protocol/teamwork.js";
import type { AdhdHost } from "../../src/AdhdBoard.js";
import { botMessageHostId } from "../../src/bot-message-hosts.js";
import type { Bot, HubConnection } from "../../src/connection.js";
import { HubHttpError } from "../../src/http-error.js";
import { setLocale } from "../../src/i18n.js";
import { KeyboardShortcutsSettings } from "../../src/KeyboardShortcutsSettings.js";
import { teamworkRuntime } from "../../src/teamwork/runtime-manager.js";
import { teamworkStorageTarget } from "../../src/teamwork/storage.js";
import { TeamworkErrorBoundary } from "../../src/teamwork/TeamworkErrorBoundary.js";
import { TeamworkWorkspace } from "../../src/teamwork/TeamworkWorkspace.js";
import "../../src/styles.css";
import "../../src/brand-theme.css";
import "../../src/palette-tokens.css";
import "../../src/expressive-themes.css";
import "../../src/motion.css";
import "../../src/porcelain-details.css";

const query = new URLSearchParams(location.search);
const boundTitles = query.get("boundTitles") === "1";
const draftFixture = query.get("draftFixture") === "1";
const crowdedPicker = query.has("crowdedPicker");
const watchRun = query.get("watchRun") === "1";
const stopReceipt = query.get("stopReceipt") === "1";
const legacyStorage = query.get("legacyStorage") === "1";
const draftSaveError = query.get("draftSaveError");
const nodeChats = query.get("nodeChats");
if (query.get("lang") === "en") setLocale("en");
document.documentElement.dataset.theme = query.get("theme") ?? "light";
document.documentElement.dataset.palette = query.get("palette") ?? "mono";
document.documentElement.dataset.monoAccent = query.get("accent") ?? "warm-gray";

function checkDraftSave(config: TeamworkWorkflowConfig) {
  if (draftSaveError === "invalid" || (draftSaveError === "legacy" && Object.hasOwn(config, "draftGoal"))) {
    throw new HubHttpError(400, "invalid_request");
  }
  if (draftSaveError === "limit") throw new HubHttpError(409, "teamwork_limit");
}

const pkMac = btoa("mac-studio-public-key-fixture-01".padEnd(32, "."));
const pkWin = btoa("win-build-public-key-fixture-02".padEnd(32, "."));
const pkSrv = btoa("srv-cloud-public-key-fixture-03".padEnd(32, "."));
const hostIdMac = botMessageHostId(pkMac);
const hostIdWin = botMessageHostId(pkWin);
const hostIdSrv = botMessageHostId(pkSrv);

let grantRev = 1;
const revHex = (n: number) => n.toString(16).padStart(64, "0");
const winGrants: Array<{ sourceHost: string; sourceBot: string; targetBot: string }> =
  query.get("liveRun") === "1" || nodeChats || draftFixture
    ? [{ sourceHost: hostIdMac, sourceBot: "bot_codex", targetBot: "bot_claude" }]
    : [];

const makeBot = (id: string, name: string, engine: string): Bot =>
  ({ id, name, engine, model: "demo", effort: "high", online: 1, managed: 1 }) as unknown as Bot;

const macBots = [makeBot("bot_codex", "Codex 架构师", "codex"), makeBot("bot_kimi", "Kimi 总结员", "kimi")];
// The title scenario's text-only worker does not emit a Claude run journal.
const winBots = [makeBot("bot_claude", "Claude 构建审阅", boundTitles || draftFixture ? "codex" : "claude")];
const srvBots = [makeBot("bot_ds", "DeepSeek 数据分析", "deepseek")];

if (crowdedPicker) {
  for (const bots of [macBots, winBots]) bots.push(makeBot("bot_artist", "创作助手", "codex"));
}

type FixtureMessage = Record<string, unknown>;

/** A 1.7.0 Host without teamwork.background.v1 publishes a Claude turn as a
 * finished native run card: header, final markdown `md_0`, and `nativeRun`
 * (shape from proof/teamwork-device-s1-170/t2-journal.txt). These fixture
 * turns run no tools, so they have no process panel. */
function legacyClaudeRunReply(message: FixtureMessage, claudeBots: ReadonlySet<string>): FixtureMessage {
  const blocks = message.blocks as Array<{ type: string; text?: string }>;
  if (message.authorType !== "bot" || message.status !== "complete" || !claudeBots.has(String(message.authorId))
    || !blocks.length || blocks.some(block => block.type !== "text")) return message;
  const text = blocks.map(block => block.text ?? "").join("\n\n");
  const at = Number(message.createdAt);
  const layout = { direction: "vertical", padding: "12px 12px 12px 12px" };
  return {
    ...message,
    blocks: [{
      type: "card",
      summary: text,
      elements: [{ type: "markdown", text: "**已完成**" }, { type: "markdown", id: "md_0", text }],
      layout,
      extra: {
        schema: "2.0",
        config: { streaming_mode: false, update_multi: true, summary: { content: text } },
        body: layout,
        nativeRun: {
          version: 1, id: `run-${String(message.id)}`, revision: 1, phase: "done",
          startedAt: at, updatedAt: at, endedAt: at, count: 0, completed: 0, failed: 0, truncated: false,
        },
      },
    }],
  };
}

/** `?runJournal=missing`: the old Host has no journal for the reply's run, so
 * its `/run` read fails the way the Host's `run_not_found` 404 does. */
const runJournalMissing = query.get("runJournal") === "missing";

const seededWorkflows: TeamworkWorkflow[] = (watchRun || query.get("liveRun") === "1")
  ? [
      {
        id: "tw_live_flow",
        revision: "rev_live_1",
        name: "动态全链路仿真流",
        description: "Mac 架构 → Build PC 审阅（含 AskUserQuestion 自动代答 + 审查通过早停）",
        triggerMode: "manual",
        questionPolicy: "auto_resolve",
        layoutPreset: "horizontal",
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now() - 5_000,
        nodes: [
          {
            id: "node_mac_arch",
            kind: "conversation",
            hostId: "host_mac",
            hostPublicKey: pkMac,
            hostName: "Studio Mac",
            botId: "bot_codex",
            botName: "Codex 架构师",
            conversationId: "conv_arch",
            conversationTitle: "架构方案评审",
            role: "提出方案",
            x: 100,
            y: 180,
          },
          {
            id: "node_win_build",
            kind: "conversation",
            hostId: "host_win",
            hostPublicKey: pkWin,
            hostName: "Build PC",
            botId: "bot_claude",
            botName: "Claude 构建审阅",
            conversationId: "conv_build",
            conversationTitle: "Windows 编译测试",
            role: "审阅并验证",
            x: 520,
            y: 180,
          },
        ],
        edges: [
          {
            id: "edge_live_1",
            fromNodeId: "node_mac_arch",
            toNodeId: "node_win_build",
            relation: "review_loop",
            taskPrompt: "请审阅方案，通过后直接返回 LGTM",
            mergePolicy: "all",
            maxRounds: 3,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
          {
            id: "edge_live_back",
            fromNodeId: "node_win_build",
            toNodeId: "node_mac_arch",
            relation: "review_loop",
            taskPrompt: "如未通过则打回修改",
            mergePolicy: "all",
            maxRounds: 3,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
        ],
      },
    ]
  : query.get("seeded") === "1"
  ? [
      {
        id: "tw_demo_flow",
        revision: "rev_demo_1",
        name: "跨主机全自动发布流水线",
        description: "Mac 设计 → Windows 构建测试 → Cloud 分析 → Mac 汇总",
        triggerMode: "manual",
        questionPolicy: "auto_resolve",
        layoutPreset: "horizontal",
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 5_000,
        nodes: [
          {
            id: "node_mac_arch",
            kind: "conversation",
            hostId: "host_mac",
            hostPublicKey: pkMac,
            hostName: "Studio Mac",
            botId: "bot_codex",
            botName: "Codex 架构师",
            conversationId: "conv_arch",
            conversationTitle: "架构方案评审",
            role: "输出改动清单与验收标准",
            x: 80,
            y: 180,
          },
          {
            id: "node_win_build",
            kind: "bot",
            hostId: "host_win",
            hostPublicKey: pkWin,
            hostName: "Build PC",
            botId: "bot_claude",
            botName: "Claude 构建审阅",
            conversationId: "conv_build",
            conversationTitle: "Windows 编译测试",
            role: "执行编译与测试验证",
            x: 500,
            y: 68,
          },
          {
            id: "node_srv_data",
            kind: "conversation",
            hostId: "host_srv",
            hostPublicKey: pkSrv,
            hostName: "Cloud Server",
            botId: "bot_ds",
            botName: "DeepSeek 数据分析",
            conversationId: "conv_data",
            conversationTitle: "性能指标回归",
            role: "",
            x: 500,
            y: 296,
          },
          {
            id: "node_mac_sum",
            kind: "conversation",
            hostId: "host_mac",
            hostPublicKey: pkMac,
            hostName: "Studio Mac",
            botId: "bot_kimi",
            botName: "Kimi 总结员",
            conversationId: "conv_sum",
            conversationTitle: "发布说明汇总",
            role: "合并两路结果输出中文发布纪要",
            x: 920,
            y: 182,
          },
        ],
        edges: [
          {
            id: "edge_mac_win",
            fromNodeId: "node_mac_arch",
            toNodeId: "node_win_build",
            relation: "broadcast",
            taskPrompt: "按架构清单跑完 Windows 构建和回归测试",
            mergePolicy: "all",
            maxRounds: 2,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
          {
            id: "edge_mac_srv",
            fromNodeId: "node_mac_arch",
            toNodeId: "node_srv_data",
            relation: "broadcast",
            taskPrompt: "分析最新基准延迟与吞吐变化",
            mergePolicy: "all",
            maxRounds: 2,
            payloadMode: "summary",
            curveStyle: "auto",
          },
          {
            id: "edge_win_sum",
            fromNodeId: "node_win_build",
            toNodeId: "node_mac_sum",
            relation: "merge",
            taskPrompt: "汇总构建测试结果",
            mergePolicy: "all",
            maxRounds: 2,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
          {
            id: "edge_srv_sum",
            fromNodeId: "node_srv_data",
            toNodeId: "node_mac_sum",
            relation: "merge",
            taskPrompt: "合入性能回归结论",
            mergePolicy: "all",
            maxRounds: 2,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
        ],
        latestRun: {
          id: "twr_demo_1",
          workflowId: "tw_demo_flow",
          goal: "完成 Team work 跨主机回归验证并产出发布纪要",
          triggerMode: "manual",
          questionPolicy: "auto_resolve",
          status: "running",
          startedAt: Date.now() - 12_000,
          nodeStates: {
            node_mac_arch: { status: "completed", roundsCompleted: 1, outputExcerpt: "已输出 4 项改动检查清单", fullOutput: "已输出 4 项改动检查清单与边界测试要求。" },
            node_win_build: { status: "running", roundsCompleted: 0, pendingApproval: { messageId: "msg_appr_1", title: "允许执行构建脚本" } },
            node_srv_data: { status: "disconnected", roundsCompleted: 0 },
            node_mac_sum: { status: "idle", roundsCompleted: 0 },
          },
          edgeStates: {
            edge_mac_win: { status: "running", transfers: 1 },
            edge_mac_srv: { status: "disconnected", transfers: 0 },
            edge_win_sum: { status: "idle", transfers: 0 },
            edge_srv_sum: { status: "disconnected", transfers: 0 },
          },
          resolvedQuestions: [
            {
              id: "twq_demo_1",
              nodeId: "node_mac_arch",
              nodeLabel: "Codex 架构师 (Studio Mac)",
              header: "持久化存储",
              question: "工作流配置优先写入 Hub SQLite 还是仅存本地？",
              chosenAnswer: "Hub SQLite + 本地兜底（推荐）",
              rationale: "Selected the recommended option automatically to avoid blocking the workflow.",
              assumptions: ["默认启用 Hub 持久化与本地离线兜底，保证多端同步。"],
              strategy: "recommended_option",
              resolvedAt: Date.now() - 8_000,
            },
          ],
        },
      },
    ]
  : [];

// Edge-routing scenarios: cards in a row, a stack, a fan-out/fan-in and a ring.
const layoutScenario = query.get("layout");
if (layoutScenario) {
  const node = (id: string, title: string, x: number, y: number) => ({
    id, kind: "conversation" as const, hostId: "host_mac", hostPublicKey: pkMac, hostName: "Studio Mac",
    botId: "bot_codex", botName: "Codex 架构师", conversationId: `conv_${id}`, conversationTitle: title, role: "", x, y,
  });
  const edge = (fromNodeId: string, toNodeId: string) => ({
    id: `edge_${fromNodeId}_${toNodeId}`, fromNodeId, toNodeId, relation: "handoff" as const, taskPrompt: "",
    mergePolicy: "all" as const, maxRounds: 2, payloadMode: "full_reply" as const, curveStyle: "auto" as const,
  });
  const scenarios: Record<string, Pick<TeamworkWorkflow, "layoutPreset" | "nodes" | "edges">> = {
    cycles: {
      layoutPreset: "ring",
      nodes: [node("a", "拟定方案", 480, 60), node("b", "审查方案", 160, 420), node("c", "整理结果", 800, 420)],
      edges: [edge("a", "b"), edge("b", "a"), edge("b", "c"), edge("c", "b")],
    },
    row: {
      layoutPreset: "horizontal",
      nodes: [node("a", "发布纪要", 80, 220), node("b", "代码评审", 500, 220), node("c", "需求拆解", 920, 220)],
      edges: [edge("c", "b"), edge("b", "a"), edge("c", "a")],
    },
    stack: {
      layoutPreset: "vertical",
      nodes: [node("a", "发布纪要", 420, 60), node("b", "代码评审", 420, 320), node("c", "需求拆解", 420, 580)],
      edges: [edge("b", "a"), edge("c", "b"), edge("c", "a")],
    },
    fan: {
      layoutPreset: "horizontal",
      nodes: [
        node("src", "需求拆解", 40, 330),
        ...[0, 1, 2, 3].map(i => node(`m${i}`, ["接口设计", "界面设计", "数据迁移", "测试计划"][i]!, 460, 30 + i * 200)),
        node("sink", "发布纪要", 880, 330),
      ],
      edges: [0, 1, 2, 3].flatMap(i => [edge("src", `m${i}`), edge(`m${i}`, "sink")]),
    },
    // Two inputs join a card that hands off to a reviewer below it, and the
    // reviewer loops back.
    review: {
      layoutPreset: "free",
      nodes: [node("a", "发布纪要", 420, 40), node("d", "接口设计", 860, 40), node("b", "代码评审", 420, 300), node("c", "需求拆解", 420, 560)],
      edges: [edge("a", "b"), edge("d", "b"), edge("b", "c"), { ...edge("c", "b"), relation: "review_loop" as const }],
    },
    ring: {
      layoutPreset: "ring",
      nodes: [node("a", "需求拆解", 480, 60), node("b", "代码评审", 160, 420), node("c", "发布纪要", 800, 420)],
      edges: [edge("a", "b"), edge("b", "c"), edge("a", "c")],
    },
  };
  const scenario = scenarios[layoutScenario]!;
  seededWorkflows.splice(0, seededWorkflows.length, {
    id: "tw_layout", revision: "rev_layout_1", name: `Layout ${layoutScenario}`, description: "", triggerMode: "manual",
    questionPolicy: "auto_resolve", createdAt: Date.now() - 10_000, updatedAt: Date.now() - 5_000, ...scenario,
  } as TeamworkWorkflow);
}

if (watchRun) {
  const workflow = seededWorkflows[0]!;
  workflow.triggerMode = "watch";
  workflow.edges = [{ ...workflow.edges[0]!, relation: "handoff" }];
  workflow.nodes[1] = {
    ...workflow.nodes[1]!, hostId: "host_mac", hostPublicKey: pkMac, hostName: "Studio Mac",
    botId: "bot_kimi", botName: "Kimi 总结员", conversationId: "conv_sum", conversationTitle: "发布说明汇总",
  };
}
if (boundTitles) {
  // A saved automatic binding and a manually linked chat, ready for a fresh run.
  const workflow = seededWorkflows[0]!;
  workflow.nodes = [{ ...workflow.nodes[0]!, kind: "bot" }, { ...workflow.nodes[1]!, kind: "conversation" }];
  workflow.edges = [];
  workflow.latestRun = undefined;
}
let workflowStore = [...seededWorkflows];
let holdWinGrant: Promise<void> | undefined;
window.addEventListener("teamwork-hold-grant", () => {
  holdWinGrant = new Promise(resolve => window.addEventListener("teamwork-release-grant", () => resolve(), { once: true }));
});

function makeConnection(kind: "mac" | "win" | "srv", online: boolean): HubConnection {
  const bots = kind === "mac" ? macBots : kind === "win" ? winBots : srvBots;
  const listeners = new Set<() => void>();
  const messageMap = new Map<string, Array<Record<string, unknown>>>();
  const createdChats = new Map<string, Conversation>();
  let lostCreateReplies = kind !== "win" ? 0 : nodeChats === "archive-retry" ? 2 : nodeChats === "retry" ? 1 : 0;
  const findChat = (id: string) => hosts.find(host => host.host.id === `host_${kind}`)?.directory?.conversations.find(chat => chat.id === id);
  if (nodeChats) {
    window.addEventListener("teamwork-archive-node-chat", event => {
      const chat = findChat((event as CustomEvent<string>).detail);
      if (chat) chat.archived = true;
    });
  }
  const notify = () => listeners.forEach(fn => fn());
  const claudeBots = new Set(bots.filter(bot => bot.engine === "claude").map(bot => bot.id));
  const readMessages = (conversationId: string) =>
    (messageMap.get(conversationId) ?? []).map(message => legacyClaudeRunReply(message, claudeBots));
  if (watchRun && kind === "mac") {
    window.addEventListener("teamwork-watch-fixture", event => {
      const phase = (event as CustomEvent<string>).detail;
      const row = (id: string, conversationId: string, content: Record<string, unknown> = {}) => ({
        id, conversationId, authorType: "bot", authorId: "bot_codex", status: "complete", version: 1,
        createdAt: Date.now(), blocks: [{ type: "text", text: id }], ...content,
      });
      const source = messageMap.get("conv_arch") ?? [];
      messageMap.set("conv_arch", source);
      if (phase === "start") {
        source.push(
          row("request_first", "conv_arch", { authorType: "user", authorId: "owner" }),
          row("wrong-group-bot", "conv_arch", { replyTo: "request_first", authorId: "bot_kimi" }),
          row("intermediate-text", "conv_arch", { replyTo: "request_first" }),
          row("final-first", "conv_arch", { replyTo: "request_first", status: "streaming" }),
          row("consultation_request", "conv_arch", { authorType: "user", authorId: "owner", clientMsgId: "twupq_browser" }),
          row("consultation-reply", "conv_arch", { replyTo: "consultation_request" }),
        );
      } else if (phase === "finish-first") {
        source.find(message => message.id === "final-first")!.status = "complete";
      } else if (phase === "finish-second") {
        source.push(
          row("request_second", "conv_arch", { authorType: "user", authorId: "owner" }),
          row("final-second", "conv_arch", { replyTo: "request_second" }),
        );
      } else if (phase === "finish-downstream") {
        const target = messageMap.get("conv_sum")!;
        const request = target[0]!;
        target.push(row("downstream-reply", "conv_sum", { authorId: "bot_kimi", replyTo: request.id }));
      }
      notify();
    });
  }

  const connection = {
    identity: { hubPublicKey: kind === "mac" ? pkMac : kind === "win" ? pkWin : pkSrv },
    teamworkAvailable: !legacyStorage,
    isReadOnly: false,
    state: {
      ...(stopReceipt ? { hostCapabilities: [TEAMWORK_STOP_CAPABILITY] } : {}),
      status: online ? "online" : "offline",
      user: { id: query.get("fixtureOwner") ?? "owner", name: "Owner", role: "owner" },
      bots,
      deletedBots: [],
      avatars: crowdedPicker && kind === "win"
        ? [{ kind: "group", id: "conv_art", revision: 1, hasImage: true }]
        : [],
      conversationAvatarsAvailable: crowdedPicker,
    },
    avatarBlob: async () => {
      const image = await fetch(new URL("../../src/assets/bot-avatars/whale.webp", import.meta.url));
      return image.blob();
    },
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    cache: {
      messages: async (conversationId: string) => readMessages(conversationId),
    },
    send: async (frame: Record<string, unknown>) => {
      const convId = String(frame.conversationId ?? "");
      if (nodeChats && findChat(convId)?.archived) throw new Error("conversation_archived");
      const list = messageMap.get(convId) ?? [];
      messageMap.set(convId, list);
      if (boundTitles && frame.type === "conversation.rename") {
        window.dispatchEvent(new Event("teamwork-title-rename"));
      }
      if (frame.type === "message.send") {
        window.dispatchEvent(new CustomEvent("teamwork-fixture-send", { detail: convId }));
        const userMsgId = `msg_u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        list.push({
          id: userMsgId,
          conversationId: convId,
          authorId: "owner",
          authorType: "user",
          clientMsgId: frame.clientMsgId,
          status: "complete",
          version: 1,
          createdAt: Date.now(),
          blocks: [{ type: "text", text: String(frame.text ?? "") }],
        });
        if (query.has("assistant") && String(frame.clientMsgId).startsWith("twedit_")) {
          window.dispatchEvent(new CustomEvent("teamwork-assistant-input", { detail: { text: frame.text, conversationId: convId, host: kind } }));
          window.addEventListener("teamwork-assistant-answer", event => {
            const { text, authorId } = (event as CustomEvent<{ text: string; authorId: string }>).detail;
            list.push({ id: "reply_" + userMsgId, conversationId: convId, authorId,
              authorType: "bot", replyTo: userMsgId, status: "complete", version: 1, createdAt: Date.now(),
              blocks: [{ type: "text", text }] });
            notify();
          }, { once: true });
          notify();
          return;
        }
        if (boundTitles || draftFixture) {
          list.push({
            id: `reply_${userMsgId}`, conversationId: convId, authorType: "bot", authorId: String((frame.mentions as string[])[0]),
            replyTo: userMsgId, status: "complete", version: 1, createdAt: Date.now(),
            blocks: [{ type: "text", text: draftFixture ? "LGTM. Synthetic check complete." : "Fixture output" }],
          });
          window.dispatchEvent(new CustomEvent("teamwork-title-dispatch", { detail: convId }));
          notify();
          return;
        }
        notify();
        if (nodeChats && (convId === "conv_sum" || convId.startsWith("conv_new_"))) {
          const botId = [...createdChats.values()].find(chat => chat.id === convId)?.botIds[0] ?? "bot_kimi";
          list.push({
            id: `reply_${userMsgId}`, conversationId: convId, authorId: botId, authorType: "bot",
            replyTo: userMsgId, status: "complete", version: 1, createdAt: Date.now(),
            blocks: [{ type: "text", text: "Node finished" }],
          });
          notify();
        } else if (watchRun && convId === "conv_sum") {
          window.dispatchEvent(new CustomEvent("teamwork-watch-handoff", { detail: String(frame.text ?? "") }));
        } else if (convId === "conv_arch") {
          // A manual turn can finish in the same conversation while Team work is waiting.
          list.push({
            id: `msg_other_${userMsgId}`,
            conversationId: convId,
            authorId: "bot_codex",
            authorType: "bot",
            replyTo: "msg_unrelated_manual_turn",
            status: "complete",
            version: 1,
            createdAt: Date.now(),
            blocks: [{ type: "text", text: "Unrelated manual reply" }],
          });
          notify();
          // Simulate Node 1 emitting an AskUserQuestion card mid-turn!
          setTimeout(() => {
            list.push({
              id: "msg_q_live_1",
              conversationId: convId,
              authorId: "bot_codex",
              authorType: "bot",
              replyTo: userMsgId,
              status: "streaming",
              version: 1,
              createdAt: Date.now(),
              blocks: [
                {
                  type: "card",
                  elements: [
                    {
                      type: "form",
                      extra: {
                        tarocub_questions: {
                          version: 1,
                          requestId: "req_live_q1",
                          questions: [
                            {
                              header: "部署模式",
                              question: "默认采用哪种持久化方案？",
                              multiSelect: false,
                              required: true,
                              allowFreeText: true,
                              options: [
                                { label: "仅内存" },
                                { label: "SQLite 持久化（推荐）", description: "跨重启保留" },
                              ],
                            },
                          ],
                        },
                      },
                      children: [
                        { type: "button", name: "askq_submit", actionId: "act_live_submit_1", label: "提交", extra: { form_action_type: "submit" } },
                      ],
                    },
                  ],
                },
              ],
            });
            notify();
          }, 120);
        } else if (convId === "conv_build") {
          // Simulate Node 2 completing with explicit review approval (triggers review_loop early exit!)
          setTimeout(() => {
            list.push({
              id: `msg_b_win_${Date.now()}`,
              conversationId: convId,
              authorId: "bot_claude",
              authorType: "bot",
              replyTo: userMsgId,
              status: "complete",
              version: 1,
              createdAt: Date.now(),
              // `?reviewVerdict=changes` asks for another round, so the return edge would run.
              blocks: [{ type: "text", text: query.get("reviewVerdict") === "changes"
                ? "Windows 构建有 2 项测试失败，请修改后再提交审阅。"
                : "Windows 构建与测试全部通过，LGTM，无需修改！" }],
            });
            notify();
          }, 180);
        }
      } else if (frame.type === "interaction.submit" && convId === "conv_arch") {
        // Mark question form resolved & emit Node 1 final answer!
        if (query.get("revokeBeforeHandoff") === "1") winGrants.length = 0;
        const qMsg = list.find(m => m.id === frame.messageId);
        if (qMsg) {
          qMsg.status = "complete";
          qMsg.blocks = [{ type: "text", text: "已收到自动代答：SQLite 持久化（推荐）" }];
        }
        list.push({
          id: `msg_b_mac_${Date.now()}`,
          conversationId: convId,
          authorId: "bot_codex",
          authorType: "bot",
          replyTo: qMsg?.replyTo,
          status: "complete",
          version: 1,
          createdAt: Date.now(),
          blocks: [{ type: "text", text: "架构方案已定稿，已按 SQLite 持久化生成交付清单。" }],
        });
        notify();
      }
    },
    createConversation: async (frame: { clientActionId: string; title: string; botIds: string[] }) => {
      const prior = createdChats.get(frame.clientActionId);
      const chat: Conversation = prior ?? {
        id: `conv_new_${kind}_${createdChats.size + 1}`,
        type: "direct", title: frame.title, botIds: frame.botIds,
        ownerId: "owner", archived: false, createdAt: Date.now(),
      };
      if (!prior) {
        createdChats.set(frame.clientActionId, chat);
        hosts.find(host => host.host.id === `host_${kind}`)!.directory!.conversations.push(chat);
      }
      window.dispatchEvent(new CustomEvent("teamwork-node-chat", {
        detail: { host: kind, id: chat.id, title: chat.title, action: frame.clientActionId },
      }));
      if (!prior && lostCreateReplies > 0) {
        lostCreateReplies--;
        throw new Error("fixture_lost_create_receipt");
      }
      return chat;
    },
    http: async (route: string, init?: { method?: string; body?: string }) => {
      if (stopReceipt && route === "/api/teamworks/dispatch") {
        document.documentElement.dataset.scopedDispatch = JSON.parse(init?.body ?? "{}").teamworkWork.scopeId;
        return { messageId: "fixture_held_input" };
      }
      if (route === "/api/teamworks/attest") {
        const body = JSON.parse(init?.body ?? "{}");
        return { fixtureSourceHost: kind, botId: body.sourceBot, digest: body.digest };
      }
      if (route === "/api/teamworks/handoff") {
        const { intent, proofs } = JSON.parse(init?.body ?? "{}");
        if (kind === "win" && !proofs.every((proof: { botId: string }) =>
          winGrants.some(grant => grant.sourceBot === proof.botId && grant.targetBot === intent.targetBot))) {
          throw new Error("teamwork_cross_host_grant_required");
        }
        await connection.send({ v: 1, type: "message.send", clientMsgId: intent.clientMsgId,
          conversationId: intent.conversationId, text: intent.text, attachments: intent.attachments, mentions: [intent.targetBot] });
        return { messageId: intent.clientMsgId };
      }
      if (route === "/api/teamworks") {
        if (init?.method === "POST") {
          const body = JSON.parse(init.body ?? "{}");
          checkDraftSave(body.config);
          const created: TeamworkWorkflow = {
            ...body.config,
            id: `tw_${Date.now().toString(36)}`,
            revision: `rev_${Date.now().toString(36)}`,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          workflowStore = [created, ...workflowStore];
          window.dispatchEvent(new CustomEvent("teamwork-fixture-saved", { detail: created }));
          return created;
        }
        return { items: workflowStore };
      }
      if (route.startsWith("/api/teamworks/")) {
        const id = route.split("/")[3]!;
        if (stopReceipt && route.endsWith("/stop")) {
          const run = workflowStore.find(w => w.id === id)?.latestRun;
          if (!run || route.split("/")[5] !== run.id || !JSON.parse(init?.body ?? "{}").cancellationReceipt) {
            throw new Error("fixture_stop_scope_mismatch");
          }
          return { ...run, status: "stopped", cancellation: { cancelled: 2, pending: 1, unsupported: 1, unattributed: 1, settled: 0 } };
        }
        if (route.endsWith("/runs")) {
          const body = JSON.parse(init?.body ?? "{}");
          workflowStore = workflowStore.map(w => w.id === id ? { ...w, latestRun: body.run } : w);
          return body.run;
        }
        if (init?.method === "PUT") {
          const body = JSON.parse(init.body ?? "{}");
          checkDraftSave(body.config);
          const existing = workflowStore.find(w => w.id === id);
          const updated: TeamworkWorkflow = {
            ...body.config,
            id,
            revision: `rev_${Date.now().toString(36)}`,
            createdAt: existing?.createdAt ?? Date.now(),
            updatedAt: Date.now(),
          };
          workflowStore = [updated, ...workflowStore.filter(w => w.id !== id)];
          window.dispatchEvent(new CustomEvent("teamwork-fixture-saved", { detail: updated }));
          return updated;
        }
        if (init?.method === "DELETE") {
          workflowStore = workflowStore.filter(w => w.id !== id);
          return { ok: true };
        }
        const wf = workflowStore.find(w => w.id === id);
        return { workflow: wf, runs: wf?.latestRun ? [wf.latestRun] : [] };
      }
      if (route === "/api/bot-messages/cross-host-grants") {
        window.dispatchEvent(new CustomEvent("teamwork-grant-read", { detail: kind }));
        if (kind === "win") {
          const snapshot = {
            revision: revHex(grantRev),
            host: { id: hostIdWin, name: "Build PC" },
            hosts: [
              { id: hostIdMac, name: "Studio Mac", available: true },
              { id: hostIdSrv, name: "Cloud Server", available: true },
            ],
            bots: [{ id: "bot_claude", name: "Claude 构建审阅", online: true }],
            grants: [...winGrants],
          };
          const hold = holdWinGrant;
          holdWinGrant = undefined;
          if (hold) await hold;
          window.dispatchEvent(new CustomEvent("teamwork-win-grant-reply", { detail: Boolean(hold) }));
          return snapshot;
        }
        return {
          revision: revHex(grantRev),
          host: { id: hostIdMac, name: "Studio Mac" },
          hosts: [
            { id: hostIdWin, name: "Build PC", available: true },
            { id: hostIdSrv, name: "Cloud Server", available: true },
          ],
          bots: [
            { id: "bot_codex", name: "Codex 架构师", online: true },
            { id: "bot_kimi", name: "Kimi 总结员", online: true },
          ],
          grants: [
            { sourceHost: hostIdWin, sourceBot: "bot_claude", targetBot: "bot_kimi" },
            ...(query.get("liveRun") === "1"
              ? [{ sourceHost: hostIdWin, sourceBot: "bot_claude", targetBot: "bot_codex" }]
              : []),
          ],
        };
      }
      if (route === "/api/agent-buses") return { items: [] };
      const runRoute = /^\/api\/messages\/([\w-]{1,128})\/run\?/.exec(route);
      if (runRoute) {
        const message = [...messageMap.keys()].flatMap(readMessages).find(entry => entry.id === runRoute[1]);
        const hasRun = (message?.blocks as Array<{ extra?: { nativeRun?: unknown } }> | undefined)
          ?.some(block => block.extra?.nativeRun);
        if (!hasRun || runJournalMissing) throw new Error("run_not_found");
        // A foreground turn without background tasks: `q=background` matches nothing.
        return { entries: [], files: [], next: null, previous: null, expired: false };
      }
      return {};
    },
    saveCrossHostMessageGrants: async (command: CrossHostMessageGrantsCommand) => {
      for (const ch of command.changes) {
        const idx = winGrants.findIndex(
          g => g.sourceHost === command.sourceHost && g.sourceBot === command.sourceBot && g.targetBot === ch.targetBot,
        );
        if (ch.allowed && idx < 0) {
          winGrants.push({ sourceHost: command.sourceHost, sourceBot: command.sourceBot, targetBot: ch.targetBot });
        } else if (!ch.allowed && idx >= 0) {
          winGrants.splice(idx, 1);
        }
      }
      grantRev++;
      return {
        revision: revHex(grantRev),
        host: { id: hostIdWin, name: "Build PC" },
        hosts: [{ id: hostIdMac, name: "Studio Mac", available: true }],
        bots: [{ id: "bot_claude", name: "Claude 构建审阅", online: true }],
        grants: [...winGrants],
      };
    },
  } as unknown as HubConnection;
  return connection;
}

const hosts: AdhdHost[] = [
  {
    host: { id: "host_mac", registrationId: "reg_mac", name: "Studio Mac", publicKey: pkMac, state: "ready" },
    connection: makeConnection("mac", true),
    directory: {
      bots: macBots,
      conversations: [
        { id: "conv_arch", type: watchRun ? "group" : "direct", title: "架构方案评审", botIds: watchRun ? ["bot_codex", "bot_kimi"] : ["bot_codex"], archived: false, createdAt: 1 },
        { id: "conv_sum", type: "direct", title: "发布说明汇总", botIds: ["bot_kimi"], archived: false, createdAt: 2 },
      ],
      pins: [],
      globalPins: [],
      activity: {},
    },
    blocked: false,
    local: true,
  },
  {
    host: { id: "host_win", registrationId: "reg_win", name: "Build PC", publicKey: pkWin, state: "ready" },
    connection: makeConnection("win", true),
    directory: {
      bots: winBots,
      conversations: [
        { id: "conv_build", type: "direct", title: "Windows 编译测试", botIds: ["bot_claude"], archived: false, createdAt: 3 },
      ],
      pins: [],
      globalPins: [],
      activity: {},
    },
    blocked: false,
    local: false,
  },
  {
    host: { id: "host_srv", registrationId: "reg_srv", name: "Cloud Server", publicKey: pkSrv, state: "ready" },
    connection: makeConnection("srv", query.get("srvOffline") !== "1"),
    directory: {
      bots: srvBots,
      conversations: [
        { id: "conv_data", type: "direct", title: "性能指标回归", botIds: ["bot_ds"], archived: false, createdAt: 4 },
      ],
      pins: [],
      globalPins: [],
      activity: {},
    },
    blocked: false,
    local: false,
  },
] as unknown as AdhdHost[];

if (crowdedPicker) {
  for (const host of hosts.slice(0, 2)) {
    const directory = host.directory!;
    const chats = directory.conversations;
    directory.activity.conv_notes_1 = { at: 200, lastMessageAt: 200, unread: {}, preview: "", lastContentSeq: 1 };
    for (let n = 1; n <= 160; n++) {
      chats.push({ id: `conv_notes_${n}`, type: "direct", title: `设计笔记 ${n}`, botIds: ["bot_artist"], ownerId: "owner", archived: false, createdAt: n });
    }
    chats.push({ id: "conv_art", type: "direct", title: "夏季海报", botIds: ["bot_artist"], ownerId: "owner", archived: false, createdAt: 100 });
  }
}

if (boundTitles) {
  for (const { connection } of hosts) {
    if (!connection) continue;
    const create = connection.createConversation.bind(connection);
    connection.createConversation = (...args) => {
      window.dispatchEvent(new Event("teamwork-title-allocation"));
      return create(...args);
    };
  }
}
teamworkRuntime.setHostsProvider(() => hosts);
const fixtureTarget = teamworkStorageTarget(hosts[query.get("fixtureHost") === "win" ? 1 : 0]?.connection);
if (legacyStorage && fixtureTarget.key) {
  const key = `tarobird:teamwork:workflows:v1:${fixtureTarget.key}`;
  if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(seededWorkflows));
}

/** Set by "teamwork-crash-fixture-always": every render fails, retries too. */
let crashAlways = false;

/** Throws during render after a "teamwork-crash-fixture" event. */
function CrashOnEvent() {
  const [crash, setCrash] = useState(false);
  useEffect(() => {
    const fail = () => setCrash(true);
    const failAlways = () => { crashAlways = true; setCrash(true); };
    window.addEventListener("teamwork-crash-fixture", fail);
    window.addEventListener("teamwork-crash-fixture-always", failAlways);
    return () => {
      window.removeEventListener("teamwork-crash-fixture", fail);
      window.removeEventListener("teamwork-crash-fixture-always", failAlways);
    };
  }, []);
  if (crash || crashAlways) throw new Error("fixture render failure");
  return null;
}

/** `?importFailure=1`: Team work code that fails to load, as after a lost chunk. */
const FailedImport = lazy(() => Promise.reject(new TypeError("Failed to fetch dynamically imported module: fixture")));

/** `?blank=1` opens a new draft the way the sidebar's 新建 does, and keeps the
 * opener's choice the way HostApp does, so a remount can be checked. */
const blankDraft = query.get("blank") === "1";

function AppFixture() {
  const [closed, setClosed] = useState(false);
  const [selection, setSelection] = useState<{ id?: string; blank: boolean }>({ blank: blankDraft });
  const [mount, setMount] = useState(0);
  const [opened, setOpened] = useState("");
  const [canvasHosts, setCanvasHosts] = useState(hosts);
  useEffect(() => {
    const update = (event: Event) => {
      const mode = (event as CustomEvent<string>).detail;
      if (mode === "grant") winGrants.push({ sourceHost: hostIdMac, sourceBot: "bot_codex", targetBot: "bot_claude" });
      if (mode === "revoke") winGrants.length = 0;
      setCanvasHosts(previous => previous.map(host => {
        if (host.host.id !== "host_win") return { ...host };
        if (mode === "connection") return { ...host, connection: makeConnection("win", true) };
        if (mode === "user") host.connection!.state.user = { ...host.connection!.state.user!, id: "other_owner" };
        return { ...host };
      }));
    };
    const updateTitle = (event: Event) => {
      const { hostId, conversationId, title, offline, hidden, blocked, missingDirectory } = (event as CustomEvent<{
        hostId: string; conversationId: string; title: string;
        offline?: boolean; hidden?: true; blocked?: boolean; missingDirectory?: boolean;
      }>).detail;
      setCanvasHosts(previous => previous.map(host => {
        if (host.host.id !== hostId) return host;
        const directory = host.directory ?? hosts.find(entry => entry.host.id === hostId)!.directory!;
        host.connection!.state.status = offline ? "offline" : "online";
        return {
          ...host, blocked: !!blocked, directory: missingDirectory ? undefined : {
            ...directory, conversations: directory.conversations.map(chat => chat.id === conversationId ? { ...chat, title, hidden } : chat),
          },
        };
      }));
    };
    window.addEventListener("teamwork-refresh-fixture", update);
    if (boundTitles) window.addEventListener("teamwork-bound-title-fixture", updateTitle);
    return () => {
      window.removeEventListener("teamwork-refresh-fixture", update);
      window.removeEventListener("teamwork-bound-title-fixture", updateTitle);
    };
  }, []);
  if (query.get("shortcuts") === "1") return <KeyboardShortcutsSettings active />;
  if (closed) return <div data-testid="closed-state">
    {draftFixture ? <button onClick={() => setClosed(false)}>Reopen fixture</button> : "closed"}
  </div>;
  if (boundTitles && opened) return (
    <div>
      <span data-testid="opened-conv">{opened}</span>
      <button data-testid="return-to-teamwork" onClick={() => setOpened("")}>Return to Teamwork</button>
    </div>
  );
  return (
    <>
      {opened && <div data-testid="opened-conv" style={{ position: "fixed", top: 4, left: 4, zIndex: 99 }}>{opened}</div>}
      {query.get("keyboard") === "1" && <button data-testid="outside-canvas" style={{ position: "fixed", zIndex: 99 }}>Outside canvas</button>}
      {(blankDraft || boundTitles) && <button data-testid="remount" style={{ position: "fixed", left: 4, bottom: 4, zIndex: 99 }} onClick={() => setMount(n => n + 1)}>remount</button>}
      <TeamworkErrorBoundary close={() => setClosed(true)}>
      <CrashOnEvent />
      {query.get("importFailure") === "1" && <Suspense fallback={null}><FailedImport /></Suspense>}
      <TeamworkWorkspace
        key={mount}
        target={fixtureTarget}
        hosts={canvasHosts}
        activeHostId="host_mac"
        initialWorkflowId={
          blankDraft ? selection.id :
          watchRun || query.get("liveRun") === "1"
            ? "tw_live_flow"
            : query.get("seeded") === "1"
              ? "tw_demo_flow"
              : layoutScenario
                ? "tw_layout"
                : undefined
        }
        startBlank={blankDraft && selection.blank}
        showing={blankDraft ? id => setSelection({ id, blank: false }) : undefined}
        close={() => setClosed(true)}
        openConversation={(hostId, conversationId) => setOpened(`${hostId}:${conversationId}`)}
      />
      </TeamworkErrorBoundary>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<AppFixture />);
