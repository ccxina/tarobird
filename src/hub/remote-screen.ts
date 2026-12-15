import { randomBytes, randomUUID, createHash, verify } from "node:crypto";
import os from "node:os";
import {
  SCREEN_FRAME_FRESH_MS, SCREEN_LEASE_MS, SCREEN_MAX_VIEWERS, SCREEN_MEDIA_BYTES_PER_MS, SCREEN_MEDIA_DIRECT_BYTES_PER_MS, SCREEN_TICKET_MS, SCREEN_SERVICE_ADAPTIVE_FEATURE, SCREEN_SERVICE_FLIGHT_FEATURE, SCREEN_SERVICE_PACE_FEATURE, SCREEN_SERVICE_QHD_FEATURE, SCREEN_SERVICE_QUALITY_FEATURE,
  screenConfigureSchema, screenConfigureText, screenDesktopSchema, screenOpenSchema, screenPolicySchema, screenViewerCommandSchema, screenStreamSchema,
  SCREEN_SERVICE_CURSOR_FEATURE, type ScreenPointer, type ScreenStream, type ScreenConfigure, type ScreenDesktop, type ScreenJoin, type ScreenPolicy, type ScreenServiceCommand, type ScreenSession, type ScreenStatus,
} from "../client-protocol/remote-screen.js";
import type { DeviceActionProof } from "../client-protocol/device-actions.js";
import { deviceProof, hashSecret, parsePublicKey, type AuthSession, type HubAuth } from "./auth.js";
import { HubError, type HubStore } from "./store.js";
import type { ScreenFrameHeader } from "../client-protocol/screen-wire.js";
import { screenQualityProfile, type ScreenQuality } from "../client-protocol/screen-quality.js";
import type { ScreenTcpRouteKind, ScreenUdpRelayFailure } from "../client-protocol/screen-metrics.js";

import { screenRtcAnswerText, screenRtcAudioDirection, screenRtcDirection, screenRtcHasAudio, screenRtcHasDataChannel, screenRtcHasRoute, screenRtcOfferText, screenRtcRequestSchema, SCREEN_RTC_AUDIO_FEATURE, SCREEN_RTC_FEATURE, SCREEN_RTC_H264_FEATURE, SCREEN_RTC_HANDOVER_FEATURE, SCREEN_RTC_HD_FEATURE, SCREEN_RTC_INPUT_FEATURE, SCREEN_RTC_PROBE_FEATURE, SCREEN_RTC_SEQUENCE_START,
  type ScreenRtcAnswer, type ScreenRtcAudioReason, type ScreenRtcAudioResult, type ScreenRtcFrame, type ScreenRtcIce, type ScreenRtcMode } from "../client-protocol/screen-rtc.js";
import type { ScreenUdpLease } from "../relay/tunnel.js";

const RTC_PREPARE_MS = 15_000, RTC_ANSWER_DEADLINE_MS = 10_000, ADAPTIVE_STREAM_COOLDOWN_MS = 1500, SCREEN_CONTROL_PENDING_MS = 5000, SCREEN_IDLE_FRAME_GRACE_MS = 400;

type RtcRelay = {
  endpoint: (routeId?: string) => { address: string; port: number } | undefined;
  lease: (routeId?: string) => Promise<ScreenUdpLease | undefined>;
  preferRelay?: (routeId: string) => boolean;
  failure?: (routeId?: string) => ScreenUdpRelayFailure;
};
type Rtc = {
  nonce: string; mode: ScreenRtcMode; readyAtMono: number; deadlineMono: number; offer?: string; hasAudio?: boolean; activeAtMono?: number; lastFrame: number; lastFrameGeneration?: number;
  approvedFrame?: { sequence: number; generation: number };
  relay?: ScreenUdpLease; targetIce?: ScreenRtcIce; finish?: (sdp?: string) => void;
};

const POLICY_KEY = "remote-screen:policy:v1", LAST_COMMAND_KEY = "remote-screen:command:v1";
const SLEEP_GAP_MS = 6000, FALLBACK_SLEEP_WALL_GAP_MS = 30_000;
const defaultBootClock = (): number | undefined => {
  try {
    const uptimeSec = os.uptime();
    return Number.isFinite(uptimeSec) ? uptimeSec * 1000 : undefined;
  } catch {
    return undefined;
  }
};
const secret = () => randomBytes(32).toString("base64url");
const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
export type ScreenControlSink = { send(value: unknown): boolean; close(reason: string): void };
/** What the asking client can read; from the request, never from the signed policy. */
export type ScreenViewerOptions = { windows?: boolean; linux?: boolean; localCursor?: boolean; udpStatus?: boolean; udpRelaySelection?: boolean; audio?: boolean; rtc?: boolean; rtcH264?: boolean; rtcInput?: boolean; rtcHandover?: boolean; rtcAudio?: boolean; rtcRelayFirst?: boolean; route?: ScreenTcpRouteKind; relayId?: string };
export type ScreenMediaSink = { send(bytes: Uint8Array): boolean; configure(stream: ScreenStream): boolean; close(reason: string): void };
type Lease = { id: string; expiresAt: number; deadlineMono: number; ready: boolean; sequence: number; heldKeys: Set<string>; heldButtons: Set<number>; challenge: { nonce: string; validUntil: number; validUntilMono: number; leaseUntilMono: number } };
type Frame = { rtc?: Rtc; key: boolean; captureMs: number; captureMono: number; confirmed: boolean; streamGeneration: number; pendingAck: boolean };
type Live = { value: ScreenSession; auth: AuthSession; publicKey: string; control?: ScreenControlSink; media?: ScreenMediaSink; frames: Map<number, Frame>; lastFrame: number; lastConfirmedFrame: number; lastKeyRequestMono: number; visible: boolean; started: boolean; direct: boolean; route: ScreenTcpRouteKind; mediaBytesPerMs: number; codecs: ("h264" | "vp8")[]; quality?: ScreenQuality; flight?: number; localCursor: boolean; adaptiveResolution: boolean; lastStreamChangeAtMono: number; streamGeneration: number; stream?: ScreenStream; awaitingKey: boolean; pendingControlMono?: number; lastCapture: number; createdAtMono: number; rateAtMono: number; rateBudget: number; rtcAllowed: boolean; rtcH264: boolean; rtcInput: boolean; rtcHandover: boolean; handoverUntilMono?: number; viewerRtcAudio: boolean; rtcAudio: boolean; audioEnabled: boolean; audioActive: boolean; audioSeq: number; lastAudioReason?: ScreenRtcAudioReason; audioFinish?: (result: ScreenRtcAudioResult) => void; relayId?: string; relayFailure?: ScreenUdpRelayFailure; rtc?: Rtc; rtcProbe?: Rtc; lease?: Lease };
type Ticket = { kind: "service" | "target-media" | "control" | "media"; id: string; expiresAt: number; epoch?: string };

/** Identity/policy stays in the Host. Frames and ephemeral input never enter
 * the message store, Bot queues, durable outbox or journal. */
