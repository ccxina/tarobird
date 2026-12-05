import { createHash } from "node:crypto";
import type { HubEvent } from "../client-protocol/index.js";
import { parseStoredDeliveryTurnOutcome } from "../client-protocol/bot-messages.js";
import {
  GROUP_DISCUSSION_PEER_LEASE_MS, GROUP_DISCUSSION_PEER_PROTOCOL, groupDiscussionPeerRequestSchema,
  groupDiscussionPeerFilesSchema, groupDiscussionPeerBindingSchema, type GroupDiscussionPeerBinding, type GroupDiscussionPeerFile, type GroupDiscussionPeerFileRequest, type GroupDiscussionPeerReceipt, type GroupDiscussionPeerRequest,
} from "../client-protocol/group-discussion-peer.js";
import { groupDiscussionDispatchSchema, groupDiscussionLateReplySchema, groupDiscussionLateTextSchema, groupDiscussionReportSchema, groupDiscussionStepResultSchema, type GroupDiscussionDispatch, type GroupDiscussionStepResult } from "../client-protocol/group-discussion.js";
import { readDiscussionReplies } from "./group-discussions.js";
import type { GroupPeerEndpoint, HubCrossHostGroups } from "./group-cross-host.js";
import { HubError, type HubStore } from "./store.js";
import type { HubAttachments } from "./attachments.js";
import { discussionFileDescriptors, receiveDiscussionFiles } from "./group-discussion-files.js";

type Inbox = {
  peer_key: string; turn_id: string; binding_json: string; message_id: string | null; context_json: string | null;
  payload_hash: string | null; report_json: string | null; lease_until: number; stop_requested: number; result: string | null;
  admission_json: string | null; reply_files_json: string | null;
  auth_check_at: number; stop_attempts: number; recovering: number;
  late_reply_json: string | null;
};
type Admission = Extract<GroupDiscussionPeerRequest, { action: "deliver" }>;
type ReplyBinding = Pick<GroupDiscussionPeerReceipt, "protocol" | "binding">;
type Stop = { binding: GroupDiscussionPeerBinding; messageId: string };
type PeerWork = { receipt: GroupDiscussionPeerReceipt; event?: HubEvent; stop?: Stop; released?: Stop; fetchFiles?: Admission; rejection?: HubError };
type Hooks = {
  workerCapable(botId: string): boolean | undefined;
  stop(botId: string, conversationId: string, messageId: string): Promise<unknown>;
  release(botId: string, messageId: string): void;
  stopping(): boolean;
  track(work: Promise<unknown>): void;
};
const STOP_RETRY_MS = 5000;
const MAX_STOP_ATTEMPTS = 3;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** The receiving Host stores only its own signed turn, scoped to an authorized
 * direct session. Ordinary group mail never reads or forwards these inputs. */
export class HubGroupDiscussionPeer {
  private stopping = new Set<string>();
  private receiving = new Set<string>();
  private sendingLateReplies = false;
  constructor(private readonly store: HubStore, private readonly groups: HubCrossHostGroups, private readonly attachments: HubAttachments, private readonly hooks: Hooks) {}
  private get db() { return this.store.db; }

