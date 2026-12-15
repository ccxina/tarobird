import { ScreenFramePacer, screenPaintLag } from "./screen-frame-pacer.js";
import { SCREEN_MAX_CONTROL_BYTES, type ScreenJoin } from "../../src/client-protocol/remote-screen.js";
import { screenRtcAnswerText, screenRtcAudioDirection, screenRtcAudioResultSchema, screenRtcDirection, screenRtcHasAudio, screenRtcHasRoute, screenRtcModeSchema, screenRtcPrepareSchema, screenRtcAnswerSchema,
  SCREEN_RTC_HD_H264_MAX_FPS, SCREEN_RTC_INPUT_CHANNEL, type ScreenRtcAudioReason, type ScreenRtcAudioResult, type ScreenRtcMode, type ScreenRtcFrame } from "../../src/client-protocol/screen-rtc.js";
import { screenRtcAudioCodecs, screenRtcCodecs, screenRtcConfiguration, screenRtcGather, screenRtcHdSupported, screenRtcSelectedRoute } from "../../src/client-protocol/screen-rtc-browser.js";
import { screenQualityProfile, screenRtcBitrateBudget } from "../../src/client-protocol/screen-quality.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";

export type ScreenRtcScope = Pick<ScreenJoin["session"], "id" | "generation" | "desktopId" | "deviceId">;
export type ScreenRtcSignaling = {
  request: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  signOffer: (scope: ScreenRtcScope, nonce: string, mode: ScreenRtcMode, sdp: string) => Promise<string>;
  verifyAnswer: (text: string, signature: string) => boolean;
};
type RtcRoute = NonNullable<ReturnType<typeof screenRtcSelectedRoute>>;
export type RtcDraw = { picture: CanvasImageSource; width: number; height: number; route: RtcRoute; stamp?: ScreenRtcFrame; directVideo?: boolean };
export type RtcFailure = "relay_unavailable" | "signaling" | "ice" | "dtls" | "media";
export type RtcStats = {
  bytes: number;
  dropped: number;
  codec: "h264" | "vp8" | "";
  decoderImplementation?: string;
  powerEfficientDecoder?: boolean;
};
export type ScreenRtcReceiverOptions = {
  /** Visible hardware-composited <video> element for zero-copy WebRTC playback. */
  videoElement?: HTMLVideoElement;
  /** Optional managed <audio> element for WebRTC Opus playback. */
  audioElement?: HTMLAudioElement;
  /** Initial viewer sound preference (defaults to false). */
  audioEnabled?: boolean;
  /** Called when the authoritative audio playback state changes. */
  onAudioState?: (state: { allowed: boolean; active: boolean; reason?: ScreenRtcAudioReason }) => void;
  /** Called when an active inbound audio track mutes so the viewer can refresh authoritative status. */
  onAudioStall?: () => void;
  /** Called right before retiring direct <video> playback so the caller can snapshot the last frame to canvas. */
  onVideoRetire?: (video: HTMLVideoElement, width: number, height: number) => void;
  /** Called when the authenticated WebRTC DataChannel for ephemeral input opens or closes. */
  onInputChannel?: (open: boolean) => void;
  /** Whether background UDP retry is allowed right now. */
  canBackgroundUpgrade?: () => boolean;
  /** Whether background relay->direct probing is allowed right now (defaults to canBackgroundUpgrade). */
  canDirectProbe?: () => boolean;
  /** Called when an automatic UDP recovery retry starts. */
  onTrying?: () => void;
  commitProbe?: (nonce: string, frameSequence: number, activate?: true) => boolean;
};

type ReadyProbeFrame = { picture: CanvasImageSource; width: number; height: number };
type Attempt = {
  mode: ScreenRtcMode; nonce: string; pc: RTCPeerConnection; video: HTMLVideoElement; ownedVideo: boolean; scratch?: HTMLCanvasElement;
  track?: MediaStreamTrack;
  audioTrack?: MediaStreamTrack;
  lastPicture?: { timestamp: number; width: number; height: number }; callback?: number;
  statsTimer?: ReturnType<typeof setInterval>;
  painted: boolean; frameConfirmed?: boolean; autoAudioStarted?: boolean;
  audioConfirmWaiters?: Array<(result: ScreenRtcAudioResult) => void>;
  audioConfirmTimer?: ReturnType<typeof setTimeout>;
  route?: RtcRoute; lastPaintAt: number; activatedAt?: number; stamps: Map<number, ScreenRtcFrame>;
  inputChannel?: RTCDataChannel;
  onPainted?: () => void;
  pollStats?: () => void;
  isProbe?: boolean;
  abort?: AbortController;
  readyFrame?: ReadyProbeFrame;
  confirmed?: number;
  finishCommit?: (accepted: boolean) => void;
  onReady?: () => void;
  disconnectedAt?: number;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  mutedSince?: number;
  missingRouteSince?: number;
  paints?: number;
  recentPaints?: Map<number, number>;
  lastReceipt?: number;
  paintSample?: ReturnType<typeof screenPaintLag>;
  pacer?: ScreenFramePacer | null;
  unpainted?: { since: number; at: number; sequence: number };
  lastPingAt?: number;
  lastPongAt?: number;
  dcHeartbeatSupported?: boolean;
};
export const canReceiveScreenRtc = () => typeof RTCPeerConnection === "function"
  && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === "function"
  && typeof RTCRtpReceiver === "function" && screenRtcCodecs(RTCRtpReceiver.getCapabilities?.("video")?.codecs).length > 0;

const MIN_ADAPTIVE_WIDTH = 320;
const MIN_ADAPTIVE_HEIGHT = 180;
const MAX_DC_BUFFERED_BYTES = 65_536;
const UDP_RETRY_INITIAL_MS = 5_000;
const UDP_RETRY_MAX_MS = 60_000;
const DIRECT_PROBE_INITIAL_MS = 10_000;
const DIRECT_PROBE_MAX_MS = 60_000;
const FLAP_STABLE_MS = 10_000;
const ROUTE_SWITCH_COOLDOWN_MS = 15_000;
const ATTEMPT_TIMEOUT_MS = 15_000;
const DIRECT_PROBE_WAIT_MS = 4_000;
const DC_HEARTBEAT_INTERVAL_MS = 1_500;
const DC_HEARTBEAT_TIMEOUT_MS = 6_000;
const TRACK_MUTED_STALL_MS = 5_000;
const MISSING_ROUTE_STALL_MS = 4_000;
const VIDEO_STALL_MS = 3_000;
const VIDEO_STAMP_GAP_MS = 1_500;
// A control message can traverse the Hub after several direct video frames.
// Keep only timestamps of pictures actually drawn, up to half a second at 120 Hz.
const LATE_STAMP_MS = 500, MAX_RECENT_PAINTS = 64;
const DIRECT_MODES: readonly ScreenRtcMode[] = ["lan", "tailscale", "p2p"];

/** Realistic initial connect budgets for ICE + DTLS + first IDR keyframe + Hub stamp. */
export const SCREEN_RTC_DIRECT_PICTURE_WAIT_MS = 4_500;
export const SCREEN_RTC_RELAY_PICTURE_WAIT_MS = 6_000;
/** Bounded grace window before retiring a painted UDP peer on ICE disconnected. */
export const SCREEN_RTC_ICE_DISCONNECTED_GRACE_MS = 5_000;

type RouteStatsCheck =
  | { status: "ok"; route: RtcRoute }
  | { status: "invalid" }
  | { status: "missing" };

function classifyRouteStats(
  mode: ScreenRtcMode,
  transport?: Record<string, unknown>,
  local?: Record<string, unknown>,
  remote?: Record<string, unknown>,
): RouteStatsCheck {
  const dtlsState = typeof transport?.dtlsState === "string" ? transport.dtlsState : undefined;
  if (dtlsState === "failed" || dtlsState === "closed") return { status: "invalid" };
  const localProto = typeof local?.protocol === "string" ? local.protocol : undefined;
  const remoteProto = typeof remote?.protocol === "string" ? remote.protocol : undefined;
  if ((localProto !== undefined && localProto !== "udp") || (remoteProto !== undefined && remoteProto !== "udp")) {
    return { status: "invalid" };
  }
  const localType = typeof local?.candidateType === "string" ? local.candidateType : undefined;
  const remoteType = typeof remote?.candidateType === "string" ? remote.candidateType : undefined;
  if (localType !== undefined && remoteType !== undefined && (localType === "relay") !== (remoteType === "relay")) {
    return { status: "invalid" };
  }
  const route = screenRtcSelectedRoute(
    dtlsState,
    local as { protocol?: string; candidateType?: string; address?: string } | undefined,
    remote as { protocol?: string; candidateType?: string; address?: string } | undefined,
  );
  if (route !== undefined) {
    return (mode === "relay") === (route === "udp_vps_relay")
      ? { status: "ok", route }
      : { status: "invalid" };
  }
  return { status: "missing" };
}