export class HubRemoteScreen {
  private policy?: ScreenPolicy;
  private loading?: Promise<ScreenPolicy>;
  private desktop?: ScreenDesktop;
  private service?: ScreenControlSink;
  private serviceEpoch = "";
  private serviceSeenMono = 0;
  /** Optional protocol features the registered target advertised in its hello. */
  private serviceFeatures = new Set<string>();
  private sessions = new Map<string, Live>();
  private tickets = new Map<string, Ticket>();
  private requests = new Map<string, { body: string; join: ScreenJoin; platform?: ScreenDesktop["platform"] }>();
  private unlisten: () => void;
  private disposed = false;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly bootClock?: () => number | undefined;
  private clockWall: number; private clockMono: number; private clockBoot?: number;
  constructor(readonly store: HubStore, readonly auth: HubAuth, now?: () => number, monotonic?: () => number, private rtcRelay?: RtcRelay, private log: (line: string) => void = () => {}, bootClock?: () => number | undefined) {
    this.now = now ?? Date.now;
    this.monotonic = monotonic ?? (() => performance.now());
    // Use the OS sleep-inclusive uptime clock (kern.boottime on macOS,
    // CLOCK_BOOTTIME on Linux, GetTickCount64 on Windows) when running on the
    // real monotonic clock; tests injecting custom clocks may inject bootClock.
    this.bootClock = bootClock ?? (monotonic ? undefined : defaultBootClock);
    this.clockWall = this.now(); this.clockMono = this.monotonic(); this.clockBoot = this.bootClock?.();
    this.unlisten = auth.onRevoke(device => { for (const live of [...this.sessions.values()]) if (live.auth.deviceId === device) this.closeSession(live.value.id, "device_revoked"); });
  }
  private async readPolicy(): Promise<ScreenPolicy> {
    if (this.policy) return this.policy;
    this.loading ??= this.store.db.serial(async () => {
      const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [POLICY_KEY]);
      try { return this.policy = row ? screenPolicySchema.parse(JSON.parse(row.value)) : { revision: 0, enabled: false, grants: [] }; }
      catch { throw new HubError("screen_policy_invalid", 503); }
    }).finally(() => { this.loading = undefined; });
    return this.loading;
  }
  private async principal(session: AuthSession, local = false) {
    return this.store.db.serial(async () => {
      const device = await this.auth.validateSessionInTransaction(session);
      const canManage = (await this.auth.localDesktopControllersInTransaction()).has(device.id);
      if (local && !canManage) throw new HubError("local_controller_required", 403);
      return { device, canManage };
    });
  }
  /** A client from before Windows targets parses `desktop` strictly as a Mac
   * and would fail on the whole reply. So a Windows desktop is shown only to a
   * request that says it can read one (`viewer.windows`, from the query); to
   * any other it is the same as no desktop, which such a client can show. A
   * Mac desktop is returned to both, byte for byte as before.
   * Likewise, `udpStatus` and `policy.udpBoost` are returned only to clients
   * that opt in via `viewer.udpStatus` (`includeUdpStatus=1`). */
  async status(session: AuthSession, viewer: ScreenViewerOptions = {}): Promise<ScreenStatus> {
    await this.readPolicy(); const { device, canManage } = await this.principal(session), policy = this.policy!;
    const devices = canManage ? await this.store.db.serial(() => this.store.db.all<{ id: string; name: string; platform: string; publicKey: string }>("SELECT id,name,platform,public_key AS publicKey FROM devices WHERE revoked=0 ORDER BY created_at LIMIT 256")) : undefined;
    const permission = policy.grants.find(g => g.deviceId === device.id && g.publicKey === device.public_key)?.permission ?? "none";
    const visiblePolicy = canManage ? structuredClone(policy) : undefined;
    if (visiblePolicy && !viewer.udpStatus) delete visiblePolicy.udpBoost;
    if (visiblePolicy && !viewer.audio) delete visiblePolicy.allowAudio;
    const udpEnabled = policy.udpBoost === true;
    const targetAudioSupported = this.serviceFeatures.has(SCREEN_RTC_AUDIO_FEATURE);
    const canReadAudio = canManage || policy.enabled && permission !== "none";
    const activeAudioSessionIds = viewer.audio && canReadAudio
      ? [...this.sessions.values()].filter(s => (canManage || s.auth.deviceId === device.id) && s.audioActive).map(s => s.value.id)
      : [];
    const sessionAudioReasons: Record<string, ScreenRtcAudioReason> = {};
    if (viewer.audio && canReadAudio) {
      for (const s of this.sessions.values()) {
        if ((canManage || s.auth.deviceId === device.id) && s.lastAudioReason) {
          sessionAudioReasons[s.value.id] = s.lastAudioReason;
        }
      }
    }
    const visible = [...this.sessions.values()].filter(s => (canManage || s.auth.deviceId === device.id) && s.media);
    // The Hub can confirm media receipts but cannot inspect the selected pair.
    // Phase 1 clients opt into UDP settings only and parse the old route enum.
    const playing = viewer.rtc ? visible.find(s => s.rtc && this.rtcPlaying(s.rtc)) : undefined;
    const showSelection = canManage && viewer.udpRelaySelection && udpEnabled;
    const failed = showSelection && !playing
      ? visible.find(s => s.relayFailure === "ambiguous" || s.relayFailure === "explicit_unavailable")
        ?? visible.find(s => s.relayFailure)
      : undefined;
    const relaySelection = showSelection ? playing?.rtc?.relay?.selection?.mode ?? failed?.relayFailure : undefined;
    const route = (playing ?? failed ?? visible.find(s => s.auth.deviceId === device.id))?.route ?? viewer.route ?? "tcp_default";
    return { supported: true, enabled: policy.enabled, canManage, permission,
      ...(visiblePolicy ? { policy: visiblePolicy, devices } : {}),
      desktop: (canManage || policy.enabled && permission !== "none") && this.desktop && this.readableBy(viewer) ? structuredClone(this.desktop) : null,
      sessions: [...this.sessions.values()].filter(s => canManage || s.auth.deviceId === device.id).map(s => structuredClone(s.value)), serverTime: this.now(),
      ...(viewer.udpStatus ? {
        udpStatus: udpEnabled
          ? playing
            ? { enabled: true, state: "connected" as const, route: "udp_connected" as const, tcpRoute: route, ...(relaySelection ? { relaySelection } : {}) }
            : { enabled: true, state: "fallback_tcp" as const, route, reasonCode: !visible.length || this.serviceFeatures.has(SCREEN_RTC_FEATURE) && visible.some(s => s.rtcAllowed)
              ? "udp_transport_unavailable" as const : "peer_unsupported" as const, ...(relaySelection ? { relaySelection } : {}) }
          : { enabled: false, state: "disabled" as const, route, reasonCode: "disabled" as const },
      } : {}),
      ...(viewer.audio ? {
        audioStatus: canReadAudio
          ? {
              allowed: policy.allowAudio === true,
              targetSupported: targetAudioSupported,
              ...(activeAudioSessionIds.length ? { activeSessionIds: activeAudioSessionIds } : {}),
              ...(Object.keys(sessionAudioReasons).length ? { sessionReasons: sessionAudioReasons } : {}),
            }
          : { allowed: false, targetSupported: false },
      } : {}) };
  }
  async configure(session: AuthSession, raw: unknown, proof: DeviceActionProof, viewer: ScreenViewerOptions = {}): Promise<ScreenPolicy> {
    const command = screenConfigureSchema.parse(raw), digest = hashSecret(screenConfigureText(command));
    await this.readPolicy();
    const policy = await this.store.db.transaction(async () => {
      await this.auth.validateSessionInTransaction(session); await this.store.requireOwner(session.userId);
      if (!(await this.auth.localDesktopControllersInTransaction()).has(session.deviceId)) throw new HubError("local_controller_required", 403);
      const stored = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [POLICY_KEY]);
      const current = stored ? screenPolicySchema.parse(JSON.parse(stored.value)) : { revision: 0, enabled: false, grants: [] };
      const previous = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [LAST_COMMAND_KEY]);
      const receipt = previous ? JSON.parse(previous.value) : undefined;
      if (receipt?.deviceId === session.deviceId && receipt?.requestId === command.requestId) {
        if (receipt.digest !== digest) throw new HubError("screen_request_conflict", 409);
        return current;
      }
      await this.auth.consumeScreenGrant(session, digest, proof);
      if (command.expectedRevision !== current.revision) throw new HubError("screen_policy_changed", 409);
      const grants: ScreenPolicy["grants"] = [];
      for (const grant of command.grants) {
        const device = await this.store.db.get<{ public_key: string; revoked: number }>("SELECT public_key,revoked FROM devices WHERE id=?", [grant.deviceId]);
        if (!device || device.revoked || device.public_key !== grant.publicKey) {
          // App/CLI carry the current policy forward. Retire an unchanged stale
          // grant so unpairing cannot lock even Disable; never accept a new or
          // modified grant for an invalid identity, or transfer it to a new key.
          if (current.grants.some(saved => saved.deviceId === grant.deviceId && saved.publicKey === grant.publicKey && saved.permission === grant.permission)) continue;
          throw new HubError("screen_device_changed", 409);
        }
        grants.push(grant);
      }
      // Omit optional booleans when false/default so downgraded Hosts can still parse the stored policy strictly.
      const udpBoost = command.udpBoost !== undefined ? command.udpBoost : current.udpBoost === true;
      const allowAudio = command.allowAudio !== undefined ? command.allowAudio : current.allowAudio === true;
      const next = screenPolicySchema.parse({ revision: command.expectedRevision + 1, enabled: command.enabled, grants,
        ...(udpBoost ? { udpBoost: true } : {}),
        ...(allowAudio ? { allowAudio: true } : {}) });
      await this.store.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [POLICY_KEY, JSON.stringify(next)]);
      await this.store.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [LAST_COMMAND_KEY, JSON.stringify({ deviceId: session.deviceId, requestId: command.requestId, digest })]);
      return next;
    });
    if (!this.policy || policy.revision > this.policy.revision) this.policy = policy;
    if (!this.policy.udpBoost) for (const live of this.sessions.values()) { live.rtcAllowed = false; live.rtcAudio = false; this.closeRtc(live); }
    const targetSupportsAudio = this.serviceFeatures.has(SCREEN_RTC_AUDIO_FEATURE);
    for (const live of this.sessions.values()) {
      const nextRtcAudio = live.rtcAllowed && live.viewerRtcAudio && this.policy.allowAudio === true && targetSupportsAudio;
      if (!nextRtcAudio) {
        live.rtcAudio = false;
        this.stopAudio(live, "screen_audio_not_allowed");
      } else {
        live.rtcAudio = true;
        if (live.lastAudioReason === "screen_audio_not_allowed") live.lastAudioReason = undefined;
      }
    }
    const effective = this.policy;
    for (const live of [...this.sessions.values()]) {
      const grant = effective.grants.find(g => g.deviceId === live.auth.deviceId && g.publicKey === live.publicKey);
      if (!effective.enabled || !grant) this.closeSession(live.value.id, "screen_permission_revoked");
      else if (grant.permission !== "control" && live.value.controlAllowed) { live.value.controlAllowed = false; this.release(live, "screen_control_revoked"); this.notify(live); }
    }
    void this.store.audit("screen.policy", session.deviceId, { revision: policy.revision, enabled: policy.enabled, grants: policy.grants.length, ...(policy.allowAudio ? { allowAudio: true } : {}) });
    const result = structuredClone(policy);
    if (!viewer.udpStatus && command.udpBoost === undefined) delete result.udpBoost;
    if (!viewer.audio && command.allowAudio === undefined) delete result.allowAudio;
    return result;
  }
  /** Called exclusively by the authenticated local control socket, never HTTP. */
  serviceTicket(desktopId: string): { ticket: string; expiresAt: number } {
    if (this.disposed || !/^[A-Za-z0-9_-]{1,128}$/.test(desktopId)) throw new HubError("screen_service_unavailable", 503);
    if (this.service) throw new HubError("screen_desktop_busy", 409);
    return this.issueTicket("service", desktopId);
  }
  private issueTicket(kind: Ticket["kind"], target: string, epoch?: string) {
    this.pruneTickets();
    if (this.tickets.size >= 64) throw new HubError("screen_rate_limited", 429);
    const ticket = secret(), expiresAt = this.now() + SCREEN_TICKET_MS;
    this.tickets.set(hashSecret(ticket), { kind, id: target, expiresAt, epoch });
    return { ticket, expiresAt };
  }
  private takeTicket(raw: string, kind: Ticket["kind"]): Ticket {
    if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) throw new HubError("screen_ticket_invalid", 401);
    const key = hashSecret(raw), ticket = this.tickets.get(key); this.tickets.delete(key);
    if (!ticket || ticket.kind !== kind || ticket.expiresAt <= this.now() || this.disposed) throw new HubError("screen_ticket_invalid", 401);
    return ticket;
  }
  registerService(ticket: string, raw: unknown, sink: ScreenControlSink, features: readonly string[] = []): { epoch: string } {
    const desktop = screenDesktopSchema.parse(raw), claim = this.takeTicket(ticket, "service");
    if (claim.id !== desktop.desktopId || this.service) throw new HubError("screen_desktop_busy", 409);
    this.service = sink; this.serviceEpoch = id("desktop"); this.desktop = desktop; this.serviceSeenMono = this.monotonic();
    this.serviceFeatures = new Set(features.slice(0, 16));
    return { epoch: this.serviceEpoch };
  }
  serviceMedia(ticket: string): { epoch: string; sessionId: string; generation: string } {
    const claim = this.takeTicket(ticket, "target-media"), live = this.sessions.get(claim.id);
    if (!this.service || claim.epoch !== this.serviceEpoch || !live) throw new HubError("screen_service_unavailable", 503);
    return { epoch: this.serviceEpoch, sessionId: claim.id, generation: live.value.generation };
  }
  serviceStatus(epoch: string, raw: unknown): void {
    if (!this.service || epoch !== this.serviceEpoch) throw new HubError("screen_service_retired", 409);
    const next = screenDesktopSchema.parse(raw);
    if (next.desktopId !== this.desktop!.desktopId || next.instanceId !== this.desktop!.instanceId || next.loginSession !== this.desktop!.loginSession) {
      this.serviceLost(epoch, "screen_desktop_changed"); throw new HubError("screen_desktop_changed", 409);
    }
    this.desktop = next; this.serviceSeenMono = this.monotonic();
    for (const live of [...this.sessions.values()]) {
      const display = next.displays.find(d => d.id === live.value.display.id);
      if (next.locked || next.capture !== "granted") this.closeSession(live.value.id, next.locked ? "screen_locked" : "screen_capture_denied");
      else if (!display || JSON.stringify(display) !== JSON.stringify(live.value.display)) this.closeSession(live.value.id, "screen_geometry_changed");
      else if (!next.accessibility && live.lease) this.release(live, "screen_accessibility_denied");
    }
  }
  serviceLost(epoch: string, reason = "screen_service_offline"): void {
    if (epoch !== this.serviceEpoch) return;
    for (const live of [...this.sessions.values()]) this.closeSession(live.value.id, reason);
    const sink = this.service; this.service = undefined; this.desktop = undefined; this.serviceEpoch = ""; this.serviceFeatures = new Set();
    sink?.close(reason);
  }
  private readableBy(viewer: ScreenViewerOptions, platform = this.desktop?.platform): boolean {
    return platform === "macos" || platform === "windows" && viewer.windows === true || platform === "linux" && viewer.linux === true;
  }
  /** `viewer` as for `status`: a client that cannot read a Windows desktop
   * would drive it with Mac keys and shortcuts, so it is refused, not served. */
  async open(session: AuthSession, raw: unknown, viewer: ScreenViewerOptions & { rtcHd?: boolean } = {}): Promise<ScreenJoin> {
    const input = screenOpenSchema.parse(raw); await this.readPolicy(); const { device } = await this.principal(session);
    const grant = this.policy!.grants.find(g => g.deviceId === device.id && g.publicKey === device.public_key);
    if (!this.policy!.enabled || !grant) throw new HubError("screen_not_authorized", 403);
    const requestKey = `${session.deviceId}:${input.requestId}`, body = JSON.stringify(input), previous = this.requests.get(requestKey);
    if (previous) {
      if (previous.body !== body) throw new HubError("screen_request_conflict", 409);
      const live = this.sessions.get(previous.join.session.id);
      if (!live) throw new HubError("screen_session_closed", 410);
      const join = structuredClone(previous.join);
      // A policy change can retire UDP or audio on the live session after the
      // receipt was saved. An idempotent retry keeps its session, not that old opt-in.
      if (!live.rtcAllowed) { delete join.rtc; delete join.rtcInput; delete join.rtcHandover; delete join.rtcAudio; }
      if (join.rtc && (!viewer.rtc || (screenQualityProfile(join.quality).h264Only && !viewer.rtcHd))) throw new HubError("screen_request_conflict", 409);
      if (live.localCursor && !viewer.localCursor) throw new HubError("screen_request_conflict", 409);
      if (!this.readableBy(viewer, previous.platform ?? this.desktop?.platform)) throw new HubError("screen_client_update_required", 409);
      if (!join.rtc || !viewer.rtcRelayFirst) delete join.rtcRelayFirst;
      if (!join.rtc || !viewer.rtcInput || !live.rtcInput) delete join.rtcInput;
      if (!join.rtc || !viewer.rtcHandover || !live.rtcHandover) delete join.rtcHandover;
      if (!join.rtc || !viewer.rtcAudio || !live.rtcAudio) delete join.rtcAudio;
      return join;
    }
    if (!this.service || !this.desktop || this.desktop.desktopId !== input.desktopId) throw new HubError("screen_service_offline", 503);
    if (!this.readableBy(viewer)) throw new HubError("screen_client_update_required", 409);
    if (this.desktop.locked) throw new HubError("screen_locked", 409);
    if (this.desktop.capture !== "granted") throw new HubError("screen_capture_denied", 409);
    const display = this.desktop.displays.find(d => d.id === input.displayId && d.revision === input.displayRevision);
    if (!display) throw new HubError("screen_geometry_changed", 409);
    // An explicit quality the target cannot honour is refused, never ignored:
    // the viewer would otherwise label a default-quality picture as requested.
    // A size only H.264 can carry needs a viewer that decodes H.264.
    if (input.quality === "qhd" && !this.serviceFeatures.has(SCREEN_SERVICE_QHD_FEATURE)) throw new HubError("screen_quality_qhd_unsupported", 409);
    if (input.quality !== undefined && (!this.serviceFeatures.has(SCREEN_SERVICE_QUALITY_FEATURE) || screenQualityProfile(input.quality).h264Only && !input.codecs.includes("h264"))) throw new HubError("screen_quality_unsupported", 409);
    if (this.sessions.size >= SCREEN_MAX_VIEWERS) throw new HubError("screen_viewers_full", 409);
    const value: ScreenSession = { id: id("screen"), desktopId: input.desktopId, generation: id("generation"), display: structuredClone(display),
      deviceId: device.id, deviceName: device.name, controlAllowed: grant.permission === "control", state: "connecting", createdAt: this.now() };
    const targetSupportsRtcH264 = this.serviceFeatures.has(SCREEN_RTC_H264_FEATURE);
    const rtcAllowed = viewer.rtc === true && this.policy!.udpBoost === true && this.serviceFeatures.has(SCREEN_RTC_FEATURE)
      && (screenQualityProfile(input.quality).h264Only
        ? viewer.rtcHd === true && this.serviceFeatures.has(SCREEN_RTC_HD_FEATURE)
        : input.codecs.includes("vp8") || (targetSupportsRtcH264 && input.codecs.includes("h264")));
    const rtcH264 = rtcAllowed && viewer.rtcH264 === true && targetSupportsRtcH264;
    const rtcInput = rtcAllowed && viewer.rtcInput === true && this.serviceFeatures.has(SCREEN_RTC_INPUT_FEATURE);
    const rtcHandover = rtcAllowed && viewer.rtcHandover === true && this.serviceFeatures.has(SCREEN_RTC_HANDOVER_FEATURE);
    const viewerRtcAudio = viewer.rtcAudio === true;
    const rtcAudio = rtcAllowed && viewerRtcAudio && this.policy!.allowAudio === true && this.serviceFeatures.has(SCREEN_RTC_AUDIO_FEATURE);
    const localCursor = value.controlAllowed && viewer.localCursor === true && this.serviceFeatures.has(SCREEN_SERVICE_CURSOR_FEATURE);
    const join: ScreenJoin = { ...(localCursor ? { localCursor: true } : {}), session: value, controlTicket: this.issueTicket("control", value.id).ticket, mediaTicket: this.issueTicket("media", value.id).ticket, expiresAt: this.now() + SCREEN_TICKET_MS, serverTime: this.now(),
      ...(input.quality !== undefined ? { quality: input.quality } : {}), ...(rtcAllowed ? { rtc: true } : {}),
      ...(rtcAllowed && viewer.rtcRelayFirst && viewer.relayId && this.rtcRelay?.preferRelay?.(viewer.relayId) ? { rtcRelayFirst: true } : {}),
      ...(rtcInput ? { rtcInput: true } : {}),
      ...(rtcHandover ? { rtcHandover: true } : {}),
      ...(rtcAudio ? { rtcAudio: true } : {}) };
    const adaptiveResolution = input.adaptiveResolution === true && this.serviceFeatures.has(SCREEN_SERVICE_ADAPTIVE_FEATURE);
    const mono = this.monotonic();
    this.sessions.set(value.id, { value, auth: session, publicKey: device.public_key, frames: new Map(), lastFrame: 0, lastConfirmedFrame: 0, lastKeyRequestMono: -Infinity, visible: true, started: false, direct: false, route: viewer.route ?? "tcp_default", mediaBytesPerMs: SCREEN_MEDIA_BYTES_PER_MS, codecs: input.codecs, quality: input.quality, flight: input.flight, localCursor, adaptiveResolution, lastStreamChangeAtMono: -Infinity, streamGeneration: 1, awaitingKey: true, lastCapture: 0, createdAtMono: mono, rateAtMono: mono, rateBudget: 180, rtcAllowed, rtcH264, rtcInput, rtcHandover, viewerRtcAudio, rtcAudio, audioEnabled: false, audioActive: false, audioSeq: 0 });
    if (this.requests.size >= 128) this.requests.delete(this.requests.keys().next().value!);
    this.requests.set(requestKey, { body, join: structuredClone(join), platform: this.desktop.platform });
    void this.store.audit("screen.connected", session.deviceId, { sessionId: value.id, desktopId: value.desktopId, displayId: display.id, ...(input.quality !== undefined ? { quality: input.quality } : {}) });
    return structuredClone(join);
  }
  /** `origin.direct`: this socket came straight from a local-network address. Only the media socket's origin matters. */
  async attachViewer(ticket: string, kind: "control" | "media", sink: ScreenControlSink | ScreenMediaSink, origin: { direct?: boolean; route?: ScreenTcpRouteKind; relayId?: string } = {}): Promise<string> {
    const claim = this.takeTicket(ticket, kind), live = this.sessions.get(claim.id);
    if (!live) throw new HubError("screen_session_closed", 410);
    await this.auth.validateSession(live.auth);
    if (this.sessions.get(claim.id) !== live) throw new HubError("screen_session_closed", 410);
    if (kind === "control") { if (live.control) throw new HubError("screen_channel_busy", 409); live.control = sink as ScreenControlSink; }
    else { if (live.media) throw new HubError("screen_channel_busy", 409); live.media = sink as ScreenMediaSink; live.relayId = origin.relayId; live.direct = origin.direct === true; live.route = origin.route ?? (origin.direct ? "tcp_lan_direct" : live.route); }
    this.startVisible(live);
    this.notify(live); return claim.id;
  }
  /** The same device, authenticated session, approved screen and capture epoch
   * own all signaling. A newer attempt invalidates the older SDP and grant. */
  async rtcRequest(session: AuthSession, raw: unknown) {
    const request = screenRtcRequestSchema.parse(raw);
    const live = this.sessions.get(request.sessionId);
    const device = await this.auth.validateSession(session);
    if (!live || live.auth.deviceId !== session.deviceId || live.publicKey !== device.public_key || live.value.generation !== request.generation) {
      throw new HubError("screen_rtc_not_authorized", 403);
    }
    const sessionId = live.value.id;
    if (this.sessions.get(sessionId) !== live) throw new HubError("screen_session_closed", 410);
    if (request.type === "audio") {
      const targetSupported = this.serviceFeatures.has(SCREEN_RTC_AUDIO_FEATURE);
      const allowed = this.policy?.allowAudio === true && targetSupported;
      if (!request.enabled) {
        live.lastAudioReason = undefined;
        this.stopAudio(live);
        return { allowed, active: false };
      }
      if (!targetSupported) return { allowed: false, active: false, reason: "screen_audio_unsupported" as const };
      if (!this.policy?.allowAudio) return { allowed: false, active: false, reason: "screen_audio_not_allowed" as const };
      if (!live.visible || !live.started || !live.rtcAllowed || !this.policy?.udpBoost || !live.rtc || live.rtc.activeAtMono === undefined || !live.rtc.hasAudio) {
        return { allowed: true, active: false, reason: "screen_audio_udp_required" as const };
      }
      live.audioEnabled = true;
      live.lastAudioReason = undefined;
      const seq = ++live.audioSeq;
      return await new Promise<ScreenRtcAudioResult>(resolve => {
        const previous = live.audioFinish;
        if (previous) previous({ allowed, active: false });
        const finish = (outcome: ScreenRtcAudioResult) => {
          clearTimeout(timer);
          if (live.audioFinish === finish) live.audioFinish = undefined;
          resolve(outcome);
        };
        const timer = setTimeout(() => {
          if (live.audioFinish === finish) {
            live.audioEnabled = false; live.audioActive = false;
            live.lastAudioReason = "screen_audio_capture_failed";
            this.toService({ type: "audio", sessionId, enabled: false, seq: ++live.audioSeq });
            finish({ allowed: this.policy?.allowAudio === true && this.serviceFeatures.has(SCREEN_RTC_AUDIO_FEATURE), active: false, reason: "screen_audio_capture_failed" });
          }
        }, 5000);
        timer.unref();
        live.audioFinish = finish;
        if (!this.toService({ type: "audio", sessionId, enabled: true, seq })) {
          live.audioEnabled = false; live.audioActive = false;
          live.lastAudioReason = "screen_audio_capture_failed";
          finish({ allowed: false, active: false, reason: "screen_audio_capture_failed" });
        }
      });
    }
    if (!live.rtcAllowed || !this.policy?.udpBoost || !live.visible || !live.started) throw new HubError("screen_rtc_not_authorized", 403);
    if (this.sessions.get(sessionId) !== live || !live.visible || !this.policy?.udpBoost) throw new HubError("screen_session_closed", 410);
    if (request.type === "prepare") {
      // Allow one non-disruptive background direct probe while an active relay
      // stream continues, only when the target supports concurrent probing and
      // no control lease is held or pending.
      const isDirectProbe = !!live.rtc
        && live.rtc.activeAtMono !== undefined
        && live.rtc.mode === "relay"
        && request.mode !== "relay"
        && this.serviceFeatures.has(SCREEN_RTC_PROBE_FEATURE)
        && !live.lease && !live.pendingControlMono;
      if (isDirectProbe) {
        const mono = this.monotonic();
        if (live.rtcProbe && mono - live.rtcProbe.readyAtMono < 500) throw new HubError("screen_rtc_busy", 409);
        this.closeRtcProbe(live);
        const probe: Rtc = { mode: request.mode, nonce: secret(), readyAtMono: mono, deadlineMono: mono + RTC_PREPARE_MS, lastFrame: 0 };
        live.rtcProbe = probe;
        let ice: ScreenRtcIce | undefined;
        if (request.mode === "p2p") {
          probe.targetIce = ice = this.rtcRelay?.endpoint(live.relayId);
          if (!ice) { this.closeRtcProbe(live); throw new HubError("screen_rtc_relay_unavailable", 503); }
        }
        return { nonce: probe.nonce, mode: probe.mode, ice };
      }
      const mono = this.monotonic();
      if (live.rtc && (live.rtc.activeAtMono !== undefined || mono - live.rtc.readyAtMono < 500)) throw new HubError("screen_rtc_busy", 409);
      this.closeRtc(live);
      const rtc: Rtc = { mode: request.mode, nonce: secret(), readyAtMono: mono, deadlineMono: mono + RTC_PREPARE_MS, lastFrame: 0 };
      live.rtc = rtc;
      let ice: ScreenRtcIce | undefined;
      if (request.mode === "relay") {
        const relay = await this.rtcRelay?.lease(live.relayId);
        if (live.rtc !== rtc || this.sessions.get(sessionId) !== live) { relay?.close(); throw new HubError("screen_session_closed", 410); }
        if (!relay) {
          live.relayFailure = this.rtcRelay?.failure?.(live.relayId) ?? "unavailable";
          this.closeRtc(live); throw new HubError("screen_rtc_relay_unavailable", 503);
        }
        live.relayFailure = undefined;
        rtc.relay = relay;
        if (relay.selection) void this.store.audit("screen.udp.relay_lease", session.deviceId, { sessionId, ...relay.selection });
        const { address, port } = relay;
        ice = { address, port, ...relay.viewer };
        rtc.targetIce = { address, port, ...relay.sender };
      } else if (request.mode === "p2p") {
        rtc.targetIce = ice = this.rtcRelay?.endpoint(live.relayId);
        if (!ice) { this.closeRtc(live); throw new HubError("screen_rtc_relay_unavailable", 503); }
      }
      return { nonce: rtc.nonce, mode: rtc.mode, ice };
    }
    const rtc = this.findRtc(live, request.nonce);
    if (!rtc) throw new HubError("screen_rtc_attempt_changed", 409);
    const isProbe = rtc === live.rtcProbe;
    if (request.type === "close") {
      if (isProbe) this.closeRtcProbe(live); else this.closeRtc(live);
      return { ok: true };
    }
    const offerHasAudio = screenRtcHasAudio(request.sdp);
    if (rtc.offer || rtc.deadlineMono <= this.monotonic() || !screenRtcDirection(request.sdp, "recvonly") || !screenRtcHasRoute(request.sdp, rtc.mode, rtc.targetIce)
      || (!live.rtcInput && screenRtcHasDataChannel(request.sdp))
      || (!live.rtcAudio && offerHasAudio)
      || (offerHasAudio && !screenRtcAudioDirection(request.sdp, ["recvonly"]))) throw new HubError("screen_rtc_description_invalid", 409);
    const proof = screenRtcOfferText({ ...request, deviceId: live.auth.deviceId, mode: rtc.mode });
    const digest = createHash("sha256").update(proof).digest("base64url");
    if (!verify(null, deviceProof(live.auth.deviceId, rtc.nonce, digest), parsePublicKey(live.publicKey), Buffer.from(request.signature, "base64"))) throw new HubError("screen_rtc_proof_invalid", 403);
    rtc.offer = request.sdp;
    rtc.hasAudio = offerHasAudio;
    const sdp = await new Promise<string | undefined>(resolve => {
      const finish = (answer?: string) => { clearTimeout(timer); rtc.finish = undefined; resolve(answer); };
      const timer = setTimeout(() => finish(), 7000);
      timer.unref();
      rtc.finish = finish;
      if (!this.toService({ type: "rtc-offer", sessionId, nonce: rtc.nonce, sdp: request.sdp, mode: rtc.mode, ...(rtc.targetIce ? { ice: rtc.targetIce } : {}), ...(live.rtcAudio && offerHasAudio ? { audioAllowed: true } : {}) })) finish();
    });
    if (!sdp || (isProbe ? live.rtcProbe !== rtc : live.rtc !== rtc) || this.sessions.get(sessionId) !== live) {
      if (isProbe && live.rtcProbe === rtc) this.closeRtcProbe(live);
      else if (!isProbe && live.rtc === rtc) this.closeRtc(live);
      throw new HubError("screen_rtc_answer_unavailable", 409);
    }
    const answer: ScreenRtcAnswer = { sdp, signature: this.auth.signScreenRtcAnswer(screenRtcAnswerText({
      ...request, offer: request.sdp, sdp, desktopId: live.value.desktopId, deviceId: live.auth.deviceId, mode: rtc.mode,
    })) };
    rtc.deadlineMono = this.monotonic() + RTC_ANSWER_DEADLINE_MS;
    return answer;
  }

  private findRtc(live: Live, nonce: string): Rtc | undefined {
    if (live.rtc?.nonce === nonce) return live.rtc;
    if (live.rtcProbe?.nonce === nonce) return live.rtcProbe;
    return undefined;
  }

  rtcAnswer(epoch: string, sessionId: string, nonce: string, sdp?: string): void {
    const live = this.sessions.get(sessionId), rtc = live ? this.findRtc(live, nonce) : undefined;
    if (epoch !== this.serviceEpoch || !live || !rtc) return;
    const answerHasAudio = sdp ? screenRtcHasAudio(sdp) : false;
    const audioValid = !answerHasAudio || (live.rtcAudio && rtc.hasAudio === true && screenRtcAudioDirection(sdp!, ["sendonly", "inactive"]));
    if (rtc.finish) rtc.finish(sdp && screenRtcDirection(sdp, "sendonly") && screenRtcHasRoute(sdp, rtc.mode, rtc.targetIce) && (live.rtcInput || !screenRtcHasDataChannel(sdp)) && audioValid ? sdp : undefined);
    else if (!sdp) {
      if (rtc === live.rtcProbe) this.closeRtcProbe(live);
      else this.closeRtc(live);
    }
  }

  serviceAudioState(epoch: string, sessionId: string, active: boolean, reason?: ScreenRtcAudioReason, seq?: number): void {
    const live = this.sessions.get(sessionId);
    if (epoch !== this.serviceEpoch || !live) return;
    if (seq !== undefined && seq < live.audioSeq) return;
    const targetSupported = this.serviceFeatures.has(SCREEN_RTC_AUDIO_FEATURE);
    const allowed = this.policy?.allowAudio === true && targetSupported;
    if (active && (!live.audioEnabled || !live.rtcAudio || !allowed || !live.visible || !live.rtc || live.rtc.activeAtMono === undefined)) {
      this.stopAudio(live, "screen_audio_not_allowed");
      return;
    }
    live.audioActive = active;
    if (active) {
      live.lastAudioReason = undefined;
    } else {
      live.audioEnabled = false;
      if (reason) live.lastAudioReason = reason;
    }
    const finish = live.audioFinish;
    live.audioFinish = undefined;
    finish?.({ allowed, active, ...(reason && !active ? { reason } : {}) });
  }

  private stopAudio(live: Live, reason?: ScreenRtcAudioReason, closing = false): void {
    const wasWanted = live.audioEnabled || live.audioActive;
    const hadFinish = !!live.audioFinish;
    const seq = ++live.audioSeq;
    live.audioEnabled = false;
    live.audioActive = false;
    if (reason && (wasWanted || hadFinish)) live.lastAudioReason = reason;
    const finish = live.audioFinish;
    live.audioFinish = undefined;
    finish?.({ allowed: this.policy?.allowAudio === true && this.serviceFeatures.has(SCREEN_RTC_AUDIO_FEATURE), active: false, ...(reason ? { reason } : {}) });
    if (!closing && wasWanted && this.serviceFeatures.has(SCREEN_RTC_AUDIO_FEATURE)) {
      this.toService({ type: "audio", sessionId: live.value.id, enabled: false, seq });
    }
  }

  rtcFrame(epoch: string, frame: ScreenRtcFrame): void {
    const live = this.sessions.get(frame.sessionId), rtc = live ? this.findRtc(live, frame.nonce) : undefined;
    const now = this.now(), mono = this.monotonic();
    if (epoch !== this.serviceEpoch || !live?.visible || !rtc?.offer || frame.nonce !== rtc.nonce
      || frame.streamGeneration !== live.streamGeneration || frame.captureMs > now + 250 || now - frame.captureMs > SCREEN_FRAME_FRESH_MS
      || frame.frameSequence <= rtc.lastFrame) return;
    rtc.lastFrame = frame.frameSequence;
    const captureMono = mono - Math.max(0, Math.min(SCREEN_FRAME_FRESH_MS, now - frame.captureMs));
    rtc.lastFrameGeneration = live.streamGeneration;
    live.frames.set(frame.frameSequence, { rtc, key: false, captureMs: frame.captureMs, captureMono, confirmed: false, pendingAck: false, streamGeneration: live.streamGeneration });
    this.pruneFrames(live);
    const forwarded = live.rtcH264
      ? { ...frame, generation: live.value.generation }
      : { type: frame.type, sessionId: frame.sessionId, nonce: frame.nonce, streamGeneration: frame.streamGeneration, frameSequence: frame.frameSequence, rtpTimestamp: frame.rtpTimestamp, captureMs: frame.captureMs, generation: live.value.generation };
    if (!live.control?.send(forwarded)) this.closeSession(live.value.id, "screen_control_backpressure");
  }

  private rtcPlaying(rtc: Rtc): boolean {
    if (rtc.activeAtMono === undefined) return false;
    return rtc.relay?.isAlive ? rtc.relay.isAlive() : true;
  }

  private closeRtcProbe(live: Live, closing = false): void {
    const probe = live.rtcProbe;
    if (!probe) return;
    live.rtcProbe = undefined;
    probe.relay?.close(); probe.finish?.();
    for (const [sequence, frame] of live.frames) if (frame.rtc === probe) live.frames.delete(sequence);
    if (closing) return;
    this.toService({ type: "rtc-close", sessionId: live.value.id, nonce: probe.nonce });
  }

  private closeRtc(live: Live, closing = false): void {
    this.closeRtcProbe(live, closing);
    this.stopAudio(live, closing ? undefined : "screen_audio_udp_required", closing);
    const rtc = live.rtc;
    if (!rtc) return;
    live.rtc = undefined;
    rtc.relay?.close(); rtc.finish?.();
    for (const [sequence, frame] of live.frames) if (frame.rtc === rtc) live.frames.delete(sequence);
    if (closing) return;
    this.toService({ type: "rtc-close", sessionId: live.value.id, nonce: rtc.nonce });
    // A forwarded RTP stamp in the current generation (or any already-activated
    // UDP attempt whose TCP capture was retired) can require a fresh TCP stream
    // generation. Closing a stale unactivated attempt whose last frame belonged
    // to an already-superseded generation must NOT reset the new generation or
    // wipe out a pending control request.
    if (rtc.lastFrame > 0 && (rtc.activeAtMono !== undefined || rtc.lastFrameGeneration === live.streamGeneration)) {
      // A current-generation stamp can race the first control handshake.
      // Reset the decoder but retain a live request and its original deadline.
      const now = this.monotonic();
      const inFlight = (live.pendingControlMono ?? 0) > now || (live.lease?.deadlineMono ?? 0) > now;
      if (live.rtcHandover && live.visible && inFlight) this.resetStreamForHandover(live);
      else this.resetStream(live);
      if (!this.sessions.has(live.value.id)) return;
      if (!this.toService({ type: "reset", sessionId: live.value.id, streamGeneration: live.streamGeneration })) this.closeSession(live.value.id, "screen_service_offline");
      this.notify(live);
    }
  }

  private pruneFrames(live: Live): void {
    const mono = this.monotonic();
    for (const [seq, frame] of live.frames) {
      // Retain confirmation across the idle lease grace while its successor is in flight.
      // Input admission and held-key expiry still enforce the strict freshness deadline.
      const retention = SCREEN_FRAME_FRESH_MS + (frame.confirmed ? SCREEN_IDLE_FRAME_GRACE_MS : 0);
      if (mono - frame.captureMono > retention || live.frames.size > 480) live.frames.delete(seq);
    }
  }

  /** This session's viewer named a capacity and the registered target understands it. */
  private wide(live: Live): boolean { return live.flight !== undefined && this.serviceFeatures.has(SCREEN_SERVICE_FLIGHT_FEATURE); }
  /** The byte budget this session's target is held to (fixed when the session started). */
  mediaBytesPerMs(sessionId: string): number { return this.sessions.get(sessionId)?.mediaBytesPerMs ?? SCREEN_MEDIA_BYTES_PER_MS; }
  private startVisible(live: Live): void {
    if (live.control && live.media && live.visible && !live.started) {
      live.started = true;
      // A session opened with a quality is bound to a target that advertised it.
      if (live.quality === "qhd" && !this.serviceFeatures.has(SCREEN_SERVICE_QHD_FEATURE)) { this.closeSession(live.value.id, "screen_quality_qhd_unsupported"); throw new HubError("screen_quality_qhd_unsupported", 409); }
      if (live.quality !== undefined && !this.serviceFeatures.has(SCREEN_SERVICE_QUALITY_FEATURE)) { this.closeSession(live.value.id, "screen_quality_unsupported"); throw new HubError("screen_quality_unsupported", 409); }
      const mediaTicket = this.issueTicket("target-media", live.value.id, this.serviceEpoch).ticket;
      // A viewer served straight to the local network gets the larger byte budget, when the target can be told.
      live.mediaBytesPerMs = live.direct && this.serviceFeatures.has(SCREEN_SERVICE_PACE_FEATURE) ? SCREEN_MEDIA_DIRECT_BYTES_PER_MS : SCREEN_MEDIA_BYTES_PER_MS;
      if (!this.toService({ type: "start", session: structuredClone(live.value), mediaTicket, streamGeneration: live.streamGeneration, codecs: live.codecs, ...(live.quality !== undefined ? { quality: live.quality } : {}),
        ...(live.mediaBytesPerMs !== SCREEN_MEDIA_BYTES_PER_MS ? { mediaBytesPerMs: live.mediaBytesPerMs } : {}),
        // The viewer's capacity, when it named one and the target can use it.
        ...(this.wide(live) ? { flight: live.flight } : {}),
        ...(live.localCursor ? { localCursor: true } : {}),
        ...(live.adaptiveResolution ? { adaptiveResolution: true } : {}) })) { this.closeSession(live.value.id, "screen_service_offline"); throw new HubError("screen_service_offline", 503); }
    }
  }
  private toService(command: ScreenServiceCommand): boolean { return this.service?.send(command) ?? false; }
  private notify(live: Live): void {
    const now = this.now(), mono = this.monotonic();
    if (live.control && !live.control.send({
      type: "state",
      session: live.value,
      serverTime: now,
      controlPending: !!(live.pendingControlMono || (live.lease && !live.lease.ready)),
      streamGeneration: live.streamGeneration,
      lease: live.lease?.ready
        ? {
            id: live.lease.id,
            expiresAt: now + Math.max(0, Math.round(live.lease.deadlineMono - mono)),
            challenge: live.lease.challenge.nonce,
            challengeExpiresAt: now + Math.max(0, Math.round(live.lease.challenge.validUntilMono - mono)),
          }
        : undefined,
    })) this.closeSession(live.value.id, "screen_control_backpressure");
  }
  private fresh(live: Live, sequence: number): boolean { const frame = live.frames.get(sequence); return !!frame?.confirmed && (!frame.rtc || frame.rtc === live.rtc) && this.monotonic() - frame.captureMono <= SCREEN_FRAME_FRESH_MS && frame.streamGeneration === live.streamGeneration; }
  private latestFreshFrameSequence(live: Live): number | undefined {
    let latest: number | undefined;
    const mono = this.monotonic();
    for (const [seq, frame] of live.frames) {
      if (frame.confirmed && (!frame.rtc || frame.rtc === live.rtc) && frame.streamGeneration === live.streamGeneration && mono - frame.captureMono <= SCREEN_FRAME_FRESH_MS) {
        if (latest === undefined || seq > latest) latest = seq;
      }
    }
    return latest;
  }
  private resetStream(live: Live): void {
    this.release(live, "screen_stream_changed");
    if (live.streamGeneration >= 0xffffffff) { this.closeSession(live.value.id, "screen_generation_exhausted"); return; }
    live.streamGeneration++; live.stream = undefined; live.awaitingKey = true; live.lastStreamChangeAtMono = -Infinity; live.frames.clear(); live.lastConfirmedFrame = 0; live.handoverUntilMono = undefined;
    live.value.state = live.visible ? "connecting" : "paused";
  }
  /** Restarts TCP capture after a UDP fallback while preserving an active control
   * lease across the transport handover (held keys/buttons are cleared as the
   * input fence and the target lifts them on rtc-close/reset). */
  private resetStreamForHandover(live: Live): void {
    live.lease?.heldKeys.clear();
    live.lease?.heldButtons.clear();
    if (live.streamGeneration >= 0xffffffff) { this.closeSession(live.value.id, "screen_generation_exhausted"); return; }
    live.streamGeneration++; live.stream = undefined; live.awaitingKey = true; live.lastStreamChangeAtMono = -Infinity; live.frames.clear(); live.lastConfirmedFrame = 0;
    live.handoverUntilMono = this.monotonic() + SCREEN_FRAME_FRESH_MS;
    live.value.state = live.lease?.ready && live.visible ? "controlling" : live.visible ? "connecting" : "paused";
  }
  /** Config and frames share one ordered socket. Old generations are retired in
   * their entirety; no decoder is allowed to resume an old reference chain.
   * Opted-in adaptive TCP sessions may update encoded resolution within the
   * same generation (rate-limited, same codec, within profile/aspect caps) and
   * must immediately emit a fresh keyframe at the new size. */
  stream(epoch: string, sessionId: string, generation: string, raw: unknown): boolean {
    const live = this.sessions.get(sessionId), stream = screenStreamSchema.parse(raw);
    if (epoch !== this.serviceEpoch || !live?.started || live.value.generation !== generation) return false;
    if (stream.streamGeneration < live.streamGeneration) return true;
    // The session's quality bounds what the target may send: a legacy or
    // balanced session never exceeds the pre-quality 1920 / 1920×1080 contract
    // (older viewers refuse more), and a target cannot exceed what was asked.
    const d = live.value.display, cap = screenQualityProfile(live.quality), mono = this.monotonic();
    const sameGenAdaptive = !!live.stream && live.adaptiveResolution
      && stream.codec === live.stream.codec
      && (stream.width !== live.stream.width || stream.height !== live.stream.height)
      && mono - live.lastStreamChangeAtMono >= ADAPTIVE_STREAM_COOLDOWN_MS;
    if (!live.visible || stream.streamGeneration !== live.streamGeneration || stream.geometryRevision !== d.revision || (live.stream && !sameGenAdaptive) || !live.codecs.includes(stream.codec)
      || Math.abs(stream.width / stream.height - d.width / d.height) > .02
      || Math.max(stream.width, stream.height) > cap.longEdge || stream.width * stream.height > cap.area || cap.h264Only && stream.codec !== "h264") {
      this.closeSession(sessionId, "screen_stream_invalid"); return false;
    }
    live.stream = stream;
    live.awaitingKey = true;
    live.lastStreamChangeAtMono = mono;
    if (!live.media?.configure(stream)) { this.closeSession(sessionId, "screen_congested"); return false; }
    return true;
  }
  /** Only call after validating the binary frame header. Never persist bytes. */
  frame(epoch: string, sessionId: string, generation: string, header: ScreenFrameHeader, bytes: Uint8Array): boolean {
    const live = this.sessions.get(sessionId);
    if (!this.service || epoch !== this.serviceEpoch || !live?.started || live.value.generation !== generation) return false;
    if (header.streamGeneration < live.streamGeneration) return true; // Entire retired generation, including its decoder, was discarded.
    const stream = live.stream;
    if (live.rtc?.activeAtMono !== undefined) return true;
    const now = this.now(), mono = this.monotonic();
    const wallDelta = now - this.clockWall, monoDelta = mono - this.clockMono, wallShift = wallDelta - monoDelta;
    if (monoDelta <= SLEEP_GAP_MS && wallShift < -50) {
      this.clockWall = now; this.clockMono = mono;
      if (Math.abs(wallShift) > 1000) this.log(`screen_clock_adjusted deltaMs=${Math.round(wallShift)}`);
      for (const session of [...this.sessions.values()]) {
        session.lastCapture = 0;
        this.notify(session);
      }
      if (!this.sessions.has(sessionId)) return false;
    }
    if (!live.visible || !stream || header.sequence >= SCREEN_RTC_SEQUENCE_START || header.sequence <= live.lastFrame || header.geometryRevision !== live.value.display.revision || header.captureMs > now + 250
      || header.captureMs < live.lastCapture || now - header.captureMs > SCREEN_FRAME_FRESH_MS || header.streamGeneration !== live.streamGeneration
      || live.awaitingKey && !header.key || header.codec !== stream.codec || header.width !== stream.width || header.height !== stream.height) {
      this.closeSession(sessionId, "screen_frame_invalid_or_stale"); return false;
    }
    live.awaitingKey = false; live.lastFrame = header.sequence; live.lastCapture = header.captureMs;
    if (!live.media?.send(bytes)) { this.closeSession(sessionId, "screen_congested"); return false; }
    const captureMono = mono - Math.max(0, Math.min(SCREEN_FRAME_FRESH_MS, now - header.captureMs));
    live.frames.set(header.sequence, { key: header.key, captureMs: header.captureMs, captureMono, streamGeneration: header.streamGeneration, confirmed: false, pendingAck: false });
    this.pruneFrames(live);
    if (live.value.state === "connecting") { live.value.state = "viewing"; this.notify(live); }
    return true;
  }
  viewerCommand(sessionId: string, raw: unknown): void {
    const input = screenViewerCommandSchema.parse(raw), live = this.sessions.get(sessionId);
    if (!live || input.sessionId !== sessionId || input.generation !== live.value.generation) throw new HubError("screen_session_changed", 409);
    if (input.type === "disconnect") { this.closeSession(sessionId, "screen_disconnected"); return; }
    if (input.type === "release") { this.release(live, "screen_control_stopped"); return; }
    if (input.type === "ack") {
      // The first receipt of a frame this Hub forwarded is bounded by the stream
      // itself (one per forwarded frame or target RTP proof), so it does not
      // draw on the input budget: a faster picture never eats into pointer and key allowance.
      // Unknown, repeated or hidden receipts fall through and are charged.
      const frame = live.frames.get(input.frameSequence);
      if (live.visible && frame && (frame.rtc ? (frame.rtc === live.rtc || frame.rtc === live.rtcProbe) : live.rtc?.activeAtMono === undefined) && !frame.pendingAck && frame.streamGeneration === live.streamGeneration) {
        // Decoder receipt returns a bounded encoder credit even after a slow
        // round trip. Input freshness is still checked by the target and below
        // in serviceFrameConfirmed; a late ACK never makes old video controllable.
        frame.pendingAck = true;
        if (!this.toService({ type: "ack", sessionId, frameSequence: input.frameSequence, streamGeneration: frame.streamGeneration,
          ...(input.heldMs !== undefined && this.wide(live) ? { heldMs: input.heldMs } : {}) })) this.closeSession(sessionId, "screen_service_offline");
        return;
      }
    }
    const mono = this.monotonic();
    live.rateBudget = Math.min(180, live.rateBudget + Math.max(0, mono - live.rateAtMono) * .135); live.rateAtMono = mono;
    if (live.rateBudget < 1) { this.closeSession(sessionId, "screen_input_rate_limited"); throw new HubError("screen_input_rate_limited", 429); } live.rateBudget--;
    if (input.type === "rtc-promote") {
      const next = live.rtcProbe, old = live.rtc, frame = live.frames.get(input.frameSequence);
      const result = { type: "rtc-promotion", sessionId, generation: live.value.generation, nonce: input.nonce,
        frameSequence: input.frameSequence, streamGeneration: live.streamGeneration };
      const eligible = next?.nonce === input.nonce && old?.mode === "relay" && live.visible && !live.lease && !live.pendingControlMono;
      if (!input.activate) {
        if (eligible && frame?.confirmed && frame.rtc === next && frame.streamGeneration === live.streamGeneration
          && mono - frame.captureMono <= SCREEN_FRAME_FRESH_MS) {
          next.approvedFrame = { sequence: input.frameSequence, generation: live.streamGeneration };
          next.deadlineMono = mono + RTC_PREPARE_MS;
          if (!live.control?.send({ ...result, expiresAt: frame.captureMs + SCREEN_FRAME_FRESH_MS })) this.closeSession(sessionId, "screen_control_backpressure");
        } else if (!live.control?.send(result)) this.closeSession(sessionId, "screen_control_backpressure");
        return;
      }
      // The old media and target encoder stay active until the viewer receives
      // the decision, including when that return leg is slower than the media watchdog.
      if (!eligible || next.approvedFrame?.sequence !== input.frameSequence || next.approvedFrame.generation !== live.streamGeneration) return;
      next.approvedFrame = undefined;
      // This shares the ordered control socket with Start, release and visibility.
      // A cancelled or delayed probe never takes down the playing relay.
      live.rtc = next;
      live.rtcProbe = undefined;
      next.activeAtMono = mono;
      live.lastConfirmedFrame = Math.max(live.lastConfirmedFrame, input.frameSequence);
      for (const [key, other] of live.frames) if (other.rtc === old) live.frames.delete(key);
      old.relay?.close(); old.finish?.();
      if (!this.toService({ type: "rtc-activate", sessionId, nonce: next.nonce })) {
        this.closeSession(sessionId, "screen_service_offline"); return;
      }
      if (live.audioEnabled && !next.hasAudio) this.stopAudio(live, "screen_audio_udp_required");
      this.toService({ type: "rtc-close", sessionId, nonce: old.nonce });
      return;
    }
    if (input.type === "visibility") {
      if (live.visible === input.visible) return;
      if (!input.visible) this.closeRtc(live, true);
      live.visible = input.visible;
      if (!input.visible) this.resetStream(live);
      live.value.state = input.visible ? "connecting" : "paused";
      if (!live.started) this.startVisible(live);
      else if (!this.toService({ type: "pause", sessionId, paused: !input.visible, streamGeneration: live.streamGeneration })) this.closeSession(sessionId, "screen_service_offline");
      this.notify(live); return;
    }
    if (input.type === "keyframe") {
      if (live.visible && mono - live.lastKeyRequestMono >= 500) {
        live.lastKeyRequestMono = mono; this.resetStream(live);
        if (!this.toService({ type: "reset", sessionId, streamGeneration: live.streamGeneration })) this.closeSession(sessionId, "screen_service_offline");
        this.notify(live);
      } return;
    }
    // Only receipts that were not a first receipt of a forwarded frame reach here.
    if (input.type === "ack") return;
    if (input.type === "input" && (input.event.kind === "key" || input.event.kind === "button") && !input.event.down) {
      // Release only something forwarded under this STILL VALID lease. A stale
      // picture/geometry must not trap a held input, but cannot revive a lease.
      const lease = live.lease, held = input.event.kind === "key" ? lease?.heldKeys.has(input.event.code) : lease?.heldButtons.has(input.event.button);
      if (live.visible && live.value.controlAllowed && this.desktop?.accessibility && !this.desktop.locked
        && lease?.ready && lease.id === input.leaseId && lease.deadlineMono > mono && input.desktopId === live.value.desktopId
        && input.sequence > lease.sequence && held) {
        lease.sequence = input.sequence;
        if (input.event.kind === "key") lease.heldKeys.delete(input.event.code); else lease.heldButtons.delete(input.event.button);
        if (!this.toService(input)) this.release(live, "screen_service_offline");
        return;
      }
    }
    // Ephemeral pointer moves, wheel events, and unmatched key/button releases
    // (whose press was never sent under this lease) can cross SCREEN_FRAME_FRESH_MS
    // while in flight on a high-RTT link even though a newer frame is already
    // confirmed fresh or arriving within the brief idle inter-frame grace. Drop
    // them silently (never post to target) instead of tearing down a healthy lease.
    const isStaleNoopRelease = input.type === "input" && (input.event.kind === "key" || input.event.kind === "button") && !input.event.down
      && !(input.event.kind === "key" ? live.lease?.heldKeys.has(input.event.code) : live.lease?.heldButtons.has(input.event.button));
    if (input.type === "input" && (input.event.kind === "move" || input.event.kind === "wheel" || isStaleNoopRelease)
      && live.visible && !this.fresh(live, input.frameSequence)) {
      const lease = live.lease, latestFresh = this.latestFreshFrameSequence(live);
      const refFrame = live.frames.get(input.frameSequence);
      const validExpiry = !isStaleNoopRelease || (!!refFrame && input.expiresAt === refFrame.captureMs + SCREEN_FRAME_FRESH_MS);
      const inIdleGrace = !!lease && lease.heldKeys.size === 0 && lease.heldButtons.size === 0
        && !!refFrame?.confirmed && refFrame.streamGeneration === live.streamGeneration
        && mono - refFrame.captureMono <= SCREEN_FRAME_FRESH_MS + SCREEN_IDLE_FRAME_GRACE_MS;
      if (lease?.ready && lease.id === input.leaseId && lease.deadlineMono > mono && validExpiry
        && input.desktopId === live.value.desktopId && input.displayId === live.value.display.id
        && input.displayRevision === live.value.display.revision && input.sequence > lease.sequence
        && ((input.frameSequence <= live.lastConfirmedFrame && latestFresh !== undefined) || inIdleGrace)) {
        lease.sequence = input.sequence;
        return;
      }
    }
    // During a control-safe UDP -> TCP handover grace window, `live.frames` was
    // intentionally cleared while the target resets TCP capture to generation+1.
    // Silently drop in-flight TCP inputs referencing pre-handover frames (advancing
    // sequence) and rotate the renewal challenge on in-flight renewals instead of
    // tearing down the preserved lease with `screen_frame_stale`.
    const inHandoverGrace = live.visible && live.rtcHandover && !!live.lease?.ready
      && live.handoverUntilMono !== undefined && mono < live.handoverUntilMono
      && live.lease.deadlineMono > mono
      && live.value.controlAllowed && !!this.desktop?.accessibility && !this.desktop.locked;
    if (inHandoverGrace && !this.fresh(live, input.frameSequence)) {
      const lease = live.lease!;
      if (input.type === "input" && lease.id === input.leaseId
        && input.desktopId === live.value.desktopId && input.displayId === live.value.display.id
        && input.displayRevision === live.value.display.revision && input.sequence > lease.sequence) {
        lease.sequence = input.sequence;
        return;
      }
      if (input.type === "renew" && lease.id === input.leaseId
        && lease.challenge.nonce === input.challenge && lease.challenge.validUntilMono > mono) {
        lease.challenge = this.renewChallenge();
        this.notify(live);
        return;
      }
    }
    // Renewals prove viewer liveness + challenge possession; if the frame sequence
    // carried by an in-flight renewal just crossed SCREEN_FRAME_FRESH_MS on a slow
    // link while a newer frame of the same generation is already confirmed fresh,
    // renew against that newer fresh frame. Clicks/keys/control strictly require
    // exact frame freshness so no input ever acts on a stale picture.
    const renewFrame = input.type === "renew"
      ? (this.fresh(live, input.frameSequence)
        ? input.frameSequence
        : input.frameSequence <= live.lastConfirmedFrame ? this.latestFreshFrameSequence(live) : undefined)
      : undefined;
    if (!live.visible || (input.type === "renew" ? renewFrame === undefined : !this.fresh(live, input.frameSequence))) {
      this.release(live, "screen_frame_stale");
      // A control request holds no lease yet, so release() says nothing. Say why
      // it was refused, as below, or the viewer waits for a lease that never comes.
      if (input.type === "control") { live.value.reason = "screen_frame_stale"; this.notify(live); }
      throw new HubError("screen_frame_stale", 409);
    }
    if (!live.value.controlAllowed || !this.desktop?.accessibility || this.desktop.locked) {
      const reason = !live.value.controlAllowed ? "screen_control_not_authorized" : this.desktop?.locked ? "screen_locked" : "screen_accessibility_denied";
      this.release(live, reason);
      // The viewing grant can remain valid when a control grant is withdrawn.
      // Report the refusal even if the downgrade already released the lease.
      live.value.reason = reason; this.notify(live);
      throw new HubError(reason, 403);
    }
    if (input.type === "control") {
      if ([...this.sessions.values()].some(s => s.lease || s.pendingControlMono)) { live.value.reason = "screen_control_busy"; this.notify(live); return; }
      this.closeRtcProbe(live);
      if (!live.rtcHandover && live.rtc && live.rtc.activeAtMono === undefined) {
        // Legacy (non-handover) viewer stops an unactivated UDP attempt as it
        // commits to TCP control; retire it before setting pendingControl so a
        // concurrent HTTP `close` cannot trigger a second resetStream().
        const staleRtc = live.rtc;
        live.rtc = undefined;
        staleRtc.relay?.close(); staleRtc.finish?.();
        for (const [sequence, frame] of live.frames) if (frame.rtc === staleRtc) live.frames.delete(sequence);
        this.toService({ type: "rtc-close", sessionId: live.value.id, nonce: staleRtc.nonce });
      }
      this.resetStream(live); live.value.reason = undefined; live.pendingControlMono = mono + SCREEN_CONTROL_PENDING_MS;
      if (!this.toService({ type: "reset", sessionId, streamGeneration: live.streamGeneration })) this.closeSession(sessionId, "screen_service_offline");
      this.notify(live); return;
    }
    if (!live.lease || live.lease.id !== input.leaseId || !live.lease.ready || live.lease.deadlineMono <= mono) { this.release(live, "screen_lease_expired"); throw new HubError("screen_lease_expired", 409); }
    if (input.type === "renew") {
      const challenge = live.lease.challenge;
      if (challenge.nonce !== input.challenge || challenge.validUntilMono <= mono) { this.release(live, "screen_renew_expired"); throw new HubError("screen_renew_expired", 409); }
      // Fixed at issue time on the monotonic clock, never arrival + TTL for an old queued renewal.
      live.lease.deadlineMono = challenge.leaseUntilMono;
      live.lease.expiresAt = this.now() + Math.max(0, Math.round(challenge.leaseUntilMono - mono));
      live.lease.challenge = this.renewChallenge();
      if (!this.toService({ type: "lease", sessionId, generation: live.value.generation, leaseId: live.lease.id, expiresAt: live.lease.expiresAt,
        frameSequence: renewFrame!, streamGeneration: live.streamGeneration })) this.closeSession(sessionId, "screen_service_offline");
      this.notify(live); return;
    }
    const v = live.value;
    if (input.desktopId !== v.desktopId || input.displayId !== v.display.id || input.displayRevision !== v.display.revision || input.sequence <= live.lease.sequence
      || input.expiresAt !== live.frames.get(input.frameSequence)!.captureMs + SCREEN_FRAME_FRESH_MS) {
      this.release(live, "screen_input_stale"); throw new HubError("screen_input_stale", 409);
    }
    live.lease.sequence = input.sequence;
    if (!this.toService(input)) { this.release(live, "screen_service_offline"); return; }
    if (input.event.kind === "key" && input.event.down) live.lease.heldKeys.add(input.event.code);
    if (input.event.kind === "button" && input.event.down) live.lease.heldButtons.add(input.event.button);
  }
  private sendFrameReady(live: Live, sequence: number, frame: Frame): boolean {
    if (live.control?.send({ type: "frame-ready", sessionId: live.value.id, generation: live.value.generation,
      streamGeneration: frame.streamGeneration, frameSequence: sequence, expiresAt: frame.captureMs + SCREEN_FRAME_FRESH_MS })) return true;
    this.closeSession(live.value.id, "screen_control_backpressure");
    return false;
  }
  /** Target confirms this decoder ACK against its actual capture sequence and
   * capture clock. No freshness decision uses a controlling device's clock. */
  serviceFrameConfirmed(epoch: string, sessionId: string, sequence: number, captureMs: number, streamGeneration: number): void {
    const live = this.sessions.get(sessionId), frame = live?.frames.get(sequence);
    const mono = this.monotonic();
    if (epoch !== this.serviceEpoch || !live?.visible || !frame?.pendingAck || frame.confirmed || streamGeneration !== live.streamGeneration || frame.captureMs !== captureMs || mono - frame.captureMono > SCREEN_FRAME_FRESH_MS || frame.streamGeneration !== live.streamGeneration) return;
    frame.confirmed = true;
    if (frame.rtc && frame.rtc === live.rtcProbe) {
      // Candidate delivery alone cannot retire a healthy relay. The viewer
      // may cancel or start control while this confirmation is in transit.
      this.sendFrameReady(live, sequence, frame);
      return;
    }
    live.handoverUntilMono = undefined;
    live.lastConfirmedFrame = Math.max(live.lastConfirmedFrame, sequence);
    if (frame.rtc) {
      if (frame.rtc !== live.rtc) return;
      if (frame.rtc.activeAtMono === undefined) {
        live.relayFailure = undefined;
        const selection = frame.rtc.relay?.selection;
        if (selection) void this.store.audit("screen.udp.relay_media", live.auth.deviceId, { sessionId: live.value.id, ...selection });
        if (live.rtcHandover) {
          live.lease?.heldKeys.clear();
          live.lease?.heldButtons.clear();
        } else {
          this.release(live, "screen_stream_changed");
        }
        for (const [key, other] of live.frames) if (!other.rtc) live.frames.delete(key);
        if (!this.toService({ type: "rtc-activate", sessionId, nonce: frame.rtc.nonce })) {
          this.closeSession(sessionId, "screen_service_offline"); return;
        }
      }
      frame.rtc.activeAtMono = mono;
      if (frame.rtc.hasAudio && live.lastAudioReason === "screen_audio_udp_required") live.lastAudioReason = undefined;
      if (live.value.state === "connecting") { live.value.state = "viewing"; this.notify(live); }
    }
    if (!this.sendFrameReady(live, sequence, frame)) return;
    // The TCP decoder restarts at a keyframe (enforced by awaitingKey before any
    // delta of this generation can be forwarded or decoded). On a slow link the
    // initial keyframe ACK may miss SCREEN_FRAME_FRESH_MS while the immediately
    // following delta of the same generation confirms cleanly, proving the viewer
    // decoded the new chain and holds a fresh picture.
    if (live.pendingControlMono && live.pendingControlMono > mono && live.value.controlAllowed && this.desktop?.accessibility && !this.desktop.locked) {
      live.pendingControlMono = undefined;
      live.lease = { id: secret(), expiresAt: this.now() + SCREEN_LEASE_MS, deadlineMono: mono + SCREEN_LEASE_MS, sequence: 0, heldKeys: new Set(), heldButtons: new Set(), ready: false, challenge: this.renewChallenge() };
      if (!this.toService({ type: "lease", sessionId, generation: live.value.generation, leaseId: live.lease.id, expiresAt: live.lease.expiresAt, frameSequence: sequence, streamGeneration })) this.closeSession(sessionId, "screen_service_offline");
    }
  }
  serviceLeaseReady(epoch: string, sessionId: string, leaseId: string): void {
    const live = this.sessions.get(sessionId);
    if (epoch !== this.serviceEpoch || !live?.lease || live.lease.id !== leaseId || live.lease.deadlineMono <= this.monotonic()) return;
    live.lease.ready = true; live.value.reason = undefined; live.value.state = "controlling"; this.notify(live);
  }
  serviceCursor(epoch: string, event: { type: "cursor"; sessionId: string; leaseId: string; shape: ScreenPointer }): void {
    const live = this.sessions.get(event.sessionId);
    if (epoch === this.serviceEpoch && live?.localCursor && live.visible && live.lease?.ready
      && live.lease.id === event.leaseId && live.lease.deadlineMono > this.monotonic()) live.control?.send(event);
  }
  serviceLeaseDenied(epoch: string, sessionId: string, leaseId: string, reason: string): void {
    const live = this.sessions.get(sessionId);
    if (epoch !== this.serviceEpoch || !live?.lease || live.lease.id !== leaseId) return;
    this.release(live, reason);
  }
  serviceStop(epoch: string, sessionId?: string, reason = "screen_local_takeover"): void {
    if (epoch !== this.serviceEpoch) return;
    for (const live of [...this.sessions.values()]) if (!sessionId || live.value.id === sessionId) this.closeSession(live.value.id, reason);
  }
  private renewChallenge() { const now = this.now(), mono = this.monotonic(); return { nonce: secret(), validUntil: now + 3000, validUntilMono: mono + 3000, leaseUntilMono: mono + SCREEN_LEASE_MS }; }
  private release(live: Live, reason: string): void {
    const pending = live.pendingControlMono, hadLease = !!live.lease;
    live.pendingControlMono = undefined; live.handoverUntilMono = undefined;
    if (!hadLease && !pending) return;
    const transport = live.rtc && this.rtcPlaying(live.rtc) ? "udp" : "tcp";
    void this.store.audit("screen.control.released", live.auth.deviceId, { sessionId: live.value.id, reason, transport, route: live.route, hadLease, hadPending: !!pending });
    this.log(`screen_control_released session=${live.value.id} reason=${reason} transport=${transport} route=${live.route}`);
    live.value.reason = reason === "screen_control_stopped" || reason === "screen_stream_changed" ? undefined : reason;
    if (!hadLease) { this.notify(live); return; }
    live.lease = undefined;
    this.toService({ type: "release", sessionId: live.value.id, reason });
    if (live.value.state === "controlling") live.value.state = live.visible ? "viewing" : "paused";
    this.notify(live);
  }
  closeSession(sessionId: string, reason: string): void {
    const live = this.sessions.get(sessionId); if (!live) return;
    this.sessions.delete(sessionId); this.closeRtc(live, true); this.release(live, reason);
    this.toService({ type: "stop", sessionId, reason });
    live.value.state = "closed"; live.value.reason = reason;
    live.control?.send({ type: "state", session: live.value, serverTime: this.now() });
    live.control?.close(reason); live.media?.close(reason); live.frames.clear();
    for (const [key, ticket] of this.tickets) if (ticket.id === sessionId) this.tickets.delete(key);
    this.log(`screen_session_closed session=${sessionId} reason=${reason} route=${live.route}`);
    void this.store.audit("screen.disconnected", live.auth.deviceId, { sessionId, reason });
  }
  async stop(session: AuthSession, sessionId?: string): Promise<void> {
    const { canManage } = await this.principal(session);
    if (!sessionId && !canManage) throw new HubError("local_controller_required", 403);
    const selected = sessionId ? [this.sessions.get(sessionId)].filter((v): v is Live => !!v) : [...this.sessions.values()];
    for (const live of selected) if (!canManage && live.auth.deviceId !== session.deviceId) throw new HubError("screen_not_authorized", 403);
    for (const live of selected) this.closeSession(live.value.id, "screen_stopped");
  }
  tick(): void {
    const now = this.now(), mono = this.monotonic(); this.pruneTickets();
    const boot = this.bootClock?.();
    const wallDelta = now - this.clockWall, monoDelta = mono - this.clockMono, wallShift = wallDelta - monoDelta;
    const bootDelta = boot !== undefined && this.clockBoot !== undefined ? boot - this.clockBoot : undefined;
    // Node's performance.now() pauses during OS sleep on macOS and Linux
    // (mach_absolute_time / CLOCK_MONOTONIC). Detect sleep via the sleep-inclusive
    // uptime clock, falling back to extreme forward wall gaps when unavailable.
    const slept = monoDelta > SLEEP_GAP_MS || (bootDelta !== undefined ? bootDelta > SLEEP_GAP_MS : wallDelta > FALLBACK_SLEEP_WALL_GAP_MS);
    this.clockWall = now; this.clockMono = mono; this.clockBoot = boot;
    if (slept && this.service) { this.serviceLost(this.serviceEpoch, "screen_clock_or_sleep_changed"); return; }
    if (Math.abs(wallShift) > 1000) {
      this.log(`screen_clock_adjusted deltaMs=${Math.round(wallShift)}`);
    }
    if (wallShift < -50) {
      for (const live of [...this.sessions.values()]) {
        live.lastCapture = 0;
        this.notify(live);
      }
    } else if (wallShift > 500) {
      for (const live of [...this.sessions.values()]) {
        this.notify(live);
      }
    }
    if (this.service && mono - this.serviceSeenMono > 5000) { this.serviceLost(this.serviceEpoch, "screen_service_timeout"); return; }
    for (const live of [...this.sessions.values()]) {
      if (live.rtcProbe && live.rtcProbe.deadlineMono <= mono) this.closeRtcProbe(live);
      if (live.rtc && (live.rtc.activeAtMono !== undefined ? !this.rtcPlaying(live.rtc) : live.rtc.deadlineMono <= mono)) this.closeRtc(live);
      if (!this.sessions.has(live.value.id)) continue;
      if (live.auth.expiresAt <= now) this.closeSession(live.value.id, "session_expired");
      else if ((!live.control || !live.media) && mono - live.createdAtMono > SCREEN_TICKET_MS) this.closeSession(live.value.id, "screen_connect_timeout");
      else if (live.pendingControlMono && live.pendingControlMono <= mono) this.release(live, "screen_control_timeout");
      else if (live.lease) {
        // Any held key or button releases strictly at SCREEN_FRAME_FRESH_MS (2 s)
        // so inputs never stick. When nothing is held, a brief 400 ms inter-frame
        // grace absorbs post-keyframe/jitter gaps without accepting stale input.
        const held = live.lease.heldKeys.size > 0 || live.lease.heldButtons.size > 0;
        const maxAge = held ? SCREEN_FRAME_FRESH_MS : SCREEN_FRAME_FRESH_MS + SCREEN_IDLE_FRAME_GRACE_MS;
        const inHandoverGrace = !held && live.handoverUntilMono !== undefined && mono < live.handoverUntilMono;
        if (live.lease.deadlineMono <= mono || (!inHandoverGrace && ![...live.frames.values()].some(f => f.confirmed && mono - f.captureMono <= maxAge))) {
          this.release(live, "screen_frame_or_lease_expired");
        }
      }
    }
  }
  async sweep(): Promise<void> {
    for (const live of [...this.sessions.values()]) {
      try { if ((await this.auth.validateSession(live.auth)).public_key !== live.publicKey) throw new Error("device_key_changed"); }
      catch { this.closeSession(live.value.id, "device_revoked_or_expired"); }
    }
  }
  private pruneTickets(): void { for (const [key, value] of this.tickets) if (value.expiresAt <= this.now()) this.tickets.delete(key); }
  dispose(): void { if (this.disposed) return; this.disposed = true; this.unlisten(); this.serviceLost(this.serviceEpoch, "screen_host_stopped"); this.tickets.clear(); this.requests.clear(); }
}