  async handle(peer: GroupPeerEndpoint, raw: unknown): Promise<GroupDiscussionPeerReceipt> {
    if (this.hooks.stopping()) throw new HubError("hub_stopping", 503);
    const input = groupDiscussionPeerRequestSchema.parse(raw);
    const { binding } = input;
    const reply = { protocol: GROUP_DISCUSSION_PEER_PROTOCOL, binding } as const;
    const bindingJson = JSON.stringify(binding);
    const key = [peer.publicKey, binding.turnId];
    const committed = await this.db.transaction(async (): Promise<PeerWork> => {
      const row = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE peer_key=? AND turn_id=?", key);
      if (row && row.binding_json !== bindingJson) throw new HubError("group_discussion_peer_scope_mismatch", 403);
      if (input.action === "stop") {
        // A Stop racing a delayed delivery leaves a tombstone, even if that
        // delivery has not arrived. It cannot cancel any other peer's turn.
        if (!row) {
          await this.groups.requirePeerDiscussionTargetInTransaction(peer, binding.botId, binding.sessionId);
          await this.db.run("INSERT INTO group_discussion_peer_inbox(peer_key,turn_id,binding_json,lease_until,stop_requested,result) VALUES(?,?,?,?,1,'stopped')",
            [...key, bindingJson, Date.now()]);
          return { receipt: { ...reply, status: "settled", result: "stopped" } as const };
        }
        return this.stopReceipt(reply, row);
      }
      try { await this.groups.requirePeerDiscussionTargetInTransaction(peer, binding.botId, binding.sessionId); }
      catch (error) {
        if (!row || !(error instanceof HubError) || error.status >= 500) throw error;
        const { stop, released } = await this.stopReceipt(reply, row);
        return { receipt: { ...reply, status: "settled", result: "unavailable" } as const, stop, released, rejection: error };
      }
      if (row?.stop_requested) return this.stopReceipt(reply, row);
      if (input.action === "recover") {
        if (!row) {
          // A delayed first send cannot execute after an authenticated recovery
          // found no input. Keep the same durable key as a Stop tombstone.
          await this.db.run(`INSERT INTO group_discussion_peer_inbox(peer_key,turn_id,binding_json,lease_until,recovering,result)
            VALUES(?,?,?,?,1,'remote_timeout')`, [...key, Date.now()]);
          return { receipt: { ...reply, status: "settled", result: "remote_timeout" } as const };
        }
        if (!row.result) {
          const target = row.message_id ? { binding, messageId: row.message_id } : undefined;
          if (!target || await this.withdraw(target, false)) {
            await this.settle(row, "remote_timeout");
            return { receipt: { ...reply, status: "settled", result: "remote_timeout" } as const, released: target };
          }
          if (!row.recovering) {
            row.recovering = 1;
            await this.db.run("UPDATE group_discussion_peer_inbox SET recovering=1 WHERE peer_key=? AND turn_id=?", key);
          }
        }
      }
      if (row && (input.action === "recover" || row.lease_until <= Date.now())) {
        const receipt = await this.receipt(reply, row);
        if (receipt.status === "settled" || row.lease_until > Date.now()) return { receipt };
        return this.stopReceipt(reply, row);
      }
      if (input.action === "deliver") {
        const { context } = input;
        if (context.peer || context.conversationId !== binding.conversationId || context.runId !== binding.runId || context.turnId !== binding.turnId
          || !context.self.botId.startsWith("remote:") || !context.self.botId.endsWith(`:${binding.botId}`)
          || context.self.botId !== context.participants[context.position]?.botId
          || context.stage === "blind" && (context.references.length || context.positions.length || context.proposal || context.omittedReferences)) {
          throw new HubError("group_discussion_peer_scope_mismatch", 403);
        }
        const payloadHash = hash(JSON.stringify(input));
        if (row && row.payload_hash !== payloadHash) throw new HubError("idempotency_conflict", 409);
        if (!row) {
          if (this.hooks.workerCapable(binding.botId) === false) throw new HubError("group_discussion_worker_update_required", 409);
          await this.db.run(`INSERT INTO group_discussion_peer_inbox(peer_key,turn_id,binding_json,payload_hash,lease_until,admission_json)
            VALUES(?,?,?,?,?,?)`, [...key, bindingJson, payloadHash, Date.now() + GROUP_DISCUSSION_PEER_LEASE_MS, input.files?.length ? JSON.stringify(input) : null]);
          const event = input.files?.length ? undefined : await this.admit(peer, input, []);
          return { receipt: { ...reply, status: "active", running: false } as const, event, fetchFiles: input.files?.length ? input : undefined };
        }
      }
      if (!row) return { receipt: { ...reply, status: "missing" } as const };
      const receipt = await this.receipt(reply, row);
      if (receipt.status === "active" && !row.recovering) await this.db.run("UPDATE group_discussion_peer_inbox SET lease_until=? WHERE peer_key=? AND turn_id=?",
        [Date.now() + GROUP_DISCUSSION_PEER_LEASE_MS, ...key]);
      const fetchFiles = !row.result && !row.recovering && !row.message_id && row.admission_json
        ? this.parseAdmission(row.admission_json) : undefined;
      return { receipt, fetchFiles };
    });
    if (committed.event) this.store.emitCommitted([committed.event]);
    if (committed.stop) this.stop(committed.stop);
    if (committed.released) this.afterRelease(committed.released);
    if (committed.fetchFiles) this.materialize(peer, committed.fetchFiles);
    if (committed.rejection) throw committed.rejection;
    return committed.receipt;
  }

