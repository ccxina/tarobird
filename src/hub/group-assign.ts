import {
  groupAssignRequestSchema, groupMailAssignSchema, type GroupAssignResult, type GroupMailAssign, type GroupMailAssignResult,
} from "../client-protocol/group-assign.js";
import { makeGroupMemberKey } from "../client-protocol/group-members.js";
import type { GroupPeerEndpoint } from "./group-cross-host.js";
import { HubError, type HubStore } from "./store.js";

/** What the group hand-off core does with an authorized assignment. It
 * re-checks room, original request, target eligibility and budget in its own
 * transaction, and is idempotent per `requestId`. `admit` re-checks the
 * caller's live turn and must run inside that transaction (it never takes the
 * database queue itself); a `remote:` speaker requires it. */
export interface GroupAssignCore {
  assign(input: {
    conversationId: string; inputId: string; speakerKey: string; toKey: string; text: string; requestId: string;
    admit?: () => Promise<void>;
  }): Promise<{ taskId: string }>;
}

/** This Host's own record of the signed group-mail input a cross-Host member
 * is answering now: the room Hub's question and that Hub's key. */
export type MemberAssignSource = { requestId: string; groupId: string; conversationId: string; sessionId: string; peerKey: string };

/** Signed peer primitives (hub/group-cross-host.ts). */
export interface GroupAssignPeers {
  /** Caller holds the DB queue. Undefined when the message is not group mail. */
  memberAssignSourceInTransaction(botId: string, messageId: string): Promise<MemberAssignSource | undefined>;
  sendMemberAssign(botId: string, source: MemberAssignSource, input: Pick<GroupMailAssign, "to" | "text" | "assignmentId">): Promise<GroupMailAssignResult>;
  /** Caller holds the DB queue. */
  requirePeerInTransaction(peer: GroupPeerEndpoint): Promise<void>;
}

type LocalTurn = { conversationId: string; inputId: string; to: { key: string; name: string } };
type Turn = LocalTurn | { source: MemberAssignSource };
type Candidate = { key: string; botId: string; name: string };
type Question = { conversation_id: string; group_id: string; member_key: string; source_message_id: string };

/** `tarobot groups assign`: a Bot hands a member a tracked task from the
 * group turn it is running now. Authority comes from the instance key (the
 * route) plus a dispatched, unsettled delivery of `contextMessage` to this
 * Bot; never from a person's session, and never from a display name. A
 * cross-Host member's own Host vouches only for that live turn and forwards
 * the request over the signed peer channel to the Hub that owns the room. */
export class HubGroupAssign {
  constructor(private readonly store: HubStore, private readonly core: () => GroupAssignCore, private readonly peers?: () => GroupAssignPeers) {}

  async assign(botId: string, raw: unknown, guard: () => Promise<void>): Promise<GroupAssignResult> {
    const input = groupAssignRequestSchema.parse(raw);
    const turn = await this.store.db.serial(async () => { await guard(); return this.turnInQueue(botId, input); });
    if ("source" in turn) {
      // The room Hub decides; it re-derives the speaker from its own question.
      const sent = await this.peers!().sendMemberAssign(botId, turn.source, { to: input.to, text: input.text, assignmentId: input.requestId });
      await this.store.db.serial(guard);
      return { taskId: sent.taskId, conversationId: turn.source.conversationId, sourceMessageId: input.contextMessage, to: sent.to, requestId: input.requestId };
    }
    const admit = async () => { await guard(); await this.liveInQueue(botId, input.contextMessage); };
    const { taskId } = await this.core().assign({
      conversationId: turn.conversationId, inputId: turn.inputId, speakerKey: makeGroupMemberKey("local", "local", botId),
      toKey: turn.to.key, text: input.text, requestId: input.requestId, admit,
    });
    // A key revoked while the core ran is not a successful Bot command.
    await this.store.db.serial(guard);
    return { taskId, conversationId: turn.conversationId, sourceMessageId: turn.inputId, to: turn.to, requestId: input.requestId };
  }

