import { SCREEN_MAX_CONTROL_BYTES, type ScreenJoin } from "../../src/client-protocol/remote-screen.js";
import { screenRtcAnswerText, screenRtcDirection, screenRtcHasRoute, screenRtcModeSchema, screenRtcPrepareSchema, screenRtcAnswerSchema,
  SCREEN_RTC_HD_H264_MAX_FPS, SCREEN_RTC_INPUT_CHANNEL, type ScreenRtcMode, type ScreenRtcFrame } from "../../src/client-protocol/screen-rtc.js";
import { screenRtcCodecs, screenRtcConfiguration, screenRtcGather, screenRtcHdSupported, screenRtcSelectedRoute } from "../../src/client-protocol/screen-rtc-browser.js";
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
  /** Called right before retiring direct <video> playback so the caller can snapshot the last frame to canvas. */
  onVideoRetire?: (video: HTMLVideoElement, width: number, height: number) => void;
  /** Called when the authenticated WebRTC DataChannel for ephemeral input opens or closes. */
  onInputChannel?: (open: boolean) => void;
};

type Attempt = {
  mode: ScreenRtcMode; nonce: string; pc: RTCPeerConnection; video: HTMLVideoElement; ownedVideo: boolean; scratch?: HTMLCanvasElement;
  lastPicture?: { timestamp: number; width: number; height: number }; callback?: number;
  painted: boolean; route?: RtcRoute; lastPaintAt: number; stamps: Map<number, ScreenRtcFrame>;
  inputChannel?: RTCDataChannel;
  onPainted?: () => void;
  pollStats?: () => void;
};
export const canReceiveScreenRtc = () => typeof RTCPeerConnection === "function"
  && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === "function"
  && typeof RTCRtpReceiver === "function" && screenRtcCodecs(RTCRtpReceiver.getCapabilities?.("video")?.codecs).length > 0;

const MIN_ADAPTIVE_WIDTH = 320;
const MIN_ADAPTIVE_HEIGHT = 180;
const MAX_DC_BUFFERED_BYTES = 65_536;

/** One-shot timed attempts. The existing authenticated TCP picture remains
 * usable until a stamped WebRTC frame has actually been painted. */
export class ScreenRtcReceiver {
  private readonly life = new AbortController();
  private attempt?: Attempt;
  private statsTimer?: ReturnType<typeof setInterval>;
  private started = false;
  private requiredSize?: { width: number; height: number };

  constructor(private readonly join: ScreenJoin, private readonly signaler: ScreenRtcSignaling,
    private readonly onDraw: (value: RtcDraw) => void, private readonly onReceipt: (stamp: ScreenRtcFrame) => void,
    private readonly onStats: (value: RtcStats) => void, private readonly onFallback: () => void,
    private readonly onFailure: (stage: RtcFailure) => void = () => {},
    private readonly options: ScreenRtcReceiverOptions = {}) {}

  get inputOpen(): boolean {
    const a = this.attempt;
    return !!a && a.painted && a.inputChannel?.readyState === "open";
  }

  private retireInputChannel(attempt: Attempt): void {
    const dc = attempt.inputChannel;
    if (!dc) return;
    attempt.inputChannel = undefined;
    dc.onopen = null;
    dc.onclose = null;
    dc.onerror = null;
    try { dc.close(); } catch { /* already closed */ }
    if (this.attempt === attempt) this.options.onInputChannel?.(false);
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
    const a = this.attempt;
    if (!a || a.nonce !== stamp.nonce) return;
    if (a.lastPicture?.timestamp === stamp.rtpTimestamp && a.route) {
      if (a.painted) this.onReceipt(stamp);
      else if (!a.ownedVideo) this.draw(a, a.video, a.lastPicture.width, a.lastPicture.height, stamp);
      else if (a.scratch) this.draw(a, a.scratch, a.lastPicture.width, a.lastPicture.height, stamp);
      return;
    }
    a.stamps.set(stamp.rtpTimestamp, stamp);
    if (a.stamps.size > 120) a.stamps.delete(a.stamps.keys().next().value!);
  }

  stop(failure?: RtcFailure): void {
    this.life.abort();
    if (this.attempt) void this.retire(this.attempt, failure);
  }

