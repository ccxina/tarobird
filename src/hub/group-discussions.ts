import { createHash } from "node:crypto";
import { z } from "zod";
import { GROUP_DISCUSSION_PEER_LEASE_MS, groupDiscussionPeerFilesSchema, type GroupDiscussionPeerBinding, type GroupDiscussionPeerFile, type GroupDiscussionPeerFileRequest, type GroupDiscussionPeerLateReply, type GroupDiscussionPeerReceipt, type GroupDiscussionPeerRequest } from "../client-protocol/group-discussion-peer.js";
import { type Block, type HubEvent, type Message } from "../client-protocol/index.js";
import {
  GROUP_DISCUSSION_MAX_MEMBERS, GROUP_DISCUSSION_MAX_STEPS, GROUP_DISCUSSION_MIN_MEMBERS, GROUP_DISCUSSION_PROPOSAL_LIMIT, GROUP_DISCUSSION_SUMMARY_LIMIT, GROUP_DISCUSSION_TEXT_LIMIT, GROUP_DISCUSSION_UNSEEN_NOTE_IDS,
  groupDiscussionControlSchema, groupDiscussionDispatchSchema, groupDiscussionLateReplySchema, groupDiscussionLateTextSchema, groupDiscussionReportSchema, groupDiscussionStartSchema, groupDiscussionNoteSchema, groupStanceSchema, hasVisibleGroupText,
  type GroupDiscussionAction, type GroupDiscussionDispatch, type GroupDiscussionRun, type GroupDiscussionStep, type GroupDiscussionStepResult, type GroupDiscussionView, type GroupStance,
} from "../client-protocol/group-discussion.js";
import { remoteGroupRosterSchema } from "../client-protocol/group-recipients.js";
import { anyRun, isRunActive, nativeRun } from "../client-protocol/run.js";
import { activeAnswerFollowup, answerFollowup } from "../client-protocol/answer-followup.js";
import { queueNotice } from "../client-protocol/queue-notice.js";
import { compatGroupSettings, HubError, type HubStore, type TransactionGuard } from "./store.js";
import { discussionFileDescriptors } from "./group-discussion-files.js";
import { roomTranscriptText } from "./group-room-context.js";
import { messageAttachmentIds } from "../client-protocol/forwarding.js";
import { splitGroupDiscussionOutput } from "../gateway/group-discussion-output.js";

const ACTIVE_SQL = "('running','pausing','paused','ending')";
const TERMINAL = new Set(["completed", "ended", "failed"]);
const SUCCESS = new Set<GroupDiscussionStepResult>(["answered", "partial"]);
const LATE_REPLY_RESULTS = new Set<GroupDiscussionStepResult>(["no_reply", "failed", "remote_timeout"]);
const REFERENCE_CHARS = 8000;
const REFERENCE_TOTAL_CHARS = 40_000;
const NOTE_CHARS = 2000;
/** Entries per turn (the dispatch contract's bound), including an overflow line. */
const NOTE_ENTRIES = 10;
const NOTE_PREVIEW_CHARS = 500;
const MIN_REFERENCE_CHARS = 400;
const BRIEF_STEP_CHARS = 600;
const REQUEST_RETENTION_MS = 30 * 24 * 60 * 60_000;

type RunStatus = "running" | "pausing" | "paused" | "ending" | "completed" | "ended" | "failed";
type PeerSpeaker = { hostId: string; hostName: string; publicKey: string; botId: string; sessionId: string; joinedAt: number; scope: string };
type Participant = { botId: string; name: string; remote?: PeerSpeaker };
type PeerOutbox = { claimed_at: number | null; contacted_at: number | null; stop_at: number | null; recover_at: number | null; files_json: string | null; group_title: string | null };
type PeerRequest = { runId: string; turnId: string; target: PeerSpeaker; input: GroupDiscussionPeerRequest };
type Options = { designatedCapable?: boolean; remoteSpeakersCapable?: boolean };
const PEER_INITIAL_CONTACT_MS = 20_000;
const PEER_STOP_MS = 15_000;
// A receipt can be lost after the receiver renewed its own lease. Leave time
// for that lease and the receiver's bounded stop attempts to settle.
const PEER_RECOVERY_MS = GROUP_DISCUSSION_PEER_LEASE_MS + 25_000;
type Proposal = { id: string; botId: string; text: string; turnId: string };
type RunRow = {
  id: string; group_id: string; conversation_id: string; topic_message_id: string; created_by: string; settings_revision: string;
  mode: "sequential" | "independent"; participants_json: string; left_json: string; max_rounds: number; stage: "blind" | "discussion"; round: number;
  status: RunStatus; pause_reason: string | null; pause_turn_id: string | null; outcome: GroupDiscussionRun["outcome"] | null; conclusion: string | null;
  proposal_json: string | null; proposal_seq: number; revision: number; created_at: number; updated_at: number; finished_at: number | null;
};
type TurnRow = {
  id: string; discussion_id: string; seq: number; round: number; position: number; attempt: number; bot_id: string; blind: number; input_message_id: string;
  context_json: string; state: "active" | "settled"; result: GroupDiscussionStepResult | null; acknowledged: number; report_text: string | null; report_truncated: number;
  stance_json: string | null; stop_requested: number; stop_sent: number; attention: string | null; started: number; created_at: number; settled_at: number | null;
  late_reply_json: string | null;
};
/** `noteIds`: every user note this Bot has been given through this turn
 * (absent in contexts frozen before note tracking). Neither field is dispatched. */
type StoredContext = GroupDiscussionDispatch & { seen: string[]; noteIds?: string[] };
type NoteRow = { id: string; created_at: number; blocks_json: string; quoted_blocks_json: string | null; quoted_author_type: string | null; quoted_sealed: number };
type Live = { live: true; attention?: "approval" | "answer"; running: boolean };
type Classified = Live | { live: false; result: GroupDiscussionStepResult };
type Stop = { botId: string; conversationId: string; messageId: string; turnId: string };
type Work = { events: HubEvent[]; stops: Stop[] };

export interface GroupDiscussionHooks {
  /** `undefined` while the Bot has no attached worker. */
  workerCapable(botId: string, remoteSpeakers?: boolean): boolean | undefined;
  stopping?(): boolean;
  exchangePeer?(target: PeerSpeaker, input: GroupDiscussionPeerRequest): Promise<GroupDiscussionPeerReceipt>;
  receivePeerFiles?(publicKey: string, input: GroupDiscussionPeerBinding, userId: string, files: GroupDiscussionPeerFile[], check: TransactionGuard): Promise<Block[]>;
  roomHistory?(run: { userId: string; conversationId: string; groupId: string; topicMessageId: string }, speaker: string): Promise<GroupDiscussionDispatch["roomHistory"]>;
  /** Stops the engine run executing exactly this input, if it is live. */
  stop(botId: string, conversationId: string, messageId: string): Promise<unknown>;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const peerSpeakerSchema = z.object({ hostId: z.string(), hostName: z.string(), publicKey: z.string(), botId: z.string(), sessionId: z.string(), joinedAt: z.number(), scope: z.string() }).strict();
const participantsSchema = z.array(z.object({ botId: z.string(), name: z.string(), remote: peerSpeakerSchema.optional() }).strict());
const hasPeerSpeaker = (run: RunRow) => participantsSchema.parse(JSON.parse(run.participants_json)).some(participant => participant.remote);
const requireCompatibleClient = (run: RunRow, supported?: boolean) => {
  if (supported === false && hasPeerSpeaker(run)) throw new HubError("group_discussion_cross_host_client_update_required", 409);
};
const proposalSchema = z.object({ id: z.string(), botId: z.string(), text: z.string(), turnId: z.string() }).strict();
const contextSchema = groupDiscussionDispatchSchema.extend({ seen: z.array(z.string()), noteIds: z.array(z.string()).optional() });
const clip = (text: string, limit: number) => text.length > limit ? { text: `${text.slice(0, limit - 1)}…`, truncated: true } : { text, truncated: false };
const stanceOf = (turn: TurnRow): GroupStance | undefined => {
  if (!turn.stance_json) return undefined;
  const parsed = groupStanceSchema.safeParse(JSON.parse(turn.stance_json));
  return parsed.success ? parsed.data : undefined;
};
const failure = (result: GroupDiscussionStepResult | null) => !!result && !SUCCESS.has(result);
const seenProposal = (turn: TurnRow): string | undefined => {
  const context = contextSchema.safeParse(JSON.parse(turn.context_json));
  return context.success && !turn.blind ? context.data.proposal?.id : undefined;
};
const MODE_LABEL = { sequential: "轮流讨论", independent: "独立评议" } as const;
const STANCE_LABEL: Record<GroupStance["stance"] | "none", string> = { propose: "提出提案", agree: "同意", disagree: "不同意", abstain: "弃权", none: "未表态" };

/** The Bot's replies to this input: whether any is still live, and the
 * terminal phases of its foreground run cards. */
export async function readDiscussionReplies(store: HubStore, messageId: string, botId: string): Promise<{ live: boolean; running: boolean; attention?: Live["attention"]; phases: string[]; error: boolean }> {
  const rows = await store.db.all<{ blocks_json: string; status: Message["status"]; reply_to: string; created_at: number; conversation_id: string }>(
    "SELECT blocks_json,status,reply_to,created_at,conversation_id FROM messages WHERE reply_to=? AND author_id=? AND author_type='bot' AND status!='deleted' AND conversation_id=(SELECT conversation_id FROM messages WHERE id=?)", [messageId, botId, messageId]);
  let attention: Live["attention"], live = false, running = false, error = false;
  const phases: string[] = [];
  for (const row of rows) {
    const meta = { authorType: "bot" as const, conversationId: row.conversation_id, replyTo: row.reply_to, createdAt: row.created_at };
    if (["pending", "streaming"].includes(row.status)) live = true;
    if (row.status === "error") error = true;
    for (const block of JSON.parse(row.blocks_json) as Block[]) {
      if (block.type !== "card") continue;
      const summary = anyRun(block);
      if (summary && isRunActive(summary.phase)) {
        live = true; running = true;
        if (summary.phase === "waiting_approval") attention = "approval";
        if (summary.phase === "waiting_answer") attention ??= "answer";
      }
      if (activeAnswerFollowup(answerFollowup(block))) live = true;
      if (["queued", "started"].includes(queueNotice(block, meta)?.state ?? "")) live = true;
      const foreground = nativeRun(block);
      if (foreground) phases.push(foreground.phase);
    }
  }
  return { live, running, ...(attention ? { attention } : {}), phases, error };
}

/** Hub-owned discussion scheduler. Each speaking turn is one ordinary queued
 * input addressed to one Bot in the original group/topic; there is no hidden
 * session or Agent Bus involvement. A turn advances only once, from durable
 * settled state: delivery terminal, the Bot's replies terminal and, for a
 * successful turn, the worker's own report of the completed engine output. */
export class HubGroupDiscussions {
  private readonly peerInFlight = new Set<string>();
  constructor(private readonly store: HubStore, private readonly hooks: GroupDiscussionHooks) {}
  private get db() { return this.store.db; }