  /** Room-owning Hub: a member Host forwards its member's live-turn
   * assignment. The peer is the signed caller; the speaker, room and source
   * are this Hub's own open question to that member, re-checked by `admit`
   * inside the core's transaction. Targets resolve against this room. */
  async assignFromPeer(peer: GroupPeerEndpoint, raw: unknown): Promise<GroupMailAssignResult> {
    const input = groupMailAssignSchema.parse(raw);
    const turn = await this.store.db.serial(async () => {
      const question = await this.questionInQueue(peer, input);
      const room = await this.store.db.get<{ parent_id: string | null }>("SELECT parent_id FROM conversations WHERE id=? AND type='group'", [question.conversation_id]);
      if (!room) throw new HubError("group_assign_not_group_turn", 403);
      const to = await this.targetInQueue(question.conversation_id, room.parent_id ?? question.conversation_id, input.to);
      if (to.key === question.member_key) throw new HubError("group_assign_self", 400);
      return { question, to };
    });
    const { taskId } = await this.core().assign({
      conversationId: turn.question.conversation_id, inputId: turn.question.source_message_id, speakerKey: turn.question.member_key,
      toKey: turn.to.key, text: input.text, requestId: input.assignmentId, admit: async () => { await this.questionInQueue(peer, input); },
    });
    return { taskId, to: { key: turn.to.key, name: turn.to.name } };
  }

  /** The question this room Hub sent the calling peer's member and has not
   * yet seen answered or stopped. Every identifier must match this Hub's own
   * record; a member that left or changed session no longer speaks here. */
  private async questionInQueue(peer: GroupPeerEndpoint, input: GroupMailAssign): Promise<Question> {
    await this.peers!().requirePeerInTransaction(peer);
    const question = await this.store.db.get<Question & {
      host_id: string; host_public_key: string | null; bot_id: string; session_id: string; status: string; stopped_unanswered: number; answer_message_id: string | null;
    }>(`SELECT conversation_id,group_id,member_key,source_message_id,host_id,host_public_key,bot_id,session_id,status,stopped_unanswered,answer_message_id
        FROM group_remote_questions WHERE request_id=?`, [input.requestId]);
    if (!question) throw new HubError("group_question_not_found", 404);
    const scope = await this.store.groupMemberScopeInTransaction(question.conversation_id, question.group_id);
    const member = await this.store.db.get<{ host_public_key: string | null; session_id: string; host_id: string }>(
      "SELECT host_public_key,session_id,host_id FROM group_session_members WHERE conversation_id=? AND member_key=? AND kind='remote' AND active=1",
      [scope, question.member_key]);
    const key = question.host_public_key ?? member?.host_public_key ?? null;
    if (question.host_id !== peer.hostId || key !== peer.publicKey || question.group_id !== input.groupId
      || question.conversation_id !== input.conversationId || question.bot_id !== input.botId || question.session_id !== input.sessionId) {
      throw new HubError("group_question_identity_mismatch", 403);
    }
    if (!member || member.session_id !== question.session_id || member.host_id !== peer.hostId
      || (member.host_public_key && member.host_public_key !== peer.publicKey)) throw new HubError("group_assign_member_inactive", 409);
    if (question.stopped_unanswered) throw new HubError("group_assignment_stopped", 409);
    if (question.answer_message_id || !["sending", "delivered", "uncertain"].includes(question.status)) throw new HubError("group_assign_context_not_active", 403);
    return question;
  }

  /** The delivery this Bot is running now: handed to its worker, not settled. */
  private async liveInQueue(botId: string, messageId: string): Promise<{ conversation_id: string; status: string; author_id: string; discussion_json: string | null }> {
    const row = await this.store.db.get<{ conversation_id: string; status: string; author_id: string; discussion_json: string | null }>(
      `SELECT m.conversation_id, m.status, m.author_id, m.discussion_json FROM messages m JOIN deliveries d ON d.message_id=m.id
       WHERE m.id=? AND d.bot_id=? AND d.status='pending' AND d.dispatched=1`, [messageId, botId]);
    if (!row) throw new HubError("group_assign_context_not_active", 403);
    return row;
  }