  private parseAdmission(raw: string): Admission {
    const parsed = groupDiscussionPeerRequestSchema.parse(JSON.parse(raw));
    if (parsed.action !== "deliver") throw new HubError("group_discussion_peer_scope_mismatch", 403);
    return parsed;
  }

  /** The session authorization and the staged inbox remain fenced until the
   * immutable attachments are complete and this exact input is admitted. */
  private async admit(peer: GroupPeerEndpoint, input: Admission, attachments: string[]) {
    const { binding, context } = input;
    const ownerId = (await this.store.conversationInTransaction(binding.sessionId)).ownerId;
    const clientMsgId = `gdpeer_${hash(JSON.stringify([peer.publicKey, binding.turnId])).slice(0, 32)}`;
    const delivery = await this.store.sendMessageInTransaction(ownerId, {
      conversationId: binding.sessionId, clientMsgId, text: `[Discussion · ${input.groupTitle}] ${context.topic}`,
      attachments, mentions: [binding.botId], previewUrl: null,
      groupDiscussion: { runId: binding.runId, turnId: binding.turnId, role: "input", mode: context.mode,
        botId: binding.botId, round: context.round, maxRounds: context.maxRounds, position: context.position,
        participants: context.participants.length, attempt: context.attempt, blind: context.stage === "blind" },
      botSource: { hostId: peer.hostId, hostName: peer.hostName, botId: binding.groupId, botName: input.groupTitle, requestId: binding.turnId, hops: 1 },
    });
    if (delivery.duplicate) throw new HubError("idempotency_conflict", 409);
    const dispatch = groupDiscussionDispatchSchema.parse({ ...context, conversationId: binding.sessionId, peer: true });
    await this.db.run(`UPDATE group_discussion_peer_inbox SET message_id=?,context_json=?,admission_json=NULL
      WHERE peer_key=? AND turn_id=?`, [delivery.message.id, JSON.stringify(dispatch), peer.publicKey, binding.turnId]);
    return delivery.event;
  }

  private materialize(peer: GroupPeerEndpoint, input: Admission): void {
    const { binding } = input;
    const key = JSON.stringify([peer.publicKey, binding.turnId]);
    if (this.hooks.stopping() || this.receiving.has(key)) return;
    this.receiving.add(key);
    this.hooks.track(this.receiveAndAdmit(peer, input).catch(async error => {
      // A temporary route failure resumes from the durable verified chunks.
      if (error instanceof HubError && (error.status >= 500 || error.status === 429 || error.code === "group_discussion_peer_scope_mismatch")) return;
      await this.db.serial(() => this.db.run(`UPDATE group_discussion_peer_inbox SET result='remote_attachment_failed',admission_json=NULL
        WHERE peer_key=? AND turn_id=? AND result IS NULL AND message_id IS NULL`, [peer.publicKey, binding.turnId]));
    }).catch(() => undefined).finally(() => this.receiving.delete(key)));
  }

