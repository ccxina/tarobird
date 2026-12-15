import type { Conversation } from "../../../src/client-protocol/index.js";
import type { AdhdHost } from "../AdhdBoard.js";
import { t } from "../i18n.js";
import { hasPendingCardAction } from "../../../src/client-protocol/message-clear.js";
import { teamworkFinalReply, teamworkReplyFailed } from "../../../src/client-protocol/teamwork-reply.js";
import { TeamworkReplyInactivity, teamworkReplyContent } from "../../../src/client-protocol/teamwork-progress.js";
import { allocateTeamworkConversation, teamworkConversationRequest, type TeamworkWorkflowConfig } from "../../../src/client-protocol/teamwork.js";
import { hasActiveRunCard, legacyForegroundReply, repliesToInput } from "./orchestrator.js";
import { buildAssistantRequest, parseAssistantReply, type AssistantPatchSummary, type AssistantTarget } from "./assistant-plan.js";
import { conversationSortAt } from "../conversation-inbox.js";
import { isDispatcher } from "../dispatcher.js";

export function assistantTargets(hosts: readonly AdhdHost[]): AssistantTarget[] {
  const result: AssistantTarget[] = [];
  for (const { host, connection, directory, blocked } of hosts) {
    if (blocked || host.state !== "ready" || !connection || connection.isReadOnly || connection.state.status !== "online") continue;
    const chatsByBot = new Map<string, Conversation[]>();
    const chatsByRecency = (directory?.conversations ?? []).filter(chat => !chat.archived && !chat.hidden)
      .sort((a, b) => conversationSortAt(directory?.activity[b.id], b.createdAt) - conversationSortAt(directory?.activity[a.id], a.createdAt));
    for (const chat of chatsByRecency) {
      for (const botId of new Set(chat.botIds)) {
        const chats = chatsByBot.get(botId);
        if (chats) chats.push(chat);
        else chatsByBot.set(botId, [chat]);
      }
    }
    for (const bot of directory?.bots ?? connection.state.bots ?? []) {
      if (!bot.managed || bot.deletedAt || isDispatcher(bot)) continue;
      const base = { hostId: host.id, hostPublicKey: host.publicKey, hostName: host.name, botId: bot.id, botName: bot.name };
      const key = JSON.stringify([host.publicKey, bot.id]);
      result.push({ ...base, key });
      for (const chat of chatsByBot.get(bot.id) ?? []) {
        result.push({ ...base, key: JSON.stringify([host.publicKey, bot.id, chat.id]), conversationId: chat.id, conversationTitle: chat.title });
      }
    }
  }
  return result;
}

function connectionFor(hosts: readonly AdhdHost[], key: string) {
  const host = hosts.find(h => h.host.publicKey === key);
  if (!host?.connection || host.blocked || host.connection.isReadOnly || host.connection.state.status !== "online") {
    throw new Error(t("所选主机当前无法连接，请重新选择或稍后再试。"));
  }
  return host.connection;
}

async function draftChat(hosts: readonly AdhdHost[], target: Pick<AssistantTarget, "hostPublicKey" | "botId" | "botName">,
    scope: string, name: string, purpose: string, signal: AbortSignal) {
  const connection = connectionFor(hosts, target.hostPublicKey);
  return allocateTeamworkConversation(async previous => {
    const { requestId, title } = await teamworkConversationRequest({ id: scope, name }, { ...target, id: purpose }, previous);
    signal.throwIfAborted();
    return connection.createConversation({ v: 1, type: "conversation.create", clientActionId: requestId, title,
      conversationType: "direct", botIds: [target.botId] }, { observeArchiveReceipt: true });
  });
}

/** Multiple steps for an unnamed Bot share one workflow conversation, including return edges.
 * A Bot that appears only once can retain the runner's normal lazy allocation. */
