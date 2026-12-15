import { blocksText, type Conversation, type Message } from "../../src/client-protocol/index.js";
import { anyRun, isRunActive, RUN_DELIVERY_ANSWER_ELEMENT, RUN_FINAL_ANSWER_ELEMENT } from "../../src/client-protocol/run.js";
import { runPlanPreview } from "../../src/client-protocol/run-plan.js";
import type { HubConnection } from "./connection.js";
import { uploadFile } from "./files.js";

const MAX_ACTIVE_TURNS_PER_FRAME = 32;
const MAX_REPLY_TEXT_BYTES = 256 * 1024;
const MAX_TOOLS_PER_SNAPSHOT = 32;
const MAX_TODOS_PER_SNAPSHOT = 32;

export type BotBridgeBotSummary = {
  id: string;
  name: string;
  online: boolean;
  engine: string;
  model: string;
};

export type BotBridgeTarget = {
  conversationId: string;
  title: string;
  type: "direct" | "group";
  bots: BotBridgeBotSummary[];
  isCurrent: boolean;
};

export type BotBridgeTargetDescription = {
  conversationId: string;
  conversationTitle: string;
  botNames: string[];
  targetBotId?: string;
};

export type BotBridgeAttachmentInput = {
  filename: string;
  mime?: string;
  content: Uint8Array;
};

export type BotBridgeSendInput = {
  conversationId: string;
  botId?: string;
  prompt: string;
  attachments?: readonly BotBridgeAttachmentInput[];
};

export type BotBridgeSendResult = {
  turnId: string;
  conversationId: string;
  clientMsgId: string;
};

export type BotBridgeTurnTool = {
  name: string;
  status: string;
  detail?: string;
};

export type BotBridgeTurnTodo = {
  text: string;
  done: boolean;
};

export type BotBridgeTurnSnapshot = {
  turnId: string;
  conversationId: string;
  status: "queued" | "streaming" | "complete" | "error";
  botId?: string;
  botName?: string;
  phase?: string;
  tools: BotBridgeTurnTool[];
  todos: BotBridgeTurnTodo[];
  text: string;
  updatedAt?: number;
};

export type BotBridgeAdapter = {
  listTargets(): Promise<{ currentConversationId?: string; targets: BotBridgeTarget[] }>;
  describeTarget(conversationId: string, botId?: string): Promise<BotBridgeTargetDescription | null>;
  sendTurn(input: BotBridgeSendInput): Promise<BotBridgeSendResult>;
  pollTurn(turnId: string): Promise<BotBridgeTurnSnapshot | null>;
  cancelTurn(turnId: string): Promise<boolean>;
  dispose(): void;
};

export type TrackedBotTurn = {
  turnId: string;
  conversationId: string;
  clientMsgId: string;
  botId?: string;
  userId: string;
};

function randomBridgeId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, "")}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && encoder.encode(text.slice(0, end)).byteLength > maxBytes) {
    end = Math.max(0, end - Math.max(1, Math.floor((end * 0.1))));
  }
  return text.slice(0, end);
}

/** Match the Hub's explicit reply association to the plugin's sent input.
 * History order can interleave several user inputs and Bot turns. */