  private async receiveAndAdmit(peer: GroupPeerEndpoint, input: Admission) {
    const { binding } = input;
    const validate = async () => {
      if (this.hooks.stopping()) throw new HubError("hub_stopping", 503);
      const row = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE peer_key=? AND turn_id=?", [peer.publicKey, binding.turnId]);
      if (!row || row.result || row.stop_requested || row.recovering || row.message_id || row.lease_until <= Date.now() || row.binding_json !== JSON.stringify(binding))
        throw new HubError("group_discussion_peer_scope_mismatch", 403);
      await this.groups.requirePeerDiscussionTargetInTransaction(peer, binding.botId, binding.sessionId);
    };
    const ownerId = (await this.store.db.serial(() => this.store.conversationInTransaction(binding.sessionId))).ownerId;
    const blocks = await receiveDiscussionFiles(this.attachments, ownerId, binding.sessionId, input.files ?? [], validate, (fileId, index) =>
      this.groups.readDiscussionPeerChunk(peer.publicKey, { direction: "input", binding, fileId, index }));
    const event = await this.db.transaction(async () => {
      await validate();
      return this.admit(peer, input, blocks.flatMap(block => "attachmentId" in block ? [block.attachmentId] : []));
    });
    if (event) this.store.emitCommitted([event]);
  }

  async authorizeReplyFile(peer: GroupPeerEndpoint, request: GroupDiscussionPeerFileRequest) {
    if (this.hooks.stopping()) throw new HubError("hub_stopping", 503);
    return this.db.serial(async () => {
      const { binding } = request;
      await this.groups.requirePeerDiscussionTargetInTransaction(peer, binding.botId, binding.sessionId);
      const row = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE peer_key=? AND turn_id=?", [peer.publicKey, binding.turnId]);
      const files = row?.reply_files_json ? groupDiscussionPeerFilesSchema.parse(JSON.parse(row.reply_files_json)) : [];
      const file = files.find(file => file.id === request.fileId);
      if (!row || row.binding_json !== JSON.stringify(binding) || !file || row.stop_requested || (row.result !== "answered" && row.result !== "partial"))
        throw new HubError("group_discussion_peer_scope_mismatch", 403);
      return { file, userId: (await this.store.conversationInTransaction(binding.sessionId)).ownerId };
    });
  }

  private async receipt(reply: ReplyBinding, row: Inbox): Promise<GroupDiscussionPeerReceipt> {
    let result = groupDiscussionStepResultSchema.safeParse(row.result).data;
    const report = row.report_json ? groupDiscussionReportSchema.parse(JSON.parse(row.report_json)) : undefined;
    let files = row.reply_files_json ? groupDiscussionPeerFilesSchema.parse(JSON.parse(row.reply_files_json)) : [];
    if (!result && row.admission_json && !row.message_id) return { ...reply, status: "active", running: false };
    if (!result && row.message_id) {
      const delivery = await this.db.get<{ status: string; outcome_json: string | null }>("SELECT status,outcome_json FROM deliveries WHERE message_id=? AND bot_id=?", [row.message_id, reply.binding.botId]);
      const state = await readDiscussionReplies(this.store, row.message_id, reply.binding.botId);
      const outcome = parseStoredDeliveryTurnOutcome(delivery?.outcome_json)?.outcome;
      if (delivery?.status === "pending" || state.live) return { ...reply, status: "active", running: state.running, ...(state.attention ? { attention: state.attention } : {}) };
      if (row.stop_requested) result = "stopped";
      else if (!delivery) result = "unavailable";
      else if (delivery.status === "cancelled" || outcome === "cancelled" || state.phases.includes("stopped")) result = "stopped";
      else if (delivery.status === "failed" || state.phases.includes("interrupted")) result = "interrupted";
      else if (state.phases.includes("error") || outcome && outcome !== "completed") result = "failed";
      else if (!report?.text.trim()) result = "no_reply";
      else result = state.phases.includes("partial") || state.error ? "partial" : "answered";
      if (result === "answered" || result === "partial") {
        const attachments = await this.db.all<{ id: string }>(`SELECT DISTINCT a.attachment_id AS id FROM messages m
          JOIN message_attachments a ON a.message_id=m.id WHERE m.reply_to=? AND m.conversation_id=? AND m.author_id=?
          AND m.author_type='bot' AND m.status='complete' ORDER BY a.attachment_id`, [row.message_id, reply.binding.sessionId, reply.binding.botId]);
        try { files = await discussionFileDescriptors(this.store, reply.binding.sessionId, attachments.map(file => file.id)); }
        catch { result = "remote_attachment_failed"; }
      }
      await this.settle(row, result, files);
    }
    if (!result) return { ...reply, status: "missing" };
    if (report && (result === "answered" || result === "partial")) {
      const { messageId: _messageId, turnId: _turnId, ...answer } = report;
      return { ...reply, status: "settled", result, report: answer, ...(files.length ? { files } : {}) };
    }
    return { ...reply, status: "settled", result };
  }

