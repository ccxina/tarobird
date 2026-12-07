import { SCREEN_FLIGHT_MAX, SCREEN_FLIGHT_MIN, SCREEN_HELD_MAX_MS, screenH264Codec, screenQualityProfile, type ScreenQuality } from "../../src/client-protocol/screen-quality.js";
import { SCREEN_FRAME_FRESH_MS, screenStreamSchema, screenViewerEventSchema, type ScreenInputEvent, type ScreenPointer, type ScreenJoin, type ScreenStream } from "../../src/client-protocol/remote-screen.js";
import { readScreenFrame, SCREEN_HEADER_BYTES } from "../../src/client-protocol/screen-wire.js";
import { ScreenMetricsTracker, type ScreenPerformanceSnapshot, type ScreenRouteKind } from "../../src/client-protocol/screen-metrics.js";
import { electronScreenViewerTransport, type ScreenViewerChannel, type ScreenViewerPort, type ScreenViewerTransport } from "./screen-viewer-transport.js";

import { SCREEN_RTC_SEQUENCE_START, type ScreenRtcFrame } from "../../src/client-protocol/screen-rtc.js";
import { ScreenRtcReceiver, type ScreenRtcSignaling, type RtcDraw, type RtcFailure, type RtcStats } from "./screen-rtc-receiver.js";

export type ViewerRtcProgress = "not_negotiated" | "waiting" | "trying" | RtcFailure;
export type ViewerState = { pointer?: ScreenPointer; inputTransport?: ScreenPerformanceSnapshot["inputTransport"]; state: string; reason?: string; controlAllowed?: boolean; controlling: boolean; pending: boolean; fresh: boolean; width?: number; height?: number; metrics?: ScreenPerformanceSnapshot; rtcProgress?: ViewerRtcProgress; rtcHdDecoderUnavailable?: boolean; rtcVideoActive?: boolean };
/** Desktop input validity: this window is focused and visible and the canvas
 * holds focus, so clicking the chat input stops remote control at once. */