function isTerminalAuthError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : "";
  return msg === "screen_rtc_not_authorized" || msg === "screen_session_closed";
}

/** Timed UDP attempts with automatic recovery retry after fallback and
 * make-before-break background direct-path probing when playing over relay.
 * The existing authenticated TCP picture remains usable until a stamped WebRTC
 * frame has actually been painted. */
export class ScreenRtcReceiver {
  private readonly life = new AbortController();
  private attempt?: Attempt;
  private probe?: Attempt;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private directProbeTimer?: ReturnType<typeof setTimeout>;
  private running = false;
  private probing = false;
  // Late confirmations for cancelled probes must never become input proofs for the active picture.
  private readonly probeReceipts = new Map<number, string>();
  private retriesDisabled = false;
  private retryAttempts = 0;
  private directProbeAttempts = 0;
  private preferRelayAfterFlap = false;
  private routeSwitchCooldownUntil = -Infinity;
  private started = false;
  private requiredSize?: { width: number; height: number };
  private audioAllowed: boolean;
  private audioEnabled: boolean;
  private audioVisible = true;
  private audioActive = false;
  private audioSeq = 0;
  private audioPendingCount = 0;
  private renegotiatingAudio = false;
  private audioEl?: HTMLAudioElement;
  private ownedAudio = false;

  constructor(private readonly join: ScreenJoin, private readonly signaler: ScreenRtcSignaling,
    private readonly onDraw: (value: RtcDraw) => boolean | void, private readonly onReceipt: (stamp: ScreenRtcFrame, probe?: boolean, paintedAt?: number) => void,
    private readonly onStats: (value: RtcStats) => void, private readonly onFallback: () => void,
    private readonly onFailure: (stage: RtcFailure) => void = () => {},
    private readonly options: ScreenRtcReceiverOptions = {}) {
    this.audioAllowed = join.rtcAudio === true;
    this.audioEnabled = options.audioEnabled === true;
  }

  get inputOpen(): boolean {
    const a = this.attempt;
    return !!a && a.painted && a.inputChannel?.readyState === "open";
  }

  get hasAudioChannel(): boolean {
    return !!this.attempt?.audioTrack;
  }

  get isAudioPending(): boolean {
    return this.audioPendingCount > 0 || this.renegotiatingAudio || !!this.attempt?.audioConfirmWaiters?.length;
  }

  get isAudioActive(): boolean {
    return this.audioActive;
  }

  get isActive(): boolean {
    return this.running || !!this.attempt;
  }

  private flushAudioConfirmWaiters(a: Attempt | undefined, result: ScreenRtcAudioResult): void {
    if (!a) return;
    if (a.audioConfirmTimer !== undefined) {
      clearTimeout(a.audioConfirmTimer);
      a.audioConfirmTimer = undefined;
    }
    const waiters = a.audioConfirmWaiters?.splice(0);
    if (!waiters?.length) return;
    for (const resolve of waiters) resolve(result);
  }

  /** Called once Hub confirms an active (non-probe) RTC frame via `frame-ready`,
   * strictly after Hub sets `live.rtc.activeAt` and sends `rtc-activate`. */
  confirmActiveFrame(): void {
    const a = this.attempt;
    if (!a || !a.painted || a.frameConfirmed) return;
    a.frameConfirmed = true;
    if (a.audioConfirmTimer !== undefined) {
      clearTimeout(a.audioConfirmTimer);
      a.audioConfirmTimer = undefined;
    }
    const waiters = a.audioConfirmWaiters?.splice(0) ?? [];
    if (waiters.length) {
      if (this.audioEnabled && this.audioAllowed && this.audioVisible && !this.life.signal.aborted) {
        if (a.audioTrack) {
          a.autoAudioStarted = true;
          void this.sendRemoteAudio(true).then(res => { for (const resolve of waiters) resolve(res); });
          return;
        }
        void this.renegotiateWithAudio();
        for (const resolve of waiters) resolve({ allowed: true, active: false });
        return;
      }
      const res: ScreenRtcAudioResult = {
        allowed: this.audioAllowed,
        active: false,
        ...(this.audioEnabled ? { reason: !this.audioAllowed ? "screen_audio_not_allowed" : "screen_audio_udp_required" } : {}),
      };
      for (const resolve of waiters) resolve(res);
      return;
    }
    if (!a.autoAudioStarted && !this.audioActive && this.audioEnabled && this.audioAllowed && this.audioVisible && a.audioTrack && !this.life.signal.aborted) {
      a.autoAudioStarted = true;
      void this.sendRemoteAudio(true);
    }
  }

  syncExternalAudioState(update: { allowed: boolean; active: boolean; reason?: ScreenRtcAudioReason }): void {
    if (this.life.signal.aborted) return;
    this.audioAllowed = update.allowed;
    if (!update.allowed) {
      const reason = update.reason ?? "screen_audio_not_allowed";
      this.flushAudioConfirmWaiters(this.attempt, { allowed: false, active: false, reason });
      if (this.audioActive || this.audioEl) {
        this.audioSeq++;
        this.audioActive = false;
        this.detachAudioElement();
      }
      this.options.onAudioState?.({ allowed: false, active: false, reason });
      return;
    }
    if (!update.active) {
      if (!this.isAudioPending && (this.audioActive || update.reason)) {
        this.audioActive = false;
        this.detachAudioElement();
        this.options.onAudioState?.({ allowed: true, active: false, ...(update.reason ? { reason: update.reason } : {}) });
        return;
      }
      if (this.attempt?.painted && !this.attempt.audioTrack && this.audioEnabled && this.audioVisible
        && (!this.options.canBackgroundUpgrade || this.options.canBackgroundUpgrade())) {
        void this.renegotiateWithAudio();
      }
    }
  }

  private async renegotiateWithAudio(): Promise<void> {
    if (this.renegotiatingAudio || this.life.signal.aborted || this.retriesDisabled || !this.audioAllowed) return;
    const current = this.attempt;
    if (!current || !current.painted || current.audioTrack) return;
    this.renegotiatingAudio = true;
    try {
      await this.retire(current, undefined, true);
    } finally {
      this.renegotiatingAudio = false;
    }
    if (!this.life.signal.aborted && !this.retriesDisabled && !this.attempt && !this.running) {
      this.options.onTrying?.();
      void this.run();
    }
  }

  setAudioOutput(opts: { visible?: boolean }): void {
    if (opts.visible !== undefined) this.audioVisible = opts.visible === true;
    if (!this.audioVisible) {
      this.flushAudioConfirmWaiters(this.attempt, { allowed: this.audioAllowed, active: false });
      this.detachAudioElement();
      if (this.audioActive) {
        this.audioActive = false;
        this.options.onAudioState?.({ allowed: this.audioAllowed, active: false });
        void this.sendRemoteAudio(false);
      }
      return;
    }
    this.syncAudioPlayback();
  }

  async setAudioEnabled(enabled: boolean): Promise<ScreenRtcAudioResult> {
    this.audioEnabled = enabled === true;
    if (!this.audioEnabled) {
      this.flushAudioConfirmWaiters(this.attempt, { allowed: this.audioAllowed, active: false });
      this.detachAudioElement();
      const wasActive = this.audioActive;
      this.audioActive = false;
      this.options.onAudioState?.({ allowed: this.audioAllowed, active: false });
      if (wasActive || (this.attempt?.painted && this.attempt.frameConfirmed)) {
        return await this.sendRemoteAudio(false);
      }
      return { allowed: this.audioAllowed, active: false };
    }
    if (!this.audioVisible || this.life.signal.aborted) {
      return { allowed: this.audioAllowed, active: false };
    }
    const a = this.attempt;
    if (!a?.painted) {
      return { allowed: this.audioAllowed, active: false, reason: "screen_audio_udp_required" };
    }
    if (!a.audioTrack) {
      if (this.audioAllowed) {
        void this.renegotiateWithAudio();
        return { allowed: true, active: false };
      }
      return { allowed: false, active: false, reason: "screen_audio_not_allowed" };
    }
    if (!a.frameConfirmed) {
      return await new Promise<ScreenRtcAudioResult>(resolve => {
        a.audioConfirmWaiters ??= [];
        a.audioConfirmWaiters.push(resolve);
        if (a.audioConfirmTimer === undefined) {
          a.audioConfirmTimer = setTimeout(() => {
            a.audioConfirmTimer = undefined;
            this.flushAudioConfirmWaiters(a, { allowed: this.audioAllowed, active: false, reason: "screen_audio_udp_required" });
          }, 3000);
        }
      });
    }
    a.autoAudioStarted = true;
    return await this.sendRemoteAudio(true);
  }