export function extractBotTurnSnapshot(
  turn: TrackedBotTurn,
  messages: readonly Message[],
  botNamesById: ReadonlyMap<string, string>,
): BotBridgeTurnSnapshot {
  const userMsg = messages.find((m) =>
    m.conversationId === turn.conversationId && m.clientMsgId === turn.clientMsgId
    && m.authorType === "user" && m.status !== "deleted"
    && m.authorId === turn.userId,
  );
  if (!userMsg) {
    return {
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      status: "queued",
      tools: [],
      todos: [],
      text: "",
    };
  }
  const botReplies = messages.filter((m) =>
    m.conversationId === turn.conversationId && m.authorType === "bot" && m.status !== "deleted"
    && m.replyTo === userMsg.id && (turn.botId === undefined || m.authorId === turn.botId),
  );

  if (botReplies.length === 0) {
    return {
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      status: "queued",
      tools: [],
      todos: [],
      text: "",
      updatedAt: userMsg.createdAt,
    };
  }

  const latest = botReplies[botReplies.length - 1]!;
  let phase: string | undefined;
  let tools: BotBridgeTurnTool[] = [];
  let todos: BotBridgeTurnTodo[] = [];
  const textParts: string[] = [];
  let runActive = false;
  let runFailed = false;

  for (const msg of botReplies) {
    for (const block of msg.blocks) {
      if (block.type === "text" && block.text) {
        textParts.push(block.text);
      } else if (block.type === "run") {
        phase = block.phase;
        tools = block.tools.slice(-MAX_TOOLS_PER_SNAPSHOT).map((tool) => ({
          name: tool.name,
          status: tool.status,
          ...(tool.detail ? { detail: tool.detail.slice(0, 240) } : {}),
        }));
        todos = block.todos.slice(-MAX_TODOS_PER_SNAPSHOT).map((todo) => ({
          text: todo.text.slice(0, 200),
          done: todo.done,
        }));
      } else if (block.type === "card") {
        const run = anyRun(block);
        if (!run) {
          const text = blocksText([block]);
          if (text) textParts.push(text);
          continue;
        }
        // Foreground Gateway runs publish their answer, current tool and plan
        // in a card. Scoped/background cards use a separate lifecycle.
        if (block.extra?.scopedRun !== undefined) continue;
        phase = run.phase;
        runActive ||= isRunActive(run.phase);
        runFailed ||= run.phase === "error" || run.phase === "interrupted";
        const tool = run.current;
        tools = tool?.kind === "tool" && tool.name ? [{ name: tool.name, status: tool.status }] : [];
        const plan = runPlanPreview(block, run);
        todos = plan?.items.slice(-MAX_TODOS_PER_SNAPSHOT).map((item) => ({
          text: item.content.slice(0, 200), done: item.status === "completed",
        })) ?? [];
        for (const element of block.elements) {
          if (element.type === "markdown" && element.text && (
            element.name === RUN_FINAL_ANSWER_ELEMENT || element.name === RUN_DELIVERY_ANSWER_ELEMENT
            || /^md_\d+$/.test(element.id ?? "")
          )) textParts.push(element.text);
        }
      }
    }
  }

  const status: BotBridgeTurnSnapshot["status"] = runFailed || botReplies.some((m) => m.status === "error")
    ? "error"
    : runActive || botReplies.some((m) => m.status === "streaming" || m.status === "pending")
      ? "streaming"
      : "complete";

  return {
    turnId: turn.turnId,
    conversationId: turn.conversationId,
    status,
    botId: latest.authorId,
    botName: botNamesById.get(latest.authorId) ?? latest.authorId,
    ...(phase ? { phase } : {}),
    tools,
    todos,
    text: truncateUtf8(textParts.join("\n\n"), MAX_REPLY_TEXT_BYTES),
    updatedAt: latest.createdAt,
  };
}

function isEligibleConversation(conversation: Conversation): boolean {
  return !conversation.archived && !conversation.hidden && conversation.botIds.length > 0;
}