  private async settle(row: Inbox, result: GroupDiscussionStepResult, files: GroupDiscussionPeerFile[] = []) {
    const answered = result === "answered" || result === "partial";
    row.result = result;
    await this.db.run(`UPDATE group_discussion_peer_inbox SET result=?,context_json=NULL,admission_json=NULL,
      report_json=?,reply_files_json=? WHERE peer_key=? AND turn_id=?`,
    [result, answered ? row.report_json : null, answered && files.length ? JSON.stringify(files) : null, row.peer_key, row.turn_id]);
  }

  /** The durable stop fence takes effect immediately. Bound exact-input RPC
   * retries independently of the origin lease and never replay this delivery. */
  private async stopReceipt(reply: ReplyBinding, row: Inbox) {
    const { binding } = reply;
    const now = Date.now();
    const key = [row.peer_key, row.turn_id];
    const due = !row.stop_requested || row.auth_check_at <= now;
    if (!row.stop_requested) {
      row.stop_requested = 1;
      await this.db.run("UPDATE group_discussion_peer_inbox SET stop_requested=1 WHERE peer_key=? AND turn_id=?", key);
    }
    const target = row.message_id ? { binding, messageId: row.message_id } : undefined;
    const withdrawn = target && !row.result && await this.withdraw(target, false);
    if (row.result || !target || withdrawn) {
      const result = row.result === "interrupted" ? "interrupted" : "stopped";
      if (row.result !== result) await this.settle(row, result);
      return { receipt: { ...reply, status: "settled", result } as const, released: withdrawn ? target : undefined };
    }
    const receipt = await this.receipt(reply, row);
    if (receipt.status !== "active" || !due || this.stopping.has(target.messageId)) return { receipt };
    if (row.stop_attempts >= MAX_STOP_ATTEMPTS) {
      // A lost acknowledgement cannot keep the worker FIFO blocked. The
      // cancelled delivery and inbox fence both survive reconnection/restart.
      const released = await this.withdraw(target, true) ? target : undefined;
      await this.settle(row, "interrupted");
      return { receipt: { ...reply, status: "settled", result: "interrupted" } as const, released };
    }
    await this.db.run("UPDATE group_discussion_peer_inbox SET stop_attempts=stop_attempts+1,auth_check_at=? WHERE peer_key=? AND turn_id=?",
      [now + STOP_RETRY_MS, ...key]);
    return { receipt, stop: target };
  }

  private async withdraw({ binding, messageId }: Stop, includeDispatched: boolean): Promise<boolean> {
    const result = await this.db.run(`UPDATE deliveries SET status='cancelled'
      WHERE message_id=? AND bot_id=? AND status='pending'${includeDispatched ? "" : " AND dispatched=0"}`, [messageId, binding.botId]);
    return !!result.changes;
  }

  private afterRelease({ binding, messageId }: Stop): void {
    this.hooks.release(binding.botId, messageId);
  }

  private stop({ binding, messageId }: Stop): void {
    if (this.stopping.has(messageId)) return;
    this.stopping.add(messageId);
    this.hooks.track(this.hooks.stop(binding.botId, binding.sessionId, messageId).catch(() => undefined)
      .finally(() => this.stopping.delete(messageId)));
  }

