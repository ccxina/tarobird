import { screenIsModifier, type ScreenTargetPlatform } from "../../src/client-protocol/screen-keys.js";
import { SCREEN_FLIGHT_MAX, SCREEN_FLIGHT_MIN, SCREEN_HELD_MAX_MS, screenH264Codec, screenQualityProfile, type ScreenQuality } from "../../src/client-protocol/screen-quality.js";
import { SCREEN_FRAME_FRESH_MS, screenStreamSchema, screenViewerEventSchema, type ScreenInputEvent, type ScreenPointer, type ScreenJoin, type ScreenStatus, type ScreenStream } from "../../src/client-protocol/remote-screen.js";
import { readScreenFrame, SCREEN_HEADER_BYTES } from "../../src/client-protocol/screen-wire.js";
import { ScreenMetricsTracker, type ScreenPerformanceSnapshot, type ScreenRouteKind } from "../../src/client-protocol/screen-metrics.js";
import { electronScreenViewerTransport, type ScreenViewerChannel, type ScreenViewerPort, type ScreenViewerTransport } from "./screen-viewer-transport.js";

import { SCREEN_RTC_SEQUENCE_START, type ScreenRtcAudioReason, type ScreenRtcAudioResult, type ScreenRtcFrame } from "../../src/client-protocol/screen-rtc.js";
import { ScreenRtcReceiver, type ScreenRtcSignaling, type RtcDraw, type RtcFailure, type RtcStats } from "./screen-rtc-receiver.js";
import { isScreenReasonCode, screenError } from "./screen-errors.js";
import { normalizeScreenTransportPreference, type ScreenTransportPreference } from "./screen-transport-preference.js";
import { ScreenTransportGate, type ScreenTransportGateNotice } from "./screen-transport-gate.js";

const MAX_REASON_CODE_LENGTH = 120;
function normalizeScreenReason(reason: unknown, fallback: string): string {
  const raw = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "";
  return isScreenReasonCode(raw) ? raw.slice(0, MAX_REASON_CODE_LENGTH) : fallback;
}

