import { readTeamworkConfirmation } from "./teamwork-confirmation.js";
import { emptyTeamworkCancellation, TEAMWORK_PEER_STOP_PATH, TEAMWORK_PEER_STOP_TARGET, teamworkCancellationSchema, teamworkWorkBindingSchema, type TeamworkWorkBinding, type TeamworkCancellation } from "../client-protocol/teamwork-stop.js";
import { forwardedTeamworkScope, registerTeamworkParticipant, requireTeamworkWorkOpen, teamworkInputBinding } from "./teamwork-stop.js";
import { createHash, randomUUID, verify } from "node:crypto";
import { open } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { CHUNK_BYTES, idSchema, textSchema, uploadSchema, blocksText, type Block, type Conversation } from "../client-protocol/index.js";
import { AUTO_ENGINE_PROBE_TARGET_BOT, BOT_PASSPORT_TTL_MS, BOT_PASSPORT_CLOCK_SKEW_MS, TargetResolutionError, botLocalRequestSchema, botMessageTargetSchema, botPassportProof, botPairNonce, botPairScope, botSourceSchema, isBotControl, parseAutoEngineTarget, parseStoredDeliveryTurnOutcome, resolveBotTarget, signedBotPassportSchema, type BotMessageTurnOutcome, type BotPassport, type BotSource, type BotMessageTarget, type SignedBotPassport } from "../client-protocol/bot-messages.js";
import { createBotSchema } from "../client-protocol/bots.js";
import type { QuotaDirectory } from "../client-protocol/engine-quota.js";
import { hostBalanceResourcesSchema, type HostBalanceResources } from "../client-protocol/host-balance-resources.js";
import { evaluateHostEngineCandidate, hostBalancePreferencesUpdateSchema, selectBalancedHost, type HostBalanceCandidate, type HostBalancePreference, type HostBalanceSelectionReason } from "../client-protocol/host-balancer.js";
import { readHostBalanceResources } from "./host-balance-resources.js";
import { networkCanonical, type NetworkHost } from "../client-protocol/private-network.js";
import { anyRun, isRunActive, nativeRun, runOutcomeHint, runSummarySchema } from "../client-protocol/run.js";
import { hashSecret, parsePublicKey, type HubAuth } from "./auth.js";
import { HubError, type HubStore } from "./store.js";
import type { HubAttachments } from "./attachments.js";
import type { PrivateNetwork } from "./private-network.js";
import { TEAMWORK_HANDOFF_PATH, teamworkAttestSchema, teamworkDispatchSchema, teamworkHandoffSchema } from "../client-protocol/teamwork-handoff.js";
import { exchangeBotMessage } from "./bot-message-transport.js";
import { botMessageGrantsCommandSchema, crossHostMessageGrantsCommandSchema, crossHostPairGrantCommandSchema, messageHostIdSchema, type BotMessageGrantsSnapshot, type CrossHostMessageGrantsSnapshot } from "../client-protocol/bot-message-grants.js";
import { botMessageCapabilitiesSchema, botMessageSendSchema, botMessageSteeringCommandSchema, botSteerRejectionReason, supportsBotMessageSteerEngine,
  type BotMessageDelivery, type BotMessageDeliveryReceipt, type BotMessageSteeringSnapshot, type BotSteerFallbackReason } from "../client-protocol/bot-message-delivery.js";
import { botSteerCallSchema, botSteerStatusSchema, steerResultSchema, type SteerResult } from "../client-protocol/steering.js";
import { teamworkReplyContent, type TeamworkInputStatus } from "../client-protocol/teamwork-progress.js";
import { teamworkFinalReply, teamworkReplyText } from "../client-protocol/teamwork-reply.js";
import type { TeamworkPendingApproval } from "../client-protocol/teamwork.js";
import { hasPendingCardAction } from "../client-protocol/message-clear.js";
import { BOT_COMMS_LIMIT, botCommDeliverySchema, botCommItemSchema, conversationBotCommsSchema, type BotCommDelivery, type BotCommItem, type BotCommPendingApproval, type BotCommStatus, type ConversationBotComms } from "../client-protocol/workspace-comms.js";
import type { Message } from "../client-protocol/index.js";
import { STEER_EDGE_LIMIT, STEER_EDGE_WINDOW_MS, STEER_TURN_LIMIT, offlineSteering, steerFallbackNotice, steeringDisabledKey, type BotMessageSteeringHooks, type IncomingMemo } from "./bot-message-steering.js";
import { BOT_COMMS_SHARED_FOLDER_NAME, ConversationFolders, botCommsSharedFolderKey } from "./conversation-folders.js";
import type { ConversationFoldersState } from "../client-protocol/conversation-folders.js";
import { REMOTE_DISPATCH_TARGET_BOT } from "../client-protocol/dispatch.js";

export const messageHostId = (key: string) => `hub_${createHash("sha256").update(Buffer.from(key, "base64")).digest("hex")}`;
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const activeRunPhases = runSummarySchema.shape.phase.options.filter(isRunActive);
const activeRunPhaseParams = activeRunPhases.map(() => "?").join(",");
const memoKey = (kind: string, ...parts: string[]) => `bot-messages:${kind}:${hashSecret(JSON.stringify(parts))}`;
export const botMessageInputClientId = (sourceKey: string, sourceBot: string, requestId: string) =>
  `bm_${hashSecret(memoKey("incoming", sourceKey, sourceBot, requestId))}`;
const TRACE_LIMIT = 32;
/** An outgoing trace nobody has updated for this long is no longer shown as in progress: only a later
 * `wait` by the sending Bot updates a cross-host trace, and a Bot may never wait. */