  async expire(): Promise<void> {
    if (this.hooks.stopping()) return;
    const actions = await this.db.transaction(async () => {
      const now = Date.now();
      const rows = await this.db.all<Inbox>(`SELECT * FROM group_discussion_peer_inbox
        WHERE result IS NULL AND (auth_check_at<=? OR (stop_requested=0 AND lease_until<=?))
        ORDER BY auth_check_at LIMIT 32`, [now, now]);
      const stops: Stop[] = [], releases: Stop[] = [];
      for (const row of rows) {
        const binding = JSON.parse(row.binding_json) as GroupDiscussionPeerBinding;
        const expired = row.lease_until <= now;
        const revoked = !row.stop_requested && !await this.groups.mayDispatchPeerDiscussionInTransaction(row.peer_key, binding.botId, binding.sessionId);
        const reply = { protocol: GROUP_DISCUSSION_PEER_PROTOCOL, binding } as const;
        if (!expired && !revoked && !row.stop_requested) {
          await this.db.run("UPDATE group_discussion_peer_inbox SET auth_check_at=? WHERE peer_key=? AND turn_id=?", [now + STOP_RETRY_MS, row.peer_key, row.turn_id]);
          continue;
        }
        // Preserve a completed answer on natural expiry only. Authorization
        // loss and explicit Stop must suppress its report and file receipt.
        if (expired && !revoked && !row.stop_requested && (await this.receipt(reply, row)).status === "settled") continue;
        const { stop, released } = await this.stopReceipt(reply, row);
        if (stop) stops.push(stop);
        if (released) releases.push(released);
      }
      return { stops, releases };
    });
    for (const stop of actions.stops) this.stop(stop);
    for (const release of actions.releases) this.afterRelease(release);
    await this.flushLateReplies();
  }

  async dispatch(botId: string, messageId: string): Promise<{ context?: GroupDiscussionDispatch } | undefined> {
    return this.db.serial(async () => {
      const row = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE message_id=?", [messageId]);
      if (!row) return;
      const binding = JSON.parse(row.binding_json) as GroupDiscussionPeerBinding;
      // The inbox survives context cleanup. A stale worker claim can never
      // fall through to an ordinary direct-chat frame.
      return row.context_json && !row.result && !row.stop_requested && binding.botId === botId
        ? { context: groupDiscussionDispatchSchema.parse(JSON.parse(row.context_json)) }
        : {};
    });
  }

  /** A fresh queue claim that never reached the socket needs no worker stop
   * acknowledgement. A blocked reconnect replay cannot prove the same. */
  async releaseBlockedFirstDispatch(botId: string, messageId: string, sessionId: string): Promise<void> {
    const released = await this.db.transaction(async () => {
      const row = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE message_id=?", [messageId]);
      if (!row || row.result) return;
      const binding = JSON.parse(row.binding_json) as GroupDiscussionPeerBinding;
      if (binding.botId !== botId || binding.sessionId !== sessionId) return;
      const target = { binding, messageId };
      if (!await this.withdraw(target, true)) return;
      const timedOut = !row.stop_requested && (row.recovering || row.lease_until <= Date.now())
        && await this.groups.mayDispatchPeerDiscussionInTransaction(row.peer_key, botId, sessionId);
      if (!timedOut && !row.stop_requested) {
        await this.db.run("UPDATE group_discussion_peer_inbox SET stop_requested=1 WHERE peer_key=? AND turn_id=?", [row.peer_key, row.turn_id]);
      }
      await this.settle(row, timedOut ? "remote_timeout" : "stopped");
      return target;
    });
    if (released) this.afterRelease(released);
  }

  /** Called while the DB queue fences the exact delivery and the socket send. */
  async mayDispatchInTransaction(botId: string, messageId: string, sessionId: string): Promise<boolean> {
    const row = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE message_id=?", [messageId]);
    if (!row || row.result || row.stop_requested || row.recovering || row.lease_until <= Date.now()) return false;
    const binding = JSON.parse(row.binding_json) as GroupDiscussionPeerBinding;
    if (binding.botId !== botId || binding.sessionId !== sessionId) return false;
    return this.groups.mayDispatchPeerDiscussionInTransaction(row.peer_key, botId, sessionId);
  }

  mayStart(botId: string, messageId: string, sessionId: string): Promise<boolean> {
    return this.db.serial(async () => {
      const delivery = await this.db.get("SELECT 1 FROM deliveries WHERE message_id=? AND bot_id=? AND dispatched=1 AND status='pending'", [messageId, botId]);
      return !!delivery && this.mayDispatchInTransaction(botId, messageId, sessionId);
    });
  }