export type ScreenAutoRelease = {
  reason: string;
  message: string;
  at: number;
  time: string;
};
export function formatScreenLocalTime(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
export type ViewerRtcProgress = "not_negotiated" | "waiting" | "trying" | RtcFailure;
export type ViewerState = { pointer?: ScreenPointer; inputTransport?: ScreenPerformanceSnapshot["inputTransport"]; transportPreference?: ScreenTransportPreference; transportHandover?: boolean; transportGate?: ScreenTransportGateNotice; state: string; reason?: string; lastAutoRelease?: ScreenAutoRelease; controlAllowed?: boolean; controlling: boolean; inputPaused?: boolean; pending: boolean; fresh: boolean; autoResuming?: boolean; autoResumeExhausted?: boolean; width?: number; height?: number; metrics?: ScreenPerformanceSnapshot; rtcProgress?: ViewerRtcProgress; rtcAttemptActive?: boolean; rtcHdDecoderUnavailable?: boolean; rtcVideoActive?: boolean; rtcHasAudio?: boolean; audioAllowed?: boolean; audioActive?: boolean; audioReason?: ScreenRtcAudioReason };
/** Maximum elapsed time after an involuntary control loss during which the
 * viewer may automatically reclaim control without another Start click. */
export const SCREEN_AUTO_RESUME_WINDOW_MS = 60_000;
/** Bounded backoff delays (ms) for automatic control reclaim once a fresh
 * picture is available: 1 s -> 2 s -> 4 s -> 8 s (4 attempts maximum). */
export const SCREEN_AUTO_RESUME_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;
export const SCREEN_AUTO_RESUME_MAX_ATTEMPTS = SCREEN_AUTO_RESUME_BACKOFF_MS.length;
/** A reclaimed lease must be held this long before the next loss starts a new
 * episode; until then the attempts and the 60 s window carry over, so
 * reclaim -> drop -> reclaim cannot loop. */
export const SCREEN_AUTO_RESUME_STABLE_MS = 60_000;
/** Session-wide cap on automatic control requests: at most this many per
 * rolling window, then auto-resume gives up visibly until the user clicks Start. */
export const SCREEN_AUTO_RESUME_GLOBAL_MAX = 5;
export const SCREEN_AUTO_RESUME_GLOBAL_WINDOW_MS = 10 * 60_000;
/** Default-closed allowlist of involuntary, transient control-loss reasons
 * eligible for bounded automatic control reclaim while the viewing session
 * stays open, visible and focused. Every other reason — manual stop, local
 * takeover, denied permissions, locked screen, another viewer / revoked grant,
 * unknown codes, or undefined — is denied by default. */
export const SCREEN_AUTO_RESUME_ALLOWLIST: ReadonlySet<string> = new Set([
  "screen_frame_stale",
  "screen_frame_or_lease_expired",
  "screen_transport_fallback",
  "screen_lease_invalid",
  "screen_lease_expired",
  "screen_renew_expired",
  "screen_input_stale",
  // The Host resetting the stream under a held lease (it sends no reason; the
  // viewer names it) and a recoverable decoder error are not human drops.
  "screen_stream_changed",
  "screen_decode_failed",
]);
/** Pure default-closed security check: returns true ONLY when `reason` is an
 * explicitly allowlisted transient, non-user control-loss code. */
export function isAutoResumeEligibleReason(reason: string | undefined | null): boolean {
  return typeof reason === "string" && SCREEN_AUTO_RESUME_ALLOWLIST.has(reason);
}
/** Desktop input validity: this window is focused and visible and the canvas
 * holds focus, so clicking the chat input stops remote control at once. */
export function screenCanvasFocused(canvas: HTMLCanvasElement) { return document.hasFocus() && document.activeElement === canvas && document.visibilityState === "visible"; }
/** Desktop lease-renewal validity: the document is visible and the canvas still
 * owns this window's focus slot, even when the OS window itself is unfocused
 * (e.g. working on another monitor). */
export function screenCanvasRenewActive(canvas: HTMLCanvasElement) { return document.visibilityState === "visible" && document.activeElement === canvas; }
export type RemoteScreenViewerOptions = {
  /** Carries this session's messages; the Electron main process by default. */
  transport?: ScreenViewerTransport;
  /** The capacity this session was opened with (`screenOpen({ flight })`): frames
   * accepted before their receipts, and every receipt then says how long this
   * viewer held the frame. Omitted: three, and receipts as they always were. */
  flight?: number;
  /** Whether local input may drive the target right now. Gates every input
   * and the `input-focus` report; `screenCanvasFocused` by default.
   * A replacement must only add the viewer's own controls, never loosen the rest. */
  inputActive?: (canvas: HTMLCanvasElement) => boolean;
  /** Whether an active control lease may keep renewing right now. Defaults to
   * `screenCanvasRenewActive` on desktop, or to `inputActive` when a custom
   * `inputActive` is supplied (mobile and tests). */
  renewActive?: (canvas: HTMLCanvasElement) => boolean;
  /** Route label & UDP opt-in state reported by the Host for the performance overlay. */
  routeHint?: ScreenRouteKind;
  udpRequested?: boolean;
  udpConnected?: boolean;
  /** Initial viewer-side transport preference (defaults to "auto"). */
  transportPreference?: ScreenTransportPreference;
  /** NTP-midpoint estimated server-minus-client clock offset (ms) from screenOpen. */
  serverTimeOffsetMs?: number;
  rtcSignaling?: ScreenRtcSignaling;
  /** Optional visible <video> element overlaid on the canvas for zero-copy hardware-composited WebRTC display. */
  videoElement?: HTMLVideoElement;
  /** Controlled computer platform used when formatting human-readable auto-release reasons. */
  targetPlatform?: ScreenTargetPlatform | "unknown";
  /** Captured OS-level system shortcut key events forwarded from the native hook/tap (#760). */
  onNativeShortcutKey?: (event: { code: string; down: boolean; repeat: boolean; modifiers: number }) => void;
  /** Fired when the native hook intercepts the Ctrl+Alt+Shift+Esc release escape hatch (#760). */
  onNativeShortcutEscape?: () => void;
  /** Reports whether native system-shortcut capture is active or why it could not start. */
  onNativeShortcutState?: (state: { active: boolean; reason?: string }) => void;
  /** Optional managed <audio> element for WebRTC Opus sound playback. */
  audioElement?: HTMLAudioElement;
  /** Initial saved viewer sound preference (defaults to false). */
  audioEnabled?: boolean;
  /** Called when an active WebRTC audio track mutes so the caller can refresh status. */
  onAudioStall?: () => void;
};
const MAX_DECODE_RECOVERY_ATTEMPTS = 3;
const KEYFRAME_RECOVERY_COOLDOWN_MS = 600;
const DC_POINTER_MOVE_INTERVAL_MS = 8;
const DC_WHEEL_COALESCE_MS = 10;
const TCP_POINTER_MOVE_INTERVAL_MS = 32;
const TCP_WHEEL_COALESCE_MS = 34;
const TCP_EPHEMERAL_BURST = 30;
const TCP_EPHEMERAL_RATE_PER_MS = 0.065;
const DC_INPUT_KINDS = new Set<ScreenInputEvent["kind"]>(["move", "wheel", "button", "key", "text"]);
const STALE_CONTROL_RELEASE_GRACE_MS = 400;
const RENEW_INTERVAL_MS = 1000;
const RENEW_CHALLENGE_LEAD_MS = 1200;
const RENEW_MIN_FRAME_REMAINING_MS = 550;
const RTC_INACTIVE_MS = 2500;
/** The longest a Start request waits for this viewing's UDP attempt, counted
 * from when that attempt began, not from the click. Inside it the attempt may
 * finish, so the lease is taken on the route the picture ends up on (and on
 * the DataChannel when there is one) instead of the click stopping the attempt
 * and pinning the whole lease to TCP. When the attempt ends, or at this limit,
 * the request goes over TCP as it always did: an unreachable UDP path delays a
 * click by this much at most before the first UDP picture. A late first paint
 * can use one bounded confirmation interval. */
export const SCREEN_CONTROL_UPGRADE_WAIT_MS = 2000;
const SCREEN_CONTROL_CONFIRM_GRACE_MS = 500;
/** One controller object per explicit viewing session; never reconnects/replays. */
export class RemoteScreenViewer {
  state: ViewerState = { state: "connecting", controlling: false, inputPaused: false, pending: false, fresh: false };
  private port?: ScreenViewerPort; private decoder?: VideoDecoder; private stream?: ScreenStream;
  private frames = new Map<number, { generation: number; at: number; captureMs: number }>();
  private readonly metricsTracker = new ScreenMetricsTracker();
  private readonly rtcSignaling?: ScreenRtcSignaling;
  private readonly videoElement?: HTMLVideoElement;
  private readonly audioElement?: HTMLAudioElement;
  private readonly onAudioStall?: () => void;
  private audioEnabled: boolean;
  private rtcAllowed: boolean;
  private readonly rtcHandover: boolean;
  private rtc?: ScreenRtcReceiver;
  private rtcActive = false;
  private tcpPainted = false;
  private rtcRoute?: ScreenRouteKind;
  private rtcStartedAt = 0;
  private rtcStats?: RtcStats;
  private tcpRoute: ScreenRouteKind;
  private udpRequested: boolean;
  private transportPreference: ScreenTransportPreference;
  private explicitUdpRequested = false;
  /** Auto only: returns to TCP when UDP is clearly slower, and holds UDP off for a while (#747 m1). */
  private readonly transportGate = new ScreenTransportGate();
  private readonly serverTimeOffsetMs: number;
  private serverClockEpochMs: number;
  private serverClockMonoMs: number;
  private lastServerTime: number;
  private readonly targetPlatform: ScreenTargetPlatform | "unknown";
  private lastAutoRelease?: ScreenAutoRelease;
  private lastMetricsAt: number;
  private picture?: { sequence: number; expiresAt: number; at: number; localExpiresAt: number };
  private lease?: { id: string; challenge: string; challengeExpiresAt?: number }; private usedChallenge = ""; private lastRenewAt = -Infinity; private sequence = 0;
  private heldKeys = new Set<string>(); private heldButtons = new Set<number>();
  private pausedReason?: string;
  private leaseInputTransport: "tcp" | "udp_datachannel" = "tcp";
  private disposed = false; private visible = true; private requestedVisible = true; private nativeVisible = true; private timer: ReturnType<typeof setInterval>;
  private wheelTimer?: ReturnType<typeof setTimeout>; private pendingWheel?: { event: Extract<ScreenInputEvent, { kind: "wheel" }>; leaseId: string; epoch: number };
  private lastWheelAt = -Infinity;
  private lastMoveAt = -Infinity;
  private lastSentPoint?: { x: number; y: number };
  private tcpEphemeralTokens = TCP_EPHEMERAL_BURST;
  private tcpEphemeralAt = -Infinity;
  private moveTimer?: ReturnType<typeof setTimeout>; private pendingMove?: { event: Extract<ScreenInputEvent, { kind: "move" }> | { clientX: number; clientY: number }; leaseId: string; epoch: number };
  private inputFocused = false;
  private inputPaused = false;
  private fullscreenShortcuts = false;
  private readonly onNativeShortcutKey?: (event: { code: string; down: boolean; repeat: boolean; modifiers: number }) => void;
  private readonly onNativeShortcutEscape?: () => void;
  private readonly onNativeShortcutState?: (state: { active: boolean; reason?: string }) => void;
  private controlRequested = false; private controlGeneration = 0;
  /** A Start request not yet sent to the Host: it is held while the UDP
   * attempt is in flight (see `control`). Nothing is requested, no lease exists
   * and no input is accepted while it is set. `timer` is the TCP deadline; it is
   * gone once a UDP picture has been presented. */
  private controlWait?: { timer: ReturnType<typeof setTimeout> };
  /** Bounded automatic control reclaim after an allowlisted involuntary loss.
   * Armed only when an active control lease drops for a transient reason while
   * the panel is open, visible and focused (or in a #777 focus pause); strictly
   * capped at 60 s and 4 backoff attempts, and cancelled immediately on manual
   * stop, on leaving the picture or on visibility loss. A focus pause only
   * defers the next request until focus returns (see autoResumeSendReady). */
  private autoResume?: { reason: string; startedAt: number; attempts: number; inFlight: boolean; timer?: ReturnType<typeof setTimeout>; awaitingFocus?: boolean };
  /** The last reclaimed episode, kept while its lease is not yet held for SCREEN_AUTO_RESUME_STABLE_MS. */
  private autoResumeEpisode?: { startedAt: number; attempts: number; heldSince: number };
  /** When each automatic control request was sent (SCREEN_AUTO_RESUME_GLOBAL_WINDOW_MS rolling cap). */
  private autoResumeRequests: number[] = [];
  /** When the current UDP attempt began, and whether it is still undecided. */
  private rtcAttemptAt = -Infinity; private rtcAttemptOpen = false;
  private rtcFallbackHandover = false; private handoverStartedAt?: number;
  private minimumGeneration = 1; private streamEpoch = 0;
  private decodeErrors = 0; private lastKeyframeRequestAt = -Infinity; private recoveringKeyframe = false;
  private keyframeTimer?: ReturnType<typeof setTimeout>;
  private readonly channel: ScreenViewerChannel; private readonly inputActive: (canvas: HTMLCanvasElement) => boolean;
  private readonly renewActive: (canvas: HTMLCanvasElement) => boolean;
  private readonly flight: number; private readonly reportHeld: boolean;
  constructor(readonly join: ScreenJoin, private canvas: HTMLCanvasElement, private change: (state: ViewerState) => void, options: RemoteScreenViewerOptions = {}) {
    this.rtcSignaling = options.rtcSignaling;
    this.videoElement = options.videoElement;
    this.onNativeShortcutKey = options.onNativeShortcutKey;
    this.onNativeShortcutEscape = options.onNativeShortcutEscape;
    this.onNativeShortcutState = options.onNativeShortcutState;
    this.audioElement = options.audioElement;
    this.onAudioStall = options.onAudioStall;
    this.audioEnabled = options.audioEnabled === true;
    this.rtcAllowed = join.rtc === true && !!options.rtcSignaling;
    this.rtcHandover = join.rtcHandover === true;
    this.transportPreference = normalizeScreenTransportPreference(options.transportPreference);
    this.state.transportPreference = this.transportPreference;
    this.state.transportHandover = this.rtcHandover;
    this.state.rtcProgress = this.rtcAllowed ? "waiting" : "not_negotiated";
    this.state.rtcAttemptActive = false;
    this.state.audioAllowed = this.rtcAllowed ? (join.rtcAudio === true) : undefined;
    this.state.audioActive = false;
    this.state.rtcHasAudio = false;
    this.tcpRoute = options.routeHint ?? "tcp_default";
    this.udpRequested = options.udpRequested ?? join.rtc === true;
    this.channel = (options.transport ?? electronScreenViewerTransport)(join);
    this.inputActive = options.inputActive ?? screenCanvasFocused;
    this.renewActive = options.renewActive ?? (options.inputActive ?? screenCanvasRenewActive);
    this.reportHeld = options.flight !== undefined;
    this.flight = Math.min(SCREEN_FLIGHT_MAX, Math.max(SCREEN_FLIGHT_MIN, Math.floor(options.flight ?? SCREEN_FLIGHT_MIN)));
    this.state.controlAllowed = join.session.controlAllowed;
    this.serverTimeOffsetMs = options.serverTimeOffsetMs !== undefined && Number.isFinite(options.serverTimeOffsetMs)
      ? options.serverTimeOffsetMs
      : join.serverTime - Date.now();
    this.serverClockMonoMs = performance.now();
    this.serverClockEpochMs = Date.now() + this.serverTimeOffsetMs;
    this.lastServerTime = join.serverTime;
    this.targetPlatform = options.targetPlatform ?? "unknown";
    this.lastMetricsAt = this.serverClockMonoMs;
    this.metricsTracker.setRoute(options.routeHint ?? "tcp_default", {
      udpRequested: options.udpRequested ?? false,
      udpConnected: options.udpConnected ?? false,
    });
    this.timer = setInterval(() => {
      const now = performance.now();
      const fresh = this.pictureFresh(now);
      if (!fresh && this.state.fresh) {
        this.clearMove(); this.clearWheel();
        this.update({ fresh: false });
      }
      if (!fresh && this.picture && (this.state.controlling || this.lease) && now >= this.picture.localExpiresAt + STALE_CONTROL_RELEASE_GRACE_MS) {
        this.pauseControl("screen_frame_stale");
      }
      if (!this.picture && this.handoverStartedAt !== undefined && (this.state.controlling || this.lease) && now >= this.handoverStartedAt + SCREEN_FRAME_FRESH_MS + STALE_CONTROL_RELEASE_GRACE_MS) {
        this.pauseControl("screen_frame_stale");
      }
      // Only retire unconfirmed initial UDP before the first frame-ready arrives;
      // a confirmed static desktop stays on UDP (transport liveness is tracked by ScreenRtcReceiver).
      if (this.rtcActive && !this.picture && now - this.rtcStartedAt > RTC_INACTIVE_MS) this.rtc?.fallback("media");
      // Timer-driven UDP start/retry so reaching UDP never depends on a TCP frame paint or manual refresh.
      if (
        !this.rtc && !this.rtcActive && this.rtcAllowed && this.rtcSignaling && this.visible && !this.disposed
        && this.stream && !this.state.rtcHdDecoderUnavailable
        && this.transportPreference !== "tcp"
      ) {
        this.startRtc();
      }
      if (this.state.controlling && this.lease && !this.inputPaused && !this.inputActive(this.canvas) && this.canRenew()) {
        this.pauseInput();
      }
      if (fresh) this.maybeRenew(now);
      // A held Start request follows input focus like control does: leaving the picture drops it.
      if (this.controlWait && !this.focused()) this.cancelControlWait();
      if (this.autoResume) {
        if (!this.autoResumeHoldReady()) {
          this.cancelAutoResume(true);
        } else if (now - this.autoResume.startedAt >= SCREEN_AUTO_RESUME_WINDOW_MS) {
          this.exhaustAutoResume();
        } else if (!fresh && !this.autoResume.inFlight && this.autoResume.timer) {
          this.clearAutoResumeTimer();
        } else if (this.autoResume.awaitingFocus && !this.autoResume.inFlight && this.autoResumeSendReady()) {
          // Focus is back after a focus pause: send the attempt that came due meanwhile.
          this.autoResume.awaitingFocus = false;
          this.attemptAutoResume();
        }
      }
      if (!this.disposed && this.port && this.visible && this.state.state !== "closed" && now - this.lastMetricsAt >= 500) {
        this.lastMetricsAt = now;
        this.update({ metrics: this.metricsTracker.snapshot(now) });
      }
    }, 250);
  }
  private estServerNow(monoNow: number) { return this.serverClockEpochMs + (monoNow - this.serverClockMonoMs); }
  private pictureFresh(now: number) { return !!this.picture && now < this.picture.localExpiresAt; }
  private maybeRenew(now: number) {
    if (!this.lease || !this.picture || !this.visible || !this.canRenew() || this.usedChallenge === this.lease.challenge) return;
    const remaining = this.picture.localExpiresAt - now;
    if (remaining <= 0) return;
    const challengeSoon = this.lease.challengeExpiresAt !== undefined && this.estServerNow(now) >= this.lease.challengeExpiresAt - RENEW_CHALLENGE_LEAD_MS;
    if (!challengeSoon && (now - this.lastRenewAt < RENEW_INTERVAL_MS || remaining < RENEW_MIN_FRAME_REMAINING_MS)) return;
    this.usedChallenge = this.lease.challenge;
    this.lastRenewAt = now;
    this.send({ type: "renew", leaseId: this.lease.id, challenge: this.lease.challenge, frameSequence: this.picture.sequence });
  }
  private recordAutoRelease(reason: string, fallback = "screen_decode_failed"): ScreenAutoRelease {
    const normalized = normalizeScreenReason(reason, fallback);
    const at = Date.now();
    const record: ScreenAutoRelease = {
      reason: normalized,
      message: screenError(normalized, this.targetPlatform),
      at,
      time: formatScreenLocalTime(at),
    };
    this.lastAutoRelease = record;
    return record;
  }
  private pauseControl(reason: string) {
    this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear();
    if (this.fullscreenShortcuts) { this.fullscreenShortcuts = false; this.send({ type: "fullscreen-shortcuts", enabled: false }); }
    const hadActiveControl = this.state.controlling || !!this.lease;
    const hadAutoResume = !!this.autoResume;
    const hadControl = hadActiveControl || this.state.pending || this.controlRequested;
    this.controlRequested = false; this.lease = undefined; this.leaseInputTransport = "tcp"; this.rtcFallbackHandover = false; this.handoverStartedAt = undefined; this.usedChallenge = ""; this.lastRenewAt = -Infinity;
    let lastAutoRelease: ScreenAutoRelease | undefined;
    if (hadControl) { this.pausedReason = reason; lastAutoRelease = this.recordAutoRelease(reason); this.send({ type: "release" }); }
    else if (hadAutoResume) { this.pausedReason = reason; }
    const now = performance.now();
    const nextState = this.state.state === "controlling" ? "viewing" : this.state.state;
    const autoResumePatch = hadActiveControl || hadAutoResume
      ? this.transitionAutoResumeOnLoss(reason, now, { state: nextState })
      : this.clearAutoResumeState();
    this.update({ ...(this.state.state === "controlling" ? { state: "viewing" } : {}), fresh: false, controlling: false, pending: false, inputTransport: undefined, ...(hadControl || hadAutoResume ? { reason } : {}), ...(lastAutoRelease ? { lastAutoRelease } : {}), ...autoResumePatch });
  }
  /** Settles a DataChannel-pinned control lease after involuntary channel loss.
   * One rule for both sides of #782/#786: the cause is recorded as the last
   * automatic stop AND the loss goes through bounded auto-resume (it is never
   * treated like a manual Stop), without discarding a still-live UDP picture. */
  private pauseDataChannelControl(reason: string) {
    if (this.disposed || this.state.state === "closed" || !this.lease) return;
    const lastAutoRelease = this.recordAutoRelease(reason);
    if (this.fullscreenShortcuts) { this.fullscreenShortcuts = false; this.send({ type: "fullscreen-shortcuts", enabled: false }); }
    this.clearControlWait(); this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear();
    this.controlRequested = false; this.lease = undefined; this.leaseInputTransport = "tcp"; this.rtcFallbackHandover = false; this.handoverStartedAt = undefined; this.usedChallenge = ""; this.lastRenewAt = -Infinity;
    this.pausedReason = reason;
    this.metricsTracker.setInputTransport("tcp");
    this.send({ type: "release" });
    const now = performance.now();
    const nextState = this.state.state === "controlling" ? "viewing" : this.state.state;
    const autoResumePatch = this.transitionAutoResumeOnLoss(reason, now, { state: nextState });
    this.update({
      ...(this.state.state === "controlling" ? { state: "viewing" } : {}),
      controlling: false,
      pending: false,
      inputTransport: undefined,
      pointer: undefined,
      reason,
      lastAutoRelease,
      ...autoResumePatch,
    });
    if (this.autoResume && !this.autoResume.inFlight && this.state.fresh && this.pictureFresh(now)) {
      this.scheduleAutoResume(now);
    }
  }
  setRoute(route: ScreenRouteKind, options: { udpRequested?: boolean; udpConnected?: boolean } = {}) {
    this.tcpRoute = route;
    if (options.udpRequested !== undefined) this.udpRequested = options.udpRequested;
    if (options.udpRequested === false && this.rtcAllowed) {
      // The Hub revokes RTC for this session when its UDP policy turns off.
      this.rtcAllowed = false;
      this.rtc?.stop(); this.rtc = undefined;
      this.explicitUdpRequested = false;
      this.update({ rtcProgress: "not_negotiated", rtcAttemptActive: false, rtcHdDecoderUnavailable: false });
      this.rtcAttemptEnded();
    }
    if (this.rtcActive) return;
    this.metricsTracker.setRoute(route, options);
    if (!this.disposed && this.port && this.visible && this.state.state !== "closed") {
      const now = performance.now();
      this.lastMetricsAt = now;
      this.update({ metrics: this.metricsTracker.snapshot(now) });
    }
  }
  private update(next: Partial<ViewerState>) {
    const controlling = next.controlling ?? this.state.controlling;
    if (!controlling && (this.inputPaused || this.state.inputPaused || next.inputPaused)) {
      this.inputPaused = false;
      next = { ...next, inputPaused: false };
    }
    const changed = (Object.keys(next) as (keyof ViewerState)[]).some(key => this.state[key] !== next[key]);
    if (changed) this.state = { ...this.state, ...next };
    const focused = this.state.controlling && this.focused();
    if (focused !== this.inputFocused) { this.inputFocused = focused; this.send({ type: "input-focus", enabled: focused }); }
    if (changed) this.change(this.state);
  }
  private focused() { return !this.inputPaused && this.inputActive(this.canvas); }
  private canRenew() { return this.renewActive(this.canvas); }
  private send(value: Record<string, unknown>) {
    if (this.disposed || !this.port) return false;
    this.port.postMessage({ ...value, sessionId: this.join.session.id, generation: this.join.session.generation }); return true;
  }
  private sendVisibility() {
    // A hide before port delivery never reached the Host, so it cannot retire
    // a stream generation. Account for a pending hide only when it is sent.
    if (this.send({ type: "visibility", visible: this.visible }) && !this.visible) this.minimumGeneration++;
  }
  async open(network: unknown) {
    try { await this.channel.open(network, { attach: port => this.attach(port), fail: reason => this.fail(reason, "screen_open_failed") }); }
    catch (error) { this.fail(error instanceof Error ? error.message : "screen_open_failed", "screen_open_failed"); throw error; }
  }
  private attach(port: ScreenViewerPort) {
    if (this.disposed) { port.close(); return; }
    this.port = port; this.lastMetricsAt = performance.now(); port.start(data => { void this.message(data).catch(error => this.fail(error instanceof Error ? error.message : "screen_protocol_invalid", "screen_protocol_invalid")); });
    if (!this.visible) this.sendVisibility();
    if (this.fullscreenShortcuts) this.send({ type: "fullscreen-shortcuts", enabled: true });
  }
  /** Tells the main-process viewer bridge whether fullscreen system-shortcut
   * capture should run while this session holds focused control. */
  setFullscreenShortcuts(enabled: boolean) {
    const next = Boolean(enabled) && !this.disposed && this.state.controlling && this.focused();
    if (next === this.fullscreenShortcuts) return;
    this.fullscreenShortcuts = next;
    this.send({ type: "fullscreen-shortcuts", enabled: next });
  }
  private checkQuality(value: {width:number;height:number;codec:string}) {
    const limit=screenQualityProfile(this.join.quality);
    if(Math.max(value.width,value.height)>limit.longEdge||value.width*value.height>limit.area||limit.h264Only&&value.codec!=="h264")throw new Error("screen_stream_invalid");
  }
  private startRtc(explicit = false) {
    if (this.rtc || this.rtcActive || !this.rtcAllowed || !this.rtcSignaling || !this.visible || this.disposed || !this.stream) return;
    if (this.transportPreference === "tcp") return;
    // Auto stays on TCP while the quality gate holds UDP off after a demotion.
    if (!explicit && !this.autoGateAllowsUdp()) return;
    // HD sessions probe WebRTC decoder capabilities against the authenticated TCP
    // geometry only after the first TCP picture has painted (TCP-first contract).
    if (screenQualityProfile(this.join.quality).h264Only && !this.tcpPainted) return;
    // Legacy peers drop the TCP lease on UDP promotion: never start UDP during
    // #786 bounded auto-resume (even on explicit UDP selection/retry).
    if (!this.rtcHandover && this.autoResume) return;
    // On legacy peers, Auto waits until control ends; explicit UDP may start and
    // settle control when UDP takes over.
    if (!this.rtcHandover && !explicit && (this.controlRequested || this.state.controlling || this.state.pending)) return;
    this.explicitUdpRequested = explicit;
    const rtc = this.rtc = new ScreenRtcReceiver(
      this.join,
      this.rtcSignaling,
      picture => this.drawRtc(picture),
      (stamp, probe, paintedAt) => this.ackRtc(stamp, probe, paintedAt),
      stats => this.updateRtcStats(stats),
      () => this.fallbackRtc(),
      failure => { if (!this.disposed && this.visible) this.update({ rtcProgress: failure, rtcAttemptActive: false }); if (this.rtc === rtc) this.rtcAttemptEnded(); },
      {
        videoElement: this.videoElement,
        audioElement: this.audioElement,
        audioEnabled: this.audioEnabled,
        onAudioState: audio => {
          if (!this.disposed) this.update({ audioAllowed: audio.allowed, audioActive: audio.active, audioReason: audio.reason, rtcHasAudio: this.rtc?.hasAudioChannel === true });
        },
        onAudioStall: () => {
          if (!this.disposed) this.onAudioStall?.();
        },
        onVideoRetire: (video, width, height) => this.snapshotRtcToCanvas(video, width, height),
        canBackgroundUpgrade: () => this.transportPreference !== "tcp" && this.autoGateAllowsUdp()
          && (this.rtcHandover || (!this.controlRequested && !this.state.controlling && !this.state.pending && !this.autoResume))
          && this.visible && !this.disposed,
        canDirectProbe: () => this.transportPreference !== "tcp" && this.autoGateAllowsUdp()
          && !this.controlRequested && !this.state.controlling && !this.state.pending && !this.autoResume && this.visible && !this.disposed,
        commitProbe: (nonce, frameSequence, activate) => this.send({ type: "rtc-promote", nonce, frameSequence, ...(activate ? { activate } : {}) }),
        onTrying: () => {
          if (!this.disposed && this.visible && !this.rtcActive) this.update({ rtcProgress: "trying", rtcAttemptActive: true });
        },
        onInputChannel: open => this.handleRtcInputChannel(open),
      },
    );
    this.rtcAttemptAt = performance.now(); this.rtcAttemptOpen = true;
    this.update({ rtcProgress: "trying", rtcAttemptActive: true, rtcHdDecoderUnavailable: false });
    void rtc.start(this.stream).then(started => {
      if (!started && this.rtc === rtc && this.visible && !this.disposed) this.update({ rtcHdDecoderUnavailable: true, rtcAttemptActive: false });
      if (!started && this.rtc === rtc) this.rtcAttemptEnded();
    });
  }
  /** Updates viewer-side transport preference ("auto" | "udp" | "tcp") in place.
   * Reuses main's #789 handover & #795 fallback mute paths cleanly. */
  setTransportPreference(preference: ScreenTransportPreference): void {
    const next = normalizeScreenTransportPreference(preference);
    if (next !== this.transportPreference) {
      // A user choice starts the Auto quality gate over (count, hold, notice).
      this.transportGate.reset();
      if (this.state.transportGate) this.update({ transportGate: undefined });
    }
    this.transportPreference = next;
    if (this.disposed || this.state.state === "closed") {
      this.update({ transportPreference: next });
      return;
    }
    if (next === "tcp") {
      this.explicitUdpRequested = false;
      if (this.rtcActive) {
        if (!this.rtcHandover) {
          // On legacy Hosts, settle control cleanly before stopping UDP so
          // manual TCP selection does not arm spurious auto-resume.
          if (this.state.controlling || this.lease || this.state.pending || this.controlRequested) {
            this.releaseHeldInputsOnCurrentTransport();
            this.release();
          }
        } else if (this.lease && this.leaseInputTransport === "tcp") {
          this.releaseHeldInputsOnCurrentTransport();
        }
        const activeRtc = this.rtc;
        this.rtc = undefined;
        this.rtcAttemptOpen = false;
        // stop() invokes retire() -> onFallback() -> fallbackRtc(), reusing
        // main's exact handover + audio mute fallback path.
        activeRtc?.stop();
      } else {
        this.rtc?.stop();
        this.rtc = undefined;
        this.rtcAttemptOpen = false;
        this.silenceAudioElement();
      }
      this.update({
        transportPreference: "tcp",
        rtcAttemptActive: false,
        audioActive: false,
        rtcHasAudio: false,
        rtcProgress: this.rtcAllowed ? "waiting" : "not_negotiated",
      });
      return;
    }

    if (next === "udp") {
      this.update({ transportPreference: "udp" });
      if (this.rtcActive) return;
      // #786 interaction: never start UDP during auto-resume on legacy Host.
      if (!this.rtcHandover && this.autoResume) return;
      if (this.rtc) {
        this.explicitUdpRequested = true;
        if (!this.rtc.isActive) {
          this.rtc.retryNow(true);
        }
      } else {
        this.startRtc(true);
      }
      return;
    }

    // Switching to "auto"
    this.explicitUdpRequested = false;
    this.update({ transportPreference: "auto" });
    if (this.rtcActive) return;
    if (!this.rtcHandover && (this.controlRequested || this.state.controlling || this.state.pending || this.autoResume)) {
      if (this.rtc) {
        this.rtc.stop();
        this.rtc = undefined;
        this.rtcAttemptOpen = false;
        this.update({ rtcProgress: this.rtcAllowed ? "waiting" : "not_negotiated", rtcAttemptActive: false });
      }
      return;
    }
    if (this.rtc) {
      if (!this.rtc.isActive) this.rtc.retryNow(false);
    } else {
      this.startRtc(false);
    }
  }
  /** Explicitly retries UDP negotiation when currently on TCP and allowed. */
  retryUdp(): boolean {
    if (this.disposed || this.state.state === "closed" || !this.visible || !this.rtcAllowed || !this.rtcSignaling || !this.stream || this.rtcActive) return false;
    if (this.transportPreference === "tcp") return false;
    // #786 interaction: never start UDP during auto-resume on legacy Host.
    if (!this.rtcHandover && this.autoResume) return false;
    const explicit = this.transportPreference === "udp";
    if (!this.rtcHandover && !explicit && (this.controlRequested || this.state.controlling || this.state.pending)) return false;
    // A user's retry ends the Auto quality gate's hold (the demotion count stays).
    this.transportGate.liftHold();
    if (this.rtc) {
      this.explicitUdpRequested = explicit;
      if (this.rtc.isActive) return true;
      return this.rtc.retryNow(explicit);
    }
    this.startRtc(explicit);
    return !!this.rtc;
  }
  /** Cleanly releases all held keys/buttons on the current input channel (input
   * fence) before rebinding a live control lease to another transport. */
  private releaseHeldInputsOnCurrentTransport() {
    this.clearMove(false);
    this.clearWheel(false);
    const keys = [...this.heldKeys].reverse();
    const buttons = [...this.heldButtons];
    this.heldKeys.clear();
    this.heldButtons.clear();
    if ((!keys.length && !buttons.length) || !this.lease || !this.picture || !this.visible || !this.state.controlling) return;
    const point = this.lastSentPoint ?? { x: 0.5, y: 0.5 };
    if (this.leaseInputTransport === "tcp") {
      for (const code of keys) {
        this.send({
          type: "input",
          desktopId: this.join.session.desktopId,
          displayId: this.join.session.display.id,
          displayRevision: this.join.session.display.revision,
          leaseId: this.lease.id,
          sequence: ++this.sequence,
          frameSequence: this.picture.sequence,
          expiresAt: this.picture.expiresAt,
          event: { kind: "key", code, down: false },
        });
      }
      for (const button of buttons) {
        this.send({
          type: "input",
          desktopId: this.join.session.desktopId,
          displayId: this.join.session.display.id,
          displayRevision: this.join.session.display.revision,
          leaseId: this.lease.id,
          sequence: ++this.sequence,
          frameSequence: this.picture.sequence,
          expiresAt: this.picture.expiresAt,
          event: { kind: "button", x: point.x, y: point.y, button: button as 0 | 1 | 2, down: false, clicks: 1 },
        });
      }
    }
  }
  private handoverInputToTcp() {
    this.clearMove();
    this.clearWheel();
    this.heldKeys.clear();
    this.heldButtons.clear();
    this.leaseInputTransport = "tcp";
    this.metricsTracker.setInputTransport("tcp");
    if (!this.disposed && this.state.controlling) {
      this.update({ inputTransport: "tcp" });
    }
  }
  private handleRtcInputChannel(open: boolean) {
    if (!this.rtcHandover) {
      if (!open || !this.lease || this.leaseInputTransport === "udp_datachannel") {
        this.metricsTracker.setInputTransport(open ? "udp_datachannel" : "tcp");
      }
      if (!open && this.lease && this.leaseInputTransport === "udp_datachannel") {
        // Settle a DataChannel-pinned lease on involuntary channel loss so
        // held keys/buttons lift cleanly; the cause is recorded and bounded
        // auto-resume still applies (see pauseDataChannelControl).
        this.pauseDataChannelControl("screen_transport_fallback");
      }
      return;
    }
    if (open) {
      this.metricsTracker.setInputTransport("udp_datachannel");
      if (this.lease && this.rtcActive && this.leaseInputTransport !== "udp_datachannel") {
        // Fence held TCP inputs, then move active control onto the 8 ms DataChannel.
        this.releaseHeldInputsOnCurrentTransport();
        this.leaseInputTransport = "udp_datachannel";
        this.lastMoveAt = -Infinity;
        this.lastWheelAt = -Infinity;
        if (!this.disposed && this.state.controlling) {
          this.update({ inputTransport: "udp_datachannel" });
        }
      }
    } else {
      this.metricsTracker.setInputTransport("tcp");
      if (this.lease && this.leaseInputTransport === "udp_datachannel") {
        // DataChannel lost: fence held inputs and hand input back to TCP WITHOUT dropping control.
        this.handoverInputToTcp();
      }
    }
  }
  /** The UDP attempt is decided without a picture (every route failed, it never
   * started, or it was stopped): a held Start request goes over TCP now. */
  private rtcAttemptEnded() {
    this.rtcAttemptOpen = false;
    if (!this.disposed && this.state.rtcAttemptActive) this.update({ rtcAttemptActive: false });
    if (this.controlWait && !this.rtcActive) this.settleControlWait();
  }
  private snapshotRtcToCanvas(video: HTMLVideoElement, width: number, height: number) {
    if (this.disposed || width <= 0 || height <= 0 || video.readyState < 2) return;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    const context = this.canvas.getContext("2d", { alpha: false });
    if (context) context.drawImage(video, 0, 0, width, height);
  }
  private drawRtc({ picture, width, height, route, stamp, directVideo }: RtcDraw): boolean {
    if (!this.visible || this.disposed) return false;
    const promotedNow = !this.rtcActive;
    if (!this.rtcActive) {
      if (this.transportPreference === "tcp") {
        this.rtc?.stop(); this.rtc = undefined; this.rtcAttemptOpen = false;
        this.update({ rtcAttemptActive: false });
        return false;
      }
      if (!this.rtcHandover && this.autoResume) {
        this.rtc?.stop(); this.rtc = undefined; this.rtcAttemptOpen = false;
        this.update({ rtcAttemptActive: false });
        return false;
      }
      if (!this.rtcHandover && (this.controlRequested || this.state.controlling || this.state.pending && !this.controlWait)) {
        if (this.transportPreference === "udp" && this.explicitUdpRequested) {
          // Explicit UDP on a legacy Host fences held TCP input and releases
          // control before promoting UDP (the legacy Host revokes it on UDP).
          this.releaseHeldInputsOnCurrentTransport();
          this.release();
        } else {
          this.rtc?.stop(); this.rtc = undefined; this.rtcAttemptOpen = false;
          this.update({ rtcAttemptActive: false });
          return false;
        }
      }
      const expectedGen = this.rtcHandover && this.controlRequested && !this.controlWait
        ? Math.max(this.minimumGeneration, this.controlGeneration)
        : this.minimumGeneration;
      if (!stamp || stamp.streamGeneration !== expectedGen) return false;
      const keepControl = this.rtcHandover && (this.state.controlling || !!this.lease) && !this.controlWait;
      if (keepControl) {
        // Control-safe TCP -> UDP upgrade: fence held TCP inputs before switching video/input.
        this.releaseHeldInputsOnCurrentTransport();
        this.handoverStartedAt = performance.now();
      }
      this.rtcActive = true; this.rtcStartedAt = performance.now(); this.rtcAttemptOpen = false; this.explicitUdpRequested = false;
      this.rtcFallbackHandover = false;
      // A picture painted just before the negotiation deadline still needs a
      // round trip to confirm. Only the first paint can extend this timer.
      if (this.controlWait) {
        const remaining = this.rtcAttemptAt + SCREEN_CONTROL_UPGRADE_WAIT_MS - this.rtcStartedAt;
        this.armControlWait(Math.max(remaining, SCREEN_CONTROL_CONFIRM_GRACE_MS));
      }
      this.clearKeyframeTimer(); this.recoveringKeyframe = false; this.decodeErrors = 0;
      this.clearMove(); this.clearWheel(); this.picture = undefined; this.frames.clear(); this.closeDecoder(); this.stream = undefined; ++this.streamEpoch;
      this.metricsTracker.resetStream(this.minimumGeneration);
      this.transportGate.udpStopped();
      const hasAudio = this.rtc?.hasAudioChannel === true;
      this.update({ fresh: false, rtcAttemptActive: false, transportGate: undefined, rtcVideoActive: directVideo === true, rtcHasAudio: hasAudio, ...(hasAudio && this.state.audioReason === "screen_audio_udp_required" ? { audioReason: undefined } : {}) });
    }
    if (!directVideo) {
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      const context = this.canvas.getContext("2d", { alpha: false });
      if (!context) { this.rtc?.stop(); return false; }
      context.drawImage(picture, 0, 0, width, height);
    }
    if (this.rtcRoute && this.rtcRoute !== route) this.rtcStats = undefined;
    this.rtcRoute = route;
    this.metricsTracker.setRoute(route, { udpRequested: true, udpConnected: true });
    const now = performance.now();
    this.metricsTracker.recordFrameRendered({ nowMs: now });
    const hasAudio = this.rtc?.hasAudioChannel === true;
    if (promotedNow) this.lastMetricsAt = now;
    this.update({ width, height, rtcVideoActive: directVideo === true, rtcHasAudio: hasAudio, ...(promotedNow ? { metrics: this.metricsTracker.snapshot(now) } : {}), ...(hasAudio && this.state.audioReason === "screen_audio_udp_required" ? { audioReason: undefined } : {}) });
    if (stamp) this.ackRtc(stamp);
    return true;
  }
  private ackRtc(stamp: ScreenRtcFrame, probe = false, paintedAt?: number) {
    if (!this.rtcActive || !this.visible || stamp.streamGeneration !== this.minimumGeneration) return;
    if (probe) {
      this.send({ type: "ack", frameSequence: stamp.frameSequence });
      return;
    }
    if (stamp.encoder || stamp.powerEfficient !== undefined) {
      this.metricsTracker.setEncoderImplementation(stamp.encoder, stamp.powerEfficient);
    }
    const now = performance.now();
    const latencyMs = this.estServerNow(paintedAt ?? now) - stamp.captureMs;
    this.metricsTracker.recordFrameLatency(now, latencyMs);
    // Same validity window as the TCP paint path; the gate also drops negatives.
    if (latencyMs <= 30_000) this.transportGate.recordUdp(now, latencyMs);
    this.send({ type: "ack", frameSequence: stamp.frameSequence });
    this.maybeDemoteUdp(now);
  }
  /** Auto with no gate hold, or any explicit choice: UDP may start or upgrade by itself. */
  private autoGateAllowsUdp() {
    return this.transportPreference !== "auto" || this.transportGate.udpAllowed(performance.now());
  }
  /** Auto quality gate: UDP has been clearly slower than TCP for the whole
   * window, so go back to TCP through the same receiver stop -> fallbackRtc()
   * path as choosing TCP, and hold UDP off until `retryAtMs`. Never while a
   * control request or auto-resume is in flight, and never while a legacy
   * (no rtcHandover) Host holds control, since that fallback ends control. */
  private maybeDemoteUdp(now: number) {
    if (this.transportPreference !== "auto" || !this.rtcActive || !this.rtc || this.disposed) return;
    const holdsLease = this.state.controlling || !!this.lease;
    if (this.controlWait || this.state.pending || this.autoResume || (this.controlRequested && !holdsLease)) return;
    if (holdsLease && !this.rtcHandover) return;
    const verdict = this.transportGate.shouldDemote(now);
    if (!verdict) return;
    const { retryAtMs } = this.transportGate.demoted(now);
    // As when choosing TCP on a control-safe Host: lift held TCP inputs first.
    if (this.lease && this.leaseInputTransport === "tcp") this.releaseHeldInputsOnCurrentTransport();
    const activeRtc = this.rtc;
    this.rtc = undefined;
    this.rtcAttemptOpen = false;
    // stop() runs retire() -> onFallback() -> fallbackRtc() synchronously.
    activeRtc.stop();
    if (this.disposed) return;
    this.update({
      transportGate: {
        reason: "udp_slower",
        udpMs: Math.round(verdict.udpMedianMs),
        ...(verdict.tcpBaselineMs !== undefined ? { tcpMs: Math.round(verdict.tcpBaselineMs) } : {}),
        retryAtMs,
      },
      rtcAttemptActive: false,
      rtcProgress: this.rtcAllowed ? "waiting" : "not_negotiated",
    });
  }
  private updateRtcStats(stats: RtcStats) {
    if (!this.rtcActive || !this.state.width || !this.state.height) return;
    const before = this.rtcStats; this.rtcStats = stats;
    this.metricsTracker.recordRtcStats({
      nowMs: performance.now(),
      width: this.state.width,
      height: this.state.height,
      codec: stats.codec,
      bytes: before ? Math.max(0, stats.bytes - before.bytes) : 0,
      dropped: before ? Math.max(0, stats.dropped - before.dropped) : 0,
      decoderImplementation: stats.decoderImplementation,
      powerEfficientDecoder: stats.powerEfficientDecoder,
    });
  }
  private fallbackRtc() {
    // Control-safe UDP -> TCP fallback only applies when rtcHandover was negotiated
    // and an active control lease is already held (never for a held or pending Start request).
    const preserveControl = this.rtcHandover && !this.controlWait && (this.state.controlling || !!this.lease);
    this.transportGate.udpStopped();
    if (preserveControl) {
      this.rtcAttemptOpen = false;
      this.rtcActive = false; this.rtcRoute = undefined; this.rtcStats = undefined; this.picture = undefined;
      this.clearMove(); this.clearWheel(); this.clearKeyframeTimer(); this.recoveringKeyframe = false;
      this.heldKeys.clear(); this.heldButtons.clear();
      this.leaseInputTransport = "tcp";
      this.rtcFallbackHandover = true;
      this.handoverStartedAt = performance.now();
      this.metricsTracker.resetStream(this.minimumGeneration);
      this.metricsTracker.setRoute(this.tcpRoute, { udpRequested: this.udpRequested, udpConnected: false });
      this.metricsTracker.setInputTransport("tcp");
      // Sound only travels over UDP (#761): it stops with the peer and resumes with the next one.
      this.silenceAudioElement();
      if (!this.disposed) {
        this.update({ fresh: false, rtcAttemptActive: false, rtcVideoActive: false, rtcHasAudio: false, audioActive: false, ...(this.state.controlling ? { inputTransport: "tcp" } : {}), metrics: this.metricsTracker.snapshot(performance.now()) });
      }
      return;
    }
    // Otherwise a held Start request counts as control here: its UDP picture is gone, so
    // it ends with the same reason instead of being sent against a later one.
    // Auto-resume only arms or continues if an active lease existed or bounded
    // auto-resume was already armed from an earlier allowlisted loss, never for
    // an ungranted first Start click.
    const hadActiveControl = this.state.controlling || !!this.lease;
    const hadAutoResume = !!this.autoResume;
    const hadControl = hadActiveControl || this.state.pending || this.controlRequested;
    this.clearControlWait(); this.rtcAttemptOpen = false;
    this.rtcActive = false; this.rtcRoute = undefined; this.rtcStats = undefined; this.picture = undefined;
    this.clearMove(); this.clearWheel(); this.clearKeyframeTimer(); this.recoveringKeyframe = false;
    this.heldKeys.clear(); this.heldButtons.clear();
    this.lease = undefined; this.leaseInputTransport = "tcp"; this.rtcFallbackHandover = false; this.handoverStartedAt = undefined;
    this.usedChallenge = ""; this.lastRenewAt = -Infinity; this.controlRequested = false;
    let lastAutoRelease: ScreenAutoRelease | undefined;
    if (hadControl) lastAutoRelease = this.recordAutoRelease("screen_transport_fallback");
    if (hadControl || hadAutoResume) this.pausedReason = "screen_transport_fallback";
    this.metricsTracker.resetStream(this.minimumGeneration);
    this.metricsTracker.setRoute(this.tcpRoute, { udpRequested: this.udpRequested, udpConnected: false });
    this.metricsTracker.setInputTransport("tcp");
    this.silenceAudioElement();
    if (!this.disposed) {
      const now = performance.now();
      const nextState = this.state.state === "controlling" ? "viewing" : this.state.state;
      const autoResumePatch = hadActiveControl || hadAutoResume
        ? this.transitionAutoResumeOnLoss("screen_transport_fallback", now, { state: nextState })
        : this.clearAutoResumeState();
      this.update({ ...(this.state.state === "controlling" ? { state: "viewing" } : {}), fresh: false, controlling: false, pending: false, inputTransport: undefined, ...(hadControl || hadAutoResume ? { reason: "screen_transport_fallback" } : {}), ...(lastAutoRelease ? { lastAutoRelease } : {}), ...autoResumePatch, rtcAttemptActive: false, rtcVideoActive: false, rtcHasAudio: false, audioActive: false, metrics: this.metricsTracker.snapshot(now) });
    }
  }
  private clearKeyframeTimer() { clearTimeout(this.keyframeTimer); this.keyframeTimer = undefined; }
  /** Explicitly requests a fresh IDR keyframe on the TCP route (rate-limited to match Hub cooldown). */
  requestKeyframe(): boolean {
    if (this.disposed || !this.visible || this.rtcActive || !this.port || !this.stream) return false;
    const now = performance.now();
    if (now - this.lastKeyframeRequestAt < KEYFRAME_RECOVERY_COOLDOWN_MS) return false;
    this.lastKeyframeRequestAt = now;
    return this.send({ type: "keyframe" });
  }
  /** Bounded automatic recovery after a transient decoder error/corruption:
   * closes the broken decoder and requests a fresh keyframe (up to 3 consecutive
   * attempts without a healthy decoded frame), failing closed if persistent. */
  private recoverDecoder(errorEpoch: number) {
    if (this.disposed || !this.visible || this.rtcActive || errorEpoch !== this.streamEpoch || this.recoveringKeyframe) return;
    if (++this.decodeErrors > MAX_DECODE_RECOVERY_ATTEMPTS) { this.fail("screen_decode_failed"); return; }
    // A keyframe reset retires the current stream generation on the Host and
    // releases any active control lease silently (`screen_stream_changed`).
    // Pause control explicitly first so the automatic release is recorded and
    // `controlRequested` is cleared cleanly.
    if (this.state.controlling || this.lease || (this.controlRequested && !this.controlWait)) {
      this.pauseControl("screen_decode_failed");
    }
    this.recoveringKeyframe = true;
    this.closeDecoder();
    this.frames.clear();
    this.metricsTracker.recordFrameSkipped(1);
    const now = performance.now(), elapsed = now - this.lastKeyframeRequestAt;
    if (elapsed >= KEYFRAME_RECOVERY_COOLDOWN_MS) {
      this.lastKeyframeRequestAt = now;
      this.send({ type: "keyframe" });
    } else {
      this.clearKeyframeTimer();
      const expectedEpoch = this.streamEpoch;
      this.keyframeTimer = setTimeout(() => {
        this.keyframeTimer = undefined;
        if (this.disposed || !this.visible || this.rtcActive || !this.recoveringKeyframe || this.streamEpoch !== expectedEpoch) return;
        this.lastKeyframeRequestAt = performance.now();
        this.send({ type: "keyframe" });
      }, Math.max(1, Math.ceil(KEYFRAME_RECOVERY_COOLDOWN_MS - elapsed)));
    }
  }
  private async message(value: unknown) {
    if (this.disposed) return;
    if (value instanceof ArrayBuffer) {
      const bytes = new Uint8Array(value), header = readScreenFrame(bytes);
      this.checkQuality(header);
      this.port?.postMessage({ type: "received", sequence: header.sequence });
      if (this.rtcActive) return;
      if (this.recoveringKeyframe || !this.visible || !this.stream || header.streamGeneration !== this.stream.streamGeneration) { this.metricsTracker.recordFrameSkipped(1); return; }
      if (this.decoder?.state !== "configured" || this.frames.size >= this.flight) throw new Error("screen_decoder_congested");
      const receivedAt = performance.now();
      this.metricsTracker.recordFrameReceived({
        sequence: header.sequence,
        streamGeneration: header.streamGeneration,
        bytes: bytes.byteLength,
        width: header.width,
        height: header.height,
        codec: header.codec,
        nowMs: receivedAt,
      });
      this.frames.set(header.sequence, { generation: header.streamGeneration, at: receivedAt, captureMs: header.captureMs });
      try {
        this.decoder.decode(new EncodedVideoChunk({ type: header.key ? "key" : "delta", timestamp: header.sequence, data: bytes.subarray(SCREEN_HEADER_BYTES) }));
      } catch {
        this.recoverDecoder(this.streamEpoch);
      }
      return;
    }
    if (typeof value !== "object" || value === null) throw new Error("screen_protocol_invalid");
    if ((value as { type: string }).type === "native-visibility") {
      if (typeof (value as { visible: unknown }).visible !== "boolean") throw new Error("screen_protocol_invalid");
      this.nativeVisible = (value as { visible: boolean }).visible; this.applyVisibility(); return;
    }
    if ((value as { type: string }).type === "closed") { this.fail(String((value as { reason?: unknown }).reason ?? ""), "screen_channel_closed"); return; }
    // The App refused this document's control request (its window had no focus) and
    // released instead; no lease will come, so return to "Start control".
    if ((value as { type: string }).type === "control-refused") {
      const hadAutoResume = !!this.autoResume;
      this.clearAutoResume();
      if (this.state.pending || hadAutoResume) {
        this.controlRequested = false; this.lease = undefined;
        this.update({ controlling: false, pending: false, autoResuming: false, autoResumeExhausted: false });
      }
      return;
    }
    if ((value as { type: string }).type === "shortcut-key") {
      const item = value as { code?: unknown; down?: unknown; repeat?: unknown; modifiers?: unknown };
      if (typeof item.code === "string" && typeof item.down === "boolean" && this.state.controlling && !this.disposed) {
        this.onNativeShortcutKey?.({
          code: item.code,
          down: item.down,
          repeat: Boolean(item.repeat),
          modifiers: typeof item.modifiers === "number" && Number.isInteger(item.modifiers) ? item.modifiers : 0,
        });
      }
      return;
    }
    if ((value as { type: string }).type === "shortcut-escape") {
      this.release();
      this.onNativeShortcutEscape?.();
      return;
    }
    if ((value as { type: string }).type === "shortcut-capture-state") {
      const item = value as { active?: unknown; reason?: unknown };
      if (typeof item.active === "boolean") {
        this.onNativeShortcutState?.({ active: item.active, reason: typeof item.reason === "string" ? item.reason : undefined });
      }
      return;
    }
    if ((value as { type: string }).type === "stream") {
      const stream = screenStreamSchema.parse(value); this.checkQuality(stream);
      if (stream.streamGeneration < this.minimumGeneration) return;
      if (this.rtcActive) this.rtc?.fallback("media");
      const sameGenerationResize = !!this.stream && stream.streamGeneration === this.stream.streamGeneration
        && stream.codec === this.stream.codec
        && (stream.width !== this.stream.width || stream.height !== this.stream.height)
        && !this.rtcActive && !this.recoveringKeyframe;
      this.clearKeyframeTimer(); this.recoveringKeyframe = false;
      this.minimumGeneration = stream.streamGeneration; const epoch = ++this.streamEpoch;
      this.frames.clear(); this.closeDecoder(); this.stream = stream;
      if (sameGenerationResize) {
        this.clearMove(false);
        this.metricsTracker.setResolution(stream.width, stream.height, stream.codec);
        this.update({ width: stream.width, height: stream.height, metrics: this.metricsTracker.snapshot(performance.now()) });
      } else if (this.rtcHandover && this.rtcFallbackHandover && (this.state.controlling || !!this.lease)) {
        this.clearMove(); this.picture = undefined;
        this.metricsTracker.resetStream(stream.streamGeneration);
        this.metricsTracker.setResolution(stream.width, stream.height, stream.codec);
        this.update({ fresh: false, width: stream.width, height: stream.height });
      } else {
        this.clearMove(); this.picture = undefined;
        if (this.autoResume && !this.autoResume.inFlight) this.clearAutoResumeTimer();
        this.metricsTracker.resetStream(stream.streamGeneration);
        this.metricsTracker.setResolution(stream.width, stream.height, stream.codec);
        this.update({ fresh: false, controlling: false, width: stream.width, height: stream.height });
      }
      const config: VideoDecoderConfig = { codec: stream.codecString, codedWidth: stream.width, codedHeight: stream.height, optimizeForLatency: true, hardwareAcceleration: "no-preference" };
      // isConfigSupported is probed before opening; configure synchronously here
      // so the immediately following ordered binary packet has a ready decoder.
      const decoder = new VideoDecoder({ error: () => this.recoverDecoder(epoch), output: frame => {
        const record = this.frames.get(frame.timestamp);
        try {
          if (!record || record.generation !== this.stream?.streamGeneration || !this.visible || this.disposed || epoch !== this.streamEpoch) return;
          this.decodeErrors = 0;
          if (this.canvas.width !== stream.width) this.canvas.width = stream.width;
          if (this.canvas.height !== stream.height) this.canvas.height = stream.height;
          const context = this.canvas.getContext("2d", { alpha: false }); if (!context) throw new Error("screen_canvas_unavailable"); context.drawImage(frame, 0, 0);
          const sequence = frame.timestamp;
          requestAnimationFrame(() => {
            // The receipt says how long the frame was here (decode, draw, this repaint), so the target can tell the network's share of the round trip.
            if (this.visible && !this.disposed && epoch === this.streamEpoch) {
              const paintAt = performance.now();
              const heldMs = Math.min(SCREEN_HELD_MAX_MS, Math.max(0, Math.round(paintAt - record.at)));
              const estServerNow = this.estServerNow(paintAt);
              const rawLatency = estServerNow - record.captureMs;
              const latencyMs = rawLatency >= 0 && rawLatency <= 30_000 ? Math.max(heldMs, Math.round(rawLatency)) : heldMs;
              this.metricsTracker.recordFrameRendered({ nowMs: paintAt, latencyMs });
              // The gate's TCP baseline uses only capture-to-paint, the quantity UDP samples measure; held-only fallbacks are skipped.
              if (rawLatency >= 0 && rawLatency <= 30_000) this.transportGate.recordTcp(paintAt, Math.round(rawLatency));
              this.frames.delete(sequence);
              this.send({ type: "ack", frameSequence: sequence, ...(this.reportHeld ? { heldMs } : {}) });
              this.tcpPainted = true;
              this.startRtc();
            }
          });
        } catch (error) { this.fail(error instanceof Error ? error.message : "screen_decode_failed", "screen_decode_failed"); } finally { frame.close(); }
      } });
      try { decoder.configure(config); } catch { throw new Error("screen_decode_failed"); }
      this.decoder = decoder; this.startRtc(); return;
    }
    const event = screenViewerEventSchema.parse(value);
    if (event.type === "cursor") {
      if (this.join.localCursor && this.state.controlling && event.sessionId === this.join.session.id && event.leaseId === this.lease?.id) this.update({ pointer: event.shape });
    } else if (event.type === "rtc-frame") {
      const expectedGen = this.rtcHandover && this.controlRequested && !this.controlWait
        ? Math.max(this.minimumGeneration, this.controlGeneration)
        : this.minimumGeneration;
      if (event.sessionId === this.join.session.id && event.generation === this.join.session.generation && event.streamGeneration === expectedGen) this.rtc?.receive(event);
    } else if (event.type === "rtc-promotion") {
      if (!this.visible || event.sessionId !== this.join.session.id || event.generation !== this.join.session.generation) return;
      const selected = event.expiresAt !== undefined && event.streamGeneration === this.minimumGeneration;
      if (!this.rtc?.resolveCommit(event.nonce, event.frameSequence, selected)) return;
      if (selected && event.expiresAt !== undefined) {
        // The superseded relay may have a larger sequence. Only the direct
        // frame that the Host committed can authorize the next control request.
        const now = performance.now();
        const remaining = Math.max(0, Math.min(SCREEN_FRAME_FRESH_MS, event.expiresAt - this.estServerNow(now)));
        this.picture = { sequence: event.frameSequence, expiresAt: event.expiresAt, at: now, localExpiresAt: now + remaining };
        this.update({ fresh: remaining > 0 });
        if (remaining > 0 && this.autoResume && !this.autoResume.inFlight) this.scheduleAutoResume(now);
        if (remaining === 0 && this.controlWait) {
          this.armControlWait(SCREEN_CONTROL_CONFIRM_GRACE_MS);
          return;
        }
      }
      this.settleControlWait();
    } else if (event.type === "frame-ready") {
      const rtc = event.frameSequence >= SCREEN_RTC_SEQUENCE_START;
      if (!this.visible || rtc !== this.rtcActive || event.streamGeneration !== (rtc ? this.minimumGeneration : this.stream?.streamGeneration)) return;
      const now = performance.now();
      const remaining = Math.max(0, Math.min(SCREEN_FRAME_FRESH_MS, event.expiresAt - this.estServerNow(now)));
      if (event.sessionId !== this.join.session.id || event.generation !== this.join.session.generation) return;
      if (rtc && this.rtc?.confirmProbeFrame(event.frameSequence, remaining > 0)) return;
      if (this.picture && event.frameSequence < this.picture.sequence) return;
      this.picture = { sequence: event.frameSequence, expiresAt: event.expiresAt, at: now, localExpiresAt: now + remaining };
      if (remaining > 0) { this.rtcFallbackHandover = false; this.handoverStartedAt = undefined; }
      const hasAudio = rtc && this.rtc?.hasAudioChannel === true;
      this.update({
        fresh: remaining > 0,
        ...(rtc ? { rtcHasAudio: hasAudio } : {}),
        ...(hasAudio && this.state.audioReason === "screen_audio_udp_required" ? { audioReason: undefined } : {}),
      });
      if (rtc) this.rtc?.confirmActiveFrame();
      if (remaining > 0) {
        this.maybeRenew(now);
        if (this.autoResume && !this.autoResume.inFlight) this.scheduleAutoResume(now);
      }
      // The first confirmed UDP picture carries a Start request that waited for it.
      if (remaining > 0 && rtc && this.controlWait) this.settleControlWait();
    } else if (event.type === "state") {
      if (event.session.generation !== this.join.session.generation || event.session.id !== this.join.session.id) throw new Error("screen_session_changed");
      const monoNow = performance.now();
      let reanchoredDelta = 0;
      let oldEstAtReanchor = 0;
      if (event.serverTime !== this.lastServerTime) {
        oldEstAtReanchor = this.estServerNow(monoNow);
        const delta = event.serverTime - oldEstAtReanchor;
        // Re-anchor symmetrically on Host wall-clock jumps (forward or backward)
        // so frame freshness, renewal lead checks, and RTC latency remain accurate.
        if (Math.abs(delta) > 500) {
          this.serverClockEpochMs = event.serverTime;
          this.serverClockMonoMs = monoNow;
          reanchoredDelta = delta;
        }
        this.lastServerTime = event.serverTime;
      }
      const wasControlling = this.state.controlling || !!this.lease || (this.controlRequested && !this.controlWait);
      const heldLease = this.state.controlling || !!this.lease;
      const wasAutoResumeInFlight = !!this.autoResume?.inFlight;
      if (event.streamGeneration && this.stream && event.streamGeneration > this.stream.streamGeneration) { this.clearMove(); this.clearKeyframeTimer(); this.picture = undefined; this.frames.clear(); this.closeDecoder(); this.stream = undefined; ++this.streamEpoch; this.metricsTracker.resetStream(event.streamGeneration); }
      const newerGeneration = !!event.streamGeneration && event.streamGeneration > this.minimumGeneration;
      if (newerGeneration) {
        this.minimumGeneration = event.streamGeneration!;
        if (this.rtcActive) { this.rtcStartedAt = performance.now(); this.picture = undefined; this.clearMove(); ++this.streamEpoch; }
      }
      let pictureFreshUpdate: boolean | undefined;
      if (reanchoredDelta !== 0 && this.picture) {
        // Recompute localExpiresAt when the existing picture was stamped on the
        // post-jump Host clock (e.g. frame-ready arrived before state). Keep a
        // pre-jump picture's monotonic deadline intact so a forward jump does
        // not falsely expire a still-fresh pre-jump frame.
        const ageSincePic = monoNow - this.picture.at;
        const rawOld = this.picture.expiresAt - (oldEstAtReanchor - ageSincePic);
        const rawNew = this.picture.expiresAt - (event.serverTime - ageSincePic);
        const matchesNewClock = reanchoredDelta < 0
          ? rawNew <= SCREEN_FRAME_FRESH_MS + 250
          : rawOld > SCREEN_FRAME_FRESH_MS + 250;
        if (matchesNewClock) {
          const recomputed = Math.max(monoNow, Math.min(this.picture.at + SCREEN_FRAME_FRESH_MS, monoNow + (this.picture.expiresAt - this.estServerNow(monoNow))));
          this.picture = { ...this.picture, localExpiresAt: recomputed };
          pictureFreshUpdate = recomputed > monoNow;
          if (!pictureFreshUpdate) { this.clearMove(); this.clearWheel(); }
        }
      }
      if (!event.session.controlAllowed || !event.lease && !event.controlPending && (event.session.reason || this.state.controlling || !!this.lease)) this.controlRequested = false;
      // A held request has asked the Host for nothing, so an old `reason` says nothing about it; only a withdrawn grant ends it.
      if (!event.session.controlAllowed) this.clearControlWait();
      const now = performance.now();
      const permitted = this.controlRequested && this.visible && (event.streamGeneration ?? 0) >= this.controlGeneration;
      if (permitted && !event.lease && !event.controlPending) this.controlRequested = false;
      let rejectedAutoResume: "cancelled" | "exhausted" | undefined;
      if (wasAutoResumeInFlight && this.autoResume && event.session.state !== "closed" && event.session.controlAllowed) {
        // A focus pause (#777) is not a reason to drop an in-flight reclaim:
        // only leaving the picture, hiding it or the 60 s window rejects it.
        const holdReady = this.autoResumeHoldReady({ state: "viewing", controlAllowed: event.session.controlAllowed });
        const windowExpired = now - this.autoResume.startedAt >= SCREEN_AUTO_RESUME_WINDOW_MS;
        const incomingLease = permitted && !!event.lease;
        const stillPending = this.controlRequested && (!!event.controlPending || !permitted);
        if ((incomingLease || stillPending) && (!holdReady || windowExpired)) {
          rejectedAutoResume = !holdReady ? "cancelled" : "exhausted";
          this.controlRequested = false;
          this.clearControlWait();
          this.clearAutoResume();
          this.send({ type: "release" });
        }
      }
      const lease = !rejectedAutoResume && permitted ? event.lease : undefined;
      if (!lease) { this.rtcFallbackHandover = false; this.handoverStartedAt = undefined; }
      // The Hub restarted TCP at a newer generation and kept this lease (it
      // closed a UDP attempt that had stamped a frame): a handover, not a
      // release. Keep control through the new stream until its first picture,
      // bounded by the handover stale check; held input was lifted by the reset.
      if (this.rtcHandover && newerGeneration && !this.rtcActive && lease && lease.id === this.lease?.id) {
        this.heldKeys.clear(); this.heldButtons.clear();
        this.rtcFallbackHandover = true; this.handoverStartedAt ??= performance.now();
      }
      const leaseChanged = lease?.id !== this.lease?.id;
      if (leaseChanged) {
        this.inputPaused = false;
        this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear(); this.lastRenewAt = -Infinity;
        this.sequence = 0;
        this.leaseInputTransport = lease && this.rtcActive && this.rtc?.inputOpen ? "udp_datachannel" : "tcp";
        if (this.rtcActive) this.metricsTracker.setInputTransport(lease ? this.leaseInputTransport : (this.rtc?.inputOpen ? "udp_datachannel" : "tcp"));
      }
      this.lease = lease;
      const controlling = !!lease && event.session.state === "controlling";
      const pending = !!this.controlWait || this.controlRequested && (!!event.controlPending || !permitted);
      if (controlling || event.session.reason || event.session.state === "closed" || !event.session.controlAllowed) this.pausedReason = undefined;
      const reason = event.session.reason ?? (controlling ? undefined : this.pausedReason);
      // The Host clears `reason` for a release it made itself on a stream
      // reset (`screen_stream_changed`); our own Stop has already dropped the
      // lease here, so a held lease that ends without a reason is that reset.
      const autoStopReason = wasControlling && !controlling && !pending && event.session.reason && event.session.reason !== "screen_control_stopped"
        ? event.session.reason
        : heldLease && !event.lease && !controlling && !pending && !event.session.reason && event.session.state !== "closed"
          ? "screen_stream_changed"
          : undefined;
      const lastAutoRelease = autoStopReason ? this.recordAutoRelease(autoStopReason) : undefined;
      const nextState = event.session.state === "controlling" && !controlling ? "viewing" : event.session.state;
      let autoResumePatch: Partial<Pick<ViewerState, "autoResuming" | "autoResumeExhausted">> = {};
      if (rejectedAutoResume) {
        autoResumePatch = { autoResuming: false, autoResumeExhausted: rejectedAutoResume === "exhausted" };
      } else if (event.session.state === "closed" || !event.session.controlAllowed || controlling) {
        const reclaimed = controlling ? this.autoResume : undefined;
        autoResumePatch = this.clearAutoResumeState();
        if (reclaimed) this.autoResumeEpisode = { startedAt: reclaimed.startedAt, attempts: reclaimed.attempts, heldSince: now };
      } else if (!pending) {
        if (heldLease || wasAutoResumeInFlight) {
          // The Host ends a held lease without a reason only when it resets the
          // stream (`screen_stream_changed`); our own Stop drops the lease first.
          const lossReason = event.session.reason ?? (heldLease && !event.lease ? "screen_stream_changed" : undefined);
          autoResumePatch = this.transitionAutoResumeOnLoss(lossReason, now, {
            state: nextState,
            controlAllowed: event.session.controlAllowed,
          });
        } else if (this.autoResume && event.session.reason && !isAutoResumeEligibleReason(event.session.reason)) {
          autoResumePatch = this.clearAutoResumeState();
        } else if (this.state.autoResumeExhausted && event.session.reason && !isAutoResumeEligibleReason(event.session.reason)) {
          autoResumePatch = { autoResumeExhausted: false };
        }
      }
      this.update({ ...(leaseChanged ? { pointer: lease && this.join.localCursor ? "embedded" : undefined, inputPaused: false } : {}),
        state: nextState, reason, ...(lastAutoRelease ? { lastAutoRelease } : {}), controlAllowed: event.session.controlAllowed, controlling, inputTransport: controlling ? this.leaseInputTransport : undefined,
        pending, ...(!this.picture ? { fresh: false } : pictureFreshUpdate !== undefined ? { fresh: pictureFreshUpdate } : {}), ...autoResumePatch });
      if (this.autoResume && !this.autoResume.inFlight) {
        if (!this.picture) this.clearAutoResumeTimer();
        else if (this.state.fresh && this.pictureFresh(now)) this.scheduleAutoResume(now);
      }
      if (event.session.state === "closed") { this.update({ fresh: false, controlling: false, pending: false, autoResuming: false, autoResumeExhausted: false }); this.dispose(); }
      else if (reanchoredDelta !== 0 && this.pictureFresh(monoNow)) this.maybeRenew(monoNow);
    }
  }
  control() {
    if (!this.state.controlAllowed || !this.picture || !this.state.fresh || !this.pictureFresh(performance.now()) || !this.visible || this.state.pending) return;
    this.clearAutoResume(); this.autoResumeEpisode = undefined;
    this.canvas.focus(); this.pausedReason = undefined;
    // A UDP attempt still in flight gets the rest of its budget before this
    // click commits the lease to a route. One click is one request: it is
    // sent once, on UDP if that picture arrives and is confirmed in time, on
    // TCP otherwise; automatic reclaim only runs after a granted lease drops
    // for an explicitly allowlisted transient reason while focused (or while
    // input is paused for window blur), and sends only with input focus.
    const wait = this.rtc && !this.rtcActive && this.rtcAttemptOpen ? this.rtcAttemptAt + SCREEN_CONTROL_UPGRADE_WAIT_MS - performance.now() : 0;
    if (this.rtc?.committingProbe || wait > 0) {
      this.armControlWait(this.rtc?.committingProbe ? SCREEN_CONTROL_UPGRADE_WAIT_MS : wait);
      this.update({ controlling: false, pending: true, autoResuming: false, autoResumeExhausted: false, reason: undefined });
      return;
    }
    this.requestControl();
  }
  /** Asks the Host for control against the current picture. */
  private requestControl() {
    this.clearControlWait();
    if (!this.rtcHandover && !this.rtcActive && this.rtc) {
      // Never let a background speculative UDP probe finish mid-control and drop the TCP lease on legacy peers.
      this.rtc.stop(); this.rtc = undefined; this.rtcAttemptOpen = false;
      this.update({ rtcProgress: "waiting", rtcAttemptActive: false });
    } else if (this.rtcActive && this.rtc) {
      // Avoid dual-stream relay->direct probe load mid-lease without pinning TCP.
      this.rtc.cancelProbe();
    }
    this.controlRequested = true; this.controlGeneration = this.minimumGeneration + 1; this.lease = undefined; this.rtcFallbackHandover = false; this.handoverStartedAt = undefined; this.heldKeys.clear(); this.heldButtons.clear(); this.lastRenewAt = -Infinity;
    this.update({ controlling: false, pending: true, autoResuming: !!this.autoResume, autoResumeExhausted: false, reason: undefined }); this.send({ type: "control", frameSequence: this.picture!.sequence });
  }
  /** Whether an auto-resume episode, and a reclaim already in flight, may go
   * on: the session is open, visible and may control, and the canvas has input
   * focus or is in a focus pause (#777: the window lost OS focus, e.g. to
   * another monitor, while the canvas keeps its focus slot; the same condition
   * under which a held lease keeps renewing). A focus pause is not a Stop.
   * Leaving the picture or hiding it still ends the episode. */
  private autoResumeHoldReady(overrides?: { state?: string; controlAllowed?: boolean }): boolean {
    const state = overrides?.state ?? this.state.state;
    const controlAllowed = overrides?.controlAllowed ?? this.state.controlAllowed;
    if (this.disposed || !this.port || !this.visible || state === "closed" || !controlAllowed) return false;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
    return this.focused() || this.canRenew();
  }
  /** Whether a new automatic control request may be sent now: it needs real
   * input focus, because the App refuses `control` from an unfocused window.
   * During a focus pause a due attempt waits (`awaitingFocus`) instead of
   * being spent or ending the episode; the 60 s window keeps running. */
  private autoResumeSendReady(): boolean {
    if (!this.autoResumeHoldReady()) return false;
    if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) return false;
    return this.focused();
  }
  private clearAutoResumeTimer() {
    if (this.autoResume?.timer) {
      clearTimeout(this.autoResume.timer);
      this.autoResume.timer = undefined;
    }
  }
  private clearAutoResume() {
    this.clearAutoResumeTimer();
    this.autoResume = undefined;
  }
  private clearAutoResumeState(): Partial<Pick<ViewerState, "autoResuming" | "autoResumeExhausted">> {
    const had = !!this.autoResume || !!this.state.autoResuming || !!this.state.autoResumeExhausted;
    this.clearAutoResume();
    return had ? { autoResuming: false, autoResumeExhausted: false } : {};
  }
  private transitionAutoResumeOnLoss(
    reason: string | undefined,
    now: number,
    overrides?: { state?: string; controlAllowed?: boolean },
  ): Partial<Pick<ViewerState, "autoResuming" | "autoResumeExhausted">> {
    if (!isAutoResumeEligibleReason(reason) || !this.autoResumeHoldReady(overrides)) {
      return this.clearAutoResumeState();
    }
    let current = this.autoResume;
    if (current) {
      this.clearAutoResumeTimer();
      current.inFlight = false;
      current.reason = reason!;
    } else {
      // A loss before the reclaimed lease was held SCREEN_AUTO_RESUME_STABLE_MS
      // continues that episode: same attempts, same 60 s window.
      const episode = this.autoResumeEpisode;
      const carry = episode && now - episode.heldSince < SCREEN_AUTO_RESUME_STABLE_MS ? episode : undefined;
      current = this.autoResume = { reason: reason!, startedAt: carry?.startedAt ?? now, attempts: carry?.attempts ?? 0, inFlight: false };
    }
    this.autoResumeEpisode = undefined;
    if (now - current.startedAt >= SCREEN_AUTO_RESUME_WINDOW_MS || current.attempts >= SCREEN_AUTO_RESUME_MAX_ATTEMPTS || !this.autoResumeBudgetLeft(now)) {
      this.clearAutoResume();
      return { autoResuming: false, autoResumeExhausted: true };
    }
    return { autoResuming: true, autoResumeExhausted: false };
  }
  private autoResumeBudgetLeft(now: number) {
    this.autoResumeRequests = this.autoResumeRequests.filter(at => now - at < SCREEN_AUTO_RESUME_GLOBAL_WINDOW_MS);
    return this.autoResumeRequests.length < SCREEN_AUTO_RESUME_GLOBAL_MAX;
  }
  private scheduleAutoResume(now = performance.now()) {
    const pending = this.autoResume;
    // While an attempt waits for focus, the 250 ms tick sends it once focus returns.
    if (!pending || pending.inFlight || pending.timer || pending.awaitingFocus) return;
    if (!this.autoResumeHoldReady()) {
      this.cancelAutoResume(true);
      return;
    }
    const elapsed = now - pending.startedAt;
    if (elapsed >= SCREEN_AUTO_RESUME_WINDOW_MS || pending.attempts >= SCREEN_AUTO_RESUME_MAX_ATTEMPTS) {
      this.exhaustAutoResume();
      return;
    }
    if (!this.picture || !this.state.fresh || !this.pictureFresh(now)) return;
    const delay = SCREEN_AUTO_RESUME_BACKOFF_MS[pending.attempts];
    if (delay === undefined) {
      this.exhaustAutoResume();
      return;
    }
    const remainingWindow = SCREEN_AUTO_RESUME_WINDOW_MS - elapsed;
    if (delay >= remainingWindow) {
      pending.timer = setTimeout(() => {
        if (this.autoResume !== pending) return;
        pending.timer = undefined;
        this.exhaustAutoResume();
      }, Math.max(0, remainingWindow));
      return;
    }
    pending.timer = setTimeout(() => {
      if (this.autoResume !== pending) return;
      pending.timer = undefined;
      this.attemptAutoResume();
    }, delay);
  }
  private attemptAutoResume() {
    const pending = this.autoResume;
    if (!pending || pending.inFlight) return;
    const now = performance.now();
    if (!this.autoResumeHoldReady()) {
      this.cancelAutoResume(true);
      return;
    }
    if (now - pending.startedAt >= SCREEN_AUTO_RESUME_WINDOW_MS || pending.attempts >= SCREEN_AUTO_RESUME_MAX_ATTEMPTS) {
      this.exhaustAutoResume();
      return;
    }
    if (!this.autoResumeSendReady()) {
      pending.awaitingFocus = true;
      return;
    }
    pending.awaitingFocus = false;
    if (!this.picture || !this.state.fresh || !this.pictureFresh(now) || this.state.controlling || this.state.pending) return;
    if (!this.autoResumeBudgetLeft(now)) {
      this.exhaustAutoResume();
      return;
    }
    pending.attempts += 1;
    this.autoResumeRequests.push(now);
    pending.inFlight = true;
    this.pausedReason = undefined;
    this.requestControl();
    if (this.autoResume === pending && pending.inFlight) {
      const remainingWindow = Math.max(0, SCREEN_AUTO_RESUME_WINDOW_MS - (now - pending.startedAt));
      pending.timer = setTimeout(() => {
        if (this.autoResume !== pending) return;
        pending.timer = undefined;
        this.exhaustAutoResume();
      }, remainingWindow);
    }
  }
  private cancelAutoResume(notify = true) {
    const pending = this.autoResume;
    this.clearAutoResume();
    const abortInFlight = !!pending?.inFlight;
    if (abortInFlight) {
      this.clearControlWait();
      this.controlRequested = false;
      this.lease = undefined;
      this.send({ type: "release" });
    }
    if (notify && (pending || this.state.autoResuming || this.state.autoResumeExhausted || abortInFlight)) {
      this.update({
        ...(abortInFlight ? { controlling: false, pending: false } : {}),
        autoResuming: false,
        autoResumeExhausted: false,
      });
    }
  }
  private exhaustAutoResume() {
    const pending = this.autoResume;
    this.clearAutoResume();
    const abortInFlight = !!pending?.inFlight;
    if (abortInFlight) {
      this.clearControlWait();
      this.controlRequested = false;
      this.lease = undefined;
      this.send({ type: "release" });
    }
    this.update({
      ...(abortInFlight ? { controlling: false, pending: false } : {}),
      autoResuming: false,
      autoResumeExhausted: true,
    });
  }
  private armControlWait(waitMs: number) {
    this.clearControlWait();
    this.controlWait = { timer: setTimeout(() => {
      // TCP was retired on first UDP paint. If confirmation never arrived,
      // recover the TCP picture and discard this click with the retired route.
      if (this.rtcActive && !this.pictureFresh(performance.now())) this.rtc?.fallback("media");
      this.settleControlWait();
    }, waitMs) };
  }
  /** Decides a held Start request now: sent against the current picture when
   * the viewer could still press Start on it (control allowed, visible, a
   * fresh picture, input focus), otherwise dropped. It is never kept for a
   * later picture the person did not click on. */
  private settleControlWait() {
    if (!this.controlWait || this.rtc?.committingProbe) return;
    if (!this.disposed && this.state.controlAllowed && this.visible && this.picture && this.state.fresh && this.pictureFresh(performance.now()) && this.focused()) this.requestControl();
    else this.cancelControlWait();
  }
  private clearControlWait() { clearTimeout(this.controlWait?.timer); this.controlWait = undefined; }
  private cancelControlWait() { if (!this.controlWait) return; this.clearControlWait(); this.update({ pending: false }); }
  /** Pauses forwarding local input when the window loses focus (e.g. clicking
   * another monitor) while keeping and renewing the active control lease.
   * Lifts every held key and mouse button immediately so nothing stays stuck. */
  pauseInput() {
    if (this.disposed || this.state.state === "closed") return;
    if (!this.state.controlling || !this.lease) {
      // An automatic reclaim already sent is not a manual Start: a focus pause
      // keeps it, and a lease it brings pauses input like any held lease.
      // Only an explicit Stop (release), dispose or close cancels auto-resume.
      if (this.autoResume?.inFlight) return;
      if (this.controlWait || this.controlRequested) this.release();
      return;
    }
    this.clearMove(false); this.clearWheel();
    if (!this.liftHeldInputs()) return;
    this.clearMove();
    if (!this.inputPaused || !this.state.inputPaused) {
      this.inputPaused = true;
      this.update({ inputPaused: true });
    }
  }
  /** Resumes forwarding input on the existing lease once focus returns to the canvas. */
  resumeInput() {
    if (this.disposed || !this.inputPaused) return false;
    if (!this.state.controlling || !this.lease || !this.visible || !this.inputActive(this.canvas)) return false;
    this.inputPaused = false;
    this.update({ inputPaused: false });
    return true;
  }
  private liftHeldInputs() {
    if (!this.heldKeys.size && !this.heldButtons.size) return true;
    if (!this.picture) { this.release(); return false; }
    const keys = [...this.heldKeys].reverse();
    const orderedKeys = [...keys.filter(code => !screenIsModifier(code)), ...keys.filter(code => screenIsModifier(code))];
    for (const code of orderedKeys) {
      if (!this.lease) return false;
      // A DataChannel -> TCP handover mid-loop already lifted the rest (#789).
      // A send that settled the lease itself (legacy DataChannel loss, which
      // records the cause and arms auto-resume) is not escalated to a Stop.
      if (!this.heldKeys.has(code)) continue;
      if (!this.sendInput({ kind: "key", code, down: false }, false, true)) { if (this.lease) this.release(); return false; }
    }
    const pos = this.lastSentPoint ?? { x: 0, y: 0 };
    for (const button of [...this.heldButtons].reverse()) {
      if (!this.lease) return false;
      if (!this.heldButtons.has(button)) continue;
      if (!this.sendInput({ kind: "button", x: pos.x, y: pos.y, button: button as 0 | 1 | 2, down: false, clicks: 1 }, false, true)) { if (this.lease) this.release(); return false; }
    }
    return !!this.lease;
  }
  release() {
    if (this.disposed || this.state.state === "closed") return;
    if (this.fullscreenShortcuts) { this.fullscreenShortcuts = false; this.send({ type: "fullscreen-shortcuts", enabled: false }); }
    this.clearAutoResume(); this.autoResumeEpisode = undefined;
    this.clearControlWait(); this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear(); this.pausedReason = undefined; this.controlRequested = false; this.rtcFallbackHandover = false; this.handoverStartedAt = undefined; this.send({ type: "release" }); this.lease = undefined; this.leaseInputTransport = "tcp"; if (this.rtcActive) this.metricsTracker.setInputTransport(this.rtc?.inputOpen ? "udp_datachannel" : "tcp"); this.usedChallenge = ""; this.lastRenewAt = -Infinity; this.update({ ...(this.state.state === "controlling" ? { state: "viewing" } : {}), controlling: false, pending: false, inputTransport: undefined, autoResuming: false, autoResumeExhausted: false, reason: undefined }); }
  /** Turning sound on now reconnects a UDP peer that has no audio line, which
   * ends control, unless the UDP/TCP handover (#789) keeps a held lease on TCP
   * until the new peer takes over (the same condition as `fallbackRtc`). */
  get audioEnableEndsControl(): boolean {
    if (!this.rtc || !this.rtcActive || this.rtc.hasAudioChannel || this.state.audioAllowed !== true) return false;
    if (this.rtcHandover && !this.controlWait && (this.state.controlling || !!this.lease)) return false;
    return this.state.controlling || this.state.pending || this.controlRequested;
  }
  async setAudioEnabled(enabled: boolean): Promise<ScreenRtcAudioResult | undefined> {
    this.audioEnabled = enabled === true;
    if (!this.audioEnabled) {
      this.silenceAudioElement();
      this.update({ audioActive: false, audioReason: undefined });
    } else {
      this.update({ audioReason: undefined });
      if (this.audioEnableEndsControl) this.release();
    }
    if (!this.rtc) {
      return { allowed: this.state.audioAllowed !== false, active: false, ...(enabled ? { reason: this.state.audioAllowed === false ? "screen_audio_not_allowed" : "screen_audio_udp_required" } : {}) };
    }
    return await this.rtc.setAudioEnabled(this.audioEnabled);
  }
  syncAudioStatus(audioStatus?: ScreenStatus["audioStatus"]): void {
    if (this.disposed || !audioStatus) return;
    const sessionId = this.join.session.id;
    const sessionActive = audioStatus.activeSessionIds?.includes(sessionId) === true;
    const sessionReason = audioStatus.sessionReasons?.[sessionId];
    const allowed = audioStatus.allowed && audioStatus.targetSupported;
    if (!allowed) {
      const reason: ScreenRtcAudioReason = !audioStatus.targetSupported ? "screen_audio_unsupported" : "screen_audio_not_allowed";
      this.silenceAudioElement();
      this.rtc?.syncExternalAudioState({ allowed: false, active: false, reason });
      this.update({ audioAllowed: false, audioActive: false, audioReason: reason });
      return;
    }
    if (this.state.audioAllowed === false) {
      this.update({
        audioAllowed: this.rtcAllowed ? true : undefined,
        ...(this.state.audioReason === "screen_audio_not_allowed" || this.state.audioReason === "screen_audio_unsupported" ? { audioReason: undefined } : {}),
      });
    }
    if (this.rtc) {
      if (this.rtc.isAudioPending) return;
      const lostActive = this.state.audioActive === true && !sessionActive;
      const effectiveReason = !sessionActive
        ? (sessionReason === "screen_audio_udp_required" && this.rtcActive && this.rtc.hasAudioChannel
          ? undefined
          : (sessionReason ?? (lostActive ? "screen_audio_capture_ended" : undefined)))
        : undefined;
      if (lostActive || (effectiveReason && !sessionActive)) {
        this.silenceAudioElement();
        this.rtc.syncExternalAudioState({ allowed: true, active: false, reason: effectiveReason });
        this.update({ audioAllowed: true, audioActive: false, audioReason: effectiveReason });
      } else {
        this.rtc.syncExternalAudioState({ allowed: true, active: sessionActive });
      }
    }
  }
  setAudioOutput(opts: { visible?: boolean }): void {
    if (opts.visible === false) {
      this.silenceAudioElement();
      this.update({ audioActive: false });
    }
    this.rtc?.setAudioOutput(opts);
  }
  private silenceAudioElement(): void {
    const el = this.audioElement;
    if (!el) return;
    try { el.pause?.(); } catch { /* ignore */ }
    el.muted = true;
    try { el.srcObject = null; } catch { /* ignore */ }
  }
  visibility(visible: boolean) { this.requestedVisible = visible; this.applyVisibility(); }
  private applyVisibility() {
    const visible = this.requestedVisible && this.nativeVisible;
    if (this.visible === visible) return;
    this.visible = visible; this.release();
    if (!visible) { this.rtc?.setAudioOutput({ visible: false }); this.silenceAudioElement(); this.rtc?.stop(); this.rtc = undefined; this.tcpPainted = false; }
    this.stream = undefined; this.closeDecoder(); this.clearKeyframeTimer(); this.recoveringKeyframe = false; ++this.streamEpoch; this.picture = undefined; this.frames.clear();
    this.metricsTracker.resetStream(this.minimumGeneration);
    this.sendVisibility();
    this.update({ fresh: false, rtcAttemptActive: false, rtcVideoActive: false, rtcHasAudio: false, audioActive: false, rtcProgress: this.rtcAllowed ? "waiting" : "not_negotiated", rtcHdDecoderUnavailable: false });
  }
  private moveIntervalMs() {
    return this.leaseInputTransport === "udp_datachannel" ? DC_POINTER_MOVE_INTERVAL_MS : TCP_POINTER_MOVE_INTERVAL_MS;
  }
  private wheelCoalesceMs() {
    return this.leaseInputTransport === "udp_datachannel" ? DC_WHEEL_COALESCE_MS : TCP_WHEEL_COALESCE_MS;
  }
  /** Shared session-wide client budget for ephemeral TCP input (move + wheel)
   * so simultaneous movement and scrolling stay well below both legacy (120/s)
   * and current (135/s) Hub rate limits, leaving headroom for stateful keys,
   * buttons, renewals, and release commands. */
  private takeTcpEphemeralToken(now: number, force = false): number {
    if (this.tcpEphemeralAt === -Infinity) {
      this.tcpEphemeralAt = now;
      this.tcpEphemeralTokens = TCP_EPHEMERAL_BURST;
    } else {
      this.tcpEphemeralTokens = Math.min(
        TCP_EPHEMERAL_BURST,
        this.tcpEphemeralTokens + Math.max(0, now - this.tcpEphemeralAt) * TCP_EPHEMERAL_RATE_PER_MS,
      );
      this.tcpEphemeralAt = now;
    }
    if (force) {
      this.tcpEphemeralTokens = Math.max(0, this.tcpEphemeralTokens - 1);
      return 0;
    }
    if (this.tcpEphemeralTokens >= 1) {
      this.tcpEphemeralTokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - this.tcpEphemeralTokens) / TCP_EPHEMERAL_RATE_PER_MS));
  }
  wheel(event: Extract<ScreenInputEvent, { kind: "wheel" }>) {
    if (!this.canInput() || !this.lease) return;
    const previous = this.pendingWheel?.leaseId === this.lease.id && this.pendingWheel.epoch === this.streamEpoch ? this.pendingWheel.event : undefined;
    const dx = (previous?.dx ?? 0) + event.dx;
    const dy = (previous?.dy ?? 0) + event.dy;
    if (!previous && dx === 0 && dy === 0) return;
    this.pendingWheel = { leaseId: this.lease.id, epoch: this.streamEpoch, event: { ...event, dx, dy } };
    const wait = this.wheelCoalesceMs() - (performance.now() - this.lastWheelAt);
    if (wait <= 0 && !this.wheelTimer) this.flushWheel();
    else this.wheelTimer ??= setTimeout(() => this.flushWheel(), Math.max(1, wait));
  }
  private flushWheel() {
    const pending = this.pendingWheel;
    this.wheelTimer = undefined;
    if (!pending || pending.leaseId !== this.lease?.id || pending.epoch !== this.streamEpoch || !this.canInput()) {
      this.pendingWheel = undefined;
      return;
    }
    if (pending.event.dx === 0 && pending.event.dy === 0) {
      this.pendingWheel = undefined;
      return;
    }
    const now = performance.now();
    if (this.leaseInputTransport === "tcp") {
      const wait = this.takeTcpEphemeralToken(now);
      if (wait > 0) {
        this.wheelTimer = setTimeout(() => this.flushWheel(), wait);
        return;
      }
    }
    const sendDx = Math.max(-2000, Math.min(2000, pending.event.dx));
    const sendDy = Math.max(-2000, Math.min(2000, pending.event.dy));
    const remDx = pending.event.dx - sendDx;
    const remDy = pending.event.dy - sendDy;
    this.pendingWheel = undefined;
    const sent = this.sendInput({ ...pending.event, dx: sendDx, dy: sendDy });
    if (sent) {
      this.lastWheelAt = now;
      if (remDx !== 0 || remDy !== 0) {
        this.pendingWheel = { ...pending, event: { ...pending.event, dx: remDx, dy: remDy } };
        this.wheelTimer = setTimeout(() => this.flushWheel(), this.wheelCoalesceMs());
      }
    } else if (this.canInput()) {
      this.pendingWheel = pending;
      this.wheelTimer = setTimeout(() => this.flushWheel(), this.wheelCoalesceMs());
    }
  }
  private clearWheel(resetRate = true) { clearTimeout(this.wheelTimer); this.wheelTimer = undefined; this.pendingWheel = undefined; if (resetRate) this.lastWheelAt = -Infinity; }
  private clearMove(resetRate = true) { clearTimeout(this.moveTimer); this.moveTimer = undefined; this.pendingMove = undefined; if (resetRate) { this.lastMoveAt = -Infinity; this.lastSentPoint = undefined; } }
  private flushMove(force = false, critical = false) {
    const pending = this.pendingMove;
    if (!pending || pending.leaseId !== this.lease?.id || pending.epoch !== this.streamEpoch || !this.canInput()) {
      this.clearMove(false);
      return;
    }
    const now = performance.now();
    if (this.leaseInputTransport === "tcp") {
      const wait = this.takeTcpEphemeralToken(now, force);
      if (wait > 0) {
        clearTimeout(this.moveTimer);
        this.moveTimer = setTimeout(() => this.flushMove(), wait);
        return;
      }
    }
    this.clearMove(false);
    let event: Extract<ScreenInputEvent, { kind: "move" }>;
    if ("kind" in pending.event) event = pending.event;
    else {
      // Measure once per sent move, not once per raw pointer event.
      const bounds = this.canvas.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      event = { kind: "move", x: Math.max(0, Math.min(1, (pending.event.clientX - bounds.left) / bounds.width)),
        y: Math.max(0, Math.min(1, (pending.event.clientY - bounds.top) / bounds.height)) };
    }
    if (this.sendInput(event, critical)) this.lastMoveAt = now;
  }
  private canInput() { return !this.disposed && !!this.lease && this.pictureFresh(performance.now()) && this.visible && this.state.controlling && this.state.fresh && this.focused(); }
  private canLiftHeldInput(event: ScreenInputEvent) {
    if ((event.kind !== "key" && event.kind !== "button") || event.down) return false;
    const held = event.kind === "key" ? this.heldKeys.has(event.code) : this.heldButtons.has(event.button);
    return held && !this.disposed && !!this.lease && !!this.picture && this.visible && this.state.controlling;
  }
  private canReleaseInput(event: ScreenInputEvent) {
    return this.canLiftHeldInput(event) && this.focused();
  }
  pointerMove(position: { clientX: number; clientY: number }) { return this.queueMove({ clientX: position.clientX, clientY: position.clientY }); }
  private queueMove(event: NonNullable<RemoteScreenViewer["pendingMove"]>["event"]) {
    if (!this.canInput()) return false;
    // Keep pointer movement responsive (~120 Hz on DataChannel; 32 ms paced on
    // TCP to stay within Hub rate budgets), including the final position when
    // the pointer stops. The first move and button/key edges stay immediate.
    this.pendingMove = { event: { ...event }, leaseId: this.lease!.id, epoch: this.streamEpoch };
    const wait = this.moveIntervalMs() - (performance.now() - this.lastMoveAt);
    if (wait <= 0 && !this.moveTimer) this.flushMove();
    else this.moveTimer ??= setTimeout(() => this.flushMove(), Math.max(1, wait));
    return true;
  }
  input(event: ScreenInputEvent) {
    if (this.canReleaseInput(event)) {
      if (this.canInput()) {
        if (event.kind === "button") {
          this.clearMove(false);
          if (!this.lastSentPoint || this.lastSentPoint.x !== event.x || this.lastSentPoint.y !== event.y) {
            this.pendingMove = { event: { kind: "move", x: event.x, y: event.y }, leaseId: this.lease!.id, epoch: this.streamEpoch };
            this.flushMove(true, true);
          }
        } else {
          this.flushMove(true);
        }
      } else {
        this.clearMove(false);
      }
      return this.sendInput(event);
    }
    if (!this.canInput()) return false;
    if (event.kind === "move") return this.queueMove(event);
    if (event.kind === "wheel") { this.wheel(event); return true; }
    // Stateful button/key/text bypass the TCP ephemeral budget so press/release
    // edges never stall behind move/wheel bursts, flushing the final pointer
    // position right before the click or keystroke.
    this.flushMove(true);
    return this.sendInput(event);
  }
  private sendInput(event: ScreenInputEvent, critical = false, allowUnfocusedRelease = false) {
    const isRelease = (event.kind === "key" || event.kind === "button") && !event.down;
    const allowed = allowUnfocusedRelease ? this.canLiftHeldInput(event) : (this.canReleaseInput(event) || this.canInput());
    if (!this.lease || !this.picture || !allowed) return false;
    if (this.leaseInputTransport === "udp_datachannel") {
      const ephemeral = !critical && (event.kind === "move" || event.kind === "wheel");
      const sequence = this.sequence + 1;
      const payload = {
        type: "input",
        sessionId: this.join.session.id,
        generation: this.join.session.generation,
        desktopId: this.join.session.desktopId,
        displayId: this.join.session.display.id,
        displayRevision: this.join.session.display.revision,
        leaseId: this.lease.id,
        sequence,
        frameSequence: this.picture.sequence,
        expiresAt: this.picture.expiresAt,
        event,
      };
      const outcome = this.rtcActive && DC_INPUT_KINDS.has(event.kind) && this.rtc
        ? this.rtc.sendInput(payload, ephemeral)
        : "closed";
      if (outcome === "sent") {
        if (event.kind === "key") { if (event.down) this.heldKeys.add(event.code); else this.heldKeys.delete(event.code); }
        else if (event.kind === "button") { if (event.down) this.heldButtons.add(event.button); else this.heldButtons.delete(event.button); }
        this.sequence = sequence;
        if (event.kind === "move" || event.kind === "button") this.lastSentPoint = { x: event.x, y: event.y };
        return true;
      }
      if (outcome === "dropped") return false;
      if (!this.rtcHandover) {
        // Legacy peer: settle the DataChannel-pinned lease; the cause is
        // recorded and bounded auto-resume applies (pauseDataChannelControl).
        if (this.lease) this.pauseDataChannelControl("screen_transport_fallback");
        return false;
      }
      // DataChannel closed or threw: fence held inputs and hand input back to TCP WITHOUT dropping control.
      this.handoverInputToTcp();
      if (!this.lease || !this.picture || (!isRelease && !this.canInput())) return false;
    }
    if (event.kind === "key") { if (event.down) this.heldKeys.add(event.code); else this.heldKeys.delete(event.code); }
    else if (event.kind === "button") { if (event.down) this.heldButtons.add(event.button); else this.heldButtons.delete(event.button); }
    if (!this.send({
      type: "input",
      desktopId: this.join.session.desktopId,
      displayId: this.join.session.display.id,
      displayRevision: this.join.session.display.revision,
      leaseId: this.lease!.id,
      sequence: ++this.sequence,
      frameSequence: this.picture!.sequence,
      expiresAt: this.picture!.expiresAt,
      event,
    })) return false;
    if (event.kind === "move" || event.kind === "button") this.lastSentPoint = { x: event.x, y: event.y };
    return true;
  }
  private closeDecoder() {
    const decoder = this.decoder; this.decoder = undefined;
    if (decoder && decoder.state !== "closed") { try { decoder.close(); } catch { /* The decoder may have failed before cleanup. */ } }
  }
  private fail(reason: string, fallback = "screen_decode_failed") {
    if (this.disposed) return;
    const normalized = normalizeScreenReason(reason, fallback);
    const wasControlling = this.state.controlling || !!this.lease || (this.controlRequested && !this.controlWait);
    const lastAutoRelease = wasControlling && normalized !== "screen_disconnected" && normalized !== "screen_stopped"
      ? this.recordAutoRelease(normalized, fallback)
      : undefined;
    this.clearAutoResume();
    this.silenceAudioElement();
    this.update({ state: "closed", reason: normalized, ...(lastAutoRelease ? { lastAutoRelease } : {}), controlling: false, pending: false, fresh: false, autoResuming: false, autoResumeExhausted: false, rtcVideoActive: false, audioActive: false });
    this.dispose();
  }
  dispose() {
    if (this.disposed) return;
    if (this.fullscreenShortcuts) { this.fullscreenShortcuts = false; this.send({ type: "fullscreen-shortcuts", enabled: false }); }
    this.send({ type: "disconnect" }); this.disposed = true; this.inputPaused = false; this.rtc?.setAudioOutput({ visible: false }); this.silenceAudioElement(); this.rtc?.stop();
    this.clearAutoResume(); this.clearControlWait(); this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear(); this.clearKeyframeTimer(); clearInterval(this.timer); this.closeDecoder(); this.frames.clear(); this.port?.close();
    this.channel.close();
  }
}
export async function supportedScreenCodecs(quality: ScreenQuality = "balanced"): Promise<("h264" | "vp8")[]> {
  const profile = screenQualityProfile(quality);
  const reason = quality === "qhd" ? "screen_quality_qhd_decoder_unavailable" : quality === "sharp" ? "screen_quality_decoder_unavailable" : "screen_decoder_unavailable";
  if (typeof VideoDecoder === "undefined") throw new Error(reason);
  if (profile.h264Only) {
    const long = profile.longEdge, short = Math.floor(profile.area / long);
    const codec = screenH264Codec(long, short)!;
    // Probe both orientations at the
    // negotiated profile's largest bounds before creating a Host session.
    for (const [codedWidth,codedHeight] of [[long,short],[short,long]]) {
      try { if (!(await VideoDecoder.isConfigSupported({codec,codedWidth,codedHeight,optimizeForLatency:true,hardwareAcceleration:"no-preference"})).supported) throw new Error(reason); }
      catch { throw new Error(reason); }
    }
    return ["h264"];
  }
  const codecs: ("h264" | "vp8")[] = [];
  for (const [name, codec] of [["h264", "avc1.640028"], ["vp8", "vp8"]] as const) {
    try { if ((await VideoDecoder.isConfigSupported({ codec, codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true, hardwareAcceleration: "no-preference" })).supported) codecs.push(name); }
    catch { /* A codec probe may reject instead of returning unsupported. */ }
  }
  if (!codecs.length) throw new Error(reason); return codecs;
}
