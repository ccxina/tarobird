import { isTeamworkConfirmationCard } from "../client-protocol/teamwork-confirmation.js";
import { mayDeliverRoomHandoff, pendingProjectReviewResume, quotedProjectReview } from "./group-room-context.js";
import { requireTeamworkWorkOpen, teamworkInputBinding } from "./teamwork-stop.js";
import type { TeamworkWorkBinding } from "../client-protocol/teamwork-stop.js";
import { antigravityFamily } from "../client-protocol/antigravity-presets.js";
import { retainGroupSettlement } from "./group-handoff-recovery.js";
import { cleanAntigravityGoalResult, isAntigravityGoalClear } from "./antigravity-goal-result.js";
import { groupRecipientKeysSchema } from "../client-protocol/group-recipients.js";
import { hostT } from "../locales/index.js";
import { workbenchContextSchema, type WorkbenchContext } from "../client-protocol/workbench.js";
import { reserveWorkbenchHistory, workbenchContextDigest, type WorkbenchContextReceipt } from "./workbench-history.js";
import { BOT_AVATAR_DEFAULT_PREFIX } from "./bot-avatar-default.js";
import { botAvatarById } from "../client-protocol/bot-avatar-catalog.js";
import { botRoleSchema, conversationTicketSchema, type BotRole } from "../client-protocol/dispatch.js";
import { nativeInputProgressSchema } from "../client-protocol/native-input.js";
import { steeringApplicationSchema } from "../client-protocol/steering-outcome.js";
import { deletedMessage, deleteMessagesSchema, personalMessageEvent, messageEventId } from "../client-protocol/message-deletion.js";
import { MAX_CLEAR_MESSAGES, MESSAGE_CLEAR_ACTIVE, clearMessagesInputSchema, hasPendingCardAction, pendingCardActionKind, type ClearMessagesInput, type ClearMessagesPlan, type ClearMessagesResult } from "../client-protocol/message-clear.js";
import { isGoalTurnEnded, isRunActive, anyRun, nativeRun, scopedJournal, runSummarySchema } from "../client-protocol/run.js";
import { RUN_PLAN_ACTIVITY, runPlanActivity, runPlanPreview } from "../client-protocol/run-plan.js";
import { runChangesSummarySchema } from "../client-protocol/run-changes.js";
import { backgroundTaskGroup } from "../client-protocol/background-task-group.js";
import { answerFollowup, activeAnswerFollowup } from "../client-protocol/answer-followup.js";
import { queueNotice } from "../client-protocol/queue-notice.js";
import { transcriptionState } from "../client-protocol/voice-presentation.js";
import { SEARCH_EXCERPT_CHARS, SEARCH_PAGE_SIZE, searchCursorSchema, searchPageSchema, type SearchFilters, type SearchPage } from "../client-protocol/search.js";
import { steerResultSchema, type SteerResult } from "../client-protocol/steering.js";
import { extractLinks, normalizedLink, linkPreviewSchema, linkPreviewStyleSchema, type LinkPreview, type LinkPreviewStyle } from "../client-protocol/links.js";
import { forwardedBlocks, messageAttachmentIds } from "../client-protocol/forwarding.js";
import { isGeneratedVoiceFilename } from "../client-protocol/voice-presentation.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_FRAME_BYTES, MESSAGE_ATTACHMENT_LIMIT, crossHostForwardInputSchema, idSchema, blocksText, conversationSchema, eventSchema, messageSchema, type Block, type CardElement, type ClientFrame, type Conversation, type CrossHostForwardInput, type HubEvent, type Json, type Message } from "../client-protocol/index.js";
import type { SnapshotFrame } from "../client-protocol/snapshot.js";
import { enqueueEventPush } from "./push/model.js";
import { HubDatabase, type SqlValue } from "./database.js";
import { clientReplayHeadSql, replayHeadSql } from "./event-history-sql.js";
import { MessageActivityIndex, readConversationActivity, type MessageActivity } from "./message-activity.js";
import { HubAudit } from "./audit.js";
import { localDesktopControllersInTransaction } from "./local-controller.js";
import { groupSettingsSchema, type GroupSettingsInput } from "../client-protocol/groups.js";
import { legacyRoomJoinKey } from "./group-room-context.js";
import { GROUP_AVATAR_LIMIT, GROUP_MAX_TOTAL_MEMBERS, makeGroupMemberKey, type RemoteGroupAvatarMember } from "../client-protocol/group-members.js";
import { GROUP_DISCUSSION_MAX_MEMBERS, GROUP_DISCUSSION_MIN_MEMBERS, automaticGroupDiscussion, defaultGroupDiscussionPolicy, groupDiscussionPolicySchema, type GroupDiscussionPolicy, type GroupSettingsSnapshot } from "../client-protocol/group-discussion.js";
import { renameBotSchema, type RenameBotInput } from "../client-protocol/bots.js";
import { effortValueSchema, type EffortValue } from "../client-protocol/effort.js";
import { modelValueSchema } from "../client-protocol/model.js";
import { teamworkTurnSchema, type TeamworkTurn } from "../client-protocol/teamwork-turn.js";

import { HubError } from "./errors.js";
import { firstPromptTitle } from "./first-prompt-title.js";
export { HubError } from "./errors.js";
export type User = { id: string; name: string; role: "owner" | "member" };
export type Device = { id: string; user_id: string; name: string; platform: string; public_key: string; revoked: number; created_at: number; last_seen: number };
export type DeviceSummary = Omit<Device, "public_key"> & { nameSource?: "host" };
export type Bot = { id: string; name: string; engine: string; model: string; effort: string; online: number; managed?: number; deletedAt?: number; defaultAvatar?: string; role?: BotRole; workspacePath?: string };
type ConversationRow = { history_origin_json?: string | null; id: string; type: "direct" | "group"; title: string; title_pending: number; owner_id: string; parent_id: string | null; session_id: string | null; binding_id: string | null; workspace_path?: string | null; model_overrides_json?: string | null; effort_overrides_json?: string | null; archived: number; created_at: number; hidden: number; ticket_json: string | null };
function parseConversationModelOverrides(raw: string | null | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!idSchema.safeParse(key).success) continue;
      const model = modelValueSchema.safeParse(value);
      if (model.success && model.data) out[key] = model.data;
    }
    return Object.keys(out).length ? out : undefined;
  } catch { return undefined; }
}
function parseConversationEffortOverrides(raw: string | null | undefined): Record<string, Exclude<z.infer<typeof effortValueSchema>, "">> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, Exclude<z.infer<typeof effortValueSchema>, "">> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!idSchema.safeParse(key).success) continue;
      const effort = effortValueSchema.safeParse(value);
      if (effort.success && effort.data) out[key] = effort.data;
    }
    return Object.keys(out).length ? out : undefined;
  } catch { return undefined; }
}
export const USER_CONVERSATION_ROWS = `FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id
  WHERE m.member_type='user' AND m.member_id=?
  AND NOT EXISTS(SELECT 1 FROM history_operations h WHERE h.destination_conversation_id=c.id AND h.state!='applied')`;
type ConversationCreateOptions = { type?: "direct" | "group"; parentId?: string; dispatchWorker?: true; workspacePath?: string; titleFromFirstPrompt?: true };
type MessageRow = { auto_sealed_version?: number | null; teamwork_context_json?: string | null; teamwork_background?: number | null; teamwork_handoff?: number | null; group_recipient_keys_json?: string | null; history_json?: string | null; workbench_receipt_json?: string | null; discussion_json?: string | null; bot_source_json?: string | null; preview_style: string | null; preview_url: string | null; link_preview_json: string | null; forwarded_json: string | null; mentions_json: string; id: string; conversation_id: string; author_id: string; author_type: "user" | "bot" | "system"; blocks_json: string; status: Message["status"]; version: number; client_msg_id: string | null; reply_to: string | null; created_at: number };
type MessageHeader = Pick<MessageRow, "id" | "conversation_id" | "author_id" | "author_type" | "created_at" | "version" | "client_msg_id">;
function deletedMessageRow(row: MessageHeader): Message {
  return deletedMessage({ id: row.id, conversationId: row.conversation_id, authorId: row.author_id, authorType: row.author_type,
    createdAt: row.created_at, status: "complete", version: row.version, blocks: [], ...(row.client_msg_id ? { clientMsgId: row.client_msg_id } : {}) });
}
const activeRunPhases = runSummarySchema.shape.phase.options.filter(isRunActive);
const activeRunPhaseParams = activeRunPhases.map(() => "?").join(",");
export type AttachmentRow = { id: string; conversation_id: string; owner_id: string; sha256: string; size: number; mime: string; name: string; stored_name: string; complete: number; created_at: number };
export type StoredEvent = { conversation_id: string; seq: number; kind: HubEvent["kind"]; payload_json: string; at: number };
/** Runs inside an already-owned write transaction; must not reenter db.serial. */
export type TransactionGuard = () => Promise<unknown>;
/** Frozen-context digest, plus (on a run source) later inputs that may have reached that run. */
type SteeringInputReceipt = Partial<WorkbenchContextReceipt> & { inputs?: string[]; inputsTruncated?: true };
const MAX_RUN_INPUTS = 8;
type ActiveRemoteGroupMember = {
  member_key: string; host_id: string; host_name: string; host_public_key: string | null;
  bot_id: string; session_id: string; name_snapshot: string;
};
export type SendMessageInput = { teamworkWork?: TeamworkWorkBinding; teamworkTurn?: TeamworkTurn; teamworkBackground?: true; teamworkHandoff?: true; workbench?: WorkbenchContext; groupReplyGuard?: import("../client-protocol/index.js").GroupReplyGuard; parallelCapable?: boolean; designatedCapable?: boolean; groupDiscussion?: Message["groupDiscussion"]; botSource?: Message["botSource"]; conversationId: string; clientMsgId: string; text: string; attachments: string[]; replyTo?: string; retryOf?: string; mentions?: string[]; previewUrl?: string | null; previewStyle?: LinkPreviewStyle };
export type RemoteGroupDispatch = { userId: string; groupId: string; conversationId: string; message: Message; questionIds: string[] };
/** Downgraded settings revision returned to pre-1.7 (1.6.0) clients that do not
 * understand `mode: "designated"` and parse discussion modes with a closed enum. */
export function groupSettingsCompatRevision(revision: string): string {
  return `${revision}_compat`;
}
/** Projects `designated` as `mentions` with a distinct compat revision for clients
 * without `groups.cross-host.v1`, keeping their strict Zod parsers & composer usable
 * for explicit @-mentions while preventing unmentioned sends or silent policy overwrites. */
