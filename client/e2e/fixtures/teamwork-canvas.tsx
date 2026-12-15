import { TEAMWORK_CONTINUE_CAPABILITY } from "../../../src/client-protocol/teamwork-participant.js";
import { teamworkContinuation } from "../../../src/client-protocol/teamwork.js";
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
import { teamworkInputClientMsgId } from "../../src/teamwork/orchestrator.js";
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
const pastGoalsMode = query.get("pastGoals");
const pastGoals = Boolean(pastGoalsMode && pastGoalsMode !== "0");
const disconnect = query.get("disconnect");
const failedRun = query.get("failedRun") === "1" || Boolean(disconnect);
const groupChat = query.get("groupChat") === "1";
const stopReceipt = query.get("stopReceipt") === "1";
const legacyStorage = query.get("legacyStorage") === "1";
const inlineQuestions = query.get("inlineQuestions") === "1";
const showcaseInline = query.get("showcase") === "1";
// The publish node ended its turn with a plain-text question instead of a card.
const textReply = showcaseInline && query.get("textReply") === "1";
const TEXT_REPLY_ASK = "草稿已经填好：视频已 Ready，正文是那一行原文。\n\n点 Post 会用你的账号公开发帖，发之前要你确认。**回我一个「发」我就点 Post**；要改正文就直接告诉我。";
const multiWaiting = query.get("multiWaiting") === "1";
const uncachedInline = query.get("uncached") === "1";
const unboundHostRunner = query.get("unboundHostRunner") === "1";
const readOnlyWin = query.get("readOnlyWin") === "1";
const draftSaveError = query.get("draftSaveError");
const nodeChats = query.get("nodeChats");
const lang = query.get("lang");
if (lang === "en" || lang === "ja" || lang === "zh") setLocale(lang);
const langParam = lang;
const resolvedLang = langParam === "en" || langParam === "ja" ? langParam : "zh";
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
  query.get("liveRun") === "1" || failedRun || nodeChats || draftFixture || inlineQuestions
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

const SHOWCASE_COPY = {
  zh: {
    workflowName: "内容制作流水线",
    goal: "制作本周新品介绍短片，生成封面并准备发布文案",
    n1: "需求整理",
    n2: "视频制作",
    n3: "封面设计",
    n4: "发布准备",
    edge1: "已交接",
    edge2: "制作封面",
    edge3: "准备发布",
    cardTitle: "视频方案与发布确认",
    q1Header: "成片时长",
    q1: "成片时长与节奏选哪一档？",
    q1Opts: ["60 秒快节奏", "3 分钟深度拆解", "先出 15 秒样片"],
    q2Header: "[本人确认] 发布方式",
    q2: "成片完成后是否自动进入发布？",
    q2Opts: ["先看成片再手动确认", "确认直接发布"],
    placeholder: "补充说明（可选，例如：开场 5 秒保留原声，字幕用白底黑字…）",
  },
  en: {
    workflowName: "Content Production Pipeline",
    goal: "Produce this week's product launch clip, design cover art, and prepare release copy",
    n1: "Brief & Outline",
    n2: "Video Production",
    n3: "Cover Design",
    n4: "Publish Prep",
    edge1: "Handed off",
    edge2: "Design cover",
    edge3: "Prepare release",
    cardTitle: "Video Format & Publish Check",
    q1Header: "Video Length",
    q1: "Which video length and pacing do you prefer?",
    q1Opts: ["60s fast cut", "3-min deep dive", "15s preview first"],
    q2Header: "[本人确认] Publish Mode",
    q2: "Publish automatically after rendering finishes?",
    q2Opts: ["Review final cut first", "Confirm publish now"],
    placeholder: "Additional notes (optional, e.g. keep 5s ambient audio, white subtitle bar…)",
  },
  ja: {
    workflowName: "コンテンツ制作パイプライン",
    goal: "今週の新機能紹介ショート動画を作成し、サムネイルと公開文を準備する",
    n1: "企画整理",
    n2: "動画制作",
    n3: "サムネ制作",
    n4: "公開準備",
    edge1: "引き継ぎ済み",
    edge2: "サムネ作成",
    edge3: "公開準備",
    cardTitle: "動画構成と公開確認",
    q1Header: "動画の長さ",
    q1: "動画の長さとテンポはどれにしますか？",
    q1Opts: ["60秒ショート", "3分解説版", "まず15秒サンプル"],
    q2Header: "[本人確認] 公開方式",
    q2: "完成後に自動で公開へ進みますか？",
    q2Opts: ["完成品を確認してから判断", "今すぐ公開する"],
    placeholder: "補足メモ（任意：冒頭5秒は原音を残し、白背景・黒文字の字幕にする…）",
  },
} as const;
const showcaseCopy = SHOWCASE_COPY[resolvedLang];