const TRACE_STALE_MS = 2 * 60 * 60_000;
/** Incoming handoffs are listed from this far back; older ones are ordinary history of the chat. */
const INCOMING_COMMS_WINDOW_MS = 7 * 24 * 60 * 60_000;
const SETTLED_TARGETS_LIMIT = 512;
const traceIndexKey = (conversationId: string) => `bot-messages:trace-index:${conversationId}`;
const traceKey = (conversationId: string, sourceBot: string, requestId: string) => `bot-messages:trace:${conversationId}:${hashSecret(JSON.stringify([sourceBot, requestId]))}`;
const traceMsgRefKey = (sourceBot: string, targetHostId: string, messageId: string) => `bot-messages:trace-msg:${hashSecret(JSON.stringify([sourceBot, targetHostId, messageId]))}`;
/** `replies` names the input whose Bot replies were quoted: the message itself, or the turn a steered message joined. */
type LocalTargetState = { status: BotCommStatus; delivery?: BotCommDelivery; deliveryReason?: string; replyExcerpt?: string; pendingApproval?: BotCommPendingApproval; updatedAt: number; finishedAt?: number; replies?: { botId: string; inputId: string } };
/** A steer the engine reported as adopted after the Gateway's answer was already "cannot tell". */
const adoptedSteer = (control: Extract<Block, { type: "steering" }>) => control.application?.status === "applied" || control.application?.status === "absorbed";
type OutgoingTrace = {
  sourceConversationId: string;
  contextMessageId?: string;
  requestId: string;
  sourceHostId: string;
  sourceHostName: string;
  sourceBotId: string;
  sourceBotName: string;
  targetHostId: string;
  targetHostName: string;
  targetBotId?: string;
  targetBotName: string;
  crossHost: boolean;
  targetConversationId?: string;
  targetConversationTitle?: string;
  targetMessageId?: string;
  hops: number;
  sentExcerpt?: string;
  replyExcerpt?: string;
  remoteStatus?: string;
  delivery?: BotCommDelivery;
  deliveryReason?: string;
  sentAt: number;
  updatedAt: number;
  finishedAt?: number;
};
const trimExcerpt = (value: string | undefined, max: number): string | undefined => {
  if (!value) return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length <= max ? normalized : `${normalized.slice(0, Math.max(1, max - 1))}…`;
};
const parseDeliveryActual = (value: unknown): BotCommDelivery | undefined => {
  const parsed = botCommDeliverySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
const extractCardMarkdown = (elements: { type?: string; text?: string; children?: unknown[] }[] | undefined): string[] => {
  if (!Array.isArray(elements)) return [];
  const out: string[] = [];
  for (const el of elements) {
    if (el.type === "markdown" && typeof el.text === "string" && el.text.trim()) out.push(el.text.trim());
    if (Array.isArray(el.children)) out.push(...extractCardMarkdown(el.children as { type?: string; text?: string; children?: unknown[] }[]));
  }
  return out;
};
const summarizePendingCard = (messageId: string, blocks: Block[]): BotCommPendingApproval | undefined => {
  for (const block of blocks) {
    if (block.type !== "card" || !hasPendingCardAction([block])) continue;
    const title = trimExcerpt(block.title, 140);
    const md = extractCardMarkdown(block.elements).join(" ");
    const detailText = md || blocksText([block]).replace(title ?? "", "").trim();
    const detail = trimExcerpt(detailText, 240);
    return { messageId, ...(title ? { title } : {}), ...(detail ? { detail } : {}) };
  }
  return undefined;
};
/** Steer records with no final outcome yet (pending call or unconfirmed),
 * per recipient Bot; reconciled when its worker attaches. Bot IDs are idSchema. */
const OPEN_STEER = "bot-messages:steer-open:";
const openSteerKey = (botId: string, messageId: string) => `${OPEN_STEER}${botId}:${messageId}`;
/** `sourceKey` lets attach-time reconciliation recheck the source's current grant (review V3). */
type OpenSteer = { key: string; conversationId: string; sourceKey?: string };
type Guard = () => Promise<unknown>;
// A pair policy covers direct collaboration only. Never enumerate group titles,
// subtopics, or dispatch tickets by virtue of joining a pair.
const pairConversation = "c.type='direct' AND c.parent_id IS NULL AND c.ticket_json IS NULL AND (SELECT COUNT(*) FROM conversation_members cm WHERE cm.conversation_id=c.id AND cm.member_type='bot')=1";
type Grant = { sourceKey: string; sourceBot: string; targetBot: string; revoked: boolean };
const grantSchema = z.object({ sourceHost: z.string().min(1).max(256), sourceBot: idSchema, targetBot: z.string().min(1).max(256), revoke: z.boolean().default(false) }).strict();
const LOCAL_GRANTS_EPOCH = "bot-messages:local-grants-revision", CROSS_HOST_GRANTS_EPOCH = "bot-messages:cross-host-grants-revision";
// Only the host list of the stored signed membership is read here; message
// eligibility itself is always PrivateNetwork.requireMessagePeerInTransaction.
const storedMembershipHostsSchema = z.object({ membership: z.object({ manifest: z.object({ id: z.string(),
  hosts: z.array(z.object({ publicKey: z.string(), name: z.string(), state: z.string(), revoked: z.boolean() }).passthrough()) }).passthrough() }).passthrough().optional() }).passthrough();
type CrossHostState = { snapshot: CrossHostMessageGrantsSnapshot; keys: Map<string, string>; live: Set<string>; listed: Set<string> };
const resolutionCode = (error: TargetResolutionError): unknown => { try { return (JSON.parse(error.message) as { code?: unknown }).code; } catch { return undefined; } };
/** A steer condition (limit, owner switch, engine, chat shape) that no longer holds inside the creating transaction: that write rolls back and the message is queued instead. */
class SteerLimitReached extends Error { constructor(readonly reason: BotSteerFallbackReason) { super(reason); } }
/** Attach-time reconciliation found the source may no longer deliver (review V3). */
class NotDeliverable extends Error { constructor(readonly reason: string) { super(reason); } }
const TEAMWORK_PROGRESS_LIMIT = 200;
export const teamworkProgressSchema = z.array(z.object({
  id: idSchema,
  version: z.number().int().nonnegative(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
})).max(TEAMWORK_PROGRESS_LIMIT);

type ReplyState = {
  status: string;
  activeReplies?: number;
  pendingApproval?: TeamworkPendingApproval;
  teamworkText?: string;
  teamworkFailed?: boolean;
  teamworkConfirmation?: true;
  teamworkProgress?: z.infer<typeof teamworkProgressSchema>;
  teamworkInputStatus?: TeamworkInputStatus;
  replyReceived: boolean;
  turnOutcome: BotMessageTurnOutcome;
  limitMinutes?: number;
  text: string;
  files: { id: string; name: string; size: number; mime: string; sha256: string }[];
  truncated: boolean;
};
type WaitResult = BotMessageTarget & { messageId: string } & ReplyState & { delivery?: BotMessageDeliveryReceipt; reply?: { kind: "merged_turn"; turnMessageId: string } };
type OutgoingSendMemo = { content: string; state: "unconfirmed"; at: number; legacyScopeVerified?: true };
/** Everything receive() resolved for one send; the delivery paths share it. */
type DeliveryContext = { p: BotPassport; bot: { id: string; name: string }; target: BotMessageTarget; input: { text: string; attachments: string[] }; delivery: BotMessageDelivery; followUpTo?: string;
  key: string; content: string; clientMsgId: string; scope: (admitting?: boolean) => Promise<void>; attachmentGuard: (id: string) => Promise<void>; guard: Guard; validate: Guard };

export const HOST_BALANCE_PREFERENCES_META_KEY = "host-balance:preferences" as const;
const autoEngineProbeRequestSchema = z.object({
  engine: createBotSchema.shape.engine,
  model: z.string().max(128).optional(),
}).strict();
const autoEngineProbeResponseSchema = z.union([
  z.object({ eligible: z.literal(false) }).strict(),
  z.object({
    eligible: z.literal(true),
    hostId: idSchema,
    hostName: z.string().max(256),
    online: z.literal(true),
    engineAvailable: z.boolean(),
    loginRequired: z.boolean(),
    quotaExhausted: z.boolean(),
    resources: hostBalanceResourcesSchema,
    matchingBotId: idSchema,
    matchingBotName: z.string().max(256),
  }).strict(),
]);
type AutoEngineProbeResponse = z.infer<typeof autoEngineProbeResponseSchema>;
type AutoEngineMemo = {
  engine: string;
  model: string;
  hostPublicKey: string;
  hostId: string;
  botId: string;
  selectionReason: HostBalanceSelectionReason;
};

/** A narrow peer protocol, independent of Agent Bus. All authority is checked
 * by the receiving Hub; the CLI never receives either Hub's signing key. */
export class BotMessages {
  constructor(readonly store: HubStore, readonly auth: HubAuth, readonly network: PrivateNetwork, readonly attachments: HubAttachments,
    readonly exchange: typeof exchangeBotMessage = exchangeBotMessage,
    readonly workerCapable: (botId: string) => boolean | undefined = () => undefined,
    // Live App sockets learn about conversations only when told, as for every
    // other creation path; otherwise a delegated chat stays hidden until reconnect.
    readonly conversationCreated: (userId: string, conversation: Conversation) => void = () => undefined,
    /** Hub → Gateway calls for steered delivery (issue #62); HubServer owns them. */
    public steering: BotMessageSteeringHooks = offlineSteering,
    /** Host-local folder service and live-client broadcast for new Bot communication chats (#335). */
    readonly folders: ConversationFolders = new ConversationFolders(store.db),
    readonly foldersUpdated: (userId: string, folders: ConversationFoldersState) => void = () => undefined) {}
  /** Cross-host Superagent dispatch handler (issue #86); HubServer wires it. */
  public stopTeamwork?: (work: TeamworkWorkBinding, validate: Guard) => Promise<TeamworkCancellation>;
  public readTeamworkInputStatus?: (botId: string, conversationId: string, messageId: string) => Promise<TeamworkInputStatus>;
  public remoteDispatch?: (passport: BotPassport, routePath: string, data: Record<string, unknown>, localAdmission?: Guard) => Promise<unknown>;
  /** Host resource sampler for Bot-to-Bot auto-host engine delegation (#88). */
  public readBalanceResources: () => Promise<HostBalanceResources> = () => readHostBalanceResources(this.store);
  /** Cached engine quota directory reader for Bot-to-Bot auto-host engine delegation (#88). */
  public readQuotaDirectory?: () => Promise<QuotaDirectory | undefined>;
  /** Ring buffer of recently selected Host IDs so equally idle Hosts share consecutive delegations (#88). */
  private readonly recentAutoHosts: string[] = [];
  /** Steer records whose Gateway call this process is still awaiting: they are
   * reconciled only after that call has returned or been lost. */
  private readonly steersInFlight = new Set<string>();
  /** In-flight records a reconciliation (a worker attach) skipped: if their call is then lost, nothing else would ask again. */
  private readonly skippedInFlight = new Set<string>();
  private async memo<T>(key: string): Promise<T | undefined> {
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [key]);
    return row ? JSON.parse(row.value) as T : undefined;
  }
  private put(key: string, value: unknown) { return this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]); }
  private async hosts(guard?: Guard) {
    const view = await this.network.view(guard);
    const hosts = [view.host, ...(view.membership?.manifest.hosts ?? []).filter(h => h.publicKey !== view.host.publicKey && h.state === "active" && !h.revoked)];
    return hosts.map(h => ({ ...h, id: messageHostId(h.publicKey) }));
  }
  /** This Host as a Bot-message source (dispatcher ticket inputs and notices). */
  async ownSource(): Promise<{ hostId: string; hostName: string }> {
    const host = (await this.hosts()).find(h => h.publicKey === this.auth.publicKey)!;
    return { hostId: host.id, hostName: host.name };
  }
  async grant(raw: unknown, guard: Guard, admit?: Guard, actor = "owner") {
    const input = grantSchema.parse(raw);
    // Allow, and revocation of a current edge, keep the active-peer/live-Bot
    // rules. Like the App's Cross-host scope, a revocation the current rules
    // reject may still remove an existing stored edge (a removed or departed
    // source Host, or a deleted recipient). Beyond the existing resolution
    // (Hosts listed in current membership, live Bots), only an exact `hub_` Host
    // ID or deleted Bot ID resolves such an edge. Without a current stored edge
    // the original rejection stands, so no grant or tombstone is created.
    let residual: unknown;
    const resolve = async <T>(current: () => Promise<T>, exact: () => Promise<T | undefined>): Promise<T> => {
      try { return await current(); }
      catch (error) {
        if (!input.revoke || !(error instanceof TargetResolutionError) || resolutionCode(error) !== "target_not_found") throw error;
        const found = await exact();
        if (!found) throw error;
        residual ??= error; return found;
      }
    };
    const host = await resolve<{ id: string; publicKey: string }>(async () => resolveBotTarget(input.sourceHost, await this.hosts(guard), "host"),
      () => this.store.db.serial(async () => { await guard(); return this.storedSourceHost(input.sourceHost); }));
    const bot = await resolve<{ id: string }>(async () => resolveBotTarget(input.targetBot, await this.store.bots("owner"), "bot"),
      () => this.store.db.serial(async () => {
        await guard();
        return idSchema.safeParse(input.targetBot).success && await this.store.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NOT NULL", [input.targetBot]) ? { id: input.targetBot } : undefined;
      }));
    const key = memoKey("grant", host.publicKey, input.sourceBot, bot.id);
    const stored = async () => {
      const grant = await this.memo<Grant>(key);
      return !!grant && !grant.revoked && grant.sourceKey === host.publicKey && grant.sourceBot === input.sourceBot && grant.targetBot === bot.id;
    };
    // Reject before spending the owner's one-use proof; repeated in the write.
    if (residual && !await this.store.db.serial(stored)) throw residual;
    await this.store.db.transaction(async () => {
      await guard(); await admit?.();
      try { await this.network.requireMessagePeerInTransaction(host.publicKey); }
      catch (error) { if (!input.revoke || !(error instanceof HubError)) throw error; residual ??= error; }
      if (!await this.store.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL", [bot.id])) {
        if (!input.revoke) throw new HubError("bot_deleted", 410);
        residual ??= new HubError("bot_deleted", 410);
      }
      if (residual && !await stored()) throw residual;
      await this.put(key, { sourceKey: host.publicKey, sourceBot: input.sourceBot, targetBot: bot.id, revoked: input.revoke } satisfies Grant);
      // Either tab's revision covers CLI writes, including allow/revoke ABA.
      await this.put(host.publicKey === this.auth.publicKey ? LOCAL_GRANTS_EPOCH : CROSS_HOST_GRANTS_EPOCH, randomUUID());
      await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), actor, input.revoke ? "bot-message.grant-revoked" : "bot-message.granted", JSON.stringify({ hostId: host.id, sourceBot: input.sourceBot, targetBot: bot.id, ...(residual ? { residual: true } : {}) })]);
    });
    return { hostId: host.id, sourceBotId: input.sourceBot, botId: bot.id, revoked: input.revoke };
  }
  /** Caller holds the DB queue. The source key of a stored edge, by exact `hub_` ID only. */
  private async storedSourceHost(id: string): Promise<{ id: string; publicKey: string } | undefined> {
    if (!messageHostIdSchema.safeParse(id).success) return undefined;
    for (const row of await this.store.db.all<{ key: string; value: string }>("SELECT key,value FROM meta WHERE key LIKE 'bot-messages:grant:%' ORDER BY key")) {
      const grant = JSON.parse(row.value) as Grant;
      if (row.key === memoKey("grant", grant.sourceKey, grant.sourceBot, grant.targetBot) && messageHostId(grant.sourceKey) === id) return { id, publicKey: grant.sourceKey };
    }
    return undefined;
  }
  private async grantsInTransaction(): Promise<BotMessageGrantsSnapshot> {
    // Internal dispatch workers are not user-selectable grant endpoints. Keep
    // their stored grants and task history intact; filter only this snapshot.
    const bots = await this.store.db.all<{ id: string; name: string; online: number }>("SELECT id,name,online FROM bots WHERE deleted_at IS NULL AND role!='worker' ORDER BY id");
    const ids = new Set(bots.map(bot => bot.id));
    const rows = await this.store.db.all<{ key: string; value: string }>("SELECT key,value FROM meta WHERE key LIKE 'bot-messages:grant:%' ORDER BY key");
    const local: Grant[] = [];
    for (const row of rows) {
      const grant = JSON.parse(row.value) as Grant;
      if (grant.sourceKey === this.auth.publicKey && ids.has(grant.sourceBot) && ids.has(grant.targetBot)
        && row.key === memoKey("grant", grant.sourceKey, grant.sourceBot, grant.targetBot)) local.push(grant);
    }
    const epoch = await this.memo<string>(LOCAL_GRANTS_EPOCH) ?? "legacy";
    return { revision: hashSecret(networkCanonical({ epoch, ids: [...ids], local, selfTargetSupported: true })), selfTargetSupported: true,
      bots: bots.map(bot => ({ ...bot, online: !!bot.online })),
      grants: local.filter(grant => !grant.revoked).map(({ sourceBot, targetBot }) => ({ sourceBot, targetBot })) };
  }
  async readGrants(userId: string, guard: Guard): Promise<BotMessageGrantsSnapshot> {
    return this.store.db.serial(async () => { await guard(); await this.store.requireOwner(userId); return this.grantsInTransaction(); });
  }
  async updateGrants(userId: string, actor: string, raw: unknown, guard: Guard, admit: Guard): Promise<BotMessageGrantsSnapshot> {
    const command = botMessageGrantsCommandSchema.parse(raw);
    return this.store.db.transaction(async () => {
      await guard(); await this.store.requireOwner(userId); await admit();
      const before = await this.grantsInTransaction();
      if (command.revision !== before.revision) throw new HubError("bot_message_grants_changed", 409);
      const ids = new Set(before.bots.map(bot => bot.id));
      if (!ids.has(command.sourceBot) || command.changes.some(change => !ids.has(change.targetBot))) throw new HubError("bot_deleted", 410);
      for (const change of command.changes) {
        await this.put(memoKey("grant", this.auth.publicKey, command.sourceBot, change.targetBot),
          { sourceKey: this.auth.publicKey, sourceBot: command.sourceBot, targetBot: change.targetBot, revoked: !change.allowed } satisfies Grant);
      }
      await this.put(LOCAL_GRANTS_EPOCH, randomUUID());
      await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), actor, "bot-message.grants-updated", JSON.stringify({ sourceBot: command.sourceBot, changes: command.changes.map(change => ({ ...change,
        previous: before.grants.some(grant => grant.sourceBot === command.sourceBot && grant.targetBot === change.targetBot) })) })]);
      return this.grantsInTransaction();
    });
  }
  /** Caller holds the DB queue. The receiving Host's view of one-way edges from
   * other Hosts to its own Bots. `hostName` is display-only. Workers stay hidden
   * as in the local tab; their stored grants and history remain untouched. */
  private async crossHostInTransaction(hostName: string): Promise<CrossHostState> {
    const own = this.auth.publicKey, ownId = messageHostId(own);
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key='private-network:v1'");
    const manifest = row ? storedMembershipHostsSchema.parse(JSON.parse(row.value)).membership?.manifest : undefined;
    const scopes = new Map<string, string>(), sources: string[] = [];
    const names = new Map<string, string>(), keys = new Map<string, string>(), available = new Set<string>();
    for (const host of manifest?.hosts ?? []) {
      if (host.publicKey === own) continue;
      const id = messageHostId(host.publicKey);
      names.set(id, host.name); keys.set(id, host.publicKey);
      // Each check reloads network state; only active entries (at most 32) can pass.
      if (host.state !== "active" || host.revoked) continue;
      try {
        const scope = await this.network.messagePairScopeInTransaction(host.publicKey);
        available.add(id);
        scopes.set(id, scope);
        if (await this.memo<string>(memoKey("pair", host.publicKey)) === scope) sources.push(id);
      } catch (error) { if (!(error instanceof HubError)) throw error; }
    }
    const bots = await this.store.db.all<{ id: string; name: string; online: number; role: string; deleted_at: number | null }>("SELECT id,name,online,role,deleted_at FROM bots WHERE role!='worker' ORDER BY id");
    const byId = new Map(bots.map(bot => [bot.id, bot]));
    const grants: CrossHostMessageGrantsSnapshot["grants"] = [];
    for (const row of await this.store.db.all<{ key: string; value: string }>("SELECT key,value FROM meta WHERE key LIKE 'bot-messages:grant:%' ORDER BY key")) {
      const grant = JSON.parse(row.value) as Grant;
      if (grant.revoked || grant.sourceKey === own || !byId.has(grant.targetBot) || !idSchema.safeParse(grant.sourceBot).success
        || row.key !== memoKey("grant", grant.sourceKey, grant.sourceBot, grant.targetBot)) continue;
      const id = messageHostId(grant.sourceKey);
      keys.set(id, grant.sourceKey);
      grants.push({ sourceHost: id, sourceBot: grant.sourceBot, targetBot: grant.targetBot });
    }
    const order = (x: string, y: string) => x < y ? -1 : x > y ? 1 : 0;
    grants.sort((x, y) => order(x.sourceHost, y.sourceHost) || order(x.sourceBot, y.sourceBot) || order(x.targetBot, y.targetBot));
    const targets = new Set(grants.map(grant => grant.targetBot)), live = new Set(bots.filter(bot => bot.deleted_at === null).map(bot => bot.id));
    const listed = bots.filter(bot => bot.deleted_at === null || targets.has(bot.id));
    const residual = new Set(grants.map(grant => grant.sourceHost));
    const hosts = [...new Set([...available, ...residual])].sort(order).map(id => ({ id, name: names.get(id) ?? id, available: available.has(id), ...(scopes.has(id) ? { pairScope: scopes.get(id)! } : {}) }));
    // Names and online state are excluded so they never invalidate a draft.
    const epoch = await this.memo<string>(CROSS_HOST_GRANTS_EPOCH) ?? "legacy";
    const revision = hashSecret(networkCanonical({ kind: "cross-host", epoch, network: manifest?.id ?? null, peers: hosts.map(h => [h.id, h.pairScope ?? null]), sources: sources.sort(order), live: [...live], grants }));
    return { keys, live, listed: new Set(listed.map(bot => bot.id)), snapshot: { revision, host: { id: ownId, name: hostName }, hosts, grants,
      ...(manifest ? { mutual: { networkId: manifest.id, sources } } : {}),
      bots: listed.map(bot => bot.deleted_at === null ? { id: bot.id, name: bot.name, online: !!bot.online, ...(bot.role ? { pairExcluded: true as const } : {}) } : { id: bot.id, name: bot.name, online: false, deleted: true as const }) } };
  }
  async readCrossHostGrants(userId: string, guard: Guard): Promise<CrossHostMessageGrantsSnapshot> {
    const check = async () => { await guard(); await this.store.requireOwner(userId); };
    const { host } = await this.network.view(check);
    return this.store.db.serial(async () => { await check(); return (await this.crossHostInTransaction(host.name)).snapshot; });
  }
  /** Owner + one-use device proof (`admit`); every check repeats in the write
   * transaction. A batch is all-or-nothing: an allow for a source that is not
   * a current message peer rejects its revocations too. Revocation needs an
   * existing visible edge, which keeps removed/offline sources revocable. */
  async updateCrossHostGrants(userId: string, actor: string, raw: unknown, guard: Guard, admit: Guard): Promise<CrossHostMessageGrantsSnapshot> {
    const command = z.union([crossHostMessageGrantsCommandSchema, crossHostPairGrantCommandSchema]).parse(raw);
    const check = async () => { await guard(); await this.store.requireOwner(userId); };
    const { host } = await this.network.view(check);
    return this.store.db.transaction(async () => {
      await check(); await admit();
      const before = await this.crossHostInTransaction(host.name);
      if (command.revision !== before.snapshot.revision) throw new HubError("bot_message_grants_changed", 409);
      // This Host's own Bots use the local tab, which also excludes worker sources.
      if (command.sourceHost === before.snapshot.host.id) throw new HubError("bot_message_grant_local_source", 400);
      const sourceKey = before.keys.get(command.sourceHost);
      if (!sourceKey) throw new HubError("bot_message_host_not_found", 404);
      if (command.operation === "cross-host-pair-grant") {
        const peer = before.snapshot.hosts.find(h => h.id === command.sourceHost);
        if (!peer?.pairScope || command.networkId !== before.snapshot.mutual?.networkId) throw new HubError("bot_message_grants_changed", 409);
        const key = memoKey("pair", sourceKey);
        if (command.enabled) await this.put(key, peer.pairScope);
        else await this.store.db.run("DELETE FROM meta WHERE key=?", [key]);
        await this.put(CROSS_HOST_GRANTS_EPOCH, randomUUID());
        await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), actor,
          "bot-message.cross-host-pair-updated", JSON.stringify({ sourceHost: command.sourceHost, enabled: command.enabled })]);
        return (await this.crossHostInTransaction(host.name)).snapshot;
      }
      const existing = new Set(before.snapshot.grants.filter(grant => grant.sourceHost === command.sourceHost && grant.sourceBot === command.sourceBot).map(grant => grant.targetBot));
      if (command.changes.some(change => change.allowed)) await this.network.requireMessagePeerInTransaction(sourceKey);
      for (const change of command.changes) {
        if (change.allowed ? !before.live.has(change.targetBot) : !before.listed.has(change.targetBot)) throw new HubError("bot_deleted", 410);
        if (!change.allowed && !existing.has(change.targetBot)) throw new HubError("bot_message_grant_not_found", 409);
      }
      for (const change of command.changes) await this.put(memoKey("grant", sourceKey, command.sourceBot, change.targetBot),
        { sourceKey, sourceBot: command.sourceBot, targetBot: change.targetBot, revoked: !change.allowed } satisfies Grant);
      await this.put(CROSS_HOST_GRANTS_EPOCH, randomUUID());
      await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), actor, "bot-message.cross-host-grants-updated", JSON.stringify({ sourceHost: command.sourceHost, sourceBot: command.sourceBot,
        changes: command.changes.map(change => ({ ...change, previous: existing.has(change.targetBot) })) })]);
      return (await this.crossHostInTransaction(host.name)).snapshot;
    });
  }
  /** Never infer pair consent from a directory entry or an individual grant.
   * All three helpers run inside the caller's database serial guard. */
  private async regularBot(botId: string): Promise<boolean> {
    return !!await this.store.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL AND role=''", [botId]);
  }
  private async messageNonce(peer: string, botId: string): Promise<string> {
    const uuid = randomUUID();
    if (peer === this.auth.publicKey) return uuid;
    const scope = await this.memo<string>(memoKey("pair", peer));
    if (!scope || scope !== await this.network.messagePairScopeInTransaction(peer) || !await this.regularBot(botId)) return uuid;
    return botPairNonce(scope, uuid);
  }
  private async pairEnabled(peer: string, scope?: string): Promise<boolean> {
    return !!scope && peer !== this.auth.publicKey && scope === await this.memo<string>(memoKey("pair", peer))
      && scope === await this.network.messagePairScopeInTransaction(peer);
  }
  /** Route pacing can take longer than a permission edit. Recheck before writing. */
  private exchangeMessage(host: NetworkHost, passport: BotPassport, body: Buffer, signature = this.auth.signBotPassport(passport)) {
    const scope = botPairScope(passport);
    return this.exchange(host, { passport, signature }, body, scope
      ? () => this.store.db.serial(async () => {
        if (!await this.pairEnabled(host.publicKey, scope) || !await this.regularBot(passport.source.botId)) throw new HubError("bot_message_grant_revoked", 403);
      }) : undefined);
  }
  private async allowed(p: BotPassport, botId: string, conversationId?: string): Promise<"pair" | "individual"> {
    if (p.expiresAt <= Date.now() - BOT_PASSPORT_CLOCK_SKEW_MS || p.expiresAt > Date.now() + BOT_PASSPORT_TTL_MS + BOT_PASSPORT_CLOCK_SKEW_MS) throw new HubError("bot_message_passport_expired", 401);
    await this.network.requireMessagePeerInTransaction(p.sourceKey);
    const grant = await this.memo<Grant>(memoKey("grant", p.sourceKey, p.source.botId, botId));
    if (grant && !grant.revoked) {
      if (!await this.store.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL", [botId])) throw new HubError("bot_deleted", 410);
      return "individual";
    }
    if (!await this.pairEnabled(p.sourceKey, botPairScope(p)) || !await this.regularBot(botId)) {
      throw new HubError(grant ? "bot_message_grant_revoked" : "bot_message_not_authorized", 403);
    }
    if (conversationId && !await this.store.db.get(`SELECT 1 FROM conversations c WHERE c.id=? AND ${pairConversation}`, [conversationId])) {
      throw new HubError("bot_message_not_authorized", 403);
    }
    return "pair";
  }
  /** Owner-managed per-Host load-balancing preferences stored on this Hub for Bot-to-Bot delegation (#88). */
  async readHostBalancePreferences(userId: string, guard?: Guard): Promise<{ hostPreferences: Record<string, HostBalancePreference> }> {
    return this.store.db.serial(async () => {
      await guard?.();
      await this.store.requireOwner(userId);
      const stored = await this.memo<{ hostPreferences?: Record<string, HostBalancePreference> }>(HOST_BALANCE_PREFERENCES_META_KEY);
      const parsed = hostBalancePreferencesUpdateSchema.safeParse(stored ?? {});
      return parsed.success ? parsed.data : { hostPreferences: {} };
    });
  }
  async updateHostBalancePreferences(userId: string, actor: string, raw: unknown, guard?: Guard): Promise<{ hostPreferences: Record<string, HostBalancePreference> }> {
    const parsed = hostBalancePreferencesUpdateSchema.parse(raw);
    return this.store.db.transaction(async () => {
      await guard?.();
      await this.store.requireOwner(userId);
      await this.put(HOST_BALANCE_PREFERENCES_META_KEY, parsed);
      await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), actor, "host-balance.preferences-updated", JSON.stringify({ count: Object.keys(parsed.hostPreferences).length })]);
      return parsed;
    });
  }
  private async probeOwnAutoEngine(sourceKey: string, sourceBotId: string, engine: z.infer<typeof createBotSchema.shape.engine>, model: string | undefined, guard?: Guard, pairScope?: string): Promise<AutoEngineProbeResponse> {
    const grantedBots = await this.store.db.serial(async () => {
      await guard?.();
      await this.network.requireMessagePeerInTransaction(sourceKey);
      const rows = await this.store.db.all<{ id: string; name: string; engine: string; model: string; online: number; role: string | null }>(
        "SELECT id,name,engine,model,online,role FROM bots WHERE deleted_at IS NULL AND online=1 AND (role IS NULL OR role NOT IN ('worker','dispatcher')) ORDER BY name,id",
      );
      const allowed: Array<{ id: string; name: string; engine: string; model: string; online: boolean }> = [];
      const paired = await this.pairEnabled(sourceKey, pairScope);
      for (const bot of rows) {
        const grant = await this.memo<Grant>(memoKey("grant", sourceKey, sourceBotId, bot.id));
        if ((grant && !grant.revoked) || (paired && bot.role === "")) {
          allowed.push({ id: bot.id, name: bot.name, engine: bot.engine, model: bot.model, online: true });
        }
      }
      return allowed;
    });
    if (!grantedBots.length) return { eligible: false };
    const quotas = await this.readQuotaDirectory?.().catch(() => undefined);
    const evaluated = evaluateHostEngineCandidate({
      engine,
      requestedModel: model,
      bots: grantedBots,
      canCreateBot: false,
      requireOnlineBot: true,
      quotas,
    });
    if (!evaluated.matchingBot || !evaluated.matchingBot.online) return { eligible: false };
    const [profile, resources] = await Promise.all([
      this.network.view(guard),
      this.readBalanceResources(),
    ]);
    // Final authorization fence before returning Host/Bot metadata and load (#88):
    // re-verify active peer membership, exact (sourceKey, sourceBotId, targetBotId) grant, and online status.
    const verifiedBot = await this.store.db.serial(async () => {
      await guard?.();
      await this.network.requireMessagePeerInTransaction(sourceKey);
      const grant = await this.memo<Grant>(memoKey("grant", sourceKey, sourceBotId, evaluated.matchingBot!.id));
      if ((!grant || grant.revoked) && !(await this.pairEnabled(sourceKey, pairScope) && await this.regularBot(evaluated.matchingBot!.id))) return null;
      return this.store.db.get<{ id: string; name: string }>(
        "SELECT id,name FROM bots WHERE id=? AND deleted_at IS NULL AND online=1 AND (role IS NULL OR role NOT IN ('worker','dispatcher'))",
        [evaluated.matchingBot!.id],
      );
    });
    if (!verifiedBot) return { eligible: false };
    return {
      eligible: true,
      hostId: messageHostId(this.auth.publicKey),
      hostName: profile.host.name,
      online: true,
      engineAvailable: evaluated.engineAvailable,
      loginRequired: evaluated.loginRequired,
      quotaExhausted: evaluated.quotaExhausted,
      resources,
      matchingBotId: verifiedBot.id,
      matchingBotName: verifiedBot.name,
    };
  }

  async attestTeamwork(userId: string, raw: unknown, guard: Guard): Promise<SignedBotPassport> {
    const request = teamworkAttestSchema.parse(raw);
    const own = await this.ownSource();
    return this.store.db.serial(async () => {
      await guard();
      await this.store.requireOwner(userId);
      await this.network.requireMessagePeerInTransaction(request.targetKey);
      const bot = await this.store.db.get<{ name: string }>(
        "SELECT name FROM bots WHERE id=? AND deleted_at IS NULL AND role!='worker'", [request.sourceBot],
      );
      if (!bot) throw new HubError("bot_not_found", 404);
      const passport: BotPassport = {
        v: 1, sourceKey: this.auth.publicKey, targetKey: request.targetKey,
        source: { ...own, botId: request.sourceBot, botName: bot.name, hops: 1, requestId: request.clientMsgId },
        targetBot: request.targetBot, conversation: request.conversationId,
        method: "POST", path: TEAMWORK_HANDOFF_PATH, digest: request.digest,
        expiresAt: Date.now() + BOT_PASSPORT_TTL_MS, nonce: await this.messageNonce(request.targetKey, request.sourceBot),
      };
      return { passport, signature: this.auth.signBotPassport(passport) };
    });
  }

  private async requireTeamworkRecipient(conversationId: string, targetBot: string): Promise<void> {
    if (!await this.store.db.get("SELECT 1 FROM conversation_members WHERE conversation_id=? AND member_type='bot' AND member_id=?", [conversationId, targetBot])) {
      throw new HubError("teamwork_target_changed", 409);
    }
  }

  async stopTeamworkPeer(targetKey: string, scopeId: string): Promise<TeamworkCancellation> {
    const target = (await this.hosts()).find(host => host.publicKey === targetKey);
    if (!target) throw new HubError("teamwork_peer_unavailable", 503);
    const body = Buffer.from(JSON.stringify({ scopeId }));
    const passport: BotPassport = {
      v: 1, sourceKey: this.auth.publicKey, targetKey, targetBot: TEAMWORK_PEER_STOP_TARGET,
      source: { hostId: messageHostId(this.auth.publicKey), hostName: "Host", botId: TEAMWORK_PEER_STOP_TARGET,
        botName: "Teamwork", requestId: scopeId, hops: 1 },
      method: "POST", path: TEAMWORK_PEER_STOP_PATH, digest: digest(body), expiresAt: Date.now() + BOT_PASSPORT_TTL_MS, nonce: randomUUID(),
    };
    try {
      return teamworkCancellationSchema.parse(await this.exchange(target as NetworkHost, { passport, signature: this.auth.signBotPassport(passport) }, body));
    } catch (error) {
      if (error instanceof HubError && error.code === "bot_message_operation_forbidden") {
        return { ...emptyTeamworkCancellation(), unsupported: 1 };
      }
      throw error;
    }
  }

  async admitTeamworkDispatch(userId: string, raw: unknown, guard: Guard) {
    const intent = teamworkDispatchSchema.parse(raw);
    if (isBotControl(intent.text)) throw new HubError("teamwork_handoff_invalid", 400);
    return this.store.sendMessage(userId, {
      conversationId: intent.conversationId, clientMsgId: intent.clientMsgId, mentions: [intent.targetBot],
      attachments: intent.attachments, text: intent.text, teamworkBackground: true, teamworkWork: intent.teamworkWork,
    }, async () => {
      await guard();
      await this.store.requireOwner(userId);
      await this.requireTeamworkRecipient(intent.conversationId, intent.targetBot);
    });
  }

  /** Recheck the exact edge inside the transaction admitting the prepared step.
   * The signature is verified by authorizePassport before the transaction. */
  async requireParticipantGrant(proof: BotPassport, botId: string, conversationId: string) {
    await this.allowed(proof, botId, conversationId);
    await this.requireTeamworkRecipient(conversationId, botId);
  }

  async admitTeamworkHandoff(userId: string, raw: unknown, guard: Guard): Promise<{ messageId: string }> {
    const { intent, proofs } = teamworkHandoffSchema.parse(raw);
    if (intent.targetKey !== this.auth.publicKey || proofs.length !== intent.sources.length || isBotControl(intent.text)) {
      throw new HubError("teamwork_handoff_invalid", 400);
    }
    const digest = hashSecret(networkCanonical(intent));
    const passports: BotPassport[] = [];
    for (const [index, origin] of intent.sources.entries()) {
      const { signed } = await this.authorizePassport(proofs[index], "POST", TEAMWORK_HANDOFF_PATH);
      const p = signed.passport;
      if (p.sourceKey !== origin.hostPublicKey || p.source.botId !== origin.botId || p.digest !== digest
        || p.targetBot !== intent.targetBot || p.conversation !== intent.conversationId || p.source.requestId !== intent.clientMsgId) {
        throw new HubError("teamwork_handoff_mismatch", 403);
      }
      passports.push(p);
    }
    const result = await this.store.sendMessage(userId, {
      conversationId: intent.conversationId, clientMsgId: intent.clientMsgId, mentions: [intent.targetBot],
      attachments: intent.attachments, text: intent.text, botSource: passports[0]!.source, previewUrl: null,
      ...(intent.waitForBackground ? { teamworkBackground: true as const } : {}),
      teamworkHandoff: true,
      teamworkWork: intent.teamworkWork,
    }, async () => {
      await guard();
      await this.store.requireOwner(userId);
      // Recheck every edge inside the same transaction that creates the delivery.
      for (const p of passports) await this.allowed(p, intent.targetBot, intent.conversationId);
      await this.requireTeamworkRecipient(intent.conversationId, intent.targetBot);
    });
    return { messageId: result.message.id };
  }

  /** Only local instance auth or the enrolled owner controller may invoke this. */
  async local(raw: unknown, sourceBot: string, guard: Guard, operator = false, runnerWork?: TeamworkWorkBinding): Promise<unknown> {
    let requestId = "invalid";
    try {
      const input = botLocalRequestSchema.parse(raw); requestId = input.requestId;
      const contextBound = input.contextMessage && ["resolve", "send", "upload", "chunk", "complete"].includes(input.operation);
      const context = async () => {
        const row = await this.store.db.get<{ conversation_id: string; bot_source_json: string | null }>("SELECT m.conversation_id, m.bot_source_json FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.id=? AND d.bot_id=? AND d.status='pending' AND d.dispatched=1", [input.contextMessage!, sourceBot]);
        if (!row) throw new HubError("bot_message_context_not_active", 403);
        const work = await teamworkInputBinding(this.store.db, sourceBot, input.contextMessage!);
        if (work) await requireTeamworkWorkOpen(this.store.db, work);
        if (await this.store.db.get("SELECT 1 FROM group_discussion_turns WHERE input_message_id=? UNION ALL SELECT 1 FROM group_discussion_peer_inbox WHERE message_id=? LIMIT 1", [input.contextMessage!, input.contextMessage!])) throw new HubError("group_discussion_bot_messages_blocked", 403);
        return row;
      };
      // Recheck at admission, after awaited preparation. A valid turn at API
      // entry is not authority to start a new send after that turn has ended.
      const admit = async () => { await guard(); if (contextBound) await context(); };
      const hosts = await this.hosts(guard), own = hosts.find(h => h.publicKey === this.auth.publicKey)!;
      const autoEngine = parseAutoEngineTarget(input.host, input.bot);
      let targetBotValue = input.bot;
      let autoSelectionReason: HostBalanceSelectionReason | undefined;
      let sourceConversationId: string | undefined;
      let host: (typeof hosts)[number];
      let source: BotSource;
      if (autoEngine) {
        if (input.operation !== "resolve") throw new HubError("bot_message_auto_host_resolve_only", 400);
        if (input.conversation) throw new HubError("bot_message_auto_host_no_conversation", 400);
        const engineParsed = createBotSchema.shape.engine.safeParse(autoEngine.engine);
        if (!engineParsed.success) throw new HubError("bot_message_unsupported_engine", 400);
        const requestedEngine = engineParsed.data;
        const requestedModel = autoEngine.model ?? "";
        source = await this.store.db.serial(async () => {
          await guard();
          const bot = await this.store.db.get<{ name: string }>("SELECT name FROM bots WHERE id=? AND deleted_at IS NULL", [sourceBot]);
          if (!bot || input.sourceBot && input.sourceBot !== sourceBot) throw new HubError("bot_message_source_invalid", 403);
          let hops = 1;
          if (contextBound) {
            const row = await context();
            sourceConversationId = row.conversation_id;
            hops = row.bot_source_json ? botSourceSchema.parse(JSON.parse(row.bot_source_json)).hops + 1 : 1;
          } else if (!operator) throw new HubError("bot_message_context_required", 403);
          if (hops > 3) throw new HubError("bot_message_hop_limit", 429);
          return { hostId: own.id, hostName: own.name, botId: sourceBot, botName: bot.name, requestId: input.requestId, hops: Math.min(hops, 3) };
        });
        const autoKey = memoKey("auto-engine", sourceBot, input.requestId);
        const cached = await this.store.db.serial(async () => { await admit(); return this.memo<AutoEngineMemo>(autoKey); });
        if (cached) {
          if (cached.engine !== requestedEngine || cached.model !== requestedModel) throw new HubError("bot_message_request_conflict", 409);
          const matchedHost = hosts.find(h => h.publicKey === cached.hostPublicKey);
          if (!matchedHost) throw new HubError("bot_message_no_eligible_host", 409);
          host = matchedHost;
          targetBotValue = cached.botId;
          autoSelectionReason = cached.selectionReason;
        } else {
          const prefs = await this.store.db.serial(async () => {
            await admit();
            const stored = await this.memo<{ hostPreferences?: Record<string, HostBalancePreference> }>(HOST_BALANCE_PREFERENCES_META_KEY);
            const parsed = hostBalancePreferencesUpdateSchema.safeParse(stored ?? {});
            return parsed.success ? parsed.data.hostPreferences : {};
          });
          const probeBody = Buffer.from(JSON.stringify({ engine: requestedEngine, ...(requestedModel ? { model: requestedModel } : {}) }));
          const probeDigest = digest(probeBody);
          const candidates: HostBalanceCandidate[] = await Promise.all(hosts.map(async (candidateHost): Promise<HostBalanceCandidate> => {
            const pref: HostBalancePreference = prefs[candidateHost.publicKey] ?? prefs[candidateHost.id] ?? "normal";
            if (pref === "manual_only") {
              return { hostId: candidateHost.id, hostName: candidateHost.name, hostKey: candidateHost.publicKey, online: true, preference: pref, engineAvailable: false, quotaExhausted: false };
            }
            const started = Date.now();
            try {
              let rawProbe: unknown;
              if (candidateHost.publicKey === this.auth.publicKey) {
                rawProbe = await this.probeOwnAutoEngine(this.auth.publicKey, sourceBot, requestedEngine, requestedModel || undefined, admit);
              } else {
                const probePassport: BotPassport = {
                  v: 1,
                  sourceKey: this.auth.publicKey,
                  targetKey: candidateHost.publicKey,
                  source,
                  targetBot: AUTO_ENGINE_PROBE_TARGET_BOT,
                  method: "POST",
                  path: "/api/bot-messages/engine-probe",
                  digest: probeDigest,
                  expiresAt: Date.now() + BOT_PASSPORT_TTL_MS,
                  nonce: await this.store.db.serial(() => this.messageNonce(candidateHost.publicKey, sourceBot)),
                };
                rawProbe = await this.exchangeMessage(candidateHost as NetworkHost, probePassport, probeBody);
              }
              const parsedProbe = autoEngineProbeResponseSchema.safeParse(rawProbe);
              if (!parsedProbe.success || !parsedProbe.data.eligible) {
                return { hostId: candidateHost.id, hostName: candidateHost.name, hostKey: candidateHost.publicKey, online: true, preference: pref, engineAvailable: false, quotaExhausted: false };
              }
              const p = parsedProbe.data;
              return {
                hostId: candidateHost.id,
                hostName: candidateHost.name,
                hostKey: candidateHost.publicKey,
                online: true,
                preference: pref,
                engineAvailable: p.engineAvailable,
                loginRequired: p.loginRequired,
                quotaExhausted: p.quotaExhausted,
                latencyMs: candidateHost.publicKey === this.auth.publicKey ? 0 : Math.max(0, Date.now() - started),
                resources: p.resources,
                matchingBotId: p.matchingBotId,
                matchingBotName: p.matchingBotName,
              };
            } catch {
              return { hostId: candidateHost.id, hostName: candidateHost.name, hostKey: candidateHost.publicKey, online: false, preference: pref, engineAvailable: false, quotaExhausted: false };
            }
          }));
          const selection = selectBalancedHost(candidates, { recentAssignments: this.recentAutoHosts, requireResources: true });
          if (!selection.selected?.matchingBotId) throw new HubError("bot_message_no_eligible_host", 409);
          const pickedHost = hosts.find(h => h.id === selection.selected!.hostId);
          if (!pickedHost) throw new HubError("bot_message_no_eligible_host", 409);
          host = pickedHost;
          targetBotValue = selection.selected.matchingBotId;
          autoSelectionReason = selection.selectionReason ?? "low_load";
          this.recentAutoHosts.push(host.id);
          if (this.recentAutoHosts.length > 10) this.recentAutoHosts.splice(0, this.recentAutoHosts.length - 10);
          await this.store.db.transaction(async () => {
            await admit();
            const existing = await this.memo<AutoEngineMemo>(autoKey);
            if (!existing) {
              await this.put(autoKey, { engine: requestedEngine, model: requestedModel, hostPublicKey: host.publicKey, hostId: host.id, botId: targetBotValue, selectionReason: autoSelectionReason! } satisfies AutoEngineMemo);
              await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), sourceBot, "bot-message.auto-host-selected", JSON.stringify({ engine: requestedEngine, ...(requestedModel ? { model: requestedModel } : {}), hostId: host.id, botId: targetBotValue, selectionReason: autoSelectionReason })]);
            } else {
              if (existing.engine !== requestedEngine || existing.model !== requestedModel) throw new HubError("bot_message_request_conflict", 409);
              const existingHost = hosts.find(h => h.publicKey === existing.hostPublicKey);
              if (existingHost) { host = existingHost; targetBotValue = existing.botId; autoSelectionReason = existing.selectionReason; }
            }
          });
        }
        await this.store.db.serial(async () => { await admit(); await this.network.requireMessagePeerInTransaction(host.publicKey); });
      } else {
        host = resolveBotTarget(input.host, hosts, "host");
        source = await this.store.db.serial(async () => {
          await guard(); await this.network.requireMessagePeerInTransaction(host.publicKey);
          const bot = await this.store.db.get<{ name: string }>("SELECT name FROM bots WHERE id=? AND deleted_at IS NULL", [sourceBot]);
          if (!bot || input.sourceBot && input.sourceBot !== sourceBot) throw new HubError("bot_message_source_invalid", 403);
          let hops = 1;
          if (contextBound) {
            const row = await context();
            sourceConversationId = row.conversation_id;
            // A group discussion turn speaks only in its own group. It never
            // delegates or messages other Bots (which could also leak a sealed
            // independent answer), whatever the Hub-side grants allow.
            hops = row.bot_source_json ? botSourceSchema.parse(JSON.parse(row.bot_source_json)).hops + 1 : 1;
          } else if (!operator && (["send", "upload", "chunk", "complete"].includes(input.operation) || input.operation === "resolve" && !input.conversation)) throw new HubError("bot_message_context_required", 403);
          if (hops > 3 && (input.operation !== "resolve" || !input.conversation)) throw new HubError("bot_message_hop_limit", 429);
          return { hostId: own.id, hostName: own.name, botId: sourceBot, botName: bot.name, requestId: input.requestId, hops: Math.min(hops, 3) };
        });
      }
      const work = input.operation === "send" ? runnerWork ?? (input.contextMessage
        ? await this.store.db.serial(() => teamworkInputBinding(this.store.db, sourceBot, input.contextMessage!)) : undefined) : undefined;
      // Only direct HubTeamworkRunner cross-Host handoffs (`runnerWork`) qualify;
      // ordinary Bot CLI sub-delegations (`--context-message`) stay delegated Bot turns.
      const directTeamworkHandoff = input.operation === "send" && !!runnerWork;
      let data = input.data, downgraded = false, queueRequested = false;
      if (input.operation === "send" && "teamworkHandoff" in data) {
        const { teamworkHandoff: _ignored, ...rest } = data;
        data = rest;
      }
      let remoteScope: string | undefined;
      if (work) {
        // A merged turn belongs to its original input. Joining it would give
        // this workflow no safe handle for stopping the added work.
        if (data.delivery === "steer" || data.followUpTo) throw new HubError("teamwork_scoped_steering_unsupported", 409);
        if (host.publicKey !== this.auth.publicKey) {
          remoteScope = forwardedTeamworkScope(work);
          const peerTeamworkHandoff = directTeamworkHandoff
            && await this.peerSupportsTeamworkHandoff(host as NetworkHost, source, targetBotValue, admit);
          data = { ...data, teamworkScope: remoteScope, ...(peerTeamworkHandoff ? { teamworkHandoff: true as const } : {}) };
        }
      }

      const boundFollowUp = input.operation === "send" && data.followUpTo !== undefined;
      if (boundFollowUp && (data.delivery !== "steer" || !idSchema.safeParse(data.followUpTo).success || !input.conversation)) throw new HubError("bot_message_invalid_follow_up", 400);
      // Queue is the default: never put it on the wire (an older receiving Host refuses the field).
      if (input.operation === "send" && data.delivery === "queue") { const { delivery: _delivery, ...plain } = data; data = plain; queueRequested = true; }
      // An older receiving Host refuses `delivery` (strict body). Ask it first;
      // a Host that does not know the probe route queues the plain message.
      if (input.operation === "send" && data.delivery === "steer" && host.publicKey !== this.auth.publicKey && !await this.peerSteers(host as NetworkHost, source, targetBotValue, admit, boundFollowUp)) {
        const { delivery: _delivery, followUpTo: _followUpTo, ...plain } = data; data = plain; downgraded = true;
      }
      const routes = {
        list: "/api/bot-messages/conversations", resolve: "/api/bot-messages/resolve", send: "/api/bot-messages/send", wait: "/api/bot-messages/wait",
        upload: "/api/uploads", chunk: `/api/uploads/${idSchema.optional().parse(data.uploadId) ?? "invalid"}/${z.number().int().nonnegative().optional().parse(data.index) ?? 0}`,
        complete: `/api/uploads/${idSchema.optional().parse(data.uploadId) ?? "invalid"}/complete`, download: "/api/bot-messages/download",
      };
      const body = input.operation === "chunk" ? Buffer.from(z.string().max(CHUNK_BYTES * 2).parse(data.bytes), "base64") : Buffer.from(JSON.stringify(data));
      if (body.length > CHUNK_BYTES) throw new HubError("bot_message_body_too_large", 413);
      const passport: BotPassport = { v: 1, sourceKey: this.auth.publicKey, targetKey: host.publicKey, source, targetBot: targetBotValue, ...(input.conversation ? { conversation: input.conversation } : {}),
        method: input.operation === "chunk" ? "PUT" : "POST", path: routes[input.operation], digest: digest(body), expiresAt: Date.now() + BOT_PASSPORT_TTL_MS, nonce: randomUUID() };
      // A lost reply is uncertain. Only an explicit caller rerun can transmit
      // again; the same request number cannot change target or content.
      if (input.operation === "send") {
        const key = memoKey("outgoing", sourceBot, input.requestId);
        // Bind the retry to the intended task even if an older peer needs a plain queued message.
        const { delivery: _delivery, teamworkHandoff: _teamworkHandoff, ...sent } = input.data;
        const content = hashSecret(networkCanonical({ target: host.publicKey, bot: targetBotValue, conversation: input.conversation, data: sent }));
        const memo = await this.store.db.transaction(async () => {
          await admit(); await this.network.requireMessagePeerInTransaction(host.publicKey);
          if (work && remoteScope) await registerTeamworkParticipant(this.store.db, work, host.publicKey, remoteScope);
          const old = await this.memo<OutgoingSendMemo>(key);
          if (old && old.content !== content) throw new HubError("bot_message_request_conflict", 409);
          const next: OutgoingSendMemo = { ...old, content, state: "unconfirmed", at: Date.now() };
          await this.put(key, next);
          return next;
        });
        if (downgraded && typeof input.data.followUpTo === "string" && !memo.legacyScopeVerified) {
          await this.verifyLegacyAssignment(host as NetworkHost, passport, input.data.followUpTo);
          // Keep the scope proof with this exact request so a lost receipt can still be replayed.
          await this.store.db.transaction(async () => {
            await admit(); await this.network.requireMessagePeerInTransaction(host.publicKey);
            await this.put(key, { ...memo, legacyScopeVerified: true } satisfies OutgoingSendMemo);
          });
        }
      }
      if (host.publicKey !== this.auth.publicKey) {
        passport.nonce = await this.store.db.serial(() => this.messageNonce(host.publicKey, sourceBot));
      }
      const signed = { passport, signature: this.auth.signBotPassport(passport) };
      await this.store.db.serial(admit);
      // Local delivery can recheck the source in the same target transaction.
      // Remote delivery checks before exchange; a sent request is uncertain,
      // not automatically cancelled or retransmitted when its source ends.
      let result = host.publicKey === this.auth.publicKey ? await this.receive(signed, passport.method, passport.path, body, admit, work, directTeamworkHandoff) : await this.exchangeMessage(host as NetworkHost, passport, body, signed.signature);
      if (input.operation === "resolve") {
        const parsed = botMessageTargetSchema.safeParse(result);
        if (!parsed.success) throw new HubError("bot_message_reply_invalid", 502);
        if (parsed.data.hostId !== messageHostId(host.publicKey)) throw new HubError("bot_message_reply_target_mismatch", 502);
        result = autoSelectionReason ? { ...parsed.data, selectionReason: autoSelectionReason } : parsed.data;
      }
      await this.store.db.serial(async () => { await guard(); await this.network.requireMessagePeerInTransaction(host.publicKey); });
      if (input.operation === "send" || input.operation === "wait") await this.store.audit(`bot-message.outgoing-${input.operation}`, sourceBot, { requestId: input.requestId, hostId: host.id, ...(downgraded ? { delivery: "receiver_update_required" } : {}) });
      if (downgraded && result && typeof result === "object" && !("delivery" in result)) result = { ...result, delivery: { requested: "steer", actual: "fell_back_to_queue", reason: "receiver_update_required" } satisfies BotMessageDeliveryReceipt };
      if (queueRequested && result && typeof result === "object" && !("delivery" in result)) result = { ...result, delivery: { requested: "queue", actual: "queued" } satisfies BotMessageDeliveryReceipt };
      if (input.operation === "send" && sourceConversationId && result && typeof result === "object") {
        await this.recordOutgoingTrace(sourceConversationId, input.contextMessage, source, host, host.publicKey !== this.auth.publicKey, typeof data.text === "string" ? data.text : undefined, result as Record<string, unknown>).catch(() => undefined);
      } else if (input.operation === "wait" && result && typeof result === "object") {
        await this.updateOutgoingTraceFromWait(sourceBot, host.id, result as Record<string, unknown>).catch(() => undefined);
      }
      return result;
    } catch (error) {
      await this.store.audit("bot-message.rejected", sourceBot, { stage: "source", requestId, reason: error instanceof HubError ? error.code : "invalid_request" }); throw error instanceof TargetResolutionError ? new HubError(error.message, 409) : error;
    }
  }
  /** Authenticate the bounded header before accepting an upload/request body.
   * receive() repeats the grant/expiry checks after reading, closing revocation
   * races while leaving request idempotency and digest verification intact. */
  async authorizePassport(raw: unknown, method: string, path: string): Promise<{ signed: SignedBotPassport; bot: { id: string; name: string } }> {
      let signed: SignedBotPassport;
      try {
        signed = signedBotPassportSchema.parse(raw);
        const p = signed.passport;
        if (p.targetKey !== this.auth.publicKey || p.method !== method || p.path !== path
          || p.source.hostId !== messageHostId(p.sourceKey) || !verify(null, Buffer.from(botPassportProof(p)), parsePublicKey(p.sourceKey), Buffer.from(signed.signature, "base64"))) throw new Error("signature");
      } catch { throw new HubError("bot_message_signature_invalid", 403); }
      const passport = signed.passport;
      const isRemoteDispatch = method === "POST" && /^\/api\/bot-messages\/dispatch\/(probe|run|status|stop|download)$/.test(path) && !!this.remoteDispatch;
      const isTeamworkStop = method === "POST" && path === TEAMWORK_PEER_STOP_PATH && !!this.stopTeamwork;
      if (isTeamworkStop) {
        if (passport.targetBot !== TEAMWORK_PEER_STOP_TARGET || passport.source.botId !== TEAMWORK_PEER_STOP_TARGET || passport.conversation
          || passport.expiresAt <= Date.now() - BOT_PASSPORT_CLOCK_SKEW_MS || passport.expiresAt > Date.now() + BOT_PASSPORT_TTL_MS + BOT_PASSPORT_CLOCK_SKEW_MS) {
          throw new HubError("bot_message_operation_forbidden", 403);
        }
        await this.store.db.serial(() => this.network.requireMessagePeerInTransaction(passport.sourceKey));
        return { signed, bot: { id: TEAMWORK_PEER_STOP_TARGET, name: "Teamwork" } };
      }
      const isAutoEngineProbe = method === "POST" && path === "/api/bot-messages/engine-probe";
      const allowedRoute = isRemoteDispatch || isAutoEngineProbe || (method === "POST" && path === TEAMWORK_HANDOFF_PATH) || method === "POST" && (/^\/api\/bot-messages\/(conversations|resolve|send|wait|download|capabilities)$/.test(path) || path === "/api/uploads" || /^\/api\/uploads\/[\w-]+\/complete$/.test(path))
        || method === "PUT" && /^\/api\/uploads\/[\w-]+\/\d+$/.test(path);
      if (!allowedRoute) throw new HubError("bot_message_operation_forbidden", 403);
      if (isRemoteDispatch) {
        if (passport.targetBot !== REMOTE_DISPATCH_TARGET_BOT) throw new HubError("bot_message_operation_forbidden", 403);
        if (passport.expiresAt <= Date.now() - BOT_PASSPORT_CLOCK_SKEW_MS || passport.expiresAt > Date.now() + BOT_PASSPORT_TTL_MS + BOT_PASSPORT_CLOCK_SKEW_MS) throw new HubError("bot_message_passport_expired", 401);
        await this.store.db.serial(() => this.network.requireMessagePeerInTransaction(passport.sourceKey));
        return { signed, bot: { id: REMOTE_DISPATCH_TARGET_BOT, name: "Dispatch" } };
      }
      if (isAutoEngineProbe) {
        if (passport.targetBot !== AUTO_ENGINE_PROBE_TARGET_BOT) throw new HubError("bot_message_operation_forbidden", 403);
        if (passport.expiresAt <= Date.now() - BOT_PASSPORT_CLOCK_SKEW_MS || passport.expiresAt > Date.now() + BOT_PASSPORT_TTL_MS + BOT_PASSPORT_CLOCK_SKEW_MS) throw new HubError("bot_message_passport_expired", 401);
        await this.store.db.serial(() => this.network.requireMessagePeerInTransaction(passport.sourceKey));
        return { signed, bot: { id: AUTO_ENGINE_PROBE_TARGET_BOT, name: "AutoEngineProbe" } };
      }
      const bots = await this.store.db.serial(async () => {
        await this.network.requireMessagePeerInTransaction(passport.sourceKey);
        const rows = await this.store.db.all<{ id: string; name: string; role: string }>("SELECT id,name,role FROM bots WHERE deleted_at IS NULL ORDER BY name,id");
        const allowed = [];
        const paired = await this.pairEnabled(passport.sourceKey, botPairScope(passport));
        for (const bot of rows) {
          const grant = await this.memo<Grant>(memoKey("grant", passport.sourceKey, passport.source.botId, bot.id));
          if ((grant && !grant.revoked) || (paired && bot.role === "")) allowed.push({ id: bot.id, name: bot.name });
        }
        return allowed;
      });
      // Do not disclose a private Bot directory to an unauthorized source.
      if (!bots.length) throw new HubError("bot_message_not_authorized_or_revoked", 403);
      const bot = resolveBotTarget(passport.targetBot, bots, "bot");
      await this.store.db.serial(() => this.allowed(passport, bot.id));
      return { signed, bot };
  }
  async receive(raw: unknown, method: string, path: string, body: Buffer, localAdmission?: Guard, localWork?: TeamworkWorkBinding, localTeamworkHandoff = false): Promise<unknown> {
    let p: BotPassport | undefined;
    try {
      const { signed, bot } = await this.authorizePassport(raw, method, path);
      p = signed.passport;
      if (p.digest !== digest(body)) throw new HubError("bot_message_signature_invalid", 403);
      const passport = p;
      const data = method === "PUT" ? {} : z.record(z.string(), z.unknown()).parse(JSON.parse(body.toString("utf8")));
      if (method === "POST" && path === TEAMWORK_PEER_STOP_PATH && this.stopTeamwork) {
        const { scopeId } = z.object({ scopeId: idSchema }).strict().parse(data);
        return this.stopTeamwork({ scopeId, sourceKey: passport.sourceKey }, () => this.network.requireMessagePeerInTransaction(passport.sourceKey).then(() => undefined));
      }
      if (method === "POST" && /^\/api\/bot-messages\/dispatch\/(probe|run|status|stop|download)$/.test(path) && passport.targetBot === REMOTE_DISPATCH_TARGET_BOT && this.remoteDispatch) {
        return await this.remoteDispatch(passport, path, data, localAdmission);
      }
      if (method === "POST" && path === "/api/bot-messages/engine-probe" && passport.targetBot === AUTO_ENGINE_PROBE_TARGET_BOT) {
        const probeReq = autoEngineProbeRequestSchema.parse(data);
        return await this.probeOwnAutoEngine(passport.sourceKey, passport.source.botId, probeReq.engine, probeReq.model, localAdmission, botPairScope(passport));
      }
      let resolvedId: string | undefined;
      let usedIndividual = false;
      const guard = async () => {
        const admission = await this.allowed(passport, bot.id, resolvedId);
        // A snapshot read under an explicit grant might contain non-direct rows.
        if (usedIndividual && admission === "pair") throw new HubError("bot_message_grant_revoked", 403);
        if (admission === "individual") usedIndividual = true;
        return admission;
      };
      const validate = () => this.store.db.serial(guard);
      await validate();
      const conversations = () => this.store.db.serial(async () => {
        const directOnly = await guard() === "pair";
        return this.store.db.all<{ id: string; name: string; lastActivityAt: number }>(`SELECT c.id,c.title AS name,COALESCE(MAX(m.created_at),c.created_at) AS lastActivityAt FROM conversations c
          JOIN conversation_members b ON b.conversation_id=c.id AND b.member_type='bot' AND b.member_id=?
          JOIN conversation_members u ON u.conversation_id=c.id AND u.member_type='user' AND u.member_id='owner'
          LEFT JOIN messages m ON m.conversation_id=c.id WHERE c.archived=0 ${directOnly ? "AND " + pairConversation : ""} GROUP BY c.id ORDER BY lastActivityAt DESC,c.id`, [bot.id]);
      });
      // Archiving removes a chat from the list and name resolution. Its exact ID
      // still reaches results of requests accepted there; the store refuses new input.
      const exactConversation = (id: string) => this.store.db.serial(async () => {
        const directOnly = await guard() === "pair";
        return this.store.db.get<{ id: string; name: string; archived: number }>(`SELECT c.id,c.title AS name,c.archived FROM conversations c
          JOIN conversation_members b ON b.conversation_id=c.id AND b.member_type='bot' AND b.member_id=?
          JOIN conversation_members u ON u.conversation_id=c.id AND u.member_type='user' AND u.member_id='owner' WHERE c.id=? ${directOnly ? "AND " + pairConversation : ""}`, [bot.id, id]);
      });
      const profile = await this.network.view(guard);
      const base = { hostId: messageHostId(this.auth.publicKey), hostName: profile.host.name, botId: bot.id, botName: bot.name };
      if (path === "/api/bot-messages/conversations" && method === "POST") { const result = { ...base, conversations: await conversations() }; await validate(); return result; }
      if (path === "/api/bot-messages/capabilities" && method === "POST") {
        // Older senders have a strict response schema. Only advertise an extension they asked about.
        const result = botMessageCapabilitiesSchema.parse({ hostId: base.hostId, deliveries: ["queue", "steer"], ...(data.followUpTo === true ? { followUpTo: true } : {}), ...(data.teamworkHandoff === true ? { teamworkHandoff: true } : {}) });
        await validate(); return result;
      }
      let conversation;
      let archived = false;
      if (p.conversation) {
        const requested = p.conversation;
        // IDs precede names, even when an active chat is named after an archived
        // ID. Exact-ID polling also avoids enumerating/aggregating every chat.
        const row = await exactConversation(requested);
        archived = !!row?.archived;
        if (row?.archived && path.startsWith("/api/uploads")) throw new HubError("conversation_archived", 409);
        conversation = row ?? resolveBotTarget(requested, await conversations(), "conversation");
      } else if (path === "/api/bot-messages/resolve" && method === "POST") {
        const name = z.string().min(1).max(256).optional().parse(data.newConversation);
        const key = memoKey(name ? "new-conversation" : "collaboration", p.sourceKey, p.source.botId, bot.id, name ? p.source.requestId : "default");
        const actionId = `bm_${hashSecret(key)}`;
        let createdNow = false;
        let updatedFolders: ConversationFoldersState | undefined;
        const c = await this.store.createConversation("owner", [bot.id], name ?? `来自 ${p.source.botName} 的协作`.slice(0, 256), actionId, {}, async () => {
          await guard(); await localAdmission?.();
          if (await this.store.db.get("SELECT 1 FROM conversations WHERE owner_id='owner' AND client_action_id=?", [actionId])) return;
          const rateKey = memoKey("conversation-rate", passport.sourceKey, passport.source.botId);
          const times = (await this.memo<number[]>(rateKey) ?? []).filter(t => t > Date.now() - 60_000);
          if (times.length >= 10) throw new HubError("bot_message_rate_limit", 429);
          await this.put(rateKey, [...times, Date.now()]);
          createdNow = true;
        }, async (created) => {
          // Assign ONLY genuinely newly created conversations into this host's single
          // host-local shared Bot communications folder inside the same transaction (#335).
          // Existing conversations (including retries, replays, manual moves, or Unfiled) are untouched.
          if (!createdNow) return;
          const assigned = await this.folders.ensureAndAssignSharedFolderInTransaction("owner", created.id, {
            metaKey: botCommsSharedFolderKey("owner"),
            defaultName: BOT_COMMS_SHARED_FOLDER_NAME,
            createId: () => `bc_${hashSecret(`${this.auth.publicKey}:${randomUUID()}`).slice(0, 24)}`,
          });
          updatedFolders = assigned?.folders;
        });
        // Never rotate or unarchive the owner's archived default chat. A
        // per-request chat replays only so its own request can be reconciled.
        if (c.archived && !name) throw new HubError("bot_message_collaboration_archived", 409);
        if (updatedFolders) this.foldersUpdated("owner", updatedFolders);
        if (!c.archived) this.conversationCreated("owner", c);
        conversation = { id: c.id, name: c.title };
        archived = c.archived;
      } else throw new HubError("bot_message_conversation_required", 400);
      resolvedId = conversation.id;
      const target: BotMessageTarget = { ...base, conversationId: conversation.id, conversationName: conversation.name };
      const scope = async (admitting = true) => {
        await guard(); if (admitting) await localAdmission?.(); await this.store.requireMember("owner", target.conversationId); await this.store.requireBot(bot.id, target.conversationId);
        // The owner may archive between resolution and upload admission.
        if (admitting && path.startsWith("/api/uploads") && await this.store.db.get("SELECT 1 FROM conversations WHERE id=? AND archived=1", [target.conversationId])) throw new HubError("conversation_archived", 409);
      };
      if (path === "/api/bot-messages/resolve" && method === "POST") {
        await validate();
        return data.includeArchiveState === true ? { ...target, archived } : target;
      }
      const attachmentGuard = async (id: string, admitting = true) => {
        await scope(admitting);
        if (!await this.memo(memoKey("upload", p!.sourceKey, p!.source.botId, bot.id, target.conversationId, id))) throw new HubError("bot_message_upload_forbidden", 403);
      };
      if (path === "/api/uploads" && method === "POST") {
        const input = uploadSchema.parse({ ...data, conversationId: target.conversationId });
        const result = await this.attachments.create("owner", input, scope);
        await this.store.db.transaction(async () => {
          await scope();
          const key = memoKey("upload", passport.sourceKey, passport.source.botId, bot.id, target.conversationId, result.id);
          const existing = await this.memo(key);
          await this.put(key, { requestId: passport.source.requestId });
          // Only a newly created permit has known consumption history. Keep
          // the old wire value and never reclassify an existing/legacy permit.
          // The SQL reference trigger also tracks compatible older writers.
          if (!existing) await this.store.db.run(`INSERT INTO bot_message_upload_permits(permit_key,attachment_id,used)
            VALUES(?,?,EXISTS(SELECT 1 FROM message_attachments WHERE attachment_id=?))`, [key, result.id, result.id]);
        });
        await validate(); return result;
      }
      const upload = /^\/api\/uploads\/([\w-]+)\/(complete|\d+)$/.exec(path);
      if (upload) {
        const check = () => this.store.db.serial(() => attachmentGuard(upload[1]!));
        // Admission belongs before the write. Preserve a successful receipt if
        // the source ends or owner archives afterward; authorization still holds.
        const receipt = () => this.store.db.serial(() => attachmentGuard(upload[1]!, false));
        if (upload[2] === "complete" && method === "POST") { const result = await this.attachments.complete("owner", upload[1]!, check); await receipt(); return { id: result.id }; }
        if (method === "PUT" && upload[2] !== "complete") { await this.attachments.putChunk("owner", upload[1]!, Number(upload[2]), body, check); await receipt(); return { ok: true }; }
      }
      if (path === "/api/bot-messages/send" && method === "POST") {
        const { delivery, followUpTo, teamworkScope, teamworkHandoff, ...input } = botMessageSendSchema.parse(data);
        const teamworkWork = localWork ?? (teamworkScope ? teamworkWorkBindingSchema.parse({ sourceKey: p.sourceKey, scopeId: teamworkScope }) : undefined);
        const directTeamworkHandoff = (localTeamworkHandoff || teamworkHandoff === true) && !!teamworkWork;
        if (teamworkWork && (delivery === "steer" || followUpTo)) throw new HubError("teamwork_scoped_steering_unsupported", 409);
        if (followUpTo && !p.conversation) throw new HubError("bot_message_invalid_follow_up", 400);
        if (isBotControl(input.text)) throw new HubError("bot_message_control_forbidden", 400);
        const key = memoKey("incoming", p.sourceKey, p.source.botId, p.source.requestId);
        const content = hashSecret(networkCanonical({ bot: bot.id, conversation: target.conversationId, ...input, ...(teamworkWork ? { teamworkWork } : {}), ...(directTeamworkHandoff ? { teamworkHandoff: true } : {}) }));
        // Without `delivery` this stays the legacy path below, unless this
        // request ID already asked to steer: its replay reports that outcome.
        const clientMsgId = botMessageInputClientId(p.sourceKey, p.source.botId, p.source.requestId);
        const context: DeliveryContext = { p, bot, target, input, followUpTo, delivery: delivery ?? "queue", key, content, clientMsgId, scope, attachmentGuard: id => attachmentGuard(id), guard, validate };
        // A failed lookup keeps the legacy path; it only adds replay of a steer request.
        if (!teamworkWork && (delivery || await this.priorSteerRequest(key).catch(() => false))) return await this.deliver(context);
        try {
        const result = await this.store.sendMessage("owner", { ...input, conversationId: target.conversationId, clientMsgId, mentions: [bot.id], botSource: p.source, previewUrl: null, teamworkWork, ...(directTeamworkHandoff ? { teamworkHandoff: true as const } : {}) }, async () => {
          await scope();
          const old = await this.memo<{ content: string }>(key);
          if (old && old.content !== content) throw new HubError("bot_message_request_conflict", 409);
          for (const id of input.attachments) await attachmentGuard(id);
          if (!old) {
            if (this.workerCapable(bot.id) === false) throw new HubError("bot_message_worker_update_required", 409);
            const rateKey = memoKey("rate", passport.sourceKey, passport.source.botId);
            const times = (await this.memo<number[]>(rateKey) ?? []).filter(t => t > Date.now() - 60_000);
            if (times.length >= 10) throw new HubError("bot_message_rate_limit", 429);
            await this.put(rateKey, [...times, Date.now()]); await this.put(key, { content, at: Date.now() });
          }
          await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), passport.source.botId, "bot-message.send", JSON.stringify({ ...target, requestId: passport.source.requestId, duplicate: !!old, sourceHost: passport.source.hostId, hops: passport.source.hops })]);
        });
        await validate(); return { ...target, requestId: p.source.requestId, messageId: result.message.id, duplicate: result.duplicate, status: "queued" };
        } catch (error) {
          // The same request ID was just created as a steer by a concurrent call: report that record.
          if (error instanceof HubError && error.code === "idempotency_conflict" && await this.priorSteerRequest(key)) return await this.deliver(context);
          throw error;
        }
      }
      if (["/api/bot-messages/wait", "/api/bot-messages/download"].includes(path) && method === "POST") {
        const messageId = idSchema.parse(data.messageId);
        const isWait = path.endsWith("/wait");
        const waitMs = isWait ? z.number().int().min(0).max(8_000).optional().parse(data.waitMs) ?? 0 : 0;
        const teamwork = data.teamworkReply === true;
        const includeProgress = teamwork && data.teamworkProgress === true;
        const checkExecution = teamwork && data.teamworkExecution === true;
        if (isWait) await this.reconcileSteer(p, bot.id, target, messageId);
        const readReply = (withProgress = false) => this.store.db.serial(async (): Promise<WaitResult> => {
          await scope();
          const row = await this.store.db.get<{ bot_source_json: string; status: string; teamwork_handoff: number | null }>("SELECT m.bot_source_json,m.teamwork_handoff,d.status FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.id=? AND m.conversation_id=? AND d.bot_id=?", [messageId, target.conversationId, bot.id]);
          // A steered message has no delivery of its own: it reports the turn it joined.
          if (!row) { const steered = await this.steeredWaitInTransaction(passport, bot.id, target, messageId); if (steered) return steered; }
          const origin = row?.bot_source_json ? botSourceSchema.parse(JSON.parse(row.bot_source_json)) : undefined;
          if (!row || !origin || origin.hostId !== passport.source.hostId || origin.botId !== passport.source.botId) throw new HubError("bot_message_reply_forbidden", 403);
          const reason = (await this.memo<IncomingMemo>(memoKey("incoming", passport.sourceKey, passport.source.botId, origin.requestId)))?.steer?.reason;
          return { ...target, messageId, ...await this.replyStateInTransaction(bot.id, target.conversationId, messageId, row.status, teamwork, withProgress,
            row.teamwork_handoff === 1),
            ...(reason ? { delivery: { requested: "steer" as const, actual: "fell_back_to_queue" as const, reason } } : {}) };
        });
        let result = await readReply(includeProgress && waitMs === 0);
        if (isWait) {
          // Leave the DB queue free while the remote Bot is working. Every
          // read rechecks the same grant and source binding in the queue.
          const deadline = Date.now() + waitMs;
          while (result.status === "pending" && !result.pendingApproval && Date.now() < deadline) {
            await sleep(Math.min(1_000, deadline - Date.now()));
            await validate();
            result = await readReply();
          }
          if (includeProgress && result.status === "pending" && !result.pendingApproval && result.teamworkProgress === undefined) {
            result = await readReply(true);
          }
          // The runner pauses at an actionable approval independently of its
          // quiet-work probe. A merged follow-up does not own the running turn.
          if (checkExecution && result.status === "pending" && !result.pendingApproval && !result.reply && this.readTeamworkInputStatus) {
            const state = await this.readTeamworkInputStatus(bot.id, target.conversationId, messageId);
            // The worker may have delivered its final result during the probe.
            result = await readReply(includeProgress);
            if (result.status === "pending") result.teamworkInputStatus = state;
          }
          await this.store.audit("bot-message.wait", p.source.botId, { messageId, sourceHost: p.source.hostId, status: result.status, turnOutcome: result.turnOutcome });
          await validate();
          return result;
        }

        const id = idSchema.parse(data.attachmentId), file = result.files.find(f => f.id === id);
        if (!file) throw new HubError("bot_message_reply_file_forbidden", 403);
        const offset = z.number().int().min(0).parse(data.offset);
        if (offset >= file.size) throw new HubError("invalid_offset", 416);
        const download = await this.attachments.download({ botId: bot.id }, id), handle = await open(download.path, "r");
        try { const bytes = Buffer.alloc(Math.min(1024 * 1024, file.size - offset)); const read = await handle.read(bytes, 0, bytes.length, offset); await validate(); return { bytes: bytes.subarray(0, read.bytesRead).toString("base64"), offset, ...file }; }
        finally { await handle.close(); }
      }
      throw new HubError("bot_message_operation_forbidden", 403);
    } catch (error) {
      await this.store.audit("bot-message.rejected", p?.source.botId ?? null, { stage: "target", reason: error instanceof HubError ? error.code : "invalid_request" }); throw error instanceof TargetResolutionError ? new HubError(error.message, 409) : error;
    }
  }

  /** The replies to one input message, as `messages wait` reports them. */
  private async replyStateInTransaction(botId: string, conversationId: string, inputId: string, deliveryStatus: string, teamwork = false, includeProgress = false, boundTeamwork = false): Promise<ReplyState> {
    const messages = await this.store.db.all<{ id: string; blocks_json: string; status: string }>("SELECT id,blocks_json,status FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status!='deleted' ORDER BY created_at,id LIMIT 201", [conversationId, botId, inputId]);
    const files = await this.store.db.all<{ id: string; name: string; size: number; mime: string; sha256: string }>(`SELECT DISTINCT a.id,a.name,a.size,a.mime,a.sha256 FROM attachments a JOIN message_attachments ma ON ma.attachment_id=a.id JOIN messages m ON m.id=ma.message_id WHERE m.reply_to=? AND m.author_type='bot' AND m.author_id=? AND m.conversation_id=? AND m.status!='deleted' AND a.complete=1`, [inputId, botId, conversationId]);
    // An accepted delivery only ends the foreground turn. Bound background
    // work keeps replying to the same input; its process cards always carry
    // a complete envelope, so their run phase decides whether more may come.
    const { activeForeground, activeScoped } = (await this.store.db.get<{ activeForeground: number | null; activeScoped: number | null }>(`SELECT
      SUM(CASE WHEN (m.status IN ('pending','streaming') OR EXISTS (SELECT 1 FROM json_each(m.blocks_json) b WHERE json_extract(b.value,'$.type')='card' AND json_extract(b.value,'$.extra.nativeRun.phase') IN (${activeRunPhaseParams})))
        AND NOT EXISTS (SELECT 1 FROM json_each(m.blocks_json) b WHERE json_extract(b.value,'$.type')='card' AND json_extract(b.value,'$.extra.scopedRun') IS NOT NULL)
        THEN 1 ELSE 0 END) AS activeForeground,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM json_each(m.blocks_json) b WHERE json_extract(b.value,'$.type')='card' AND json_extract(b.value,'$.extra.scopedRun.phase') IN (${activeRunPhaseParams}))
        THEN 1 ELSE 0 END) AS activeScoped
      FROM messages m WHERE m.reply_to=? AND m.author_type='bot' AND m.author_id=? AND m.conversation_id=? AND m.status!='deleted'`,
    [...activeRunPhases, ...activeRunPhases, inputId, botId, conversationId]))!;
    // Read authoritative terminal evidence independently of the 200-message preview cap:
    // 1) delivery-bound structured outcome persisted on ack (survives card publish/update failure & truncation),
    // 2) unbounded error-status count and run-card blocks across all replies to this input.
    const deliveryMeta = await this.store.db.get<{ outcome_json: string | null }>(
      "SELECT outcome_json FROM deliveries WHERE message_id=? AND bot_id=?",
      [inputId, botId],
    );
    const deliveryOutcome = parseStoredDeliveryTurnOutcome(deliveryMeta?.outcome_json);
    const { errorCount } = (await this.store.db.get<{ errorCount: number }>(
      "SELECT COUNT(*) AS errorCount FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status='error'",
      [conversationId, botId, inputId],
    ))!;
    const runCardRows = await this.store.db.all<{ blocks_json: string }>(
      `SELECT blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status!='deleted'
        AND EXISTS (SELECT 1 FROM json_each(blocks_json) b WHERE json_extract(b.value,'$.type')='card'
          AND (json_extract(b.value,'$.extra.nativeRun') IS NOT NULL OR json_extract(b.value,'$.extra.scopedRun') IS NOT NULL))
        ORDER BY created_at,id`,
      [conversationId, botId, inputId],
    );
    // Once the foreground turn persisted an authoritative deliveryOutcome, stale foreground cards
    // whose terminal update failed must never trap `messages wait` in pending; keep waiting only
    // for genuinely active bound background (`scopedRun`) tasks.
    const foregroundActive = activeForeground ?? 0;
    const scopedActive = activeScoped ?? 0;
    const active = deliveryOutcome ? scopedActive : (foregroundActive + scopedActive);
    const replies = messages.slice(0, 200).map(({ id, status, blocks_json }) => ({
      id, status, blocks: JSON.parse(blocks_json) as Block[],
    }));
    const text = replies.map(message => blocksText(message.blocks)).filter(Boolean).join("\n\n");
    const replying = deliveryStatus === "accepted" && active > 0;
    const status = replying ? "pending" : deliveryStatus === "accepted" ? errorCount > 0 ? "failed" : "completed" : deliveryStatus === "failed" ? "failed" : deliveryStatus === "cancelled" ? "cancelled" : "pending";
    let runtimeLimit: { limitMinutes?: number } | undefined;
    let inactivityTimeout: { limitMinutes?: number } | undefined;
    let foregroundCancelled = false;
    let foregroundFailed = errorCount > 0;
    let foregroundCount = 0;
    let foregroundAllDone = true;
    let scopedCount = 0;
    let scopedAllDone = true;
    let scopedFailed = false;
    let scopedCancelled = false;
    for (const row of runCardRows) {
      const blocks = JSON.parse(row.blocks_json) as Block[];
      for (const block of blocks) {
        if (block.type !== "card") continue;
        const foreground = nativeRun(block);
        if (foreground) {
          foregroundCount += 1;
          foregroundAllDone &&= foreground.phase === "done";
          const hint = runOutcomeHint(block, foreground);
          if (hint?.reason === "runtime_limit") {
            runtimeLimit ??= { ...(hint.limitMinutes !== undefined ? { limitMinutes: hint.limitMinutes } : {}) };
          } else if (hint?.reason === "inactivity_timeout") {
            inactivityTimeout ??= { ...(hint.limitMinutes !== undefined ? { limitMinutes: hint.limitMinutes } : {}) };
          } else if (hint?.reason === "cancelled" || foreground.phase === "stopped") {
            foregroundCancelled = true;
          } else if (["error", "partial", "interrupted"].includes(foreground.phase)) {
            foregroundFailed = true;
          }
          continue;
        }
        const scoped = anyRun(block);
        if (scoped) {
          scopedCount += 1;
          scopedAllDone &&= scoped.phase === "done";
          if (scoped.phase === "stopped") scopedCancelled = true;
          else if (["error", "partial", "interrupted"].includes(scoped.phase)) scopedFailed = true;
        }
      }
    }
    const hasReplies = messages.length > 0;
    let replyReceived = false;
    let turnOutcome: BotMessageTurnOutcome = "pending";
    let limitMinutes: number | undefined;
    if (status === "pending") {
      replyReceived = false;
      turnOutcome = "pending";
    } else if (deliveryStatus === "cancelled") {
      replyReceived = hasReplies;
      turnOutcome = "cancelled";
    } else if (deliveryStatus === "failed" || errorCount > 0) {
      replyReceived = hasReplies;
      turnOutcome = "failed";
    } else if (deliveryOutcome?.outcome === "runtime_limit" || runtimeLimit) {
      replyReceived = hasReplies;
      turnOutcome = "runtime_limit";
      limitMinutes = deliveryOutcome?.outcome === "runtime_limit"
        ? (deliveryOutcome.limitMinutes ?? runtimeLimit?.limitMinutes)
        : runtimeLimit?.limitMinutes;
    } else if (deliveryOutcome?.outcome === "inactivity_timeout" || inactivityTimeout) {
      replyReceived = hasReplies;
      turnOutcome = "inactivity_timeout";
      limitMinutes = deliveryOutcome?.outcome === "inactivity_timeout"
        ? (deliveryOutcome.limitMinutes ?? inactivityTimeout?.limitMinutes)
        : inactivityTimeout?.limitMinutes;
    } else if (deliveryOutcome?.outcome === "cancelled" || foregroundCancelled) {
      replyReceived = hasReplies;
      turnOutcome = "cancelled";
    } else if (deliveryOutcome?.outcome === "failed") {
      replyReceived = hasReplies;
      turnOutcome = "failed";
    } else if (deliveryOutcome?.outcome === "incomplete") {
      // Authoritative delivery-bound `incomplete` takes precedence over inferred failure
      // from a stale foreground card that ACK itself settled to `phase: "interrupted"`.
      replyReceived = hasReplies;
      turnOutcome = "incomplete";
    } else if (foregroundFailed) {
      replyReceived = hasReplies;
      turnOutcome = "failed";
    } else if (foregroundCount > 0) {
      replyReceived = true;
      turnOutcome = foregroundAllDone ? "completed" : "incomplete";
    } else if (scopedCount > 0) {
      replyReceived = true;
      turnOutcome = scopedFailed ? "failed" : scopedCancelled ? "cancelled" : scopedAllDone ? "completed" : "incomplete";
    } else if (hasReplies) {
      replyReceived = true;
      turnOutcome = "completed";
    } else {
      replyReceived = false;
      turnOutcome = "incomplete";
    }
    const result: ReplyState = {
      status,
      ...(replying ? { activeReplies: active } : {}),
      replyReceived,
      turnOutcome,
      ...(limitMinutes !== undefined ? { limitMinutes } : {}),
      text,
      files,
      truncated: messages.length > 200,
    };
    if (!teamwork) return result;

    // Teamwork may outlive the foreground ACK when the owner answers a
    // separate card. Ordinary message waits still return the original receipt.
    const turnFailed = errorCount > 0 || status !== "pending" && turnOutcome !== "completed" ||
      deliveryStatus === "cancelled" || deliveryStatus === "failed" || !!deliveryOutcome && deliveryOutcome.outcome !== "completed";
    if (!turnFailed && (status === "pending" || status === "completed")) {
      const { confirmation } = await readTeamworkConfirmation(this.store, conversationId, botId, inputId);
      if (confirmation.state !== "ordinary") {
        result.teamworkConfirmation = true;
        result.text = "";
        result.teamworkText = "";
        result.files = [];
        if (confirmation.state === "pending") result.pendingApproval = confirmation.approval;
        if (confirmation.state === "failed") {
          result.status = "failed";
          result.turnOutcome = "failed";
          result.teamworkFailed = true;
        } else if (confirmation.state === "ready" && status === "completed" && boundTeamwork) {
          result.teamworkText = teamworkFinalReply(confirmation.replies)?.text ?? "";
          result.files = await this.store.db.all<ReplyState["files"][number]>(`
            SELECT DISTINCT a.id,a.name,a.size,a.mime,a.sha256 FROM attachments a
            JOIN message_attachments ma ON ma.attachment_id=a.id
            WHERE a.complete=1 AND ma.message_id IN (SELECT value FROM json_each(?))
          `, [JSON.stringify(confirmation.replies.map(reply => reply.id))]);
          if (!result.teamworkText && !result.files.length) {
            result.status = "failed";
            result.turnOutcome = "failed";
            result.teamworkFailed = true;
          }
        } else {
          result.status = "pending";
          result.replyReceived = false;
          result.turnOutcome = "pending";
        }
        return result;
      }
    }

    if (includeProgress && status === "pending") {
      // The answer preview is capped at the first 200 messages. Track the
      // newest replies and active cards independently of that preview.
      const progressRows = await this.store.db.all<{ id: string; version: number; blocks_json: string }>(
        `SELECT id,version,blocks_json FROM messages
         WHERE conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status!='deleted'
         ORDER BY CASE WHEN status IN ('pending','streaming') OR EXISTS (
           SELECT 1 FROM json_each(blocks_json) b WHERE json_extract(b.value,'$.type')='card'
             AND (json_extract(b.value,'$.extra.nativeRun.phase') IN (${activeRunPhaseParams})
               OR json_extract(b.value,'$.extra.scopedRun.phase') IN (${activeRunPhaseParams}))
         ) THEN 0 ELSE 1 END, created_at DESC,id DESC LIMIT ?`,
        [conversationId, botId, inputId, ...activeRunPhases, ...activeRunPhases, TEAMWORK_PROGRESS_LIMIT],
      );
      result.teamworkProgress = progressRows.flatMap(row => {
        const content = teamworkReplyContent(JSON.parse(row.blocks_json) as Block[]);
        return content === undefined ? [] : [{ id: row.id, version: row.version, digest: createHash("sha256").update(content).digest("hex") }];
      });
    }
    if (status === "pending" || (!deliveryOutcome && status === "completed")) {
      const approval = replies
        .filter(message => message.status !== "error")
        .map(message => summarizePendingCard(message.id, message.blocks))
        .find(summary => !!summary);
      if (approval) result.pendingApproval = approval;
    }
    const teamworkText = replies.map(teamworkReplyText).filter(Boolean).join("\n\n");
    if (teamworkText !== text) result.teamworkText = teamworkText;
    if (status !== "pending" && turnOutcome !== "completed") result.teamworkFailed = true;
    return result;
  }
  /** What actually happened to a request that asked to steer. The record's
   * steering block is authoritative; the memo carries the turn and reason. */
  private deliveryOf(blocks: Block[], memo: IncomingMemo | undefined): BotMessageDeliveryReceipt {
    const control = blocks.find(block => block.type === "steering"), turn = memo?.steer?.turn ? { turn: { messageId: memo.steer.turn } } : {};
    if (!control) return memo?.steer?.reason ? { requested: "steer", actual: "fell_back_to_queue", reason: memo.steer.reason } : { requested: "steer", actual: "queued" };
    if (control.outcome === "rejected") return { requested: "steer", actual: "not_delivered", ...(control.reason && /^[a-z_]{1,64}$/.test(control.reason) ? { reason: control.reason } : {}), ...turn };
    // The engine's own adoption receipt outranks a Gateway answer that could not tell (Claude may confirm after the Gateway stopped waiting).
    if (control.outcome === "unknown" && adoptedSteer(control)) return { requested: "steer", actual: "steered", ...turn };
    // Not final: the call is in flight, or this Host got no answer yet (reconcilable).
    if (control.outcome === "pending") return { requested: "steer", actual: "pending", reason: "steer_in_flight", ...turn };
    if (control.outcome === "unknown" && control.reason !== "gateway_uncertain") return { requested: "steer", actual: "pending", reason: "steer_unconfirmed", ...turn };
    // Final: steered, or the Gateway itself cannot tell (never queued, never called merged).
    return { requested: "steer", actual: control.outcome === "accepted" ? "steered" : "steer_uncertain", ...turn, ...(control.application?.status === "dropped" ? { dropped: control.application.reason } : {}) };
  }
  /** Caller holds the DB queue. Undefined unless `messageId` is this sender's steer record for `botId`. */
  private async steeredWaitInTransaction(p: BotPassport, botId: string, target: BotMessageTarget, messageId: string): Promise<WaitResult | undefined> {
    const row = await this.store.db.get<{ bot_source_json: string | null; blocks_json: string }>("SELECT bot_source_json,blocks_json FROM messages WHERE id=? AND conversation_id=? AND author_type='user' AND status!='deleted'", [messageId, target.conversationId]);
    const origin = row?.bot_source_json ? botSourceSchema.parse(JSON.parse(row.bot_source_json)) : undefined;
    if (!row || !origin || origin.hostId !== p.source.hostId || origin.botId !== p.source.botId) return undefined;
    const blocks = JSON.parse(row.blocks_json) as Block[];
    if (!blocks.some(block => block.type === "steering" && block.botId === botId)) return undefined;
    const memo = await this.memo<IncomingMemo>(memoKey("incoming", p.sourceKey, p.source.botId, origin.requestId));
    const delivery = this.deliveryOf(blocks, memo), turn = memo?.steer?.turn, empty = { text: "", files: [], truncated: false };
    if (delivery.actual === "pending") return { ...target, messageId, status: "pending", replyReceived: false, turnOutcome: "pending", ...empty, delivery };
    // Unknown whether it joined: report that, not the turn's reply. delivery.turn names the sender's own turn input.
    if (delivery.actual === "steer_uncertain") return { ...target, messageId, status: "uncertain", replyReceived: false, turnOutcome: "uncertain", ...empty, delivery };
    if (delivery.actual === "not_delivered") return { ...target, messageId, status: "failed", replyReceived: false, turnOutcome: "failed", ...empty, delivery };
    // The joined turn, re-checked: only a turn this same sender started is readable.
    const turnRow = turn ? await this.store.db.get<{ bot_source_json: string | null; client_msg_id: string | null; status: string }>("SELECT m.bot_source_json,m.client_msg_id,d.status FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.id=? AND m.conversation_id=? AND d.bot_id=?", [turn, target.conversationId, botId]) : undefined;
    if (!turn || !turnRow || !await this.sendersOwnInput(p, turnRow)) return { ...target, messageId, status: "uncertain", replyReceived: false, turnOutcome: "uncertain", ...empty, delivery };
    const state = await this.replyStateInTransaction(botId, target.conversationId, turn, turnRow.status);
    // Merged text the engine dropped will not be acted on: no need to wait for the turn.
    return { ...target, messageId, ...state, ...(delivery.dropped ? { status: "failed", turnOutcome: "failed" as const } : {}), delivery, reply: { kind: "merged_turn" as const, turnMessageId: turn } };
  }
  /** New input admission shared by queued and steered deliveries (the legacy path keeps its own copy). */
  private async admitNewInTransaction(c: DeliveryContext): Promise<void> {
    if (c.followUpTo) {
      const original = await this.store.db.get<{ bot_source_json: string | null; client_msg_id: string | null }>(
        "SELECT m.bot_source_json,m.client_msg_id FROM messages m JOIN deliveries d ON d.message_id=m.id WHERE m.id=? AND m.conversation_id=? AND d.bot_id=? AND m.status!='deleted'",
        [c.followUpTo, c.target.conversationId, c.bot.id]);
      if (!original || !await this.sendersOwnInput(c.p, original)) throw new HubError("bot_message_invalid_follow_up", 400);
    }
    if (this.workerCapable(c.bot.id) === false) throw new HubError("bot_message_worker_update_required", 409);
    const rateKey = memoKey("rate", c.p.sourceKey, c.p.source.botId);
    const times = (await this.memo<number[]>(rateKey) ?? []).filter(t => t > Date.now() - 60_000);
    if (times.length >= 10) throw new HubError("bot_message_rate_limit", 429);
    await this.put(rateKey, [...times, Date.now()]);
  }
  private auditSendInTransaction(c: DeliveryContext, duplicate: boolean, extra: Record<string, string>) {
    return this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), c.p.source.botId, "bot-message.send", JSON.stringify({ ...c.target, requestId: c.p.source.requestId, duplicate, sourceHost: c.p.source.hostId, hops: c.p.source.hops, delivery: c.delivery, ...extra })]);
  }
  private receipt(c: DeliveryContext, message: Message, duplicate: boolean, delivery: BotMessageDeliveryReceipt) {
    return { ...c.target, requestId: c.p.source.requestId, messageId: message.id, duplicate,
      status: delivery.actual === "steered" ? "steered" : delivery.actual === "steer_uncertain" ? "uncertain" : delivery.actual === "pending" ? "pending" : delivery.actual === "not_delivered" ? "failed" : "queued", delivery };
  }
  /** One ordinary queued Bot message; with `reason` it records why a steer request was queued. */
  private async queueDelivery(c: DeliveryContext, reason?: BotSteerFallbackReason): Promise<unknown> {
    const input = { ...c.input, conversationId: c.target.conversationId, clientMsgId: c.clientMsgId, mentions: [c.bot.id], botSource: c.p.source, previewUrl: null };
    const admit = async () => {
      await c.scope();
      const old = await this.memo<IncomingMemo>(c.key);
      if (old && old.content !== c.content) throw new HubError("bot_message_request_conflict", 409);
      for (const id of c.input.attachments) await c.attachmentGuard(id);
      if (!old) { await this.admitNewInTransaction(c); await this.put(c.key, { content: c.content, at: Date.now(), ...(reason ? { steer: { reason } } : {}) } satisfies IncomingMemo); }
      await this.auditSendInTransaction(c, !!old, reason ? { fallback: reason } : {});
    };
    let result: { message: Message; duplicate: boolean };
    try { result = reason ? await this.store.sendMessageWithNotice("owner", input, steerFallbackNotice(c.bot.id, reason), admit) : await this.store.sendMessage("owner", input, admit); }
    catch (error) {
      // A concurrent call with this request ID created its steer record first: report that one.
      if (error instanceof HubError && error.code === "idempotency_conflict" && await this.priorSteerRequest(c.key)) return this.deliver(c);
      throw error;
    }
    const stored = (await this.store.db.serial(() => this.memo<IncomingMemo>(c.key)))?.steer?.reason;
    await c.validate();
    return this.receipt(c, result.message, result.duplicate, stored ? { requested: c.delivery, actual: "fell_back_to_queue", reason: stored } : { requested: c.delivery, actual: "queued" });
  }
  /** Every Host-side condition for merging into a live turn; any miss queues. */
  /** Caller holds the DB queue. Bot steer records that joined (or may have
   * joined) one live run; records that fell back to the queue no longer count. */
  private async turnSteersInTransaction(conversationId: string, botId: string, targetId: string): Promise<number> {
    return (await this.store.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM messages m WHERE m.conversation_id=? AND m.author_type='user' AND m.bot_source_json IS NOT NULL
      AND instr(m.blocks_json,?)>0 AND EXISTS (SELECT 1 FROM json_each(m.blocks_json) b WHERE json_extract(b.value,'$.type')='steering' AND json_extract(b.value,'$.botId')=? AND json_extract(b.value,'$.targetId')=?)`,
    [conversationId, `"targetId":${JSON.stringify(targetId)}`, botId, targetId]))!.count;
  }
  /** Whether this request ID already asked to steer (its replay reports that record). */
  private async priorSteerRequest(key: string): Promise<boolean> {
    return !!(await this.store.db.serial(() => this.memo<IncomingMemo>(key)))?.steer;
  }
  /** Caller holds the DB queue. True only for a Bot message this sender's
   * Host delivered through the Bot-message route (its signed request memo and
   * derived client ID), not a Host-written notice that merely carries a Bot source. */
  private async sendersOwnInput(p: BotPassport, row: { bot_source_json: string | null; client_msg_id: string | null }): Promise<boolean> {
    const origin = row.bot_source_json ? botSourceSchema.parse(JSON.parse(row.bot_source_json)) : undefined;
    if (!origin || origin.hostId !== p.source.hostId || origin.botId !== p.source.botId) return false;
    const key = memoKey("incoming", p.sourceKey, origin.botId, origin.requestId);
    return row.client_msg_id === `bm_${hashSecret(key)}` && !!await this.memo(key);
  }
  /** Caller holds the DB queue. The Hub-side conditions of a steer: checked
   * when planning and again in the transaction that creates the record, so
   * an owner switch turned off (or an engine/chat change) during the Gateway
   * status call still queues the message. */
  private async hubSteerConditionsInTransaction(c: DeliveryContext): Promise<BotSteerFallbackReason | undefined> {
    const conversationId = c.target.conversationId;
    // A Bot never steers itself (a self-target grant still queues).
    if (c.p.sourceKey === this.auth.publicKey && c.p.source.botId === c.bot.id) return "self_target";
    if (await this.memo(steeringDisabledKey(c.bot.id))) return "steering_disabled";
    const bot = await this.store.db.get<{ engine: string; role: string | null }>("SELECT engine,role FROM bots WHERE id=?", [c.bot.id]);
    if (!bot || !supportsBotMessageSteerEngine(bot.engine)) return "unsupported_engine";
    // Internal ticket workers only queue; dispatchers follow ordinary Bot steering rules.
    if (bot.role === "worker") return "unsupported_conversation";
    const conversation = await this.store.db.get<{ type: string; parent_id: string | null; ticket_json: string | null }>("SELECT type,parent_id,ticket_json FROM conversations WHERE id=?", [conversationId]);
    const members = await this.store.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_members WHERE conversation_id=? AND member_type='bot'", [conversationId]);
    if (conversation?.type !== "direct" || conversation.parent_id || conversation.ticket_json || members?.count !== 1) return "unsupported_conversation";
    const times = (await this.memo<number[]>(memoKey("steer-rate", c.p.sourceKey, c.p.source.botId, c.bot.id)) ?? []).filter(t => t > Date.now() - STEER_EDGE_WINDOW_MS);
    if (times.length >= STEER_EDGE_LIMIT) return "steer_rate_limited";
  }
  private async steerPlan(c: DeliveryContext): Promise<{ reason: BotSteerFallbackReason } | { targetId: string; turn: string; epoch: string }> {
    if (c.input.attachments.length) return { reason: "attachments_unsupported" };
    const conversationId = c.target.conversationId;
    const hub = await this.store.db.serial(async () => { await c.guard(); return this.hubSteerConditionsInTransaction(c); });
    if (hub) return { reason: hub };
    const capable = this.steering.capable(c.bot.id);
    if (capable === undefined) return { reason: "bot_offline" };
    if (!capable) return { reason: "worker_update_required" };
    // Read-only: a failed status lookup cannot have injected anything.
    let status;
    try { status = botSteerStatusSchema.parse(await this.steering.status(c.bot.id, conversationId)); } catch { return { reason: "status_unavailable" }; }
    if (!status.supported) return { reason: status.reason === "no_active_turn" ? "no_active_turn" : "unsupported_engine" };
    if (status.reason === "background_review") return { reason: "background_review" };
    if (!status.targetId || !status.sourceMessageId || !status.receiptEpoch) return { reason: "no_active_turn" };
    const { targetId, sourceMessageId: turn, receiptEpoch: epoch } = status;
    if (c.followUpTo && turn !== c.followUpTo) return { reason: "different_task" };
    const turnReason = await this.store.db.serial(async (): Promise<BotSteerFallbackReason | undefined> => {
      await c.guard();
      const row = await this.store.db.get<{ bot_source_json: string | null; client_msg_id: string | null; status: string; dispatched: number }>("SELECT m.bot_source_json,m.client_msg_id,d.status,d.dispatched FROM messages m JOIN deliveries d ON d.message_id=m.id AND d.bot_id=? WHERE m.id=? AND m.conversation_id=?", [c.bot.id, turn, conversationId]);
      if (!row || !await this.sendersOwnInput(c.p, row)) return "turn_not_from_sender";
      if (row.status !== "pending" || !row.dispatched) return "turn_ended";
      // An open approval or question owns this turn's next input; a Bot cannot answer it.
      for (const reply of await this.store.db.all<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE conversation_id=? AND reply_to=? AND author_type='bot' AND author_id=? AND status!='deleted' AND instr(blocks_json,'\"actionId\"')>0", [conversationId, turn, c.bot.id])) {
        let blocks: unknown; try { blocks = JSON.parse(reply.blocks_json); } catch { continue; }
        if (hasPendingCardAction(blocks)) return "pending_card";
      }
      if (await this.turnSteersInTransaction(conversationId, c.bot.id, targetId) >= STEER_TURN_LIMIT) return "turn_steer_limit";
    });
    return turnReason ? { reason: turnReason } : { targetId, turn, epoch };
  }
  /** A request that named a delivery (or replays one that asked to steer). */
  /** A record under this request's client ID must be this request's own. */
  private ownsRecord(c: DeliveryContext, message: Pick<Message, "botSource" | "conversationId">): boolean {
    const origin = message.botSource;
    return !!origin && origin.hostId === c.p.source.hostId && origin.botId === c.p.source.botId && origin.requestId === c.p.source.requestId && message.conversationId === c.target.conversationId;
  }
  private async deliver(c: DeliveryContext, replays = 0): Promise<unknown> {
    const prior = await this.store.db.serial(async () => { await c.scope(); return this.memo<IncomingMemo>(c.key); });
    if (prior && prior.content !== c.content) throw new HubError("bot_message_request_conflict", 409);
    if (prior?.steer) {
      const existing = await this.store.db.serial(() => this.store.db.get<{ id: string; bot_source_json: string | null; conversation_id: string }>("SELECT id,bot_source_json,conversation_id FROM messages WHERE author_id='owner' AND client_msg_id=?", [c.clientMsgId]));
      if (existing) {
        if (!this.ownsRecord(c, { conversationId: existing.conversation_id, botSource: existing.bot_source_json ? botSourceSchema.parse(JSON.parse(existing.bot_source_json)) : undefined })) throw new HubError("bot_message_request_conflict", 409);
        await this.reconcileSteer(c.p, c.bot.id, c.target, existing.id);
        const row = (await this.store.db.serial(() => this.store.db.get<{ blocks_json: string }>("SELECT blocks_json FROM messages WHERE id=?", [existing.id])))!;
        const memo = await this.store.db.serial(() => this.memo<IncomingMemo>(c.key));
        await this.store.db.transaction(() => this.auditSendInTransaction(c, true, {}));
        await c.validate(); return this.receipt(c, { id: existing.id } as Message, true, this.deliveryOf(JSON.parse(row.blocks_json) as Block[], memo));
      }
    }
    // An existing plain record replays through the ordinary queue path.
    if (c.delivery === "queue" || prior) return this.queueDelivery(c);
    // The queue path's own rules first: empty text is its empty_message, before
    // any record exists; blank text (which it accepts) is queued, never steered.
    if (!c.input.text && !c.input.attachments.length) return this.queueDelivery(c);
    if (!c.input.text.trim() && !c.input.attachments.length) return this.queueDelivery(c, "blank_text");
    // The source's own rate limit is the queue path's answer too, and costs no Gateway call.
    if (await this.store.db.serial(async () => (await this.memo<number[]>(memoKey("rate", c.p.sourceKey, c.p.source.botId)) ?? []).filter(t => t > Date.now() - 60_000).length >= 10)) throw new HubError("bot_message_rate_limit", 429);
    const plan = await this.steerPlan(c);
    if ("reason" in plan) return this.queueDelivery(c, plan.reason);
    const call = { conversationId: c.target.conversationId, userId: "owner", requestId: c.clientMsgId, targetId: plan.targetId, sourceMessageId: plan.turn, text: c.input.text, source: c.p.source };
    // The exact Gateway call must be valid before a record is created for it.
    if (!botSteerCallSchema.safeParse(call).success) throw new HubError("bot_message_invalid_request", 400);
    let created: { message: Message; created: boolean };
    try {
      created = await this.store.beginBotSteer("owner", { conversationId: c.target.conversationId, botId: c.bot.id, clientMsgId: c.clientMsgId, text: c.input.text, botSource: c.p.source, targetId: plan.targetId }, async () => {
        await c.scope();
        if (await this.memo(c.key)) throw new HubError("bot_message_request_conflict", 409);
        await this.admitNewInTransaction(c);
        // Owner switch, engine, chat shape and the per-edge limit, again inside this write.
        const refused = await this.hubSteerConditionsInTransaction(c);
        if (refused) throw new SteerLimitReached(refused);
        const edgeKey = memoKey("steer-rate", c.p.sourceKey, c.p.source.botId, c.bot.id);
        const times = (await this.memo<number[]>(edgeKey) ?? []).filter(t => t > Date.now() - STEER_EDGE_WINDOW_MS);
        if (await this.turnSteersInTransaction(c.target.conversationId, c.bot.id, plan.targetId) >= STEER_TURN_LIMIT) throw new SteerLimitReached("turn_steer_limit");
        await this.put(edgeKey, [...times, Date.now()]);
        await this.put(c.key, { content: c.content, at: Date.now(), steer: { turn: plan.turn, targetId: plan.targetId, epoch: plan.epoch } } satisfies IncomingMemo);
        await this.auditSendInTransaction(c, false, {});
      }, async message => {
        // The open index commits with the record (review V1): every later
        // reconciliation starts from it, so it can never be missing.
        await this.put(openSteerKey(c.bot.id, message.id), { key: c.key, conversationId: c.target.conversationId, sourceKey: c.p.sourceKey } satisfies OpenSteer);
      });
    } catch (error) { if (error instanceof SteerLimitReached) return this.queueDelivery(c, error.reason); throw error; }
    // Another call with this request created the record first: report that one, once.
    if (!created.created) {
      if (replays > 0 || !this.ownsRecord(c, created.message)) throw new HubError("bot_message_request_conflict", 409);
      return this.deliver(c, replays + 1);
    }
    // The Gateway journals this call at most once. Only its explicit refusal
    // proves nothing reached the engine; its own "unknown" is final; a lost
    // call leaves the record unconfirmed for reconciliation.
    let result: SteerResult, answered = true, skipped = false;
    this.steersInFlight.add(created.message.id);
    try {
      try { result = steerResultSchema.parse(await this.steering.steer(c.bot.id, call)); }
      catch { result = { outcome: "unknown", reason: "uncertain" }; answered = false; }
      await this.settleSteer(c.p.source, c.bot.id, created.message.id, c.key, result, plan.turn, answered);
    } finally { this.steersInFlight.delete(created.message.id); skipped = this.skippedInFlight.delete(created.message.id); }
    const message = await this.store.db.serial(() => this.store.queuedMessageInTransaction(created.message.id));
    const delivery = this.deliveryOf(message.blocks, await this.store.db.serial(() => this.memo<IncomingMemo>(c.key)));
    // A lost call leaves the record unconfirmed. A worker that attached during the call skipped it
    // (still in flight then): ask for the recorded outcome now instead of waiting for the next attach.
    if (!answered && skipped) void this.reconcileRecord(c.bot.id, created.message.id).catch(() => undefined);
    await c.validate();
    return this.receipt(c, message, false, delivery);
  }
  /** Apply one Gateway answer (direct or reconciled; `answered` is false when
   * this Host got none). Every transition is idempotent: a definite refusal
   * queues the record once; acceptance and uncertainty never create a delivery. */
  private async settleSteer(source: BotSource, botId: string, messageId: string, key: string, result: SteerResult, turn: string, answered: boolean,
    /** Attach path only: may this source still deliver? A reason means no (review V3). */ recheck?: () => Promise<string | undefined>): Promise<void> {
    const audit = (outcome: string, extra: Record<string, string> = {}) => this.store.audit("bot-message.steer", source.botId, { messageId, requestId: source.requestId, sourceHost: source.hostId, sourceBot: source.botId, outcome, turn, ...extra });
    const close = () => this.store.db.transaction(() => this.store.db.run("DELETE FROM meta WHERE key=?", [openSteerKey(botId, messageId)]));
    if (result.outcome === "rejected" && result.reason === "control_forbidden") {
      // Unreachable: control text is refused before any record exists. Never
      // queue it and never call it an engine limitation.
      await this.store.settleBotSteer(messageId, botId, { outcome: "unknown", reason: "gateway_uncertain" });
      await audit("steer_uncertain", { reason: "control_forbidden_unreachable" }); await close();
      return;
    }
    if (result.outcome === "rejected") {
      const reason = botSteerRejectionReason(result.reason);
      let changed: boolean;
      try {
        changed = (await this.store.fallBackBotSteer(messageId, botId, steerFallbackNotice(botId, reason), async () => {
          // Rechecked inside the write that would queue it.
          const refusal = await recheck?.();
          if (refusal) throw new NotDeliverable(refusal);
          const memo = await this.memo<IncomingMemo>(key);
          await this.put(key, { ...memo!, steer: { ...memo!.steer, reason } } satisfies IncomingMemo);
        })).changed;
      } catch (error) {
        if (!(error instanceof NotDeliverable)) throw error;
        if ((await this.store.refuseBotSteer(messageId, botId, error.reason)).changed) await audit("not_delivered", { reason: error.reason });
        await close();
        return;
      }
      if (changed) {
        // The delivery was inserted into an existing record: no message.created
        // event will wake the dispatch loop, so ask for it explicitly.
        this.steering.dispatch(botId);
        await audit("fell_back_to_queue", { reason });
      }
      await close();
      return;
    }
    // Like an owner steer: the joined (or possibly joined) run records this
    // input, so a history rewind of that turn also marks an adopted Bot record.
    await this.store.bindRunInput(turn, messageId);
    const outcome = (blocks: Block[]) => { const control = blocks.find(block => block.type === "steering"); return control ? `${control.outcome}:${control.reason ?? ""}` : "none"; };
    const before = outcome((await this.store.db.serial(() => this.store.queuedMessageInTransaction(messageId))).blocks);
    const settled = await this.store.settleBotSteer(messageId, botId, result.outcome === "accepted" ? { outcome: "accepted" } : { outcome: "unknown", reason: answered ? "gateway_uncertain" : "uncertain" });
    const after = outcome(settled.blocks), delivery = this.deliveryOf(settled.blocks, undefined);
    if (after !== before) await audit(delivery.actual === "pending" ? "steer_unconfirmed" : delivery.actual);
    if (delivery.actual !== "pending") await close();
  }
  /** Learn the recorded outcome of an open steer from the Gateway (never
   * steering again). Skipped while this process still awaits the original
   * call, or while no capable worker is attached: the record stays open. */
  private async reconcileRecord(botId: string, messageId: string, sender?: { hostId: string; botId: string }): Promise<void> {
    if (this.steersInFlight.has(messageId)) { this.skippedInFlight.add(messageId); return; }
    if (this.steering.capable(botId) !== true) return;
    const found = await this.store.db.serial(async () => {
      const open = await this.memo<OpenSteer>(openSteerKey(botId, messageId));
      const row = await this.store.db.get<{ bot_source_json: string | null; blocks_json: string; client_msg_id: string | null; conversation_id: string }>("SELECT bot_source_json,blocks_json,client_msg_id,conversation_id FROM messages WHERE id=? AND author_type='user'", [messageId]);
      const origin = row?.bot_source_json ? botSourceSchema.parse(JSON.parse(row.bot_source_json)) : undefined;
      if (!open || !row?.client_msg_id || !origin || open.conversationId !== row.conversation_id || sender && (origin.hostId !== sender.hostId || origin.botId !== sender.botId)) return undefined;
      const control = (JSON.parse(row.blocks_json) as Block[]).find(block => block.type === "steering");
      if (control?.botId !== botId || !(control.outcome === "pending" || control.outcome === "unknown" && control.reason !== "gateway_uncertain")) return { stale: true as const };
      const steer = (await this.memo<IncomingMemo>(open.key))?.steer;
      return steer?.turn && steer.targetId && steer.epoch ? { origin, key: open.key, sourceKey: open.sourceKey, conversationId: row.conversation_id, requestId: row.client_msg_id, turn: steer.turn, targetId: steer.targetId, epoch: steer.epoch } : undefined;
    });
    if (!found) return;
    if ("stale" in found) { await this.store.db.transaction(() => this.store.db.run("DELETE FROM meta WHERE key=?", [openSteerKey(botId, messageId)])); return; }
    let result: SteerResult;
    try { result = steerResultSchema.parse(await this.steering.reconcile(botId, { conversationId: found.conversationId, requestId: found.requestId, targetId: found.targetId, sourceMessageId: found.turn, receiptEpoch: found.epoch })); }
    catch { return; }
    if (this.steersInFlight.has(messageId)) { this.skippedInFlight.add(messageId); return; }
    // Without a sender request no passport was checked: before a recorded
    // refusal becomes a queued task, the source must still be allowed now.
    const recheck = sender ? undefined : async (): Promise<string | undefined> => {
      if (!found.sourceKey) return "grant_revoked";
      const grant = await this.memo<Grant>(memoKey("grant", found.sourceKey, found.origin.botId, botId));
      // A stored pair assertion cannot authorize a new queue entry on reconnect.
      if (!grant || grant.revoked) return "grant_revoked";
      try { await this.network.requireMessagePeerInTransaction(found.sourceKey); } catch (error) { if (error instanceof HubError) return "source_not_peer"; throw error; }
      if (!await this.store.db.get("SELECT 1 FROM bots WHERE id=? AND deleted_at IS NULL", [botId])) return "bot_deleted";
    };
    await this.settleSteer(found.origin, botId, messageId, found.key, result, found.turn, true, recheck);
  }
  /** wait / replay: only the sender's own record. */
  private reconcileSteer(p: BotPassport, botId: string, _target: BotMessageTarget, messageId: string): Promise<void> {
    return this.reconcileRecord(botId, messageId, { hostId: p.source.hostId, botId: p.source.botId });
  }
  /** A capable worker attached: reconcile this Bot's open steers, so a recorded
   * refusal is queued without the sender having to ask. Bounded per attach. */
  async reconcileForBot(botId: string): Promise<void> {
    const prefix = `${OPEN_STEER}${idSchema.parse(botId)}:`;
    const rows = await this.store.db.serial(() => this.store.db.all<{ key: string }>("SELECT key FROM meta WHERE key>=? AND key<? ORDER BY key LIMIT 100", [prefix, `${prefix}\uffff`]));
    for (const { key } of rows) {
      const messageId = key.slice(prefix.length);
      // One bad record must not stop this batch, nor every later attach (review V4).
      try { await this.reconcileRecord(botId, messageId); }
      catch (error) { await this.store.audit("bot-message.steer", botId, { messageId, outcome: "reconcile_failed", reason: error instanceof HubError ? error.code : "internal_error" }).catch(() => undefined); }
    }
  }
  /** A worker attached without the steer capability (engine changed, older
   * Gateway): nothing can reconcile this Bot's open steers, so they end as
   * uncertain — never queued (review V2). Bounded per attach. */
  async closeOpenSteersForBot(botId: string, reason: string): Promise<void> {
    const prefix = `${OPEN_STEER}${idSchema.parse(botId)}:`;
    const rows = await this.store.db.serial(() => this.store.db.all<{ key: string }>("SELECT key FROM meta WHERE key>=? AND key<? ORDER BY key LIMIT 100", [prefix, `${prefix}\uffff`]));
    for (const { key } of rows) {
      const messageId = key.slice(prefix.length);
      if (this.steersInFlight.has(messageId)) continue;
      try {
        const before = await this.store.db.serial(() => this.store.queuedMessageInTransaction(messageId));
        const control = before.blocks.find(block => block.type === "steering");
        if (before.botSource && control?.botId === botId && (control.outcome === "pending" || control.outcome === "unknown" && control.reason !== "gateway_uncertain")) {
          await this.store.settleBotSteer(messageId, botId, { outcome: "unknown", reason: "gateway_uncertain" });
          await this.store.audit("bot-message.steer", before.botSource.botId, { messageId, requestId: before.botSource.requestId, sourceHost: before.botSource.hostId, sourceBot: before.botSource.botId, outcome: "steer_uncertain", reason });
        }
        await this.store.db.transaction(() => this.store.db.run("DELETE FROM meta WHERE key=?", [key]));
      } catch (error) { await this.store.audit("bot-message.steer", botId, { messageId, outcome: "reconcile_failed", reason: error instanceof HubError ? error.code : "internal_error" }).catch(() => undefined); }
    }
  }
  /** Older peers accept only plain queue input. Their signed wait checks the original
   * sender, Bot and chat before we disclose the correction text to that destination. */
  private async verifyLegacyAssignment(host: NetworkHost, send: BotPassport, messageId: string): Promise<void> {
    const body = Buffer.from(JSON.stringify({ messageId, waitMs: 0 }));
    const passport: BotPassport = { ...send, path: "/api/bot-messages/wait", digest: digest(body), nonce: await this.store.db.serial(() => this.messageNonce(host.publicKey, send.source.botId)) };
    try {
      const raw = await this.exchangeMessage(host, passport, body);
      const reply = z.object({ hostId: idSchema, botId: idSchema, conversationId: idSchema, messageId: idSchema,
        delivery: z.object({ actual: z.enum(["queued", "fell_back_to_queue"]) }).optional() }).safeParse(raw);
      if (!reply.success || reply.data.hostId !== messageHostId(host.publicKey) || reply.data.botId !== send.targetBot
        || reply.data.conversationId !== send.conversation || reply.data.messageId !== messageId) throw new HubError("bot_message_invalid_follow_up", 400);
    } catch (error) {
      if (error instanceof HubError && error.code === "bot_message_reply_forbidden") throw new HubError("bot_message_invalid_follow_up", 400);
      throw error;
    }
  }
  /** Signed probe of a remote receiving Host. Only an explicit refusal of the
   * unknown route (an older Host) means queue; other failures stop the send. */
  private async peerSteers(host: NetworkHost, source: BotSource, targetBot: string, admit: Guard, boundFollowUp: boolean): Promise<boolean> {
    const body = Buffer.from(JSON.stringify(boundFollowUp ? { followUpTo: true } : {}));
    const passport: BotPassport = { v: 1, sourceKey: this.auth.publicKey, targetKey: host.publicKey, source, targetBot, method: "POST", path: "/api/bot-messages/capabilities", digest: digest(body), expiresAt: Date.now() + BOT_PASSPORT_TTL_MS, nonce: randomUUID() };
    await this.store.db.serial(async () => {
      await admit();
      passport.nonce = await this.messageNonce(host.publicKey, source.botId);
    });
    try {
      const reply = botMessageCapabilitiesSchema.parse(await this.exchangeMessage(host, passport, body));
      if (reply.hostId !== messageHostId(host.publicKey)) throw new HubError("bot_message_reply_target_mismatch", 502);
      return reply.deliveries.includes("steer") && (!boundFollowUp || reply.followUpTo === true);
    } catch (error) {
      if (error instanceof HubError && error.code === "bot_message_operation_forbidden") return false;
      throw error;
    }
  }
  /** Signed probe of whether a remote receiving Host accepts `teamworkHandoff` on `/api/bot-messages/send`.
   * Older peers either omit `teamworkHandoff` from capabilities or refuse the unknown route. */
  private async peerSupportsTeamworkHandoff(host: NetworkHost, source: BotSource, targetBot: string, admit: Guard): Promise<boolean> {
    const body = Buffer.from(JSON.stringify({ teamworkHandoff: true }));
    const passport: BotPassport = { v: 1, sourceKey: this.auth.publicKey, targetKey: host.publicKey, source, targetBot, method: "POST", path: "/api/bot-messages/capabilities", digest: digest(body), expiresAt: Date.now() + BOT_PASSPORT_TTL_MS, nonce: randomUUID() };
    await this.store.db.serial(async () => {
      await admit();
      passport.nonce = await this.messageNonce(host.publicKey, source.botId);
    });
    try {
      const reply = botMessageCapabilitiesSchema.parse(await this.exchangeMessage(host, passport, body));
      if (reply.hostId !== messageHostId(host.publicKey)) throw new HubError("bot_message_reply_target_mismatch", 502);
      return reply.teamworkHandoff === true;
    } catch (error) {
      if (error instanceof HubError && error.code === "bot_message_operation_forbidden") return false;
      throw error;
    }
  }
  /** Caller holds the DB queue. Internal dispatch workers are not listed. */
  private async steeringInTransaction(botId: string): Promise<BotMessageSteeringSnapshot> {
    const bot = await this.store.db.get<{ engine: string; role: string }>("SELECT engine,role FROM bots WHERE id=? AND deleted_at IS NULL AND role!='worker'", [botId]);
    if (!bot) throw new HubError("bot_not_found", 404);
    return { botId, allowed: !await this.memo(steeringDisabledKey(botId)), supported: supportsBotMessageSteerEngine(bot.engine) };
  }
  /** Receiving owner's switch "allow other Bots to steer this Bot" (default on). */
  /** `bot` is an ID or an exact unique name (IDs first); the snapshot names the ID. */
  async readSteering(userId: string, bot: string, guard: Guard): Promise<BotMessageSteeringSnapshot> {
    return this.store.db.serial(async () => {
      await guard(); await this.store.requireOwner(userId);
      const bots = await this.store.db.all<{ id: string; name: string }>("SELECT id,name FROM bots WHERE deleted_at IS NULL AND role!='worker' ORDER BY id");
      let id: string;
      try { id = resolveBotTarget(bot, bots, "bot").id; } catch (error) { if (error instanceof TargetResolutionError && resolutionCode(error) === "target_not_found") throw new HubError("bot_not_found", 404); throw error; }
      return this.steeringInTransaction(id);
    });
  }
  /** Owner + one-use device proof (`admit`), like Bot-message grants. Bot
   * instance authorization never reaches this. */
  async setSteering(userId: string, raw: unknown, guard: Guard, admit: Guard, actor: string): Promise<BotMessageSteeringSnapshot> {
    const command = botMessageSteeringCommandSchema.parse(raw);
    return this.store.db.transaction(async () => {
      await guard(); await this.store.requireOwner(userId);
      const before = await this.steeringInTransaction(command.botId);
      await admit();
      if (command.allowed) await this.store.db.run("DELETE FROM meta WHERE key=?", [steeringDisabledKey(command.botId)]);
      else await this.put(steeringDisabledKey(command.botId), true);
      await this.store.db.run("INSERT INTO audit_log(at,actor,kind,detail_json) VALUES(?,?,?,?)", [Date.now(), actor, "bot-message.steering-updated", JSON.stringify({ botId: command.botId, allowed: command.allowed, previous: before.allowed })]);
      return this.steeringInTransaction(command.botId);
    });
  }
  private async recordOutgoingTrace(
    sourceConversationId: string,
    contextMessageId: string | undefined,
    source: BotSource,
    host: { id: string; name: string },
    crossHost: boolean,
    sentText: string | undefined,
    result: Record<string, unknown>,
  ): Promise<void> {
    const now = Date.now();
    const deliveryObj = result.delivery && typeof result.delivery === "object" ? result.delivery as Record<string, unknown> : undefined;
    const delivery = parseDeliveryActual(deliveryObj?.actual);
    const deliveryReason = typeof deliveryObj?.reason === "string" ? deliveryObj.reason.slice(0, 64) : undefined;
    const key = traceKey(sourceConversationId, source.botId, source.requestId);
    const targetMessageId = typeof result.messageId === "string" && idSchema.safeParse(result.messageId).success ? result.messageId : undefined;
    const targetConversationId = typeof result.conversationId === "string" && idSchema.safeParse(result.conversationId).success ? result.conversationId : undefined;
    const targetBotId = typeof result.botId === "string" ? result.botId.slice(0, 128) : undefined;
    const targetBotName = typeof result.botName === "string" ? result.botName.slice(0, 128) : (targetBotId ?? "Bot");
    const targetHostId = typeof result.hostId === "string" ? result.hostId.slice(0, 128) : host.id;
    const targetHostName = typeof result.hostName === "string" ? result.hostName.slice(0, 128) : host.name;
    const targetConversationTitle = typeof result.conversationName === "string" ? result.conversationName.slice(0, 256) : undefined;
    const remoteStatus = typeof result.status === "string" ? result.status.slice(0, 32) : undefined;
    await this.store.db.transaction(async () => {
      const existing = await this.memo<OutgoingTrace>(key);
      const trace: OutgoingTrace = {
        sourceConversationId,
        contextMessageId: existing?.contextMessageId ?? contextMessageId,
        requestId: source.requestId,
        sourceHostId: source.hostId,
        sourceHostName: source.hostName.slice(0, 128),
        sourceBotId: source.botId,
        sourceBotName: source.botName.slice(0, 128),
        targetHostId,
        targetHostName,
        targetBotId: targetBotId ?? existing?.targetBotId,
        targetBotName,
        crossHost,
        targetConversationId: targetConversationId ?? existing?.targetConversationId,
        targetConversationTitle: targetConversationTitle ?? existing?.targetConversationTitle,
        targetMessageId: targetMessageId ?? existing?.targetMessageId,
        hops: source.hops,
        sentExcerpt: trimExcerpt(sentText, 280) ?? existing?.sentExcerpt,
        replyExcerpt: existing?.replyExcerpt,
        remoteStatus: remoteStatus ?? existing?.remoteStatus,
        delivery: delivery ?? existing?.delivery,
        deliveryReason: deliveryReason ?? existing?.deliveryReason,
        sentAt: existing?.sentAt ?? now,
        updatedAt: now,
        finishedAt: existing?.finishedAt,
      };
      await this.put(key, trace);
      if (targetMessageId) {
        await this.put(traceMsgRefKey(source.botId, targetHostId, targetMessageId), { traceKey: key, at: now });
      }
      const indexKey = traceIndexKey(sourceConversationId);
      const stored = await this.storedTrace<unknown>(indexKey);
      const prev = Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string") : [];
      const next = [key, ...prev.filter(item => item !== key)];
      const evicted = next.slice(TRACE_LIMIT);
      await this.put(indexKey, next.slice(0, TRACE_LIMIT));
      for (const oldKey of evicted) {
        const old = await this.memo<OutgoingTrace>(oldKey);
        if (old?.targetMessageId) {
          await this.store.db.run("DELETE FROM meta WHERE key=?", [traceMsgRefKey(old.sourceBotId, old.targetHostId, old.targetMessageId)]);
        }
        await this.store.db.run("DELETE FROM meta WHERE key=?", [oldKey]);
      }
    });
  }
  private async updateOutgoingTraceFromWait(sourceBot: string, targetHostId: string, result: Record<string, unknown>): Promise<void> {
    const messageId = typeof result.messageId === "string" && idSchema.safeParse(result.messageId).success ? result.messageId : undefined;
    if (!messageId) return;
    const now = Date.now();
    await this.store.db.transaction(async () => {
      const ref = await this.memo<{ traceKey: string }>(traceMsgRefKey(sourceBot, targetHostId, messageId));
      if (!ref?.traceKey) return;
      const existing = await this.memo<OutgoingTrace>(ref.traceKey);
      if (!existing) return;
      const turnOutcome = typeof result.turnOutcome === "string" ? result.turnOutcome : undefined;
      const status = turnOutcome === "cancelled"
        ? "cancelled"
        : turnOutcome === "failed" || turnOutcome === "runtime_limit" || turnOutcome === "inactivity_timeout" || turnOutcome === "incomplete"
          ? "failed"
          : typeof result.status === "string" ? result.status.slice(0, 32) : existing.remoteStatus;
      const text = typeof result.text === "string" ? trimExcerpt(result.text, 400) : undefined;
      const deliveryObj = result.delivery && typeof result.delivery === "object" ? result.delivery as Record<string, unknown> : undefined;
      const delivery = parseDeliveryActual(deliveryObj?.actual) ?? existing.delivery;
      const deliveryReason = typeof deliveryObj?.reason === "string" ? deliveryObj.reason.slice(0, 64) : existing.deliveryReason;
      const terminal = status === "completed" || status === "failed" || status === "cancelled" || status === "uncertain";
      await this.put(ref.traceKey, {
        ...existing,
        remoteStatus: status,
        replyExcerpt: text ?? existing.replyExcerpt,
        delivery,
        deliveryReason,
        updatedAt: now,
        ...(terminal && !existing.finishedAt ? { finishedAt: now } : {}),
      } satisfies OutgoingTrace);
    });
  }
  private async findPendingApprovalInTransaction(conversationId: string, botId: string | undefined, replyTo: string | undefined, since: number): Promise<BotCommPendingApproval | undefined> {
    const rows = botId
      ? await this.store.db.all<{ id: string; blocks_json: string }>(
        `SELECT id, blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND status NOT IN ('deleted','error')
         AND ${replyTo ? "reply_to=?" : "reply_to IS NULL AND created_at>=?"} ORDER BY created_at DESC, id DESC LIMIT 20`,
        // With the input message known, only a card that answers it counts: a later unrelated card of the same
        // Bot must not turn every older exchange into "needs approval".
        replyTo ? [conversationId, botId, replyTo] : [conversationId, botId, since],
      )
      : await this.store.db.all<{ id: string; blocks_json: string }>(
        `SELECT id, blocks_json FROM messages WHERE conversation_id=? AND author_type='bot' AND status NOT IN ('deleted','error')
         AND created_at>=? ORDER BY created_at DESC, id DESC LIMIT 20`,
        [conversationId, since],
      );
    for (const row of rows) {
      try {
        const blocks = JSON.parse(row.blocks_json) as Block[];
        const summary = summarizePendingCard(row.id, blocks);
        if (summary) return summary;
      } catch { /* ignore malformed historical blocks */ }
    }
    return undefined;
  }
  /** Finished exchanges by conversation, Bot and input message. A finished exchange does not change, and reading
   * one decodes its replies, so it is read once per Hub run instead of at every poll of an open rail. */
  private readonly settledTargets = new Map<string, { state: LocalTargetState; replies: string }>();
  /** Changes whenever a quoted reply is added, edited or recalled (each change bumps its version). */
  private async repliesVersion(conversationId: string, replies: LocalTargetState["replies"]): Promise<string> {
    if (!replies) return "";
    const row = await this.store.db.get<{ count: number; versions: number }>("SELECT COUNT(*) AS count, COALESCE(SUM(version),0) AS versions FROM messages WHERE conversation_id=? AND reply_to=? AND author_id=? AND author_type='bot' AND status!='deleted'", [conversationId, replies.inputId, replies.botId]);
    return `${row?.count ?? 0}:${row?.versions ?? 0}`;
  }
  /** A stored trace row that cannot be read is treated as absent: it must not fail a list or stop later traces. */
  private async storedTrace<T>(key: string): Promise<T | undefined> { try { return await this.memo<T>(key); } catch { return undefined; } }
  private async inspectLocalTargetInTransaction(
    conversationId: string,
    targetBotId: string | undefined,
    messageId: string | undefined,
    sentAt: number,
    fallbackDelivery?: BotCommDelivery,
    fallbackDeliveryReason?: string,
  ): Promise<LocalTargetState> {
    // The outgoing and incoming views pass different receipt fallbacks: one must not answer for the other.
    const key = messageId ? [conversationId, targetBotId ?? "", messageId, fallbackDelivery ?? "", fallbackDeliveryReason ?? ""].join("\0") : undefined;
    const settled = key ? this.settledTargets.get(key) : undefined;
    // A finished exchange's Bot may still edit or recall its reply: the cached read holds only while those replies are unchanged.
    if (settled && settled.replies === await this.repliesVersion(conversationId, settled.state.replies)) return settled.state;
    const state = await this.readLocalTargetInTransaction(conversationId, targetBotId, messageId, sentAt, fallbackDelivery, fallbackDeliveryReason);
    if (key && state.finishedAt && (state.status === "replied" || state.status === "failed" || state.status === "cancelled")) {
      if (!settled && this.settledTargets.size >= SETTLED_TARGETS_LIMIT) this.settledTargets.delete(this.settledTargets.keys().next().value!);
      this.settledTargets.set(key, { state, replies: await this.repliesVersion(conversationId, state.replies) });
    } else if (key && settled) this.settledTargets.delete(key);
    return state;
  }
  private async readLocalTargetInTransaction(
    conversationId: string,
    targetBotId: string | undefined,
    messageId: string | undefined,
    sentAt: number,
    fallbackDelivery?: BotCommDelivery,
    fallbackDeliveryReason?: string,
  ): Promise<LocalTargetState> {
    let delivery = fallbackDelivery;
    let deliveryReason = fallbackDeliveryReason;
    let updatedAt = sentAt;
    if (!messageId) {
      const pendingApproval = await this.findPendingApprovalInTransaction(conversationId, targetBotId, undefined, sentAt - 1000);
      return { status: pendingApproval ? "needs_approval" : "queued", delivery, deliveryReason, pendingApproval, updatedAt };
    }
    const deliveryRow: { bot_id?: string; status: string; dispatched: number } | undefined = targetBotId
      ? await this.store.db.get<{ status: string; dispatched: number }>("SELECT status, dispatched FROM deliveries WHERE message_id=? AND bot_id=?", [messageId, targetBotId])
      : await this.store.db.get<{ bot_id: string; status: string; dispatched: number }>("SELECT bot_id, status, dispatched FROM deliveries WHERE message_id=? LIMIT 1", [messageId]);
    const botId: string | undefined = targetBotId ?? deliveryRow?.bot_id;
    if (deliveryRow && botId) {
      const reply = await this.replyStateInTransaction(botId, conversationId, messageId, deliveryRow.status);
      const pendingApproval = await this.findPendingApprovalInTransaction(conversationId, botId, messageId, sentAt - 1000);
      const replyExcerpt = trimExcerpt(reply.text, 400);
      const latestBot = await this.store.db.get<{ created_at: number }>("SELECT MAX(created_at) AS created_at FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status!='deleted'", [conversationId, botId, messageId]);
      if (latestBot?.created_at) updatedAt = Math.max(updatedAt, latestBot.created_at);
      const replies = { botId, inputId: messageId };
      if (pendingApproval) return { status: "needs_approval", delivery: delivery ?? "queued", deliveryReason, replyExcerpt, pendingApproval, updatedAt, replies };
      if (reply.turnOutcome === "cancelled" || reply.status === "cancelled") return { status: "cancelled", delivery: delivery ?? "queued", deliveryReason, replyExcerpt, updatedAt, finishedAt: updatedAt, replies };
      if (reply.status === "failed" || reply.turnOutcome === "failed" || reply.turnOutcome === "runtime_limit" || reply.turnOutcome === "inactivity_timeout" || reply.turnOutcome === "incomplete") return { status: "failed", delivery: delivery ?? "queued", deliveryReason, replyExcerpt, updatedAt, finishedAt: updatedAt, replies };
      if (reply.status === "completed") return { status: "replied", delivery: delivery ?? "queued", deliveryReason, replyExcerpt, updatedAt, finishedAt: updatedAt, replies };
      const running = deliveryRow.dispatched === 1 || (reply.activeReplies ?? 0) > 0;
      return { status: running ? "running" : "queued", delivery: delivery ?? "queued", deliveryReason, replyExcerpt, updatedAt };
    }
    // Check whether this was a steered input message (no delivery row of its own).
    const msgRow = await this.store.db.get<{ blocks_json: string; created_at: number }>("SELECT blocks_json, created_at FROM messages WHERE id=? AND conversation_id=? AND status!='deleted'", [messageId, conversationId]);
    if (msgRow) {
      updatedAt = Math.max(updatedAt, msgRow.created_at);
      try {
        const blocks = JSON.parse(msgRow.blocks_json) as Block[];
        const steer = blocks.find((b): b is Extract<Block, { type: "steering" }> => b.type === "steering" && (!botId || b.botId === botId));
        if (steer) {
          const steerBotId = botId ?? steer.botId;
          const pendingApproval = await this.findPendingApprovalInTransaction(conversationId, steerBotId, undefined, msgRow.created_at - 1000);
          if (steer.outcome === "rejected") {
            return { status: "failed", delivery: "not_delivered", deliveryReason: steer.reason?.slice(0, 64), updatedAt, finishedAt: updatedAt };
          }
          if (steer.outcome === "pending") {
            return { status: pendingApproval ? "needs_approval" : "running", delivery: "pending", deliveryReason: "steer_in_flight", pendingApproval, updatedAt };
          }
          if (steer.outcome === "unknown" && !adoptedSteer(steer)) {
            return { status: pendingApproval ? "needs_approval" : "uncertain", delivery: "steer_uncertain", deliveryReason: steer.reason?.slice(0, 64), pendingApproval, updatedAt };
          }
          // Steer accepted into an active turn. That turn lists it among its inputs (store.bindRunInput):
          // quote that turn's replies, as `messages wait` does, not whatever this Bot said around the same time.
          const turn = await this.store.db.get<{ id: string; workbench_receipt_json: string }>(
            "SELECT id, workbench_receipt_json FROM messages WHERE conversation_id=? AND author_type='user' AND created_at<=? AND instr(workbench_receipt_json,?)>0 ORDER BY created_at DESC, id DESC LIMIT 1",
            [conversationId, msgRow.created_at, JSON.stringify(messageId)],
          );
          let turnId: string | undefined;
          try { const inputs = turn ? (JSON.parse(turn.workbench_receipt_json) as { inputs?: unknown }).inputs : undefined; if (Array.isArray(inputs) && inputs.includes(messageId)) turnId = turn!.id; } catch { /* unreadable receipt: no recorded turn */ }
          if (turnId) {
            const turnDelivery = await this.store.db.get<{ status: string }>("SELECT status FROM deliveries WHERE message_id=? AND bot_id=?", [turnId, steerBotId]);
            const reply = await this.replyStateInTransaction(steerBotId, conversationId, turnId, turnDelivery?.status ?? "pending");
            const replyExcerpt = trimExcerpt(reply.text, 400), replies = { botId: steerBotId, inputId: turnId };
            const latestBot = await this.store.db.get<{ created_at: number }>("SELECT MAX(created_at) AS created_at FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND reply_to=? AND status!='deleted'", [conversationId, steerBotId, turnId]);
            if (latestBot?.created_at) updatedAt = Math.max(updatedAt, latestBot.created_at);
            const turnApproval = await this.findPendingApprovalInTransaction(conversationId, steerBotId, turnId, msgRow.created_at - 1000) ?? pendingApproval;
            if (turnApproval) return { status: "needs_approval", delivery: "steered", deliveryReason, replyExcerpt, pendingApproval: turnApproval, updatedAt, replies };
            if (reply.turnOutcome === "cancelled" || reply.status === "cancelled") return { status: "cancelled", delivery: "steered", deliveryReason, replyExcerpt, updatedAt, finishedAt: updatedAt, replies };
            if (reply.status === "failed" || reply.turnOutcome === "failed" || reply.turnOutcome === "runtime_limit" || reply.turnOutcome === "inactivity_timeout" || reply.turnOutcome === "incomplete") return { status: "failed", delivery: "steered", deliveryReason, replyExcerpt, updatedAt, finishedAt: updatedAt, replies };
            if (reply.status === "completed") return { status: "replied", delivery: "steered", deliveryReason, replyExcerpt, updatedAt, finishedAt: updatedAt, replies };
            return { status: "steered", delivery: "steered", deliveryReason, replyExcerpt, updatedAt, replies };
          }
          // No recorded turn (its input list keeps only the latest few): replies after the steer, as before.
          const recentReplies = await this.store.db.all<{ blocks_json: string; status: string; created_at: number }>(
            "SELECT blocks_json, status, created_at FROM messages WHERE conversation_id=? AND author_type='bot' AND author_id=? AND status!='deleted' AND created_at>=? ORDER BY created_at DESC, id DESC LIMIT 10",
            [conversationId, steerBotId, msgRow.created_at - 1000],
          );
          if (recentReplies[0]?.created_at) updatedAt = Math.max(updatedAt, recentReplies[0].created_at);
          const replyText = recentReplies.slice().reverse().map(r => {
            try { return blocksText(JSON.parse(r.blocks_json) as Block[]); } catch { return ""; }
          }).filter(Boolean).join("\n\n");
          const replyExcerpt = trimExcerpt(replyText, 400);
          if (pendingApproval) return { status: "needs_approval", delivery: "steered", deliveryReason, replyExcerpt, pendingApproval, updatedAt };
          const activeDelivery = await this.store.db.get<{ active: number }>(
            "SELECT COUNT(*) AS active FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.conversation_id=? AND d.bot_id=? AND d.status='pending'",
            [conversationId, steerBotId],
          );
          const streaming = recentReplies.some(r => r.status === "pending" || r.status === "streaming");
          if ((activeDelivery?.active ?? 0) > 0 || streaming) {
            return { status: "steered", delivery: "steered", deliveryReason, replyExcerpt, updatedAt };
          }
          if (recentReplies.some(r => r.status === "error")) {
            return { status: "failed", delivery: "steered", deliveryReason, replyExcerpt, updatedAt, finishedAt: updatedAt };
          }
          return { status: recentReplies.length ? "replied" : "steered", delivery: "steered", deliveryReason, replyExcerpt, updatedAt, ...(recentReplies.length ? { finishedAt: updatedAt } : {}) };
        }
      } catch { /* ignore */ }
    }
    return { status: "uncertain", delivery, deliveryReason, updatedAt };
  }
  /** Live Bot-to-Bot and Agent Bus communication trace for one conversation. */
  async listConversationComms(userId: string, conversationId: string, guard?: Guard): Promise<ConversationBotComms> {
    const ownHost = await this.ownSource();
    return this.store.db.serial(async () => {
      await guard?.();
      await this.store.requireMember(userId, conversationId);
      const botRows = await this.store.db.all<{ id: string; name: string }>("SELECT id, name FROM bots");
      const botNames = new Map(botRows.map(b => [b.id, b.name]));
      const convBots = await this.store.db.all<{ member_id: string }>("SELECT member_id FROM conversation_members WHERE conversation_id=? AND member_type='bot'", [conversationId]);
      const defaultConvBotId = convBots[0]?.member_id;
      const memberCache = new Map<string, { title: string } | null>();
      const checkMember = async (targetConvId: string): Promise<{ title: string } | null> => {
        if (memberCache.has(targetConvId)) return memberCache.get(targetConvId)!;
        const row = await this.store.db.get<{ title: string }>(
          "SELECT c.title FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id WHERE c.id=? AND m.member_type='user' AND m.member_id=?",
          [targetConvId, userId],
        );
        const value = row ? { title: row.title } : null;
        memberCache.set(targetConvId, value);
        return value;
      };
      const items: BotCommItem[] = [];
      // 1. Outgoing Bot-to-Bot delegations originating from this conversation.
      // Stored rows are read defensively: one bad row must not fail the whole list.
      const storedKeys = await this.storedTrace<unknown>(traceIndexKey(conversationId));
      const keys = Array.isArray(storedKeys) ? storedKeys.filter((key): key is string => typeof key === "string").slice(0, TRACE_LIMIT) : [];
      const now = Date.now();
      // Removed for everyone, or by this user for themselves (a deleted message or a cleared chat).
      const gone = async (messageId: string | undefined) => !!messageId && !!await this.store.db.get(
        "SELECT 1 FROM messages WHERE id=? AND (status='deleted' OR EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?))", [messageId, userId]);
      const replyGone = async (targetConversationId: string, messageId: string | undefined) => !!messageId && !!await this.store.db.get(
        "SELECT 1 FROM messages m JOIN message_deletions d ON d.message_id=m.id AND d.user_id=? WHERE m.conversation_id=? AND m.reply_to=? LIMIT 1", [userId, targetConversationId, messageId]);
      // An approval card the user removed is not shown, whatever message it answers.
      const visibleApproval = async (approval: BotCommPendingApproval | undefined) => approval && !await gone(approval.messageId) ? approval : undefined;
      // A remote chat is in the remote Host owner's account; its paired Host is this Hub owner's.
      // A member of the source chat is no more in that remote chat than in a same-host one they were not added to.
      const viewerIsOwner = (await this.store.db.get<{ role: string }>("SELECT role FROM users WHERE id=?", [userId]))?.role === "owner";
      const settledOrStale = (trace: OutgoingTrace, status: BotCommStatus): BotCommStatus =>
        (status === "queued" || status === "running" || status === "steered") && now - trace.updatedAt > TRACE_STALE_MS ? "uncertain" : status;
      for (const key of keys) {
        const trace = await this.storedTrace<OutgoingTrace>(key);
        if (!trace || typeof trace.sourceBotId !== "string" || typeof trace.requestId !== "string" || typeof trace.sentAt !== "number" || typeof trace.updatedAt !== "number") continue;
        // The user removed the message whose turn made this delegation: its trace goes with it.
        if (await gone(trace.contextMessageId)) continue;
        if (!trace.crossHost && trace.targetConversationId) {
          const targetConv = await checkMember(trace.targetConversationId);
          if (targetConv) {
            if (await gone(trace.targetMessageId)) continue;
            const live = await this.inspectLocalTargetInTransaction(
              trace.targetConversationId,
              trace.targetBotId,
              trace.targetMessageId,
              trace.sentAt,
              trace.delivery,
              trace.deliveryReason,
            );
            const hidden = await replyGone(trace.targetConversationId, live.replies?.inputId ?? trace.targetMessageId);
            const approval = await visibleApproval(live.pendingApproval);
            items.push({
              id: `out:${trace.sourceBotId}:${trace.requestId}`.slice(0, 160),
              kind: "outgoing_bot_message",
              direction: "outgoing",
              requestId: trace.requestId,
              sourceHostId: trace.sourceHostId,
              sourceHostName: trace.sourceHostName,
              sourceBotId: trace.sourceBotId,
              sourceBotName: String(botNames.get(trace.sourceBotId) ?? trace.sourceBotName ?? "Bot").slice(0, 128),
              targetHostId: trace.targetHostId,
              targetHostName: trace.targetHostName,
              targetBotId: trace.targetBotId,
              targetBotName: String((trace.targetBotId ? botNames.get(trace.targetBotId) : undefined) ?? trace.targetBotName ?? "Bot").slice(0, 128),
              crossHost: false,
              status: live.status,
              ...(live.delivery ? { delivery: live.delivery } : {}),
              ...(live.deliveryReason ? { deliveryReason: live.deliveryReason } : {}),
              targetConversationId: trace.targetConversationId,
              targetConversationTitle: targetConv.title.slice(0, 256),
              ...(trace.targetMessageId ? { targetMessageId: trace.targetMessageId } : {}),
              canJumpToTarget: true,
              hops: trace.hops,
              ...(trace.sentExcerpt ? { sentExcerpt: trace.sentExcerpt } : {}),
              // A reply this user removed is not quoted, from the live chat or from the stored excerpt.
              ...(!hidden && (live.replyExcerpt ?? trace.replyExcerpt) ? { replyExcerpt: live.replyExcerpt ?? trace.replyExcerpt } : {}),
              ...(!hidden && approval ? { pendingApproval: approval } : {}),
              createdAt: trace.sentAt,
              updatedAt: Math.max(trace.updatedAt, live.updatedAt),
              ...(live.finishedAt ? { finishedAt: live.finishedAt } : {}),
            });
            continue;
          }
          // Not a member of the same-host target chat: keep minimal non-leaking trace.
          items.push({
            id: `out:${trace.sourceBotId}:${trace.requestId}`.slice(0, 160),
            kind: "outgoing_bot_message",
            direction: "outgoing",
            requestId: trace.requestId,
            sourceHostId: trace.sourceHostId,
            sourceHostName: trace.sourceHostName,
            sourceBotId: trace.sourceBotId,
            sourceBotName: String(botNames.get(trace.sourceBotId) ?? trace.sourceBotName ?? "Bot").slice(0, 128),
            targetHostId: trace.targetHostId,
            targetHostName: trace.targetHostName,
            targetBotId: trace.targetBotId,
            targetBotName: String((trace.targetBotId ? botNames.get(trace.targetBotId) : undefined) ?? trace.targetBotName ?? "Bot").slice(0, 128),
            crossHost: false,
            status: settledOrStale(trace, trace.remoteStatus === "completed" ? "replied" : trace.remoteStatus === "failed" ? "failed" : trace.remoteStatus === "cancelled" ? "cancelled" : trace.delivery === "steered" ? "steered" : "queued"),
            ...(trace.delivery ? { delivery: trace.delivery } : {}),
            ...(trace.deliveryReason ? { deliveryReason: trace.deliveryReason } : {}),
            canJumpToTarget: false,
            hops: trace.hops,
            // No text, title or id of a chat this user is not in: the message was posted there.
            createdAt: trace.sentAt,
            updatedAt: trace.updatedAt,
            ...(trace.finishedAt ? { finishedAt: trace.finishedAt } : {}),
          });
          continue;
        }
        // Cross-host trace (or unresolved target chat): derive from send/wait receipts.
        const remoteStatus: BotCommStatus =
          trace.remoteStatus === "completed" ? "replied"
            : trace.remoteStatus === "failed" ? "failed"
              : trace.remoteStatus === "cancelled" ? "cancelled"
                : trace.remoteStatus === "uncertain" ? "uncertain"
                  : trace.delivery === "steered" ? "steered"
                    : trace.delivery === "not_delivered" ? "failed"
                      : trace.delivery === "steer_uncertain" ? "uncertain"
                        : trace.remoteStatus === "pending" ? "running"
                          : "queued";
        items.push({
          id: `out:${trace.sourceBotId}:${trace.requestId}`.slice(0, 160),
          kind: "outgoing_bot_message",
          direction: "outgoing",
          requestId: trace.requestId,
          sourceHostId: trace.sourceHostId,
          sourceHostName: trace.sourceHostName,
          sourceBotId: trace.sourceBotId,
          sourceBotName: String(botNames.get(trace.sourceBotId) ?? trace.sourceBotName ?? "Bot").slice(0, 128),
          targetHostId: trace.targetHostId,
          targetHostName: trace.targetHostName,
          ...(trace.targetBotId ? { targetBotId: trace.targetBotId } : {}),
          targetBotName: String(trace.targetBotName ?? "Bot").slice(0, 128),
          crossHost: trace.crossHost,
          status: settledOrStale(trace, remoteStatus),
          ...(trace.delivery ? { delivery: trace.delivery } : {}),
          ...(trace.deliveryReason ? { deliveryReason: trace.deliveryReason } : {}),
          ...(viewerIsOwner && trace.targetConversationId ? { targetConversationId: trace.targetConversationId } : {}),
          ...(viewerIsOwner && trace.targetConversationTitle ? { targetConversationTitle: trace.targetConversationTitle } : {}),
          ...(viewerIsOwner && trace.targetMessageId ? { targetMessageId: trace.targetMessageId } : {}),
          canJumpToTarget: false,
          hops: trace.hops,
          // Same rule as a same-host chat this user is not in: no text, title or id of it.
          ...(viewerIsOwner && trace.sentExcerpt ? { sentExcerpt: trace.sentExcerpt } : {}),
          ...(viewerIsOwner && trace.replyExcerpt ? { replyExcerpt: trace.replyExcerpt } : {}),
          createdAt: trace.sentAt,
          updatedAt: trace.updatedAt,
          ...(trace.finishedAt ? { finishedAt: trace.finishedAt } : {}),
        });
      }
      // 2. Incoming Bot-to-Bot messages received in this conversation.
      const incomingRows = await this.store.db.all<{ id: string; bot_source_json: string; blocks_json: string; created_at: number }>(
        `SELECT id, bot_source_json, blocks_json, created_at FROM messages WHERE conversation_id=? AND created_at>=? AND bot_source_json IS NOT NULL AND status!='deleted'
         AND NOT EXISTS(SELECT 1 FROM message_deletions d WHERE d.message_id=messages.id AND d.user_id=?) ORDER BY created_at DESC, id DESC LIMIT 20`,
        [conversationId, now - INCOMING_COMMS_WINDOW_MS, userId],
      );
      for (const row of incomingRows) {
        let origin: BotSource;
        try { origin = botSourceSchema.parse(JSON.parse(row.bot_source_json)); } catch { continue; }
        let blocks: Block[] = [];
        try { blocks = JSON.parse(row.blocks_json) as Block[]; } catch { /* ignore */ }
        const steerBlock = blocks.find((b): b is Extract<Block, { type: "steering" }> => b.type === "steering");
        const deliv = await this.store.db.get<{ bot_id: string }>("SELECT bot_id FROM deliveries WHERE message_id=? LIMIT 1", [row.id]);
        const targetBotId = deliv?.bot_id ?? steerBlock?.botId ?? defaultConvBotId;
        const targetBotName = (targetBotId ? botNames.get(targetBotId) : undefined) ?? "Bot";
        const live = await this.inspectLocalTargetInTransaction(conversationId, targetBotId, row.id, row.created_at);
        const hidden = await replyGone(conversationId, live.replies?.inputId ?? row.id);
        const approval = await visibleApproval(live.pendingApproval);
        const sentExcerpt = trimExcerpt(blocksText(blocks), 280);
        items.push({
          id: `in:${row.id}`,
          kind: "incoming_bot_message",
          direction: "incoming",
          requestId: origin.requestId,
          sourceHostId: origin.hostId,
          sourceHostName: origin.hostName.slice(0, 128),
          sourceBotId: origin.botId,
          sourceBotName: origin.botName.slice(0, 128),
          targetHostId: ownHost.hostId,
          targetHostName: ownHost.hostName.slice(0, 128),
          ...(targetBotId ? { targetBotId } : {}),
          targetBotName: targetBotName.slice(0, 128),
          crossHost: origin.hostId !== ownHost.hostId,
          status: live.status,
          ...(live.delivery ? { delivery: live.delivery } : {}),
          ...(live.deliveryReason ? { deliveryReason: live.deliveryReason } : {}),
          targetConversationId: conversationId,
          targetMessageId: row.id,
          canJumpToTarget: false,
          hops: origin.hops,
          ...(sentExcerpt ? { sentExcerpt } : {}),
          ...(!hidden && live.replyExcerpt ? { replyExcerpt: live.replyExcerpt } : {}),
          ...(!hidden && approval ? { pendingApproval: approval } : {}),
          createdAt: row.created_at,
          updatedAt: live.updatedAt,
          ...(live.finishedAt ? { finishedAt: live.finishedAt } : {}),
        });
      }
      // 3. Same-host Agent Bus runs & stages linked to this conversation.
      const busRuns = await this.store.db.all<{ id: string; coordinator_id: string; conversation_id: string; snapshot_json: string; text: string; created_at: number }>(
        "SELECT id, coordinator_id, conversation_id, snapshot_json, text, created_at FROM agent_bus_runs WHERE owner_id=? AND conversation_id=? ORDER BY created_at DESC, id DESC LIMIT 5",
        [userId, conversationId],
      );
      for (const run of busRuns) {
        let workspaceName: string | undefined;
        try { workspaceName = trimExcerpt((JSON.parse(run.snapshot_json) as { name?: string }).name, 140); } catch { /* ignore */ }
        const stages = await this.store.db.all<{ id: string; bot_id: string; conversation_id: string; status: string; message_id: string | null; started_at: number; finished_at: number | null; error: string | null }>(
          "SELECT id, bot_id, conversation_id, status, message_id, started_at, finished_at, error FROM agent_bus_stages WHERE run_id=? ORDER BY seq DESC LIMIT 12",
          [run.id],
        );
        for (const stage of stages) {
          // The coordinator's own stage is this chat's turn, not a handoff to another Bot.
          if (stage.bot_id === run.coordinator_id && stage.conversation_id === run.conversation_id) continue;
          const targetConv = await checkMember(stage.conversation_id);
          const pendingApproval = targetConv && stage.status === "running" ? await visibleApproval(await this.findPendingApprovalInTransaction(stage.conversation_id, stage.bot_id, undefined, stage.started_at - 1000)) : undefined;
          const status: BotCommStatus = pendingApproval ? "needs_approval"
            : stage.status === "completed" ? "replied"
              : stage.status === "failed" ? "failed"
                : stage.status === "stopped" ? "cancelled"
                  : stage.status === "running" ? "running"
                    : "queued";
          items.push({
            id: `bus:out:${run.id}:${stage.id}`,
            kind: "agent_bus_stage",
            direction: "outgoing",
            sourceHostId: ownHost.hostId,
            sourceHostName: ownHost.hostName.slice(0, 128),
            sourceBotId: run.coordinator_id,
            sourceBotName: (botNames.get(run.coordinator_id) ?? run.coordinator_id).slice(0, 128),
            targetHostId: ownHost.hostId,
            targetHostName: ownHost.hostName.slice(0, 128),
            targetBotId: stage.bot_id,
            targetBotName: (botNames.get(stage.bot_id) ?? stage.bot_id).slice(0, 128),
            crossHost: false,
            status,
            ...(targetConv ? { targetConversationId: stage.conversation_id, targetConversationTitle: targetConv.title.slice(0, 256) } : {}),
            ...(targetConv && stage.message_id ? { targetMessageId: stage.message_id } : {}),
            canJumpToTarget: !!targetConv,
            ...(trimExcerpt(run.text, 280) ? { sentExcerpt: trimExcerpt(run.text, 280) } : {}),
            ...(stage.error ? { replyExcerpt: trimExcerpt(stage.error, 400) } : {}),
            ...(pendingApproval ? { pendingApproval } : {}),
            ...(workspaceName ? { workspaceName } : {}),
            createdAt: stage.started_at,
            updatedAt: stage.finished_at ?? stage.started_at,
            ...(stage.finished_at ? { finishedAt: stage.finished_at } : {}),
          });
        }
      }
      const incomingStages = await this.store.db.all<{ run_id: string; id: string; bot_id: string; status: string; started_at: number; finished_at: number | null; error: string | null; coordinator_id: string; run_conv_id: string; snapshot_json: string; text: string }>(
        `SELECT s.run_id, s.id, s.bot_id, s.status, s.started_at, s.finished_at, s.error, r.coordinator_id, r.conversation_id AS run_conv_id, r.snapshot_json, r.text
         FROM agent_bus_stages s JOIN agent_bus_runs r ON r.id=s.run_id
         WHERE r.owner_id=? AND s.conversation_id=? AND r.conversation_id!=? ORDER BY s.started_at DESC, s.seq DESC LIMIT 10`,
        [userId, conversationId, conversationId],
      );
      for (const stage of incomingStages) {
        let workspaceName: string | undefined;
        try { workspaceName = trimExcerpt((JSON.parse(stage.snapshot_json) as { name?: string }).name, 140); } catch { /* ignore */ }
        const sourceConv = await checkMember(stage.run_conv_id);
        const pendingApproval = stage.status === "running" ? await visibleApproval(await this.findPendingApprovalInTransaction(conversationId, stage.bot_id, undefined, stage.started_at - 1000)) : undefined;
        const status: BotCommStatus = pendingApproval ? "needs_approval"
          : stage.status === "completed" ? "replied"
            : stage.status === "failed" ? "failed"
              : stage.status === "stopped" ? "cancelled"
                : stage.status === "running" ? "running"
                  : "queued";
        items.push({
          id: `bus:in:${stage.run_id}:${stage.id}`,
          kind: "agent_bus_stage",
          direction: "incoming",
          sourceHostId: ownHost.hostId,
          sourceHostName: ownHost.hostName.slice(0, 128),
          sourceBotId: stage.coordinator_id,
          sourceBotName: (botNames.get(stage.coordinator_id) ?? stage.coordinator_id).slice(0, 128),
          targetHostId: ownHost.hostId,
          targetHostName: ownHost.hostName.slice(0, 128),
          targetBotId: stage.bot_id,
          targetBotName: (botNames.get(stage.bot_id) ?? stage.bot_id).slice(0, 128),
          crossHost: false,
          status,
          ...(sourceConv ? { targetConversationId: stage.run_conv_id, targetConversationTitle: sourceConv.title.slice(0, 256) } : {}),
          canJumpToTarget: !!sourceConv,
          ...(trimExcerpt(stage.text, 280) ? { sentExcerpt: trimExcerpt(stage.text, 280) } : {}),
          ...(stage.error ? { replyExcerpt: trimExcerpt(stage.error, 400) } : {}),
          ...(pendingApproval ? { pendingApproval } : {}),
          ...(workspaceName ? { workspaceName } : {}),
          createdAt: stage.started_at,
          updatedAt: stage.finished_at ?? stage.started_at,
          ...(stage.finished_at ? { finishedAt: stage.finished_at } : {}),
        });
      }
      items.sort((a, b) => {
        const aAttn = a.status === "needs_approval" ? 2 : (a.status === "running" || a.status === "steered" || a.status === "queued") ? 1 : 0;
        const bAttn = b.status === "needs_approval" ? 2 : (b.status === "running" || b.status === "steered" || b.status === "queued") ? 1 : 0;
        if (aAttn !== bAttn) return bAttn - aAttn;
        return b.updatedAt - a.updatedAt;
      });
      // An item that does not fit the public shape is left out instead of failing the list.
      const bounded = items.flatMap(item => { const parsed = botCommItemSchema.safeParse(item); return parsed.success ? [parsed.data] : []; }).slice(0, BOT_COMMS_LIMIT);
      const needsApproval = bounded.filter(item => item.status === "needs_approval").length;
      const active = bounded.filter(item => item.status === "running" || item.status === "steered" || item.status === "queued" || item.status === "needs_approval").length;
      return conversationBotCommsSchema.parse({
        conversationId,
        items: bounded,
        summary: { total: bounded.length, active, needsApproval },
      });
    });
  }
}