export async function bindRepeatedParticipants(base: TeamworkWorkflowConfig, config: TeamworkWorkflowConfig, hosts: () => readonly AdhdHost[],
    scope: string, guard: () => void, signal: AbortSignal) {
  const byBot = new Map<string, typeof config.nodes>();
  for (const node of config.nodes) {
    if (node.kind !== "bot") continue;
    const key = JSON.stringify([node.hostPublicKey, node.botId]);
    const group = byBot.get(key) ?? [];
    group.push(node);
    byBot.set(key, group);
  }
  for (const nodes of byBot.values()) {
    if (nodes.length < 2 || nodes.every(n => n.conversationId)) continue;
    // An unrelated edit must not merge old Bot steps that intentionally run
    // in different conversations. Resolve reuse only for an added recipient.
    const existing = nodes.filter(n => base.nodes.some(old => old.id === n.id && old.kind === "bot"
      && old.hostPublicKey === n.hostPublicKey && old.botId === n.botId));
    if (existing.length === nodes.length) continue;
    if (existing.length > 1 && existing.some(n => !n.conversationId)) {
      throw new Error(t("这个 Bot 在画布上有多个会话，请指明要复用哪个会话。"));
    }
    const bound = new Map(nodes.filter(n => n.conversationId).map(n => [n.conversationId!, n.conversationTitle]));
    if (bound.size > 1) throw new Error(t("这个 Bot 在画布上有多个会话，请指明要复用哪个会话。"));
    guard();
    const source = nodes.find(n => n.conversationId);
    const chat = source ? { id: source.conversationId!, title: source.conversationTitle }
      : await draftChat(hosts(), nodes[0]!, scope, config.name, "participant", signal);
    for (const node of nodes) {
      if (!node.conversationId) Object.assign(node, { conversationId: chat.id, conversationTitle: chat.title });
    }
  }
}

export type AssistantSessionOutcome =
  | { kind: "patch"; config: TeamworkWorkflowConfig; summary: AssistantPatchSummary; conversationId: string; participants: Map<string, AssistantTarget> }
  | { kind: "message"; text: string; conversationId: string; participants: Map<string, AssistantTarget> };

export async function askTeamworkAssistant(input: {
  hosts: () => readonly AdhdHost[]; editor: AssistantTarget; scope: string; config: TeamworkWorkflowConfig;
  request: string; conversationId?: string;
  priorParticipants?: ReadonlyMap<string, AssistantTarget>;
  priorRequests?: readonly string[];
  onDispatched?: (info: { conversationId: string; participants: Map<string, AssistantTarget> }) => void;
  signal: AbortSignal;
}): Promise<AssistantSessionOutcome> {
  const { editor, signal, config } = input;
  const hosts = input.hosts();
  const directory = assistantTargets(hosts);
  if (!directory.some(p => p.key === editor.key)) throw new Error(t("所选助手已不可用，请重新选择。"));
  const { text, participants } = buildAssistantRequest(config, directory, input.request, {
    priorParticipants: input.priorParticipants,
    priorRequests: input.priorRequests,
  });
  const editorHost = hosts.find(h => h.host.publicKey === editor.hostPublicKey);
  const cachedChat = input.conversationId
    ? editorHost?.directory?.conversations.find(chat => chat.id === input.conversationId)
    : undefined;
  const reusableConversationId = input.conversationId && !cachedChat?.archived ? input.conversationId : undefined;
  const conversationId = reusableConversationId ?? editor.conversationId ?? (await draftChat(input.hosts(), editor, input.scope, t("Teamwork 编辑助手"), "editor", signal)).id;
  const conn = connectionFor(input.hosts(), editor.hostPublicKey);
  const clientMsgId = "twedit_" + crypto.randomUUID();
  signal.throwIfAborted();
  await conn.send({ v: 1, type: "message.send", clientMsgId, conversationId, text, mentions: [editor.botId], attachments: [] });
  input.onDispatched?.({ conversationId, participants });
  signal.throwIfAborted();
  const inactivity = new TeamworkReplyInactivity();
  const reply = await new Promise<string>((resolve, reject) => {
    let reading = false, done = false;
    const finish = (complete: () => void) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      unsubscribe();
      signal.removeEventListener("abort", abort);
      complete();
    };
    const abort = () => finish(() => reject(signal.reason));
    const read = async () => {
      if (reading || done) return;
      reading = true;
      try {
        const replies = repliesToInput(await conn.cache.messages(conversationId), clientMsgId, editor.botId);
        for (const r of replies) inactivity.observe(r.id, r.version, () => teamworkReplyContent(r.blocks));
        if (replies.some(teamworkReplyFailed)) throw new Error(t("助手会话未完成本次编辑，请查看会话后重试。"));
        const active = replies.some(r => r.status === "pending" || r.status === "streaming" || hasActiveRunCard(r.blocks) || hasPendingCardAction(r.blocks));
        const final = teamworkFinalReply(replies) ?? legacyForegroundReply(replies.filter(r => r.status === "complete"));
        if (!active && final) finish(() => resolve(final.text));
        else if (!inactivity.remainingMs) throw new Error(t("助手会话长时间没有新进展，请查看会话后重试。"));
      } catch (err) { finish(() => reject(err)); }
      finally { reading = false; }
    };
    const timer = setInterval(() => { void read(); }, 1500);
    const unsubscribe = conn.subscribe(() => { void read(); });
    signal.addEventListener("abort", abort, { once: true });
    void read();
  });
  signal.throwIfAborted();
  const outcome = parseAssistantReply(config, participants, reply);
  return { ...outcome, conversationId, participants };
}