  private async turnInQueue(botId: string, input: { contextMessage: string; conversationId?: string; to: string }): Promise<Turn> {
    const live = await this.liveInQueue(botId, input.contextMessage);
    const room = await this.store.db.get<{ id: string; type: string; parent_id: string | null; archived: number }>(
      "SELECT id, type, parent_id, archived FROM conversations WHERE id=?", [live.conversation_id]);
    if (!room || room.type !== "group") {
      // A remote member's turn runs on its own Host, in its own session, on a
      // signed group-mail input; that Host does not own the room.
      const source = this.peers && await this.peers().memberAssignSourceInTransaction(botId, input.contextMessage);
      if (source) {
        if (live.status === "deleted") throw new HubError("group_assign_request_withdrawn", 409);
        if (input.conversationId && input.conversationId !== source.conversationId && input.conversationId !== live.conversation_id) {
          throw new HubError("group_assign_context_mismatch", 403);
        }
        return { source };
      }
      if (await this.store.db.get("SELECT 1 FROM group_mail_inbox WHERE delivered_message_id=? AND bot_id=?", [input.contextMessage, botId])) {
        throw new HubError("group_assign_remote_member_unsupported", 409);
      }
      throw new HubError("group_assign_not_group_turn", 403);
    }
    if (room.archived) throw new HubError("group_assign_room_closed", 409);
    if (input.conversationId && input.conversationId !== room.id) throw new HubError("group_assign_context_mismatch", 403);
    if (live.status === "deleted" || live.discussion_json
      || await this.store.db.get("SELECT 1 FROM message_deletions WHERE message_id=? AND user_id=?", [input.contextMessage, live.author_id])) {
      throw new HubError(live.discussion_json ? "group_assign_discussion_turn" : "group_assign_request_withdrawn", 409);
    }
    // A scheduled discussion chooses its own speakers.
    if (await this.store.db.get("SELECT 1 FROM group_discussion_turns WHERE input_message_id=?", [input.contextMessage])) throw new HubError("group_assign_discussion_turn", 409);
    await this.store.requireBot(botId, room.id);
    const to = await this.targetInQueue(room.id, room.parent_id ?? room.id, input.to);
    if (to.key === makeGroupMemberKey("local", "local", botId)) throw new HubError("group_assign_self", 400);
    return { conversationId: room.id, inputId: input.contextMessage, to: { key: to.key, name: to.name } };
  }

  /** `to` as an exact member key, then a Bot ID, then a display name
   * (case-insensitive, optional leading @). Ambiguity reaches no one. */
  private async targetInQueue(conversationId: string, groupId: string, raw: string): Promise<Candidate> {
    const scope = await this.store.groupMemberScopeInTransaction(conversationId, groupId);
    const local = await this.store.db.all<{ id: string; name: string }>(
      `SELECT b.id, b.name FROM conversation_members cm JOIN bots b ON b.id=cm.member_id
       WHERE cm.conversation_id=? AND cm.member_type='bot' AND b.deleted_at IS NULL AND COALESCE(b.role,'') NOT IN ('dispatcher','worker')
       ORDER BY b.id`, [conversationId]);
    const remote = await this.store.db.all<{ member_key: string; bot_id: string; name_snapshot: string }>(
      "SELECT member_key, bot_id, name_snapshot FROM group_session_members WHERE conversation_id=? AND kind='remote' AND active=1 ORDER BY joined_at, member_key", [scope]);
    const candidates: Candidate[] = [
      ...local.map(bot => ({ key: makeGroupMemberKey("local", "local", bot.id), botId: bot.id, name: bot.name })),
      ...remote.map(member => ({ key: member.member_key, botId: member.bot_id, name: member.name_snapshot })),
    ];
    const wanted = raw.trim().replace(/^[@＠]/u, "").trim();
    const folded = wanted.toLowerCase();
    for (const match of [
      (candidate: Candidate) => candidate.key === wanted,
      (candidate: Candidate) => candidate.botId === wanted,
      (candidate: Candidate) => candidate.name.trim().toLowerCase() === folded,
    ]) {
      const found = candidates.filter(match);
      if (found.length === 1) return found[0]!;
      if (found.length > 1) throw new HubError("group_assign_target_ambiguous", 409);
    }
    throw new HubError("group_assign_target_not_found", 404);
  }
}