  private async run() {
    let lastFailure: RtcFailure = "signaling";
    const { id: sessionId, generation } = this.join.session;
    const order = screenRtcModeSchema.options;
    // Only a Host that confirmed the viewer's declared media alternate may
    // put relay first. A failed attempt still retires before trying direct ICE.
    const modes: ScreenRtcMode[] = this.join.rtcRelayFirst ? ["relay", ...order.filter(mode => mode !== "relay")] : order;
    for (const mode of modes) {
      if (this.life.signal.aborted) break;
      let nonce: string | undefined;
      let a: Attempt | undefined;
      let stage: "signaling" | "gathering" | "picture" = "signaling";
      try {
        const attemptSignal = anySignal([this.life.signal, timeoutSignal(13_000)]);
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
        if (this.join.rtcInput && typeof pc.createDataChannel === "function") {
          const attempt = a;
          const dc = pc.createDataChannel(SCREEN_RTC_INPUT_CHANNEL, { ordered: true });
          attempt.inputChannel = dc;
          dc.onopen = () => { if (this.attempt === attempt && attempt.inputChannel === dc && attempt.painted) this.options.onInputChannel?.(true); };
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
        if (!screenRtcDirection(answer.sdp, "sendonly") || !screenRtcHasRoute(answer.sdp, mode, prepared.ice) || !this.signaler.verifyAnswer(signed, answer.signature)) throw new Error("screen_rtc_proof_invalid");
        await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
        a.pollStats?.();
        stage = "picture";
        await this.waitForPicture(a, mode === "relay" ? 4200 : 1800, attemptSignal);
        return;
      } catch (error) {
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
      }
    }
    if (!this.life.signal.aborted) this.onFailure(lastFailure);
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
        else if (signal.aborted || this.attempt !== a || performance.now() >= until || a.pc.connectionState === "failed") done(false);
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
    let busy = false;
    const pollStats = () => {
      if (this.attempt !== a || busy) return;
      if (a.painted && (performance.now() - a.lastPaintAt > 2000 || pc.connectionState === "failed")) { void this.retire(a, "media"); return; }
      busy = true;
      void pc.getStats().then(report => {
        if (this.attempt !== a) return;
        const live = [...report.values()].find(value => value.type === "inbound-rtp" && value.kind === "video") as (Record<string, unknown> | undefined);
        const transport = live && report.get(live.transportId as string) as (Record<string, unknown> | undefined);
        const selected = transport && report.get(transport.selectedCandidatePairId as string) as (Record<string, unknown> | undefined);
        const local = selected && report.get(selected.localCandidateId as string) as (Record<string, unknown> | undefined);
        const remote = selected && report.get(selected.remoteCandidateId as string) as (Record<string, unknown> | undefined);
        const route = screenRtcSelectedRoute(transport?.dtlsState as string | undefined, local, remote);
        a.route = (a.mode === "relay") === (route === "udp_vps_relay") ? route : undefined;
        if (a.painted && !a.route) { void this.retire(a, "media"); return; }
        if (a.painted && live) {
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
      if (pc.connectionState === "connected") pollStats();
      else if (pc.connectionState === "failed" && a.painted) void this.retire(a, "media");
    };
    pc.oniceconnectionstatechange = () => {
      if (this.attempt !== a) return;
      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") pollStats();
    };
    pc.ontrack = event => {
      if (this.attempt !== a || event.track.kind !== "video") return;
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
      if (!a.route) { pollStats(); return; }
      if (!Number.isInteger(meta.rtpTimestamp)) return;
      if (!this.sizeValid(meta.width, meta.height, a.painted)) {
        if (a.painted) void this.retire(a);
        return;
      }
      const timestamp = meta.rtpTimestamp!;
      a.lastPicture = { timestamp, width: meta.width, height: meta.height };
      const stamp = a.stamps.get(timestamp);
      a.stamps.delete(timestamp);
      if (stamp || a.painted) this.draw(a, video, meta.width, meta.height, stamp);
      else if (ownedVideo) {
        const scratch = a.scratch ??= document.createElement("canvas");
        if (scratch.width !== meta.width) scratch.width = meta.width;
        if (scratch.height !== meta.height) scratch.height = meta.height;
        scratch.getContext("2d", { alpha: false })?.drawImage(video, 0, 0, meta.width, meta.height);
      }
    };
    a.callback = video.requestVideoFrameCallback(next);
    this.statsTimer = setInterval(pollStats, 250);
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

  private draw(a: Attempt, picture: CanvasImageSource, width: number, height: number, stamp?: ScreenRtcFrame) {
    if (this.attempt !== a || !a.route) return;
    const firstPaint = !a.painted;
    a.painted = true; a.lastPaintAt = performance.now(); a.scratch = undefined;
    this.onDraw({ picture, width, height, route: a.route, stamp, ...(!a.ownedVideo ? { directVideo: true } : {}) });
    if (firstPaint) {
      if (a.inputChannel?.readyState === "open") this.options.onInputChannel?.(true);
      a.onPainted?.();
    }
  }

  private async retire(a: Attempt, failure?: RtcFailure) {
    if (this.attempt !== a) return;
    this.attempt = undefined;
    clearInterval(this.statsTimer);
    if (a.callback !== undefined) a.video.cancelVideoFrameCallback(a.callback);
    if (a.painted && !a.ownedVideo && a.lastPicture) {
      try { this.options.onVideoRetire?.(a.video, a.lastPicture.width, a.lastPicture.height); } catch { /* best-effort snapshot */ }
    }
    this.options.onInputChannel?.(false);
    if (a.inputChannel) {
      a.inputChannel.onopen = null;
      a.inputChannel.onclose = null;
      a.inputChannel.onerror = null;
      try { a.inputChannel.close(); } catch { /* already closed */ }
      a.inputChannel = undefined;
    }
    a.video.srcObject = null;
    if (a.ownedVideo) a.video.remove();
    a.pc.close();
    if (a.painted) this.onFallback();
    if (failure) this.onFailure(failure);
    await this.release(a.nonce);
  }

  private async release(nonce: string) {
    const { id: sessionId, generation } = this.join.session;
    try {
      await this.signaler.request({ type: "close", sessionId, generation, nonce }, timeoutSignal(2000));
    } catch { /* The Hub also expires attempts if signaling is gone. */ }
  }
}