const seededWorkflows: TeamworkWorkflow[] = inlineQuestions && showcaseInline
  ? [
      {
        id: "tw_inline_q",
        revision: "rev_showcase_1",
        name: showcaseCopy.workflowName,
        description: showcaseCopy.goal,
        draftGoal: showcaseCopy.goal,
        triggerMode: "manual",
        questionPolicy: "pause_branch",
        layoutPreset: "horizontal",
        createdAt: Date.now() - 20_000,
        updatedAt: Date.now() - 5_000,
        nodes: [
          {
            id: "node_brief",
            kind: "conversation",
            hostId: "host_mac",
            hostPublicKey: pkMac,
            hostName: "macmini",
            botId: "bot_codex",
            botName: "Codex",
            conversationId: "conv_sum",
            conversationTitle: showcaseCopy.n1,
            role: "",
            x: 40,
            y: 90,
          },
          {
            id: "node_mac_arch",
            kind: "conversation",
            hostId: "host_mac",
            hostPublicKey: pkMac,
            hostName: "macmini",
            botId: "bot_claude",
            botName: "Claude",
            conversationId: "conv_arch",
            conversationTitle: showcaseCopy.n2,
            role: "",
            x: 360,
            y: 90,
          },
          {
            id: "node_cover",
            kind: "conversation",
            hostId: "host_mac",
            hostPublicKey: pkMac,
            hostName: "macmini",
            botId: "bot_kimi",
            botName: "Kimi",
            conversationId: "conv_cover",
            conversationTitle: showcaseCopy.n3,
            role: "",
            x: 680,
            y: 90,
          },
          {
            id: "node_publish",
            kind: "conversation",
            hostId: "host_mac",
            hostPublicKey: pkMac,
            hostName: "macmini",
            botId: "bot_codex",
            botName: "Codex",
            conversationId: "conv_publish",
            conversationTitle: showcaseCopy.n4,
            role: "",
            x: 1000,
            y: 90,
          },
        ],
        edges: [
          {
            id: "edge_s1",
            fromNodeId: "node_brief",
            toNodeId: "node_mac_arch",
            relation: "handoff",
            taskPrompt: showcaseCopy.edge1,
            mergePolicy: "all",
            maxRounds: 2,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
          {
            id: "edge_s2",
            fromNodeId: "node_mac_arch",
            toNodeId: "node_cover",
            relation: "handoff",
            taskPrompt: showcaseCopy.edge2,
            mergePolicy: "all",
            maxRounds: 2,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
          {
            id: "edge_s3",
            fromNodeId: "node_cover",
            toNodeId: "node_publish",
            relation: "handoff",
            taskPrompt: showcaseCopy.edge3,
            mergePolicy: "all",
            maxRounds: 2,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
        ],
        latestRun: {
          id: "twr_showcase_1",
          workflowId: "tw_inline_q",
          goal: showcaseCopy.goal,
          triggerMode: "manual",
          questionPolicy: "pause_branch",
          status: "running",
          startedAt: Date.now() - 8_000,
          nodeStates: textReply
            ? {
                node_brief: { status: "completed", roundsCompleted: 1 },
                node_mac_arch: { status: "completed", roundsCompleted: 1 },
                node_cover: { status: "completed", roundsCompleted: 1 },
                node_publish: {
                  status: "blocked",
                  roundsCompleted: 0,
                  pendingApproval: { messageId: "msg_text_ask", kind: "text_reply", detail: TEXT_REPLY_ASK },
                },
              }
            : {
                node_brief: { status: "completed", roundsCompleted: 1 },
                node_mac_arch: {
                  status: "blocked",
                  roundsCompleted: 0,
                  pendingApproval: {
                    messageId: "msg_inline_q1",
                    title: showcaseCopy.cardTitle,
                  },
                },
                node_cover: { status: "idle", roundsCompleted: 0 },
                node_publish: { status: "idle", roundsCompleted: 0 },
              },
          edgeStates: {
            edge_s1: { status: "completed", transfers: 1 },
            edge_s2: textReply ? { status: "completed", transfers: 1 } : { status: "idle", transfers: 0 },
            edge_s3: textReply ? { status: "completed", transfers: 1 } : { status: "idle", transfers: 0 },
          },
          resolvedQuestions: [],
        },
      },
    ]
  : inlineQuestions
  ? [
      {
        id: "tw_inline_q",
        revision: "rev_inline_1",
        name: "视频制作与发布流",
        description: "视频脚本提问暂停 + 跨主机确认发布",
        triggerMode: "manual",
        questionPolicy: "pause_branch",
        layoutPreset: "horizontal",
        createdAt: Date.now() - 20_000,
        updatedAt: Date.now() - 5_000,
        nodes: [
          {
            id: "node_mac_arch",
            kind: unboundHostRunner ? "bot" : "conversation",
            hostId: "host_mac",
            hostPublicKey: pkMac,
            hostName: "Studio Mac",
            botId: "bot_codex",
            botName: "Codex 架构师",
            conversationId: unboundHostRunner ? undefined : "conv_arch",
            conversationTitle: unboundHostRunner ? "" : "架构方案评审",
            role: "规划视频脚本与风格选项",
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
            role: "确认发布与分发",
            x: 520,
            y: 180,
          },
        ],
        edges: [
          {
            id: "edge_inline_1",
            fromNodeId: "node_mac_arch",
            toNodeId: "node_win_build",
            relation: "handoff",
            taskPrompt: "根据确认方案完成最终发布",
            mergePolicy: "all",
            maxRounds: 2,
            payloadMode: "full_reply",
            curveStyle: "auto",
          },
        ],
        latestRun: unboundHostRunner
          ? undefined
          : {
              id: "twr_inline_1",
              workflowId: "tw_inline_q",
              goal: "生成科普视频并在确认后发布",
              triggerMode: "manual",
              questionPolicy: "pause_branch",
              status: "running",
              startedAt: Date.now() - 8_000,
              nodeStates: {
                node_mac_arch: {
                  status: "blocked",
                  roundsCompleted: 0,
                  pendingApproval: {
                    messageId: "msg_inline_q1",
                    title: "视频方案选择",
                    detail: "请选择主视频时长与画面风格",
                  },
                },
                node_win_build: multiWaiting
                  ? {
                      status: "blocked",
                      roundsCompleted: 0,
                      pendingApproval: {
                        messageId: "msg_inline_appr2",
                        title: "确认公开渠道发布",
                        detail: "请确认是否立即发布成片",
                      },
                    }
                  : { status: "idle", roundsCompleted: 0 },
              },
              edgeStates: {
                edge_inline_1: { status: "idle", transfers: 0 },
              },
              resolvedQuestions: [],
            },
      },
    ]
  : (watchRun || failedRun || query.get("liveRun") === "1")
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
  : query.get("seeded") === "1" || pastGoals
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
  const scenarios: Record<string, Pick<TeamworkWorkflow, "layoutPreset" | "nodes" | "edges" | "latestRun">> = {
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
    // Long edge (full), medium-short edge (shrunk), and very short edges (status chips)
    // across running, completed, blocked_permission, disconnected, and stopped states.
    short: {
      layoutPreset: "free",
      nodes: [
        node("long_a", "脚本策划", 60, 40),
        node("long_b", "成片审核", 60 + 256 + 240, 40),
        node("shrunk_a", "分镜草稿", 60, 200),
        node("shrunk_b", "配音合成", 60 + 256 + 160, 200),
        node("chip_run_a", "素材整理", 60, 360),
        node("chip_run_b", "剪辑渲染", 60 + 256 + 92, 360),
        node("chip_done_a", "字幕校对", 60, 520),
        node("chip_done_b", "终审发布", 60 + 256 + 92, 520),
        node("chip_off_a", "云端采集", 860, 200),
        {
          ...node("chip_off_b", "离线分析", 860 + 256 + 92, 200),
          hostId: "host_srv", hostPublicKey: pkSrv, hostName: "Cloud Server", botId: "bot_ds", botName: "DeepSeek 数据分析",
        },
        node("chip_stop_a", "风险抽检", 860, 360),
        node("chip_stop_b", "归档备份", 860 + 256 + 92, 360),
        {
          ...node("chip_blk_a", "本地设计", 860, 520),
          hostId: "host_mac", hostPublicKey: pkMac, hostName: "Studio Mac", botId: "bot_codex", botName: "Codex 架构师",
        },
        {
          ...node("chip_blk_b", "远端构建", 860 + 256 + 92, 520),
          hostId: "host_win", hostPublicKey: pkWin, hostName: "Build PC", botId: "bot_claude", botName: "Claude 构建审阅",
        },
      ],
      edges: [
        { ...edge("long_a", "long_b"), taskPrompt: "根据上游发送的视频制作要求生成分镜脚本与配音文案" },
        { ...edge("shrunk_a", "shrunk_b"), taskPrompt: "根据上游发送的视频制作要求生成分镜脚本与配音文案" },
        { ...edge("chip_run_a", "chip_run_b"), taskPrompt: "根据上游发送的视频制作要求生成分镜脚本与配音文案" },
        { ...edge("chip_done_a", "chip_done_b"), taskPrompt: "核对成片字幕时间轴并导出最终成片" },
        { ...edge("chip_stop_a", "chip_stop_b"), taskPrompt: "已停止的归档校验任务" },
        { ...edge("chip_blk_a", "chip_blk_b"), taskPrompt: "跨主机发送构建产物并执行验收测试" },
        { ...edge("chip_off_a", "chip_off_b"), taskPrompt: "同步云端离线节点的回归指标" },
      ],
      latestRun: {
        id: "twr_short_1",
        workflowId: "tw_layout",
        goal: "短视频制作流水线",
        triggerMode: "manual",
        questionPolicy: "auto_resolve",
        status: query.get("runStatus") === "stopped" ? "stopped" : "running",
        startedAt: Date.now() - 10_000,
        ...(query.get("runStatus") === "stopped" ? { finishedAt: Date.now() - 2_000 } : {}),
        nodeStates: {},
        edgeStates: {
          edge_shrunk_a_shrunk_b: { status: "completed", transfers: 1, durationMs: 1800 },
          edge_chip_run_a_chip_run_b: { status: "running", transfers: 1 },
          edge_chip_done_a_chip_done_b: { status: "completed", transfers: 1, durationMs: 2400 },
          edge_chip_stop_a_chip_stop_b: query.get("runStatus") === "stopped"
            ? { status: "idle", transfers: 0, error: "teamwork_stopped" }
            : { status: "failed", transfers: 1, error: "check_failed" },
        },
        resolvedQuestions: [],
      },
    },
    // Regression fixture for tooltip clamping near the top band, uppercase/emoji/long-duration
    // full-mode truncation detection, and non-truncated short labels.
    short_tooltips: {
      layoutPreset: "free",
      nodes: [
        {
          ...node("top_a", "Top Source", 60, 12),
          hostId: "host_mac", hostPublicKey: pkMac, hostName: "Studio Mac", botId: "bot_codex", botName: "Codex 架构师",
        },
        {
          ...node("top_b", "Top Target", 60 + 256 + 92, 12),
          hostId: "host_win", hostPublicKey: pkWin, hostName: "Build PC", botId: "bot_claude", botName: "Claude 构建审阅",
        },
        node("caps_a", "Config Prep", 60, 220),
        node("caps_b", "Config Apply", 60 + 256 + 240, 220),
        node("dur_a", "Build Stage", 60, 380),
        node("dur_b", "Release Gate", 60 + 256 + 240, 380),
        node("wide_a", "Wide Glyphs", 60, 540),
        node("wide_b", "DOM Check", 60 + 256 + 240, 540),
        node("plain_a", "Quick Step", 60, 700),
        node("plain_b", "Final Check", 60 + 256 + 240, 700),
      ],
      edges: [
        {
          ...edge("top_a", "top_b"),
          taskPrompt: "Validate every cross-host build artifact, verify release checksums, collect platform diagnostics, and publish the signed rollout report after smoke checks finish.",
        },
        { ...edge("caps_a", "caps_b"), taskPrompt: "UPDATE PRODUCTION CONFIG" },
        { ...edge("dur_a", "dur_b"), taskPrompt: "Sync build artifacts" },
        { ...edge("wide_a", "wide_b"), taskPrompt: "WWWWWWWWWWWWWWWW" },
        { ...edge("plain_a", "plain_b"), taskPrompt: "Check" },
      ],
      latestRun: {
        id: "twr_short_tips_1",
        workflowId: "tw_layout",
        goal: "Tooltip regression verification",
        triggerMode: "manual",
        questionPolicy: "auto_resolve",
        status: "running",
        startedAt: Date.now() - 130_000,
        nodeStates: {},
        edgeStates: {
          edge_dur_a_dur_b: { status: "completed", transfers: 1, durationMs: 125_400 },
        },
        resolvedQuestions: [],
      },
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
if (failedRun) {
  const workflow = seededWorkflows[0]!;
  workflow.revision = "rev_failed_1";
  workflow.edges = [{ ...workflow.edges[0]!, relation: "handoff" }];
  workflow.latestRun = {
    id: "twr_failed_1",
    workflowId: workflow.id,
    goal: "替换失败节点后重试",
    triggerMode: "manual",
    questionPolicy: "auto_resolve",
    status: "failed",
    snapshotSequence: 2,
    startedAt: Date.now() - 20_000,
    finishedAt: Date.now() - 5_000,
    error: "node_reply_timeout",
    nodeStates: {
      node_mac_arch: {
        status: "completed",
        startedAt: Date.now() - 20_000,
        finishedAt: Date.now() - 12_000,
        outputExcerpt: "架构方案已定稿",
        fullOutput: "架构方案已定稿，请继续构建验证。",
        roundsCompleted: 1,
      },
      node_win_build: {
        status: "failed",
        startedAt: Date.now() - 12_000,
        finishedAt: Date.now() - 5_000,
        // Sent to the original chat before the owner replaces this node's Agent.
        lastInputClientMsgId: teamworkInputClientMsgId(workflow.nodes.find(node => node.id === "node_win_build")!, "conv_build"),
        error: "node_reply_timeout",
        roundsCompleted: 0,
      },
    },
    edgeStates: {
      edge_live_1: { status: "failed", transfers: 0, error: "node_reply_timeout" },
    },
    resolvedQuestions: [],
  };
  if (disconnect) {
    const run = workflow.latestRun;
    run.error = "node_host_disconnected";
    const node = run.nodeStates.node_win_build!;
    node.status = "disconnected";
    node.error = run.error;
    if (disconnect !== "sent") delete node.lastInputClientMsgId;
  }
}
if (boundTitles) {
  // A saved automatic binding and a manually linked chat, ready for a fresh run.
  const workflow = seededWorkflows[0]!;
  workflow.nodes = [{ ...workflow.nodes[0]!, kind: "bot" }, { ...workflow.nodes[1]!, kind: "conversation" }];
  workflow.edges = [];
  workflow.latestRun = undefined;
} else if (query.get("idle") === "1" && seededWorkflows[0]) {
  seededWorkflows[0].latestRun = undefined;
}
if (query.has("longPhone")) {
  const workflow = seededWorkflows[0]!;
  workflow.nodes = Array.from({ length: 16 }, (_, index) => ({
    ...workflow.nodes[index % 2]!, id: "step_" + index, conversationTitle: "制作步骤 " + (index + 1),
    conversationId: "conv_step_" + index, x: index * 300, y: 160,
  }));
  workflow.edges = workflow.nodes.slice(1).map((node, index) => ({
    id: "link_" + index, fromNodeId: workflow.nodes[index]!.id, toNodeId: node.id, relation: "handoff",
    taskPrompt: "传递处理结果", mergePolicy: "all", maxRounds: 1, payloadMode: "full_reply", curveStyle: "auto",
  }));
}
let workflowStore = [...seededWorkflows];
let fixtureRevSeq = 1;
let holdWinGrant: Promise<void> | undefined;
window.addEventListener("teamwork-hold-grant", () => {
  holdWinGrant = new Promise(resolve => window.addEventListener("teamwork-release-grant", () => resolve(), { once: true }));
});

function makeConnection(kind: "mac" | "win" | "srv", online: boolean): HubConnection {
  const bots = kind === "mac" ? macBots : kind === "win" ? winBots : srvBots;
  const listeners = new Set<() => void>();
  const messageMap = new Map<string, Array<Record<string, unknown>>>();
  const draftMap = new Map<string, unknown>();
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
  if (textReply && kind === "mac") {
    messageMap.set("conv_publish", [
      { id: "msg_text_input", conversationId: "conv_publish", authorId: "owner", authorType: "user", status: "complete",
        version: 1, createdAt: Date.now() - 6_000, clientMsgId: "tw_text_input", blocks: [{ type: "text", text: "Team work input" }] },
      { id: "msg_text_ask", conversationId: "conv_publish", authorId: "bot_codex", authorType: "bot", status: "complete",
        version: 1, createdAt: Date.now() - 5_000, replyTo: "msg_text_input", blocks: [{ type: "text", text: TEXT_REPLY_ASK }] },
    ]);
    window.addEventListener("teamwork-text-reply", event => {
      const detail = (event as CustomEvent<{ nodeId: string; messageId: string; text?: string }>).detail;
      const list = messageMap.get("conv_publish")!;
      if (detail.text) {
        list.push({ id: `msg_text_owner_${list.length}`, conversationId: "conv_publish", authorId: "owner", authorType: "user",
          status: "complete", version: 1, createdAt: Date.now(), clientMsgId: `tw_text_owner_${list.length}`,
          blocks: [{ type: "text", text: detail.text }] });
      }
      const wf = workflowStore.find(w => w.id === "tw_inline_q");
      if (wf?.latestRun?.nodeStates[detail.nodeId]) {
        wf.latestRun = { ...wf.latestRun, nodeStates: { ...wf.latestRun.nodeStates,
          [detail.nodeId]: { ...wf.latestRun.nodeStates[detail.nodeId]!, status: "running", pendingApproval: undefined } } };
      }
      notify();
    });
  }
  if (inlineQuestions && kind === "mac") {
    messageMap.set("conv_arch", [
      {
        id: "msg_inline_q1",
        conversationId: "conv_arch",
        authorId: showcaseInline ? "bot_claude" : "bot_codex",
        authorType: "bot",
        status: "complete",
        version: 1,
        createdAt: Date.now() - 4_000,
        blocks: [
          {
            type: "card",
            title: showcaseInline ? showcaseCopy.cardTitle : "视频方案选择",
            elements: [
              {
                type: "form",
                extra: {
                  tarocub_questions: showcaseInline
                    ? {
                        version: 1,
                        requestId: "req_showcase_q1",
                        questions: [
                          {
                            header: showcaseCopy.q1Header,
                            question: showcaseCopy.q1,
                            multiSelect: false,
                            required: true,
                            allowFreeText: true,
                            input: { kind: "text", placeholder: showcaseCopy.placeholder, ...(query.has("savedDraft") ? { prefill: "initial note" } : {}) },
                            options: showcaseCopy.q1Opts.map(label => ({ label })),
                          },
                          {
                            header: showcaseCopy.q2Header,
                            question: showcaseCopy.q2,
                            multiSelect: false,
                            required: true,
                            allowFreeText: false,
                            options: showcaseCopy.q2Opts.map(label => ({ label })),
                          },
                        ],
                      }
                    : {
                        version: 1,
                        requestId: "req_inline_q1",
                        questions: [
                          {
                            header: "视频时长",
                            question: "主视频希望多长？",
                            multiSelect: false,
                            required: true,
                            allowFreeText: true,
                            options: [
                              { label: "60 秒精剪版", description: "紧凑节奏" },
                              { label: "3 分钟深度版", description: "完整展开" },
                            ],
                          },
                          {
                            header: "画面风格",
                            question: "需要包含哪些画面风格？",
                            multiSelect: true,
                            required: true,
                            allowFreeText: true,
                            options: [
                              { label: "信息图动画" },
                              { label: "实拍穿插" },
                              { label: "手绘分镜" },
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
                    actionId: "act_inline_submit_q1",
                    extra: { form_action_type: "submit" },
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
  }
  if (inlineQuestions && kind === "win") {
    messageMap.set("conv_build", [
      {
        id: "msg_inline_appr2",
        conversationId: "conv_build",
        authorId: "bot_claude",
        authorType: "bot",
        status: "complete",
        version: 1,
        createdAt: Date.now() - 3_000,
        blocks: [
          {
            type: "card",
            title: "确认公开渠道发布",
            template: "orange",
            elements: [
              { type: "markdown", text: "即将发布视频成片到公开频道，请确认是否继续。" },
              {
                type: "buttonGroup",
                children: [
                  {
                    type: "button",
                    text: "允许此次",
                    style: "primary",
                    actionId: "act_inline_allow_publish",
                    value: { cctb_lark: "approval", requestId: "req_inline_pub", decision: "allow_once" },
                  },
                  {
                    type: "button",
                    text: "拒绝",
                    style: "danger",
                    actionId: "act_inline_deny_publish",
                    value: { cctb_lark: "approval", requestId: "req_inline_pub", decision: "deny" },
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
  }
  if (inlineQuestions) {
    window.addEventListener("teamwork-inline-external-resolve", event => {
      const detail = (event as CustomEvent<{ host: string; conversationId: string; messageId: string }>).detail;
      if (detail.host !== kind) return;
      const list = messageMap.get(detail.conversationId);
      const target = list?.find(item => item.id === detail.messageId);
      if (target) {
        target.version = Number(target.version ?? 1) + 1;
        target.blocks = [{ type: "card", title: "✅ 已提交", summary: "已提交", elements: [{ type: "markdown", text: "已在另一台设备处理" }] }];
        notify();
      }
    });
    window.addEventListener("teamwork-inline-stream-noise", event => {
      const detail = (event as CustomEvent<{ host?: string }>).detail;
      if (detail?.host && detail.host !== kind) return;
      notify();
    });
    if (kind === "mac") {
      window.addEventListener("teamwork-inline-terminate-run", event => {
        const detail = (event as CustomEvent<{ status: "stopped" | "failed"; branchOnly?: boolean; nodeId?: string }>).detail;
        workflowStore = workflowStore.map(wf => {
          if (wf.id !== "tw_inline_q" || !wf.latestRun) return wf;
          const prevRun = wf.latestRun;
          if (detail.nodeId) {
            const nodeState = prevRun.nodeStates[detail.nodeId];
            return {
              ...wf,
              latestRun: {
                ...prevRun,
                ...(detail.branchOnly ? {} : { status: detail.status, finishedAt: Date.now() }),
                nodeStates: {
                  ...prevRun.nodeStates,
                  [detail.nodeId]: {
                    ...(nodeState ?? { roundsCompleted: 0 }),
                    status: "failed",
                    error: detail.status === "stopped" ? "teamwork_stopped" : "bot_turn_failed",
                    pendingApproval: undefined,
                  },
                },
              },
            };
          }
          return {
            ...wf,
            latestRun: {
              ...prevRun,
              status: detail.status,
              finishedAt: Date.now(),
              error: detail.status === "failed" ? "bot_turn_failed" : undefined,
            },
          };
        });
        notify();
      });
    }
    if (unboundHostRunner && kind === "mac") {
      window.addEventListener("teamwork-host-runner-bind", () => {
        const boundConvId = "conv_host_bound_1";
        messageMap.set(boundConvId, [
          {
            id: "msg_host_bound_q1",
            conversationId: boundConvId,
            authorId: "bot_codex",
            authorType: "bot",
            status: "complete",
            version: 1,
            createdAt: Date.now(),
            blocks: [
              {
                type: "card",
                title: "主机端绑定节点提问",
                elements: [
                  {
                    type: "form",
                    extra: {
                      tarocub_questions: {
                        version: 1,
                        requestId: "req_host_bound_q1",
                        questions: [
                          {
                            header: "发布节奏",
                            question: "主机运行时新建的对话希望采用哪种发布节奏？",
                            multiSelect: false,
                            required: true,
                            allowFreeText: false,
                            options: [
                              { label: "立即灰度发布" },
                              { label: "等待人工复核" },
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
                        actionId: "act_host_bound_submit",
                        extra: { form_action_type: "submit" },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ]);
        workflowStore = workflowStore.map(wf => {
          if (wf.id !== "tw_inline_q") return wf;
          return {
            ...wf,
            revision: "rev_inline_bound_2",
            updatedAt: Date.now(),
            nodes: wf.nodes.map(node =>
              node.id === "node_mac_arch"
                ? { ...node, conversationId: boundConvId, conversationTitle: "主机新建脚本会话" }
                : node,
            ),
            latestRun: {
              id: "twr_host_bound_1",
              workflowId: wf.id,
              goal: "主机端执行并绑定新建对话节点",
              triggerMode: "manual",
              questionPolicy: "pause_branch",
              status: "running",
              startedAt: Date.now(),
              nodeStates: {
                node_mac_arch: {
                  status: "blocked",
                  roundsCompleted: 0,
                  pendingApproval: {
                    messageId: "msg_host_bound_q1",
                    title: "主机端绑定节点提问",
                  },
                },
                node_win_build: { status: "idle", roundsCompleted: 0 },
              },
              edgeStates: {
                edge_inline_1: { status: "idle", transfers: 0 },
              },
              resolvedQuestions: [],
            },
          };
        });
      });
    }
  }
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
    isReadOnly: readOnlyWin && kind === "win",
    isClosed: false,
    outboxRevision: 0,
    state: {
      ...(stopReceipt ? { hostCapabilities: [TEAMWORK_STOP_CAPABILITY] } : {}),
      ...(disconnect && disconnect !== "old-host" ? { hostCapabilities: [TEAMWORK_CONTINUE_CAPABILITY] } : {}),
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
      messages: async (conversationId: string) =>
        uncachedInline || (unboundHostRunner && conversationId === "conv_host_bound_1")
          ? []
          : readMessages(conversationId),
      questionDraft: async (_messageId: string, draftKey: string) => draftMap.get(draftKey) ??
        (query.has("savedDraft") ? { values: { q0_other: "saved note" }, step: 0 } : undefined),
      saveQuestionDraft: async (_messageId: string, draftKey: string, draft: unknown) => {
        draftMap.set(draftKey, draft);
      },
      outbox: async () => [],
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
        if ((nodeChats || failedRun) && (convId === "conv_sum" || convId.startsWith("conv_new_"))) {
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
      } else if (frame.type === "interaction.submit" && inlineQuestions) {
        window.dispatchEvent(new CustomEvent("teamwork-inline-submit", { detail: { host: kind, frame } }));
        const applyResolve = () => {
          const target = list.find(m => m.id === frame.messageId);
          if (target) {
            target.status = "complete";
            target.version = Number(target.version ?? 1) + 1;
            target.blocks = [{ type: "card", title: "✅ 已提交", summary: "已提交", elements: [{ type: "markdown", text: "已收到所有者回复。" }] }];
          }
          const wf = workflowStore.find(w => w.id === "tw_inline_q");
          if (wf?.latestRun) {
            const matchedNode = wf.nodes.find(n => n.conversationId === convId && n.hostPublicKey === (kind === "mac" ? pkMac : kind === "win" ? pkWin : pkSrv));
            if (matchedNode && wf.latestRun.nodeStates[matchedNode.id]) {
              wf.latestRun = {
                ...wf.latestRun,
                nodeStates: {
                  ...wf.latestRun.nodeStates,
                  [matchedNode.id]: {
                    ...wf.latestRun.nodeStates[matchedNode.id]!,
                    status: "running",
                    pendingApproval: undefined,
                  },
                },
              };
            }
          }
          notify();
        };
        if (uncachedInline) {
          // Mirror real HubConnection.send(): fire conn.subscribe() immediately when outbox enqueues,
          // before the Hub resolves the card message asynchronously.
          notify();
          setTimeout(applyResolve, 120);
        } else {
          applyResolve();
        }
      } else if (frame.type === "interaction.submit" && convId === "conv_arch") {
        window.dispatchEvent(new CustomEvent("teamwork-inline-submit", { detail: { host: kind, frame } }));
        // Mirror real Core behavior: flip the question card in place to "✅ 已提交" immediately,
        // then emit Node 1's resumed final answer asynchronously after a realistic model delay.
        if (query.get("revokeBeforeHandoff") === "1") winGrants.length = 0;
        const qMsg = list.find(m => m.id === frame.messageId);
        if (qMsg) {
          qMsg.status = "complete";
          qMsg.version = Number(qMsg.version ?? 1) + 1;
          qMsg.blocks = [{
            type: "card",
            title: "✅ 已提交",
            summary: "已提交",
            elements: [{ type: "markdown", text: "**部署模式**: SQLite 持久化（推荐）" }],
          }];
        }
        notify();
        setTimeout(() => {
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
        }, 320);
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
        if (inlineQuestions && route.endsWith("/stop")) {
          const wf = workflowStore.find(w => w.id === id);
          if (wf?.latestRun) {
            const stopped = { ...wf.latestRun, status: "stopped" as const, finishedAt: Date.now() };
            workflowStore = workflowStore.map(w => w.id === id ? { ...w, latestRun: stopped } : w);
            return stopped;
          }
        }
        if (route.endsWith("/retry") && init?.method === "POST") {
          const runId = route.split("/")[5]!;
          const body = JSON.parse(init.body ?? "{}") as {
            revision?: string;
            nodeId?: string;
            claimId?: string;
            expectedSequence?: number;
          };
          const wf = workflowStore.find(w => w.id === id);
          if (!wf || wf.revision !== body.revision) throw new HubHttpError(409, "teamwork_conflict");
          const run = wf.latestRun;
          if (
            !run ||
            run.id !== runId ||
            run.status !== "failed" ||
            run.snapshotSequence !== body.expectedSequence ||
            !body.nodeId ||
            (run.nodeStates[body.nodeId]?.status !== "failed" && teamworkContinuation(wf, run, body.nodeId) !== "continue") ||
            !wf.nodes.some(node => node.id === body.nodeId)
          ) {
            throw new HubHttpError(409, "teamwork_retry_conflict");
          }
          const claimed = {
            ...run,
            status: "running" as const,
            cancellationAttempt: body.claimId,
            finishedAt: undefined,
            error: undefined,
            snapshotSequence: (run.snapshotSequence ?? 0) + 1,
          };
          workflowStore = workflowStore.map(w => (w.id === id ? { ...w, latestRun: claimed } : w));
          window.dispatchEvent(
            new CustomEvent("teamwork-fixture-retry-claimed", {
              detail: {
                revision: body.revision,
                nodeId: body.nodeId,
                claimId: body.claimId,
                savedNode: wf.nodes.find(node => node.id === body.nodeId),
              },
            }),
          );
          return claimed;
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
            revision: `rev_${Date.now().toString(36)}_${++fixtureRevSeq}`,
            createdAt: existing?.createdAt ?? Date.now(),
            updatedAt: Date.now(),
            ...(existing?.latestRun ? { latestRun: existing.latestRun } : {}),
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
        if (pastGoals && wf) {
          const now = Date.now();
          const longFirstGoal = pastGoalsMode === "long"
            ? Array.from({ length: 16 }, (_, idx) => `第 ${idx + 1} 行：核对发布说明、边界回归用例与跨主机回滚验证步骤`).join("\n")
            : "整理本周所有发布说明，核对回归清单并生成中英文更新日志\n补充边界说明与回滚验证步骤";
          const baseRuns = [
            {
              id: "run_past_1",
              workflowId: wf.id,
              goal: longFirstGoal,
              triggerMode: "manual" as const,
              questionPolicy: "auto_resolve" as const,
              status: "completed" as const,
              startedAt: now - 300_000,
              finishedAt: now - 120_000,
              nodeStates: {},
              edgeStates: {},
              resolvedQuestions: [],
            },
            {
              id: "run_past_2",
              workflowId: wf.id,
              goal: "梳理跨主机权限边界测试用例",
              triggerMode: "manual" as const,
              questionPolicy: "auto_resolve" as const,
              status: "failed" as const,
              startedAt: now - 86_400_000,
              finishedAt: now - 86_300_000,
              nodeStates: {},
              edgeStates: {},
              resolvedQuestions: [],
            },
            {
              id: "run_past_watch",
              workflowId: wf.id,
              goal: "",
              triggerMode: "watch" as const,
              questionPolicy: "auto_resolve" as const,
              status: "stopped" as const,
              startedAt: now - 172_800_000,
              finishedAt: now - 172_000_000,
              nodeStates: {},
              edgeStates: {},
              resolvedQuestions: [],
            },
          ];
          const activeRuns = pastGoalsMode === "active"
            ? [
                {
                  id: "run_active_now",
                  workflowId: wf.id,
                  goal: "正在执行当前跨主机发布回归任务",
                  triggerMode: "manual" as const,
                  questionPolicy: "auto_resolve" as const,
                  status: "running" as const,
                  startedAt: now - 10_000,
                  nodeStates: {},
                  edgeStates: {},
                  resolvedQuestions: [],
                },
                ...baseRuns,
              ]
            : baseRuns;
          return {
            workflow: wf,
            runs: activeRuns,
          };
        }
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
      const convMsgsRoute = /^\/api\/conversations\/([^/?]+)\/messages(?:\?.*)?$/.exec(route);
      if (convMsgsRoute) {
        return { messages: readMessages(decodeURIComponent(convMsgsRoute[1]!)) };
      }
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
    host: {
      id: "host_mac",
      registrationId: "reg_mac",
      name: showcaseInline ? "macmini" : "Studio Mac",
      publicKey: pkMac,
      state: "ready",
    },
    connection: makeConnection("mac", true),
    directory: {
      bots: showcaseInline
        ? [
            makeBot("bot_codex", "Codex", "codex"),
            makeBot("bot_claude", "Claude", "claude"),
            makeBot("bot_kimi", "Kimi", "kimi"),
          ]
        : macBots,
      conversations: showcaseInline
        ? [
            { id: "conv_sum", type: "direct", title: showcaseCopy.n1, botIds: ["bot_codex"], archived: false, createdAt: 1 },
            { id: "conv_arch", type: "direct", title: showcaseCopy.n2, botIds: ["bot_claude"], archived: false, createdAt: 2 },
            { id: "conv_cover", type: "direct", title: showcaseCopy.n3, botIds: ["bot_kimi"], archived: false, createdAt: 3 },
            { id: "conv_publish", type: "direct", title: showcaseCopy.n4, botIds: ["bot_codex"], archived: false, createdAt: 4 },
          ]
        : [
            { id: "conv_arch", type: watchRun ? "group" : "direct", title: "架构方案评审", botIds: watchRun ? ["bot_codex", "bot_kimi"] : ["bot_codex"], archived: false, createdAt: 1 },
            { id: "conv_sum", type: "direct", title: "发布说明汇总", botIds: ["bot_kimi"], archived: false, createdAt: 2 },
            ...(groupChat
              ? [{ id: "conv_group", type: "group", title: "架构联调群", botIds: ["bot_codex", "bot_kimi"], archived: false, createdAt: 5 }]
              : []),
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
    connection: makeConnection("win", query.get("offlineWin") !== "1"),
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

if (failedRun) {
  const workflow = seededWorkflows[0]!;
  workflow.revision = "rev_failed_1";
  workflow.edges = [{ ...workflow.edges[0]!, relation: "handoff" }];
  workflow.latestRun = {
    id: "twr_failed_1",
    workflowId: workflow.id,
    goal: "替换失败节点后重试",
    triggerMode: "manual",
    questionPolicy: "auto_resolve",
    status: "failed",
    snapshotSequence: 2,
    startedAt: Date.now() - 20_000,
    finishedAt: Date.now() - 5_000,
    error: "node_reply_timeout",
    nodeStates: {
      node_mac_arch: {
        status: "completed",
        startedAt: Date.now() - 20_000,
        finishedAt: Date.now() - 12_000,
        outputExcerpt: "架构方案已定稿",
        fullOutput: "架构方案已定稿，请继续构建验证。",
        roundsCompleted: 1,
      },
      node_win_build: {
        status: "failed",
        startedAt: Date.now() - 12_000,
        finishedAt: Date.now() - 5_000,
        // Sent to the original chat before the owner replaces this node's Agent.
        lastInputClientMsgId: teamworkInputClientMsgId(workflow.nodes.find(node => node.id === "node_win_build")!, "conv_build"),
        error: "node_reply_timeout",
        roundsCompleted: 0,
      },
    },
    edgeStates: {
      edge_live_1: { status: "failed", transfers: 0, error: "node_reply_timeout" },
    },
    resolvedQuestions: [],
  };
  if (disconnect) {
    const run = workflow.latestRun;
    run.error = "node_host_disconnected";
    const node = run.nodeStates.node_win_build!;
    node.status = "disconnected";
    node.error = run.error;
    if (disconnect !== "sent") delete node.lastInputClientMsgId;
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
if (textReply) {
  // The showcase run has no live orchestrator. Record the owner's answer and resume the node.
  teamworkRuntime.answerTextQuestion = async (_target, _workflowId, _runId, nodeId, answer) => {
    (window as unknown as { __teamworkTextReplies?: unknown[] }).__teamworkTextReplies ??= [];
    (window as unknown as { __teamworkTextReplies: unknown[] }).__teamworkTextReplies.push({ nodeId, ...answer });
    window.dispatchEvent(new CustomEvent("teamwork-text-reply", { detail: { nodeId, ...answer } }));
  };
}
const fixtureTarget = teamworkStorageTarget(hosts[query.get("fixtureHost") === "win" ? 1 : 0]?.connection);
if (legacyStorage && fixtureTarget.key) {
  const key = `tarobird:teamwork:workflows:v1:${fixtureTarget.key}`;
  if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(seededWorkflows));
  const runsKey = `tarobird:teamwork:runs:v1:${fixtureTarget.key}`;
  if (failedRun && localStorage.getItem(runsKey) === null && seededWorkflows[0]?.latestRun) {
    localStorage.setItem(runsKey, JSON.stringify({ [seededWorkflows[0].id]: [seededWorkflows[0].latestRun] }));
  }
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
    const updateInlineOnline = (event: Event) => {
      const { hostId, online } = (event as CustomEvent<{ hostId: string; online: boolean }>).detail;
      setCanvasHosts(previous => previous.map(host => {
        if (host.host.id !== hostId) return host;
        if (host.connection) host.connection.state.status = online ? "online" : "offline";
        return { ...host };
      }));
    };
    if (inlineQuestions) window.addEventListener("teamwork-inline-host-online", updateInlineOnline);
    return () => {
      window.removeEventListener("teamwork-refresh-fixture", update);
      window.removeEventListener("teamwork-bound-title-fixture", updateTitle);
      window.removeEventListener("teamwork-inline-host-online", updateInlineOnline);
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
        phoneView={query.has("phoneView")}
        key={mount}
        notificationFocus={query.has("pastNotice") ? {
          workflowId: "tw_demo_flow", runId: "run_past_1", requestId: 2,
        } : query.has("focusNotice") ? {
          workflowId: "tw_live_flow", runId: "twr_failed_1", nodeId: "node_win_build", requestId: 1,
        } : undefined}
        target={fixtureTarget}
        hosts={canvasHosts}
        activeHostId="host_mac"
        initialWorkflowId={
          query.has("missingWorkflow") ? "tw_missing" :
          blankDraft ? selection.id :
          inlineQuestions
            ? "tw_inline_q"
            : watchRun || failedRun || query.get("liveRun") === "1"
              ? "tw_live_flow"
              : query.get("seeded") === "1" || pastGoals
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