  private async sendRemoteAudio(enabled: boolean): Promise<ScreenRtcAudioResult> {
    const seq = ++this.audioSeq;
    const { id: sessionId, generation } = this.join.session;
    this.audioPendingCount++;
    try {
      const raw = await this.signaler.request({ type: "audio", sessionId, generation, enabled }, anySignal([this.life.signal, timeoutSignal(6000)]));
      const result = screenRtcAudioResultSchema.parse(raw);
      if (seq !== this.audioSeq || this.life.signal.aborted) return result;
      this.audioAllowed = result.allowed;
      this.audioActive = enabled && result.active && this.audioEnabled && this.audioVisible && !!this.attempt?.painted;
      if (enabled && result.active && !this.audioActive) {
        void this.sendRemoteAudio(false);
      }
      this.syncAudioPlayback();
      this.options.onAudioState?.({ allowed: result.allowed, active: this.audioActive, ...(result.reason && !this.audioActive ? { reason: result.reason } : {}) });
      return result;
    } catch {
      if (seq === this.audioSeq) {
        this.audioActive = false;
        this.detachAudioElement();
        this.options.onAudioState?.({ allowed: this.audioAllowed, active: false, ...(enabled ? { reason: "screen_audio_capture_failed" as const } : {}) });
      }
      return { allowed: this.audioAllowed, active: false, ...(enabled ? { reason: "screen_audio_capture_failed" as const } : {}) };
    } finally {
      this.audioPendingCount = Math.max(0, this.audioPendingCount - 1);
    }
  }

  private syncAudioPlayback(): void {
    const track = this.attempt?.painted ? this.attempt.audioTrack : undefined;
    if (!track || !this.audioEnabled || !this.audioActive || !this.audioVisible || this.life.signal.aborted) {
      this.detachAudioElement();
      return;
    }
    let el = this.audioEl;
    if (!el) {
      if (this.options.audioElement) {
        el = this.audioEl = this.options.audioElement;
        this.ownedAudio = false;
      } else if (typeof document !== "undefined" && typeof document.createElement === "function") {
        el = this.audioEl = document.createElement("audio");
        this.ownedAudio = true;
        el.setAttribute("aria-hidden", "true");
        document.body?.append(el);
      }
    }
    if (!el) return;
    el.autoplay = true;
    el.muted = false;
    const currentStream = el.srcObject as MediaStream | null;
    const currentTrack = currentStream?.getAudioTracks?.()[0];
    if (currentTrack !== track && typeof MediaStream === "function") {
      el.srcObject = new MediaStream([track]);
    }
    void el.play?.().catch(() => undefined);
  }

  private detachAudioElement(): void {
    const el = this.audioEl ?? this.options.audioElement;
    if (!el) return;
    try { el.pause?.(); } catch { /* ignore */ }
    el.muted = true;
    try { el.srcObject = null; } catch { /* ignore */ }
    if (this.ownedAudio && this.audioEl === el) {
      try { el.remove(); } catch { /* ignore */ }
    }
    if (this.audioEl === el) {
      this.audioEl = undefined;
      this.ownedAudio = false;
    }
  }

  private retireInputChannel(attempt: Attempt, notify = true): void {
    const dc = attempt.inputChannel;
    if (!dc) return;
    attempt.inputChannel = undefined;
    dc.onopen = null;
    dc.onmessage = null;
    dc.onclose = null;
    dc.onerror = null;
    try { dc.close(); } catch { /* already closed */ }
    if (notify && this.attempt === attempt) this.options.onInputChannel?.(false);
  }

  private sendDcHeartbeatPing(attempt: Attempt, now = performance.now()): void {
    const dc = attempt.inputChannel;
    if (!dc || dc.readyState !== "open") return;
    attempt.lastPingAt = now;
    try { dc.send(JSON.stringify({ type: "ping", t: Math.round(now) })); }
    catch { this.retireInputChannel(attempt); }
  }

  private allowDirectProbe(): boolean {
    const check = this.options.canDirectProbe ?? this.options.canBackgroundUpgrade;
    return !check || check();
  }

  sendInput(payload: Record<string, unknown>, ephemeral = false): "sent" | "dropped" | "closed" {
    const a = this.attempt;
    const dc = a?.inputChannel;
    if (!a?.painted || !dc || dc.readyState !== "open") return "closed";
    if (ephemeral && (dc.bufferedAmount ?? 0) >= MAX_DC_BUFFERED_BYTES) return "dropped";
    try {
      const text = JSON.stringify(payload);
      if (text.length > SCREEN_MAX_CONTROL_BYTES) {
        this.retireInputChannel(a);
        return "closed";
      }
      dc.send(text);
      return "sent";
    } catch {
      this.retireInputChannel(a);
      return "closed";
    }
  }

  async start(tcpSize?: { width: number; height: number }): Promise<boolean> {
    const signal = this.life.signal, profile = screenQualityProfile(this.join.quality);
    if (this.started || signal.aborted || (profile.h264Only && !tcpSize)) return false;
    this.started = true;
    // The authenticated TCP picture establishes the expected physical size.
    // Probe H.264 first (falling back to VP8) at this exact orientation.
    if (profile.h264Only && tcpSize) {
      const { width, height } = this.requiredSize = { width: tcpSize.width, height: tcpSize.height };
      const budget = screenRtcBitrateBudget(this.join.quality, "lan");
      const targetFps = Math.min(profile.fps, SCREEN_RTC_HD_H264_MAX_FPS);
      if (!await screenRtcHdSupported("decoding", width, height, budget.maxBitrate, targetFps, signal) || signal.aborted) return false;
    }
    void this.run();
    return true;
  }

  receive(stamp: ScreenRtcFrame): void {
    const a = this.attempt?.nonce === stamp.nonce ? this.attempt
      : this.probe?.nonce === stamp.nonce ? this.probe
      : undefined;
    if (!a) return;
    if (!a.isProbe && a.lastReceipt !== undefined && stamp.frameSequence <= a.lastReceipt) return;
    if (a.lastPicture?.timestamp === stamp.rtpTimestamp && a.route) {
      if (a.isProbe) {
        const picture = !a.ownedVideo ? a.video : a.scratch;
        if (picture) this.markProbeReady(a, picture, a.lastPicture.width, a.lastPicture.height, stamp);
      } else if (a.painted) {
        a.lastReceipt = stamp.frameSequence;
        a.recentPaints?.delete(stamp.rtpTimestamp);
        this.onReceipt(stamp);
      } else if (!a.ownedVideo) this.draw(a, a.video, a.lastPicture.width, a.lastPicture.height, stamp);
      else if (a.scratch) this.draw(a, a.scratch, a.lastPicture.width, a.lastPicture.height, stamp);
      return;
    }
    // A late control message can describe a frame we really drew before
    // the latest one. Never infer a receipt from a nearby RTP timestamp.
    const recent = a.recentPaints;
    const paintedAt = recent?.get(stamp.rtpTimestamp);
    if (recent && paintedAt !== undefined && a.route && a.frameConfirmed && !a.isProbe) {
      recent.delete(stamp.rtpTimestamp);
      if (performance.now() - paintedAt <= LATE_STAMP_MS) {
        a.lastReceipt = stamp.frameSequence;
        this.onReceipt(stamp, false, paintedAt);
      }
      return;
    }
    // The control channel and ICE can both stay healthy while the video
    // alone freezes. Require continuous evidence of new encoded frames on
    // this active attempt. Idle time and isolated late stamps do not count.
    if (a.painted && !a.isProbe && a.disconnectedAt === undefined) {
      const now = performance.now(), last = a.unpainted;
      if (!last || stamp.frameSequence > last.sequence) {
        const since = last && now - last.at <= VIDEO_STAMP_GAP_MS ? last.since : now;
        a.unpainted = { since, at: now, sequence: stamp.frameSequence };
        if (now - since >= VIDEO_STALL_MS) {
          void this.retire(a, "media");
          return;
        }
      }
    }
    a.stamps.set(stamp.rtpTimestamp, stamp);
    if (a.stamps.size > 120) a.stamps.delete(a.stamps.keys().next().value!);
  }

  /** Immediately attempts UDP negotiation (e.g. after explicit user retry or
   * switching to UDP), cancelling any pending backoff timer. */
  retryNow(bypassUpgradeCheck = false): boolean {
    if (this.life.signal.aborted || this.retriesDisabled || this.running || this.attempt?.painted) return false;
    if (!bypassUpgradeCheck && this.options.canBackgroundUpgrade && !this.options.canBackgroundUpgrade()) return false;
    this.clearRetryTimer();
    this.retryAttempts = 0;
    this.options.onTrying?.();
    void this.run();
    return true;
  }