  /** Read-only: never settles or advances anything. `known` is the reader's
   * opaque `viewRevision` (legacy run/settings token when nothing is hidden);
   * an unchanged view answers `{unchanged:true}`. `brief` shortens step texts. */
  view(userId: string, conversationId: string, validate?: TransactionGuard, options: Options & { brief?: boolean } = {}): Promise<GroupDiscussionView> {
    return this.read(userId, conversationId, validate, options) as Promise<GroupDiscussionView>;
  }
  read(userId: string, conversationId: string, validate?: TransactionGuard, options: Options & { brief?: boolean; known?: string } = {}): Promise<GroupDiscussionView | { unchanged: true }> {
    return this.db.serial(async () => {
      await validate?.(); await this.store.requireMember(userId, conversationId);
      const conversation = await this.store.conversationInTransaction(conversationId);
      if (conversation.type !== "group") throw new HubError("group_required");
      const groupId = conversation.parentId ?? conversation.id;
      const settings = compatGroupSettings(await this.store.groupSettingsInTransaction(groupId, conversationId), options.designatedCapable ?? true, options.remoteSpeakersCapable);
      let row = await this.db.get<RunRow>(`SELECT * FROM group_discussions WHERE group_id=? AND status IN ${ACTIVE_SQL}`, [groupId]);
      if (row && !await this.db.get("SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_type='user' AND member_id=?", [row.conversation_id, userId])) row = undefined;
      row ??= await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE conversation_id=? ORDER BY created_at DESC,id DESC LIMIT 1", [conversationId]);
      if (row && options.remoteSpeakersCapable === false && hasPeerSpeaker(row)) row = undefined;
      // Personal history deletion changes this reader's notes without changing
      // the shared run revision (which is also the scheduler's control CAS).
      // Count within the indexed conversation/time range, not the whole history.
      const hidden = row ? (await this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM messages m
        JOIN message_deletions d ON d.message_id=m.id AND d.user_id=?
        WHERE m.conversation_id=? AND m.created_at>=? AND m.created_at<=?`,
      [userId, row.conversation_id, row.created_at, row.finished_at ?? Number.MAX_SAFE_INTEGER]))!.n : 0;
      const remoteMembers = remoteGroupRosterSchema.parse(
        (await this.store.loadActiveRemoteMembersInTransaction(conversationId, groupId))
          .map(member => ({ memberKey: member.member_key, name: member.name_snapshot, hostName: member.host_name })),
      );
      const rosterRevision = remoteMembers.length ? `.m${digest(remoteMembers).slice(0, 32)}` : "";
      const responderRevision = settings.designatedMemberKey ? `.s${digest(settings.designatedMemberKey).slice(0, 24)}` : "";
      const viewRevision = `${row ? `${row.id}.r${row.revision}` : "none"}.${settings.revision}${hidden ? `.d${hidden}` : ""}${rosterRevision}${responderRevision}`;
      if (options.known !== undefined && options.known === viewRevision) return { unchanged: true as const };
      return { settings, run: row ? await this.runView(row, userId, options.brief) : null, viewRevision, remoteMembers };
    });
  }
  /** One step with its complete text, for a reader of the run's conversation. */
  step(userId: string, conversationId: string, runId: string, stepId: string, validate?: TransactionGuard, options: Options = {}): Promise<GroupDiscussionStep> {
    return this.db.serial(async () => {
      await validate?.(); await this.store.requireMember(userId, conversationId);
      const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=? AND (conversation_id=? OR group_id=?)", [runId, conversationId, conversationId]);
      if (!run) throw new HubError("group_discussion_not_found", 404);
      await this.store.requireMember(userId, run.conversation_id);
      requireCompatibleClient(run, options.remoteSpeakersCapable);
      const step = (await this.runView(run, userId)).steps.find(item => item.id === stepId);
      if (!step) throw new HubError("group_discussion_step_not_found", 404);
      return step;
    });
  }

  async start(userId: string, conversationId: string, raw: unknown, validate?: TransactionGuard, options: Options = {}): Promise<GroupDiscussionView> {
    const input = groupDiscussionStartSchema.parse(raw);
    const runId = `gd_${digest([userId, input.requestId]).slice(0, 32)}`;
    // Older receipts hash without the recovery fields, so their replays still match.
    const payload = digest(["start", conversationId, input.revision, input.text, input.attachments ?? [], ...(input.replyTo ? [input.replyTo] : []),
      ...(input.participants || input.supersedes ? [input.participants ?? null, input.supersedes?.runId ?? null] : [])]);
    const result = await this.db.transaction(async (): Promise<Work & { value: GroupDiscussionView }> => {
      await validate?.(); await this.store.requireMember(userId, conversationId);
      if (await this.replayed(userId, input.requestId, "start", payload)) return { value: await this.viewInTransaction(userId, conversationId, runId, options), events: [], stops: [] };
      // Keep exact old receipts replayable; only new requests need visible text.
      if (!hasVisibleGroupText(input.text)) throw new HubError("group_discussion_empty_topic");
      const conversation = await this.store.conversationInTransaction(conversationId);
      if (conversation.type !== "group") throw new HubError("group_required");
      if (conversation.archived || conversation.parentId && (await this.store.conversationInTransaction(conversation.parentId)).archived) throw new HubError("conversation_archived", 409);
      const groupId = conversation.parentId ?? conversation.id;
      const settings = await this.store.groupSettingsInTransaction(groupId, conversationId);
      // The start names the exact settings the user saw. A mode, order, round or
      // membership change on another device rejects the whole start atomically.
      if (settings.revision !== input.revision) throw new HubError("group_settings_conflict", 409);
      const { policy } = settings;
      if (policy.mode !== "sequential" && policy.mode !== "independent") throw new HubError("group_discussion_mode_required", 409);
      // An explicit speaker selection narrows this run only; the saved order
      // still decides who speaks when. Omitted means every member.
      if (input.participants?.some(botId => !policy.botOrder.includes(botId))) throw new HubError("group_discussion_participants_invalid", 409);
      const speakers = input.participants ? policy.botOrder.filter(botId => input.participants!.includes(botId)) : policy.botOrder;
      if (speakers.length < GROUP_DISCUSSION_MIN_MEMBERS || speakers.length > GROUP_DISCUSSION_MAX_MEMBERS) throw new HubError("group_discussion_member_count", 409);
      const owner = (await this.db.get<{ role: string }>("SELECT role FROM users WHERE id=?", [userId]))?.role === "owner";
      const participants: Participant[] = [];
      const scope = await this.store.groupMemberScopeInTransaction(conversationId, groupId);
      const mixed = speakers.some(botId => botId.startsWith("remote:"));
      if (mixed && options.remoteSpeakersCapable === false) throw new HubError("group_discussion_cross_host_client_update_required", 409);
      for (const botId of speakers) {
        if (botId.startsWith("remote:")) {
          const remote = await this.remoteSpeaker(scope, botId);
          if (!remote || !this.hooks.exchangePeer) throw new HubError("group_discussion_participant_unavailable", 409);
          const member = (await this.store.loadActiveRemoteMembersInTransaction(conversationId, groupId)).find(member => member.member_key === botId);
          if (!member) throw new HubError("group_discussion_participant_unavailable", 409);
          participants.push({ botId, name: member.name_snapshot, remote });
          continue;
        }
        const bot = await this.db.get<{ name: string }>("SELECT name FROM bots WHERE id=? AND deleted_at IS NULL", [botId]);
        if (!bot || !conversation.botIds.includes(botId)) throw new HubError("bot_not_found", 404);
        // Same rule as creating a group: starting runs every participant for this user.
        if (!owner && !await this.db.get("SELECT 1 FROM bot_grants WHERE user_id=? AND bot_id=?", [userId, botId])) throw new HubError("bot_forbidden", 403);
        if (this.hooks.workerCapable(botId, mixed) === false) throw new HubError("group_discussion_worker_update_required", 409);
        participants.push({ botId, name: bot.name.slice(0, 256) });
      }
      const work: Work = { events: [], stops: [] };
      if (input.supersedes) await this.supersede(userId, conversationId, input.supersedes.runId, work, options);
      if (await this.db.get(`SELECT 1 FROM group_discussions WHERE group_id=? AND status IN ${ACTIVE_SQL}`, [groupId])) throw new HubError("group_discussion_active", 409);
      const topic = await this.store.sendMessageInTransaction(userId, { conversationId, clientMsgId: `gdtopic_${runId.slice(3)}`, text: input.text, attachments: input.attachments ?? [], previewUrl: null,
        ...(input.replyTo ? { replyTo: input.replyTo } : {}), groupDiscussion: { runId, role: "topic", mode: policy.mode } });
      if (topic.duplicate) throw new HubError("idempotency_conflict", 409);
      const now = Date.now(), stage = policy.mode === "independent" ? "blind" : "discussion";
      await this.db.run(`INSERT INTO group_discussions(id,group_id,conversation_id,topic_message_id,created_by,settings_revision,mode,participants_json,max_rounds,stage,round,status,revision,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,1,'running',1,?,?)`, [runId, groupId, conversationId, topic.message.id, userId, settings.revision, policy.mode, JSON.stringify(participants), policy.maxRounds, stage, now, now]);
      const run = (await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=?", [runId]))!;
      const events = work.events;
      if (topic.event) events.push(topic.event);
      // Independent first round: every participant receives only the topic, at once.
      const positions = stage === "blind" ? participants.map((_, index) => index) : [0];
      for (const position of positions) events.push(await this.createTurn(run, 1, position, 1, stage === "blind"));
      await this.remember(userId, input.requestId, "start", payload, runId);
      await this.db.run("DELETE FROM group_discussion_requests WHERE created_at<?", [now - REQUEST_RETENTION_MS]);
      await this.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [now, userId, "group.discussion_started", JSON.stringify({ runId, groupId, conversationId, mode: policy.mode, participants: participants.length, maxRounds: policy.maxRounds,
        ...(input.participants ? { selected: true } : {}), ...(input.supersedes ? { supersedes: input.supersedes.runId } : {}) })]);
      events.push(await this.store.discussionEventInTransaction(conversationId, { runId, revision: "r1" }));
      return { value: await this.viewInTransaction(userId, conversationId, runId, options), ...work };
    });
    this.after(result);
    return result.value;
  }
  /** A new topic replaces a paused run in the same transaction. Only a paused
   * run with nothing handed to a worker ends at once; a live speaker first needs
   * End and its terminal evidence, so it is rejected here, never left running.
   * A run that already ended (e.g. on another device) is no longer the run the
   * user chose to replace: refuse, so the draft is reconsidered rather than
   * silently becoming a plain new start. Replays were answered before this. */
  private async supersede(userId: string, conversationId: string, runId: string, work: Work, options: Options): Promise<void> {
    const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=? AND conversation_id=?", [runId, conversationId]);
    if (!run) throw new HubError("group_discussion_not_found", 404);
    requireCompatibleClient(run, options.remoteSpeakersCapable);
    if (!await this.canControl(run, userId)) throw new HubError("group_discussion_control_forbidden", 403);
    if (TERMINAL.has(run.status)) throw new HubError("group_discussion_not_active", 409);
    if (run.status !== "paused" || (await this.speaking(await this.turns(run.id))).length) throw new HubError("group_discussion_active", 409);
    await this.apply(run, userId, "end", work);
    if (!TERMINAL.has((await this.db.get<{ status: RunStatus }>("SELECT status FROM group_discussions WHERE id=?", [run.id]))!.status)) throw new HubError("group_discussion_active", 409);
  }

  /** A supplemental composer message is bound to an exact live discussion.
   * It cannot become a broadcast after a delayed send or a settings change. */
  async note(userId: string, conversationId: string, runId: string, raw: unknown, validate?: TransactionGuard, options: Options = {}): Promise<GroupDiscussionView> {
    const input = groupDiscussionNoteSchema.parse(raw);
    const payload = digest(["note", conversationId, runId, input.text, input.attachments, input.replyTo ?? null,
      ...(input.then || input.ifRunning ? [input.then ?? null, input.revision ?? null, !!input.ifRunning] : [])]);
    const result = await this.db.transaction(async (): Promise<Work & { value: GroupDiscussionView }> => {
      await validate?.(); await this.store.requireMember(userId, conversationId);
      if (await this.replayed(userId, input.requestId, "note", payload)) return { value: await this.viewInTransaction(userId, conversationId, runId, options), events: [], stops: [] };
      if (!hasVisibleGroupText(input.text) && !input.attachments.length) throw new HubError("empty_message");
      const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=? AND conversation_id=?", [runId, conversationId]);
      if (!run || !["running", "pausing", "paused"].includes(run.status)) throw new HubError("group_discussion_not_active", 409);
      requireCompatibleClient(run, options.remoteSpeakersCapable);
      // A note written against a running view must not silently wait in a run
      // another device has paused meanwhile.
      if (input.ifRunning && run.status !== "running") throw new HubError("group_discussion_paused", 409);
      // "Add and continue" is one decision: the note and the control commit
      // together or not at all, under the control API's own CAS and permission.
      if (input.then) {
        if (!await this.canControl(run, userId)) throw new HubError("group_discussion_control_forbidden", 403);
        if (`r${run.revision}` !== input.revision) throw new HubError("group_discussion_conflict", 409);
      }
      const note = await this.store.sendMessageInTransaction(userId, { conversationId, clientMsgId: `gdnote_${digest([userId, input.requestId]).slice(0, 32)}`, text: input.text, attachments: input.attachments,
        ...(input.replyTo ? { replyTo: input.replyTo } : {}), parallelCapable: false, designatedCapable: false });
      const work: Work = { events: note.event ? [note.event] : [], stops: [] };
      await this.remember(userId, input.requestId, "note", payload, runId);
      if (input.then) await this.apply(run, userId, input.then, work);
      // Readers' note counts change with the run view.
      else await this.bump(run, work);
      return { value: await this.viewInTransaction(userId, conversationId, runId, options), ...work };
    });
    this.after(result);
    return result.value;
  }

  async control(userId: string, conversationId: string, runId: string, raw: unknown, validate?: TransactionGuard, options: Options = {}): Promise<GroupDiscussionView> {
    const input = groupDiscussionControlSchema.parse(raw);
    const payload = digest(["control", runId, input.action, input.revision]);
    const result = await this.db.transaction(async (): Promise<Work & { value: GroupDiscussionView }> => {
      await validate?.(); await this.store.requireMember(userId, conversationId);
      // A topic's run may also be addressed through its root group, which is
      // where the group-level status is read; membership of the run's own
      // conversation is still required.
      const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=? AND (conversation_id=? OR group_id=?)", [runId, conversationId, conversationId]);
      if (!run) throw new HubError("group_discussion_not_found", 404);
      await this.store.requireMember(userId, run.conversation_id);
      requireCompatibleClient(run, options.remoteSpeakersCapable);
      if (!await this.canControl(run, userId)) throw new HubError("group_discussion_control_forbidden", 403);
      const view = async () => this.viewInTransaction(userId, run.conversation_id, runId, options);
      if (await this.replayed(userId, input.requestId, "control", payload)) return { value: await view(), events: [], stops: [] };
      const done = await this.alreadyDone(run, input.action);
      // A stale view may still ask for a state that already holds. End and
      // pause never create work, so the exact run identity suffices for them:
      // dispatch/attention updates cannot make Stop fail. Pause still applies
      // only to a running run. Resume and retry create turns and keep the CAS.
      if (`r${run.revision}` !== input.revision && !done && !(input.action === "end" || input.action === "pause" && run.status === "running")) throw new HubError("group_discussion_conflict", 409);
      const work: Work = { events: [], stops: [] };
      if (!done) await this.apply(run, userId, input.action, work);
      await this.remember(userId, input.requestId, "control", payload, runId);
      return { value: await view(), ...work };
    });
    this.after(result);
    return result.value;
  }

  /** Metadata for one dispatched input; undefined for any other message. */
  dispatch(botId: string, messageId: string, remoteWorkerCapable = false): Promise<GroupDiscussionDispatch | undefined> {
    return this.db.serial(async () => {
      const turn = await this.db.get<TurnRow>("SELECT * FROM group_discussion_turns WHERE input_message_id=? AND bot_id=?", [messageId, botId]);
      if (!turn) return undefined;
      const { seen: _seen, noteIds: _noteIds, ...context } = contextSchema.parse(JSON.parse(turn.context_json));
      if (remoteWorkerCapable) return groupDiscussionDispatchSchema.parse(context);
      const { roomHistory: _history, topicQuote: _quote, ...legacy } = context;
      return groupDiscussionDispatchSchema.parse(legacy);
    });
  }
  /** The reporting worker's own completed output for its dispatched turn. */
  async report(botId: string, raw: unknown): Promise<void> {
    const input = groupDiscussionReportSchema.parse(raw);
    await this.db.transaction(async () => {
      const turn = await this.db.get<TurnRow>("SELECT * FROM group_discussion_turns WHERE id=? AND input_message_id=? AND bot_id=?", [input.turnId, input.messageId, botId]);
      if (!turn) throw new HubError("group_discussion_turn_forbidden", 403);
      if (turn.state !== "active" || turn.stop_requested) return;
      const delivery = await this.db.get<{ status: string; dispatched: number }>("SELECT status,dispatched FROM deliveries WHERE message_id=? AND bot_id=?", [turn.input_message_id, botId]);
      if (!delivery?.dispatched || !["pending", "accepted"].includes(delivery.status)) return;
      // One report per turn: the speaker's primary answer and position. A later
      // repair call inside the same turn (e.g. artifact delivery) never replaces it.
      await this.db.run("UPDATE group_discussion_turns SET report_text=?,report_truncated=?,stance_json=? WHERE id=? AND state='active' AND report_text IS NULL",
        [input.text, Number(!!input.truncated), input.stance ? JSON.stringify(input.stance) : null, turn.id]);
    });
  }
  async lateReply(botId: string, raw: unknown): Promise<void> {
    const input = groupDiscussionLateReplySchema.parse(raw);
    const work = await this.db.transaction(async () => {
      const turn = await this.db.get<TurnRow>("SELECT * FROM group_discussion_turns WHERE id=? AND input_message_id=? AND bot_id=?", [input.turnId, input.messageId, botId]);
      if (!turn) throw new HubError("group_discussion_turn_forbidden", 403);
      const work: Work = { events: [], stops: [] };
      const dispatched = await this.db.get("SELECT 1 FROM deliveries WHERE message_id=? AND bot_id=? AND dispatched=1 AND status IN ('pending','accepted')", [input.messageId, botId]);
      if (dispatched) await this.storeLateReply(turn, input, work);
      return work;
    });
    this.after(work);
  }

  async receivePeerLateReply(peerKey: string, input: GroupDiscussionPeerLateReply): Promise<void> {
    const work = await this.db.transaction(async () => {
      const { binding } = input;
      const turn = await this.db.get<TurnRow>("SELECT * FROM group_discussion_turns WHERE id=? AND discussion_id=?", [binding.turnId, binding.runId]);
      const run = turn && await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=? AND group_id=? AND conversation_id=?", [binding.runId, binding.groupId, binding.conversationId]);
      if (!run || !turn) throw new HubError("group_discussion_peer_scope_mismatch", 403);
      const participant = participantsSchema.parse(JSON.parse(run.participants_json))[turn.position];
      const remote = participant?.remote;
      if (turn.bot_id !== participant?.botId || remote?.publicKey !== peerKey
        || remote.botId !== binding.botId || remote.sessionId !== binding.sessionId) throw new HubError("group_discussion_peer_scope_mismatch", 403);
      const dispatched = await this.db.get("SELECT 1 FROM group_discussion_peer_outbox WHERE turn_id=? AND claimed_at IS NOT NULL", [turn.id]);
      const work: Work = { events: [], stops: [] };
      if (dispatched) await this.storeLateReply(turn, input, work);
      return work;
    });
    this.after(work);
  }

  private async storeLateReply(turn: TurnRow, input: z.infer<typeof groupDiscussionLateTextSchema>, work: Work): Promise<void> {
    if (turn.stop_requested || turn.report_text !== null || turn.late_reply_json || (turn.result && !LATE_REPLY_RESULTS.has(turn.result))) return;
    const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=?", [turn.discussion_id]);
    if (!run || run.status === "ending" || run.outcome === "stopped" || !await this.participantAvailable(run, turn.bot_id)) return;
    const text = splitGroupDiscussionOutput(input.text).text.trim();
    if (!hasVisibleGroupText(text)) return;
    const late = { text, ...(input.truncated ? { truncated: true } : {}) };
    await this.db.run("UPDATE group_discussion_turns SET late_reply_json=? WHERE id=?", [JSON.stringify(late), turn.id]);
    // Visibility changes only. The receipt can race settlement but is shown
    // only once the original turn has a durable unsuccessful outcome.
    if (turn.state === "settled") await this.bump(run, work);
  }
  /** After an acknowledgement, failure receipt or reply publication for an input. */
  async settleInput(botId: string, messageId: string, failure?: "interrupted" | "failed"): Promise<void> {
    const result = await this.db.transaction(async () => {
      const turn = await this.db.get<{ discussion_id: string }>("SELECT discussion_id FROM group_discussion_turns WHERE input_message_id=? AND bot_id=? AND state='active'", [messageId, botId]);
      const work: Work = { events: [], stops: [] };
      if (turn) await this.progress(turn.discussion_id, work, failure ? new Map([[messageId, failure]]) : undefined);
      return work;
    });
    this.after(result);
  }
  /** Cheap filter for every Bot publication; only replies that can change a
   * live turn's outcome or deliver a pending Stop do any work. */
  async published(botId: string, message: Message): Promise<void> {
    if (!message.replyTo) return;
    const turn = await this.db.serial(() => this.db.get<{ stop_requested: number; stop_sent: number; attention: string | null; started: number }>("SELECT stop_requested,stop_sent,attention,started FROM group_discussion_turns WHERE input_message_id=? AND bot_id=? AND state='active'", [message.replyTo!, botId]));
    if (!turn) return;
    // Waiting for an approval/answer (or no longer waiting) is shown to users.
    const phases = message.blocks.flatMap(block => block.type === "card" ? anyRun(block)?.phase ?? [] : []);
    const attention = phases.includes("waiting_approval") ? "approval" : phases.includes("waiting_answer") ? "answer" : null;
    if (["complete", "error", "deleted"].includes(message.status) || turn.stop_requested && !turn.stop_sent || (phases.length && attention !== turn.attention) || !turn.started && phases.some(isRunActive)) await this.settleInput(botId, message.replyTo);
  }
  /** An input reached its worker, where it may still wait in the Core queue. */
  async markDispatched(botId: string, messageId: string): Promise<void> {
    const result = await this.db.transaction(async () => {
      const turn = await this.db.get<{ discussion_id: string }>("SELECT discussion_id FROM group_discussion_turns WHERE input_message_id=? AND bot_id=? AND state='active'", [messageId, botId]);
      const work: Work = { events: [], stops: [] };
      if (turn) await this.progress(turn.discussion_id, work, undefined, true);
      return work;
    });
    this.after(result);
  }
  /** Deletion, membership loss or a recovered worker can settle many inputs.
   * On worker attachment, a Stop requested for an ending run is re-sent if the
   * turn's own run card is still live (the earlier call may have been lost). */
  async settleBot(botId: string, attached = false): Promise<void> {
    const result = await this.db.transaction(async () => {
      const work: Work = { events: [], stops: [] };
      if (attached) await this.db.run("UPDATE group_discussion_turns SET stop_sent=0 WHERE bot_id=? AND state='active' AND stop_requested=1", [botId]);
      // Also every active run that merely lists this Bot: a deleted or removed
      // future speaker must be retired before it is scheduled.
      const runs = await this.db.all<{ id: string }>(`SELECT DISTINCT id FROM (SELECT discussion_id AS id FROM group_discussion_turns WHERE bot_id=? AND state='active'
        UNION SELECT d.id FROM group_discussions d, json_each(d.participants_json) p WHERE d.status IN ${ACTIVE_SQL} AND json_extract(p.value,'$.botId')=?)`, [botId, botId]);
      for (const { id } of runs) await this.progress(id, work);
      return work;
    });
    this.after(result);
  }
  /** Startup reconciliation: settled deliveries whose result was not yet
   * applied advance exactly once; nothing uncertain is replayed. */
  async reconcile(): Promise<void> {
    const result = await this.db.transaction(async () => {
      const work: Work = { events: [], stops: [] };
      for (const { id } of await this.db.all<{ id: string }>(`SELECT id FROM group_discussions WHERE status IN ${ACTIVE_SQL}`)) await this.progress(id, work);
      return work;
    });
    this.after(result);
  }
  /** Lease and poll each signed remote input independently. SQLite holds the
   * write fence for claim/pause/remove; no peer I/O holds the database queue. */
  async syncPeerTurns(): Promise<void> {
    if (!this.hooks.exchangePeer || this.hooks.stopping?.()) return;
    const prepared = await this.db.transaction(async () => {
      const work: Work = { events: [], stops: [] };
      const pending = await this.db.all<{ id: string; discussion_id: string }>(`SELECT t.id,t.discussion_id
        FROM group_discussion_peer_outbox x JOIN group_discussion_turns t ON t.id=x.turn_id JOIN group_discussions r ON r.id=t.discussion_id
        WHERE t.state='active' AND r.status IN ${ACTIVE_SQL} AND x.poll_after<=?
          AND (x.claimed_at IS NOT NULL OR r.status='running') ORDER BY x.poll_after LIMIT 32`, [Date.now()]);
      const requests: PeerRequest[] = [];
      for (const { id, discussion_id } of pending) {
        if (this.peerInFlight.has(id)) continue;
        const request = await this.preparePeerTurn(discussion_id, id, work);
        if (request) requests.push(request);
      }
      return { requests, work };
    });
    this.after(prepared.work);
    await Promise.all(prepared.requests.map(async request => {
      this.peerInFlight.add(request.turnId);
      try {
        let receipt: GroupDiscussionPeerReceipt | undefined;
        let problem: unknown;
        let files: Block[] = [];
        try {
          receipt = await this.hooks.exchangePeer!(request.target, request.input);
          if (request.input.action !== "stop" && receipt.status === "settled" && receipt.files?.length &&
            (receipt.result === "answered" || receipt.result === "partial") && JSON.stringify(receipt.binding) === JSON.stringify(request.input.binding)) {
            files = await this.receivePeerReplyFiles(request, receipt.files);
          }
        } catch (error) { problem = error; }
        await this.settlePeerTurn(request, receipt, problem, files);
      } finally { this.peerInFlight.delete(request.turnId); }
    }));
  }

  private async turnDispatched(turn: TurnRow): Promise<boolean> {
    if (turn.bot_id.startsWith("remote:")) {
      return !!(await this.db.get<PeerOutbox>("SELECT claimed_at FROM group_discussion_peer_outbox WHERE turn_id=?", [turn.id]))?.claimed_at;
    }
    return !!(await this.db.get<{ dispatched: number }>("SELECT dispatched FROM deliveries WHERE message_id=? AND bot_id=?", [turn.input_message_id, turn.bot_id]))?.dispatched;
  }

  private async preparePeerTurn(runId: string, turnId: string, work: Work): Promise<PeerRequest | undefined> {
    const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=?", [runId]);
    const turn = await this.db.get<TurnRow>("SELECT * FROM group_discussion_turns WHERE id=? AND state='active'", [turnId]);
    const row = await this.db.get<PeerOutbox>("SELECT * FROM group_discussion_peer_outbox WHERE turn_id=?", [turnId]);
    if (!run || TERMINAL.has(run.status) || !turn || !row) return;
    const time = Date.now();
    const available = await this.participantAvailable(run, turn.bot_id) && !await this.archived(run);
    const target = participantsSchema.parse(JSON.parse(run.participants_json))[turn.position]?.remote;
    if (!target || !row.claimed_at && !available) {
      await this.finishPeerTurn(run, turn, "unavailable", work);
      return;
    }
    if (!row.claimed_at && run.status !== "running") return;
    // Valid status receipts renew contact even while the speaker is waiting
    // for approval. The lease bounds silence, not the lifetime of a live turn.
    const timedOut = !!row.claimed_at && (row.contacted_at
      ? time - row.contacted_at >= GROUP_DISCUSSION_PEER_LEASE_MS : time - row.claimed_at >= PEER_INITIAL_CONTACT_MS);
    const stopping = !!(turn.stop_requested || !available);
    const recovering = !stopping && !!(row.recover_at || timedOut);
    const recoverAt = recovering ? row.recover_at ?? time : null;
    if (stopping && row.stop_at && time - row.stop_at >= PEER_STOP_MS) {
      await this.finishPeerTurn(run, turn, !available ? "unavailable" : row.contacted_at ? "remote_timeout" : "remote_unreachable", work);
      return;
    }
    if (recoverAt && time - recoverAt >= PEER_RECOVERY_MS) {
      await this.finishPeerTurn(run, turn, row.contacted_at ? "remote_timeout" : "remote_unreachable", work);
      return;
    }
    await this.db.run("UPDATE group_discussion_peer_outbox SET claimed_at=COALESCE(claimed_at,?),stop_at=?,recover_at=?,poll_after=? WHERE turn_id=?",
      [time, stopping ? row.stop_at ?? time : null, recoverAt, time + (recovering ? 5000 : row.contacted_at ? 1500 : 750), turnId]);
    if (!row.claimed_at) await this.bump(run, work);
    const binding: GroupDiscussionPeerBinding = { groupId: run.group_id, conversationId: run.conversation_id, runId, turnId,
      botId: target.botId, sessionId: target.sessionId };
    if (stopping) return { runId, turnId, target, input: { action: "stop", binding } };
    if (recovering) return { runId, turnId, target, input: { action: "recover", binding } };
    if (row.contacted_at) return { runId, turnId, target, input: { action: "status", binding } };
    const { seen: _seen, noteIds: _noteIds, ...context } = contextSchema.parse(JSON.parse(turn.context_json));
    const groupTitle = row.group_title ?? (await this.store.conversationInTransaction(run.conversation_id)).title;
    let files: GroupDiscussionPeerFile[];
    if (row.files_json) files = groupDiscussionPeerFilesSchema.parse(JSON.parse(row.files_json));
    else {
      try { files = await this.inputFiles(run, turn); }
      catch {
        await this.finishPeerTurn(run, turn, "remote_attachment_failed", work);
        return;
      }
      // Freeze a manifest before allowing this peer to request any bytes.
      await this.db.run("UPDATE group_discussion_peer_outbox SET files_json=?,group_title=? WHERE turn_id=?", [JSON.stringify(files), groupTitle, turn.id]);
    }
    return { runId, turnId, target, input: { action: "deliver", binding, groupTitle, context, ...(files.length ? { files } : {}) } };
  }

  private async inputFiles(run: RunRow, turn: TurnRow): Promise<GroupDiscussionPeerFile[]> {
    const message = await this.store.queuedMessageInTransaction(turn.input_message_id);
    const topic = await this.store.queuedMessageInTransaction(run.topic_message_id);
    const quote = await this.remoteTopicQuote(run, topic, turn.bot_id);
    const shares = [message, topic, ...(quote ? [quote] : [])];
    return discussionFileDescriptors(this.store, run.conversation_id, shares.flatMap(shared => [...messageAttachmentIds(shared.blocks)]));
  }

  private async remoteTopicQuote(run: RunRow, topic: Message, speaker: string): Promise<Message | undefined> {
    if (!topic.replyTo) return;
    try {
      const quote = await this.store.messageForUserInTransaction(run.created_by, topic.replyTo);
      await this.store.requireUnsealedInTransaction(speaker, [quote.id]);
      return quote.conversationId === run.conversation_id && quote.status !== "deleted" ? quote : undefined;
    } catch (error) {
      if (error instanceof HubError && (error.status === 404 || error.code === "group_discussion_sealed")) return;
      throw error;
    }
  }

  async authorizeInputFile(peerKey: string, request: GroupDiscussionPeerFileRequest) {
    return this.db.serial(async () => {
      const { binding } = request;
      const { run, turn } = await this.requireRemoteFileTurn(binding, peerKey);
      const row = await this.db.get<PeerOutbox>("SELECT * FROM group_discussion_peer_outbox WHERE turn_id=?", [turn.id]);
      const file = row?.files_json && groupDiscussionPeerFilesSchema.parse(JSON.parse(row.files_json)).find(file => file.id === request.fileId);
      if (!row?.claimed_at || row.recover_at || !file) throw new HubError("group_discussion_peer_scope_mismatch", 403);
      return { file, userId: run.created_by };
    });
  }

  private async requireRemoteFileTurn(binding: GroupDiscussionPeerBinding, peerKey: string) {
    if (this.hooks.stopping?.()) throw new HubError("hub_stopping", 503);
    const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=?", [binding.runId]);
    const turn = await this.db.get<TurnRow>("SELECT * FROM group_discussion_turns WHERE id=? AND discussion_id=? AND state='active'", [binding.turnId, binding.runId]);
    if (!run || !turn || run.group_id !== binding.groupId || run.conversation_id !== binding.conversationId || run.status === "ending" ||
      TERMINAL.has(run.status) || turn.stop_requested || !await this.participantAvailable(run, turn.bot_id) || await this.archived(run)) {
      throw new HubError("group_discussion_peer_scope_mismatch", 403);
    }
    const target = participantsSchema.parse(JSON.parse(run.participants_json))[turn.position]?.remote;
    if (!target || target.publicKey !== peerKey || target.botId !== binding.botId || target.sessionId !== binding.sessionId) {
      throw new HubError("group_discussion_peer_scope_mismatch", 403);
    }
    const relay = await this.db.get<PeerOutbox>("SELECT claimed_at,stop_at FROM group_discussion_peer_outbox WHERE turn_id=?", [turn.id]);
    if (!relay?.claimed_at || relay.stop_at)
      throw new HubError("group_discussion_peer_scope_mismatch", 403);
    await this.store.requireMember(run.created_by, run.conversation_id);
    return { run, turn };
  }

  private async receivePeerReplyFiles(request: PeerRequest, files: GroupDiscussionPeerFile[]): Promise<Block[]> {
    const binding = request.input.binding;
    const check = () => this.requireRemoteFileTurn(binding, request.target.publicKey);
    const userId = (await this.db.serial(check)).run.created_by;
    if (!this.hooks.receivePeerFiles) throw new HubError("group_discussion_remote_attachment_failed", 409);
    try { return await this.hooks.receivePeerFiles(request.target.publicKey, binding, userId, files, check); }
    catch (error) {
      if (error instanceof HubError && (error.status >= 500 || error.status === 429 || error.code === "group_discussion_peer_scope_mismatch")) throw error;
      throw new HubError("group_discussion_remote_attachment_failed", 409);
    }
  }

  private async settlePeerTurn(request: PeerRequest, receipt: GroupDiscussionPeerReceipt | undefined, error: unknown, files: Block[]): Promise<void> {
    const work = await this.db.transaction(async (): Promise<Work> => {
      const work: Work = { events: [], stops: [] };
      const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=?", [request.runId]);
      const turn = await this.db.get<TurnRow>("SELECT * FROM group_discussion_turns WHERE id=? AND discussion_id=? AND state='active'", [request.turnId, request.runId]);
      if (!run || !turn || TERMINAL.has(run.status)) return work;
      const available = await this.participantAvailable(run, turn.bot_id) && !await this.archived(run);
      if ((!available || turn.stop_requested) && request.input.action !== "stop") {
        await this.db.run("UPDATE group_discussion_peer_outbox SET poll_after=0 WHERE turn_id=?", [turn.id]);
        return work;
      }
      if (error instanceof HubError && request.input.action !== "stop") {
        const result = error.code === "group_discussion_worker_update_required" ? "worker_update_required"
          : error.code === "group_discussion_remote_host_update_required" ? "remote_host_update_required"
          : error.code === "group_discussion_remote_unavailable" ? "unavailable"
          : error.code === "group_discussion_remote_attachment_failed" && error.status < 500 && error.status !== 429 ? "remote_attachment_failed" : undefined;
        if (result) await this.finishPeerTurn(run, turn, result, work);
        return work;
      }
      if (error || !receipt || JSON.stringify(receipt.binding) !== JSON.stringify(request.input.binding)) return work;
      if (receipt.status === "missing") {
        if (request.input.action === "status") await this.finishPeerTurn(run, turn, "interrupted", work);
        return work;
      }
      const prior = await this.db.get<PeerOutbox>("SELECT * FROM group_discussion_peer_outbox WHERE turn_id=?", [turn.id]);
      if (receipt.status === "active") {
        if (request.input.action === "stop" || request.input.action === "recover") return work;
        await this.db.run("UPDATE group_discussion_peer_outbox SET contacted_at=? WHERE turn_id=?", [Date.now(), turn.id]);
        if (Number(receipt.running) !== turn.started || (receipt.attention ?? null) !== turn.attention) {
          await this.db.run("UPDATE group_discussion_turns SET started=?,attention=? WHERE id=?", [Number(receipt.running), receipt.attention ?? null, turn.id]);
          await this.bump(run, work);
        }
        return work;
      }
      const result = request.input.action === "stop" ? !available ? "unavailable" : receipt.result === "interrupted" ? "interrupted" : "stopped"
        : request.input.action === "recover" && (receipt.result === "stopped" || receipt.result === "remote_timeout")
          ? prior?.contacted_at ? "remote_timeout" : "remote_unreachable"
          : receipt.result;
      await this.finishPeerTurn(run, turn, result, work, request.input.action === "stop" ? undefined : receipt.report, files);
      return work;
    });
    this.after(work);
  }

  private async finishPeerTurn(run: RunRow, turn: TurnRow, result: GroupDiscussionStepResult, work: Work,
    report?: { text: string; truncated?: boolean; stance?: GroupStance }, files: Block[] = []): Promise<void> {
    if (SUCCESS.has(result) && !report?.text.trim()) result = "no_reply";
    const stance = report?.stance ? JSON.stringify(report.stance) : null;
    await this.db.run(`UPDATE group_discussion_turns SET state='settled',result=?,attention=NULL,settled_at=?,report_text=?,report_truncated=?,stance_json=?
      WHERE id=? AND state='active'`, [result, Date.now(), report?.text ?? null, Number(!!report?.truncated), stance, turn.id]);
    if (SUCCESS.has(result) && report) {
      const remote = participantsSchema.parse(JSON.parse(run.participants_json))[turn.position]!;
      const binding = remote.remote!;
      const published = await this.store.publishRemoteBotMessageInTransaction({
        conversationId: run.conversation_id, botId: binding.botId, clientMsgId: `gdans_${turn.id}`, replyTo: turn.input_message_id,
        blocks: [{ type: "text", text: report.text }, ...files],
        botSource: { hostId: binding.hostId, hostName: binding.hostName, botId: binding.botId, botName: remote.name, requestId: turn.id, hops: 1 },
      });
      if (published.event) work.events.push(published.event);
      if (!turn.blind) await this.applyStance(run, { ...turn, result, state: "settled", stance_json: stance });
    }
    if (result === "unavailable") await this.retireUnavailable(run);
    await this.progress(run.id, work, undefined, true);
  }

  /** Ends any active discussion run in this group (used by whole-group Stop). */
  async endActiveForGroup(groupId: string, userId: string): Promise<boolean> {
    const result = await this.db.transaction(async (): Promise<Work & { ended: boolean }> => {
      const run = await this.db.get<RunRow>(`SELECT * FROM group_discussions WHERE group_id=? AND status IN ${ACTIVE_SQL}`, [groupId]);
      if (!run || await this.alreadyDone(run, "end")) return { ended: false, events: [], stops: [] };
      const work: Work = { events: [], stops: [] };
      await this.apply(run, userId, "end", work);
      return { ended: true, ...work };
    });
    this.after(result);
    return result.ended;
  }
  /** Caller holds the claim transaction. A worker without the discussion
   * capability would answer the bare input as chat; withhold it instead. */
  async rejectForWorkerInTransaction(botId: string, messageIds: string[]): Promise<HubEvent[]> {
    const work: Work = { events: [], stops: [] }, runs = new Set<string>();
    for (const messageId of messageIds) {
      const turn = await this.db.get<TurnRow>("SELECT * FROM group_discussion_turns WHERE input_message_id=? AND bot_id=? AND state='active'", [messageId, botId]);
      const delivery = await this.db.get<{ status: string; dispatched: number }>("SELECT status,dispatched FROM deliveries WHERE message_id=? AND bot_id=?", [messageId, botId]);
      if (!turn || delivery?.status !== "pending") continue;
      // A dispatched input may already have partly run on a newer worker.
      await this.db.run("UPDATE deliveries SET status=? WHERE message_id=? AND bot_id=? AND status='pending'", [delivery.dispatched ? "failed" : "cancelled", messageId, botId]);
      await this.db.run("UPDATE group_discussion_turns SET state='settled',result='worker_update_required',settled_at=? WHERE id=? AND state='active'", [Date.now(), turn.id]);
      runs.add(turn.discussion_id);
    }
    for (const id of runs) await this.progress(id, work);
    return work.events;
  }
  async inputIdsForBotInTransaction(botId: string): Promise<string[]> {
    return (await this.db.all<{ message_id: string }>(`SELECT d.message_id FROM deliveries d JOIN group_discussion_turns t ON t.input_message_id=d.message_id AND t.bot_id=d.bot_id
      WHERE d.bot_id=? AND d.status='pending'`, [botId])).map(row => row.message_id);
  }

  private after(work: Work): void {
    this.store.emitCommitted(work.events);
    // The durable stop_requested intent survives; a failed or unconfirmed Stop
    // is re-armed so the next publication, reattachment or restart retries it.
    for (const stop of work.stops) void this.hooks.stop(stop.botId, stop.conversationId, stop.messageId)
      .then(result => { if (z.object({ stopped: z.literal(true) }).safeParse(result).success) return; throw new Error("stop_unconfirmed"); })
      .catch(() => this.db.serial(() => this.db.run("UPDATE group_discussion_turns SET stop_sent=0 WHERE id=? AND state='active'", [stop.turnId])).catch(() => undefined));
  }
  private async replayed(userId: string, requestId: string, kind: string, payload: string): Promise<boolean> {
    const prior = await this.db.get<{ kind: string; payload_hash: string }>("SELECT kind,payload_hash FROM group_discussion_requests WHERE user_id=? AND request_id=?", [userId, requestId]);
    if (prior && (prior.kind !== kind || prior.payload_hash !== payload)) throw new HubError("idempotency_conflict", 409);
    return !!prior;
  }
  private async remember(userId: string, requestId: string, kind: string, payload: string, resultId: string): Promise<void> {
    await this.db.run("INSERT INTO group_discussion_requests VALUES(?,?,?,?,?,?)", [userId, requestId, kind, payload, resultId, Date.now()]);
  }
  private async canControl(run: RunRow, userId: string): Promise<boolean> {
    if (run.created_by === userId) return true;
    return (await this.db.get<{ owner_id: string }>("SELECT owner_id FROM conversations WHERE id=?", [run.group_id]))?.owner_id === userId;
  }
  private async alreadyDone(run: RunRow, action: GroupDiscussionAction): Promise<boolean> {
    if (action === "pause") return run.status === "paused" || run.status === "pausing" && run.pause_reason === "user";
    if (action === "end") return run.status === "ending" || TERMINAL.has(run.status);
    if (action === "resume") return run.status === "running";
    return false;
  }
  private async turns(runId: string): Promise<TurnRow[]> {
    return this.db.all<TurnRow>("SELECT * FROM group_discussion_turns WHERE discussion_id=? ORDER BY seq", [runId]);
  }
  /** Active turns already handed to a worker. Undispatched inputs of a paused
   * run are held by the queue claim and are not "speaking". */
  private async speaking(turns: TurnRow[]): Promise<TurnRow[]> {
    const result: TurnRow[] = [];
    for (const turn of turns) if (turn.state === "active" && await this.turnDispatched(turn)) result.push(turn);
    return result;
  }
  private async apply(run: RunRow, userId: string, action: GroupDiscussionAction, work: Work): Promise<void> {
    const turns = await this.turns(run.id), active = turns.filter(turn => turn.state === "active");
    if (TERMINAL.has(run.status)) throw new HubError("group_discussion_not_active", 409);
    if (action === "pause") {
      if (run.status !== "running") throw new HubError("group_discussion_not_running", 409);
      // Pausing never interrupts the Bot that is speaking now; an input not yet
      // handed to its worker is held until resume.
      await this.update(run, { status: (await this.speaking(turns)).length ? "pausing" : "paused", pause_reason: "user", pause_turn_id: null });
    } else if (action === "resume") {
      if (run.status === "pausing" && run.pause_reason === "user") await this.update(run, { status: "running", pause_reason: null });
      else if (run.status !== "paused") throw new HubError("group_discussion_not_paused", 409);
      // Skipping every first-round answer would reveal nothing and start the
      // discussion without any position: only Retry or End remain.
      else if (this.blindUnanswered(run, turns)) throw new HubError("group_discussion_resume_unavailable", 409);
      else if (await this.archived(run)) throw new HubError("conversation_archived", 409);
      else {
        // Continue after a failed/stopped/uncertain turn without rerunning it.
        await this.acknowledgeFailures(run, turns);
        await this.retireUnavailable(run);
        await this.update(run, { status: "running", pause_reason: null, pause_turn_id: null });
      }
    } else if (action === "retry") {
      const { retry, drop, failed } = await this.retryPlan(run, turns);
      if (!failed) throw new HubError("group_discussion_retry_unavailable", 409);
      if (turns.length + Math.max(1, retry.length) > GROUP_DISCUSSION_MAX_STEPS) throw new HubError("group_discussion_turn_limit", 409);
      if (!retry.length) throw new HubError("group_discussion_participant_unavailable", 409);
      for (const turn of retry) if (!turn.bot_id.startsWith("remote:") && this.hooks.workerCapable(turn.bot_id, hasPeerSpeaker(run)) === false) throw new HubError("group_discussion_worker_update_required", 409);
      if (await this.archived(run)) throw new HubError("conversation_archived", 409);
      // A first-round failure is retried together with every other unfinished
      // first-round answer; completed answers are never rerun. Members that can
      // no longer answer are acknowledged as retired.
      for (const turn of [...retry, ...drop]) await this.db.run("UPDATE group_discussion_turns SET acknowledged=1 WHERE id=?", [turn.id]);
      for (const turn of retry) {
        const attempt = Math.max(...turns.filter(other => other.round === turn.round && other.position === turn.position).map(other => other.attempt)) + 1;
        work.events.push(await this.createTurn(run, turn.round, turn.position, attempt, !!turn.blind));
      }
      if (drop.length) await this.retireUnavailable(run);
      await this.update(run, { status: "running", pause_reason: null, pause_turn_id: null });
    } else {
      // End = request Stop for live turns and wait for their terminal state.
      // Never-dispatched inputs are withdrawn in this transaction.
      for (const turn of active) {
        const withdrawn = await this.db.run("UPDATE deliveries SET status='cancelled' WHERE message_id=? AND bot_id=? AND status='pending' AND dispatched=0", [turn.input_message_id, turn.bot_id]);
        const heldRemote = turn.bot_id.startsWith("remote:") && !await this.turnDispatched(turn);
        if (withdrawn.changes || heldRemote) {
          await this.db.run("UPDATE group_discussion_turns SET state='settled',result='cancelled',acknowledged=1,settled_at=? WHERE id=? AND state='active'", [Date.now(), turn.id]);
          if (!heldRemote) work.events.push(await this.store.queueEventInTransaction(run.conversation_id, turn.bot_id));
        } else await this.db.run("UPDATE group_discussion_turns SET stop_requested=1 WHERE id=?", [turn.id]);
      }
      await this.update(run, { status: "ending", pause_reason: "user", pause_turn_id: null });
      await this.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), userId, "group.discussion_end_requested", JSON.stringify({ runId: run.id, live: active.length })]);
    }
    if (action === "resume" || action === "retry") await this.refreshHeldTurns(run, active, work);
    await this.progress(run.id, work, undefined, true);
  }
  private async update(run: RunRow, fields: Partial<Pick<RunRow, "status" | "pause_reason" | "pause_turn_id" | "stage" | "round" | "outcome" | "conclusion" | "proposal_json" | "proposal_seq" | "finished_at" | "left_json">>): Promise<void> {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (!keys.length) return;
    await this.db.run(`UPDATE group_discussions SET ${keys.map(key => `${key}=?`).join(",")} WHERE id=?`, [...keys.map(key => fields[key] ?? null), run.id]);
    Object.assign(run, fields);
  }
  private async remoteSpeaker(scope: string, memberKey: string): Promise<PeerSpeaker | undefined> {
    return this.db.get<PeerSpeaker>(`SELECT host_id AS hostId,host_name AS hostName,host_public_key AS publicKey,
      bot_id AS botId,session_id AS sessionId,joined_at AS joinedAt,conversation_id AS scope
      FROM group_session_members WHERE conversation_id=? AND member_key=? AND kind='remote' AND active=1 AND host_public_key IS NOT NULL`, [scope, memberKey]);
  }
  private async participantAvailable(run: RunRow, botId: string): Promise<boolean> {
    if (botId.startsWith("remote:")) {
      const frozen = participantsSchema.parse(JSON.parse(run.participants_json)).find(participant => participant.botId === botId)?.remote;
      if (!frozen) return false;
      const scope = await this.store.groupMemberScopeInTransaction(run.conversation_id, run.group_id);
      const current = await this.remoteSpeaker(scope, botId);
      return !!current && current.scope === frozen.scope && current.hostId === frozen.hostId && current.publicKey === frozen.publicKey
        && current.botId === frozen.botId && current.sessionId === frozen.sessionId && current.joinedAt === frozen.joinedAt;
    }
    return !!await this.db.get("SELECT 1 FROM bots b JOIN conversation_members m ON m.member_id=b.id AND m.member_type='bot' AND m.conversation_id=? WHERE b.id=? AND b.deleted_at IS NULL", [run.conversation_id, botId]);
  }
  private async archived(run: RunRow): Promise<boolean> {
    return !!await this.db.get("SELECT 1 FROM conversations WHERE id IN (?,?) AND archived=1", [run.conversation_id, run.group_id]);
  }
  private async retireUnavailable(run: RunRow): Promise<void> {
    const left = new Set(z.array(z.string()).parse(JSON.parse(run.left_json)));
    for (const participant of participantsSchema.parse(JSON.parse(run.participants_json))) if (!left.has(participant.botId) && !await this.participantAvailable(run, participant.botId)) left.add(participant.botId);
    await this.update(run, { left_json: JSON.stringify([...left]) });
  }
  /** Every first-round answer is terminal and none succeeded. */
  private blindUnanswered(run: RunRow, turns: TurnRow[]): boolean {
    const blind = turns.filter(turn => turn.blind);
    return run.stage === "blind" && !blind.some(turn => turn.state === "active") && !blind.some(turn => turn.state === "settled" && SUCCESS.has(turn.result!));
  }
  /** What Retry would rerun: the paused-on turn or, in the independent first
   * round, every unacknowledged first-round failure. `drop` cannot answer again. */
  private async retryPlan(run: RunRow, turns: TurnRow[]): Promise<{ failed?: TurnRow; retry: TurnRow[]; drop: TurnRow[] }> {
    const failed = run.status === "paused" && run.pause_turn_id ? turns.find(turn => turn.id === run.pause_turn_id) : undefined;
    if (!failed || failed.acknowledged || !failure(failed.result)) return { retry: [], drop: [] };
    const candidates = failed.blind ? turns.filter(turn => turn.blind && turn.state === "settled" && failure(turn.result) && !turn.acknowledged) : [failed];
    const retry: TurnRow[] = [], drop: TurnRow[] = [];
    for (const turn of candidates) (await this.participantAvailable(run, turn.bot_id) ? retry : drop).push(turn);
    return { failed, retry, drop };
  }
  /** A run view change without a scheduling change (e.g. a new note). */
  private async bump(run: RunRow, work: Work): Promise<void> {
    const revision = run.revision + 1;
    await this.db.run("UPDATE group_discussions SET revision=?,updated_at=? WHERE id=?", [revision, Date.now(), run.id]);
    run.revision = revision;
    work.events.push(await this.store.discussionEventInTransaction(run.conversation_id, { runId: run.id, revision: `r${revision}` }));
  }
  private async acknowledgeFailures(run: RunRow, turns: TurnRow[]): Promise<void> {
    for (const turn of turns) if (turn.state === "settled" && failure(turn.result) && !turn.acknowledged) await this.db.run("UPDATE group_discussion_turns SET acknowledged=1 WHERE id=?", [turn.id]);
    void run;
  }

  /** Caller holds the transaction. Re-evaluates every live turn of one run,
   * applies settled results once, then advances at most one step. */
  private async progress(runId: string, work: Work, failures?: Map<string, "interrupted" | "failed">, force = false): Promise<void> {
    const run = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=?", [runId]);
    if (!run || TERMINAL.has(run.status)) return;
    let changed = force;
    for (const turn of await this.turns(run.id)) {
      if (turn.state !== "active") continue;
      if (turn.bot_id.startsWith("remote:")) {
        if (!await this.participantAvailable(run, turn.bot_id) || await this.archived(run)) {
          if (await this.turnDispatched(turn)) {
            await this.db.run("UPDATE group_discussion_turns SET stop_requested=1 WHERE id=?", [turn.id]);
            continue;
          }
          await this.db.run("UPDATE group_discussion_turns SET state='settled',result='unavailable',settled_at=? WHERE id=?", [Date.now(), turn.id]);
          await this.retireUnavailable(run);
          changed = true;
        }
        continue;
      }
      const outcome = await this.classify(run, turn, failures?.get(turn.input_message_id));
      if (outcome.live) {
        if (outcome.running && !turn.started) {
          await this.db.run("UPDATE group_discussion_turns SET started=1 WHERE id=?", [turn.id]);
          changed = true;
        }
        // A dispatched input can still be waiting inside Core's own queue or
        // preparing its run card. Exact-input Stop must reach that queue too.
        if (turn.stop_requested && !turn.stop_sent) {
          await this.db.run("UPDATE group_discussion_turns SET stop_sent=1 WHERE id=?", [turn.id]);
          work.stops.push({ botId: turn.bot_id, conversationId: run.conversation_id, messageId: turn.input_message_id, turnId: turn.id });
        }
        if ((outcome.attention ?? null) !== turn.attention) {
          await this.db.run("UPDATE group_discussion_turns SET attention=? WHERE id=?", [outcome.attention ?? null, turn.id]);
          changed = true;
        }
        continue;
      }
      const settled = await this.db.run("UPDATE group_discussion_turns SET state='settled',result=?,attention=NULL,settled_at=? WHERE id=? AND state='active'", [outcome.result, Date.now(), turn.id]);
      if (!settled.changes) continue;
      changed = true;
      if (outcome.result === "unavailable") await this.retireUnavailable(run);
      // Positions from the independent round are applied together at reveal.
      if (!turn.blind && SUCCESS.has(outcome.result)) await this.applyStance(run, { ...turn, state: "settled", result: outcome.result });
    }
    changed = await this.advance(run, work) || changed;
    if (changed) {
      const revision = run.revision + 1;
      await this.db.run("UPDATE group_discussions SET revision=?,updated_at=? WHERE id=?", [revision, Date.now(), run.id]);
      run.revision = revision;
      work.events.push(await this.store.discussionEventInTransaction(run.conversation_id, { runId: run.id, revision: `r${revision}` }));
    }
  }

  private async classify(run: RunRow, turn: TurnRow, failed?: "interrupted" | "failed"): Promise<Classified> {
    const available = await this.participantAvailable(run, turn.bot_id);
    const delivery = await this.db.get<{ status: string; dispatched: number }>("SELECT status,dispatched FROM deliveries WHERE message_id=? AND bot_id=?", [turn.input_message_id, turn.bot_id]);
    if (!delivery) return { live: false, result: "unavailable" };
    if (delivery.status === "pending") {
      if (available) {
        const replies = await readDiscussionReplies(this.store, turn.input_message_id, turn.bot_id);
        return { live: true, running: replies.running, ...(replies.attention ? { attention: replies.attention } : {}) };
      }
      // A removed/deleted participant can never acknowledge its input.
      await this.db.run("UPDATE deliveries SET status=? WHERE message_id=? AND bot_id=? AND status='pending'", [delivery.dispatched ? "failed" : "cancelled", turn.input_message_id, turn.bot_id]);
      return { live: false, result: "unavailable" };
    }
    if (delivery.status === "cancelled") return { live: false, result: available ? "cancelled" : "unavailable" };
    if (delivery.status === "failed") return { live: false, result: !available ? "unavailable" : failed ?? (turn.stop_requested ? "stopped" : "interrupted") };
    // A receipt can precede the final run-card publication: wait for it.
    const replies = await readDiscussionReplies(this.store, turn.input_message_id, turn.bot_id);
    if (replies.live) return { live: true, running: replies.running, ...(replies.attention ? { attention: replies.attention } : {}) };
    if (replies.phases.includes("stopped")) return { live: false, result: "stopped" };
    if (replies.phases.includes("interrupted")) return { live: false, result: "interrupted" };
    if (replies.phases.includes("error")) return { live: false, result: "failed" };
    // Success needs the worker's report of the completed engine output; an
    // acknowledged turn that never produced one (dropped, budget, prepare
    // error) is not an answer.
    if (!turn.report_text?.trim()) return { live: false, result: turn.stop_requested ? "stopped" : replies.error ? "failed" : "no_reply" };
    return { live: false, result: replies.phases.includes("partial") || replies.error ? "partial" : "answered" };
  }

  private async applyStance(run: RunRow, turn: TurnRow): Promise<void> {
    const stance = stanceOf(turn);
    if (stance?.stance !== "propose" || !stance.proposal) return;
    const seq = run.proposal_seq + 1;
    // A new proposal revision implicitly clears every earlier agreement.
    const proposal: Proposal = { id: `P${seq}`, botId: turn.bot_id, text: stance.proposal.slice(0, GROUP_DISCUSSION_PROPOSAL_LIMIT), turnId: turn.id };
    await this.update(run, { proposal_seq: seq, proposal_json: JSON.stringify(proposal) });
  }
  private proposal(run: RunRow): Proposal | undefined {
    return run.proposal_json ? proposalSchema.parse(JSON.parse(run.proposal_json)) : undefined;
  }
  /** Latest successful position of each participant; never inferred from prose. */
  private positions(run: RunRow, turns: TurnRow[]): Map<string, { stance?: GroupStance; turn: TurnRow }> {
    const latest = new Map<string, { stance?: GroupStance; turn: TurnRow }>();
    for (const turn of turns) if (turn.state === "settled" && SUCCESS.has(turn.result!) && (!turn.blind || run.stage === "discussion")) latest.set(turn.bot_id, { stance: stanceOf(turn), turn });
    return latest;
  }
  /** Agreement counts only for the exact proposal frozen into that Bot's own
   * turn context: a guessed, future or (blind-round) unseen ID is no agreement. */
  private agrees(position: { stance?: GroupStance; turn: TurnRow } | undefined, proposal: Proposal): boolean {
    const stance = position?.stance;
    if (stance?.stance === "propose") return position!.turn.id === proposal.turnId;
    return stance?.stance === "agree" && stance.proposalId === proposal.id && seenProposal(position!.turn) === proposal.id;
  }
  private activeParticipants(run: RunRow): Participant[] {
    const left = new Set(z.array(z.string()).parse(JSON.parse(run.left_json)));
    return participantsSchema.parse(JSON.parse(run.participants_json)).filter(participant => !left.has(participant.botId));
  }

  /** Returns whether run state changed. */
  private async advance(run: RunRow, work: Work): Promise<boolean> {
    if (TERMINAL.has(run.status)) return false;
    const turns = await this.turns(run.id);
    const unacknowledged = turns.find(turn => turn.state === "settled" && failure(turn.result) && !turn.acknowledged);
    // Once a failure starts a pause, undispatched inputs are held immediately.
    // Do not await another event from those held inputs to finish pausing: the
    // queue will no longer dispatch them and may produce no further receipt.
    const holding = run.status === "pausing" || run.status === "paused" || run.status === "running" && !!unacknowledged;
    const active = holding ? await this.speaking(turns) : turns.filter(turn => turn.state === "active");
    if (active.length) {
      // Other independent answers keep running; the run stops after them.
      if (unacknowledged && run.status === "running") { await this.update(run, { status: "pausing", pause_reason: `turn_${unacknowledged.result}`, pause_turn_id: unacknowledged.id }); return true; }
      return false;
    }
    if (run.status === "ending") { await this.finish(run, turns, "ended", "stopped"); return true; }
    if (unacknowledged) {
      if (run.status === "paused" && run.pause_turn_id === unacknowledged.id) return false;
      await this.update(run, { status: "paused", pause_reason: `turn_${unacknowledged.result}`, pause_turn_id: unacknowledged.id });
      return true;
    }
    if (run.status === "pausing") { await this.update(run, { status: "paused" }); return true; }
    if (run.status === "paused") return false;
    // A held input resumes as it is; never schedule a duplicate speaker.
    if (turns.some(turn => turn.state === "active")) return false;
    // Deleted or removed members never receive another turn.
    await this.retireUnavailable(run);
    const participants = this.activeParticipants(run);
    if (participants.length < GROUP_DISCUSSION_MIN_MEMBERS) { await this.finish(run, turns, "completed", "different_views", "participants_insufficient"); return true; }
    let changed = false;
    if (run.stage === "blind") {
      // Reveal only after every first-round answer is terminal; apply their
      // proposals in the configured order so the result is deterministic.
      await this.update(run, { stage: "discussion" });
      const blind = turns.filter(turn => turn.blind && turn.state === "settled" && SUCCESS.has(turn.result!)).sort((a, b) => a.position - b.position || a.attempt - b.attempt);
      for (const turn of blind) await this.applyStance(run, turn);
      changed = true;
    }
    const proposal = this.proposal(run);
    if (proposal) {
      const positions = this.positions(run, turns);
      if (participants.every(participant => this.agrees(positions.get(participant.botId), proposal))) { await this.finish(run, turns, "completed", "consensus"); return true; }
    }
    const next = this.slotAfter(run, turns, new Set(participants.map(participant => participant.botId)));
    if (!next) { await this.finish(run, turns, "completed", "different_views"); return true; }
    if (turns.length >= GROUP_DISCUSSION_MAX_STEPS) { await this.finish(run, turns, "completed", "different_views", "group_discussion_turn_limit"); return true; }
    if (await this.archived(run)) {
      if (run.pause_reason === "conversation_archived" && !changed) return false;
      await this.update(run, { status: "paused", pause_reason: "conversation_archived", pause_turn_id: null }); return true;
    }
    work.events.push(await this.createTurn(run, next.round, next.position, 1, false));
    await this.update(run, { round: next.round });
    return true;
  }
  /** The next speaking slot after the latest sequential turn (a retry repeats
   * its slot); the independent round is round 1, so discussion begins at round 2.
   * Shared by scheduling and the read-only `next` hint. */
  private slotAfter(run: RunRow, turns: TurnRow[], activeIds: Set<string>): { round: number; position: number } | undefined {
    const all = participantsSchema.parse(JSON.parse(run.participants_json));
    const last = [...turns].reverse().find(turn => !turn.blind);
    let round = last?.round ?? (run.mode === "independent" ? 2 : 1), position = last ? last.position + 1 : 0;
    for (;;) {
      if (position >= all.length) { round++; position = 0; }
      if (round > run.max_rounds) return undefined;
      if (activeIds.has(all[position]!.botId)) return { round, position };
      position++;
    }
  }

  private async finish(run: RunRow, turns: TurnRow[], status: "completed" | "ended" | "failed", outcome: NonNullable<GroupDiscussionRun["outcome"]>, error?: string): Promise<void> {
    const proposal = this.proposal(run), participants = participantsSchema.parse(JSON.parse(run.participants_json));
    const names = new Map(participants.map(participant => [participant.botId, participant.name]));
    // A blind run ended early still has terminal answers to list.
    const positions = this.positions({ ...run, stage: "discussion" }, turns);
    let conclusion: string;
    if (outcome === "consensus" && proposal) conclusion = `全员同意提案 ${proposal.id}（${names.get(proposal.botId) ?? proposal.botId} 提出）：\n${proposal.text}`;
    else {
      const lines = participants.map(participant => {
        const position = positions.get(participant.botId), stance = position?.stance;
        const label = stance ? `${STANCE_LABEL[stance.stance]}${stance.proposalId ? ` ${stance.proposalId}` : ""}` : position ? STANCE_LABEL.none : "未发言";
        const summary = stance?.summary || (stance?.stance === "propose" ? stance.proposal?.slice(0, GROUP_DISCUSSION_SUMMARY_LIMIT) : undefined);
        return `- ${participant.name}：${label}${summary ? ` — ${summary}` : ""}`;
      });
      conclusion = [outcome === "stopped" ? "讨论已结束，以下为各成员最后的立场：" : "未达成全员一致，保留各成员最后的立场：", ...lines,
        ...(proposal ? [`当前提案 ${proposal.id}（${names.get(proposal.botId) ?? proposal.botId}）：${proposal.text}`] : [])].join("\n");
    }
    await this.update(run, { status, outcome, conclusion: clip(conclusion, GROUP_DISCUSSION_TEXT_LIMIT).text, finished_at: Date.now(), pause_reason: error ?? null, pause_turn_id: null });
    await this.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), "hub", "group.discussion_finished", JSON.stringify({ runId: run.id, status, outcome, turns: turns.length })]);
  }

  /** Freeze context only before the input is claimed by a worker. */
  private async turnContext(run: RunRow, round: number, position: number, attempt: number, blind: boolean, turnId: string, turns: TurnRow[]): Promise<{ context: StoredContext; resources: Block[] }> {
    const participants = participantsSchema.parse(JSON.parse(run.participants_json)).map(({ botId, name }) => ({ botId, name })), self = participants[position]!;
    const topic = await this.store.queuedMessageInTransaction(run.topic_message_id);
    const topicText = topic.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    const topicAttachments = topic.blocks.flatMap(block => block.type === "file" ? [block.name] : block.type === "image" ? [block.title ?? "image"] : block.type === "audio" ? [block.name ?? "audio"] : []).slice(0, 16);
    const roomHistory = await this.hooks.roomHistory?.({ userId: run.created_by, conversationId: run.conversation_id, groupId: run.group_id, topicMessageId: run.topic_message_id }, self.botId);
    const quoted = self.botId.startsWith("remote:") ? await this.remoteTopicQuote(run, topic, self.botId) : undefined;
    const topicQuote = quoted ? clip(roomTranscriptText(quoted.blocks), 4000).text : "";
    const base = { ...(roomHistory?.length ? { roomHistory } : {}), ...(topicQuote ? { topicQuote } : {}), v: 1 as const, runId: run.id, turnId, conversationId: run.conversation_id, mode: run.mode, stage: blind ? "blind" as const : "discussion" as const,
      round, maxRounds: run.max_rounds, position, attempt, self, participants, topic: clip(topicText, GROUP_DISCUSSION_TEXT_LIMIT).text, topicAttachments, remainingRounds: Math.max(0, run.max_rounds - round) };
    // A failed attempt may never have reached the engine's session: count
    // material as seen only through this Bot's last successful turn.
    const previous = [...turns].reverse().find(turn => turn.bot_id === self.botId && turn.state === "settled" && SUCCESS.has(turn.result!));
    // The user's own notes reach every new turn. The independent first round
    // withholds other members' answers only, so a first-round retry still gets
    // the correction it was retried for (without quotes of members' replies).
    const notes = await this.notesFor(run, previous, blind);
    let context: StoredContext;
    if (blind) context = { ...base, references: [], positions: [], notes: notes.texts, seen: [], noteIds: notes.ids };
    else {
      // Only material revealed after this Bot's previous turn is resent in
      // full; the positions summary covers everything earlier, bounded.
      const seen = new Set(previous ? contextSchema.parse(JSON.parse(previous.context_json)).seen : []);
      const names = new Map(participants.map(participant => [participant.botId, participant.name]));
      const fresh = turns.filter(turn => turn.bot_id !== self.botId && turn.state === "settled" && SUCCESS.has(turn.result!) && turn.report_text && !seen.has(turn.id));
      // Newest first within a hard total; anything older that no longer fits is
      // summarized only by the positions below (and counted as omitted).
      const references: GroupDiscussionDispatch["references"] = [];
      let budget = REFERENCE_TOTAL_CHARS, omitted = 0;
      for (const turn of [...fresh].reverse()) {
        if (budget < MIN_REFERENCE_CHARS) { omitted++; continue; }
        const value = clip(turn.report_text!, Math.min(REFERENCE_CHARS, budget));
        budget -= value.text.length;
        references.unshift({ botId: turn.bot_id, name: names.get(turn.bot_id) ?? turn.bot_id, round: turn.round, text: value.text, ...(value.truncated || turn.report_truncated ? { truncated: true } : {}) });
      }
      for (const turn of fresh) seen.add(turn.id);
      const latest = this.positions({ ...run, stage: "discussion" }, turns);
      const positions = participants.map(participant => {
        const stance = latest.get(participant.botId)?.stance;
        return { botId: participant.botId, name: participant.name, stance: stance?.stance ?? "none" as const, ...(stance?.proposalId ? { proposalId: stance.proposalId } : {}), ...(stance?.summary ? { summary: stance.summary.slice(0, GROUP_DISCUSSION_SUMMARY_LIMIT) } : {}) };
      });
      const proposal = this.proposal(run);
      context = { ...base, references, ...(omitted ? { omittedReferences: omitted } : {}), positions, notes: notes.texts, seen: [...seen], noteIds: notes.ids,
        ...(proposal ? { proposal: { id: proposal.id, botId: proposal.botId, name: names.get(proposal.botId) ?? proposal.botId, text: proposal.text } } : {}) };
    }
    return { context: contextSchema.parse(context), resources: notes.resources };
  }

  /** Creates and freezes one turn: its bounded context and its single input. */
  private async createTurn(run: RunRow, round: number, position: number, attempt: number, blind: boolean): Promise<HubEvent> {
    const turns = await this.turns(run.id), seq = (turns.at(-1)?.seq ?? 0) + 1;
    const turnId = `gdt_${digest([run.id, round, position, attempt]).slice(0, 32)}`;
    const { context, resources } = await this.turnContext(run, round, position, attempt, blind, turnId, turns);
    const { self, participants } = context;
    const remote = participantsSchema.parse(JSON.parse(run.participants_json))[position]?.remote;
    const participantBotId = remote?.botId ?? self.botId;
    const label = `【${MODE_LABEL[run.mode]} · ${blind ? "独立作答" : `第 ${round}/${run.max_rounds} 轮`} · ${position + 1}/${participants.length}】`;
    const input = await this.store.insertDiscussionInputInTransaction({ userId: run.created_by, conversationId: run.conversation_id, clientMsgId: `gdin_${turnId.slice(4)}`,
      botId: participantBotId, ...(remote ? { remoteMemberKey: self.botId } : {}), text: `${label}请 ${self.name} ${attempt > 1 ? "重新" : ""}发言。`, replyTo: run.topic_message_id, resources,
      // Clients render and gate this input from the marker, never from its text.
      marker: { runId: run.id, role: "input", mode: run.mode, turnId, botId: participantBotId, round, maxRounds: run.max_rounds, position, participants: participants.length, attempt, blind } });
    await this.db.run(`INSERT INTO group_discussion_turns(id,discussion_id,seq,round,position,attempt,bot_id,blind,input_message_id,context_json,state,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'active',?)`, [turnId, run.id, seq, round, position, attempt, self.botId, Number(blind), input.message.id, JSON.stringify(contextSchema.parse(context)), Date.now()]);
    if (remote) await this.db.run("INSERT INTO group_discussion_peer_outbox(turn_id) VALUES(?)", [turnId]);
    return input.event;
  }
  /** Caller owns the resume/retry transaction, serialized with queue claims.
   * Refresh a held input in place: no duplicate delivery, changed attempt, or
   * half-updated context/resources can reach a worker already holding it. */
  private async refreshHeldTurns(run: RunRow, held: TurnRow[], work: Work): Promise<void> {
    if (!held.length) return;
    const turns = await this.turns(run.id);
    for (const turn of held) {
      if (turn.state !== "active" || await this.turnDispatched(turn)) continue;
      if (!turn.bot_id.startsWith("remote:") && !await this.db.get("SELECT 1 FROM deliveries WHERE message_id=? AND bot_id=? AND status='pending'", [turn.input_message_id, turn.bot_id])) continue;
      const { context, resources } = await this.turnContext(run, turn.round, turn.position, turn.attempt, !!turn.blind, turn.id, turns);
      const message = await this.store.queuedMessageInTransaction(turn.input_message_id);
      const blocks = [...message.blocks.filter(block => block.type === "text"), ...resources];
      if (JSON.stringify(blocks) !== JSON.stringify(message.blocks)) work.events.push(await this.store.updateQueuedMessageInTransaction({ ...message, blocks, version: message.version + 1 }));
      await this.db.run("UPDATE group_discussion_turns SET context_json=? WHERE id=?", [JSON.stringify(context), turn.id]);
    }
  }
  /** Unmentioned user messages written in the run's own conversation during
   * the run are its notes, oldest first. They are never delivered as ordinary
   * input; they reach the turns created after them (first-round answers that
   * have already started cannot change). Topics are separate conversations;
   * deleted messages and any run's topic are excluded. */
  private async noteRows(run: RunRow): Promise<NoteRow[]> {
    const rows = await this.db.all<NoteRow>(`SELECT m.id,m.created_at,m.blocks_json,q.blocks_json AS quoted_blocks_json,q.author_type AS quoted_author_type,
      EXISTS(SELECT 1 FROM group_discussion_turns t JOIN group_discussions d ON d.id=t.discussion_id
        WHERE t.input_message_id=q.reply_to AND d.conversation_id=m.conversation_id AND t.blind=1 AND d.stage='blind' AND q.author_type='bot'
          AND ((q.bot_source_json IS NULL AND t.bot_id=q.author_id) OR json_extract(q.bot_source_json,'$.requestId')=t.id)) AS quoted_sealed
      FROM messages m LEFT JOIN messages q ON q.id=m.reply_to AND q.conversation_id=m.conversation_id AND q.status!='deleted'
      WHERE m.conversation_id=? AND m.author_type='user' AND m.created_at>=? AND m.created_at<=? AND m.status!='deleted' AND m.mentions_json='[]'
      AND NOT EXISTS(SELECT 1 FROM group_discussions g WHERE g.topic_message_id=m.id) AND NOT EXISTS(SELECT 1 FROM group_discussion_turns t WHERE t.input_message_id=m.id)
      AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.message_id=m.id) ORDER BY m.created_at,m.rowid`, [run.conversation_id, run.created_at, run.finished_at ?? Number.MAX_SAFE_INTEGER]);
    return rows.filter(row => !!this.noteText(row).text);
  }
  /** `sealed`: an independent first-round turn, which never receives a quoted
   * Bot message (it may be a member's withheld answer) or that message's files. */
  private noteText(row: NoteRow, sealed = false): { text: string; resources: Block[] } {
    const blocks = JSON.parse(row.blocks_json) as Block[];
    const withheld = !!row.quoted_sealed || sealed && !!row.quoted_blocks_json && row.quoted_author_type !== "user";
    const quote = row.quoted_blocks_json && !withheld ? JSON.parse(row.quoted_blocks_json) as Block[] : [];
    const resources = [...blocks, ...quote].filter(block => ["file", "image", "audio"].includes(block.type) && "attachmentId" in block);
    const text = blocks.map(block => block.type === "text" ? block.text : block.type === "file" ? `[${block.name}]` : block.type === "image" ? `[${block.title ?? "image"}]` : block.type === "audio" ? `[${block.name ?? "audio"}]` : "").filter(Boolean).join("\n");
    const quoted = quote.filter(block => block.type === "text").map(block => block.text).join("\n");
    return { text: text + (quoted ? `\n[Quoted reference]\n${quoted}` : withheld ? "\n[Quoted member reply withheld in the independent first round]" : ""), resources };
  }
  /** Notes a turn has given its Bot, cumulatively. Contexts frozen before note
   * tracking gave every turn the notes written before it. */
  private noteIdsOf(turn: TurnRow, rows: NoteRow[]): Set<string> {
    const context = contextSchema.safeParse(JSON.parse(turn.context_json));
    if (context.success && context.data.noteIds) return new Set(context.data.noteIds);
    // The earlier scheduler never gave first-round turns any note.
    return new Set(turn.blind ? [] : rows.filter(row => row.created_at < turn.created_at).map(row => row.id));
  }
  /** The notes this Bot has not received through its last successful turn,
   * oldest first. What does not fit is carried to its next turn, announced by
   * the last entry, rather than dropped. */
  private async notesFor(run: RunRow, previous: TurnRow | undefined, sealed: boolean): Promise<{ texts: string[]; resources: Block[]; ids: string[] }> {
    const rows = await this.noteRows(run);
    const given = previous ? this.noteIdsOf(previous, rows) : new Set<string>();
    const unseen = rows.filter(row => !given.has(row.id));
    const taken = unseen.length > NOTE_ENTRIES ? unseen.slice(0, NOTE_ENTRIES - 1) : unseen;
    const resources = new Map<string, Block>();
    const texts = taken.map(row => {
      const note = this.noteText(row, sealed);
      for (const block of note.resources) if ("attachmentId" in block) resources.set(block.attachmentId, block);
      return clip(note.text, NOTE_CHARS).text;
    });
    if (unseen.length > taken.length) texts.push(`[${unseen.length - taken.length} more user note(s) will be provided in a later turn.]`);
    return { texts, resources: [...resources.values()].slice(-16), ids: [...given, ...taken.map(row => row.id)] };
  }

  private async viewInTransaction(userId: string, conversationId: string, runId: string, options: Options): Promise<GroupDiscussionView> {
    const conversation = await this.store.conversationInTransaction(conversationId);
    const settings = compatGroupSettings(await this.store.groupSettingsInTransaction(conversation.parentId ?? conversation.id, conversationId), options.designatedCapable ?? true, options.remoteSpeakersCapable);
    const row = await this.db.get<RunRow>("SELECT * FROM group_discussions WHERE id=?", [runId]);
    if (!row) throw new HubError("group_discussion_not_found", 404);
    requireCompatibleClient(row, options.remoteSpeakersCapable);
    return { settings, run: await this.runView(row, userId) };
  }
  private async runView(run: RunRow, userId: string, brief = false): Promise<GroupDiscussionRun> {
    const participants = participantsSchema.parse(JSON.parse(run.participants_json)), left = new Set(z.array(z.string()).parse(JSON.parse(run.left_json)));
    const turns = await this.turns(run.id);
    const topic = await this.store.queuedMessageInTransaction(run.topic_message_id);
    const steps: GroupDiscussionStep[] = [];
    for (const turn of turns) {
      const stance = stanceOf(turn);
      let attention: GroupDiscussionStep["attention"];
      let dispatched: boolean | undefined;
      if (turn.state === "active") {
        attention = await this.classifyRead(turn);
        dispatched = await this.turnDispatched(turn);
      }
      const result = turn.state === "settled" ? turn.result ?? undefined : undefined;
      const status: GroupDiscussionStep["status"] = turn.state === "active" ? turn.started ? "running" : "queued"
        : SUCCESS.has(result!) ? "completed" : result === "interrupted" ? "interrupted" : result === "stopped" || result === "cancelled" ? "cancelled" : "failed";
      const shown = turn.state === "settled" && SUCCESS.has(result!) && turn.report_text ? clip(turn.report_text, brief ? BRIEF_STEP_CHARS : GROUP_DISCUSSION_TEXT_LIMIT) : undefined;
      const late = result && LATE_REPLY_RESULTS.has(result) && !turn.stop_requested && turn.late_reply_json
        ? groupDiscussionLateTextSchema.parse(JSON.parse(turn.late_reply_json)) : undefined;
      const latePreview = late && clip(late.text, brief ? BRIEF_STEP_CHARS : GROUP_DISCUSSION_TEXT_LIMIT);
      steps.push({ id: turn.id, botId: turn.bot_id, round: turn.round, phase: "opinion", status,
        ...(shown !== undefined ? { text: shown.text, ...(brief && shown.truncated ? { textTruncated: true } : {}) } : {}),
        ...(late && latePreview ? { lateReply: { text: latePreview.text, ...(late.truncated || latePreview.truncated ? { truncated: true } : {}) } } : {}),
        ...(turn.state === "settled" && SUCCESS.has(result!) ? { vote: stance?.stance === "agree" && stance.proposalId === seenProposal(turn) ? "agree" as const : stance?.stance === "disagree" ? "disagree" as const : "unconfirmed" as const } : {}),
        ...(result && !SUCCESS.has(result) ? { error: result } : {}),
        inputMessageId: turn.input_message_id, position: turn.position, attempt: turn.attempt, blind: !!turn.blind,
        ...(dispatched !== undefined ? { dispatched } : {}),
        ...(result ? { result } : {}),
        ...(stance && turn.state === "settled" && SUCCESS.has(result!) ? { stance: { kind: stance.stance, ...(stance.proposalId ? { proposalId: stance.proposalId } : {}), ...(stance.summary ? { summary: stance.summary } : {}) } } : {}),
        ...(attention ? { attention } : {}), startedAt: turn.created_at, ...(turn.settled_at ? { finishedAt: turn.settled_at } : {}) });
    }
    const active = turns.filter(turn => turn.state === "active").map(turn => turn.bot_id);
    const proposal = this.proposal(run);
    const actions: GroupDiscussionAction[] = [];
    const plan = await this.retryPlan(run, turns);
    const retryable = !!plan.failed && plan.failed.result !== "unavailable" && plan.retry.length > 0 && turns.length + plan.retry.length <= GROUP_DISCUSSION_MAX_STEPS;
    if (await this.canControl(run, userId) && !TERMINAL.has(run.status)) {
      if (run.status === "running") actions.push("pause");
      if (run.status === "pausing" && run.pause_reason === "user" || run.status === "paused" && !this.blindUnanswered(run, turns)) actions.push("resume");
      if (retryable) actions.push("retry");
      if (run.status !== "ending") actions.push("end");
    }
    const notes = await this.noteView(run, turns, userId);
    let next: GroupDiscussionRun["next"];
    const held = ["paused", "pausing"].includes(run.status)
      ? steps.find(step => (step.status === "queued" || step.status === "running") && step.dispatched === false && !left.has(step.botId)) : undefined;
    if (held && await this.participantAvailable(run, held.botId)) next = { botId: held.botId, round: held.round, position: held.position! };
    else if (!TERMINAL.has(run.status) && turns.length < GROUP_DISCUSSION_MAX_STEPS) {
      const available = new Set<string>();
      for (const participant of participants) if (!left.has(participant.botId) && await this.participantAvailable(run, participant.botId)) available.add(participant.botId);
      const slot = available.size >= GROUP_DISCUSSION_MIN_MEMBERS ? this.slotAfter(run, turns, available) : undefined;
      if (slot) next = { botId: participants[slot.position]!.botId, ...slot };
    }
    const topicText = topic.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    return {
      id: run.id, conversationId: run.conversation_id, revision: `r${run.revision}`, mode: run.mode, topic: clip(topicText, GROUP_DISCUSSION_TEXT_LIMIT).text,
      status: run.status, phase: TERMINAL.has(run.status) ? "finished" : "opinion", round: Math.max(1, run.round), maxRounds: run.max_rounds,
      participants: participants.map(({ botId, name }) => ({ botId, name, ...(left.has(botId) ? { active: false } : {}) })),
      ...(active.length ? { currentBotId: active[0], currentBotIds: active } : {}), steps: steps.slice(-GROUP_DISCUSSION_MAX_STEPS),
      ...(run.outcome ? { outcome: run.outcome } : {}), ...(run.conclusion ? { conclusion: run.conclusion } : {}),
      ...(run.pause_reason && run.pause_reason !== "user" ? { error: run.pause_reason } : {}),
      createdAt: run.created_at, ...(run.finished_at ? { finishedAt: run.finished_at } : {}),
      groupId: run.group_id, topicMessageId: run.topic_message_id, createdBy: run.created_by, stage: run.stage,
      ...(run.pause_reason ? { pauseReason: run.pause_reason } : {}),
      ...(proposal ? { proposal: { id: proposal.id, botId: proposal.botId, text: proposal.text } } : {}), actions,
      // Structured evidence for consensus/different views, rendered by clients.
      positions: await this.positionView(run, turns, participants, proposal),
      ...(brief ? { brief: true } : {}),
      ...notes, ...(next ? { next } : {}),
      ...(retryable ? { retryTargets: plan.retry.map(turn => ({ stepId: turn.id, botId: turn.bot_id, round: turn.round, position: turn.position })) } : {}),
    };
  }
  /** The reader's view of this run's notes: their own history deletions are
   * honoured. Unseen = not frozen into any live or successful turn (at a
   * terminal run: never received by any Bot). */
  private async noteView(run: RunRow, turns: TurnRow[], userId: string): Promise<Pick<GroupDiscussionRun, "noteCount" | "latestNote" | "unseenNoteCount" | "unseenNotes">> {
    const all = await this.noteRows(run);
    const hidden = new Set((await this.db.all<{ message_id: string }>("SELECT message_id FROM message_deletions WHERE user_id=? AND message_id IN (SELECT value FROM json_each(?))", [userId, JSON.stringify(all.map(row => row.id))])).map(row => row.message_id));
    const rows = all.filter(row => !hidden.has(row.id)), covered = new Set<string>();
    for (const turn of turns) if (turn.state === "active" || SUCCESS.has(turn.result!)) for (const id of this.noteIdsOf(turn, all)) covered.add(id);
    const unseen = rows.filter(row => !covered.has(row.id)), latest = rows.at(-1);
    return { noteCount: rows.length, ...(latest ? { latestNote: { messageId: latest.id, text: clip(this.noteText(latest).text, NOTE_PREVIEW_CHARS).text } } : {}),
      unseenNoteCount: unseen.length, unseenNotes: unseen.slice(0, GROUP_DISCUSSION_UNSEEN_NOTE_IDS).map(row => row.id) };
  }
  private async positionView(run: RunRow, turns: TurnRow[], participants: Participant[], proposal: Proposal | undefined): Promise<NonNullable<GroupDiscussionRun["positions"]>> {
    const latest = this.positions({ ...run, stage: TERMINAL.has(run.status) ? "discussion" : run.stage }, turns);
    return participants.map(participant => {
      const position = latest.get(participant.botId), stance = position?.stance;
      return { botId: participant.botId, stance: stance?.stance ?? "none" as const, ...(stance?.proposalId ? { proposalId: stance.proposalId } : {}),
        ...(stance?.summary ? { summary: stance.summary } : {}), ...(position ? { turnId: position.turn.id } : {}),
        agreesWithProposal: !!proposal && this.agrees(position, proposal) };
    });
  }
  /** Read-only attention hint for a live turn (approval/question waiting). */
  private async classifyRead(turn: TurnRow): Promise<GroupDiscussionStep["attention"]> {
    if (turn.bot_id.startsWith("remote:")) return turn.attention === "approval" || turn.attention === "answer" ? turn.attention : undefined;
    return (await readDiscussionReplies(this.store, turn.input_message_id, turn.bot_id)).attention;
  }
}