export function createPluginBotBridge(options: {
  connection: HubConnection;
  currentConversationId?: string;
  isActive: () => boolean;
  onTurnUpdate?: (snapshot: BotBridgeTurnSnapshot) => void;
}): BotBridgeAdapter {
  const { connection, currentConversationId, isActive, onTurnUpdate } = options;
  const userId = connection.state.user?.id;
  let disposed = false;
  const active = () => !disposed && isActive() && !connection.isClosed && !connection.isReadOnly
    && userId !== undefined && connection.state.user?.id === userId;
  const turns = new Map<string, {
    turn: TrackedBotTurn;
    unsubscribe?: () => void;
    lastDigest: string;
    revision: number;
  }>();

  const botMap = () => new Map(connection.state.bots.map((bot) => [bot.id, bot]));
  const botNames = () => new Map(connection.state.bots.map((bot) => [bot.id, bot.name]));

  const emitTurnUpdate = async (turnId: string) => {
    const entry = turns.get(turnId);
    if (!entry || !active()) return;
    const revision = ++entry.revision;
    const messages = await connection.cache.messages(entry.turn.conversationId).catch(() => null);
    if (!messages || turns.get(turnId) !== entry || entry.revision !== revision || !active()) return;
    const snapshot = extractBotTurnSnapshot(entry.turn, messages, botNames());
    const digest = JSON.stringify(snapshot);
    if (digest === entry.lastDigest) return;
    entry.lastDigest = digest;
    onTurnUpdate?.(snapshot);
  };

  return {
    async listTargets() {
      if (!active()) {
        return { ...(currentConversationId ? { currentConversationId } : {}), targets: [] };
      }
      const conversations = await connection.cache.conversations();
      if (!active()) return { targets: [] };
      const bots = botMap();
      const targets: BotBridgeTarget[] = [];
      for (const conv of conversations) {
        if (!isEligibleConversation(conv)) continue;
        const memberBots: BotBridgeBotSummary[] = [];
        for (const botId of conv.botIds) {
          const bot = bots.get(botId);
          if (!bot || bot.deletedAt) continue;
          memberBots.push({
            id: bot.id,
            name: bot.name,
            online: Boolean(bot.online),
            engine: bot.engine,
            model: bot.model,
          });
        }
        if (memberBots.length === 0) continue;
        targets.push({
          conversationId: conv.id,
          title: conv.title,
          type: conv.type,
          bots: memberBots,
          isCurrent: conv.id === currentConversationId,
        });
      }
      targets.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
        const aOnline = a.bots.some((bot) => bot.online) ? 1 : 0;
        const bOnline = b.bots.some((bot) => bot.online) ? 1 : 0;
        if (aOnline !== bOnline) return bOnline - aOnline;
        return a.title.localeCompare(b.title);
      });
      return {
        ...(currentConversationId ? { currentConversationId } : {}),
        targets,
      };
    },

    async describeTarget(conversationId: string, botId?: string) {
      if (!active()) return null;
      const conversations = await connection.cache.conversations();
      if (!active()) return null;
      const conv = conversations.find((c) => c.id === conversationId);
      if (!conv || !isEligibleConversation(conv)) return null;
      const bots = botMap();
      if (botId) {
        if (!conv.botIds.includes(botId)) return null;
        const target = bots.get(botId);
        if (!target || target.deletedAt) return null;
        return {
          conversationId: conv.id,
          conversationTitle: conv.title,
          botNames: [target.name],
          targetBotId: target.id,
        };
      }
      const names = conv.botIds
        .map((id) => bots.get(id))
        .filter((bot): bot is NonNullable<typeof bot> => Boolean(bot && !bot.deletedAt))
        .map((bot) => bot.name);
      if (names.length === 0) return null;
      return {
        conversationId: conv.id,
        conversationTitle: conv.title,
        botNames: names,
      };
    },

    async sendTurn(input: BotBridgeSendInput) {
      if (!userId || !active()) {
        throw new Error("bot_bridge_offline");
      }
      const described = await this.describeTarget(input.conversationId, input.botId);
      if (!described) throw new Error("bot_target_unavailable");

      const uploadedIds: string[] = [];
      for (const att of input.attachments ?? []) {
        if (!active()) throw new Error("bot_bridge_offline");
        const bytes = new Uint8Array(att.content.byteLength);
        bytes.set(att.content);
        const file = new File([bytes], att.filename, { type: att.mime || "application/octet-stream" });
        const attachmentId = await uploadFile(connection, described.conversationId, file, () => {});
        uploadedIds.push(attachmentId);
      }
      if (!active()) throw new Error("bot_bridge_offline");

      const turnId = randomBridgeId("pturn");
      const clientMsgId = randomBridgeId("plugin");
      await connection.send({
        v: 1,
        type: "message.send",
        conversationId: described.conversationId,
        clientMsgId,
        text: input.prompt,
        attachments: uploadedIds,
        ...(described.targetBotId ? { mentions: [described.targetBotId] } : {}),
      });

      if (!active()) throw new Error("bot_bridge_offline");
      if (turns.size >= MAX_ACTIVE_TURNS_PER_FRAME) {
        const oldestKey = turns.keys().next().value;
        if (oldestKey) {
          turns.get(oldestKey)?.unsubscribe?.();
          turns.delete(oldestKey);
        }
      }
      const turn: TrackedBotTurn = {
        turnId,
        conversationId: described.conversationId,
        clientMsgId,
        ...(described.targetBotId ? { botId: described.targetBotId } : {}),
        userId,
      };
      const entry = { turn, unsubscribe: undefined as (() => void) | undefined, lastDigest: "", revision: 0 };
      turns.set(turnId, entry);
      entry.unsubscribe = connection.subscribeConversationHistory(described.conversationId, () => {
        void emitTurnUpdate(turnId);
      });
      // A fast reply can have reached the cache while send was still resolving.
      void emitTurnUpdate(turnId);
      return { turnId, conversationId: described.conversationId, clientMsgId };
    },

    async pollTurn(turnId: string) {
      if (!active()) return null;
      const entry = turns.get(turnId);
      if (!entry) return null;
      const messages = await connection.cache.messages(entry.turn.conversationId);
      return active() && turns.get(turnId) === entry ? extractBotTurnSnapshot(entry.turn, messages, botNames()) : null;
    },

    async cancelTurn(turnId: string) {
      const entry = turns.get(turnId);
      if (!entry) return false;
      entry.unsubscribe?.();
      turns.delete(turnId);
      return true;
    },

    dispose() {
      disposed = true;
      for (const entry of turns.values()) {
        entry.unsubscribe?.();
      }
      turns.clear();
    },
  };
}