export function compatGroupSettings(settings: GroupSettingsSnapshot, designatedCapable: boolean, remoteSpeakersCapable = true): GroupSettingsSnapshot {
  const policy = settings.policy;
  const hideDesignated = !designatedCapable && policy.mode === "designated";
  const hidePeers = !remoteSpeakersCapable && policy.botOrder.some(id => id.startsWith("remote:"));
  if (!hideDesignated && !hidePeers && remoteSpeakersCapable) return settings;
  const { designatedMemberKey, ...snapshot } = settings;
  return {
    ...snapshot, ...(remoteSpeakersCapable ? { designatedMemberKey } : {}),
    policy: { ...policy, mode: hideDesignated ? "mentions" : policy.mode,
      botOrder: hidePeers ? policy.botOrder.filter(id => !id.startsWith("remote:")) : policy.botOrder },
    revision: hideDesignated ? groupSettingsCompatRevision(settings.revision) : settings.revision,
  };
}
export type BotPublishInput = { runPlanRefresh?: true; id?: string; conversationId: string; blocks: Block[]; status?: Message["status"]; replyTo?: string; version?: number };
export function newId(prefix: string): string { return `${prefix}_${randomUUID().replaceAll("-", "")}`; }
const historyCursorSchema = z.object({ v: z.literal(1), scope: z.string().regex(/^[a-f0-9]{64}$/), at: z.number().int().safe(), id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/) }).strict();
function historySearchWhere(userId: string, query: string, filters: SearchFilters, joined = false): { conditions: string[]; params: SqlValue[] } {
  const conditions = ["m.status!='deleted'", "EXISTS(SELECT 1 FROM conversation_members c WHERE c.conversation_id=m.conversation_id AND c.member_type='user' AND c.member_id=?)"];
  conditions.push("NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.user_id=? AND d.message_id=m.id)");
  // Scheduler inputs only borrow note resources; they are not searchable shares.
  conditions.push("NOT EXISTS(SELECT 1 FROM group_discussion_turns t WHERE t.input_message_id=m.id)");
  const params: SqlValue[] = [userId, userId];
  // LIKE without ESCAPE lets FTS5 use trigrams. With literal wildcards, first
  // select indexed candidates and then apply the escaped exact substring filter.
  const wildcard = /[%_]/.test(query), body = joined ? "f.body" : "body";
  const match = `${body} LIKE ?${wildcard ? ` AND ${body} LIKE ? ESCAPE '\\'` : ""}`;
  conditions.push(joined ? `(${match})` : `m.id IN (SELECT message_id FROM messages_fts WHERE ${match})`);
  params.push(`%${query}%`);
  if (wildcard) params.push(`%${query.replace(/[\\%_]/g, (s) => `\\${s}`)}%`);
  if (filters.botId) { conditions.push("EXISTS(SELECT 1 FROM conversation_members b WHERE b.conversation_id=m.conversation_id AND b.member_type='bot' AND b.member_id=?)"); params.push(filters.botId); }
  if (filters.conversationId) { conditions.push("m.conversation_id=?"); params.push(filters.conversationId); }
  if (filters.from !== undefined) { conditions.push("m.created_at>=?"); params.push(filters.from); }
  if (filters.to !== undefined) { conditions.push("m.created_at<=?"); params.push(filters.to); }
  if (filters.hasFile) conditions.push("EXISTS(SELECT 1 FROM json_tree(m.blocks_json) media WHERE media.key='attachmentId' AND media.type='text')");
  return { conditions, params };
}
export class HubStore {
  private listeners = new Set<(event: HubEvent) => void>();
  private remoteDispatchListeners = new Set<(dispatch: RemoteGroupDispatch) => void>();
  private searchTail: Promise<unknown> = Promise.resolve();
  private readonly auditLog: HubAudit;
  constructor(readonly db: HubDatabase) { this.auditLog = new HubAudit(db); }
  static async open(directory: string): Promise<HubStore> {
    const store = new HubStore(await HubDatabase.open(directory));
    try {
      await store.db.serial(async () => {
        await store.db.run("INSERT OR IGNORE INTO users VALUES ('owner', 'Owner', 'owner')");
      });
      await store.repairAntigravityGoalResults().catch(() => {
        // A repair is atomic. Leave its completion key unset so the next
        // startup can retry without blocking users from opening the Hub.
        process.stderr.write("Could not repair historical Antigravity goal replies. The Hub will retry at next startup.\n");
      });
      return store;
    } catch (error) { await store.db.close().catch(() => undefined); throw error; }
  }
  private async repairAntigravityGoalResults(): Promise<void> {
    await this.db.transaction(async () => {
      if (await this.db.get("SELECT 1 FROM meta WHERE key='agy_goal_cancellation_repaired'")) return;
      if (await this.db.get("SELECT 1 FROM bots WHERE engine='antigravity' LIMIT 1")) {
        const candidates = await this.db.all<MessageRow & { source_blocks: string }>(`
          SELECT m.*,source.blocks_json AS source_blocks FROM messages m
          JOIN bots b ON b.id=m.author_id AND b.engine='antigravity'
          JOIN messages source ON source.id=m.reply_to AND source.conversation_id=m.conversation_id
          WHERE m.author_type='bot' AND m.status='complete' AND source.author_type='user'
            AND source.forwarded_json IS NULL AND source.bot_source_json IS NULL
            AND instr(m.blocks_json,'GOAL_CANCELLED')>0
          ORDER BY m.conversation_id`);
        let activityConversation: string | undefined;
        let activity: Map<string, MessageActivity> | undefined;
        for (const row of candidates) {
          if (!this.isAntigravityGoalSource(row.source_blocks)) continue;
          let prior: Message;
          try { prior = this.decodeMessage(row); } catch { continue; }
          const blocks = cleanAntigravityGoalResult(prior.blocks);
          if (blocks === prior.blocks) continue;
          if (prior.conversationId !== activityConversation) {
            activityConversation = prior.conversationId;
            const { seq } = (await this.db.get<{ seq: number }>(replayHeadSql, [activityConversation]))!;
            activity = (await readConversationActivity(this.db, activityConversation, seq)).activity;
          }
          const original = activity?.get(prior.id);
          const message = { ...prior, blocks, version: prior.version + 1 };
          await this.saveMessage(message);
          const contentAt = original?.contentAt ?? prior.createdAt;
          const refresh = await this.append(message.conversationId, "message.updated", message, false, contentAt);
          await this.db.run("INSERT INTO agy_goal_card_repairs VALUES(?,?,?,?,?,?)", [
            message.conversationId, message.id, refresh.seq, original?.contentSeq ?? 0, contentAt, original?.unreadSeq ?? 0,
          ]);
        }
      }
      await this.db.run("INSERT INTO meta VALUES('agy_goal_cancellation_repaired','1')");
    });
  }
  private isAntigravityGoalSource(json: string): boolean {
    let blocks: unknown;
    try { blocks = JSON.parse(json); } catch { return false; }
    const source = Array.isArray(blocks) && blocks.length === 1 ? blocks[0] : undefined;
    return source?.type === "text" && typeof source.text === "string" && isAntigravityGoalClear(source.text);
  }
  private async antigravityGoalBlocks(botId: string, conversationId: string, replyTo: string | undefined, blocks: Block[]): Promise<Block[]> {
    if (!replyTo) return blocks;
    const cleaned = cleanAntigravityGoalResult(blocks);
    if (cleaned === blocks) return blocks;
    const source = await this.db.get<{ blocks_json: string }>(`
      SELECT m.blocks_json FROM messages m JOIN bots b ON b.id=? AND b.engine='antigravity'
      WHERE m.id=? AND m.conversation_id=? AND m.author_type='user'
        AND m.forwarded_json IS NULL AND m.bot_source_json IS NULL`, [botId, replyTo, conversationId]);
    return source && this.isAntigravityGoalSource(source.blocks_json) ? cleaned : blocks;
  }
  subscribe(listener: (event: HubEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(event: HubEvent): void { for (const listener of this.listeners) { try { listener(event); } catch { /* A socket failure cannot roll back a committed event. */ } } }
  onRemoteDispatch(listener: (dispatch: RemoteGroupDispatch) => void): () => void { this.remoteDispatchListeners.add(listener); return () => this.remoteDispatchListeners.delete(listener); }
  private emitRemoteDispatch(dispatch: RemoteGroupDispatch): void { for (const listener of this.remoteDispatchListeners) { try { listener(dispatch); } catch { /* A listener error cannot roll back committed work. */ } } }
  async audit(kind: string, actor: string | null, detail: Record<string, string | number | boolean> = {}): Promise<void> {
    await this.auditLog.write(kind, actor, detail);
  }
  flushAudit(): Promise<void> { return this.auditLog.flush(); }
  // Called only while holding db.serial/transaction.
  async requireMember(userId: string, conversationId: string): Promise<void> {
    if (!await this.db.get("SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_type='user' AND member_id=?", [conversationId, userId])) throw new HubError("conversation_forbidden", 403);
  }
  async requireBot(botId: string, conversationId: string): Promise<void> {
    if (!await this.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL", [botId])) throw new HubError("bot_deleted", 410);
    if (!await this.db.get("SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_type='bot' AND member_id=?", [conversationId, botId])) throw new HubError("bot_forbidden", 403);
  }
  async requireOwner(userId: string): Promise<void> {
    if (!await this.isOwnerInTransaction(userId)) throw new HubError("owner_required", 403);
  }
  private async isOwnerInTransaction(userId: string): Promise<boolean> {
    return (await this.db.get<Pick<User, "role">>("SELECT role FROM users WHERE id=?", [userId]))?.role === "owner";
  }
  isOwner(userId: string): Promise<boolean> { return this.db.serial(() => this.isOwnerInTransaction(userId)); }
  user(userId: string): Promise<User | undefined> { return this.db.serial(() => this.db.get<User>("SELECT * FROM users WHERE id=?", [userId])); }
  device(deviceId: string): Promise<Device | undefined> { return this.db.serial(() => this.db.get<Device>("SELECT * FROM devices WHERE id=?", [deviceId])); }
  devices(userId: string): Promise<DeviceSummary[]> {
    return this.db.serial(async () => {
      await this.requireOwner(userId);
      const linked = await localDesktopControllersInTransaction(this.db, true);
      const devices = await this.db.all<DeviceSummary>("SELECT id,user_id,name,platform,revoked,created_at,last_seen FROM devices ORDER BY created_at");
      return devices.map(device => linked.has(device.id) ? { ...device, nameSource: "host" } : device);
    });
  }
  bots(userId: string, includeDeleted = false): Promise<Bot[]> {
    return this.db.serial(async () => {
      const owner = await this.isOwnerInTransaction(userId);
      const rows = await this.db.all<Omit<Bot, "role" | "workspacePath"> & { role: string; deleted_at: number | null; assigned_avatar: string | null; workspace_path: string | null }>(`SELECT id,name,engine,model,effort,online,role,deleted_at,workspace_path,(SELECT value FROM meta WHERE key=?||bots.id) AS assigned_avatar,EXISTS(SELECT 1 FROM managed_bots m WHERE m.bot_id=bots.id) AS managed FROM bots WHERE (? OR deleted_at IS NULL) AND (EXISTS(SELECT 1 FROM users WHERE id=? AND role='owner') OR (role NOT IN ('dispatcher','worker') AND id IN (SELECT bot_id FROM bot_grants WHERE user_id=?))) ORDER BY id`, [BOT_AVATAR_DEFAULT_PREFIX, Number(includeDeleted), userId, userId]);
      return rows.map(({ deleted_at, assigned_avatar, role, workspace_path, ...bot }) => {
        const assigned = botAvatarById(assigned_avatar), known = botRoleSchema.safeParse(role);
        return { ...bot, ...(known.success ? { role: known.data } : {}), ...(owner && workspace_path ? { workspacePath: workspace_path } : {}), ...(assigned ? { defaultAvatar: assigned.id } : {}), ...(deleted_at ? { online: 0, managed: 0, deletedAt: deleted_at } : {}) };
      });
    });
  }
  async botStatus(id: string, status: Partial<Pick<Bot, "engine" | "model" | "effort" | "online" | "workspacePath">>, validate?: TransactionGuard,
    antigravity?: { supportedEfforts: readonly EffortValue[]; previousModel?: string },
  ): Promise<Conversation[]> {
    const update = async () => {
      await validate?.();
      const current = await this.db.get<{ model: string }>("SELECT model FROM bots WHERE id=? AND deleted_at IS NULL", [id]);
      if (!current) throw new HubError("bot_deleted", 410);
      for (const field of ["engine", "model", "effort", "online"] as const) if (status[field] !== undefined) await this.db.run(`UPDATE bots SET ${field}=? WHERE id=?`, [status[field]!, id]);
      if (status.workspacePath !== undefined) await this.db.run("UPDATE bots SET workspace_path=? WHERE id=?", [status.workspacePath || null, id]);
      return antigravity && status.engine === "antigravity" && status.model !== undefined
        ? this.clearInheritedAntigravityEffortInTransaction(id, antigravity.previousModel ?? current.model, status.model, antigravity.supportedEfforts)
        : [];
    };
    return antigravity ? this.db.transaction(update) : this.db.serial(update);
  }
  private antigravityEffortRows(botId: string) {
    return this.db.all<{ id: string; model_overrides_json: string | null; effort_overrides_json: string | null }>(
      `SELECT c.id, c.model_overrides_json, c.effort_overrides_json
         FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id
        WHERE m.member_type='bot' AND m.member_id=? AND c.effort_overrides_json IS NOT NULL`,
      [botId],
    );
  }
  async hasInheritedAntigravityEffort(botId: string): Promise<boolean> {
    return this.db.serial(async () => (await this.antigravityEffortRows(botId)).some(row =>
      parseConversationEffortOverrides(row.effort_overrides_json)?.[botId]
        && !parseConversationModelOverrides(row.model_overrides_json)?.[botId]));
  }
  /** Bot-level changes outside the conversation picker can replace the family
   * that an unpinned chat used when it chose its preset. Retain the level when
   * the new family offers it. Pinned chats retain their own model and effort. */
  private async clearInheritedAntigravityEffortInTransaction(
    botId: string, previousModel: string, nextModel: string, supportedEfforts: readonly EffortValue[],
  ): Promise<Conversation[]> {
    if (antigravityFamily(previousModel) === antigravityFamily(nextModel)) return [];
    const rows = await this.antigravityEffortRows(botId);
    const changed: Conversation[] = [];
    for (const row of rows) {
      const efforts = parseConversationEffortOverrides(row.effort_overrides_json) ?? {};
      const effort = efforts[botId];
      if (!effort || supportedEfforts.includes(effort) || parseConversationModelOverrides(row.model_overrides_json)?.[botId]) continue;
      delete efforts[botId];
      await this.db.run("UPDATE conversations SET effort_overrides_json=? WHERE id=?",
        [Object.keys(efforts).length ? JSON.stringify(efforts) : null, row.id]);
      changed.push(await this.conversationRow(row.id));
    }
    return changed;
  }
  botName(userId: string, id: string): Promise<{ name: string }> {
    return this.db.serial(async () => {
      await this.requireOwner(userId);
      const bot = await this.db.get<{ name: string }>("SELECT name FROM bots WHERE id=? AND deleted_at IS NULL", [id]);
      if (!bot) throw new HubError("bot_not_found", 404);
      return bot;
    });
  }
  renameBot(userId: string, id: string, input: RenameBotInput, validate?: TransactionGuard): Promise<{ name: string }> {
    const { name, expectedName } = renameBotSchema.parse(input);
    return this.db.transaction(async () => {
      await validate?.(); await this.requireOwner(userId);
      const bot = await this.db.get<{ name: string }>("SELECT name FROM bots WHERE id=? AND deleted_at IS NULL", [id]);
      if (!bot) throw new HubError("bot_not_found", 404);
      // Retrying a lost receipt is safe; a stale edit must not overwrite a newer name.
      if (bot.name === name) return bot;
      if (bot.name !== expectedName) throw new HubError("bot_name_conflict", 409);
      await this.db.run("UPDATE bots SET name=? WHERE id=?", [name, id]);
      return { name };
    });
  }
  /** Keep durable history and files; revoke execution and admission atomically. */
  async deleteBot(userId: string, botId: string, expectedName: string, validate?: TransactionGuard): Promise<Conversation[]> {
    const result = await this.db.transaction(async () => {
      await validate?.(); await this.requireOwner(userId);
      const bot = await this.db.get<{ name: string; deleted_at: number | null }>("SELECT name,deleted_at FROM bots WHERE id=?", [botId]);
      if (!bot) throw new HubError("bot_not_found", 404);
      if (!await this.db.get("SELECT 1 FROM managed_bots WHERE bot_id=?", [botId])) throw new HubError("bot_delete_unmanaged", 409);
      // A lost response can be retried; the tombstone also blocks replayed creates.
      if (bot.deleted_at) return { conversations: [], events: [] as HubEvent[] };
      if (bot.name !== expectedName) throw new HubError("bot_name_conflict", 409);
      await this.db.run("UPDATE bots SET deleted_at=?,online=0 WHERE id=?", [Date.now(), botId]);
      await this.db.run("UPDATE deliveries SET status='failed' WHERE bot_id=? AND status='pending'", [botId]);
      await this.db.run("UPDATE action_deliveries SET status='complete',result_json=? WHERE bot_id=? AND status='pending'", [JSON.stringify({ ok: false, error: "bot_deleted" }), botId]);
      const rows = await this.db.all<MessageRow>(`SELECT * FROM messages WHERE author_type='bot' AND author_id=? AND status!='deleted'
        AND (status IN ('pending','streaming') OR blocks_json LIKE '%"actionId"%' OR EXISTS
          (SELECT 1 FROM json_each(blocks_json) b WHERE json_extract(b.value,'$.extra.nativeRun.phase') IN (${activeRunPhaseParams})
            OR json_extract(b.value,'$.extra.scopedRun.phase') IN (${activeRunPhaseParams})
            OR json_extract(b.value,'$.extra.answerFollowup.phase') IN ('queued','processing')
            OR json_type(b.value,'$.extra.appTranscription.active')='true'))`, [botId, ...activeRunPhases, ...activeRunPhases]);
      const events: HubEvent[] = [];
      const actionable = (elements: CardElement[]): boolean => elements.some(e => !!e.actionId || actionable(e.children ?? []));
      const disable = (element: CardElement): CardElement => {
        const { actionId, confirm, ...preserved } = element;
        // Web links open locally, without a Bot callback. Retire the obsolete
        // action ID but preserve their original enabled state and confirmation.
        const webLink = element.type === "button" && !!element.url && /^https?:\/\//i.test(element.url);
        return { ...preserved, ...(webLink && confirm ? { confirm } : {}), ...(actionId && !webLink ? { disabled: true } : {}), ...(element.children ? { children: element.children.map(disable) } : {}) };
      };
      for (const row of rows) {
        const old = this.decodeMessage(row);
        const running = ["pending", "streaming"].includes(old.status) || old.blocks.some(b => b.type === "card" && ((anyRun(b) && isRunActive(anyRun(b)!.phase)) || activeAnswerFollowup(answerFollowup(b)) || ["queued", "started"].includes(queueNotice(b, old)?.state ?? "") || transcriptionState(b)?.active === true));
        if (!running && !old.blocks.some(b => b.type === "card" && actionable(b.elements))) continue;
        // Old choices/configuration cards are durable history, not failed runs.
        // Keep their values, titles, terminal metadata and status; retire actions only.
        const message: Message = running ? this.interruptedRunMessage(old, "interrupted", "此 Bot 已删除，任务与待确认操作已停止，已有内容保留。") : {
          ...old, version: old.version + 1, blocks: old.blocks.map(block => block.type === "card" ? { ...block, elements: block.elements.map(disable) } : block),
        };
        await this.saveMessage(message); events.push(await this.append(message.conversationId, "message.updated", message, false));
      }
      const chats = await this.db.all<{ id: string; type: string }>("SELECT c.id,c.type FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id WHERE m.member_type='bot' AND m.member_id=?", [botId]);
      for (const chat of chats) {
        if (chat.type === "group") await this.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='bot' AND member_id=?", [chat.id, botId]);
        if (chat.type === "direct" || !await this.db.get("SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_type='bot'", [chat.id])) await this.db.run("UPDATE conversations SET archived=1 WHERE id=?", [chat.id]);
      }
      const retiredSessions = await this.db.all<{ conversation_id: string; group_id: string; session_id: string; member_key: string; bot_id: string; host_id: string }>(
        "SELECT conversation_id, group_id, session_id, member_key, bot_id, host_id FROM group_session_members WHERE kind='local' AND bot_id=? AND active=1",
        [botId],
      );
      if (retiredSessions.length) {
        const retiredAt = Date.now();
        await this.db.run("UPDATE group_session_members SET active=0, removed_at=? WHERE kind='local' AND bot_id=? AND active=1", [retiredAt, botId]);
        for (const row of retiredSessions) {
          await this.db.run(
            "INSERT OR REPLACE INTO group_former_sessions(conversation_id, group_id, session_id, member_key, bot_id, host_id, revoked_at) VALUES(?,?,?,?,?,?,?)",
            [row.conversation_id, row.group_id, row.session_id, row.member_key, row.bot_id, row.host_id, retiredAt],
          );
        }
      }
      const memberKey = `local:${botId}`;
      const defaultGroups = await this.db.all<{ group_id: string }>("SELECT group_id FROM group_designated_member WHERE member_key=?", [memberKey]);
      for (const { group_id } of defaultGroups) {
        await this.retireGroupDefaultInTransaction(group_id, memberKey, userId);
        events.push(await this.groupSettingsEventInTransaction(group_id));
      }
      await this.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), userId, "bot.deleted", JSON.stringify({ botId, retainedHistory: true, retainedFiles: true })]);
      return { conversations: await Promise.all(chats.map(c => this.conversationRow(c.id))), events };
    });
    for (const event of result.events) this.emit(event);
    return result.conversations;
  }
  private async remoteGroupAvatarMembers(groupId: string, limit: number): Promise<RemoteGroupAvatarMember[]> {
    const rows = await this.db.all<{ host_id: string; host_public_key: string | null; bot_id: string; avatar_snapshot: string | null }>(
      `SELECT host_id, host_public_key, bot_id, avatar_snapshot FROM group_session_members
       WHERE group_id=? AND conversation_id=? AND active=1 AND kind='remote'
       ORDER BY host_id, bot_id, joined_at, session_id`,
      [groupId, groupId],
    );
    const members = new Map<string, RemoteGroupAvatarMember>();
    for (const row of rows) {
      const memberKey = makeGroupMemberKey("remote", row.host_id, row.bot_id);
      const hostId = row.host_public_key ? `hub_${createHash("sha256").update(Buffer.from(row.host_public_key, "base64")).digest("hex")}` : undefined;
      const identity = hostId ? makeGroupMemberKey("remote", hostId, row.bot_id) : memberKey;
      if (members.has(identity)) continue;
      const preset = botAvatarById(row.avatar_snapshot)?.id;
      // The snapshot is a catalog ID or a reference, never image bytes or a route.
      const profile = hostId && row.avatar_snapshot?.startsWith(`profile:bot:${row.bot_id}:v`)
        ? { hostId, botId: row.bot_id } : undefined;
      members.set(identity, { memberKey, ...(preset ? { preset } : {}), ...(profile ? { profile } : {}) });
      if (members.size === limit) break;
    }
    return [...members.values()];
  }
  private async requireConversationRow(id: string): Promise<ConversationRow> {
    const row = await this.db.get<ConversationRow>("SELECT * FROM conversations WHERE id=?", [id]);
    if (!row) throw new HubError("conversation_not_found", 404);
    return row;
  }
  private async conversationRow(id: string, includeWorkspace = true): Promise<Conversation> {
    return this.projectConversation(await this.requireConversationRow(id), includeWorkspace);
  }
  private async projectConversation(row: ConversationRow, includeWorkspace = true): Promise<Conversation> {
    const { id } = row;
    const bots = await this.db.all<{ member_id: string }>("SELECT member_id FROM conversation_members WHERE conversation_id=? AND member_type='bot' ORDER BY member_id", [id]);
    const remoteRoster = row.type === "group" && !row.parent_id
      ? await this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM group_session_members WHERE conversation_id=? AND kind='remote' AND active=1", [id])
      : undefined;
    const remoteAvatarMembers = remoteRoster?.count && bots.length < GROUP_AVATAR_LIMIT
      ? await this.remoteGroupAvatarMembers(id, GROUP_AVATAR_LIMIT - bots.length) : undefined;
    const modelOverrides = parseConversationModelOverrides(row.model_overrides_json);
    const effortOverrides = parseConversationEffortOverrides(row.effort_overrides_json);
    return conversationSchema.parse({ ...(row.title_pending ? { titleFromFirstPrompt: true } : {}), ...(remoteRoster?.count ? { remoteMemberCount: remoteRoster.count } : {}), ...(remoteAvatarMembers && remoteAvatarMembers.length ? { remoteAvatarMembers } : {}), ...(row.history_origin_json ? { historyOrigin: JSON.parse(row.history_origin_json) } : {}), id: row.id, type: row.type, title: row.title, ownerId: row.owner_id, ...(row.parent_id ? { parentId: row.parent_id } : {}), botIds: bots.map((b) => b.member_id), archived: !!row.archived, ...(row.session_id ? { sessionId: row.session_id } : {}), ...(row.binding_id ? { bindingId: row.binding_id } : {}), ...(includeWorkspace && row.workspace_path ? { workspacePath: row.workspace_path } : {}), ...(modelOverrides ? { modelOverrides } : {}), ...(effortOverrides ? { effortOverrides } : {}), createdAt: row.created_at,
      ...(row.hidden ? { hidden: true } : {}), ...(row.ticket_json ? { ticket: conversationTicketSchema.parse(JSON.parse(row.ticket_json)) } : {}) });
  }
  /** Persist or clear a single Bot's model override on one conversation (#343).
   * Preserves the conversation's effort override when `isEffortSupported` approves it;
   * otherwise clears an incompatible effort override in the same transaction. */
  async updateConversationModel(
    userId: string,
    conversationId: string,
    botId: string,
    model: string,
    options: { isEffortSupported?: (effort: Exclude<EffortValue, "">) => boolean } = {},
    validate?: TransactionGuard,
  ): Promise<Conversation> {
    const parsedModel = modelValueSchema.parse(model);
    return this.db.transaction(async () => {
      await validate?.();
      await this.requireOwner(userId);
      await this.requireMember(userId, conversationId);
      await this.requireBot(botId, conversationId);
      const row = await this.db.get<{ archived: number; model_overrides_json: string | null; effort_overrides_json: string | null }>(
        "SELECT archived,model_overrides_json,effort_overrides_json FROM conversations WHERE id=?",
        [conversationId],
      );
      if (!row) throw new HubError("conversation_not_found", 404);
      if (row.archived) throw new HubError("conversation_archived", 409);
      const modelOverrides = parseConversationModelOverrides(row.model_overrides_json) ?? {};
      if (parsedModel) modelOverrides[botId] = parsedModel;
      else delete modelOverrides[botId];
      const nextModelJson = Object.keys(modelOverrides).length ? JSON.stringify(modelOverrides) : null;

      const effortOverrides = parseConversationEffortOverrides(row.effort_overrides_json) ?? {};
      const existingEffort = effortOverrides[botId];
      let nextEffortJson = row.effort_overrides_json ?? null;
      if (existingEffort && options.isEffortSupported && !options.isEffortSupported(existingEffort)) {
        delete effortOverrides[botId];
        nextEffortJson = Object.keys(effortOverrides).length ? JSON.stringify(effortOverrides) : null;
      }
      await this.db.run(
        "UPDATE conversations SET model_overrides_json=?, effort_overrides_json=? WHERE id=?",
        [nextModelJson, nextEffortJson, conversationId],
      );
      return this.conversationRow(conversationId);
    });
  }
  /** Clear a single field's per-conversation overrides for one Bot across ALL of its
   * conversations (including archived conversations) when "Global changes" is enabled (#343).
   * Never modifies other Bots' overrides, even inside shared group conversations. */
  async clearBotConversationOverrides(
    userId: string,
    botId: string,
    field: "model" | "effort",
    options: { isEffortSupported?: (effort: Exclude<EffortValue, "">) => boolean } = {},
    validate?: TransactionGuard,
  ): Promise<Conversation[]> {
    return this.db.transaction(async () => {
      await validate?.();
      await this.requireOwner(userId);
      const rows = await this.db.all<{ id: string; model_overrides_json: string | null; effort_overrides_json: string | null }>(
        `SELECT c.id, c.model_overrides_json, c.effort_overrides_json
         FROM conversations c
         INNER JOIN conversation_members m ON m.conversation_id = c.id
         WHERE m.member_type = 'bot' AND m.member_id = ?`,
        [botId],
      );
      const changedIds: string[] = [];
      for (const row of rows) {
        const modelOverrides = parseConversationModelOverrides(row.model_overrides_json) ?? {};
        const effortOverrides = parseConversationEffortOverrides(row.effort_overrides_json) ?? {};
        let modified = false;
        if (field === "model") {
          if (botId in modelOverrides) {
            delete modelOverrides[botId];
            modified = true;
          }
          const existingEffort = effortOverrides[botId];
          if (existingEffort && options.isEffortSupported && !options.isEffortSupported(existingEffort)) {
            delete effortOverrides[botId];
            modified = true;
          }
        } else {
          if (botId in effortOverrides) {
            delete effortOverrides[botId];
            modified = true;
          }
        }
        if (!modified) continue;
        const nextModelJson = Object.keys(modelOverrides).length ? JSON.stringify(modelOverrides) : null;
        const nextEffortJson = Object.keys(effortOverrides).length ? JSON.stringify(effortOverrides) : null;
        await this.db.run(
          "UPDATE conversations SET model_overrides_json=?, effort_overrides_json=? WHERE id=?",
          [nextModelJson, nextEffortJson, row.id],
        );
        changedIds.push(row.id);
      }
      const updated: Conversation[] = [];
      for (const id of changedIds) {
        updated.push(await this.conversationRow(id));
      }
      return updated;
    });
  }
  /** List all conversations (including archived) for a Bot that hold an explicit model override (#343). */
  async botConversationModelOverrides(botId: string): Promise<Array<{ conversationId: string; model: string }>> {
    return this.db.serial(async () => {
      const rows = await this.db.all<{ id: string; model_overrides_json: string | null }>(
        `SELECT c.id, c.model_overrides_json
         FROM conversations c
         INNER JOIN conversation_members m ON m.conversation_id = c.id
         WHERE m.member_type = 'bot' AND m.member_id = ? AND c.model_overrides_json IS NOT NULL`,
        [botId],
      );
      const result: Array<{ conversationId: string; model: string }> = [];
      for (const row of rows) {
        const overrides = parseConversationModelOverrides(row.model_overrides_json);
        const model = overrides?.[botId];
        if (model) result.push({ conversationId: row.id, model });
      }
      return result;
    });
  }
  /** Atomically update a Bot's Hub defaults AND clear matching per-conversation overrides in ONE
   * SQLite transaction after Gateway persistence succeeds (#343). */
  async updateBotAndClearConversationOverrides(
    userId: string,
    botId: string,
    botPatch: { engine: string; model: string; effort: string },
    field: "model" | "effort",
    options: {
      isEffortSupported?: (effort: Exclude<EffortValue, "">) => boolean;
      presetModels?: ReadonlyMap<string, string>;
    } = {},
    validate?: TransactionGuard,
  ): Promise<{
    priorBot: { engine: string; model: string; effort: string };
    cleared: Conversation[];
  }> {
    return this.db.transaction(async () => {
      await validate?.();
      await this.requireOwner(userId);
      const botRow = await this.db.get<{ engine: string; model: string; effort: string }>(
        "SELECT engine, model, effort FROM bots WHERE id=?",
        [botId],
      );
      if (!botRow) throw new HubError("bot_forbidden", 403);
      const priorBot = { engine: botRow.engine, model: botRow.model, effort: botRow.effort };
      await this.db.run(
        "UPDATE bots SET engine=?, model=?, effort=? WHERE id=?",
        [botPatch.engine, botPatch.model, botPatch.effort, botId],
      );
      const rows = await this.db.all<{ id: string; model_overrides_json: string | null; effort_overrides_json: string | null }>(
        `SELECT c.id, c.model_overrides_json, c.effort_overrides_json
         FROM conversations c
         INNER JOIN conversation_members m ON m.conversation_id = c.id
         WHERE m.member_type = 'bot' AND m.member_id = ?`,
        [botId],
      );
      const changedIds: string[] = [];
      for (const row of rows) {
        const modelOverrides = parseConversationModelOverrides(row.model_overrides_json) ?? {};
        const effortOverrides = parseConversationEffortOverrides(row.effort_overrides_json) ?? {};
        let modified = false;
        if (field === "model") {
          if (botId in modelOverrides) {
            delete modelOverrides[botId];
            modified = true;
          }
          const existingEffort = effortOverrides[botId];
          if (existingEffort && options.isEffortSupported && !options.isEffortSupported(existingEffort)) {
            delete effortOverrides[botId];
            modified = true;
          }
        } else {
          const model = modelOverrides[botId];
          const preset = model && options.presetModels?.get(model);
          if (preset && preset !== model) {
            modelOverrides[botId] = preset;
            modified = true;
          }
          if (botId in effortOverrides) {
            delete effortOverrides[botId];
            modified = true;
          }
        }
        if (!modified) continue;
        const nextModelJson = Object.keys(modelOverrides).length ? JSON.stringify(modelOverrides) : null;
        const nextEffortJson = Object.keys(effortOverrides).length ? JSON.stringify(effortOverrides) : null;
        await this.db.run(
          "UPDATE conversations SET model_overrides_json=?, effort_overrides_json=? WHERE id=?",
          [nextModelJson, nextEffortJson, row.id],
        );
        changedIds.push(row.id);
      }
      const cleared: Conversation[] = [];
      for (const id of changedIds) {
        cleared.push(await this.conversationRow(id));
      }
      return { priorBot, cleared };
    });
  }
  /** Persist or clear a single Bot's reasoning-effort override on one conversation (#343).
   * Never mutates Bot defaults or any other conversation. */
  async updateConversationEffort(userId: string, conversationId: string, botId: string, effort: string, validate?: TransactionGuard): Promise<Conversation> {
    const parsedEffort = effortValueSchema.parse(effort);
    return this.db.transaction(async () => {
      await validate?.();
      await this.requireOwner(userId);
      await this.requireMember(userId, conversationId);
      await this.requireBot(botId, conversationId);
      const row = await this.db.get<{ archived: number; effort_overrides_json: string | null }>("SELECT archived,effort_overrides_json FROM conversations WHERE id=?", [conversationId]);
      if (!row) throw new HubError("conversation_not_found", 404);
      if (row.archived) throw new HubError("conversation_archived", 409);
      const overrides = parseConversationEffortOverrides(row.effort_overrides_json) ?? {};
      if (parsedEffort) overrides[botId] = parsedEffort;
      else delete overrides[botId];
      const serialized = Object.keys(overrides).length ? JSON.stringify(overrides) : null;
      await this.db.run("UPDATE conversations SET effort_overrides_json=? WHERE id=?", [serialized, conversationId]);
      return this.conversationRow(conversationId);
    });
  }
  conversationWorkspacePath(conversationId: string): Promise<string | undefined> {
    return this.db.serial(async () => {
      const row = await this.db.get<{ workspace_path: string | null; ticket_json: string | null }>("SELECT workspace_path,ticket_json FROM conversations WHERE id=?", [conversationId]);
      if (!row) return undefined;
      if (row.ticket_json) {
        const ticket = conversationTicketSchema.safeParse(JSON.parse(row.ticket_json));
        if (ticket.success && ticket.data.workspace) return ticket.data.workspace;
      }
      return row.workspace_path?.trim() || undefined;
    });
  }
  /** Pin legacy single-Bot conversations (direct chats and 1-Bot groups/topics)
   * that have no explicit workspace yet before changing the Bot's default workspace,
   * so they remain in their original folder. */
  pinUnassignedBotConversations(botId: string, workspacePath: string, validate?: TransactionGuard): Promise<Conversation[]> {
    return this.db.transaction(async () => {
      await validate?.();
      const rows = await this.db.all<{ id: string }>(
        `SELECT c.id FROM conversations c
         JOIN conversation_members m ON m.conversation_id=c.id AND m.member_type='bot' AND m.member_id=?
         WHERE c.workspace_path IS NULL AND c.hidden=0
           AND (c.type='direct' OR (SELECT COUNT(*) FROM conversation_members cm WHERE cm.conversation_id=c.id AND cm.member_type='bot')=1)`,
        [botId],
      );
      if (!rows.length) return [];
      for (const row of rows) await this.db.run("UPDATE conversations SET workspace_path=? WHERE id=? AND workspace_path IS NULL", [workspacePath, row.id]);
      return Promise.all(rows.map(row => this.conversationRow(row.id)));
    });
  }
  /** Pass `hidden: false` where a listing reaches a client without dispatch.v1:
   * it would show dispatcher worker conversations as ordinary chats. */
  conversations(userId: string, options: { hidden?: boolean } = {}): Promise<Conversation[]> {
    return this.db.serial(async () => {
      const owner = await this.isOwnerInTransaction(userId);
      const rows = await this.db.all<{ id: string }>(`SELECT c.id ${USER_CONVERSATION_ROWS}${options.hidden === false ? " AND c.hidden=0" : ""} ORDER BY c.created_at`, [userId]);
      return Promise.all(rows.map((r) => this.conversationRow(r.id, owner)));
    });
  }
  conversationForUser(userId: string, conversationId: string): Promise<Conversation | undefined> {
    return this.db.serial(async () => {
      const visible = await this.db.get(`SELECT c.id ${USER_CONVERSATION_ROWS} AND c.id=?`, [userId, conversationId]);
      if (!visible) return undefined;
      return this.conversationRow(conversationId, await this.isOwnerInTransaction(userId));
    });
  }
  conversation(userId: string, conversationId: string): Promise<Conversation> {
    return this.db.serial(async () => {
      await this.requireMember(userId, conversationId);
      return this.conversationRow(conversationId, await this.isOwnerInTransaction(userId));
    });
  }
  conversationForBot(botId: string, conversationId: string): Promise<Conversation> { return this.db.serial(async () => { await this.requireBot(botId, conversationId); return this.conversationRow(conversationId); }); }
  async createConversation(userId: string, botIds: string[], title: string, clientActionId: string, options: ConversationCreateOptions = {}, validate?: TransactionGuard, afterCreate?: (conversation: Conversation) => Promise<void>): Promise<Conversation> {
    return this.db.transaction(async () => {
      await validate?.();
      const conversation = await this.createConversationInTransaction(userId, botIds, title, clientActionId, options);
      await afterCreate?.(conversation);
      return conversation;
    });
  }
  /** Caller holds db.transaction; Agent Bus creates its dedicated chats atomically with the workspace. */
  async createConversationInTransaction(userId: string, botIds: string[], title: string, clientActionId: string, options: ConversationCreateOptions = {}): Promise<Conversation> {
    const existing = await this.db.get<{ id: string }>("SELECT id FROM conversations WHERE owner_id=? AND client_action_id=?", [userId, clientActionId]);
    if (existing) {
      const conversation = await this.conversationRow(existing.id);
      if (conversation.parentId !== options.parentId) throw new HubError("idempotency_conflict", 409);
      return conversation;
    }
    let parent: Conversation | undefined;
    if (options.parentId) {
      await this.requireMember(userId, options.parentId); parent = await this.conversationRow(options.parentId);
      if (parent.type !== "group" || parent.parentId) throw new HubError("topic_requires_group");
      if (parent.archived) throw new HubError("conversation_archived", 409);
      botIds = parent.botIds;
    }
    const user = await this.db.get<User>("SELECT * FROM users WHERE id=?", [userId]);
    const ids = [...new Set(botIds)];
    if (ids.length === 0) throw new HubError("bots_required");
    for (const id of ids) {
      const bot = await this.db.get<{ role: string }>("SELECT role FROM bots WHERE id=? AND deleted_at IS NULL", [id]);
      if (!bot) throw new HubError("bot_not_found", 404);
      if (!parent && user?.role !== "owner" && !await this.db.get("SELECT 1 FROM bot_grants WHERE user_id=? AND bot_id=?", [userId, id])) throw new HubError("bot_forbidden", 403);
      // A dispatcher's engine worker only runs its hidden ticket conversations.
      if (bot.role === "worker" && !options.dispatchWorker) throw new HubError("dispatch_worker_internal", 409);
      // Dispatchers operate owner-only ticket ledgers and Host CLI workers.
      if (bot.role === "dispatcher" && user?.role !== "owner") throw new HubError("bot_forbidden", 403);
    }
    const id = newId("gw");
    const type = parent ? "group" : options.type ?? (ids.length === 1 ? "direct" : "group");
    if (type === "direct" && ids.length !== 1) throw new HubError("direct_requires_one_bot");
    const workspacePath = options.workspacePath?.trim() || parent?.workspacePath || null;
    const titlePending = type === "direct" && options.titleFromFirstPrompt === true && !options.dispatchWorker;
    await this.db.run("INSERT INTO conversations(id,type,title,owner_id,created_at,client_action_id,parent_id,workspace_path,title_pending) VALUES(?,?,?,?,?,?,?,?,?)", [id, type, title, userId, Date.now(), clientActionId, parent?.id ?? null, workspacePath, Number(titlePending)]);
    if (parent) await this.db.run("INSERT INTO conversation_members SELECT ?,'user',member_id,0 FROM conversation_members WHERE conversation_id=? AND member_type='user'", [id, parent.id]);
    else await this.db.run("INSERT INTO conversation_members VALUES(?,'user',?,0)", [id, userId]);
    for (const bot of ids) await this.db.run("INSERT INTO conversation_members VALUES(?,'bot',?,0)", [id, bot]);
    return this.conversationRow(id);
  }
  async updateConversation(userId: string, id: string, changes: { title?: string; archived?: boolean; sessionId?: string | null; expectedBindingId?: string | null }, validate?: TransactionGuard): Promise<Conversation> {
    return this.db.transaction(async () => { await validate?.(); return this.updateConversationInTransaction(userId, id, changes); });
  }
  /** Caller owns the database transaction and has validated its session. */
  async updateConversationInTransaction(userId: string, id: string, changes: { title?: string; archived?: boolean; sessionId?: string | null; expectedBindingId?: string | null }): Promise<Conversation> {
      await this.requireMember(userId, id);
      const current = await this.conversationRow(id);
      if (current.ownerId !== userId) throw new HubError("conversation_owner_required", 403);
      if (changes.archived === false && (!current.botIds.length || await this.db.get("SELECT 1 FROM bots WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NOT NULL", [JSON.stringify(current.botIds)]))) throw new HubError("bot_deleted", 410);
      if (changes.sessionId !== undefined || changes.archived !== undefined) await this.requireHistoryUnfencedInTransaction(id);
      if (changes.sessionId !== undefined) await this.requireOwner(userId);
      if (changes.sessionId === null && changes.expectedBindingId === undefined) throw new HubError("binding_revision_required", 409);
      if (changes.expectedBindingId !== undefined && changes.expectedBindingId !== (current.bindingId ?? null)) throw new HubError("binding_conflict", 409);
    await this.db.run("UPDATE conversations SET title=?,title_pending=CASE WHEN ? THEN 0 ELSE title_pending END,archived=?,session_id=? WHERE id=?", [changes.title ?? current.title, Number(changes.title !== undefined), Number(changes.archived ?? current.archived), changes.sessionId === undefined ? current.sessionId ?? null : changes.sessionId, id]);
      if (changes.sessionId !== undefined) await this.db.run("UPDATE conversations SET binding_id=? WHERE id=?", [changes.sessionId === null ? null : newId("bind"), id]);
      return this.conversationRow(id);
  }
  /** Any room row, including an inactive one, marks an independent roster.
   * Only a topic with no membership rows inherits the root group's bindings. */
  async groupMemberScopeInTransaction(conversationId: string, groupId: string): Promise<string> {
    if (conversationId === groupId || await this.db.get("SELECT 1 FROM group_session_members WHERE conversation_id=? LIMIT 1", [conversationId])) {
      return conversationId;
    }
    return groupId;
  }
  async loadActiveRemoteMembersInTransaction(conversationId: string, groupId: string): Promise<ActiveRemoteGroupMember[]> {
    const scope = await this.groupMemberScopeInTransaction(conversationId, groupId);
    return this.db.all<ActiveRemoteGroupMember>(
      "SELECT member_key, host_id, host_name, host_public_key, bot_id, session_id, name_snapshot FROM group_session_members WHERE conversation_id=? AND kind='remote' AND active=1 ORDER BY joined_at, member_key",
      [scope],
    );
  }
  /** Effective discussion policy of a root group. The saved order follows the
   * current membership: removed Bots drop out and new members are appended. */
  async groupPolicyInTransaction(group: Conversation, remotes?: ActiveRemoteGroupMember[]): Promise<GroupDiscussionPolicy> {
    const peers = remotes ?? await this.loadActiveRemoteMembersInTransaction(group.id, group.id);
    const speakers = [...group.botIds, ...peers.map(member => member.member_key)];
    const row = await this.db.get<{ mode: GroupDiscussionPolicy["mode"]; order_json: string; max_rounds: number }>("SELECT mode,order_json,max_rounds FROM group_discussion_settings WHERE group_id=?", [group.id]);
    if (!row) return defaultGroupDiscussionPolicy(speakers);
    const saved = z.array(z.string()).catch([]).parse(JSON.parse(row.order_json));
    const order = [...saved.filter(id => speakers.includes(id)), ...speakers.filter(id => !saved.includes(id))];
    return groupDiscussionPolicySchema.parse({ mode: row.mode, botOrder: order, maxRounds: row.max_rounds });
  }
  /** Caller holds the queue. Settings revision covers everything a start depends on. */
  async groupSettingsInTransaction(groupId: string, conversationId = groupId): Promise<GroupSettingsSnapshot> {
    const group = await this.conversationRow(groupId);
    if (group.type !== "group" || group.parentId) throw new HubError("group_required");
    const peers = await this.loadActiveRemoteMembersInTransaction(conversationId, groupId);
    const policy = await this.groupPolicyInTransaction(group, peers);
    const bindings = peers.map(peer => [peer.member_key, peer.session_id]);
    const revision = `gs_${createHash("sha256").update(JSON.stringify([group.title, [...group.botIds].sort(), policy.mode, policy.botOrder, policy.maxRounds, ...bindings])).digest("hex").slice(0, 40)}`;
    const designated = await this.db.get<{ member_key: string }>("SELECT member_key FROM group_designated_member WHERE group_id=?", [groupId]);
    return { group, policy, revision, designatedMemberKey: designated?.member_key ?? null };
  }
  groupSettings(userId: string, groupId: string, validate?: TransactionGuard, options: { designatedCapable?: boolean; remoteSpeakersCapable?: boolean } = {}): Promise<GroupSettingsSnapshot> {
    return this.db.serial(async () => {
      await validate?.(); await this.requireMember(userId, groupId);
      const settings = compatGroupSettings(await this.groupSettingsInTransaction(groupId), options.designatedCapable ?? true, options.remoteSpeakersCapable ?? true);
      if (settings.group.workspacePath && !await this.isOwnerInTransaction(userId)) {
        const { workspacePath: _workspacePath, ...group } = settings.group;
        return { ...settings, group };
      }
      return settings;
    });
  }
  async updateGroup(userId: string, id: string, input: GroupSettingsInput, validate?: TransactionGuard, remoteSpeakersCapable = true): Promise<Conversation[]> {
    const change = groupSettingsSchema.parse(input);
    let event: HubEvent | undefined;
    const result = await this.db.transaction(async () => {
      await validate?.();
      await this.requireMember(userId, id);
      const current = await this.conversationRow(id);
      if (current.ownerId !== userId) throw new HubError("conversation_owner_required", 403);
      if (current.type !== "group" || current.parentId) throw new HubError("group_required");
      if (current.archived) throw new HubError("conversation_archived", 409);
      const same = (a: string[], b: string[]) => a.length === b.length && a.every(value => b.includes(value));
      const rows = await this.db.all<{ id: string }>("SELECT id FROM conversations WHERE id=? OR parent_id=?", [id, id]);
      const settings = await this.groupSettingsInTransaction(id);
      const remoteSpeakers = settings.policy.botOrder.filter(id => id.startsWith("remote:"));
      const speakersAfterEdit = [...change.botIds, ...remoteSpeakers];
      if (speakersAfterEdit.length > GROUP_MAX_TOTAL_MEMBERS) throw new HubError("group_member_limit", 409);
      if (!remoteSpeakersCapable && change.policy && remoteSpeakers.length) {
        // Older clients can only order local members. Preserve remote slots even when
        // a title edit sends the entire (projected) policy back to the Host.
        const local = [...change.policy.botOrder];
        if (!same(local, change.botIds)) throw new HubError("group_discussion_order_invalid");
        const restored: string[] = [];
        for (const key of settings.policy.botOrder) {
          if (key.startsWith("remote:")) restored.push(key);
          else if (local.length) restored.push(local.shift()!);
        }
        change.policy = { ...change.policy, botOrder: [...restored, ...local] };
      }
      // The expected key also describes the default that an already committed
      // edit removed, so a caller retrying after a lost receipt sees a no-op.
      const priorDefault = settings.designatedMemberKey ?? change.expectedDesignatedMemberKey;
      const losesDefault = !change.designatedMemberKey && priorDefault?.startsWith("local:")
        && !change.botIds.includes(priorDefault.slice("local:".length));
      if (losesDefault && change.policy?.mode === "designated") change.policy = { ...change.policy, mode: "mentions" };
      const samePolicy = !change.policy || JSON.stringify(change.policy) === JSON.stringify(settings.policy);
      // A repeated request after a lost response is a read, not a second edit.
      const sameDesignated = change.designatedMemberKey === undefined || change.designatedMemberKey === settings.designatedMemberKey;
      if (current.title === change.title && same(current.botIds, change.botIds) && samePolicy && sameDesignated) return Promise.all(rows.map(row => this.conversationRow(row.id)));
      // Requests without a policy keep the original title/member comparison and
      // can never reset a saved discussion mode. A policy edit compares the full
      // settings revision, so a stale mode/order/round view cannot overwrite.
      if (change.policy && settings.policy.mode === "designated" && change.expectedRevision === groupSettingsCompatRevision(settings.revision)) throw new HubError("group_designated_client_update_required", 409);
      if (current.title !== change.expectedTitle || !same(current.botIds, change.expectedBotIds) || change.policy && change.expectedRevision !== settings.revision) throw new HubError("group_settings_conflict", 409);
      if (change.designatedMemberKey !== undefined) {
        if (!remoteSpeakersCapable) throw new HubError("group_designated_client_update_required", 409);
        if (change.expectedDesignatedMemberKey !== settings.designatedMemberKey) throw new HubError("group_settings_conflict", 409);
        const key = change.designatedMemberKey;
        if (key !== null && !(key.startsWith("local:") ? change.botIds.includes(key.slice(6)) : remoteSpeakers.includes(key))) throw new HubError("group_member_not_found", 404);
      }
      if (change.policy) {
        if (!same(change.policy.botOrder, speakersAfterEdit)) throw new HubError("group_discussion_order_invalid");
        if (automaticGroupDiscussion(change.policy.mode) && (speakersAfterEdit.length < GROUP_DISCUSSION_MIN_MEMBERS || speakersAfterEdit.length > GROUP_DISCUSSION_MAX_MEMBERS)) throw new HubError("group_discussion_member_count");
      }
      const user = await this.db.get<User>("SELECT * FROM users WHERE id=?", [userId]);
      for (const bot of change.botIds.filter(bot => !current.botIds.includes(bot))) {
        const added = await this.db.get<{ role: string }>("SELECT role FROM bots WHERE id=? AND deleted_at IS NULL", [bot]);
        if (!added) throw new HubError("bot_not_found", 404);
        if (added.role === "worker") throw new HubError("dispatch_worker_internal", 409);
        if (added.role === "dispatcher" && user?.role !== "owner") throw new HubError("bot_forbidden", 403);
        if (user?.role !== "owner" && !await this.db.get("SELECT 1 FROM bot_grants WHERE user_id=? AND bot_id=?", [userId, bot])) throw new HubError("bot_forbidden", 403);
      }
      // A running discussion keeps its participant snapshot; removing one of
      // them would strand its next turn. Mode/order/round edits apply next time.
      const active = await this.db.get<{ participants_json: string }>("SELECT participants_json FROM group_discussions WHERE group_id=? AND status IN ('running','pausing','paused','ending')", [id]);
      if (active && change.policy?.mode === "parallel") throw new HubError("group_parallel_discussion_active", 409);
      if (active && z.array(z.object({ botId: z.string() }).passthrough()).parse(JSON.parse(active.participants_json)).some(participant => !participant.botId.startsWith("remote:") && !change.botIds.includes(participant.botId))) throw new HubError("group_discussion_active", 409);
      // Topics inherit membership, including archived topics when restored.
      // Never remove access while a queued/active delivery or working ticket still needs it.
      for (const row of rows) for (const bot of (await this.conversationRow(row.id)).botIds.filter(bot => !change.botIds.includes(bot))) {
        if (await this.db.get("SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.conversation_id=? AND d.bot_id=? AND d.status IN ('pending','steering') UNION ALL SELECT 1 FROM action_deliveries WHERE conversation_id=? AND bot_id=? AND status='pending' UNION ALL SELECT 1 FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND status IN ('pending','streaming') UNION ALL SELECT 1 FROM dispatch_tickets WHERE conversation_id=? AND dispatcher_bot_id=? AND status='working' LIMIT 1", [row.id, bot, row.id, bot, row.id, bot, row.id, bot])) throw new HubError("group_bot_busy", 409);
      }
      await this.db.run("UPDATE conversations SET title=? WHERE id=?", [change.title, id]);
      for (const row of rows) {
        await this.db.run("DELETE FROM conversation_members WHERE conversation_id=? AND member_type='bot' AND member_id NOT IN (SELECT value FROM json_each(?))", [row.id, JSON.stringify(change.botIds)]);
        for (const bot of change.botIds) {
          const added = await this.db.run("INSERT OR IGNORE INTO conversation_members VALUES(?,'bot',?,0)", [row.id, bot]);
          if (added.changes) await this.db.run(
            "INSERT OR REPLACE INTO meta(key,value) SELECT ?,CAST(COALESCE(MAX(seq),0) AS TEXT) FROM events WHERE conversation_id=?",
            [legacyRoomJoinKey(row.id, bot), row.id],
          );
        }
      }
      const removedBots = current.botIds.filter(bot => !change.botIds.includes(bot));
      if (removedBots.length) {
        const retiredAt = Date.now();
        for (const bot of removedBots) {
          const memberKey = `local:${bot}`;
          const activeRows = await this.db.all<{ conversation_id: string; group_id: string; session_id: string; host_id: string }>(
            "SELECT conversation_id, group_id, session_id, host_id FROM group_session_members WHERE group_id=? AND member_key=? AND active=1",
            [id, memberKey],
          );
          if (activeRows.length) {
            await this.db.run("UPDATE group_session_members SET active=0, removed_at=? WHERE group_id=? AND member_key=? AND active=1", [retiredAt, id, memberKey]);
            for (const sessionRow of activeRows) {
              await this.db.run(
                "INSERT OR REPLACE INTO group_former_sessions(conversation_id, group_id, session_id, member_key, bot_id, host_id, revoked_at) VALUES(?,?,?,?,?,?,?)",
                [sessionRow.conversation_id, sessionRow.group_id, sessionRow.session_id, memberKey, bot, sessionRow.host_id, retiredAt],
              );
            }
          }
        }
      }
      if (change.policy) {
        await this.db.run("INSERT INTO group_discussion_settings VALUES(?,?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET mode=excluded.mode,order_json=excluded.order_json,max_rounds=excluded.max_rounds,updated_by=excluded.updated_by,updated_at=excluded.updated_at",
          [id, change.policy.mode, JSON.stringify(change.policy.botOrder), change.policy.maxRounds, userId, Date.now()]);
        await this.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), userId, "group.discussion_policy", JSON.stringify({ groupId: id, mode: change.policy.mode, members: change.policy.botOrder.length, maxRounds: change.policy.maxRounds })]);
      }
      if (losesDefault && settings.designatedMemberKey) {
        await this.retireGroupDefaultInTransaction(id, settings.designatedMemberKey, userId);
      } else if (!sameDesignated) {
        if (change.designatedMemberKey) await this.db.run("INSERT INTO group_designated_member(group_id, member_key) VALUES(?,?) ON CONFLICT(group_id) DO UPDATE SET member_key=excluded.member_key", [id, change.designatedMemberKey]);
        else await this.db.run("DELETE FROM group_designated_member WHERE group_id=?", [id]);
      }
      // Policy-only edits do not change the Conversation; tell other devices.
      event = await this.append(id, "turn.state", { groupSettings: { groupId: id, revision: (await this.groupSettingsInTransaction(id)).revision } }, false);
      return Promise.all(rows.map(row => this.conversationRow(row.id)));
    });
    if (event) this.emit(event);
    return result;
  }
  conversationInTransaction(id: string): Promise<Conversation> { return this.conversationRow(id); }
  /** Caller holds db.transaction. Durable notice to clients that a discussion changed. */
  discussionEventInTransaction(conversationId: string, payload: { runId: string; revision: string }): Promise<HubEvent> {
    return this.append(conversationId, "turn.state", { groupDiscussion: payload }, false);
  }
  /** Caller holds db.transaction. One ordinary queued input addressed to one
   * Bot, authored by the discussion's initiator. Its meaning lives in the
   * caller's turn record, never in this message's text or fields. */
  /** Keep conversation message timestamps strictly non-decreasing so same-millisecond
   * inserts (e.g. a continuation reply right after a steer or ask card) preserve
   * exact creation order under `created_at` sorting across SQLite and clients. */
  private async nextMessageCreatedAtInTransaction(
    conversationId: string,
  ): Promise<number> {
    const now = Date.now();
    const latestMsg = await this.db.get<{ created_at: number }>(
      "SELECT created_at FROM messages WHERE conversation_id=? ORDER BY created_at DESC, id DESC LIMIT 1",
      [conversationId],
    );
    const latestAction = await this.db.get<{ created_at: number }>(
      "SELECT created_at FROM action_deliveries WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      [conversationId],
    );
    if (!latestMsg && !latestAction) return now;
    const latestAt = Math.max(latestMsg?.created_at ?? 0, latestAction?.created_at ?? 0);
    return now < latestAt + 1 ? latestAt + 1 : now;
  }
  async insertDiscussionInputInTransaction(input: { userId: string; conversationId: string; clientMsgId: string; botId: string; text: string; replyTo: string; resources?: Block[]; remoteMemberKey?: string; marker: NonNullable<Message["groupDiscussion"]> }): Promise<{ message: Message; event: HubEvent }> {
    if (await this.db.get("SELECT 1 FROM messages WHERE author_id=? AND client_msg_id=?", [input.userId, input.clientMsgId])) throw new HubError("idempotency_conflict", 409);
    const message: Message = { groupDiscussion: input.marker, id: newId("msg"), conversationId: input.conversationId, authorId: input.userId, authorType: "user", blocks: [{ type: "text", text: input.text }, ...input.resources ?? []], previewUrl: null,
      status: "complete", version: 1, clientMsgId: input.clientMsgId, ...(input.remoteMemberKey ? { groupRecipientKeys: [input.remoteMemberKey] } : { mentions: [input.botId] }), replyTo: input.replyTo, createdAt: await this.nextMessageCreatedAtInTransaction(input.conversationId) };
    await this.saveMessage(message);
    if (!input.remoteMemberKey) await this.db.run("INSERT INTO deliveries(message_id,bot_id,queue_position) SELECT ?,?,COALESCE(MAX(queue_position),0)+1 FROM deliveries WHERE bot_id=?", [message.id, input.botId, input.botId]);
    return { message, event: await this.append(input.conversationId, "message.created", message) };
  }
  /** Caller holds db.transaction. A Hub-authored room line ("X asked Y"); it is
   * the woken member's input, delivered here when that member is local. */
  async insertGroupHandoffLineInTransaction(input: { conversationId: string; clientMsgId: string; text: string; mentions: string[]; recipientKeys: string[]; deliverTo?: string; roomPost: boolean }): Promise<{ message: Message; event: HubEvent }> {
    if (await this.db.get("SELECT 1 FROM messages WHERE author_id='system' AND client_msg_id=?", [input.clientMsgId])) throw new HubError("idempotency_conflict", 409);
    const message: Message = { id: newId("msg"), conversationId: input.conversationId, authorId: "system", authorType: "system", blocks: [{ type: "text", text: input.text }], previewUrl: null,
      status: "complete", version: 1, clientMsgId: input.clientMsgId, ...(input.mentions.length ? { mentions: input.mentions } : {}),
      ...(input.recipientKeys.length ? { groupRecipientKeys: input.recipientKeys } : {}), createdAt: await this.nextMessageCreatedAtInTransaction(input.conversationId) };
    await this.saveMessage(message);
    // The room context of a woken turn is read like a person's post's.
    if (input.roomPost) await this.db.run("INSERT OR IGNORE INTO group_room_posts(message_id) VALUES(?)", [message.id]);
    if (input.deliverTo) await this.db.run("INSERT INTO deliveries(message_id,bot_id,queue_position) SELECT ?,?,COALESCE(MAX(queue_position),0)+1 FROM deliveries WHERE bot_id=?", [message.id, input.deliverTo, input.deliverTo]);
    return { message, event: await this.append(input.conversationId, "message.created", message) };
  }
  private async append(conversationId: string, kind: HubEvent["kind"], payload: unknown, notify = true, at = Date.now()): Promise<HubEvent> {
    const { seq } = (await this.db.get<{ seq: number }>("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM events WHERE conversation_id=?", [conversationId]))!;
    const event = eventSchema.parse({ v: 1, type: "event", conversationId, seq, kind, payload, at });
    if (!["message.created", "message.updated", "message.deleted"].includes(kind) && Buffer.byteLength(JSON.stringify(event)) > MAX_FRAME_BYTES) throw new HubError("event_frame_too_large", 413);
    await this.db.run("INSERT INTO events VALUES(?,?,?,?,?)", [conversationId, seq, kind, JSON.stringify(event.payload), event.at]);
    if (notify) await enqueueEventPush(this.db, event);
    return event;
  }
  private async saveMessage(message: Message, options?: { teamworkTurn?: TeamworkTurn; teamworkBackground?: true; teamworkHandoff?: true; autoSealed?: boolean }): Promise<void> {
    const m = messageSchema.parse(message);
    if (m.status === "deleted") {
      // A queued input may be recalled before claim. Once handed to a worker,
      // deletion cannot pretend to undo it or release the execution fence.
      if (await this.db.get("SELECT 1 FROM deliveries WHERE message_id=? AND status IN ('pending','steering') AND dispatched=1", [m.id])) throw new HubError("queue_already_dispatched", 409);
      await this.db.run("UPDATE deliveries SET status='cancelled' WHERE message_id=? AND status='pending' AND dispatched=0", [m.id]);
    }
    const recalled = m.status === "deleted" ? await this.db.all<{ attachment_id: string }>("SELECT attachment_id FROM message_attachments WHERE message_id=?", [m.id]) : [];
    // Store the complete logical message. Socket framing handles the physical
    // byte limit, including historical replay and full conversation snapshots.
    // The discussion marker is written once, at creation; updates never change it.
    const attentionKind = m.authorType === "bot" ? pendingCardActionKind(m.blocks) : undefined;
    await this.db.run(`INSERT INTO messages(
      id,conversation_id,author_id,author_type,blocks_json,status,version,client_msg_id,reply_to,created_at,
      mentions_json,forwarded_json,preview_url,link_preview_json,preview_style,bot_source_json,discussion_json,
      group_recipient_keys_json,teamwork_context_json,teamwork_background,teamwork_handoff,auto_sealed_version,group_attention_kind,group_attention_version
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      blocks_json=excluded.blocks_json,status=excluded.status,version=excluded.version,
      link_preview_json=excluded.link_preview_json,auto_sealed_version=excluded.auto_sealed_version,
      group_attention_kind=excluded.group_attention_kind,group_attention_version=excluded.group_attention_version`, [
      m.id, m.conversationId, m.authorId, m.authorType, JSON.stringify(m.blocks), m.status, m.version, m.clientMsgId ?? null,
      m.replyTo ?? null, m.createdAt, JSON.stringify(m.mentions ?? []), m.forwardedFrom ? JSON.stringify(m.forwardedFrom) : null,
      m.previewUrl === null ? "" : m.previewUrl ?? null, m.linkPreview ? JSON.stringify(m.linkPreview) : null, m.previewStyle ?? null,
      m.botSource ? JSON.stringify(m.botSource) : null, m.groupDiscussion ? JSON.stringify(m.groupDiscussion) : null,
      m.groupRecipientKeys ? JSON.stringify(m.groupRecipientKeys) : null,
      options?.teamworkTurn ? JSON.stringify(teamworkTurnSchema.parse(options.teamworkTurn)) : null, options?.teamworkBackground ? 1 : null, options?.teamworkHandoff ? 1 : null, options?.autoSealed ? m.version : null,
      attentionKind ?? null, m.authorType === "bot" ? m.version : null,
    ]);
    if (m.status === "deleted") {
      await this.db.run("DELETE FROM run_journal WHERE message_id=?", [m.id]);
      await this.db.run("DELETE FROM run_journal_scoped WHERE message_id=?", [m.id]);
    }
    const rowid = (await this.db.get<{ rowid: number }>("SELECT rowid FROM messages WHERE id=?", [m.id]))!.rowid;
    const indexed = await this.db.get<{ body: string }>("SELECT body FROM messages_fts WHERE rowid=?", [rowid]);
    const body = m.status === "deleted" ? undefined : blocksText(m.blocks);
    if (indexed?.body !== body) {
      await this.db.run("DELETE FROM messages_fts WHERE rowid=?", [rowid]);
      if (body !== undefined) await this.db.run("INSERT INTO messages_fts(rowid,message_id,conversation_id,body) VALUES(?,?,?,?)", [rowid, m.id, m.conversationId, body]);
    }
    const ids = new Set<string>();
    if (m.linkPreview?.imageAttachmentId) ids.add(m.linkPreview.imageAttachmentId);
    const walk = (elements: import("../client-protocol/index.js").CardElement[]): void => { for (const element of elements) { if (element.attachmentId) ids.add(element.attachmentId); walk(element.children ?? []); } };
    for (const block of m.blocks) { if ("attachmentId" in block) ids.add(block.attachmentId); if (block.type === "card") walk(block.elements); }
    for (const id of ids) {
      // Owner deletion keeps historical references as tombstones. Updates may
      // retain those exact references, but cannot introduce a retired file into
      // another message or re-add one removed by an earlier update.
      if (!await this.db.get(`SELECT 1 FROM attachments a WHERE id=? AND conversation_id=? AND complete=1
        AND (NOT EXISTS(SELECT 1 FROM retired_attachments r WHERE r.attachment_id=a.id)
          OR EXISTS(SELECT 1 FROM message_attachments m WHERE m.message_id=? AND m.attachment_id=a.id))`, [id, m.conversationId, m.id])) throw new HubError("attachment_not_found", 404);
    }
    await this.db.run("DELETE FROM message_attachments WHERE message_id=?", [m.id]);
    for (const id of ids) await this.db.run("INSERT INTO message_attachments VALUES(?,?)", [m.id, id]);
    for (const { attachment_id: id } of recalled) await this.db.run("INSERT OR IGNORE INTO retired_attachments SELECT ? WHERE NOT EXISTS(SELECT 1 FROM message_attachments WHERE attachment_id=?)", [id, id]);
  }
  private decodeMessage(row: MessageRow): Message {
    return messageSchema.parse({ ...(row.group_recipient_keys_json ? { groupRecipientKeys: JSON.parse(row.group_recipient_keys_json) } : {}), ...(row.history_json ? { historyContext: JSON.parse(row.history_json) } : {}), ...(row.discussion_json ? { groupDiscussion: JSON.parse(row.discussion_json) } : {}), ...(row.bot_source_json ? { botSource: JSON.parse(row.bot_source_json) } : {}), ...(row.preview_style != null ? { previewStyle: row.preview_style } : {}), ...(row.preview_url !== null && row.preview_url !== undefined ? { previewUrl: row.preview_url || null } : {}), ...(row.link_preview_json ? { linkPreview: JSON.parse(row.link_preview_json) } : {}), id: row.id, conversationId: row.conversation_id, authorId: row.author_id, authorType: row.author_type, blocks: JSON.parse(row.blocks_json), status: row.status, version: row.version, ...(row.client_msg_id ? { clientMsgId: row.client_msg_id } : {}), ...(row.reply_to ? { replyTo: row.reply_to } : {}), createdAt: row.created_at, ...(row.forwarded_json ? { forwardedFrom: JSON.parse(row.forwarded_json) } : {}), ...(JSON.parse(row.mentions_json ?? "[]").length ? { mentions: JSON.parse(row.mentions_json) } : {}) });
  }
  async sendMessage(userId: string, input: SendMessageInput, validate?: TransactionGuard): Promise<{ message: Message; duplicate: boolean; workbenchContextOmitted?: "history_limit"; titledConversation?: Conversation }> {
    const result = await this.db.transaction(async () => {
      await validate?.();
      return this.sendMessageInTransaction(userId, input, { titleFromFirstPrompt: true });
    });
    if (result.event) this.emit(result.event);
    if (result.remoteDispatch) this.emitRemoteDispatch(result.remoteDispatch);
    const { message, duplicate, workbenchContextOmitted, titledConversation } = result;
    return { message, duplicate, ...(workbenchContextOmitted ? { workbenchContextOmitted } : {}), ...(titledConversation ? { titledConversation } : {}) };
  }
  private async groupRetryRecipientsInTransaction(userId: string, conversationId: string, sourceId: string, selection: string[] | undefined): Promise<string[]> {
    const row = await this.db.get<MessageRow>(`SELECT * FROM messages WHERE id=? AND conversation_id=?
      AND author_type='user' AND status IN ('complete','error')
      AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?)`, [sourceId, conversationId, userId]);
    if (!row) throw new HubError("message_not_found", 404);
    const source = this.decodeMessage(row);
    if (source.botSource || source.groupDiscussion || source.forwardedFrom || source.clientMsgId?.startsWith("gdnote_") || source.blocks.some(block => block.type === "steering")) {
      throw new HubError("group_retry_recipients_unknown", 409);
    }
    let keys = source.groupRecipientKeys;
    if (!keys) {
      // Legacy history stores bare IDs. Only the original delivery records
      // identify which Host owned each recipient, even after membership changes.
      const local = await this.db.all<{ bot_id: string }>("SELECT bot_id FROM deliveries WHERE message_id=? ORDER BY bot_id", [sourceId]);
      const remote = await this.db.all<{ bot_id: string; member_key: string }>(
        "SELECT bot_id, member_key FROM group_remote_questions WHERE conversation_id=? AND source_message_id=? ORDER BY member_key", [conversationId, sourceId],
      );
      const recordedIds = new Set([...local, ...remote].map(delivery => delivery.bot_id));
      const recorded = groupRecipientKeysSchema.safeParse([...new Set([...local.map(delivery => `local:${delivery.bot_id}`), ...remote.map(delivery => delivery.member_key)])]);
      if (!recorded.success || !recorded.data.length || (!selection?.length && source.mentions?.some(id => !recordedIds.has(id)))) {
        throw new HubError("group_retry_recipients_unknown", 409);
      }
      keys = recorded.data;
    }
    // A retry from a failed local reply selects that Bot only.
    if (selection?.length) {
      if (selection.some(key => !keys.includes(key))) throw new HubError("mention_forbidden", 403);
      return selection;
    }
    return keys;
  }
  /** Caller holds db.transaction and passes the returned event to emitCommitted after commit. */
  async sendMessageInTransaction(userId: string, input: SendMessageInput, options: { titleFromFirstPrompt?: true } = {}): Promise<{ message: Message; duplicate: boolean; event?: HubEvent; remoteDispatch?: RemoteGroupDispatch; workbenchContextOmitted?: "history_limit"; titledConversation?: Conversation }> {
    await this.requireMember(userId, input.conversationId);
    const work = input.teamworkWork;
    if (work) await requireTeamworkWorkOpen(this.db, work);
    const context = input.workbench ? workbenchContextSchema.parse(input.workbench) : undefined;
    if (context && (input.botSource || input.groupDiscussion)) throw new HubError("workbench_context_forbidden", 403);
    const old = await this.db.get<MessageRow>("SELECT * FROM messages WHERE author_id=? AND client_msg_id=?", [userId, input.clientMsgId]);
    if (old) {
      const previous = await this.db.get<{value:string}>("SELECT value FROM meta WHERE key=?", [`workbench-context:${old.id}`]);
      const receipt = old.workbench_receipt_json ? JSON.parse(old.workbench_receipt_json) as WorkbenchContextReceipt : undefined;
      const digest = context ? workbenchContextDigest(JSON.stringify(context)) : undefined;
      if ((receipt?.digest ?? (previous ? workbenchContextDigest(previous.value) : undefined)) !== digest) throw new HubError("idempotency_conflict", 409);
      if ((old.teamwork_context_json ?? null) !== (input.teamworkTurn ? JSON.stringify(input.teamworkTurn) : null)) throw new HubError("idempotency_conflict", 409);
      if ((old.teamwork_background === 1) !== (input.teamworkBackground === true)) throw new HubError("idempotency_conflict", 409);
      if ((old.teamwork_handoff === 1) !== (input.teamworkHandoff === true)) throw new HubError("idempotency_conflict", 409);
      const workBot = input.mentions?.[0];
      const oldWork = workBot ? await teamworkInputBinding(this.db, workBot, old.id) : undefined;
      // A regular owner message may have been adopted after its original send.
      // It remains the same receipt; a replay cannot bind it to another run.
      const adopted = oldWork && !work && !old.bot_source_json && !old.teamwork_context_json && !old.teamwork_handoff
        && !/^(twmsg|twreply|twupq|gdnote)_/.test(input.clientMsgId);
      if (!adopted && (oldWork?.scopeId !== work?.scopeId || oldWork?.sourceKey !== work?.sourceKey)) throw new HubError("idempotency_conflict", 409);
      const origin = old.bot_source_json ? JSON.parse(old.bot_source_json) as Message["botSource"] : undefined;
      if (!!origin !== !!input.botSource || origin && input.botSource && (origin.hostId !== input.botSource.hostId || origin.botId !== input.botSource.botId || origin.requestId !== input.botSource.requestId)) throw new HubError("idempotency_conflict", 409);
      // Queue promotion preserves the original send identity. Ordinary send
      // retries may read that record but must never admit another delivery.
      if (old.conversation_id !== input.conversationId || old.forwarded_json || this.decodeMessage(old).blocks.some((b) => b.type === "steering" && !b.fromQueue)) throw new HubError("idempotency_conflict", 409);
      return { message: this.decodeMessage(old), duplicate: true, ...(receipt?.omitted ? { workbenchContextOmitted: receipt.omitted } : {}) };
    }
    await this.requireHistoryUnfencedInTransaction(input.conversationId);
    const row = await this.requireConversationRow(input.conversationId);
    const conv = await this.projectConversation(row);
    if (conv.archived || conv.parentId && (await this.conversationRow(conv.parentId)).archived) throw new HubError("conversation_archived", 409);
    const rootGroup = conv.type === "group" ? (conv.parentId ? await this.conversationRow(conv.parentId) : conv) : undefined;
    const ordinaryHumanGroup = conv.type === "group" && !input.botSource && !input.groupDiscussion && !input.clientMsgId.startsWith("gdnote_");
    if (input.retryOf && (!ordinaryHumanGroup || context)) throw new HubError("group_retry_recipients_unknown", 409);
    const requestedMentions = input.retryOf
      ? await this.groupRetryRecipientsInTransaction(userId, conv.id, input.retryOf, input.mentions)
      : input.mentions;
    if (input.groupReplyGuard) {
      if (conv.type !== "group" || input.botSource || input.groupDiscussion) throw new HubError("group_reply_mode_changed", 409);
      const settings = await this.groupSettingsInTransaction(rootGroup!.id, conv.id);
      if (await this.db.get("SELECT 1 FROM group_discussions WHERE group_id=? AND status IN ('running','pausing','paused','ending')", [settings.group.id])) {
        throw new HubError("group_reply_mode_changed", 409);
      }
      const designatedCompatGuard = settings.policy.mode === "designated"
        && input.designatedCapable === false
        && input.groupReplyGuard.mode === "mentions"
        && input.groupReplyGuard.revision === groupSettingsCompatRevision(settings.revision);
      if (designatedCompatGuard) {
        if (!requestedMentions?.length) throw new HubError("group_designated_client_update_required", 409);
      } else if (settings.revision !== input.groupReplyGuard.revision || settings.policy.mode !== input.groupReplyGuard.mode) {
        throw new HubError("group_reply_mode_changed", 409);
      }
    }
    if (!input.botSource && !input.groupDiscussion) await this.requireDiscussionAddressing(conv, requestedMentions ?? [], input.groupReplyGuard?.mode);
    // A delegated cross-Bot input obeys the same boundary as a human mention:
    // while a discussion runs here, only the Hub chooses who speaks and what
    // they see (a reply to it would escape first-round sealing). Replays of
    // already accepted requests returned above; rejection rolls back the caller.
    if (input.botSource && conv.type === "group" && await this.db.get("SELECT 1 FROM group_discussions WHERE conversation_id=? AND status IN ('running','pausing','paused','ending')", [conv.id])) throw new HubError("group_discussion_active", 409);
    if (input.groupReplyGuard && automaticGroupDiscussion(input.groupReplyGuard.mode) && new Set(requestedMentions ?? []).size !== 1) throw new HubError("group_discussion_start_required", 409);
    const loadActiveRemoteMembers = () => this.loadActiveRemoteMembersInTransaction(conv.id, rootGroup!.id);
    const activeDiscussion = ordinaryHumanGroup && !!(await this.db.get("SELECT 1 FROM group_discussions WHERE conversation_id=? AND status IN ('running','pausing','paused','ending')", [conv.id]));
    const policy = rootGroup ? await this.groupPolicyInTransaction(rootGroup) : undefined;
    // Only ordinary human input may fan out or route via designated responder.
    // Explicit recipients always win; delegated Bot tasks and scheduler inputs never become broadcasts.
    let targets: string[] = [];
    let remoteTargets: ActiveRemoteGroupMember[] = [];
    let mentions: string[] | undefined;
    const scopedAddressing = ordinaryHumanGroup && !activeDiscussion && policy !== undefined && (!automaticGroupDiscussion(policy.mode) || requestedMentions?.length === 1);
    if (requestedMentions?.length) {
      const requested = [...new Set(requestedMentions)];
      const remotes = ordinaryHumanGroup && !activeDiscussion ? await loadActiveRemoteMembers() : [];
      for (const recipient of requested) {
        const localKey = recipient.startsWith("local:");
        const scoped = recipient.includes(":");
        if (scoped && !scopedAddressing && !(input.retryOf && localKey && !activeDiscussion)) throw new HubError("mention_forbidden", 403);
        const botId = localKey ? recipient.slice("local:".length) : recipient;
        // Bare Bot IDs retain their legacy local-first meaning. A scoped key
        // never falls back to a different Host or to a Bot with the same ID.
        if (conv.botIds.includes(botId)) {
          await this.requireBot(botId, conv.id);
          targets.push(botId);
          continue;
        }
        const matchingRemotes = remotes.filter(remote => scoped ? remote.member_key === recipient : remote.bot_id === recipient);
        if (matchingRemotes.length !== 1) throw new HubError("mention_forbidden", 403);
        remoteTargets.push(matchingRemotes[0]!);
      }
      targets = [...new Set(targets)];
      remoteTargets = [...new Map(remoteTargets.map(remote => [remote.member_key, remote])).values()];
      mentions = [...new Set([...targets, ...remoteTargets.map(r => r.bot_id)])];
    } else if (conv.type === "direct") {
      targets = [...conv.botIds];
      for (const bot of targets) await this.requireBot(bot, conv.id);
    } else if (!input.retryOf && ordinaryHumanGroup && !activeDiscussion && policy?.mode === "parallel") {
      if (input.parallelCapable === false) throw new HubError("group_parallel_client_update_required", 409);
      targets = [...conv.botIds];
      for (const bot of targets) await this.requireBot(bot, conv.id);
      remoteTargets = await loadActiveRemoteMembers();
      mentions = [...new Set([...targets, ...remoteTargets.map(r => r.bot_id)])];
    } else if (!input.retryOf && ordinaryHumanGroup && !activeDiscussion && policy?.mode === "designated" && rootGroup) {
      if (input.designatedCapable === false) throw new HubError("group_designated_client_update_required", 409);
      const designated = await this.db.get<{ member_key: string }>("SELECT member_key FROM group_designated_member WHERE group_id=?", [rootGroup.id]);
      if (designated?.member_key.startsWith("local:")) {
        const botId = designated.member_key.slice("local:".length);
        if (conv.botIds.includes(botId) && await this.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL", [botId])) {
          targets = [botId];
          mentions = [botId];
        }
      } else if (designated?.member_key.startsWith("remote:")) {
        const remotes = await loadActiveRemoteMembers();
        const match = remotes.find(r => r.member_key === designated.member_key);
        if (match) {
          remoteTargets = [match];
          mentions = [match.bot_id];
        }
      }
    }
    const groupRecipientKeys = ordinaryHumanGroup
      ? [...targets.map(botId => `local:${botId}`), ...remoteTargets.map(remote => remote.member_key)]
      : undefined;
    const previewStyle = linkPreviewStyleSchema.optional().parse(input.previewStyle);
    const links = extractLinks(input.text);
    const previewUrl = input.previewUrl === null ? null : input.previewUrl === undefined ? links[0] : normalizedLink(input.previewUrl);
    if (input.previewUrl && (!previewUrl || !links.includes(previewUrl))) throw new HubError("preview_url_not_in_message");
    const blocks: Block[] = input.text ? [{ type: "text", text: input.text }] : [];
    for (const id of input.attachments) {
      const file = await this.db.get<AttachmentRow & { recording: number | null }>("SELECT a.*, ar.recording AS recording FROM attachments a LEFT JOIN attachment_recording ar ON ar.attachment_id=a.id WHERE a.id=? AND a.complete=1 AND a.conversation_id=?", [id, conv.id]);
      if (!file) throw new HubError("attachment_not_found", 404);
      const isAudio = /^audio\//i.test(file.mime);
      const isRecording = isAudio && (file.recording === 1
        || (file.recording == null && isGeneratedVoiceFilename(file.name)));
      blocks.push(
        /^image\//i.test(file.mime) ? { type: "image", attachmentId: id, title: file.name }
        : isRecording ? { type: "audio", attachmentId: id, name: file.name, ...(file.recording === 1 ? { recording: true } : {}) }
        : { type: "file", attachmentId: id, name: file.name, size: file.size, mime: file.mime },
      );
    }
    if (!blocks.length) throw new HubError("empty_message");
    if (input.replyTo && !await this.db.get("SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND status!='deleted' AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?)", [input.replyTo, conv.id, userId])) throw new HubError("reply_not_found", 404);
    // Freeze the addressed recipients in the existing message contract. This
    // also makes default @-only workers and explicit retries use the same set.
    const message: Message = { ...(input.groupDiscussion ? { groupDiscussion: input.groupDiscussion } : {}), ...(input.botSource ? { botSource: input.botSource } : {}), id: newId("msg"), conversationId: conv.id, authorId: userId, authorType: "user", blocks, ...(previewUrl !== undefined ? { previewUrl } : {}), ...(previewUrl && previewStyle ? { previewStyle } : {}), status: "complete", version: 1, clientMsgId: input.clientMsgId, ...(mentions?.length ? { mentions } : {}), ...(groupRecipientKeys ? { groupRecipientKeys } : {}), ...(input.replyTo ? { replyTo: input.replyTo } : {}), createdAt: await this.nextMessageCreatedAtInTransaction(conv.id) };
    await this.saveMessage(message, { teamworkTurn: input.teamworkTurn, teamworkBackground: input.teamworkBackground, teamworkHandoff: input.teamworkHandoff });
    if (ordinaryHumanGroup && !activeDiscussion && !input.teamworkTurn && (policy?.mode === "mentions" || policy?.mode === "designated")) {
      await this.db.run("INSERT INTO group_room_posts(message_id) VALUES(?)", [message.id]);
      if (input.replyTo && groupRecipientKeys?.length === 1 && requestedMentions?.length === 1) {
        const review = await quotedProjectReview(this.db, conv.id, userId, input.replyTo, groupRecipientKeys[0]!);
        if (review) {
          if (review.status !== "progress") throw new HubError("group_review_not_paused", 409);
          if (await pendingProjectReviewResume(this.db, review.id)) throw new HubError("group_review_resume_pending", 409);
          await this.db.run("INSERT INTO group_project_review_resumes VALUES(?,?)", [message.id, review.id]);
          const scope = await this.groupMemberScopeInTransaction(conv.id, rootGroup!.id);
          if (!await mayDeliverRoomHandoff(this.db, conv.id, scope, message.id, groupRecipientKeys[0]!)) {
            throw new HubError("group_review_not_paused", 409);
          }
        }
      }
    } else if (ordinaryHumanGroup && !activeDiscussion && !input.teamworkTurn && (policy?.mode === "parallel" || policy && automaticGroupDiscussion(policy.mode) && requestedMentions?.length === 1)) {
      await this.db.run("INSERT INTO group_context_only_posts(message_id) VALUES(?)", [message.id]);
    }
    let workbenchContextOmitted: "history_limit" | undefined;
    if (context) {
      const key = `workbench-context:${message.id}`, value = JSON.stringify(context);
      if (await reserveWorkbenchHistory(this.db, key, value)) await this.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, value]);
      else workbenchContextOmitted = "history_limit";
      await this.db.run("UPDATE messages SET workbench_receipt_json=? WHERE id=?", [JSON.stringify({ digest: workbenchContextDigest(value), ...(workbenchContextOmitted ? { omitted: workbenchContextOmitted } : {}) } satisfies WorkbenchContextReceipt), message.id]);
    }
    for (const id of input.attachments) await this.db.run("INSERT OR IGNORE INTO message_attachments VALUES(?,?)", [message.id, id]);
    for (const bot of targets) await this.db.run("INSERT INTO deliveries(message_id,bot_id,queue_position) SELECT ?,?,COALESCE(MAX(queue_position),0)+1 FROM deliveries WHERE bot_id=?", [message.id, bot, bot]);
    if (work) {
      const [botId] = targets;
      if (!botId || targets.length !== 1 || remoteTargets.length || botId !== input.mentions?.[0]) throw new HubError("teamwork_target_changed", 409);
      await this.db.run("INSERT INTO teamwork_inputs(message_id,bot_id,source_key,scope_id) VALUES(?,?,?,?)", [message.id, botId, work.sourceKey, work.scopeId]);
    }
    const questionIds: string[] = [];
    if (remoteTargets.length && rootGroup) {
      const now = Date.now();
      for (const remote of remoteTargets) {
        const qid = `gq_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
        const requestId = `greq_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
        await this.db.run(
          `INSERT INTO group_remote_questions(
            id, group_id, conversation_id, member_key, host_id, host_name, host_public_key, bot_id, session_id,
            bot_name_snapshot, source_message_id, request_id, status, stopped_unanswered, error, created_at, updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'sending',0,NULL,?,?)`,
          [qid, rootGroup.id, conv.id, remote.member_key, remote.host_id, remote.host_name, remote.host_public_key, remote.bot_id, remote.session_id, remote.name_snapshot, message.id, requestId, now, now],
        );
        questionIds.push(qid);
      }
    }
    const title = options.titleFromFirstPrompt && row.title_pending && !input.botSource && !input.groupDiscussion
      ? firstPromptTitle(input.text)
      : undefined;
    if (title) {
      await this.db.run("UPDATE conversations SET title=?,title_pending=0 WHERE id=?", [title, conv.id]);
      conv.title = title;
      delete conv.titleFromFirstPrompt;
    }
    return {
      message,
      duplicate: false,
      event: await this.append(conv.id, "message.created", message),
      ...(title ? { titledConversation: conv } : {}),
      ...(questionIds.length && rootGroup ? { remoteDispatch: { userId, groupId: rootGroup.id, conversationId: conv.id, message, questionIds } } : {}),
      ...(workbenchContextOmitted ? { workbenchContextOmitted } : {}),
    };
  }
  /** Headless author publication: transcript-only, never impersonates a Bot or
   * schedules an engine turn. Uses the same durable card as the native tool. */
  async publishUserWidget(userId: string, conversationId: string, requestId: string, block: Extract<Block, { type: "card" }>, validate?: TransactionGuard, validatePublication?: () => void): Promise<Message> {
    const result = await this.db.transaction(async () => {
      await validate?.(); await this.requireMember(userId, conversationId);
      const old = await this.db.get<MessageRow>("SELECT * FROM messages WHERE author_id=? AND client_msg_id=?", [userId, requestId]);
      if (old) {
        const message = this.decodeMessage(old);
        if (message.conversationId !== conversationId || JSON.stringify(message.blocks) !== JSON.stringify([block])) throw new HubError("idempotency_conflict", 409);
        return { message };
      }
      validatePublication?.();
      const conv = await this.conversationRow(conversationId);
      if (conv.archived || conv.parentId && (await this.conversationRow(conv.parentId)).archived) throw new HubError("conversation_archived", 409);
      const message: Message = { id: newId("msg"), conversationId, authorId: userId, authorType: "user", blocks: [block], status: "complete", version: 1, clientMsgId: requestId, createdAt: await this.nextMessageCreatedAtInTransaction(conversationId) };
      await this.saveMessage(message);
      return { message, event: await this.append(conversationId, "message.created", message) };
    });
    if (result.event) this.emit(result.event);
    return result.message;
  }
  /** Emit events whose transaction has committed. */
  emitCommitted(events: HubEvent[]): void { for (const event of events) this.emit(event); }
  async historyFencedInTransaction(conversationId: string): Promise<boolean> {
    return !!await this.db.get("SELECT 1 FROM history_operations WHERE (source_conversation_id=? OR destination_conversation_id=?) AND state NOT IN ('applied','rejected') LIMIT 1", [conversationId, conversationId]);
  }
  async requireHistoryUnfencedInTransaction(conversationId: string): Promise<void> {
    if (await this.historyFencedInTransaction(conversationId)) throw new HubError("history_operation_pending", 409);
  }
  /** Only the history coordinator may project a confirmed native context change. */
  async excludeHistoryMessagesInTransaction(conversationId: string, inputIds: string[], operationId: string, botId: string): Promise<HubEvent[]> {
    const excluded = new Set(inputIds);
    // The source run's receipt is an exact relation, but only says a linked
    // input may have entered it. Require native admission/adoption evidence as
    // well; never infer context membership from message order or a lost result.
    const linked = await this.db.all<MessageRow>(`SELECT linked.* FROM messages source
      JOIN json_each(source.workbench_receipt_json,'$.inputs') relation JOIN messages linked ON linked.id=relation.value
      WHERE source.conversation_id=? AND source.author_type='user' AND source.id IN (SELECT value FROM json_each(?))
        AND linked.conversation_id=source.conversation_id AND linked.author_id=source.author_id AND linked.author_type='user'`, [conversationId, JSON.stringify(inputIds)]);
    for (const row of linked) {
      const control = this.decodeMessage(row).blocks.find(block => block.type === "steering");
      if (!control || control.botId !== botId || control.outcome === "rejected" || control.application?.status === "dropped"
        || control.nativeInput?.state === "cancelled" || control.nativeInput?.state === "dropped") continue;
      const adopted = control.application?.status === "applied" || control.application?.status === "absorbed";
      const admitted = control.mode === "message" ? control.nativeInput?.state === "received" : control.outcome === "accepted";
      if (adopted || admitted) excluded.add(row.id);
    }
    // Truncated receipt entries are unknown, not permission to mark an App
    // time range. All retained exact links above remain independently valid.
    const projectedIds = [...excluded];
    const events: HubEvent[] = [];
    for (let offset = 0; offset < projectedIds.length; offset += 100) {
      const ids = JSON.stringify(projectedIds.slice(offset, offset + 100));
      const rows = await this.db.all<MessageRow>("SELECT * FROM messages WHERE conversation_id=? AND status!='deleted' AND history_json IS NULL AND (id IN (SELECT value FROM json_each(?)) OR (author_type='bot' AND reply_to IN (SELECT value FROM json_each(?))))", [conversationId, ids, ids]);
      for (const row of rows) {
        const message = { ...this.decodeMessage(row), historyContext: { excludedBy: operationId }, version: row.version + 1 };
        await this.db.run("UPDATE messages SET history_json=?,version=? WHERE id=?", [JSON.stringify(message.historyContext), message.version, row.id]);
        events.push(await this.append(conversationId, "message.updated", message, false));
      }
    }
    return events;
  }
  async historyNoticeInTransaction(conversationId: string, operationId: string, text: string): Promise<HubEvent | undefined> {
    const id = `history_${operationId}`;
    if (await this.db.get("SELECT 1 FROM messages WHERE id=?", [id])) return;
    const message: Message = { id, conversationId, authorId: "system", authorType: "system", blocks: [{ type: "text", text }], status: "complete", version: 1, createdAt: await this.nextMessageCreatedAtInTransaction(conversationId) };
    await this.saveMessage(message);
    return this.append(conversationId, "message.created", message, false);
  }

  /** Durable transcript only: explicit controls must never enter deliveries. */
  async beginSteering(userId: string, input: { conversationId: string; botId: string; requestId: string; targetId: string; text: string; mode?: "message" }, validate?: TransactionGuard): Promise<Message> {
    return (await this.beginSteeringRecord(userId, input, validate)).message;
  }
  /** `workbench` is the caller-validated opener-only context of a new input.
   * A retry is matched by digest only: a vanished opener cannot fail it. */
  async beginSteeringRecord(userId: string, input: { conversationId: string; botId: string; requestId: string; targetId: string; text: string; mode?: "message"; workbench?: WorkbenchContext }, validate?: (created: boolean) => Promise<unknown>): Promise<{ message: Message; created: boolean }> {
    const context = input.workbench ? workbenchContextSchema.parse(input.workbench) : undefined;
    const result = await this.db.transaction(async () => {
      await this.requireMember(userId, input.conversationId);
      await this.requireBot(input.botId, input.conversationId);
      const old = await this.db.get<MessageRow>("SELECT * FROM messages WHERE author_id=? AND client_msg_id=?", [userId, input.requestId]);
      // Only a new record revalidates the live opener; retries keep the original.
      await validate?.(!old);
      if (old) {
        const message = this.decodeMessage(old), control = message.blocks.find((block) => block.type === "steering");
        if (message.historyContext) throw new HubError("history_message_excluded", 409);
        // A Bot's steer record is owner-authored on this Host but is not the
        // owner's input: its own receipt (and reconciliation) is the only path.
        // A promoted queue item has its own receipt. A concurrent ordinary
        // /steer retry must not be able to inject it under a different key.
        if (message.botSource || control?.fromQueue) throw new HubError("idempotency_conflict", 409);
        if (message.conversationId !== input.conversationId || !control || control.botId !== input.botId || control.targetId !== input.targetId || (input.mode !== undefined && control.mode !== input.mode) || blocksText(message.blocks) !== input.text) throw new HubError("idempotency_conflict", 409);
        const receipt = old.workbench_receipt_json ? JSON.parse(old.workbench_receipt_json) as SteeringInputReceipt : undefined;
        if (receipt?.digest !== (context ? workbenchContextDigest(JSON.stringify(context)) : undefined)) throw new HubError("idempotency_conflict", 409);
        return { message, created: false };
      }
      await this.requireHistoryUnfencedInTransaction(input.conversationId);
    const conv = await this.conversationRow(input.conversationId);
      if (conv.archived || conv.parentId && (await this.conversationRow(conv.parentId)).archived) throw new HubError("conversation_archived", 409);
      const message: Message = { id: newId("msg"), conversationId: conv.id, authorId: userId, authorType: "user", clientMsgId: input.requestId, mentions: [input.botId],
        status: "complete", version: 1, createdAt: await this.nextMessageCreatedAtInTransaction(conv.id), blocks: [{ type: "text", text: input.text }, { type: "steering", botId: input.botId, targetId: input.targetId, outcome: "pending", ...(input.mode ? { mode: input.mode } : {}) }] };
      await this.saveMessage(message);
      if (context) {
        const key = `workbench-context:${message.id}`, value = JSON.stringify(context), stored = await reserveWorkbenchHistory(this.db, key, value);
        if (stored) await this.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [key, value]);
        await this.db.run("UPDATE messages SET workbench_receipt_json=? WHERE id=?", [JSON.stringify({ digest: workbenchContextDigest(value), ...(stored ? {} : { omitted: "history_limit" as const }) } satisfies SteeringInputReceipt), message.id]);
      }
      return { message, created: true, event: await this.append(conv.id, "message.created", message) };
    });
    if (result.event) this.emit(result.event);
    return { message: result.message, created: result.created };
  }
  /** A signed Bot message about to be merged into a live turn (issue #62).
   * Transcript-only like an owner steering record: it never gets a delivery
   * unless the engine refuses it before admission (fallBackBotSteer). A replay
   * returns the existing record; `validate` runs only when creating one. */
  async beginBotSteer(userId: string, input: { conversationId: string; botId: string; clientMsgId: string; text: string; botSource: NonNullable<Message["botSource"]>; targetId: string }, validate: () => Promise<unknown>,
    /** Runs in the same transaction after the insert: state that must commit with the record. */ created?: (message: Message) => Promise<unknown>): Promise<{ message: Message; created: boolean }> {
    const result = await this.db.transaction(async () => {
      const old = await this.db.get<MessageRow>("SELECT * FROM messages WHERE author_id=? AND client_msg_id=?", [userId, input.clientMsgId]);
      if (old) return { message: this.decodeMessage(old), created: false };
      await validate();
      await this.requireMember(userId, input.conversationId);
      await this.requireBot(input.botId, input.conversationId);
      await this.requireHistoryUnfencedInTransaction(input.conversationId);
      const conv = await this.conversationRow(input.conversationId);
      if (conv.archived || conv.parentId && (await this.conversationRow(conv.parentId)).archived) throw new HubError("conversation_archived", 409);
      const message: Message = { botSource: input.botSource, id: newId("msg"), conversationId: conv.id, authorId: userId, authorType: "user", clientMsgId: input.clientMsgId, mentions: [input.botId],
        status: "complete", version: 1, createdAt: await this.nextMessageCreatedAtInTransaction(conv.id), blocks: [{ type: "text", text: input.text }, { type: "steering", botId: input.botId, targetId: input.targetId, outcome: "pending" }] };
      await this.saveMessage(message);
      await created?.(message);
      return { message, created: true, event: await this.append(conv.id, "message.created", message) };
    });
    if (result.event) this.emit(result.event);
    return { message: result.message, created: result.created };
  }
  /** Record an accepted or uncertain Bot steer. Idempotent: a record that
   * already fell back to the queue or was accepted is unchanged. Unknown has
   * two reasons: `uncertain` (this Host got no answer; reconcilable) only
   * replaces a pending call, and `gateway_uncertain` (the Gateway itself
   * cannot tell; terminal) replaces pending or `uncertain`, never the reverse. */
  async settleBotSteer(messageId: string, botId: string, result: { outcome: "accepted" } | { outcome: "unknown"; reason: "uncertain" | "gateway_uncertain" }): Promise<Message> {
    const update = await this.db.transaction(async () => {
      const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [messageId]);
      if (!row) throw new HubError("message_not_found", 404);
      const old = this.decodeMessage(row), control = old.blocks.find(block => block.type === "steering");
      if (!old.botSource || control?.botId !== botId || control.outcome === "accepted" || control.outcome === "rejected"
        || result.outcome === "unknown" && control.outcome === "unknown" && (control.reason === "gateway_uncertain" || result.reason === "uncertain")) return { message: old };
      const message: Message = { ...old, version: old.version + 1, blocks: old.blocks.map(block => block.type !== "steering" ? block
        : { ...(({ reason: _reason, ...rest }) => rest)(block), outcome: result.outcome, ...(result.outcome === "unknown" ? { reason: result.reason } : {}) }) };
      await this.saveMessage(message);
      return { message, event: await this.append(message.conversationId, "message.updated", message) };
    });
    if (update.event) this.emit(update.event);
    return update.message;
  }
  /** A Bot steer that may not be queued after all (its source lost the right
   * to deliver, review V3): final, never merged, never queued. Only a record
   * without a definite outcome changes. */
  async refuseBotSteer(messageId: string, botId: string, reason: string): Promise<{ message: Message; changed: boolean }> {
    const update = await this.db.transaction(async () => {
      const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [messageId]);
      if (!row) throw new HubError("message_not_found", 404);
      const old = this.decodeMessage(row), control = old.blocks.find(block => block.type === "steering");
      if (!old.botSource || control?.botId !== botId || control.outcome !== "pending" && control.outcome !== "unknown" || await this.db.get("SELECT 1 FROM deliveries WHERE message_id=?", [messageId])) return { message: old, changed: false };
      const message: Message = { ...old, version: old.version + 1, blocks: old.blocks.map(block => block.type !== "steering" ? block
        : { ...(({ reason: _reason, ...rest }) => rest)(block), outcome: "rejected" as const, reason }) };
      await this.saveMessage(message);
      return { message, changed: true, event: await this.append(message.conversationId, "message.updated", message) };
    });
    if (update.event) this.emit(update.event);
    return { message: update.message, changed: update.changed };
  }
  /** The engine refused a Bot steer before admission (also learned later by
   * reconciliation): in one transaction the same record loses its steering
   * block, gains the Host notice and becomes one ordinary queued Bot message.
   * An accepted record is left untouched, so nothing is ever queued twice.
   * Archiving does not stop an input the Host had already accepted; a history
   * fence holds it like any pending delivery (claim skips fenced chats). */
  async fallBackBotSteer(messageId: string, botId: string, notice: Block, validate?: () => Promise<unknown>): Promise<{ message: Message; changed: boolean }> {
    const result = await this.db.transaction(async () => {
      const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [messageId]);
      if (!row) throw new HubError("message_not_found", 404);
      const old = this.decodeMessage(row), control = old.blocks.find(block => block.type === "steering");
      if (!old.botSource || control?.botId !== botId || control.outcome !== "pending" && control.outcome !== "unknown" || await this.db.get("SELECT 1 FROM deliveries WHERE message_id=?", [messageId])) return { message: old, changed: false, events: [] as HubEvent[] };
      await validate?.();
      await this.requireBot(botId, old.conversationId);
      const message: Message = { ...old, version: old.version + 1, blocks: [...old.blocks.filter(block => block.type !== "steering"), notice] };
      await this.db.run("INSERT INTO deliveries(message_id,bot_id,queue_position) SELECT ?,?,COALESCE(MAX(queue_position),0)+1 FROM deliveries WHERE bot_id=?", [message.id, botId, botId]);
      return { message, changed: true, events: [await this.updateQueuedMessageInTransaction(message), await this.queueEventInTransaction(message.conversationId, botId)] };
    });
    this.emitCommitted(result.events);
    return { message: result.message, changed: result.changed };
  }
  /** sendMessage plus a Host-authored notice block on a newly created record. */
  async sendMessageWithNotice(userId: string, input: SendMessageInput, notice: Block, validate?: TransactionGuard): Promise<{ message: Message; duplicate: boolean }> {
    const result = await this.db.transaction(async () => {
      await validate?.();
      const sent = await this.sendMessageInTransaction(userId, input);
      if (sent.duplicate) return { message: sent.message, duplicate: true, events: [] as HubEvent[] };
      const message: Message = { ...sent.message, version: sent.message.version + 1, blocks: [...sent.message.blocks, notice] };
      return { message, duplicate: false, events: [sent.event!, await this.updateQueuedMessageInTransaction(message)] };
    });
    this.emitCommitted(result.events);
    return { message: result.message, duplicate: result.duplicate };
  }
  /** A Bot reported that a user input may have reached the live run of
   * `sourceMessageId`. Kept on that source row: a keyed, bounded lookup that
   * survives reconnects. Overflow is remembered so lookups fail closed. */
  async bindRunInput(sourceMessageId: string, inputId: string): Promise<void> {
    if (sourceMessageId === inputId) return;
    await this.db.transaction(async () => {
      const row = await this.db.get<{ workbench_receipt_json: string | null }>("SELECT workbench_receipt_json FROM messages WHERE id=?", [sourceMessageId]);
      if (!row) return;
      const receipt: SteeringInputReceipt = row.workbench_receipt_json ? JSON.parse(row.workbench_receipt_json) : {}, inputs = receipt.inputs ?? [];
      if (inputs.includes(inputId)) return;
      const next = [...inputs, inputId];
      await this.db.run("UPDATE messages SET workbench_receipt_json=? WHERE id=?", [JSON.stringify({ ...receipt, inputs: next.slice(-MAX_RUN_INPUTS), ...(receipt.inputsTruncated || next.length > MAX_RUN_INPUTS ? { inputsTruncated: true } : {}) } satisfies SteeringInputReceipt), sourceMessageId]);
    });
  }
  /** Inputs bound to a run source, oldest first, including deleted ones. */
  async runInputs(sourceMessageId: string): Promise<{ inputs: Message[]; truncated: boolean }> {
    return this.db.serial(async () => {
      const row = await this.db.get<{ workbench_receipt_json: string | null }>("SELECT workbench_receipt_json FROM messages WHERE id=?", [sourceMessageId]);
      const receipt: SteeringInputReceipt = row?.workbench_receipt_json ? JSON.parse(row.workbench_receipt_json) : {}, inputs: Message[] = [];
      for (const id of receipt.inputs ?? []) { const input = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [id]); if (input) inputs.push(this.decodeMessage(input)); }
      return { inputs, truncated: receipt.inputsTruncated === true || inputs.length !== (receipt.inputs ?? []).length };
    });
  }
  async recoverSteering(): Promise<void> {
    const rows = await this.db.serial(() => this.db.all<MessageRow>("SELECT * FROM messages WHERE author_type='user' AND blocks_json LIKE '%\"type\":\"steering\"%'"));
    for (const row of rows) {
      const message = this.decodeMessage(row);
      if (!message.blocks.some((block) => block.type === "steering" && block.outcome === "pending")) continue;
      await this.finishSteering(row.id, { outcome: "unknown", reason: "uncertain" });
      // A Bot's steer (issue #62) stays reconcilable; the log still states that its text may have reached a turn.
      if (message.botSource) await this.audit("bot-message.steer", message.botSource.botId, { messageId: row.id, requestId: message.botSource.requestId, sourceHost: message.botSource.hostId, sourceBot: message.botSource.botId, outcome: "steer_unconfirmed", reason: "hub_restart" });
    }
  }
  /** Only the Bot addressed by this user's original input may report adoption. */
  async applySteeringOutcome(botId: string, raw: unknown): Promise<void> {
    const input = z.object({ conversationId: idSchema, userId: idSchema, requestId: idSchema, targetId: idSchema, application: steeringApplicationSchema }).strict().parse(raw);
    const event = await this.db.transaction(async () => {
      await this.requireMember(input.userId, input.conversationId);
      await this.requireBot(botId, input.conversationId);
      const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE author_type='user' AND conversation_id=? AND author_id=? AND client_msg_id=?", [input.conversationId, input.userId, input.requestId]);
      if (!row) throw new HubError("message_not_found", 404);
      const message = this.decodeMessage(row), control = message.blocks.find(block => block.type === "steering");
      if (message.conversationId !== input.conversationId || !control || control.botId !== botId || control.targetId !== input.targetId) throw new HubError("steering_target_mismatch", 409);
      if (control.application || control.outcome === "rejected") return;
      message.blocks = message.blocks.map(block => block.type === "steering" ? { ...block, application: input.application } : block);
      message.version++;
      await this.saveMessage(message);
      return { event: await this.append(message.conversationId, "message.updated", message), botSource: message.botSource, messageId: message.id };
    });
    if (!event) return;
    this.emit(event.event);
    // Issue #62: whether a Bot's merged text was applied or dropped belongs in the audit log.
    if (event.botSource) await this.audit("bot-message.steer", event.botSource.botId, { messageId: event.messageId, requestId: event.botSource.requestId, sourceHost: event.botSource.hostId, sourceBot: event.botSource.botId,
      outcome: input.application.status, ...(input.application.status === "dropped" ? { reason: input.application.reason } : {}) });
  }
  /** A model receipt is distinct from native admission and turn completion. */
  async applyNativeInputProgress(botId: string, raw: unknown): Promise<void> {
    const input = z.object({ conversationId: idSchema, userId: idSchema, requestId: idSchema, targetId: idSchema, progress: nativeInputProgressSchema }).strict().parse(raw);
    const event = await this.db.transaction(async () => {
      await this.requireMember(input.userId, input.conversationId);
      await this.requireBot(botId, input.conversationId);
      const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE author_type='user' AND conversation_id=? AND author_id=? AND client_msg_id=?", [input.conversationId, input.userId, input.requestId]);
      if (!row) throw new HubError("message_not_found", 404);
      const message = this.decodeMessage(row), control = message.blocks.find(block => block.type === "steering");
      if (!control || control.botId !== botId || control.targetId !== input.targetId || control.mode !== "message") throw new HubError("steering_target_mismatch", 409);
      const previous = control.nativeInput?.state, next = input.progress.state;
      // Duplicate journal delivery and delayed lifecycle ACKs cannot regress a
      // stronger observation. Unknown remains upgradable after reconnect, but
      // an engine exit cannot be re-queued by an old worker's replayed journal.
      if (previous === next && control.nativeInput?.reason === input.progress.reason || previous === "received" || previous === "cancelled" || previous === "dropped" || previous === "dequeued" && next === "queued"
        || previous === "unknown" && control.nativeInput?.reason === "engine_exit" && (next === "queued" || next === "dequeued")) return;
      if (control.outcome === "rejected") return;
      const admitted = ["queued", "dequeued", "received", "cancelled"].includes(next);
      message.blocks = message.blocks.map(block => {
        if (block.type !== "steering") return block;
        const { reason: _reason, ...withoutReason } = block;
        return { ...(admitted ? { ...withoutReason, outcome: "accepted" as const } : block), nativeInput: input.progress };
      });
      message.version++;
      await this.saveMessage(message);
      return this.append(message.conversationId, "message.updated", message);
    });
    if (event) this.emit(event);
  }
  /** A worker attached at `before` runs a new native process: inputs admitted
   * earlier can no longer be received, sent now or withdrawn. Its final report
   * may have been lost with the old worker. `before` is the worker's stable
   * attach time, so a socket reconnect of the same worker retires nothing.
   * A send still pending on the replaced socket is retired too: its outcome is
   * settled later from evidence, but no admission can make it controllable.
   * Model receipts and other terminal observations are never downgraded. */
  async retireNativeInputs(botId: string, before: number): Promise<void> {
    const events = await this.db.transaction(async () => {
      const rows = await this.db.all<MessageRow>(`SELECT m.* FROM messages m WHERE m.author_type='user' AND m.created_at < ?
        AND m.conversation_id IN (SELECT conversation_id FROM conversation_members WHERE member_type='bot' AND member_id=?)
        AND m.blocks_json LIKE '%"type":"steering"%'
        AND EXISTS (SELECT 1 FROM json_each(m.blocks_json) b WHERE json_extract(b.value,'$.type')='steering'
          AND json_extract(b.value,'$.botId')=? AND json_extract(b.value,'$.mode')='message'
          AND json_extract(b.value,'$.outcome') IN ('pending','accepted','unknown')
          AND COALESCE(json_extract(b.value,'$.nativeInput.state'),'queued') IN ('queued','dequeued'))`, [before, botId, botId]);
      const events: HubEvent[] = [];
      for (const row of rows) {
        const message = this.decodeMessage(row);
        let changed = false;
        message.blocks = message.blocks.map(block => {
          if (block.type !== "steering" || block.botId !== botId || block.mode !== "message" || !["pending", "accepted", "unknown"].includes(block.outcome)
            || !["queued", "dequeued", undefined].includes(block.nativeInput?.state)) return block;
          changed = true;
          return { ...block, nativeInput: { state: "unknown" as const, reason: "engine_exit" } };
        });
        if (!changed) continue;
        message.version++;
        await this.saveMessage(message);
        events.push(await this.append(message.conversationId, "message.updated", message));
      }
      return events;
    });
    this.emitCommitted(events);
  }
  async nativeInputForControl(userId: string, conversationId: string, messageId: string): Promise<{ botId: string; inputId: string; targetId: string }> {
    await this.requireMember(userId, conversationId);
    await this.requireHistoryUnfencedInTransaction(conversationId);
    const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=? AND conversation_id=? AND author_id=? AND author_type='user'", [messageId, conversationId, userId]);
    if (!row) throw new HubError("message_not_found", 404);
    const message = this.decodeMessage(row), control = message.blocks.find(block => block.type === "steering");
    if (message.historyContext) throw new HubError("history_message_excluded", 409);
    if (control?.mode !== "message" || !message.clientMsgId) throw new HubError("not_native_input", 409);
    await this.requireBot(control.botId, conversationId);
    return { botId: control.botId, inputId: message.clientMsgId, targetId: control.targetId };
  }
  async finishSteering(id: string, result: SteerResult, queue?: { requestId: string; payload: string }): Promise<Message> {
    const update = await this.db.transaction(async () => {
      const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [id]);
      if (!row) throw new HubError("message_not_found", 404);
      const old = this.decodeMessage(row), control = old.blocks.find((block) => block.type === "steering");
      // A write can commit before its event listener throws. Replaying that
      // receipt must not alter a later promotion of the same message.
      if (queue && result.outcome === "rejected" && (!control || control.outcome === "pending")) {
        const settled = await this.db.get("SELECT 1 FROM prompt_queue_mutations WHERE user_id=? AND request_id=? AND payload_hash=?",
          [old.authorId, queue.requestId, `steer:${queue.payload}:rejected`]);
        if (settled) return { message: old };
      }
      if (!control) throw new HubError("not_steering");
      // Both direct and queued steers fold under the reply card, which can
      // differ from the run input used by the Gateway to bind a workbench.
      const { sourceMessageId, replyToMessageId, ...outcome } = steerResultSchema.parse(result);
      const card = replyToMessageId ?? sourceMessageId;
      const receipt: SteerResult = outcome.outcome === "accepted" && card && card !== id
        ? { ...outcome, sourceMessageId: card } : outcome;
      // A promotion and its original queue entry are one record. Only a
      // definitive refusal may unblock normal delivery. Recovery has no
      // positive receipt, so it must leave the input visible but never retry.
      const restore = !!queue && receipt.outcome === "rejected";
      if (control.fromQueue && control.outcome === "pending") {
        const changed = await this.db.run("UPDATE deliveries SET status=?,dispatched=0 WHERE message_id=? AND bot_id=? AND status='steering'",
          [restore ? "pending" : "cancelled", id, control.botId]);
        if (queue) {
          if (!changed.changes) throw new HubError("queue_changed", 409);
          const saved = await this.db.run("UPDATE prompt_queue_mutations SET payload_hash=? WHERE user_id=? AND request_id=? AND payload_hash=?",
            [`steer:${queue.payload}:${receipt.outcome}`, old.authorId, queue.requestId, `steer:${queue.payload}:unknown`]);
          if (!saved.changes) throw new HubError("idempotency_conflict", 409);
          const message: Message = { ...old, version: old.version + 1, blocks: restore ? old.blocks.filter(b => b.type !== "steering")
            : old.blocks.map(b => b.type === "steering" ? { ...b, ...receipt } : b) };
          const event = await this.updateQueuedMessageInTransaction(message);
          return { message, event, queueEvent: await this.queueEventInTransaction(message.conversationId, control.botId) };
        }
      }
      // Native input progress can mark an input accepted before the steer call
      // returns. That record still learns which turn took it; nothing else changes.
      if (control.outcome === "accepted" && receipt.outcome === "accepted" && receipt.sourceMessageId && !control.sourceMessageId) {
        const message = { ...old, version: old.version + 1, blocks: old.blocks.map((block) => block.type === "steering" ? { ...block, sourceMessageId: receipt.sourceMessageId } : block) };
        await this.saveMessage(message);
        return { message, event: await this.append(message.conversationId, "message.updated", message) };
      }
      // A late timeout or duplicate caller may not downgrade a definitive receipt.
      if (control.outcome === "accepted" || control.outcome === "rejected") return { message: old };
      // A definite rejection proves a retired input never entered the CLI.
      const retired = (block: Extract<Block, { type: "steering" }>) => receipt.outcome === "rejected" && block.nativeInput?.reason === "engine_exit";
      const message = { ...old, version: old.version + 1, blocks: old.blocks.map((block) => block.type !== "steering" ? block : retired(block) ? (({ nativeInput: _retired, ...rest }) => ({ ...rest, ...receipt }))(block) : { ...block, ...receipt }) };
      await this.saveMessage(message);
      return { message, event: await this.append(message.conversationId, "message.updated", message) };
    });
    if (update.event) this.emit(update.event);
    if ("queueEvent" in update && update.queueEvent) this.emit(update.queueEvent);
    return update.message;
  }
  /** Human sends and forwards share discussion addressing. A no-reply share
   * has no recipients; it never creates a parallel scheduler bypass. Replays
   * are returned before this guard, even if a run started after delivery. */
  private async requireDiscussionAddressing(conv: Conversation, mentions: string[], mode?: GroupDiscussionPolicy["mode"]): Promise<void> {
    if (conv.type !== "group" || !mentions.length) return;
    if (await this.db.get("SELECT 1 FROM group_discussions WHERE conversation_id=? AND status IN ('running','pausing','paused','ending')", [conv.id])) throw new HubError("group_discussion_active", 409);
    const policyMode = mode ?? (await this.groupPolicyInTransaction(conv.parentId ? await this.conversationRow(conv.parentId) : conv)).mode;
    if (automaticGroupDiscussion(policyMode) && new Set(mentions).size > 1) throw new HubError("group_discussion_start_required", 409);
  }
  // The file layer links immutable bytes while this transaction holds authorization
  // and the source snapshot stable. It removes any new links on rollback.
  async forwardMessage(userId: string, input: Extract<ClientFrame, { type: "message.forward" }>, copy: (file: AttachmentRow, id: string) => Promise<void>, validate?: TransactionGuard): Promise<{ message: Message; duplicate: boolean }> {
    const result = await this.db.transaction(async () => {
      await validate?.();
      await this.requireMember(userId, input.conversationId);
      const old = await this.db.get<MessageRow>("SELECT * FROM messages WHERE author_id=? AND client_msg_id=?", [userId, input.clientMsgId]);
      if (old) {
        const message = this.decodeMessage(old);
        if (message.conversationId !== input.conversationId || message.forwardedFrom?.crossHost || message.forwardedFrom?.messageId !== input.sourceMessageId || JSON.stringify(message.mentions ?? []) !== JSON.stringify([...new Set(input.mentions ?? [])])) throw new HubError("idempotency_conflict", 409);
        return { message, duplicate: true };
      }
      const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=? AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?)", [input.sourceMessageId, userId]);
      if (!row) throw new HubError("message_not_found", 404);
      await this.requireMember(userId, row.conversation_id);
      const original = this.decodeMessage(row);
      if (!["complete", "error"].includes(original.status)) throw new HubError("message_not_ready", 409);
      await this.requireHistoryUnfencedInTransaction(input.conversationId);
      const conv = await this.conversationRow(input.conversationId), source = await this.conversationRow(original.conversationId);
      if (conv.archived || conv.parentId && (await this.conversationRow(conv.parentId)).archived) throw new HubError("conversation_archived", 409);
      const mentions = [...new Set(input.mentions ?? [])];
      for (const bot of mentions) if (!conv.botIds.includes(bot)) throw new HubError("mention_forbidden", 403);
      await this.requireDiscussionAddressing(conv, mentions);
      const remapped = new Map<string, string>();
      const attachmentIds = new Set(messageAttachmentIds(original.blocks));
      if (original.linkPreview?.imageAttachmentId) attachmentIds.add(original.linkPreview.imageAttachmentId);
      for (const sourceId of attachmentIds) {
        // Retirement revokes reuse immediately, even if physical purge must retry.
        const file = await this.db.get<AttachmentRow>("SELECT * FROM attachments a WHERE id=? AND conversation_id=? AND complete=1 AND NOT EXISTS(SELECT 1 FROM retired_attachments r WHERE r.attachment_id=a.id)", [sourceId, source.id]);
        if (!file) throw new HubError("attachment_not_found", 404);
        const id = newId("att"); await copy(file, id);
        await this.db.run("INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,1,?)", [id, conv.id, userId, file.sha256, file.size, file.mime, file.name, `${id}.blob`, Date.now()]);
        await this.db.run("INSERT OR IGNORE INTO attachment_recording(attachment_id, recording) SELECT ?, recording FROM attachment_recording WHERE attachment_id=?", [id, sourceId]);
        remapped.set(sourceId, id);
      }
      const author = original.authorType === "bot" ? await this.db.get<{ name: string }>("SELECT name FROM bots WHERE id=?", [original.authorId]) : await this.db.get<{ name: string }>("SELECT name FROM users WHERE id=?", [original.authorId]);
      const originalAuthor = original.botSource ? `${original.botSource.botName} · ${original.botSource.hostName}` : author?.name ?? original.authorId;
      const title = source.parentId ? `${(await this.conversationRow(source.parentId)).title} / ${source.title}` : source.title;
      const message: Message = { id: newId("msg"), conversationId: conv.id, authorId: userId, authorType: "user", blocks: forwardedBlocks(original.blocks, remapped), status: "complete", version: 1, clientMsgId: input.clientMsgId, ...(mentions.length ? { mentions } : {}), ...(conv.type === "group" ? { groupRecipientKeys: mentions.map(botId => `local:${botId}`) } : {}), createdAt: await this.nextMessageCreatedAtInTransaction(conv.id), forwardedFrom: { messageId: original.id, conversationId: source.id, conversationTitle: title, authorName: originalAuthor.slice(0, 256), createdAt: original.createdAt } };
      if (original.previewUrl !== undefined) message.previewUrl = original.previewUrl;
      if (original.previewStyle) message.previewStyle = original.previewStyle;
      if (original.linkPreview) message.linkPreview = { ...original.linkPreview, ...(original.linkPreview.imageAttachmentId ? { imageAttachmentId: remapped.get(original.linkPreview.imageAttachmentId)! } : {}) };
      await this.saveMessage(message);
      for (const bot of mentions) await this.db.run("INSERT INTO deliveries(message_id,bot_id,queue_position) SELECT ?,?,COALESCE(MAX(queue_position),0)+1 FROM deliveries WHERE bot_id=?", [message.id, bot, bot]);
      return { message, duplicate: false, event: await this.append(conv.id, "message.created", message) };
    });
    if (result.event) this.emit(result.event);
    return { message: result.message, duplicate: result.duplicate };
  }
  async requireCrossHostForwardActive(userId: string, conversationId: string, clientMsgId: string): Promise<void> {
    if (await this.db.get("SELECT 1 FROM cancelled_cross_host_forwards WHERE owner_id=? AND conversation_id=? AND client_msg_id=?",
      [userId, conversationId, clientMsgId])) throw new HubError("forward_cancelled", 409);
  }

  /** Accept a user-forwarded message originating from another Host. The target Hub
   * cannot independently verify the source Host metadata, so the message is strictly
   * stored as authored by the authenticated local user with `forwardedFrom.crossHost = true`
   * and every referenced attachment must already be uploaded by that user into the target chat. */
  async forwardCrossHostMessage(
    userId: string,
    conversationId: string,
    rawInput: CrossHostForwardInput | unknown,
    verifyBlob: (file: AttachmentRow) => Promise<void>,
    validate?: TransactionGuard,
  ): Promise<{ message: Message; duplicate: boolean }> {
    const input = crossHostForwardInputSchema.parse(rawInput);
    const blockIdentity = new Map<string, string>();
    for (const id of messageAttachmentIds(input.blocks)) blockIdentity.set(id, id);
    const sanitized = forwardedBlocks(input.blocks, blockIdentity);
    if (!sanitized.length) throw new HubError("empty_forward", 400);
    const requestedPreview = input.previewUrl === null ? undefined : input.linkPreview;
    const proposedUrl = input.previewUrl ?? requestedPreview?.url;
    const previewUrl = input.previewUrl === null ? null : proposedUrl ? normalizedLink(proposedUrl) : undefined;
    const previewStyle = previewUrl ? input.previewStyle : undefined;
    const linkPreview = requestedPreview && previewUrl ? { ...requestedPreview, url: previewUrl } : undefined;
    const attachmentIds = new Set(messageAttachmentIds(sanitized));
    if (linkPreview?.imageAttachmentId) attachmentIds.add(linkPreview.imageAttachmentId);
    if (attachmentIds.size > MESSAGE_ATTACHMENT_LIMIT) throw new HubError("too_many_attachments", 400);
    const mentions = [...new Set(input.mentions ?? [])];
    const normalizedFrom = {
      messageId: input.forwardedFrom.messageId,
      conversationId: input.forwardedFrom.conversationId,
      conversationTitle: input.forwardedFrom.conversationTitle,
      authorName: input.forwardedFrom.authorName.slice(0, 256),
      createdAt: input.forwardedFrom.createdAt,
      ...(input.forwardedFrom.sourceHostName ? { sourceHostName: input.forwardedFrom.sourceHostName } : {}),
      ...(input.forwardedFrom.sourceHostId ? { sourceHostId: input.forwardedFrom.sourceHostId } : {}),
      crossHost: true as const,
    };
    const compareShape = (blocks: readonly Block[]) => blocks.map((block) =>
      block.type === "file"
        ? { type: "file", attachmentId: block.attachmentId }
        : block.type === "audio"
          ? { type: "audio", attachmentId: block.attachmentId, name: block.name ?? null }
          : block,
    );
    const origin = (from: Message["forwardedFrom"]) => [from?.messageId, from?.conversationId, from?.sourceHostId, from?.createdAt];
    // Persist the submission shape with the message. The preview worker may
    // later enrich the message, and source display names can change on retry.
    const requestHash = createHash("sha256").update(JSON.stringify([
      conversationId, origin(normalizedFrom), mentions, compareShape(sanitized), previewUrl, previewStyle, linkPreview,
      requestedPreview && normalizedLink(requestedPreview.url),
    ])).digest("hex");
    const result = await this.db.transaction(async () => {
      await validate?.();
      await this.requireMember(userId, conversationId);
      const old = await this.db.get<MessageRow>("SELECT * FROM messages WHERE author_id=? AND client_msg_id=?", [userId, input.clientMsgId]);
      if (old) {
        const existing = this.decodeMessage(old);
        const receipt = await this.db.get<{ request_sha256: string }>(
          "SELECT request_sha256 FROM cross_host_forward_receipts WHERE message_id=?", [existing.id],
        );
        const sameRequest = receipt ? receipt.request_sha256 === requestHash
          : existing.conversationId === conversationId
            && JSON.stringify(origin(existing.forwardedFrom)) === JSON.stringify(origin(normalizedFrom))
            && JSON.stringify(existing.mentions ?? []) === JSON.stringify(mentions)
            && JSON.stringify(compareShape(existing.blocks)) === JSON.stringify(compareShape(sanitized))
            && existing.previewUrl === previewUrl && existing.previewStyle === previewStyle
            && (!linkPreview || JSON.stringify(existing.linkPreview) === JSON.stringify(linkPreview));
        if (existing.forwardedFrom?.crossHost !== true || !sameRequest) throw new HubError("idempotency_conflict", 409);
        return { message: existing, duplicate: true };
      }
      if (previewUrl) {
        const containsUrl = (text?: string) => !!text && extractLinks(text).includes(previewUrl);
        const cardContainsUrl = (elements: readonly CardElement[]): boolean => elements.some((element) => (
          normalizedLink(element.url ?? "") === previewUrl || containsUrl(element.text) || !!element.children && cardContainsUrl(element.children)
        ));
        if (!sanitized.some((block) => block.type === "text" ? containsUrl(block.text)
          : block.type === "card" && (containsUrl(block.title) || containsUrl(block.summary) || cardContainsUrl(block.elements)))) {
          throw new HubError("preview_url_not_in_message");
        }
        if (requestedPreview && normalizedLink(requestedPreview.url) !== previewUrl) {
          throw new HubError("link_preview_url_mismatch");
        }
      }
      await this.requireCrossHostForwardActive(userId, conversationId, input.clientMsgId);
      await this.requireHistoryUnfencedInTransaction(conversationId);
      const conv = await this.conversationRow(conversationId);
      if (conv.archived || conv.parentId && (await this.conversationRow(conv.parentId)).archived) throw new HubError("conversation_archived", 409);
      for (const bot of mentions) if (!conv.botIds.includes(bot)) throw new HubError("mention_forbidden", 403);
      await this.requireDiscussionAddressing(conv, mentions);
      const verified = new Map<string, AttachmentRow & { recording: number | null }>();
      for (const id of attachmentIds) {
        const file = await this.db.get<AttachmentRow & { recording: number | null }>(
          `SELECT a.*, ar.recording AS recording FROM attachments a
           LEFT JOIN attachment_recording ar ON ar.attachment_id=a.id
           WHERE a.id=? AND a.conversation_id=? AND a.owner_id=? AND a.complete=1
           AND NOT EXISTS(SELECT 1 FROM cross_host_forward_uploads fu WHERE fu.attachment_id=a.id AND fu.client_msg_id<>?)
           AND NOT EXISTS(SELECT 1 FROM retired_attachments r WHERE r.attachment_id=a.id)`,
          [id, conv.id, userId, input.clientMsgId],
        );
        if (!file) throw new HubError("attachment_not_found", 404);
        await verifyBlob(file);
        verified.set(id, file);
      }
      const finalBlocks: Block[] = sanitized.map((block): Block => {
        if (block.type === "file") {
          const row = verified.get(block.attachmentId)!;
          return { ...block, name: row.name, size: row.size, mime: row.mime };
        }
        if (block.type === "audio") {
          const row = verified.get(block.attachmentId)!;
          const recording = row.recording === 1 ? true : row.recording === 0 ? false : block.recording;
          return {
            type: "audio",
            attachmentId: block.attachmentId,
            ...(block.name !== undefined ? { name: block.name } : {}),
            ...(recording !== undefined && /^audio\//i.test(row.mime) ? { recording } : {}),
          };
        }
        return block;
      });
      const message: Message = {
        id: newId("msg"),
        conversationId: conv.id,
        authorId: userId,
        authorType: "user",
        blocks: finalBlocks,
        status: "complete",
        version: 1,
        clientMsgId: input.clientMsgId,
        ...(mentions.length ? { mentions } : {}),
        ...(conv.type === "group" ? { groupRecipientKeys: mentions.map(botId => `local:${botId}`) } : {}),
        createdAt: await this.nextMessageCreatedAtInTransaction(conv.id),
        forwardedFrom: normalizedFrom,
      };
      if (previewUrl !== undefined) message.previewUrl = previewUrl;
      if (previewStyle) message.previewStyle = previewStyle;
      if (linkPreview) message.linkPreview = linkPreview;
      await this.saveMessage(message);
      await this.db.run("INSERT INTO cross_host_forward_receipts VALUES(?,?)", [message.id, requestHash]);
      for (const bot of mentions) await this.db.run("INSERT INTO deliveries(message_id,bot_id,queue_position) SELECT ?,?,COALESCE(MAX(queue_position),0)+1 FROM deliveries WHERE bot_id=?", [message.id, bot, bot]);
      return { message, duplicate: false, event: await this.append(conv.id, "message.created", message) };
    });
    if (result.event) this.emit(result.event);
    return { message: result.message, duplicate: result.duplicate };
  }
  pendingLinkPreviews(): Promise<Message[]> {
    return this.db.serial(async () => (await this.db.all<MessageRow>("SELECT m.* FROM messages m WHERE author_type='user' AND status IN ('complete','error') AND preview_url IS NOT NULL AND preview_url!='' AND link_preview_json IS NULL AND EXISTS(SELECT 1 FROM conversation_members c WHERE c.conversation_id=m.conversation_id AND c.member_type='user' AND c.member_id=m.author_id) ORDER BY created_at,rowid LIMIT 4")).map((row) => this.decodeMessage(row)));
  }
  async setLinkPreview(id: string, input: LinkPreview): Promise<void> {
    const preview = linkPreviewSchema.parse(input);
    const event = await this.db.transaction(async () => {
      const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [id]);
      if (!row || row.author_type !== "user" || !["complete", "error"].includes(row.status) || row.link_preview_json || row.preview_url !== preview.url) return;
      const message = { ...this.decodeMessage(row), linkPreview: preview, version: row.version + 1 };
      await this.saveMessage(message); return this.append(message.conversationId, "message.updated", message);
    });
    if (event) this.emit(event);
  }
  private isForegroundNativeRunBlocks(blocks: Block[]): boolean {
    return blocks.some((block) => block.type === "card"
      && Boolean(nativeRun(block))
      && block.extra?.scopedRun === undefined
      && !answerFollowup(block));
  }
  private stripInteractiveCardButtons(elements: CardElement[]): CardElement[] {
    const out: CardElement[] = [];
    for (const el of elements) {
      if (el.type === "button" || el.actionId) continue;
      if (el.children) {
        const children = this.stripInteractiveCardButtons(el.children);
        if (el.type === "buttonGroup" && children.length === 0) continue;
        out.push({ ...el, children });
      } else {
        out.push(el);
      }
    }
    return out;
  }
  private sealedForegroundRunMessage(old: Message, now: number): Message | undefined {
    if (old.authorType !== "bot" || old.status === "deleted") return undefined;
    if (!this.isForegroundNativeRunBlocks(old.blocks)) return undefined;
    const needsSeal = ["pending", "streaming"].includes(old.status)
      || old.blocks.some((block) => block.type === "card" && block.extra?.scopedRun === undefined && Boolean(nativeRun(block)) && isRunActive(nativeRun(block)!.phase));
    if (!needsSeal) return undefined;
    const blocks = old.blocks.map((block): Block => {
      if (block.type !== "card" || block.extra?.scopedRun !== undefined) return block;
      const run = nativeRun(block);
      if (!run) return block;
      const nextRev = run.revision + 1;
      const plan = runPlanPreview(block, run);
      return {
        ...block,
        elements: this.stripInteractiveCardButtons(block.elements),
        extra: {
          ...block.extra,
          ...(plan ? { nativeRunPlan: { ...plan, items: plan.items.map((item) => ({ ...item })), revision: nextRev } } : {}),
          nativeRun: {
            ...JSON.parse(JSON.stringify(run)),
            phase: "done",
            revision: nextRev,
            updatedAt: now,
            endedAt: run.endedAt ?? now,
          },
        },
      };
    });
    return {
      ...old,
      status: "complete",
      version: old.version + 1,
      blocks,
    };
  }
  private parseNativeRunSegmentAnchor(raw: unknown): {
    afterMessageId?: string;
    afterActionId?: string;
    afterClientMsg?: { userId: string; requestId: string };
  } | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const rec = raw as Record<string, unknown>;
    const afterMessageId = typeof rec.afterMessageId === "string" && rec.afterMessageId ? rec.afterMessageId : undefined;
    const afterActionId = typeof rec.afterActionId === "string" && rec.afterActionId ? rec.afterActionId : undefined;
    const acm = rec.afterClientMsg && typeof rec.afterClientMsg === "object" && !Array.isArray(rec.afterClientMsg)
      ? rec.afterClientMsg as Record<string, unknown>
      : undefined;
    const afterClientMsg = acm && typeof acm.userId === "string" && acm.userId && typeof acm.requestId === "string" && acm.requestId
      ? { userId: acm.userId, requestId: acm.requestId }
      : undefined;
    if (!afterMessageId && !afterActionId && !afterClientMsg) return undefined;
    return {
      ...(afterMessageId ? { afterMessageId } : {}),
      ...(afterActionId ? { afterActionId } : {}),
      ...(afterClientMsg ? { afterClientMsg } : {}),
    };
  }
  private extractNativeRunSegment(blocks: Block[]): {
    index: number;
    fileMessageIds?: string[];
    afterMessageId?: string;
    afterActionId?: string;
    afterClientMsg?: { userId: string; requestId: string };
    priorAnchors?: Array<{
      afterMessageId?: string;
      afterActionId?: string;
      afterClientMsg?: { userId: string; requestId: string };
    }>;
  } | undefined {
    for (const block of blocks) {
      if (block.type !== "card" || block.extra?.scopedRun !== undefined) continue;
      const raw = block.extra?.nativeRunSegment;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      if (typeof rec.index !== "number" || !Number.isInteger(rec.index) || rec.index < 0) continue;
      const own = this.parseNativeRunSegmentAnchor(rec);
      const priorAnchors = Array.isArray(rec.priorAnchors)
        ? rec.priorAnchors.map((item) => this.parseNativeRunSegmentAnchor(item)).filter((item): item is NonNullable<typeof item> => Boolean(item))
        : undefined;
      return {
        index: rec.index,
        ...(Array.isArray(rec.fileMessageIds)
          ? { fileMessageIds: rec.fileMessageIds.filter((id): id is string => typeof id === "string") } : {}),
        ...(own ?? {}),
        ...(priorAnchors && priorAnchors.length > 0 ? { priorAnchors } : {}),
      };
    }
    return undefined;
  }
  private extractNativeRunSegmentIndex(blocks: Block[]): number | undefined {
    return this.extractNativeRunSegment(blocks)?.index;
  }
  private async resolveSegmentAnchorCreatedAtInTransaction(
    conversationId: string,
    anchor: {
      afterMessageId?: string;
      afterActionId?: string;
      afterClientMsg?: { userId: string; requestId: string };
    },
  ): Promise<number | undefined> {
    if (anchor.afterMessageId) {
      const row = await this.db.get<{ created_at: number }>(
        "SELECT created_at FROM messages WHERE id=? AND conversation_id=?",
        [anchor.afterMessageId, conversationId],
      );
      if (row) return row.created_at;
    }
    if (anchor.afterActionId) {
      const row = await this.db.get<{ created_at: number }>(
        "SELECT created_at FROM action_deliveries WHERE id=? AND conversation_id=?",
        [anchor.afterActionId, conversationId],
      );
      if (row) return row.created_at;
    }
    if (anchor.afterClientMsg) {
      const row = await this.db.get<{ created_at: number }>(
        "SELECT created_at FROM messages WHERE conversation_id=? AND author_id=? AND client_msg_id=?",
        [conversationId, anchor.afterClientMsg.userId, anchor.afterClientMsg.requestId],
      );
      if (row) return row.created_at;
    }
    return undefined;
  }
  /** Resolve createdAt for a newly created bot message. Continuation cards
   * carrying adoption anchors stay placed strictly after their own anchor AND
   * every predecessor segment's adoption anchor (even if an earlier segment's
   * card publish failed and is still retrying), while reserving integer slots
   * for any unlanded predecessor segments so retried cards always slot in exact
   * engine adoption order (`0 -> 1 -> 2`). */
  private async resolveBotMessageCreatedAtInTransaction(
    botId: string,
    conversationId: string,
    replyTo: string | undefined,
    segment: ReturnType<HubStore["extractNativeRunSegment"]>,
  ): Promise<number> {
    const ownAnchor = segment && (segment.afterMessageId || segment.afterActionId || segment.afterClientMsg)
      ? {
          ...(segment.afterMessageId ? { afterMessageId: segment.afterMessageId } : {}),
          ...(segment.afterActionId ? { afterActionId: segment.afterActionId } : {}),
          ...(segment.afterClientMsg ? { afterClientMsg: segment.afterClientMsg } : {}),
        }
      : undefined;
    const allAnchors = [
      ...(segment?.priorAnchors ?? []),
      ...(ownAnchor ? [ownAnchor] : []),
    ];
    if (!segment || allAnchors.length === 0) {
      return await this.nextMessageCreatedAtInTransaction(conversationId);
    }
    let effectiveAnchorAt: number | undefined;
    for (const anchor of allAnchors) {
      const at = await this.resolveSegmentAnchorCreatedAtInTransaction(conversationId, anchor);
      if (at !== undefined) {
        effectiveAnchorAt = effectiveAnchorAt === undefined ? at : Math.max(effectiveAnchorAt, at);
      }
    }
    if (effectiveAnchorAt === undefined) {
      return await this.nextMessageCreatedAtInTransaction(conversationId);
    }
    // A later segment must never be placed earlier than an already-published
    // predecessor segment of the same turn, and must leave room for any
    // unlanded predecessor segments (e.g. a 503-retrying earlier continuation).
    let maxLandedPriorIndex = 0;
    if (replyTo && segment.index > 0) {
      const sameTurnRows = await this.db.all<MessageRow>(
        "SELECT * FROM messages WHERE conversation_id=? AND reply_to=? AND author_id=? AND author_type='bot' AND status!='deleted' ORDER BY created_at,id",
        [conversationId, replyTo, botId],
      );
      for (const row of sameTurnRows) {
        const rowIndex = this.extractNativeRunSegmentIndex(this.decodeMessage(row).blocks);
        if (rowIndex !== undefined && rowIndex < segment.index) {
          effectiveAnchorAt = Math.max(effectiveAnchorAt, row.created_at);
          maxLandedPriorIndex = Math.max(maxLandedPriorIndex, rowIndex);
        }
      }
    }
    const missingBefore = Math.max(0, segment.index - 1 - maxLandedPriorIndex);
    const laterRows = await this.db.all<MessageRow>(
      "SELECT * FROM messages WHERE conversation_id=? AND created_at>=? AND status!='deleted' ORDER BY created_at,id",
      [conversationId, effectiveAnchorAt],
    );
    let nextBoundaryAt: number | undefined;
    let floorAt = effectiveAnchorAt;
    for (const row of laterRows) {
      const sameTurnBot = Boolean(replyTo && row.author_type === "bot" && row.author_id === botId && row.reply_to === replyTo);
      if (row.created_at === effectiveAnchorAt) {
        if (sameTurnBot) {
          const rowIndex = this.extractNativeRunSegmentIndex(this.decodeMessage(row).blocks);
          if (rowIndex !== undefined && rowIndex > segment.index) {
            nextBoundaryAt = row.created_at;
            break;
          }
        }
        continue;
      }
      if (sameTurnBot) {
        const rowIndex = this.extractNativeRunSegmentIndex(this.decodeMessage(row).blocks);
        if (rowIndex !== undefined && rowIndex <= segment.index) {
          if (nextBoundaryAt === undefined) floorAt = Math.max(floorAt, row.created_at);
          continue;
        }
        if (rowIndex !== undefined && rowIndex > segment.index) {
          nextBoundaryAt = row.created_at;
          break;
        }
        if (rowIndex === undefined) {
          if (nextBoundaryAt === undefined) floorAt = Math.max(floorAt, row.created_at);
          continue;
        }
      }
      nextBoundaryAt = row.created_at;
      break;
    }
    const nextAction = await this.db.get<{ created_at: number }>(
      "SELECT created_at FROM action_deliveries WHERE conversation_id=? AND created_at>? ORDER BY created_at, rowid LIMIT 1",
      [conversationId, floorAt],
    );
    if (nextAction && (nextBoundaryAt === undefined || nextAction.created_at < nextBoundaryAt)) {
      nextBoundaryAt = nextAction.created_at;
    }
    const minSlot = floorAt + 1 + missingBefore;
    if (nextBoundaryAt === undefined) {
      const base = await this.nextMessageCreatedAtInTransaction(conversationId);
      return Math.max(base, minSlot);
    }
    // Prefer a strictly intermediate integer when space exists. When adjacent
    // timestamps have zero free milliseconds (e.g. a subsequent steer arrived
    // 1 ms after the predecessor segment, or a higher segment already shares
    // floorAt), anchor at floorAt itself: continuation message IDs use
    // monotonic `msg_z<index>_<hex>` ordering (> normal `msg_<hex>` and
    // increasing by segment index), and Hub snapshot/listMessages/botMessages
    // and App compareMessages all sort by `(created_at, id)`, preserving exact
    // adoption order with zero future clock drift.
    if (minSlot < nextBoundaryAt) return minSlot;
    if (floorAt + 1 < nextBoundaryAt) return nextBoundaryAt - 1;
    return floorAt;
  }
  /** Atomically settle earlier foreground streaming run cards for the same turn
   * inside the caller's SQLite write transaction so a transient seal patch
   * failure can never leave a superseded segment stuck in streaming/running.
   * Strictly predecessor-only: a late retry of an older segment never seals a
   * newer still-streaming segment. */
  private async settleSupersededForegroundRunsInTransaction(
    botId: string,
    conversationId: string,
    replyTo: string,
    excludeMessageId: string | undefined,
    incomingIndex: number | undefined,
    incomingSettled: boolean,
  ): Promise<HubEvent[]> {
    if (incomingIndex === undefined) return [];
    const rows = await this.db.all<MessageRow>(
      "SELECT * FROM messages WHERE conversation_id=? AND reply_to=? AND author_id=? AND author_type='bot' AND status!='deleted' ORDER BY created_at,id",
      [conversationId, replyTo, botId],
    );
    const now = Date.now();
    const settledEvents: HubEvent[] = [];
    for (const row of rows) {
      if (excludeMessageId && row.id === excludeMessageId) continue;
      const prior = this.decodeMessage(row);
      const priorIndex = this.extractNativeRunSegmentIndex(prior.blocks);
      if (priorIndex === undefined || priorIndex > incomingIndex) continue;
      if (priorIndex === incomingIndex && !incomingSettled) continue;
      const sealed = this.sealedForegroundRunMessage(prior, now);
      if (!sealed) continue;
      await this.saveMessage(sealed, { autoSealed: true });
      settledEvents.push(await this.append(conversationId, "message.updated", sealed));
    }
    return settledEvents;
  }
  async publishBotMessage(botId: string, input: BotPublishInput, validatePublication?: (blocks: Block[], previous: Block[]) => void): Promise<Message> {
    const result = await this.db.transaction(() => this.publishBotMessageInTransaction(botId, input, validatePublication));
    for (const event of result.settledEvents ?? []) this.emit(event);
    if (result.event) this.emit(result.event);
    return result.message;
  }
  /** Caller holds db.transaction and passes the returned event to emitCommitted after commit. */
  async publishBotMessageInTransaction(botId: string, input: BotPublishInput, validatePublication?: (blocks: Block[], previous: Block[]) => void): Promise<{ message: Message; event?: HubEvent; settledEvents?: HubEvent[] }> {
    await this.requireBot(botId, input.conversationId);
    const row = input.id ? await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [input.id]) : undefined;
    if (row && (row.author_id !== botId || row.author_type !== "bot" || row.conversation_id !== input.conversationId)) throw new HubError("message_forbidden", 403);
    const old = row ? this.decodeMessage(row) : undefined;
    // Sealing spent one version locally. Only the Bot's terminal frame for
    // that exact version may advance it once. Saving the frame clears the
    // marker in the same transaction, including on deletion.
    const supersedeAutoSeal = Boolean(old && !input.runPlanRefresh
      && (input.status === "complete" || input.status === "deleted")
      && input.version === old.version && row?.auto_sealed_version === old.version);
    if (old && !supersedeAutoSeal && input.version !== undefined && input.version <= old.version) return { message: old };
    if (input.runPlanRefresh) {
      const before = old?.blocks.length === 1 ? old.blocks[0] : undefined;
      const after = input.blocks.length === 1 ? input.blocks[0] : undefined;
      const prior = before?.type === "card" ? nativeRun(before) : undefined;
      const next = after?.type === "card" ? nativeRun(after) : undefined;
      const previousActivity = old && runPlanActivity(old);
      if (old?.status !== "complete" || input.status !== "complete" || before?.type !== "card" || after?.type !== "card"
        || before.extra?.scopedRun !== undefined || after.extra?.scopedRun !== undefined
        || prior?.phase !== "done" || next?.phase !== "done" || prior.id !== next.id
        || prior.startedAt !== next.startedAt || prior.endedAt !== next.endedAt
        || next.revision < prior.revision || (next.revision === prior.revision && !previousActivity)) {
        throw new HubError("run_plan_refresh_conflict", 409);
      }
      const { contentSeq, contentAt } = previousActivity ?? await this.previousPlanCardActivity(old);
      const changes = runChangesSummarySchema.safeParse(after.extra?.runChanges);
      const extra = {
        ...before.extra,
        nativeRun: next,
        nativeRunPlan: runPlanPreview(after, next),
        scopedJournal: scopedJournal(after, next),
        runChanges: changes.success && changes.data.runId === next.id && changes.data.revision === next.revision ? changes.data : undefined,
        [RUN_PLAN_ACTIVITY]: { messageId: old.id, runId: next.id, revision: next.revision, contentSeq, contentAt },
      };
      const message = messageSchema.parse({
        ...old, blocks: [{ ...before, extra: Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined)) }],
        version: input.version ?? old.version + 1,
      });
      await this.saveMessage(message);
      return { message, event: await this.append(input.conversationId, "message.updated", message, false) };
    }
    const replyTo = input.replyTo ?? old?.replyTo;
    if (replyTo && await this.db.get("SELECT 1 FROM deliveries WHERE message_id=? AND bot_id=? AND status='failed'", [replyTo, botId])) {
      if (old) return { message: old };
      throw new HubError("delivery_already_failed", 409);
    }
    const incomingSegment = this.extractNativeRunSegment(input.blocks);
    const actionIds = [incomingSegment, ...(incomingSegment?.priorAnchors ?? [])]
      .flatMap(anchor => anchor?.afterActionId ? [anchor.afterActionId] : []);
    // Resolve private ordering anchors to the public message IDs of confirmation
    // cards on this exact turn. Only Gateway continuation segments carry anchors.
    const terminalRun = input.status === "complete" && input.blocks.some(block => block.type === "card" &&
      nativeRun(block)?.phase === "done" && nativeRun(block)?.endedAt !== undefined);
    const confirmedBy = terminalRun && replyTo && actionIds.length ? (await this.db.all<{ id: string; blocks_json: string }>(`
      SELECT DISTINCT m.id,m.blocks_json FROM action_deliveries a JOIN messages m
        ON m.id=json_extract(a.params_json,'$.messageId')
      WHERE a.id IN (SELECT value FROM json_each(?)) AND a.bot_id=? AND a.conversation_id=?
        AND m.author_type='bot' AND m.author_id=a.bot_id AND m.conversation_id=a.conversation_id AND m.reply_to=?
        AND json_extract(a.params_json,'$.value.cctb_lark') IN ('ask_user_question','choice')
    `, [JSON.stringify(actionIds), botId, input.conversationId, replyTo]))
      .filter(row => (JSON.parse(row.blocks_json) as Block[]).some(block => block.type === "card" && isTeamworkConfirmationCard(block)))
      .map(row => row.id) : [];
    if (terminalRun && replyTo && !confirmedBy.length) {
      // A queued answer turn replies to the card itself. A terminal native run
      // published by the worker is stronger evidence than a local auto-seal.
      const parent = await this.db.get<{ blocks_json: string }>(
        "SELECT blocks_json FROM messages WHERE id=? AND conversation_id=? AND author_type='bot' AND author_id=? AND status='complete'",
        [replyTo, input.conversationId, botId],
      );
      if (parent && (JSON.parse(parent.blocks_json) as Block[]).some(block => block.type === "card" && isTeamworkConfirmationCard(block))) {
        confirmedBy.push(replyTo);
      }
    }
    // The file and the run are separate publications. Only accept delivery
    // receipts for completed attachments from this exact Bot, chat and input.
    const fileMessageIds: string[] = [];
    if (replyTo && confirmedBy.length && incomingSegment?.fileMessageIds?.length) {
      const rows = await this.db.all<{ id: string; blocks_json: string }>(`
        SELECT id,blocks_json FROM messages WHERE id IN (SELECT value FROM json_each(?))
          AND conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status='complete'
      `, [JSON.stringify(incomingSegment.fileMessageIds), input.conversationId, botId, replyTo]);
      const files = new Set(rows.filter(row => messageAttachmentIds(JSON.parse(row.blocks_json)).size).map(row => row.id));
      for (const id of new Set(incomingSegment.fileMessageIds)) {
        if (!files.has(id)) throw new HubError("invalid_run_attachment", 409);
        fileMessageIds.push(id);
      }
    }
    const wasConfirmation = old?.blocks.some(block => block.type === "card" && isTeamworkConfirmationCard(block));
    const createdAt = old?.createdAt ?? await this.resolveBotMessageCreatedAtInTransaction(botId, input.conversationId, replyTo, incomingSegment);
    const messageId = input.id ?? (incomingSegment && incomingSegment.index > 0
      ? newId(`msg_z${String(incomingSegment.index).padStart(6, "0")}`)
      : newId("msg"));
    const message = messageSchema.parse({ id: messageId, conversationId: input.conversationId, authorId: botId, authorType: "bot", blocks: input.status === "deleted" ? [] : await this.antigravityGoalBlocks(botId, input.conversationId, replyTo, input.blocks.map(block => {
      if (block.type !== "card") return block;
      const hasPlanActivity = block.extra?.[RUN_PLAN_ACTIVITY] !== undefined;
      const seg = block.extra?.nativeRunSegment;
      const hasSegAnchor = Boolean(seg && typeof seg === "object" && !Array.isArray(seg) && ("afterMessageId" in seg || "afterActionId" in seg || "afterClientMsg" in seg || "priorAnchors" in seg || "fileMessageIds" in seg));
      const confirmation = wasConfirmation || isTeamworkConfirmationCard(block);
      const hasConfirmationProof = block.extra?.teamworkConfirmedBy !== undefined;
      if (!hasPlanActivity && !hasSegAnchor && !confirmation && !hasConfirmationProof && !confirmedBy.length) return block;
      const extra = { ...block.extra };
      delete extra.teamworkConfirmedBy;
      if (confirmation) extra.teamworkConfirmation = true;
      if (confirmedBy.length && nativeRun(block)?.phase === "done") extra.teamworkConfirmedBy = confirmedBy;
      if (hasPlanActivity) delete extra[RUN_PLAN_ACTIVITY];
      if (hasSegAnchor) {
        if (incomingSegment) extra.nativeRunSegment = {
          index: incomingSegment.index,
          ...(fileMessageIds.length && nativeRun(block)?.phase === "done" ? { fileMessageIds } : {}),
        };
        else delete extra.nativeRunSegment;
      }
      return { ...block, extra };
    })), status: input.status ?? "complete", version: supersedeAutoSeal ? old!.version + 1 : (input.version ?? ((old?.version ?? 0) + 1)), ...(replyTo ? { replyTo } : {}), createdAt });
    validatePublication?.(message.blocks, old?.blocks ?? []);
    const incomingSettled = message.status === "complete" || message.status === "error";
    const settledEvents = replyTo && this.isForegroundNativeRunBlocks(message.blocks) && (!old || incomingSettled)
      ? await this.settleSupersededForegroundRunsInTransaction(botId, input.conversationId, replyTo, message.id, incomingSegment?.index, incomingSettled)
      : undefined;
    await this.saveMessage(message);
    return {
      message,
      event: await this.append(input.conversationId, old ? "message.updated" : "message.created", message),
      ...(settledEvents?.length ? { settledEvents } : {}),
    };
  }
  private async previousPlanCardActivity(message: Message): Promise<{ contentSeq: number; contentAt: number }> {
    const { seq } = (await this.db.get<{ seq: number }>(replayHeadSql, [message.conversationId]))!;
    const indexed = await this.db.get<{ contentSeq: number; contentAt: number }>(
      `SELECT m.last_seq AS contentSeq, m.last_at AS contentAt FROM message_activity m
       JOIN conversation_activity a ON a.conversation_id=m.conversation_id
       WHERE m.conversation_id=? AND m.message_id=? AND a.through_seq=?`,
      [message.conversationId, message.id, seq],
    );
    if (indexed) return indexed;
    const activity = (await readConversationActivity(this.db, message.conversationId, seq)).activity.get(message.id);
    return activity ?? { contentSeq: 0, contentAt: message.createdAt };
  }
  /** Caller holds db.transaction and passes the returned event to emitCommitted after commit.
   * Writes a remote peer Bot's answer through saveMessage + append so FTS, push outbox, and WS broadcast stay in sync. */
  async publishRemoteBotMessageInTransaction(input: {
    conversationId: string;
    botId: string;
    clientMsgId: string;
    replyTo?: string;
    blocks: Block[];
    botSource: NonNullable<Message["botSource"]>;
  }): Promise<{ message: Message; event?: HubEvent; duplicate: boolean }> {
    const old = await this.db.get<MessageRow>(
      "SELECT * FROM messages WHERE author_id=? AND client_msg_id=?",
      [input.botId, input.clientMsgId],
    );
    if (old) return { message: this.decodeMessage(old), duplicate: true };
    const message = messageSchema.parse({
      id: newId("msg"),
      conversationId: input.conversationId,
      authorId: input.botId,
      authorType: "bot",
      blocks: input.blocks,
      status: "complete",
      version: 1,
      clientMsgId: input.clientMsgId,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      botSource: input.botSource,
      createdAt: await this.nextMessageCreatedAtInTransaction(input.conversationId),
    });
    await this.saveMessage(message);
    return { message, event: await this.append(input.conversationId, "message.created", message), duplicate: false };
  }
  /** Caller holds the membership transaction. Only the departing default can change the mode. */
  async retireGroupDefaultInTransaction(groupId: string, memberKey: string, userId: string): Promise<void> {
    const removed = await this.db.run("DELETE FROM group_designated_member WHERE group_id=? AND member_key=?", [groupId, memberKey]);
    if (removed.changes) await this.db.run(
      "UPDATE group_discussion_settings SET mode='mentions', updated_by=?, updated_at=? WHERE group_id=? AND mode='designated'",
      [userId, Date.now(), groupId],
    );
  }
  /** Caller holds db.transaction. Durable notice to clients that group settings/members changed. */
  async groupSettingsEventInTransaction(groupId: string): Promise<HubEvent> {
    const settings = await this.groupSettingsInTransaction(groupId);
    return this.append(groupId, "turn.state", { groupSettings: { groupId, revision: settings.revision } }, false);
  }
  async publishGroupSettingsChange(groupId: string): Promise<void> {
    this.emit(await this.db.transaction(() => this.groupSettingsEventInTransaction(groupId)));
  }
  messageForBot(botId: string, id: string): Promise<Message> { return this.db.serial(async () => { const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [id]); if (!row) throw new HubError("message_not_found", 404); await this.requireBot(botId, row.conversation_id); await this.requireUnsealedInTransaction(botId, [id]); return this.decodeMessage(row); }); }
  /** Independent first round: until the Hub reveals it, no other Bot (member
   * or later-added) can read a participant's reply (or its files) to a blind
   * input. Decided by joining the Hub's turn records, never by message fields. */
  async requireUnsealedInTransaction(botId: string, messageIds: string[]): Promise<void> {
    if (!messageIds.length) return;
    const sealed = await this.db.get(`SELECT 1 FROM messages m JOIN group_discussion_turns t ON t.input_message_id=m.reply_to AND t.blind=1
        AND ((m.bot_source_json IS NULL AND t.bot_id=m.author_id) OR json_extract(m.bot_source_json,'$.requestId')=t.id)
      JOIN group_discussions d ON d.id=t.discussion_id AND d.stage='blind'
      WHERE m.id IN (SELECT value FROM json_each(?)) AND m.author_type='bot' AND (m.bot_source_json IS NOT NULL OR m.author_id!=?) LIMIT 1`, [JSON.stringify(messageIds), botId]);
    if (sealed) throw new HubError("group_discussion_sealed", 403);
  }
  async requireAttachmentUnsealed(botId: string, attachmentId: string): Promise<void> {
    await this.db.serial(async () => {
      const rows = await this.db.all<{ message_id: string }>("SELECT message_id FROM message_attachments WHERE attachment_id=?", [attachmentId]);
      await this.requireUnsealedInTransaction(botId, rows.map(row => row.message_id));
    });
  }
  messageForUser(userId: string, id: string): Promise<Message> {
    return this.db.serial(() => this.messageForUserInTransaction(userId, id));
  }
  /** Caller holds db.serial or db.transaction. */
  async messageForUserInTransaction(userId: string, id: string): Promise<Message> {
    const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=? AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?)", [id, userId]);
    if (!row) throw new HubError("message_not_found", 404);
    await this.requireMember(userId, row.conversation_id);
    return this.decodeMessage(row);
  }
  /** Queue operations already hold the database transaction and emit only after commit. */
  async queuedMessageInTransaction(id: string): Promise<Message> {
    const row = await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [id]);
    if (!row) throw new HubError("message_not_found", 404);
    return this.decodeMessage(row);
  }
  async updateQueuedMessageInTransaction(message: Message): Promise<HubEvent> {
    await this.saveMessage(message);
    return this.append(message.conversationId, "message.updated", message, false);
  }
  queueEventInTransaction(conversationId: string, botId: string): Promise<HubEvent> {
    return this.append(conversationId, "turn.state", { promptQueue: { botId, changed: true } }, false);
  }
  emitQueueEvents(events: HubEvent[]): void { for (const event of events) this.emit(event); }
  // Workflow authority belongs only to the selected Bot's claimed delivery.
  workerDeliveryMessage(botId: string, message: Message): Promise<Message & { teamworkTurn?: TeamworkTurn; teamworkBackground?: true; teamworkHandoff?: true; teamworkScoped?: true }> {
    return this.db.serial(async () => {
      const row = await this.db.get<{ teamwork_context_json: string | null; teamwork_background: number | null; teamwork_handoff: number | null }>(
        `SELECT m.teamwork_context_json, m.teamwork_background, m.teamwork_handoff FROM messages m JOIN deliveries d ON d.message_id=m.id
          WHERE m.id=? AND m.status!='deleted' AND (m.teamwork_context_json IS NOT NULL OR m.teamwork_background=1 OR m.teamwork_handoff=1)
          AND d.bot_id=? AND d.status='pending' AND d.dispatched=1`,
        [message.id, botId],
      );
      const work = await teamworkInputBinding(this.db, botId, message.id);
      if (!row && !work) return message;
      return {
        ...message,
        ...(work ? { teamworkScoped: true as const } : {}),
        ...(row?.teamwork_context_json ? { teamworkTurn: teamworkTurnSchema.parse(JSON.parse(row.teamwork_context_json)) } : {}),
        ...(row?.teamwork_background === 1 ? { teamworkBackground: true } : {}),
        ...(row?.teamwork_handoff === 1 ? { teamworkHandoff: true as const } : {}),
      };
    });
  }
  pendingForBot(botId: string): Promise<Message[]> { return this.db.serial(async () => (await this.db.all<MessageRow>("SELECT m.* FROM messages m JOIN deliveries d ON m.id=d.message_id WHERE d.bot_id=? AND d.status='pending' ORDER BY m.created_at,m.rowid", [botId])).map((r) => this.decodeMessage(r))); }
  async acknowledgeDelivery(botId: string, id: string, outcome?: import("../client-protocol/bot-messages.js").DeliveryTurnOutcome): Promise<void> {
    const encoded = outcome ? JSON.stringify(outcome) : null;
    const events = await this.db.transaction(async () => {
      const delivery = await this.db.get<{ status: string; conversation_id: string }>(
        "SELECT d.status, m.conversation_id FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.message_id=? AND d.bot_id=?",
        [id, botId],
      );
      if (!delivery || delivery.status !== "pending") return [] as HubEvent[];
      await this.db.run(
        "UPDATE deliveries SET status='accepted', outcome_json=COALESCE(?, outcome_json) WHERE message_id=? AND bot_id=? AND status='pending'",
        [encoded, id, botId],
      );
      await retainGroupSettlement(this.db, id, `local:${botId}`);
      const settled = await this.sealEarlierSegments(delivery.conversation_id, id, botId);
      if (!outcome) return settled;
      // Settle any stale foreground run card whose terminal patch failed so conversation
      // history does not stay frozen in an active phase (`answering`/`working`). Bound
      // background (`scopedRun`) cards remain untouched while live subagents still run.
      const rows = await this.db.all<MessageRow>(
        "SELECT * FROM messages WHERE conversation_id=? AND reply_to=? AND author_id=? AND author_type='bot' AND status!='deleted'",
        [delivery.conversation_id, id, botId],
      );
      for (const row of rows) {
        const old = this.decodeMessage(row);
        const hasStaleForeground = old.blocks.some((b) => {
          if (b.type !== "card" || b.extra?.scopedRun !== undefined) return false;
          const run = nativeRun(b);
          return Boolean(run && isRunActive(run.phase));
        });
        if (!hasStaleForeground) continue;
        const updated = this.settledForegroundRunMessage(old, outcome);
        await this.saveMessage(updated);
        settled.push(await this.append(updated.conversationId, "message.updated", updated));
      }
      return settled;
    });
    for (const event of events) this.emit(event);
  }
  private async sealEarlierSegments(conversationId: string, id: string, botId: string): Promise<HubEvent[]> {
    // Only atomically seal earlier foreground segments when this turn actually
    // split into multiple foreground run cards (never touching single-card
    // autonomous goals or scoped background tasks).
    const rows = await this.db.all<MessageRow>(
      "SELECT * FROM messages WHERE conversation_id=? AND reply_to=? AND author_id=? AND author_type='bot' AND status!='deleted' ORDER BY created_at,id",
      [conversationId, id, botId],
    );
    const segmentedCards = rows
      .map((row) => this.decodeMessage(row))
      .filter((m) => this.isForegroundNativeRunBlocks(m.blocks))
      .map((message) => ({ message, index: this.extractNativeRunSegmentIndex(message.blocks) }))
      .filter((item): item is { message: Message; index: number } => item.index !== undefined);
    if (segmentedCards.length < 2) return [];
    const maxIndex = Math.max(...segmentedCards.map((item) => item.index));
    const settledSegments = new Set<number>();
    for (const { message, index } of segmentedCards) {
      const active = ["pending", "streaming"].includes(message.status)
        || message.blocks.some((block) => block.type === "card" && block.extra?.scopedRun === undefined && Boolean(nativeRun(block)) && isRunActive(nativeRun(block)!.phase));
      if (!active) settledSegments.add(index);
    }
    const now = Date.now();
    const events: HubEvent[] = [];
    for (const { message, index } of segmentedCards) {
      // Seal every strictly predecessor segment, plus any active card whose
      // segment already has a settled replacement card (independent of
      // display order).
      if (index === maxIndex && !settledSegments.has(index)) continue;
      const sealed = this.sealedForegroundRunMessage(message, now);
      if (!sealed) continue;
      await this.saveMessage(sealed, { autoSealed: true });
      events.push(await this.append(conversationId, "message.updated", sealed));
    }
    return events;
  }
  private settledForegroundRunMessage(old: Message, outcome: import("../client-protocol/bot-messages.js").DeliveryTurnOutcome): Message {
    const now = Date.now();
    const phase = outcome.outcome === "completed"
      ? "done"
      : outcome.outcome === "cancelled"
        ? "stopped"
        : outcome.outcome === "failed"
          ? "error"
          : "interrupted";
    const summary = outcome.outcome === "runtime_limit"
      ? "已达运行时限"
      : outcome.outcome === "inactivity_timeout"
        ? "无响应已自动停止"
        : outcome.outcome === "cancelled"
          ? "已停止"
          : outcome.outcome === "failed"
            ? "执行失败"
            : outcome.outcome === "completed"
              ? "已完成"
              : "处理已中断";
    const blocks = old.blocks.map((block): Block => {
      if (block.type !== "card" || block.extra?.scopedRun !== undefined) return block;
      const run = nativeRun(block);
      if (!run || !isRunActive(run.phase)) return block;
      const nextRevision = run.revision + 1;
      const nextRun: Record<string, Json> = {
        ...(JSON.parse(JSON.stringify(run)) as Record<string, Json>),
        phase,
        revision: nextRevision,
        updatedAt: now,
        endedAt: now,
      };
      // Mirror summarizeRun: a settled terminal summary never retains stale active `current` metadata.
      delete nextRun.current;
      const runOutcome = outcome.outcome === "runtime_limit" || outcome.outcome === "inactivity_timeout" || outcome.outcome === "cancelled"
        ? {
            runId: run.id,
            revision: nextRevision,
            reason: outcome.outcome,
            ...(outcome.limitMinutes !== undefined ? { limitMinutes: outcome.limitMinutes } : {}),
          }
        : undefined;
      const extra: Record<string, Json> = { ...(block.extra ?? {}), nativeRun: nextRun };
      if (runOutcome) extra.runOutcome = runOutcome;
      else delete extra.runOutcome;
      // Keep revision-bound sibling metadata coherent across the revision bump.
      const existingPlan = runPlanPreview(block, run);
      if (existingPlan) extra.nativeRunPlan = { ...existingPlan, revision: nextRevision };
      else delete extra.nativeRunPlan;
      // Live thinking preview is only valid while a run is active.
      delete extra.nativeRunThinking;
      if (phase === "done" && isGoalTurnEnded(block, run)) {
        extra.goalTurnEnded = { runId: run.id, revision: nextRevision };
      } else {
        delete extra.goalTurnEnded;
      }
      const existingSync = scopedJournal(block, run);
      if (existingSync) extra.scopedJournal = { ...existingSync, revision: nextRevision };
      const existingChanges = runChangesSummarySchema.safeParse(block.extra?.runChanges);
      if (existingChanges.success && existingChanges.data.runId === run.id && existingChanges.data.revision === run.revision) {
        extra.runChanges = {
          ...existingChanges.data,
          revision: nextRevision,
          ...(phase !== "done" ? { partial: true } : {}),
        };
      }
      if (phase !== "done") delete extra[RUN_PLAN_ACTIVITY];
      return { ...block, summary, extra };
    });
    return { ...old, version: old.version + 1, status: "complete", blocks };
  }
  /** Close one failed input atomically. A disconnected socket alone is not a
   * failed turn: only its owning instance's durable receipt takes this path. */
  async failDelivery(botId: string, messageId: string, reason: "interrupted" | "failed"): Promise<void> {
    const events = await this.db.transaction(async () => {
      const input = await this.db.get<MessageRow & { delivery_status: string }>("SELECT m.*,d.status AS delivery_status FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.id=? AND d.bot_id=?", [messageId, botId]);
      if (!input) throw new HubError("delivery_forbidden", 403);
      await this.requireBot(botId, input.conversation_id);
      if (input.delivery_status !== "pending") return [];
      const events: HubEvent[] = [];
      const note = reason === "interrupted" ? "处理因实例重启而中断，以上内容已保留，待确认操作已关闭。" : "处理未完成，以上内容已保留，待确认操作已关闭。";
      const actionable = (elements: CardElement[]): boolean => elements.some((e) => Boolean(e.actionId && !e.disabled) || actionable(e.children ?? []));
      const rows = await this.db.all<MessageRow>("SELECT * FROM messages WHERE conversation_id=? AND reply_to=? AND author_id=? AND author_type='bot' AND status!='deleted'", [input.conversation_id, messageId, botId]);
      for (const row of rows) {
        const old = this.decodeMessage(row);
        if (!["pending", "streaming"].includes(old.status) && !old.blocks.some((b) => b.type === "card" && (actionable(b.elements) || activeAnswerFollowup(answerFollowup(b)) || (anyRun(b) && isRunActive(anyRun(b)!.phase)) || transcriptionState(b)?.active === true))) continue;
        const message = this.interruptedRunMessage(old, reason, note);
        await this.saveMessage(message); events.push(await this.append(message.conversationId, "message.updated", message));
      }
      const id = `recovery_${createHash("sha256").update(`${botId}:${messageId}`).digest("hex").slice(0, 32)}`;
      // A durable Stop is not a request to retry after worker recovery. Match
      // the admitted input, never client-controlled message/card metadata.
      const stoppedBus = await this.db.get("SELECT 1 FROM agent_bus_runs WHERE message_id=? AND coordinator_id=? AND stop_requested=1", [messageId, botId]);
      const recoveryText = stoppedBus ? "协作已按停止请求结束，收到的结果已保留，不会自动重试。"
        : reason === "interrupted" ? "实例在处理此消息时重启。已保留收到的结果；为避免重复执行，已停止自动重试。请检查结果后重新发送。" : "此消息未处理完成，请检查已收到的结果和实例状态后重新发送。";
      const message: Message = { id, conversationId: input.conversation_id, authorId: botId, authorType: "bot", replyTo: messageId, version: 1, status: "error", createdAt: await this.nextMessageCreatedAtInTransaction(input.conversation_id), blocks: [{ type: "text", text: recoveryText }] };
      await this.saveMessage(message); events.push(await this.append(message.conversationId, "message.created", message));
      await this.db.run("UPDATE deliveries SET status='failed' WHERE message_id=? AND bot_id=?", [messageId, botId]);
      await retainGroupSettlement(this.db, messageId, `local:${botId}`);
      await this.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), botId, "delivery.failed", JSON.stringify({ messageId, reason, settled: events.length - 1 })]);
      return events;
    });
    for (const event of events) this.emit(event);
  }
  private interruptedRunMessage(old: Message, reason: "interrupted" | "failed", note: string, orphanQueue = false): Message {
    const attachments = new Map([...messageAttachmentIds(old.blocks)].map((id) => [id, id]));
    const preserved = old.blocks.flatMap(original => forwardedBlocks([original], attachments).map((block): Block => {
      const run = original.type === "card" ? anyRun(original) : undefined;
      // Forwarding strips grouping; an interrupted member keeps its validated
      // original record, still bound to the same scoped run ID.
      const group = original.type === "card" && original.extra?.scopedRun !== undefined && run && backgroundTaskGroup(original, run) ? original.extra.backgroundTaskGroup : undefined;
      const plan = original.type === "card" && original.extra?.scopedRun === undefined && run ? runPlanPreview(original, run) : undefined;
      const steerMarks = original.type === "card" && original.extra?.scopedRun === undefined && run ? original.extra?.runSteerMarks : undefined;
      const answer = original.type === "card" ? answerFollowup(original) : undefined;
      const queue = original.type === "card" ? queueNotice(original, old) : undefined;
      const transcription = original.type === "card" ? transcriptionState(original) : undefined;
      if (block.type === "card" && queue && ["queued", "started"].includes(queue.state)) {
        const { cancel: _cancel, ...data } = queue;
        const state = orphanQueue ? "expired" : reason === "failed" ? "failed" : "interrupted";
        const summary = orphanQueue ? "排队提示已失效" : reason === "failed" ? "排队任务未能执行" : "排队已中断";
        return { ...block, summary, extra: { ...block.extra, appQueue: { ...data, state } },
          elements: [{ type: "markdown", text: orphanQueue ? "排队提示已失效，实际结果请查看本对话的后续回复。" : note }] };
      }
      if (block.type === "card" && transcription?.active) {
        const en = original.type === "card" && original.elements[0]?.type === "markdown" && /^\*\*Transcribing audio…\*\*$/.test(original.elements[0].text ?? "");
        const filename = block.elements.length === 3 && block.elements[1]?.type === "markdown" ? [block.elements[1]] : [];
        return {
          ...block,
          extra: { ...block.extra, appTranscription: { ...transcription, active: false } },
          elements: [
            { type: "markdown", text: `**${en ? "Transcription interrupted" : "转写已中断"}**` },
            ...filename,
            { type: "markdown", text: en ? "Audio transcription was interrupted. The original recording remains in this conversation." : "音频转写已中断，原录音仍保留在对话中。" },
          ],
        };
      }
      if (block.type === "card" && answer && activeAnswerFollowup(answer)) {
        const text = hostT(answer.locale, "后续处理已中断，你的答案保留在此，请查看对话后再决定是否重试。");
        return { ...block, title: hostT(answer.locale, "补答处理已中断"), extra: { ...block.extra, answerFollowup: { ...answer, phase: "interrupted" } },
          elements: block.elements.filter(element => element.type !== "button").map(element => element.id === "answer_followup_status" ? { ...element, text } : element) };
      }
      return block.type === "card" ? { ...block,
      ...(run ? { extra: { ...block.extra, ...(group !== undefined ? { backgroundTaskGroup: group } : {}), ...(steerMarks ? { runSteerMarks: steerMarks } : {}), ...(plan ? { nativeRunPlan: { ...plan, items: plan.items.map(item => ({ ...item })), revision: run.revision + 1 } } : {}), [original.type === "card" && original.extra?.scopedRun !== undefined ? "scopedRun" : "nativeRun"]: { ...JSON.parse(JSON.stringify(run)), phase: reason === "interrupted" ? "interrupted" : "error", revision: run.revision + 1, updatedAt: Date.now(), endedAt: Date.now() } } } : {}),
      title: reason === "interrupted" ? "处理已中断" : "处理未完成", template: "orange",
      elements: run ? [...block.elements, { type: "markdown", text: note }] : [{ type: "markdown", text: note }, { type: "collapsible", text: block.title ? `中断前：${block.title}` : "查看中断前的内容", open: false, children: block.elements }],
    } : block; }));
    const expiredNoticeOnly = orphanQueue && old.blocks.length > 0 && old.blocks.every(block => block.type === "card" && ["queued", "started"].includes(queueNotice(block, old)?.state ?? ""));
    const transcriptionOnly = old.blocks.length > 0 && old.blocks.every(block => block.type === "card" && transcriptionState(block)?.active === true);
    return { ...old, version: old.version + 1, status: expiredNoticeOnly || transcriptionOnly ? "complete" : "error", blocks: preserved.length && preserved.every((b) => b.type === "card") ? preserved : [{ type: "text", text: note }, ...preserved] };
  }
  /** Only a new worker attachment invokes this, never an ordinary reconnect.
   * Pending input deliveries have their own durable receipt recovery. Scheduled
   * and autonomous runs need an explicit terminal record after their worker dies. */
  async recoverOrphanRuns(botId: string, before: number): Promise<void> {
    const events = await this.db.transaction(async () => {
      const rows = await this.db.all<MessageRow>(`SELECT m.* FROM messages m JOIN conversation_members cm
        ON cm.conversation_id=m.conversation_id AND cm.member_type='bot' AND cm.member_id=m.author_id
        WHERE m.author_id=? AND m.author_type='bot' AND m.status IN ('pending','streaming','complete')
        AND EXISTS (SELECT 1 FROM json_each(m.blocks_json) b
          WHERE json_extract(b.value,'$.type')='card'
          AND ((json_extract(b.value,'$.extra.nativeRun.phase') IN (${activeRunPhaseParams})
            AND json_extract(b.value,'$.extra.nativeRun.startedAt') < ?)
            OR (json_extract(b.value,'$.extra.scopedRun.phase') IN (${activeRunPhaseParams})
            AND json_extract(b.value,'$.extra.scopedRun.startedAt') < ?)
            OR (json_extract(b.value,'$.extra.answerFollowup.phase') IN ('queued','processing')
            AND json_extract(b.value,'$.extra.answerFollowup.startedAt') < ?)
            OR (json_extract(b.value,'$.extra.appQueue.state') IN ('queued','started') AND json_extract(b.value,'$.extra.appQueue.at') < ?)
            OR (json_type(b.value,'$.extra.appTranscription.active')='true'
              AND COALESCE(json_extract(b.value,'$.extra.appTranscription.at'), m.created_at) < ?)
            OR (json_type(b.value,'$.extra.appQueue') IS NULL AND m.created_at < ?
              AND json_extract(b.value,'$.extra.schema')='2.0' AND json_extract(b.value,'$.layout.padding')='8px 12px 8px 12px'
              AND json_array_length(b.value,'$.elements')=2 AND json_extract(b.value,'$.elements[1].value.cctb_lark')='stop')))
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id=m.reply_to AND d.bot_id=m.author_id AND d.status='pending')`, [botId, ...activeRunPhases, before, ...activeRunPhases, before, before, before, before, before]);
      const events: HubEvent[] = [];
      for (const row of rows) {
        const old = this.decodeMessage(row);
        // A first publication replayed from the old worker's outbox receives a
        // new Hub createdAt. The run's own start time identifies its attachment.
        if (!old.blocks.some(block => {
          if (block.type !== "card") return false;
          const run = anyRun(block), answer = answerFollowup(block);
          const queue = queueNotice(block, old);
          const transcription = transcriptionState(block);
          return (run && run.startedAt < before && isRunActive(run.phase))
            || (answer && answer.startedAt < before && activeAnswerFollowup(answer))
            || (queue && ["queued", "started"].includes(queue.state) && queue.at < before)
            || (transcription?.active === true && (transcription.at ?? old.createdAt) < before);
        })) continue;
        const message = this.interruptedRunMessage(old, "interrupted", "处理因实例重启而中断，以上内容已保留，待确认操作已关闭。", true);
        await this.saveMessage(message); events.push(await this.append(message.conversationId, "message.updated", message));
      }
      if (events.length) await this.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), botId, "runs.recovered", JSON.stringify({ before, settled: events.length })]);
      return events;
    });
    for (const event of events) this.emit(event);
  }
  async appendBotEvent(botId: string, conversationId: string, kind: "turn.state" | "reaction", payload: unknown): Promise<void> { const event = await this.db.transaction(async () => { await this.requireBot(botId, conversationId); return this.append(conversationId, kind, payload); }); this.emit(event); }
  async markRead(userId: string, conversationId: string, seq: number, validate?: TransactionGuard): Promise<void> {
    const event = await this.db.transaction(async () => {
      await validate?.();
      await this.requireMember(userId, conversationId);
      const max = (await this.db.get<{ seq: number }>("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE conversation_id=?", [conversationId]))!.seq;
      const previous = (await this.db.get<{ seq: number }>("SELECT seq FROM reads WHERE user_id=? AND conversation_id=?", [userId, conversationId]))?.seq ?? 0;
      const next = Math.max(previous, Math.min(seq, max));
      if (next === previous) return;
      await this.db.run("INSERT INTO reads VALUES(?,?,?) ON CONFLICT(user_id,conversation_id) DO UPDATE SET seq=excluded.seq", [userId, conversationId, next]);
      return this.append(conversationId, "read", { userId, seq: next });
    });
    if (event) this.emit(event);
  }
  /** Personal history deletion never recalls delivery or changes engine context. */
  async deleteMessages(userId: string, conversationId: string, input: { messageIds: string[] }, validate?: TransactionGuard): Promise<{ deletedIds: string[] }> {
    const ids = [...new Set(deleteMessagesSchema.parse(input).messageIds)];
    const events = await this.db.transaction(async () => {
      await validate?.(); await this.requireMember(userId, conversationId);
      const rows = await this.db.all<MessageRow>(`SELECT * FROM messages WHERE conversation_id=? AND id IN (${ids.map(() => "?").join(",")})`, [conversationId, ...ids]);
      if (rows.length !== ids.length) throw new HubError("message_not_found", 404);
      const events: HubEvent[] = [];
      for (const row of rows) events.push(...await this.hideMessageInTransaction(userId, conversationId, row.id, () => deletedMessage(this.decodeMessage(row))));
      return events;
    });
    for (const event of events) this.emit(event);
    return { deletedIds: ids };
  }
  /** One personal deletion inside the caller's write transaction. Repeating it
   * appends nothing; the shared message and its deliveries are never changed. */
  private async hideMessageInTransaction(userId: string, conversationId: string, messageId: string, tombstone: () => Message): Promise<HubEvent[]> {
    const events: HubEvent[] = [];
    const inserted = await this.db.run("INSERT OR IGNORE INTO message_deletions VALUES(?,?,?)", [userId, messageId, Date.now()]);
    if (inserted.changes) {
      events.push(await this.append(conversationId, "message.deleted", { userId, message: tombstone() }, false));
      for (const delivery of await this.db.all<{ bot_id: string }>("SELECT bot_id FROM deliveries WHERE message_id=? AND status IN ('pending','steering')", [messageId]))
        events.push(await this.queueEventInTransaction(conversationId, delivery.bot_id));
    }
    await this.db.run("UPDATE push_outbox SET status='cancelled' WHERE status='pending' AND device_id IN (SELECT id FROM devices WHERE user_id=?) AND json_extract(payload_json,'$.messageId')=?", [userId, messageId]);
    return events;
  }
  /** Visible messages up to a rowid resolved inside the caller's transaction.
   * Rowids are never persisted as a cutoff: offline VACUUM may renumber them. */
  private async visibleThrough(userId: string, conversationId: string, through: number): Promise<number> {
    return (await this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM messages WHERE conversation_id=? AND rowid<=? AND status!='deleted' AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?)", [conversationId, through, userId]))!.count;
  }
  /** Index-only: the newest visible message becomes the fixed cutoff. */
  planClearMessages(userId: string, conversationId: string): Promise<ClearMessagesPlan> {
    return this.db.serial(async () => {
      await this.requireMember(userId, conversationId);
      const last = await this.db.get<{ id: string; rowid: number }>("SELECT id,rowid FROM messages WHERE conversation_id=? AND status!='deleted' AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?) ORDER BY rowid DESC LIMIT 1", [conversationId, userId]);
      return last ? { throughId: last.id, count: await this.visibleThrough(userId, conversationId, last.rowid) } : { count: 0 };
    });
  }
  /** One bounded page of personal deletions, oldest first, up to `throughId`.
   * Later messages are never selected; repeating a finished cutoff is a no-op. */
  async clearMessages(userId: string, conversationId: string, input: ClearMessagesInput, validate?: TransactionGuard): Promise<ClearMessagesResult> {
    const { throughId } = clearMessagesInputSchema.parse(input);
    const { result, events } = await this.db.transaction(async () => {
      await validate?.(); await this.requireMember(userId, conversationId);
      const through = await this.db.get<{ rowid: number }>("SELECT rowid FROM messages WHERE id=? AND conversation_id=?", [throughId, conversationId]);
      if (!through) throw new HubError("message_not_found", 404);
      // Tombstone fields and page-local flags only: a page must not decode up
      // to 100 large bodies. `busy` is exact in SQL (running/queued replies,
      // pending inputs, active foreground/background runs and answer
      // follow-ups); `actions` is a superset prefilter for card actions.
      const rows = await this.db.all<Pick<MessageRow, "id" | "author_id" | "author_type" | "version" | "client_msg_id" | "created_at"> & { busy: number; actions: number }>(`SELECT id,author_id,author_type,version,client_msg_id,created_at,
        (status IN ('pending','streaming') OR EXISTS(SELECT 1 FROM deliveries d WHERE d.message_id=messages.id AND d.status IN ('pending','steering'))
          OR (status='complete' AND author_type='bot' AND (instr(blocks_json,'"nativeRun"')>0 OR instr(blocks_json,'"scopedRun"')>0 OR instr(blocks_json,'"answerFollowup"')>0)
            AND CASE WHEN json_valid(blocks_json) THEN EXISTS(SELECT 1 FROM json_each(blocks_json) b WHERE json_extract(b.value,'$.extra.nativeRun.phase') IN (${activeRunPhaseParams})
              OR json_extract(b.value,'$.extra.scopedRun.phase') IN (${activeRunPhaseParams}) OR json_extract(b.value,'$.extra.answerFollowup.phase') IN ('queued','processing')) ELSE 0 END)) AS busy,
        (author_type='bot' AND status='complete' AND (forwarded_json IS NULL OR forwarded_json='') AND instr(blocks_json,'"actionId"')>0
          AND (instr(blocks_json,'ask_user_question')>0 OR instr(blocks_json,'"approval"')>0 OR instr(blocks_json,'askq_submit')>0)) AS actions
        FROM messages WHERE conversation_id=? AND rowid<=? AND status!='deleted' AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?) ORDER BY rowid LIMIT ?`,
        [...activeRunPhases, ...activeRunPhases, conversationId, through.rowid, userId, MAX_CLEAR_MESSAGES]);
      // Refuse the whole page before any write. Earlier committed pages stay;
      // the same cutoff continues after the task, question or approval ends.
      for (const row of rows) {
        if (row.busy) throw new HubError(MESSAGE_CLEAR_ACTIVE, 409);
        if (!row.actions) continue;
        const { blocks_json } = (await this.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [row.id]))!;
        let blocks: unknown; try { blocks = JSON.parse(blocks_json); } catch { continue; }
        if (hasPendingCardAction(blocks)) throw new HubError(MESSAGE_CLEAR_ACTIVE, 409);
      }
      const events: HubEvent[] = [];
      for (const row of rows) events.push(...await this.hideMessageInTransaction(userId, conversationId, row.id, () => deletedMessage({ id: row.id, conversationId, authorId: row.author_id, authorType: row.author_type,
        createdAt: row.created_at, status: "complete", version: row.version, blocks: [], ...(row.client_msg_id ? { clientMsgId: row.client_msg_id } : {}) })));
      const remaining = await this.visibleThrough(userId, conversationId, through.rowid);
      const { seq } = (await this.db.get<{ seq: number }>("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE conversation_id=?", [conversationId]))!;
      return { result: { throughId, clearedIds: rows.map(row => row.id), remaining, seq }, events };
    });
    for (const event of events) this.emit(event);
    return result;
  }
  private async hiddenMessages(userId: string, conversationId: string): Promise<Set<string>> {
    const rows = await this.db.all<{ message_id: string }>("SELECT d.message_id FROM message_deletions d JOIN messages m ON m.id=d.message_id WHERE d.user_id=? AND m.conversation_id=?", [userId, conversationId]);
    return new Set(rows.map(row => row.message_id));
  }
  /** One serialized read per broadcast; the server preserves event order. */
  eventProjections(event: HubEvent, userIds: string[]): Promise<Map<string, HubEvent>> {
    return this.db.serial(async () => {
      const messageId = messageEventId(event);
      const hidden = messageId ? new Set((await this.db.all<{ user_id: string }>("SELECT user_id FROM message_deletions WHERE message_id=?", [messageId])).map(row => row.user_id)) : new Set<string>();
      return new Map(userIds.map(userId => [userId, personalMessageEvent(event, userId, new Set(messageId && hidden.has(userId) ? [messageId] : []))]));
    });
  }
  listMessages(userId: string, conversationId: string, before?: string): Promise<{ messages: Message[]; nextBefore?: string }> {
    return this.db.serial(async () => {
      await this.requireMember(userId, conversationId);
      const cursor = before ? await this.db.get<{ id: string; created_at: number }>("SELECT id,created_at FROM messages WHERE id=? AND conversation_id=?", [before, conversationId]) : undefined;
      if (before && !cursor) throw new HubError("message_cursor_invalid");
      // Select lightweight keys first: a count-only page can otherwise load
      // dozens of logical 32 MiB messages before any byte limit is applied.
      const rows = cursor
        ? await this.db.all<{ id: string }>("SELECT id FROM messages WHERE conversation_id=? AND status!='deleted' AND (created_at<? OR (created_at=? AND id<?)) AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?) ORDER BY created_at DESC, id DESC LIMIT 51", [conversationId, cursor.created_at, cursor.created_at, cursor.id, userId])
        : await this.db.all<{ id: string }>("SELECT id FROM messages WHERE conversation_id=? AND status!='deleted' AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?) ORDER BY created_at DESC, id DESC LIMIT 51", [conversationId, userId]);
      const messages: Message[] = []; let bytes = 1024;
      for (const { id } of rows.slice(0, 50)) {
        const message = this.decodeMessage((await this.db.get<MessageRow>("SELECT * FROM messages WHERE id=?", [id]))!);
        const size = Buffer.byteLength(JSON.stringify(message)) + 1;
        if (messages.length && bytes + size > 6 * 1024 * 1024) break;
        messages.push(message); bytes += size;
      }
      return { messages, ...(rows.length > messages.length ? { nextBefore: messages.at(-1)!.id } : {}) };
    });
  }
  sync(userId: string, conversationId: string, after: number, limit = 1000): Promise<{ events: HubEvent[]; more: boolean }> {
    return this.db.serial(async () => {
      await this.requireMember(userId, conversationId);
      const boundary = (await this.db.get<{ firstSeq: number }>(clientReplayHeadSql, [conversationId]))!;
      if (after + 1 < boundary.firstSeq) throw new HubError("sync_snapshot_required", 409);
      const count = Math.max(1, Math.min(1000, Math.floor(limit)));
      const rows = await this.db.all<{ seq: number }>("SELECT seq FROM events WHERE conversation_id=? AND seq>? ORDER BY seq LIMIT ?", [conversationId, after, count + 1]);
      // Only inspect IDs encountered in this byte-bounded replay. Repeated
      // versions share one lookup; old hidden history is never scanned.
      const checked = new Set<string>(), hidden = new Set<string>();
      const events: HubEvent[] = []; let bytes = 1024;
      for (const { seq } of rows.slice(0, count)) {
        const r = (await this.db.get<StoredEvent>("SELECT * FROM events WHERE conversation_id=? AND seq=?", [conversationId, seq]))!;
        const original = eventSchema.parse({ v: 1, type: "event", conversationId: r.conversation_id, seq: r.seq, kind: r.kind, payload: JSON.parse(r.payload_json), at: r.at });
        const messageId = messageEventId(original);
        if (messageId && !checked.has(messageId)) {
          checked.add(messageId);
          if (await this.db.get("SELECT 1 FROM message_deletions WHERE user_id=? AND message_id=?", [userId, messageId])) hidden.add(messageId);
        }
        const event = personalMessageEvent(original, userId, hidden);
        const size = Buffer.byteLength(JSON.stringify(event)) + 1;
        if (events.length && bytes + size > 4 * 1024 * 1024) break;
        events.push(event); bytes += size;
      }
      return { events, more: rows.length > events.length };
    });
  }
  snapshot(userId: string, conversationId: string): Promise<{ conversation: Conversation; messages: Message[]; seq: number }> {
    return this.db.serial(async () => {
      await this.requireMember(userId, conversationId);
      const owner = await this.isOwnerInTransaction(userId);
      const messages = (await this.db.all<MessageRow>("SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at,id", [conversationId])).map((r) => this.decodeMessage(r));
      const seq = (await this.db.get<{ seq: number }>("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE conversation_id=?", [conversationId]))!.seq;
      const hidden = await this.hiddenMessages(userId, conversationId);
      return { conversation: await this.conversationRow(conversationId, owner), messages: messages.map(message => hidden.has(message.id) ? deletedMessage(message) : message), seq };
    });
  }
  syncHead(userId: string, conversationId: string): Promise<{ seq: number; firstSeq: number }> {
    return this.db.serial(async () => {
      await this.requireMember(userId, conversationId);
      return (await this.db.get<{ seq: number; firstSeq: number }>(clientReplayHeadSql, [conversationId]))!;
    });
  }
  private messageActivity?: MessageActivityIndex;
  /** Derived per-message activity coverage for this store's own connection. */
  get activityIndex(): MessageActivityIndex { return this.messageActivity ??= new MessageActivityIndex(this.db); }
  /** Authorize first: a public read must not start derived writes for a
   * conversation the caller cannot read (the read transaction rechecks). Then
   * bring durable coverage forward. Exactness never depends on that succeeding:
   * readers fold any uncovered tail, which after a failure may be the whole
   * journal (slow, counted in activityIndex.stats). */
  private async prepareActivity(userId: string, conversationId: string): Promise<void> {
    await this.db.serial(() => this.requireMember(userId, conversationId));
    this.activityIndex.start();
    await this.activityIndex.ensure(conversationId).catch((error: unknown) => this.activityIndex.failed(error));
  }
  private async canMergeSnapshot(db: HubDatabase, conversationId: string, after: number, seq: number, firstSeq: number): Promise<boolean> {
    if (after <= 0 || after > seq) return false;
    if (after + 1 >= firstSeq) return true;
    // A retired replay body is not needed to compute an exact snapshot delta:
    // retained per-message lastSeq and personal hide records cover every change.
    // Only our recorded reclamation floor and complete coverage authorize this;
    // unknown journal gaps still require replacement.
    const floor=(await db.get<{seq:number}>("SELECT seq FROM event_history_floor WHERE conversation_id=?",[conversationId]))?.seq ?? 0;
    const coverage=(await db.get<{through_seq:number}>("SELECT through_seq FROM conversation_activity WHERE conversation_id=?",[conversationId]))?.through_seq;
    return floor>0 && firstSeq===floor+1 && coverage===seq;
  }
  /**
   * Snapshot frames for one conversation. Full snapshots keep their existing
   * shape. With `incremental` and a provably covered cursor, `snapshot.begin`
   * carries `mode: "merge"` and only messages changed after `after` (including
   * messages this user hid after it) are sent. Activity metadata comes from
   * compact coverage; with current coverage no historical event body is parsed.
   */
  async *snapshotFrames(userId: string, conversationId: string, after: number, options: { incremental?: boolean } = {}): AsyncGenerator<SnapshotFrame> {
    await this.prepareActivity(userId, conversationId);
    // A separate WAL read transaction freezes one authoritative revision while
    // live writes continue. Message bodies are read in pages, never all at once.
    const db = await HubDatabase.snapshot(this.db.file), view = new HubStore(db), id = newId("snapshot");
    try {
      await db.exec("BEGIN"); await view.requireMember(userId, conversationId);
      const owner = await view.isOwnerInTransaction(userId);
      const conversation = await view.conversationRow(conversationId, owner);
      const { seq, firstSeq } = (await db.get<{ seq: number; firstSeq: number }>(replayHeadSql, [conversationId]))!;
      const readSeq = (await db.get<{ seq: number }>("SELECT seq FROM reads WHERE user_id=? AND conversation_id=?", [userId, conversationId]))?.seq ?? 0;
      // Completion transitions match ClientCache.apply; editing an already-complete
      // reply is not unread; user blocks are immutable (see message-activity.ts).
      let activity: Map<string, MessageActivity> | undefined, rowids: number[] = [];
      // Merge inside the journal or across a floor with complete compact coverage.
      let merge = options.incremental === true && await this.canMergeSnapshot(db, conversationId, after, seq, firstSeq);
      if (merge) {
        // Changes come from lastSeq (including user enrichments that keep their
        // contentSeq) and this user's tombstones. Changed IDs first, bodies later.
        const change = this.activityIndex.observe(await readConversationActivity(db, conversationId, seq, { after, userId }));
        rowids = (await db.all<{ rowid: number }>("SELECT rowid FROM messages WHERE conversation_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY rowid", [conversationId, JSON.stringify([...change.changed!])])).map(row => row.rowid);
        // A change without a canonical row (unknown/physical removal) cannot be
        // expressed as a merge; replace the whole conversation instead.
        if (rowids.length === change.changed!.size) activity = change.activity; else merge = false;
      }
      activity ??= this.activityIndex.observe(await readConversationActivity(db, conversationId, seq)).activity;
      // Keep lastSeq for selecting changed messages. Only the historical
      // refresh has its prior preview and unread activity restored.
      const repairs = await db.all<{ message_id: string; refresh_seq: number; content_seq: number; content_at: number; unread_seq: number }>(
        "SELECT * FROM agy_goal_card_repairs WHERE conversation_id=?", [conversationId]);
      for (const repair of repairs) {
        const meta = activity.get(repair.message_id);
        if (meta?.lastSeq === repair.refresh_seq) {
          activity.set(repair.message_id, { ...meta, contentSeq: repair.content_seq, contentAt: repair.content_at, unreadSeq: repair.unread_seq });
        }
      }
      yield { v: 1, type: "snapshot.begin", id, conversation, seq, after, readSeq, ...(merge ? { mode: "merge" as const } : {}) };
      let count = 0;
      const frame = (row: MessageHeader, message: Message): SnapshotFrame => {
        const meta = activity!.get(row.id);
        const planActivity = runPlanActivity(message);
        return { v: 1, type: "snapshot.message", id, index: count++, message, contentSeq: planActivity?.contentSeq ?? meta?.contentSeq ?? 0, contentAt: planActivity?.contentAt ?? meta?.contentAt ?? row.created_at, unreadSeq: meta?.unreadSeq ?? 0 };
      };
      // A personal tombstone only needs metadata. Reading the full body before
      // hiding it makes reconnect cost grow with history the user has cleared.
      const page = async (where: string, params: SqlValue[]) => {
        const rows = await db.all<MessageHeader & { rowid: number; hidden: number }>(`SELECT m.rowid,m.id,m.conversation_id,m.author_id,m.author_type,m.created_at,m.version,m.client_msg_id,
          EXISTS(SELECT 1 FROM message_deletions d WHERE d.user_id=? AND d.message_id=m.id) AS hidden FROM messages m ${where}`, [userId, ...params]);
        const visibleIds = rows.filter(row => !row.hidden).map(row => row.id);
        const visible = new Map((visibleIds.length ? await db.all<MessageRow>("SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?))", [JSON.stringify(visibleIds)]) : []).map(row => [row.id, view.decodeMessage(row)]));
        return rows.map(row => ({ rowid: row.rowid, frame: frame(row, row.hidden ? deletedMessageRow(row) : visible.get(row.id)!) }));
      };
      if (merge) {
        for (let index = 0; index < rowids.length; index += 16) {
          const rows = await page("WHERE m.rowid IN (SELECT value FROM json_each(?)) ORDER BY m.rowid", [JSON.stringify(rowids.slice(index, index + 16))]);
          for (const row of rows) yield row.frame;
        }
      } else {
        let rowid = 0;
        for (;;) {
          const rows = await page("WHERE m.conversation_id=? AND m.rowid>? ORDER BY m.rowid LIMIT 16", [conversationId, rowid]);
          if (!rows.length) break;
          for (const row of rows) { yield row.frame; rowid = row.rowid; }
        }
      }
      yield { v: 1, type: "snapshot.end", id, count };
    } finally { await db.close(); }
  }
  /** Index-only catch-up sizing: how many messages a merge snapshot after
   * `after` would send. `indexed` is false while durable coverage lags;
   * `mergeable` is false when snapshotFrames would fall back to a full one. */
  async catchupPlan(userId: string, conversationId: string, after: number): Promise<{ head: number; firstSeq: number; changedMessages: number; indexed: boolean; mergeable: boolean }> {
    await this.prepareActivity(userId, conversationId);
    const db = await HubDatabase.snapshot(this.db.file), view = new HubStore(db);
    try {
      await db.exec("BEGIN"); await view.requireMember(userId, conversationId);
      const { seq, firstSeq } = (await db.get<{ seq: number; firstSeq: number }>(replayHeadSql, [conversationId]))!;
      if (after >= seq) return { head: seq, firstSeq, changedMessages: 0, indexed: true, mergeable: after === seq && after > 0 };
      const { changed, indexed } = this.activityIndex.observe(await readConversationActivity(db, conversationId, seq, { after: Math.max(0, after), userId }));
      // Same rule as snapshotFrames: every changed ID needs a canonical row.
      const rows = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND id IN (SELECT value FROM json_each(?))", [conversationId, JSON.stringify([...changed!])]))!.n;
      return { head: seq, firstSeq, changedMessages: changed!.size, indexed, mergeable: rows === changed!.size && await this.canMergeSnapshot(db, conversationId, after, seq, firstSeq) };
    } finally { await db.close(); }
  }
  private readSearch<T>(read: (db: HubDatabase) => Promise<T>): Promise<T> {
    // Searches use independent WAL readers and never hold the writer/auth queue.
    const task = this.searchTail.then(async () => {
      const db = await HubDatabase.snapshot(this.db.file);
      try { return await read(db); } finally { await db.close(); }
    });
    this.searchTail = task.catch(() => undefined); return task;
  }
  search(userId: string, query: string, filters: SearchFilters = {}): Promise<Message[]> {
    return this.readSearch(async (db) => {
      const { conditions, params } = historySearchWhere(userId, query, filters);
      return (await db.all<MessageRow>(`SELECT m.* FROM messages m WHERE ${conditions.join(" AND ")} ORDER BY m.created_at DESC,m.id DESC LIMIT 100`, params)).map((r) => this.decodeMessage(r));
    });
  }
  searchPage(userId: string, query: string, filters: SearchFilters = {}, cursor?: string): Promise<SearchPage> {
    return this.readSearch(async (db) => {
      // A cursor is a position, never an access grant. Every page runs the same
      // current membership and filter checks; another search cannot reuse it.
      // Preserve existing host-wide cursors while binding scoped pages to one chat.
      const scope = createHash("sha256").update(JSON.stringify([userId, query, filters.botId ?? null, filters.from ?? null, filters.to ?? null, !!filters.hasFile, ...(filters.conversationId ? [filters.conversationId] : [])])).digest("hex");
      let before: { at: number; id: string } | undefined;
      if (cursor !== undefined) {
        const raw = searchCursorSchema.safeParse(cursor);
        let decoded: unknown;
        try { if (raw.success) decoded = JSON.parse(Buffer.from(raw.data, "base64url").toString("utf8")); } catch { /* Invalid cursor below. */ }
        const parsed = historyCursorSchema.safeParse(decoded);
        if (!parsed.success) throw new HubError("search_cursor_invalid");
        if (parsed.data.scope !== scope) throw new HubError("search_cursor_mismatch");
        before = parsed.data;
      }
      const { conditions, params } = historySearchWhere(userId, query, filters, true);
      if (before) { conditions.push("(m.created_at<? OR (m.created_at=? AND m.id<?))"); params.push(before.at, before.at, before.id); }
      // Slice in SQLite before crossing into Node. Returning full message blocks
      // would make even a small page enormous for long answers and tool output.
      const rows = await db.all<{ id: string; conversationId: string; createdAt: number; excerpt: string }>(`
        SELECT id,conversationId,createdAt,
          CASE WHEN start>1 THEN '…' ELSE '' END || substr(body,start,?) || CASE WHEN length(body)>=start+? THEN '…' ELSE '' END AS excerpt
        FROM (
          SELECT m.id,m.conversation_id AS conversationId,m.created_at AS createdAt,f.body,
            max(1,instr(lower(f.body),lower(?))-80) AS start
          FROM messages_fts f JOIN messages m ON m.id=f.message_id
          WHERE ${conditions.join(" AND ")}
          ORDER BY m.created_at DESC,m.id DESC LIMIT ?
        ) ORDER BY createdAt DESC,id DESC`, [SEARCH_EXCERPT_CHARS, SEARCH_EXCERPT_CHARS, query, ...params, SEARCH_PAGE_SIZE + 1]);
      const items = rows.slice(0, SEARCH_PAGE_SIZE), last = items.at(-1);
      const nextCursor = rows.length > SEARCH_PAGE_SIZE && last
        ? Buffer.from(JSON.stringify({ v: 1, scope, at: last.createdAt, id: last.id })).toString("base64url") : null;
      return searchPageSchema.parse({ items, nextCursor });
    });
  }
  async actionExists(userId: string, clientActionId: string, payload: unknown): Promise<boolean> {
    return this.db.serial(async () => {
      const old = await this.db.get<{ payload_json: string }>("SELECT payload_json FROM actions WHERE user_id=? AND client_action_id=?", [userId, clientActionId]);
      if (!old) return false;
      if (old.payload_json !== JSON.stringify(z.json().parse(payload))) throw new HubError("idempotency_conflict", 409);
      return true;
    });
  }
  async enqueueAction(userId: string, clientActionId: string, payload: unknown, botId: string, conversationId: string, params: unknown, validate?: TransactionGuard): Promise<void> {
    const value = JSON.stringify(z.json().parse(payload));
    await this.db.transaction(async () => {
      await validate?.();
      await this.requireMember(userId, conversationId);
      await this.requireBot(botId, conversationId);
      const old = await this.db.get<{ payload_json: string }>("SELECT payload_json FROM actions WHERE user_id=? AND client_action_id=?", [userId, clientActionId]);
      if (old) { if (old.payload_json !== value) throw new HubError("idempotency_conflict", 409); return; }
      await this.requireHistoryUnfencedInTransaction(conversationId);
      const target = z.object({ messageId: idSchema }).passthrough().safeParse(params);
      if (target.success && await this.db.get("SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND history_json IS NOT NULL", [target.data.messageId, conversationId])) throw new HubError("history_message_excluded", 409);
      const actionAt = await this.nextMessageCreatedAtInTransaction(conversationId);
      await this.db.run("INSERT INTO actions VALUES(?,?,?)", [userId, clientActionId, value]);
      await this.db.run("INSERT INTO action_deliveries(id,user_id,client_action_id,bot_id,conversation_id,params_json,created_at) VALUES(?,?,?,?,?,?,?)", [newId("action"), userId, clientActionId, botId, conversationId, JSON.stringify(z.json().parse(params)), actionAt]);
    });
  }
  pendingActions(botId: string): Promise<{ id: string; conversation_id: string; params_json: string }[]> {
    return this.db.serial(() => this.db.all("SELECT id,conversation_id,params_json FROM action_deliveries WHERE bot_id=? AND status='pending' ORDER BY created_at,rowid", [botId]));
  }
  async finishAction(id: string, result: Json): Promise<void> {
    await this.db.serial(() => this.db.run("UPDATE action_deliveries SET status='complete',result_json=? WHERE id=? AND status='pending'", [JSON.stringify(result), id]));
  }
}