  /** Retire the current UDP stream back to TCP without disabling automatic recovery retries. */
  fallback(failure?: RtcFailure): void {
    if (this.life.signal.aborted) return;
    this.clearDirectProbeTimer();
    if (this.probe) {
      this.probe.abort?.abort();
      void this.retireProbe(this.probe);
    }
    if (this.attempt) void this.retire(this.attempt, failure);
  }

  /** Cancel any in-flight background direct probe without disturbing an active relay stream. */
  cancelProbe(): void {
    if (this.committingProbe) return;
    this.clearDirectProbeTimer();
    if (this.probe) {
      this.probe.abort?.abort();
      void this.retireProbe(this.probe);
    }
    if (!this.life.signal.aborted && !this.retriesDisabled && this.attempt?.painted && this.attempt.mode === "relay") {
      this.scheduleDirectProbeWait();
    }
  }

  stop(failure?: RtcFailure): void {
    this.life.abort();
    this.audioSeq++;
    this.audioActive = false;
    this.detachAudioElement();
    this.clearRetryTimer();
    this.clearDirectProbeTimer();
    if (this.probe) {
      this.probe.abort?.abort();
      void this.retireProbe(this.probe);
    }
    if (this.attempt) void this.retire(this.attempt, failure);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== undefined) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
  }

  private clearDirectProbeTimer(): void {
    if (this.directProbeTimer !== undefined) { clearTimeout(this.directProbeTimer); this.directProbeTimer = undefined; }
  }

  private scheduleRetry(): void {
    if (this.life.signal.aborted || this.retriesDisabled || this.attempt || this.running || this.retryTimer !== undefined) return;
    const delay = Math.min(UDP_RETRY_MAX_MS, UDP_RETRY_INITIAL_MS * 2 ** Math.min(this.retryAttempts, 4));
    this.retryAttempts++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.life.signal.aborted || this.retriesDisabled || this.attempt || this.running) return;
      if (this.options.canBackgroundUpgrade && !this.options.canBackgroundUpgrade()) {
        this.retryAttempts = Math.max(0, this.retryAttempts - 1);
        this.scheduleRetry();
        return;
      }
      this.options.onTrying?.();
      void this.run();
    }, delay);
  }

  private scheduleDirectProbeWait(): void {
    if (this.life.signal.aborted || this.retriesDisabled || this.directProbeTimer !== undefined || this.probing || this.probe) return;
    if (!this.attempt?.painted || this.attempt.mode !== "relay") return;
    this.directProbeTimer = setTimeout(() => {
      this.directProbeTimer = undefined;
      if (this.life.signal.aborted || this.retriesDisabled || this.probing || this.probe) return;
      if (!this.attempt?.painted || this.attempt.mode !== "relay") return;
      if (!this.allowDirectProbe()) {
        this.scheduleDirectProbeWait();
        return;
      }
      void this.probeDirect();
    }, UDP_RETRY_INITIAL_MS);
  }

  private scheduleDirectProbe(): void {
    if (this.life.signal.aborted || this.retriesDisabled || this.directProbeTimer !== undefined || this.probing || this.probe) return;
    if (!this.attempt?.painted || this.attempt.mode !== "relay") return;
    const backoff = Math.min(DIRECT_PROBE_MAX_MS, DIRECT_PROBE_INITIAL_MS * 2 ** Math.min(this.directProbeAttempts, 4));
    const cooldown = Math.max(0, this.routeSwitchCooldownUntil - performance.now());
    const delay = Math.max(backoff, cooldown);
    this.directProbeTimer = setTimeout(() => {
      this.directProbeTimer = undefined;
      if (this.life.signal.aborted || this.retriesDisabled || this.probing || this.probe) return;
      if (!this.attempt?.painted || this.attempt.mode !== "relay") return;
      if (!this.allowDirectProbe()) {
        this.scheduleDirectProbeWait();
        return;
      }
      void this.probeDirect();
    }, delay);
  }

  private async run() {
    if (this.running || this.life.signal.aborted || this.retriesDisabled || this.attempt) return;
    this.running = true;
    this.clearRetryTimer();
    let lastFailure: RtcFailure = "signaling";
    let connected = false;
    try {
      const { id: sessionId, generation } = this.join.session;
      const order = screenRtcModeSchema.options;
      // Only a Host that confirmed the viewer's declared media alternate (or
      // anti-flapping after a quick direct failure) puts relay first.
      const relayFirst = this.join.rtcRelayFirst || this.preferRelayAfterFlap;
      const modes: ScreenRtcMode[] = relayFirst ? ["relay", ...order.filter(mode => mode !== "relay")] : order;
      for (const mode of modes) {
        if (this.life.signal.aborted || this.retriesDisabled) break;
        let nonce: string | undefined;
        let a: Attempt | undefined;
        let stage: "signaling" | "gathering" | "picture" = "signaling";
        try {
          const attemptSignal = anySignal([this.life.signal, timeoutSignal(ATTEMPT_TIMEOUT_MS)]);
          const prepared = screenRtcPrepareSchema.parse(await this.signaler.request({ type: "prepare", sessionId, generation, mode }, attemptSignal));
          nonce = prepared.nonce;
          if (attemptSignal.aborted) throw attemptSignal.reason;
          if (prepared.mode !== mode) throw new Error("screen_rtc_attempt_changed");
          const pc = new RTCPeerConnection(screenRtcConfiguration(mode, prepared.ice));
          const ownedVideo = !this.options.videoElement;
          const video = this.options.videoElement ?? document.createElement("video");
          a = this.attempt = { mode, nonce, pc, video, ownedVideo, painted: false, lastPaintAt: 0, stamps: new Map() };
          this.watch(a);
          pc.addTransceiver("video", { direction: "recvonly" }).setCodecPreferences(screenRtcCodecs(RTCRtpReceiver.getCapabilities("video")?.codecs));
          if (this.audioAllowed) {
            const audioTx = pc.addTransceiver("audio", { direction: "recvonly" });
            const audioCodecs = screenRtcAudioCodecs(RTCRtpReceiver.getCapabilities?.("audio")?.codecs);
            if (audioCodecs.length && typeof audioTx.setCodecPreferences === "function") audioTx.setCodecPreferences(audioCodecs);
          }
          if (this.join.rtcInput && typeof pc.createDataChannel === "function") {
            const attempt = a;
            const dc = pc.createDataChannel(SCREEN_RTC_INPUT_CHANNEL, { ordered: true });
            attempt.inputChannel = dc;
            dc.onopen = () => {
              if (this.attempt === attempt && attempt.inputChannel === dc && attempt.painted) {
                this.sendDcHeartbeatPing(attempt);
                if (attempt.inputChannel === dc) this.options.onInputChannel?.(true);
              }
            };
            dc.onmessage = event => {
              if (attempt.inputChannel !== dc || typeof event.data !== "string" || event.data.length > 256) return;
              try {
                const msg = JSON.parse(event.data) as { type?: unknown };
                if (msg?.type === "pong") {
                  attempt.dcHeartbeatSupported = true;
                  attempt.lastPongAt = performance.now();
                }
              } catch { /* ignore non-json */ }
            };
            dc.onclose = () => { this.retireInputChannel(attempt); };
            dc.onerror = () => { this.retireInputChannel(attempt); };
          }
          stage = "gathering";
          const sdp = await screenRtcGather(pc, await pc.createOffer(), mode, attemptSignal);
          stage = "signaling";
          const proof = await this.signaler.signOffer(this.join.session, nonce, mode, sdp);
          const answer = screenRtcAnswerSchema.parse(await this.signaler.request({ type: "offer", sessionId, generation, nonce, sdp, signature: proof }, attemptSignal));
          if (attemptSignal.aborted) throw attemptSignal.reason;
          const signed = screenRtcAnswerText({ sessionId, generation, desktopId: this.join.session.desktopId, deviceId: this.join.session.deviceId,
            nonce, mode, offer: sdp, sdp: answer.sdp });
          const answerHasAudio = screenRtcHasAudio(answer.sdp);
          const audioValid = !answerHasAudio || (this.audioAllowed && screenRtcAudioDirection(answer.sdp, ["sendonly", "inactive"]));
          if (!screenRtcDirection(answer.sdp, "sendonly") || !audioValid || !screenRtcHasRoute(answer.sdp, mode, prepared.ice) || !this.signaler.verifyAnswer(signed, answer.signature)) throw new Error("screen_rtc_proof_invalid");
          await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
          a.pollStats?.();
          stage = "picture";
          await this.waitForPicture(a, mode === "relay" ? SCREEN_RTC_RELAY_PICTURE_WAIT_MS : SCREEN_RTC_DIRECT_PICTURE_WAIT_MS, attemptSignal);
          connected = true;
          return;
        } catch (error) {
          if (isTerminalAuthError(error)) this.retriesDisabled = true;
          if (stage === "picture" && a) {
            lastFailure = a.pc.connectionState === "connected" ? "media"
              : a.pc.iceConnectionState === "connected" || a.pc.iceConnectionState === "completed" ? "dtls" : "ice";
          } else if (mode === "relay" && error instanceof Error && error.message === "screen_rtc_relay_unavailable") {
            lastFailure = "relay_unavailable";
          } else {
            lastFailure = stage === "gathering" ? "ice" : "signaling";
          }
          if (a) await this.retire(a);
          else if (nonce) await this.release(nonce);
          if (this.retriesDisabled) break;
        }
      }
      if (!this.life.signal.aborted) this.onFailure(lastFailure);
    } finally {
      this.running = false;
      if (connected && this.attempt?.painted && this.attempt.mode === "relay") {
        this.scheduleDirectProbe();
      } else if (!connected && !this.life.signal.aborted && !this.retriesDisabled && !this.attempt) {
        this.scheduleRetry();
      }
    }
  }

  private async probeDirect() {
    if (this.probing || this.probe || this.life.signal.aborted || this.retriesDisabled) return;
    if (!this.attempt?.painted || this.attempt.mode !== "relay") return;
    if (!this.allowDirectProbe()) {
      this.scheduleDirectProbeWait();
      return;
    }
    this.probing = true;
    let promoted = false;
    let pausedForControl = false;
    try {
      const { id: sessionId, generation } = this.join.session;
      for (const mode of DIRECT_MODES) {
        if (this.life.signal.aborted || this.retriesDisabled || !this.attempt?.painted || this.attempt.mode !== "relay") return;
        if (!this.allowDirectProbe()) {
          pausedForControl = true;
          return;
        }
        let nonce: string | undefined;
        let p: Attempt | undefined;
        const probeAbort = new AbortController();
        try {
          const probeSignal = anySignal([this.life.signal, probeAbort.signal, timeoutSignal(ATTEMPT_TIMEOUT_MS)]);
          const prepared = screenRtcPrepareSchema.parse(await this.signaler.request({ type: "prepare", sessionId, generation, mode }, probeSignal));
          nonce = prepared.nonce;
          if (probeSignal.aborted) throw probeSignal.reason;
          if (prepared.mode !== mode) throw new Error("screen_rtc_attempt_changed");
          const pc = new RTCPeerConnection(screenRtcConfiguration(mode, prepared.ice));
          // Keep the caller's visible <video> bound to the live relay until promotion.
          const video = document.createElement("video");
          p = this.probe = { mode, nonce, pc, video, ownedVideo: true, painted: false, lastPaintAt: 0, stamps: new Map(), isProbe: true, abort: probeAbort };
          this.watchProbe(p);
          pc.addTransceiver("video", { direction: "recvonly" }).setCodecPreferences(screenRtcCodecs(RTCRtpReceiver.getCapabilities("video")?.codecs));
          if (this.audioAllowed) {
            const audioTx = pc.addTransceiver("audio", { direction: "recvonly" });
            const audioCodecs = screenRtcAudioCodecs(RTCRtpReceiver.getCapabilities?.("audio")?.codecs);
            if (audioCodecs.length && typeof audioTx.setCodecPreferences === "function") audioTx.setCodecPreferences(audioCodecs);
          }
          if (this.join.rtcInput && typeof pc.createDataChannel === "function") {
            const attempt = p;
            const dc = pc.createDataChannel(SCREEN_RTC_INPUT_CHANNEL, { ordered: true });
            attempt.inputChannel = dc;
            dc.onopen = () => {
              if (this.attempt === attempt && attempt.inputChannel === dc && attempt.painted) {
                this.sendDcHeartbeatPing(attempt);
                if (attempt.inputChannel === dc) this.options.onInputChannel?.(true);
              }
            };
            dc.onmessage = event => {
              if (attempt.inputChannel !== dc || typeof event.data !== "string" || event.data.length > 256) return;
              try {
                const msg = JSON.parse(event.data) as { type?: unknown };
                if (msg?.type === "pong") {
                  attempt.dcHeartbeatSupported = true;
                  attempt.lastPongAt = performance.now();
                }
              } catch { /* ignore non-json */ }
            };
            dc.onclose = () => { this.retireInputChannel(attempt); };
            dc.onerror = () => { this.retireInputChannel(attempt); };
          }
          const sdp = await screenRtcGather(pc, await pc.createOffer(), mode, probeSignal);
          const proof = await this.signaler.signOffer(this.join.session, nonce, mode, sdp);
          const answer = screenRtcAnswerSchema.parse(await this.signaler.request({ type: "offer", sessionId, generation, nonce, sdp, signature: proof }, probeSignal));
          if (probeSignal.aborted) throw probeSignal.reason;
          const signed = screenRtcAnswerText({ sessionId, generation, desktopId: this.join.session.desktopId, deviceId: this.join.session.deviceId,
            nonce, mode, offer: sdp, sdp: answer.sdp });
          const answerHasAudio = screenRtcHasAudio(answer.sdp);
          const audioValid = !answerHasAudio || (this.audioAllowed && screenRtcAudioDirection(answer.sdp, ["sendonly", "inactive"]));
          if (!screenRtcDirection(answer.sdp, "sendonly") || !audioValid || !screenRtcHasRoute(answer.sdp, mode, prepared.ice) || !this.signaler.verifyAnswer(signed, answer.signature)) throw new Error("screen_rtc_proof_invalid");
          await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
          p.pollStats?.();
          await this.waitForProbeReady(p, DIRECT_PROBE_WAIT_MS, probeSignal);
          if (this.life.signal.aborted || this.probe !== p || !this.attempt?.painted || this.attempt.mode !== "relay") {
            await this.retireProbe(p);
            return;
          }
          if (!this.allowDirectProbe()) {
            pausedForControl = true;
            await this.retireProbe(p);
            return;
          }
          promoted = await this.commitProbe(p, probeSignal);
          if (!promoted) await this.retireProbe(p);
          return;
        } catch (error) {
          const msg = error instanceof Error ? error.message : "";
          if (isTerminalAuthError(error)) this.retriesDisabled = true;
          if (p) await this.retireProbe(p);
          else if (nonce) await this.release(nonce);
          if (this.retriesDisabled || msg === "screen_rtc_busy") break;
        }
      }
    } finally {
      this.probing = false;
      if (!promoted && !this.life.signal.aborted && !this.retriesDisabled && this.attempt?.painted && this.attempt.mode === "relay") {
        if (pausedForControl) {
          this.scheduleDirectProbeWait();
        } else {
          this.directProbeAttempts++;
          this.scheduleDirectProbe();
        }
      }
    }
  }

  private waitForPicture(a: Attempt, ms: number, signal: AbortSignal): Promise<void> {
    if (a.painted && this.attempt === a) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        a.onPainted = undefined;
        signal.removeEventListener("abort", abort);
        if (ok) resolve(); else reject(new Error("screen_rtc_no_picture"));
      };
      const abort = () => done(false);
      a.onPainted = () => done(true);
      const until = performance.now() + ms;
      const timer = setInterval(() => {
        if (a.painted && this.attempt === a) done(true);
        else if (signal.aborted || this.attempt !== a || performance.now() >= until || a.pc.connectionState === "failed" || a.pc.iceConnectionState === "failed") done(false);
      }, 25);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  get committingProbe(): boolean { return !!this.probe?.finishCommit; }

  resolveCommit(nonce: string, sequence: number, accepted: boolean): boolean {
    const p = this.probe;
    if (!p?.finishCommit || p.nonce !== nonce || p.confirmed !== sequence) return false;
    const finish = p.finishCommit;
    if (accepted && !this.options.commitProbe?.(nonce, sequence, true)) {
      finish(false);
      return false;
    }
    if (accepted) this.promoteProbe(p);
    finish(accepted);
    return true;
  }

  private commitProbe(p: Attempt, signal: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (accepted: boolean) => {
        signal.removeEventListener("abort", abort);
        p.finishCommit = undefined;
        resolve(accepted);
      };
      const abort = () => finish(false);
      p.finishCommit = finish;
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted || p.confirmed === undefined || !this.options.commitProbe?.(p.nonce, p.confirmed)) finish(false);
    });
  }

  /** The Host returns frame-ready only after the capture target confirms this decoded frame. */
  confirmProbeFrame(sequence: number, fresh: boolean): boolean {
    const nonce = this.probeReceipts.get(sequence);
    if (!nonce) return false;
    this.probeReceipts.delete(sequence);
    const p = this.probe;
    if (p?.nonce === nonce && p.confirmed === undefined && p.readyFrame && p.route && fresh) {
      p.confirmed = sequence;
      p.onReady?.();
    }
    return true;
  }

  private waitForProbeReady(p: Attempt, ms: number, signal: AbortSignal): Promise<void> {
    if (p.confirmed && this.probe === p) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        p.onReady = undefined;
        signal.removeEventListener("abort", abort);
        if (ok) resolve(); else reject(new Error("screen_rtc_no_picture"));
      };
      const abort = () => done(false);
      p.onReady = () => done(true);
      const until = performance.now() + ms;
      const timer = setInterval(() => {
        if (p.confirmed && this.probe === p) done(true);
        else if (signal.aborted || this.probe !== p || performance.now() >= until || p.pc.connectionState === "failed" || p.pc.iceConnectionState === "failed") done(false);
      }, 25);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  private watch(a: Attempt) {
    const { pc, video, ownedVideo } = a;
    video.muted = true; video.playsInline = true; video.autoplay = true;
    if (ownedVideo) {
      // Fallback hidden video for callers/tests without a visible <video> surface.
      Object.assign(video.style, { position: "fixed", top: "0", left: "0", width: "1px", height: "1px", opacity: "0", pointerEvents: "none" });
      video.setAttribute("aria-hidden", "true");
      document.body.append(video);
    }
    this.attachActiveWatch(a);
  }

  private attachActiveWatch(a: Attempt) {
    const { pc, video, ownedVideo } = a;
    let busy = false;
    const clearDisconnected = () => {
      a.disconnectedAt = undefined;
      if (a.disconnectTimer !== undefined) { clearTimeout(a.disconnectTimer); a.disconnectTimer = undefined; }
    };
    const handleDisconnected = () => {
      if (this.attempt !== a || !a.painted) return;
      if (a.disconnectedAt === undefined) {
        a.disconnectedAt = performance.now();
        a.unpainted = undefined;
        // Allow WebRTC's built-in ICE connectivity/consent checks a bounded grace
        // window to recover from transient packet loss before falling back to TCP.
        if (a.disconnectTimer !== undefined) clearTimeout(a.disconnectTimer);
        a.disconnectTimer = setTimeout(() => {
          a.disconnectTimer = undefined;
          if (this.attempt !== a || !a.painted) return;
          if (a.disconnectedAt !== undefined && (pc.connectionState === "disconnected" || pc.iceConnectionState === "disconnected")) {
            void this.retire(a, "ice");
          }
        }, SCREEN_RTC_ICE_DISCONNECTED_GRACE_MS);
      }
    };
    const pollStats = () => {
      if (this.attempt !== a || busy) return;
      const now = performance.now();
      if (a.painted) {
        if (pc.connectionState === "failed" || pc.connectionState === "closed" || pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed" || a.track?.readyState === "ended") {
          void this.retire(a, pc.iceConnectionState === "failed" ? "ice" : "media");
          return;
        }
        if (pc.connectionState === "disconnected" || pc.iceConnectionState === "disconnected") {
          handleDisconnected();
          if (a.disconnectedAt !== undefined && now - a.disconnectedAt >= SCREEN_RTC_ICE_DISCONNECTED_GRACE_MS) {
            void this.retire(a, "ice");
            return;
          }
        } else if (a.disconnectedAt !== undefined) {
          clearDisconnected();
        }
        if (a.track?.muted === true) {
          a.mutedSince ??= now;
          if (now - a.mutedSince >= TRACK_MUTED_STALL_MS && now - a.lastPaintAt >= TRACK_MUTED_STALL_MS) {
            void this.retire(a, "media");
            return;
          }
        } else {
          a.mutedSince = undefined;
        }
        // Lightweight idle DataChannel heartbeat: distinguishes a healthy static
        // desktop from a silently blackholed UDP transport without killing UDP on
        // damage-driven idle screens.
        if (a.inputChannel?.readyState === "open") {
          if (now - a.lastPaintAt >= DC_HEARTBEAT_INTERVAL_MS && (a.lastPingAt === undefined || now - a.lastPingAt >= DC_HEARTBEAT_INTERVAL_MS)) {
            this.sendDcHeartbeatPing(a, now);
          }
          if (a.dcHeartbeatSupported && a.lastPongAt !== undefined && now - Math.max(a.lastPaintAt, a.lastPongAt) >= DC_HEARTBEAT_TIMEOUT_MS) {
            void this.retire(a, "media");
            return;
          }
        }
      }
      busy = true;
      void pc.getStats().then(report => {
        if (this.attempt !== a) return;
        const live = [...report.values()].find(value => value.type === "inbound-rtp" && value.kind === "video") as (Record<string, unknown> | undefined);
        const transport = live && report.get(live.transportId as string) as (Record<string, unknown> | undefined);
        const selected = transport && report.get(transport.selectedCandidatePairId as string) as (Record<string, unknown> | undefined);
        const local = selected && report.get(selected.localCandidateId as string) as (Record<string, unknown> | undefined);
        const remote = selected && report.get(selected.remoteCandidateId as string) as (Record<string, unknown> | undefined);
        const check = classifyRouteStats(a.mode, transport, local, remote);
        if (check.status === "ok") {
          a.route = check.route;
          // A still screen may produce just one picture before ICE stats
          // arrive. Admit it only after both route and stamp are verified.
          if (!a.painted && !a.ownedVideo && a.lastPicture) {
            const { timestamp, width, height } = a.lastPicture;
            const stamp = a.stamps.get(timestamp);
            if (stamp) {
              a.stamps.delete(timestamp);
              this.draw(a, video, width, height, stamp);
              if (this.attempt !== a) return;
            }
          }
          a.missingRouteSince = undefined;
          if (a.painted && a.activatedAt !== undefined && performance.now() - a.activatedAt >= FLAP_STABLE_MS) {
            this.retryAttempts = 0;
            if (a.mode !== "relay") {
              this.directProbeAttempts = 0;
              this.preferRelayAfterFlap = false;
            }
          }
        } else if (check.status === "invalid") {
          a.route = undefined;
          if (a.painted) { void this.retire(a, "media"); return; }
          a.lastPicture = undefined;
        } else if (!a.painted) {
          // Initial admission always requires full positive route verification.
          a.route = undefined;
        } else {
          // Preserve `a.route` across transient single-sample omissions, but
          // retire if route stats vanish continuously while no frames paint.
          const sampleNow = performance.now();
          a.missingRouteSince ??= sampleNow;
          if (sampleNow - a.missingRouteSince >= MISSING_ROUTE_STALL_MS && sampleNow - a.lastPaintAt >= MISSING_ROUTE_STALL_MS) {
            void this.retire(a, "media");
            return;
          }
        }
        if (a.painted && live) {
          if (check.status === "ok" && !a.ownedVideo && a.pacer === undefined && a.frameConfirmed && a.track
            && typeof live.framesDecoded === "number" && typeof requestAnimationFrame === "function"
            && "MediaStreamTrackProcessor" in globalThis) {
            a.paintSample = screenPaintLag(a.paintSample, performance.now(), live.framesDecoded, a.paints ?? 0);
            if (a.paintSample.lag >= 2) this.startPacing(a, a.track);
          }
          const codecEntry = report.get(live.codecId as string) as { mimeType?: string } | undefined;
          const codec = codecEntry?.mimeType?.toLowerCase();
          const decoderImplementation = typeof live.decoderImplementation === "string" && live.decoderImplementation ? live.decoderImplementation : undefined;
          const powerEfficientDecoder = typeof live.powerEfficientDecoder === "boolean" ? live.powerEfficientDecoder : undefined;
          this.onStats({
            bytes: (live.bytesReceived as number | undefined) ?? 0,
            dropped: (live.framesDropped as number | undefined) ?? 0,
            codec: codec === "video/h264" ? "h264" : codec === "video/vp8" ? "vp8" : "",
            ...(decoderImplementation ? { decoderImplementation } : {}),
            ...(powerEfficientDecoder !== undefined ? { powerEfficientDecoder } : {}),
          });
        }
      }).catch(() => undefined).finally(() => { busy = false; });
    };
    a.pollStats = pollStats;
    pc.onconnectionstatechange = () => {
      if (this.attempt !== a) return;
      if (pc.connectionState === "connected") {
        if (pc.iceConnectionState !== "disconnected") clearDisconnected();
        pollStats();
      } else if (pc.connectionState === "disconnected") {
        handleDisconnected();
      } else if ((pc.connectionState === "failed" || pc.connectionState === "closed") && a.painted) {
        void this.retire(a, "media");
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (this.attempt !== a) return;
      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        if (pc.connectionState !== "disconnected") clearDisconnected();
        pollStats();
      } else if (pc.iceConnectionState === "disconnected") {
        handleDisconnected();
      } else if ((pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed") && a.painted) {
        void this.retire(a, "ice");
      }
    };
    pc.ontrack = event => {
      if (this.attempt !== a) return;
      if (event.track.kind === "audio") {
        a.audioTrack = event.track;
        event.track.onmute = () => {
          if (this.attempt === a && this.audioActive && !this.isAudioPending) this.options.onAudioStall?.();
        };
        this.syncAudioPlayback();
        if (a.frameConfirmed && !a.autoAudioStarted && !this.audioActive && this.audioEnabled && this.audioAllowed && this.audioVisible && !this.life.signal.aborted) {
          a.autoAudioStarted = true;
          void this.sendRemoteAudio(true);
        }
        return;
      }
      if (event.track.kind !== "video") return;
      a.pacer?.stop();
      a.pacer = undefined;
      a.recentPaints = undefined;
      a.paintSample = undefined;
      a.track = event.track;
      const receiver = event.receiver as (RTCRtpReceiver & { playoutDelayHint?: number; jitterBufferTarget?: number }) | undefined;
      if (receiver) {
        try { if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0; } catch { /* unsupported */ }
        try { if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0; } catch { /* unsupported */ }
      }
      video.srcObject = new MediaStream([event.track]);
      void video.play().catch(() => undefined);
      pollStats();
    };
    const next: VideoFrameRequestCallback = (_now, meta) => {
      if (this.attempt !== a) return;
      a.callback = video.requestVideoFrameCallback(next);
      if (!a.route) {
        a.lastPicture = !ownedVideo && Number.isInteger(meta.rtpTimestamp) && this.sizeValid(meta.width, meta.height, false)
          ? { timestamp: meta.rtpTimestamp!, width: meta.width, height: meta.height } : undefined;
        pollStats();
        return;
      }
      if (!Number.isInteger(meta.rtpTimestamp)) return;
      if (!this.sizeValid(meta.width, meta.height, a.painted)) {
        if (a.painted) void this.retire(a);
        return;
      }
      const timestamp = meta.rtpTimestamp!;
      // A duplicate or older video callback is normal after a paced paint.
      // It is not evidence that the processor stalled during desktop idle.
      if (a.pacer?.active && a.lastPicture && ((timestamp - a.lastPicture.timestamp) | 0) <= 0) return;
      if (a.pacer?.ownsRefresh(performance.now())) return;
      const stamp = a.stamps.get(timestamp);
      a.stamps.delete(timestamp);
      if (stamp || a.painted) {
        if (!this.draw(a, video, meta.width, meta.height, stamp, timestamp)) return;
      }
      a.lastPicture = { timestamp, width: meta.width, height: meta.height };
      if (!a.painted && ownedVideo) {
        const scratch = a.scratch ??= document.createElement("canvas");
        if (scratch.width !== meta.width) scratch.width = meta.width;
        if (scratch.height !== meta.height) scratch.height = meta.height;
        scratch.getContext("2d", { alpha: false })?.drawImage(video, 0, 0, meta.width, meta.height);
      }
    };
    a.callback = video.requestVideoFrameCallback(next);
    clearInterval(a.statsTimer);
    a.statsTimer = setInterval(pollStats, 250);
  }

  private watchProbe(p: Attempt) {
    const { pc, video } = p;
    video.muted = true; video.playsInline = true; video.autoplay = true;
    Object.assign(video.style, { position: "fixed", top: "0", left: "0", width: "1px", height: "1px", opacity: "0", pointerEvents: "none" });
    video.setAttribute("aria-hidden", "true");
    document.body.append(video);
    let busy = false;
    const pollStats = () => {
      if (this.probe !== p || busy) return;
      if (pc.connectionState === "failed" || pc.connectionState === "closed") { p.abort?.abort(); return; }
      busy = true;
      void pc.getStats().then(report => {
        if (this.probe !== p) return;
        const live = [...report.values()].find(value => value.type === "inbound-rtp" && value.kind === "video") as (Record<string, unknown> | undefined);
        const transport = live && report.get(live.transportId as string) as (Record<string, unknown> | undefined);
        const selected = transport && report.get(transport.selectedCandidatePairId as string) as (Record<string, unknown> | undefined);
        const local = selected && report.get(selected.localCandidateId as string) as (Record<string, unknown> | undefined);
        const remote = selected && report.get(selected.remoteCandidateId as string) as (Record<string, unknown> | undefined);
        const check = classifyRouteStats(p.mode, transport, local, remote);
        p.route = check.status === "ok" && check.route !== "udp_vps_relay" ? check.route : undefined;
      }).catch(() => undefined).finally(() => { busy = false; });
    };
    p.pollStats = pollStats;
    pc.onconnectionstatechange = () => {
      if (this.probe !== p) return;
      if (pc.connectionState === "connected") pollStats();
      else if (pc.connectionState === "failed" || pc.connectionState === "closed") p.abort?.abort();
    };
    pc.oniceconnectionstatechange = () => {
      if (this.probe !== p) return;
      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") pollStats();
    };
    pc.ontrack = event => {
      if (this.probe !== p) return;
      if (event.track.kind === "audio") {
        p.audioTrack = event.track;
        return;
      }
      if (event.track.kind !== "video") return;
      p.track = event.track;
      const receiver = event.receiver as (RTCRtpReceiver & { playoutDelayHint?: number; jitterBufferTarget?: number }) | undefined;
      if (receiver) {
        try { if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0; } catch { /* unsupported */ }
        try { if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0; } catch { /* unsupported */ }
      }
      video.srcObject = new MediaStream([event.track]);
      void video.play().catch(() => undefined);
      pollStats();
    };
    const next: VideoFrameRequestCallback = (_now, meta) => {
      if (this.probe !== p || p.confirmed) return;
      p.callback = video.requestVideoFrameCallback(next);
      if (!p.route) { pollStats(); return; }
      if (!Number.isInteger(meta.rtpTimestamp)) return;
      if (!this.sizeValid(meta.width, meta.height, false)) return;
      const timestamp = meta.rtpTimestamp!;
      p.lastPicture = { timestamp, width: meta.width, height: meta.height };
      const stamp = p.stamps.get(timestamp);
      p.stamps.delete(timestamp);
      if (stamp) this.markProbeReady(p, video, meta.width, meta.height, stamp);
      else {
        const scratch = p.scratch ??= document.createElement("canvas");
        if (scratch.width !== meta.width) scratch.width = meta.width;
        if (scratch.height !== meta.height) scratch.height = meta.height;
        scratch.getContext("2d", { alpha: false })?.drawImage(video, 0, 0, meta.width, meta.height);
      }
    };
    p.callback = video.requestVideoFrameCallback(next);
    p.statsTimer = setInterval(pollStats, 250);
  }

  private markProbeReady(p: Attempt, picture: CanvasImageSource, width: number, height: number, stamp: ScreenRtcFrame) {
    if (this.probe !== p || !p.route || p.confirmed) return;
    const pending = this.probeReceipts;
    if (pending.has(stamp.frameSequence)) return;
    p.readyFrame = { picture, width, height };
    pending.set(stamp.frameSequence, p.nonce);
    if (pending.size > 120) pending.delete(pending.keys().next().value!);
    this.onReceipt(stamp, true);
  }

  /** Atomically swap a verified direct probe in front of an active relay stream
   * with no TCP fallback or black screen. The Hub closes the superseded relay
   * lease once it confirms the promoted direct frame ACK. */
  private promoteProbe(p: Attempt) {
    const old = this.attempt;
    const ready = p.readyFrame;
    if (!old || !ready || this.probe !== p) return;
    this.probe = undefined;
    p.isProbe = false;
    p.readyFrame = undefined;
    p.abort = undefined;
    clearInterval(p.statsTimer); p.statsTimer = undefined;
    if (p.callback !== undefined) { p.video.cancelVideoFrameCallback(p.callback); p.callback = undefined; }

    clearInterval(old.statsTimer); old.statsTimer = undefined;
    if (old.disconnectTimer !== undefined) { clearTimeout(old.disconnectTimer); old.disconnectTimer = undefined; }
    if (old.callback !== undefined) { old.video.cancelVideoFrameCallback(old.callback); old.callback = undefined; }
    if (!old.pacer?.active && old.painted && !old.ownedVideo && old.lastPicture) {
      try { this.options.onVideoRetire?.(old.video, old.lastPicture.width, old.lastPicture.height); } catch { /* best-effort snapshot */ }
    }
    old.pacer?.stop();
    this.retireInputChannel(old, false);

    // Paint the confirmed probe picture onto the canvas before rebinding the
    // visible video. Its first compositor callback restores the live overlay.
    this.flushAudioConfirmWaiters(old, { allowed: this.audioAllowed, active: false });
    if (old.audioTrack) old.audioTrack.onmute = null;
    this.attempt = p;
    p.activatedAt = performance.now();
    this.routeSwitchCooldownUntil = p.activatedAt + ROUTE_SWITCH_COOLDOWN_MS;
    if (this.audioActive) {
      if (p.audioTrack) {
        p.frameConfirmed = true;
        p.autoAudioStarted = true;
      } else {
        this.audioActive = false;
        this.detachAudioElement();
        this.options.onAudioState?.({ allowed: this.audioAllowed, active: false });
      }
    }
    this.draw(p, ready.picture, ready.width, ready.height);

    const tempVideo = p.video;
    if (this.options.videoElement && p.track) {
      p.video = this.options.videoElement;
      p.ownedVideo = false;
      p.video.muted = true; p.video.playsInline = true; p.video.autoplay = true;
      p.video.srcObject = new MediaStream([p.track]);
      void p.video.play().catch(() => undefined);
      tempVideo.srcObject = null;
      tempVideo.remove();
    } else {
      old.video.srcObject = null;
      if (old.ownedVideo) old.video.remove();
    }

    old.pc.onconnectionstatechange = null;
    old.pc.oniceconnectionstatechange = null;
    old.pc.ontrack = null;
    old.pc.close();

    if (p.audioTrack) {
      p.audioTrack.onmute = () => {
        if (this.attempt === p && this.audioActive && !this.isAudioPending) this.options.onAudioStall?.();
      };
    }
    this.attachActiveWatch(p);
    this.syncAudioPlayback();
    if (p.inputChannel?.readyState !== "open") this.options.onInputChannel?.(false);
  }

  private startPacing(a: Attempt, track: MediaStreamTrack) {
    try {
      a.pacer = new ScreenFramePacer(track, (frame, timestamp) => {
        if (this.attempt !== a || a.track !== track || !a.route) return false;
        // Both sinks can receive the same first frame. Compare on the RTP
        // clock across wrap, before changing the displayed stamp or ACK.
        const prev = a.lastPicture?.timestamp;
        if (prev !== undefined && ((timestamp - prev) | 0) <= 0) return false;
        const width = frame.displayWidth, height = frame.displayHeight;
        if (!this.sizeValid(width, height, true)) { void this.retire(a); return false; }
        const stamp = a.stamps.get(timestamp);
        a.stamps.delete(timestamp);
        if (!this.draw(a, frame, width, height, stamp, timestamp)) return false;
        a.lastPicture = { timestamp, width, height };
        return true;
      });
    } catch { a.pacer = null; } // Unsupported track processor: keep direct playback.
  }

  private sizeValid(width: number, height: number, painted: boolean) {
    if (width <= 0 || height <= 0) return false;
    const display = this.join.session.display, quality = screenQualityProfile(this.join.quality);
    // Initial HD admission requires full expected dimensions before switching off TCP;
    // once playing on UDP, allow graceful transient resolution scaling within aspect
    // and profile bounds without permanently dropping the session back to TCP.
    if (this.requiredSize && !painted) return width === this.requiredSize.width && height === this.requiredSize.height;
    const expectedAspect = this.requiredSize
      ? this.requiredSize.width / this.requiredSize.height
      : display.width / display.height;
    const minOk = !this.requiredSize || (width >= MIN_ADAPTIVE_WIDTH && height >= MIN_ADAPTIVE_HEIGHT);
    return minOk && Math.max(width, height) <= quality.longEdge && width * height <= quality.area
      && Math.abs(width / height - expectedAspect) <= .03;
  }

  private draw(a: Attempt, picture: CanvasImageSource, width: number, height: number, stamp?: ScreenRtcFrame, timestamp?: number) {
    if (this.attempt !== a || !a.route) return;
    const firstPaint = !a.painted;
    // Stamps queued before their pictures can also arrive out of order.
    if (stamp && a.lastReceipt !== undefined && stamp.frameSequence <= a.lastReceipt) stamp = undefined;
    if (this.onDraw({ picture, width, height, route: a.route, stamp, ...(!a.ownedVideo && picture === a.video ? { directVideo: true } : {}) }) === false) return;
    if (this.attempt !== a) return;
    a.paints = (a.paints ?? 0) + 1;
    a.painted = true; a.lastPaintAt = performance.now(); a.scratch = undefined;
    if (stamp) a.lastReceipt = stamp.frameSequence;
    else if (timestamp !== undefined && a.frameConfirmed && !a.isProbe) {
      const recent = a.recentPaints ??= new Map();
      recent.set(timestamp, a.lastPaintAt);
      if (recent.size > MAX_RECENT_PAINTS) recent.delete(recent.keys().next().value!);
    }
    a.mutedSince = undefined; a.missingRouteSince = undefined; a.unpainted = undefined;
    if (firstPaint && a.activatedAt === undefined) a.activatedAt = a.lastPaintAt;
    if (firstPaint) {
      if (a.inputChannel?.readyState === "open") {
        this.sendDcHeartbeatPing(a, a.lastPaintAt);
        if (a.inputChannel?.readyState === "open") this.options.onInputChannel?.(true);
      }
      a.onPainted?.();
    }
    return true;
  }

  private async retireProbe(p: Attempt) {
    if (this.probe !== p) return;
    this.probe = undefined;
    clearInterval(p.statsTimer); p.statsTimer = undefined;
    if (p.callback !== undefined) { p.video.cancelVideoFrameCallback(p.callback); p.callback = undefined; }
    this.retireInputChannel(p, false);
    p.video.srcObject = null;
    if (p.ownedVideo) p.video.remove();
    p.pc.onconnectionstatechange = null;
    p.pc.oniceconnectionstatechange = null;
    p.pc.ontrack = null;
    p.pc.close();
    await this.release(p.nonce);
  }

  private async retire(a: Attempt, failure?: RtcFailure, suppressFlap = false) {
    if (this.attempt !== a) return;
    this.attempt = undefined;
    this.flushAudioConfirmWaiters(a, { allowed: this.audioAllowed, active: false, reason: "screen_audio_udp_required" });
    if (a.audioTrack) a.audioTrack.onmute = null;
    clearInterval(a.statsTimer); a.statsTimer = undefined;
    if (a.disconnectTimer !== undefined) { clearTimeout(a.disconnectTimer); a.disconnectTimer = undefined; }
    this.clearDirectProbeTimer();
    if (this.probe) {
      this.probe.abort?.abort();
      void this.retireProbe(this.probe);
    }
    if (a.callback !== undefined) { a.video.cancelVideoFrameCallback(a.callback); a.callback = undefined; }
    if (!a.pacer?.active && a.painted && !a.ownedVideo && a.lastPicture) {
      try { this.options.onVideoRetire?.(a.video, a.lastPicture.width, a.lastPicture.height); } catch { /* best-effort snapshot */ }
    }
    this.options.onInputChannel?.(false);
    a.pacer?.stop();
    this.retireInputChannel(a, false);
    this.detachAudioElement();
    if (this.audioActive) {
      this.audioActive = false;
      this.options.onAudioState?.({ allowed: this.audioAllowed, active: false });
    }
    a.video.srcObject = null;
    if (a.ownedVideo) a.video.remove();
    a.pc.onconnectionstatechange = null;
    a.pc.oniceconnectionstatechange = null;
    a.pc.ontrack = null;
    a.pc.close();
    if (a.painted) {
      const stable = a.activatedAt !== undefined && performance.now() - a.activatedAt >= FLAP_STABLE_MS;
      if (!suppressFlap && !stable && a.mode !== "relay") {
        this.directProbeAttempts++;
        this.preferRelayAfterFlap = true;
        this.routeSwitchCooldownUntil = performance.now() + ROUTE_SWITCH_COOLDOWN_MS;
      }
      this.onFallback();
    }
    if (failure) this.onFailure(failure);
    if (!this.life.signal.aborted && !this.retriesDisabled && failure !== undefined && !this.running) {
      this.scheduleRetry();
    }
    await this.release(a.nonce);
  }

  private async release(nonce: string) {
    const { id: sessionId, generation } = this.join.session;
    try {
      await this.signaler.request({ type: "close", sessionId, generation, nonce }, timeoutSignal(2000));
    } catch (error) {
      if (isTerminalAuthError(error)) {
        this.retriesDisabled = true;
        this.clearRetryTimer();
        this.clearDirectProbeTimer();
      }
      /* The Hub also expires attempts if signaling is gone. */
    }
  }
}