  async report(botId: string, raw: unknown): Promise<boolean> {
    const input = groupDiscussionReportSchema.parse(raw);
    return this.db.transaction(async () => {
      const row = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE message_id=?", [input.messageId]);
      if (!row) return false;
      const binding = JSON.parse(row.binding_json) as GroupDiscussionPeerBinding;
      if (binding.botId !== botId || binding.turnId !== input.turnId) throw new HubError("group_discussion_turn_forbidden", 403);
      if (!row.result && !row.stop_requested && row.lease_until > Date.now() &&
        await this.db.get("SELECT 1 FROM deliveries WHERE message_id=? AND bot_id=? AND dispatched=1 AND status IN ('pending','accepted')", [input.messageId, botId])) {
        await this.db.run("UPDATE group_discussion_peer_inbox SET report_json=? WHERE message_id=? AND report_json IS NULL", [JSON.stringify(input), input.messageId]);
      }
      return true;
    });
  }

  async lateReply(botId: string, raw: unknown): Promise<boolean> {
    const { messageId, turnId, ...text } = groupDiscussionLateReplySchema.parse(raw);
    const handled = await this.db.transaction(async () => {
      const row = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE message_id=?", [messageId]);
      if (!row) return false;
      const binding = groupDiscussionPeerBindingSchema.parse(JSON.parse(row.binding_json));
      if (binding.botId !== botId || binding.turnId !== turnId) throw new HubError("group_discussion_turn_forbidden", 403);
      if (!row.stop_requested && !row.report_json && !row.late_reply_json && (!row.result || ["failed", "no_reply"].includes(row.result)) &&
        await this.db.get("SELECT 1 FROM deliveries WHERE message_id=? AND bot_id=? AND dispatched=1 AND status IN ('pending','accepted')", [messageId, botId])) {
        await this.db.run("UPDATE group_discussion_peer_inbox SET late_reply_json=?,late_reply_pending_at=? WHERE message_id=?", [JSON.stringify(text), Date.now(), messageId]);
      }
      return true;
    });
    if (handled) this.hooks.track(this.flushLateReplies());
    return handled;
  }

  private async flushLateReplies(): Promise<void> {
    if (this.sendingLateReplies || this.hooks.stopping()) return;
    this.sendingLateReplies = true;
    try {
      const pending = await this.db.serial(() => this.db.all<Inbox>(`SELECT * FROM group_discussion_peer_inbox
        WHERE late_reply_pending_at<=? ORDER BY late_reply_pending_at LIMIT 4`, [Date.now()]));
      await Promise.all(pending.map(async row => {
        const binding = groupDiscussionPeerBindingSchema.parse(JSON.parse(row.binding_json));
        const key = [row.peer_key, row.turn_id];
        const allowed = await this.db.serial(async () => {
          const current = await this.db.get<Inbox>("SELECT * FROM group_discussion_peer_inbox WHERE peer_key=? AND turn_id=?", key);
          return !!current && !current.stop_requested && (!current.result || ["failed", "no_reply"].includes(current.result))
            && await this.groups.mayDispatchPeerDiscussionInTransaction(row.peer_key, binding.botId, binding.sessionId);
        });
        try {
          if (allowed) await this.groups.sendDiscussionPeerLateReply(row.peer_key, { binding, ...groupDiscussionLateTextSchema.parse(JSON.parse(row.late_reply_json!)) });
        } catch {
          await this.db.serial(() => this.db.run("UPDATE group_discussion_peer_inbox SET late_reply_pending_at=? WHERE peer_key=? AND turn_id=?", [Date.now() + STOP_RETRY_MS, ...key]));
          return;
        }
        await this.db.serial(() => this.db.run("UPDATE group_discussion_peer_inbox SET late_reply_pending_at=NULL WHERE peer_key=? AND turn_id=?", key));
      }));
    } finally { this.sendingLateReplies = false; }
  }
}