export function screenCanvasFocused(canvas: HTMLCanvasElement) { return document.hasFocus() && document.activeElement === canvas && document.visibilityState === "visible"; }
export type RemoteScreenViewerOptions = {
  /** Carries this session's messages; the Electron main process by default. */
  transport?: ScreenViewerTransport;
  /** The capacity this session was opened with (`screenOpen({ flight })`): frames
   * accepted before their receipts, and every receipt then says how long this
   * viewer held the frame. Omitted: three, and receipts as they always were. */
  flight?: number;
  /** Whether local input may drive the target right now. Gates every input,
   * lease renewal and the `input-focus` report; `screenCanvasFocused` by default.
   * A replacement must only add the viewer's own controls, never loosen the rest. */
  inputActive?: (canvas: HTMLCanvasElement) => boolean;
  /** Route label & UDP opt-in state reported by the Host for the performance overlay. */
  routeHint?: ScreenRouteKind;
  udpRequested?: boolean;
  udpConnected?: boolean;
  /** NTP-midpoint estimated server-minus-client clock offset (ms) from screenOpen. */
  serverTimeOffsetMs?: number;
  rtcSignaling?: ScreenRtcSignaling;
  /** Optional visible <video> element overlaid on the canvas for zero-copy hardware-composited WebRTC display. */
  videoElement?: HTMLVideoElement;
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
  state: ViewerState = { state: "connecting", controlling: false, pending: false, fresh: false };
  private port?: ScreenViewerPort; private decoder?: VideoDecoder; private stream?: ScreenStream;
  private frames = new Map<number, { generation: number; at: number; captureMs: number }>();
  private readonly metricsTracker = new ScreenMetricsTracker();
  private readonly rtcSignaling?: ScreenRtcSignaling;
  private readonly videoElement?: HTMLVideoElement;
  private rtcAllowed: boolean;
  private rtc?: ScreenRtcReceiver;
  private rtcActive = false;
  private rtcRoute?: ScreenRouteKind;
  private rtcStartedAt = 0;
  private rtcStats?: RtcStats;
  private tcpRoute: ScreenRouteKind;
  private udpRequested: boolean;
  private readonly serverTimeOffsetMs: number;
  private readonly serverClockEpochMs: number;
  private readonly serverClockMonoMs: number;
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
  private controlRequested = false; private controlGeneration = 0;
  /** A Start request not yet sent to the Host: it is held while the UDP
   * attempt is in flight (see `control`). Nothing is requested, no lease exists
   * and no input is accepted while it is set. `timer` is the TCP deadline; it is
   * gone once a UDP picture has been presented. */
  private controlWait?: { timer: ReturnType<typeof setTimeout> };
  /** When the current UDP attempt began, and whether it is still undecided. */
  private rtcAttemptAt = -Infinity; private rtcAttemptOpen = false;
  private minimumGeneration = 1; private streamEpoch = 0;
  private decodeErrors = 0; private lastKeyframeRequestAt = -Infinity; private recoveringKeyframe = false;
  private keyframeTimer?: ReturnType<typeof setTimeout>;
  private readonly channel: ScreenViewerChannel; private readonly inputActive: (canvas: HTMLCanvasElement) => boolean;
  private readonly flight: number; private readonly reportHeld: boolean;
  constructor(readonly join: ScreenJoin, private canvas: HTMLCanvasElement, private change: (state: ViewerState) => void, options: RemoteScreenViewerOptions = {}) {
    this.rtcSignaling = options.rtcSignaling;
    this.videoElement = options.videoElement;
    this.rtcAllowed = join.rtc === true && !!options.rtcSignaling;
    this.state.rtcProgress = this.rtcAllowed ? "waiting" : "not_negotiated";
    this.tcpRoute = options.routeHint ?? "tcp_default";
    this.udpRequested = options.udpRequested ?? join.rtc === true;
    this.channel = (options.transport ?? electronScreenViewerTransport)(join);
    this.inputActive = options.inputActive ?? screenCanvasFocused;
    this.reportHeld = options.flight !== undefined;
    this.flight = Math.min(SCREEN_FLIGHT_MAX, Math.max(SCREEN_FLIGHT_MIN, Math.floor(options.flight ?? SCREEN_FLIGHT_MIN)));
    this.state.controlAllowed = join.session.controlAllowed;
    this.serverTimeOffsetMs = options.serverTimeOffsetMs !== undefined && Number.isFinite(options.serverTimeOffsetMs)
      ? options.serverTimeOffsetMs
      : join.serverTime - Date.now();
    this.serverClockMonoMs = performance.now();
    this.serverClockEpochMs = Date.now() + this.serverTimeOffsetMs;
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
      if (this.rtcActive && now - (this.picture?.at ?? this.rtcStartedAt) > RTC_INACTIVE_MS) this.rtc?.fallback("media");
      if (fresh) this.maybeRenew(now);
      // A held Start request follows input focus like control does: leaving the picture drops it.
      if (this.controlWait && !this.focused()) this.cancelControlWait();
      if (!this.disposed && this.port && this.visible && this.state.state !== "closed" && now - this.lastMetricsAt >= 500) {
        this.lastMetricsAt = now;
        this.update({ metrics: this.metricsTracker.snapshot(now) });
      }
    }, 250);
  }
  private estServerNow(monoNow: number) { return this.serverClockEpochMs + (monoNow - this.serverClockMonoMs); }
  private pictureFresh(now: number) { return !!this.picture && now < this.picture.localExpiresAt; }
  private maybeRenew(now: number) {
    if (!this.lease || !this.picture || !this.visible || !this.focused() || this.usedChallenge === this.lease.challenge) return;
    const remaining = this.picture.localExpiresAt - now;
    if (remaining <= 0) return;
    const challengeSoon = this.lease.challengeExpiresAt !== undefined && this.estServerNow(now) >= this.lease.challengeExpiresAt - RENEW_CHALLENGE_LEAD_MS;
    if (!challengeSoon && (now - this.lastRenewAt < RENEW_INTERVAL_MS || remaining < RENEW_MIN_FRAME_REMAINING_MS)) return;
    this.usedChallenge = this.lease.challenge;
    this.lastRenewAt = now;
    this.send({ type: "renew", leaseId: this.lease.id, challenge: this.lease.challenge, frameSequence: this.picture.sequence });
  }
  private pauseControl(reason: string) {
    this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear();
    const hadControl = this.state.controlling || this.state.pending || this.controlRequested || !!this.lease;
    this.controlRequested = false; this.lease = undefined; this.usedChallenge = ""; this.lastRenewAt = -Infinity;
    if (hadControl) { this.pausedReason = reason; this.send({ type: "release" }); }
    this.update({ ...(this.state.state === "controlling" ? { state: "viewing" } : {}), fresh: false, controlling: false, pending: false, ...(hadControl ? { reason } : {}) });
  }
  setRoute(route: ScreenRouteKind, options: { udpRequested?: boolean; udpConnected?: boolean } = {}) {
    this.tcpRoute = route;
    if (options.udpRequested !== undefined) this.udpRequested = options.udpRequested;
    if (options.udpRequested === false && this.rtcAllowed) {
      // The Hub revokes RTC for this session when its UDP policy turns off.
      this.rtcAllowed = false;
      this.rtc?.stop(); this.rtc = undefined;
      this.update({ rtcProgress: "not_negotiated", rtcHdDecoderUnavailable: false });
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
    const changed = (Object.keys(next) as (keyof ViewerState)[]).some(key => this.state[key] !== next[key]);
    if (changed) this.state = { ...this.state, ...next };
    const focused = this.state.controlling && this.focused();
    if (focused !== this.inputFocused) { this.inputFocused = focused; this.send({ type: "input-focus", enabled: focused }); }
    if (changed) this.change(this.state);
  }
  private focused() { return this.inputActive(this.canvas); }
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
    try { await this.channel.open(network, { attach: port => this.attach(port), fail: reason => this.fail(reason) }); }
    catch (error) { this.fail(error instanceof Error ? error.message : "screen_open_failed"); throw error; }
  }
  private attach(port: ScreenViewerPort) {
    if (this.disposed) { port.close(); return; }
    this.port = port; this.lastMetricsAt = performance.now(); port.start(data => { void this.message(data).catch(error => this.fail(error instanceof Error ? error.message : "screen_decode_failed")); });
    if (!this.visible) this.sendVisibility();
  }
  private checkQuality(value: {width:number;height:number;codec:string}) {
    const limit=screenQualityProfile(this.join.quality);
    if(Math.max(value.width,value.height)>limit.longEdge||value.width*value.height>limit.area||limit.h264Only&&value.codec!=="h264")throw new Error("screen_stream_invalid");
  }
  private startRtc() {
    if (this.rtc || !this.rtcAllowed || !this.rtcSignaling || !this.visible || this.disposed || !this.stream || this.controlRequested || this.state.controlling || this.state.pending) return;
    const rtc = this.rtc = new ScreenRtcReceiver(
      this.join,
      this.rtcSignaling,
      picture => this.drawRtc(picture),
      (stamp, probe) => this.ackRtc(stamp, probe),
      stats => this.updateRtcStats(stats),
      () => this.fallbackRtc(),
      failure => { if (!this.disposed && this.visible) this.update({ rtcProgress: failure }); if (this.rtc === rtc) this.rtcAttemptEnded(); },
      {
        videoElement: this.videoElement,
        onVideoRetire: (video, width, height) => this.snapshotRtcToCanvas(video, width, height),
        canBackgroundUpgrade: () => !this.controlRequested && !this.state.controlling && !this.state.pending && this.visible && !this.disposed,
        commitProbe: (nonce, frameSequence, activate) => this.send({ type: "rtc-promote", nonce, frameSequence, ...(activate ? { activate } : {}) }),
        onTrying: () => { if (!this.disposed && this.visible && !this.rtcActive) this.update({ rtcProgress: "trying" }); },
        onInputChannel: open => {
          if (!open || !this.lease || this.leaseInputTransport === "udp_datachannel") {
            this.metricsTracker.setInputTransport(open ? "udp_datachannel" : "tcp");
          }
          if (!open && this.lease && this.leaseInputTransport === "udp_datachannel") {
            // Explicitly settle control when a DataChannel-pinned lease loses its
            // channel so held keys/buttons are lifted before any TCP lease begins.
            this.release();
          }
        },
      },
    );
    this.rtcAttemptAt = performance.now(); this.rtcAttemptOpen = true;
    this.update({ rtcProgress: "trying", rtcHdDecoderUnavailable: false });
    void rtc.start(this.stream).then(started => {
      if (!started && this.rtc === rtc && this.visible && !this.disposed) this.update({ rtcHdDecoderUnavailable: true });
      if (!started && this.rtc === rtc) this.rtcAttemptEnded();
    });
  }
  /** The UDP attempt is decided without a picture (every route failed, it never
   * started, or it was stopped): a held Start request goes over TCP now. */
  private rtcAttemptEnded() {
    this.rtcAttemptOpen = false;
    if (this.controlWait && !this.rtcActive) this.settleControlWait();
  }
  private snapshotRtcToCanvas(video: HTMLVideoElement, width: number, height: number) {
    if (this.disposed || width <= 0 || height <= 0 || video.readyState < 2) return;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    const context = this.canvas.getContext("2d", { alpha: false });
    if (context) context.drawImage(video, 0, 0, width, height);
  }
  private drawRtc({ picture, width, height, route, stamp, directVideo }: RtcDraw) {
    if (!this.visible || this.disposed) return;
    if (!this.rtcActive) {
      // A request already made to the Host over TCP keeps its route. A held one
      // (`controlWait`) has asked for nothing yet and is exactly what waits here.
      if (this.controlRequested || this.state.controlling || this.state.pending && !this.controlWait) {
        this.rtc?.stop(); this.rtc = undefined; this.rtcAttemptOpen = false; return;
      }
      if (!stamp || stamp.streamGeneration !== this.minimumGeneration) return;
      this.rtcActive = true; this.rtcStartedAt = performance.now(); this.rtcAttemptOpen = false;
      // A picture painted just before the negotiation deadline still needs a
      // round trip to confirm. Only the first paint can extend this timer.
      if (this.controlWait) {
        const remaining = this.rtcAttemptAt + SCREEN_CONTROL_UPGRADE_WAIT_MS - this.rtcStartedAt;
        this.armControlWait(Math.max(remaining, SCREEN_CONTROL_CONFIRM_GRACE_MS));
      }
      this.clearKeyframeTimer(); this.recoveringKeyframe = false; this.decodeErrors = 0;
      this.clearMove(); this.picture = undefined; this.frames.clear(); this.closeDecoder(); this.stream = undefined; ++this.streamEpoch;
      this.metricsTracker.resetStream(this.minimumGeneration);
      this.update({ fresh: false, rtcVideoActive: directVideo === true });
    }
    if (!directVideo) {
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      const context = this.canvas.getContext("2d", { alpha: false });
      if (!context) { this.rtc?.stop(); return; }
      context.drawImage(picture, 0, 0, width, height);
    }
    if (this.rtcRoute && this.rtcRoute !== route) this.rtcStats = undefined;
    this.rtcRoute = route;
    this.metricsTracker.setRoute(route, { udpRequested: true, udpConnected: true });
    this.update({ width, height, rtcVideoActive: directVideo === true });
    this.metricsTracker.recordFrameRendered({ nowMs: performance.now() });
    if (stamp) this.ackRtc(stamp);
  }
  private ackRtc(stamp: ScreenRtcFrame, probe = false) {
    if (!this.rtcActive || !this.visible || stamp.streamGeneration !== this.minimumGeneration) return;
    if (probe) {
      this.send({ type: "ack", frameSequence: stamp.frameSequence });
      return;
    }
    if (stamp.encoder || stamp.powerEfficient !== undefined) {
      this.metricsTracker.setEncoderImplementation(stamp.encoder, stamp.powerEfficient);
    }
    const latencyMs = Date.now() + this.serverTimeOffsetMs - stamp.captureMs;
    this.metricsTracker.recordFrameLatency(performance.now(), latencyMs);
    this.send({ type: "ack", frameSequence: stamp.frameSequence });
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
    // A held Start request counts as control here: its UDP picture is gone, so
    // it ends with the same reason instead of being sent against a later one.
    const hadControl = this.state.controlling || this.state.pending || this.controlRequested || !!this.lease;
    this.clearControlWait(); this.rtcAttemptOpen = false;
    this.rtcActive = false; this.rtcRoute = undefined; this.rtcStats = undefined; this.picture = undefined; this.clearMove(); this.clearWheel(); this.clearKeyframeTimer(); this.recoveringKeyframe = false; this.heldKeys.clear(); this.heldButtons.clear();
    this.lease = undefined; this.leaseInputTransport = "tcp"; this.usedChallenge = ""; this.lastRenewAt = -Infinity; this.controlRequested = false;
    if (hadControl) this.pausedReason = "screen_transport_fallback";
    this.metricsTracker.resetStream(this.minimumGeneration);
    this.metricsTracker.setRoute(this.tcpRoute, { udpRequested: this.udpRequested, udpConnected: false });
    if (!this.disposed) this.update({ ...(this.state.state === "controlling" ? { state: "viewing" } : {}), fresh: false, controlling: false, pending: false, ...(hadControl ? { reason: "screen_transport_fallback" } : {}), rtcVideoActive: false, metrics: this.metricsTracker.snapshot(performance.now()) });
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
    if ((value as { type: string }).type === "closed") { this.fail(String((value as { reason: string }).reason)); return; }
    // The App refused this document's control request (its window had no focus) and
    // released instead; no lease will come, so return to "Start control".
    if ((value as { type: string }).type === "control-refused") {
      if (this.state.pending) { this.controlRequested = false; this.lease = undefined; this.update({ controlling: false, pending: false }); }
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
      } else {
        this.clearMove(); this.picture = undefined;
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
              const estServerNow = Date.now() + this.serverTimeOffsetMs;
              const rawLatency = estServerNow - record.captureMs;
              const latencyMs = rawLatency >= 0 && rawLatency <= 30_000 ? Math.max(heldMs, Math.round(rawLatency)) : heldMs;
              this.metricsTracker.recordFrameRendered({ nowMs: paintAt, latencyMs });
              this.frames.delete(sequence);
              this.send({ type: "ack", frameSequence: sequence, ...(this.reportHeld ? { heldMs } : {}) });
              this.startRtc();
            }
          });
        } catch (error) { this.fail(error instanceof Error ? error.message : "screen_decode_failed"); } finally { frame.close(); }
      } });
      decoder.configure(config); this.decoder = decoder; return;
    }
    const event = screenViewerEventSchema.parse(value);
    if (event.type === "cursor") {
      if (this.join.localCursor && this.state.controlling && event.sessionId === this.join.session.id && event.leaseId === this.lease?.id) this.update({ pointer: event.shape });
    } else if (event.type === "rtc-frame") {
      if (event.sessionId === this.join.session.id && event.generation === this.join.session.generation && event.streamGeneration === this.minimumGeneration) this.rtc?.receive(event);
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
      this.update({ fresh: remaining > 0 });
      if (remaining > 0) this.maybeRenew(now);
      // The first confirmed UDP picture carries a Start request that waited for it.
      if (remaining > 0 && rtc && this.controlWait) this.settleControlWait();
    } else if (event.type === "state") {
      if (event.session.generation !== this.join.session.generation || event.session.id !== this.join.session.id) throw new Error("screen_session_changed");
      if (event.streamGeneration && this.stream && event.streamGeneration > this.stream.streamGeneration) { this.clearMove(); this.clearKeyframeTimer(); this.picture = undefined; this.frames.clear(); this.closeDecoder(); this.stream = undefined; ++this.streamEpoch; this.metricsTracker.resetStream(event.streamGeneration); }
      if (this.rtcActive && event.streamGeneration && event.streamGeneration > this.minimumGeneration) {
        this.minimumGeneration = event.streamGeneration; this.rtcStartedAt = performance.now(); this.picture = undefined; this.clearMove(); ++this.streamEpoch;
      }
      if (!event.session.controlAllowed || event.session.reason && !event.lease && !event.controlPending) this.controlRequested = false;
      // A held request has asked the Host for nothing, so an old `reason` says nothing about it; only a withdrawn grant ends it.
      if (!event.session.controlAllowed) this.clearControlWait();
      const permitted = this.controlRequested && this.visible && (event.streamGeneration ?? 0) >= this.controlGeneration;
      const lease = permitted ? event.lease : undefined;
      if (lease?.id !== this.lease?.id) {
        this.update({ pointer: lease && this.join.localCursor ? "embedded" : undefined });
        this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear(); this.lastRenewAt = -Infinity;
        this.sequence = 0;
        this.leaseInputTransport = lease && this.rtcActive && this.rtc?.inputOpen ? "udp_datachannel" : "tcp";
        if (this.rtcActive) this.metricsTracker.setInputTransport(lease ? this.leaseInputTransport : (this.rtc?.inputOpen ? "udp_datachannel" : "tcp"));
      }
      this.lease = lease;
      const controlling = !!lease && event.session.state === "controlling";
      if (controlling || event.session.reason || event.session.state === "closed" || !event.session.controlAllowed) this.pausedReason = undefined;
      const reason = event.session.reason ?? (controlling ? undefined : this.pausedReason);
      this.update({ state: event.session.state === "controlling" && !controlling ? "viewing" : event.session.state, reason, controlAllowed: event.session.controlAllowed, controlling, inputTransport: controlling ? this.leaseInputTransport : undefined,
        pending: !!this.controlWait || this.controlRequested && (!!event.controlPending || !permitted), ...(!this.picture ? { fresh: false } : {}) });
      if (event.session.state === "closed") { this.update({ fresh: false, controlling: false, pending: false }); this.dispose(); }
    }
  }
  control() {
    if (!this.state.controlAllowed || !this.picture || !this.state.fresh || !this.pictureFresh(performance.now()) || !this.visible || this.state.pending) return;
    this.canvas.focus(); this.pausedReason = undefined;
    // A UDP attempt still in flight gets the rest of its budget before this
    // click commits the lease to a route. One click is one request: it is
    // sent once, on UDP if that picture arrives and is confirmed in time, on
    // TCP otherwise, and never again after a lease existed.
    const wait = this.rtc && !this.rtcActive && this.rtcAttemptOpen ? this.rtcAttemptAt + SCREEN_CONTROL_UPGRADE_WAIT_MS - performance.now() : 0;
    if (this.rtc?.committingProbe || wait > 0) {
      this.armControlWait(this.rtc?.committingProbe ? SCREEN_CONTROL_UPGRADE_WAIT_MS : wait);
      this.update({ controlling: false, pending: true, reason: undefined });
      return;
    }
    this.requestControl();
  }
  /** Asks the Host for control against the current picture. */
  private requestControl() {
    this.clearControlWait();
    if (!this.rtcActive && this.rtc) {
      // Never let a background speculative UDP probe finish mid-control and drop the TCP lease.
      this.rtc.stop(); this.rtc = undefined; this.rtcAttemptOpen = false;
      this.update({ rtcProgress: "waiting" });
    } else if (this.rtcActive && this.rtc) {
      // Never let a background relay->direct probe switch peer connections mid-lease.
      this.rtc.cancelProbe();
    }
    this.controlRequested = true; this.controlGeneration = this.minimumGeneration + 1; this.lease = undefined; this.heldKeys.clear(); this.heldButtons.clear(); this.lastRenewAt = -Infinity;
    this.update({ controlling: false, pending: true, reason: undefined }); this.send({ type: "control", frameSequence: this.picture!.sequence });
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
  release() {
    if (this.disposed || this.state.state === "closed") return;
    this.clearControlWait(); this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear(); this.pausedReason = undefined; this.controlRequested = false; this.send({ type: "release" }); this.lease = undefined; this.leaseInputTransport = "tcp"; if (this.rtcActive) this.metricsTracker.setInputTransport(this.rtc?.inputOpen ? "udp_datachannel" : "tcp"); this.usedChallenge = ""; this.lastRenewAt = -Infinity; this.update({ ...(this.state.state === "controlling" ? { state: "viewing" } : {}), controlling: false, pending: false, reason: undefined }); }
  visibility(visible: boolean) { this.requestedVisible = visible; this.applyVisibility(); }
  private applyVisibility() {
    const visible = this.requestedVisible && this.nativeVisible;
    if (this.visible === visible) return;
    this.visible = visible; this.release();
    if (!visible) { this.rtc?.stop(); this.rtc = undefined; }
    this.stream = undefined; this.closeDecoder(); this.clearKeyframeTimer(); this.recoveringKeyframe = false; ++this.streamEpoch; this.picture = undefined; this.frames.clear();
    this.metricsTracker.resetStream(this.minimumGeneration);
    this.sendVisibility();
    this.update({ fresh: false, rtcVideoActive: false, rtcProgress: this.rtcAllowed ? "waiting" : "not_negotiated", rtcHdDecoderUnavailable: false });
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
  private canReleaseInput(event: ScreenInputEvent) {
    if ((event.kind !== "key" && event.kind !== "button") || event.down) return false;
    const held = event.kind === "key" ? this.heldKeys.has(event.code) : this.heldButtons.has(event.button);
    return held && !this.disposed && !!this.lease && !!this.picture && this.visible && this.state.controlling && this.focused();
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
  private sendInput(event: ScreenInputEvent, critical = false) {
    if (!this.lease || !this.picture || (!this.canReleaseInput(event) && !this.canInput())) return false;
    if (event.kind === "key") { if (event.down) this.heldKeys.add(event.code); else this.heldKeys.delete(event.code); }
    else if (event.kind === "button") { if (event.down) this.heldButtons.add(event.button); else this.heldButtons.delete(event.button); }
    if (this.leaseInputTransport === "udp_datachannel") {
      // Pin the entire lease to one ordered transport (DataChannel) so stateful
      // press/release edges can never race across UDP and TCP.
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
        this.sequence = sequence;
        if (event.kind === "move" || event.kind === "button") this.lastSentPoint = { x: event.x, y: event.y };
        return true;
      }
      if (outcome === "dropped") return false;
      if (this.lease) this.release();
      return false;
    }
    this.send({
      type: "input",
      desktopId: this.join.session.desktopId,
      displayId: this.join.session.display.id,
      displayRevision: this.join.session.display.revision,
      leaseId: this.lease!.id,
      sequence: ++this.sequence,
      frameSequence: this.picture!.sequence,
      expiresAt: this.picture!.expiresAt,
      event,
    });
    if (event.kind === "move" || event.kind === "button") this.lastSentPoint = { x: event.x, y: event.y };
    return true;
  }
  private closeDecoder() {
    const decoder = this.decoder; this.decoder = undefined;
    if (decoder && decoder.state !== "closed") { try { decoder.close(); } catch { /* The decoder may have failed before cleanup. */ } }
  }
  private fail(reason: string) { if (this.disposed) return; this.update({ state: "closed", reason, controlling: false, pending: false, fresh: false, rtcVideoActive: false }); this.dispose(); }
  dispose() {
    if (this.disposed) return; this.send({ type: "disconnect" }); this.disposed = true; this.rtc?.stop();
    this.clearControlWait(); this.clearMove(); this.clearWheel(); this.heldKeys.clear(); this.heldButtons.clear(); this.clearKeyframeTimer(); clearInterval(this.timer); this.closeDecoder(); this.frames.clear(); this.port?.close();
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
