import { screenRtcApplyStartBitrate, screenRtcCodecs, screenRtcConfiguration, screenRtcGather, screenRtcHdSupported } from '../../src/client-protocol/screen-rtc-browser.ts';
import { SCREEN_MAX_CONTROL_BYTES } from '../../src/client-protocol/remote-screen.ts';
import { SCREEN_RTC_HD_H264_MAX_FPS, SCREEN_RTC_HD_MAX_FPS, SCREEN_RTC_INPUT_CHANNEL } from '../../src/client-protocol/screen-rtc.ts';
import { screenRtcBitrateBudget } from '../../src/client-protocol/screen-quality.ts';

const SEND_META_EVERY_MS = 40;
const STATS_POLL_MS = 1000;
const MAX_DC_INPUT_BYTES = SCREEN_MAX_CONTROL_BYTES;
const MAX_CLOCK_UNCERTAINTY_MS = 500;
const MAX_RTP_GAP_MS = 10_000;
const MAX_CLOCK_DRIFT_MS = 500;
const DC_INPUT_KINDS = new Set(['move', 'wheel', 'button', 'key', 'text']);

/** Operates inside the isolated capture renderer, with an already granted
 * display. Feeds zero-copy GPU VideoFrame clones (re-wrapped without
 * OffscreenCanvas 2D pixel copies unless explicit downscaling is required)
 * into a MediaStreamTrackGenerator with cleared `contentHint`, preferring
 * hardware-accelerated H.264 with VP8 fallback.
 *
 * Frame freshness and stream-generation attestation:
 * - When Chromium exposes exact `meta.timestamp` (e.g. VP8), looks up the
 *   exact written VideoFrame's `(captureMs, streamGeneration)`.
 * - When `meta.timestamp` is omitted (e.g. macOS Electron hardware H.264),
 *   maintains mathematically sound interval bounds `[cMin, cMax]` linking
 *   libwebrtc's 90 kHz capture-time `meta.rtpTimestamp` to the monotonic
 *   clock of frames explicitly written to this generator after connection:
 *     - `cMin = firstWrittenPerf` (no frame can enter before the first write)
 *     - `cMax = min(encPerf - rtpAccumMs)` (tight upper bound; `encodeLag >= 0`)
 *   A frame is attested ONLY if its earliest possible capture time
 *   `capPerfMin = cMin + rtpAccumMs` is proven to belong to `currentGeneration`
 *   (strictly after any pre-reset write, with no keyframe bypass) and proven
 *   fresh (`<= 1800 ms`), reporting the conservative `captureMs` lower bound. */
export class ScreenRtcSender {
  constructor({ command, send, nextSequence, encode, profile, streamGeneration = 1, VideoFrame, OffscreenCanvas, now, perf, rtcEnv }) {
    this.command = command;
    this.send = send;
    this.VideoFrame = VideoFrame;
    this.OffscreenCanvas = OffscreenCanvas;
    this.now = now;
    this.perf = perf;
    this.encode = encode;
    this.profile = profile;
    this.hd = profile.h264Only;
    this.quality = profile.quality ?? (this.hd ? (encode.width > 2560 || encode.height > 2560 ? 'sharp' : 'qhd') : (encode.width <= 1280 && encode.height <= 800 ? 'smooth' : 'balanced'));
    this.maxFps = this.hd ? Math.min(profile.fps, SCREEN_RTC_HD_H264_MAX_FPS) : profile.fps;
    this.canvas = undefined;
    this.context = undefined;
    this.timestamps = new Map();
    this.currentGeneration = streamGeneration;
    this.firstWrittenPerf = undefined;
    this.firstWrittenWall = undefined;
    this.lastWrittenPerf = undefined;
    this.lastOldGenWrittenPerf = undefined;
    this.genResetPerf = undefined;
    this.genFirstWrittenPerf = undefined;
    this.firstRtp = undefined;
    this.prevRtp = undefined;
    this.rtpAccumMs = 0;
    this.cMin = undefined;
    this.cMax = Infinity;
    this.clockInvalid = false;
    this.genAttested = false;
    this.encoderImpl = undefined;
    this.powerEfficient = undefined;
    this.statsTimer = undefined;
    this.inputChannel = undefined;
    this.nextSequence = nextSequence;
    this.lastStamp = -Infinity;
    this.abort = new AbortController();
    this.env = rtcEnv;
  }

  async open() {
    const { RTCPeerConnection, MediaStreamTrackGenerator, MediaStream, TransformStream } = this.env;
    const { mode, ice, sessionId, nonce, sdp } = this.command;
    const budget = screenRtcBitrateBudget(this.quality, mode ?? 'relay');
    if (this.hd && !await screenRtcHdSupported('encoding', this.encode.width, this.encode.height, budget.maxBitrate, this.maxFps, this.abort.signal))
      throw new Error('screen_rtc_codec_unavailable');
    this.abort.signal.throwIfAborted();
    const peer = this.peer = new RTCPeerConnection({ ...screenRtcConfiguration(mode, ice), encodedInsertableStreams: true });
    this.track = new MediaStreamTrackGenerator({ kind: 'video' });
    // Clear 'text' contentHint on the WebRTC track so libwebrtc does not
    // collapse interactive scrolling/dragging to 5–15 fps.
    try { this.track.contentHint = ''; } catch { /* read-only in mock */ }
    this.writer = this.track.writable.getWriter();
    // Accept the optional DTLS-authenticated DataChannel for low-latency input.
    peer.ondatachannel = event => {
      const channel = event?.channel;
      if (!channel || channel.label !== SCREEN_RTC_INPUT_CHANNEL || this.inputChannel || this.abort.signal.aborted) return;
      this.inputChannel = channel;
      channel.onmessage = ({ data }) => {
        if (this.abort.signal.aborted || typeof data !== 'string' || data.length > MAX_DC_INPUT_BYTES) return;
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        if (!parsed || parsed.type !== 'input' || !DC_INPUT_KINDS.has(parsed.event?.kind)) return;
        this.send({ type: 'rtc-input', sessionId, nonce, input: parsed });
      };
      channel.onclose = () => {
        if (this.inputChannel === channel) {
          this.inputChannel = undefined;
          if (!this.abort.signal.aborted) this.send({ type: 'rtc-input-closed', sessionId, nonce });
        }
      };
    };
    // Locally inject route-aware start/min/max bitrate hints on our in-memory
    // copy of the Hub-verified remote offer so hardware H.264 reaches full FPS
    // immediately without mutating the wire SDP or its Ed25519 signature.
    const remoteOfferSdp = screenRtcApplyStartBitrate(sdp, budget);
    await peer.setRemoteDescription({ type: 'offer', sdp: remoteOfferSdp });
    this.abort.signal.throwIfAborted();
    const sender = peer.addTrack(this.track, new MediaStream([this.track]));
    const transceiver = peer.getTransceivers().find(value => value.sender === sender);
    const codecs = screenRtcCodecs(this.env.RTCRtpSender.getCapabilities('video')?.codecs);
    if (!codecs?.length || !transceiver) throw new Error('screen_rtc_codec_unavailable');
    transceiver.setCodecPreferences(codecs);
    const streams = sender.createEncodedStreams();
    streams.readable.pipeThrough(new TransformStream({
      transform: (frame, controller) => {
        if (this.abort.signal.aborted) return;
        const meta = frame.getMetadata();
        this.#handleEncodedFrame(meta, sessionId, nonce);
        controller.enqueue(frame);
      },
    })).pipeTo(streams.writable, { signal: this.abort.signal }).catch(() => this.fail());
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'connected') void this.#pollStats();
      else if (peer.connectionState === 'failed') this.fail();
    };
    const answer = await screenRtcGather(peer, await peer.createAnswer(), mode, this.abort.signal);
    const negotiatedH264 = /^a=rtpmap:\d+\s+H264\//im.test(answer);
    const targetFps = this.hd
      ? Math.min(this.profile.fps, negotiatedH264 ? SCREEN_RTC_HD_H264_MAX_FPS : SCREEN_RTC_HD_MAX_FPS)
      : this.profile.fps;
    this.maxFps = targetFps;
    const params = sender.getParameters();
    if (params.encodings.length) {
      params.encodings[0].maxBitrate = budget.maxBitrate;
      params.encodings[0].maxFramerate = targetFps;
      params.degradationPreference = this.hd ? 'balanced' : 'maintain-framerate';
      await sender.setParameters(params);
    }
    this.abort.signal.throwIfAborted();
    this.statsTimer = setInterval(() => { void this.#pollStats(); }, STATS_POLL_MS);
    this.send({ type: 'rtc-answer', sessionId, nonce, sdp: answer });
  }

  onGeneration(streamGeneration) {
    if (!Number.isInteger(streamGeneration) || streamGeneration <= this.currentGeneration) return;
    this.currentGeneration = streamGeneration;
    this.genResetPerf = this.perf();
    if (this.lastWrittenPerf !== undefined) {
      this.lastOldGenWrittenPerf = Math.max(this.lastOldGenWrittenPerf ?? -Infinity, this.lastWrittenPerf);
    }
    this.genFirstWrittenPerf = undefined;
    this.genAttested = false;
  }

  #handleEncodedFrame(meta, sessionId, nonce) {
    const rtp = meta?.rtpTimestamp;
    if (!Number.isInteger(rtp)) return;
    const encPerf = this.perf();

    // Path 1: Exact VideoFrame timestamp exposed by Chromium (e.g. VP8).
    if (meta.timestamp !== undefined) {
      const stamp = this.timestamps.get(meta.timestamp);
      this.timestamps.delete(meta.timestamp);
      if (!stamp || stamp.streamGeneration !== this.currentGeneration) return;
      if (this.now() - stamp.captureMs > 1800) return;
      if (this.genAttested && encPerf - this.lastStamp < SEND_META_EVERY_MS) return;
      this.lastStamp = encPerf;
      this.genAttested = true;
      this.#emitFrame(sessionId, nonce, stamp.captureMs, stamp.streamGeneration, rtp);
      return;
    }

    // Path 2: Sound 90 kHz RTP clock interval proof when meta.timestamp is
    // omitted (macOS Electron hardware H.264). No keyframe bypasses checks.
    if (this.clockInvalid || this.firstWrittenPerf === undefined || this.firstWrittenWall === undefined || this.genFirstWrittenPerf === undefined) {
      return;
    }
    if (this.firstRtp === undefined) {
      this.firstRtp = rtp;
      this.prevRtp = rtp;
      this.rtpAccumMs = 0;
      this.cMin = this.firstWrittenPerf;
      this.cMax = encPerf;
    } else {
      const deltaTicks = (rtp - this.prevRtp) | 0;
      // Ignore duplicate RTP slices from the same frame and reject backward RTP.
      if (deltaTicks <= 0) return;
      const deltaMs = deltaTicks / 90;
      if (deltaMs > MAX_RTP_GAP_MS) {
        this.clockInvalid = true;
        this.fail();
        return;
      }
      this.prevRtp = rtp;
      this.rtpAccumMs += deltaMs;
      this.cMax = Math.min(this.cMax, encPerf - this.rtpAccumMs);
    }

    // Detect clock inversion / SSRC discontinuity or wall-vs-monotonic drift.
    if (this.cMax < this.cMin - 20) {
      this.clockInvalid = true;
      this.fail();
      return;
    }
    const nowWall = this.now();
    if (Math.abs((nowWall - this.firstWrittenWall) - (encPerf - this.firstWrittenPerf)) > MAX_CLOCK_DRIFT_MS) {
      this.clockInvalid = true;
      this.fail();
      return;
    }
    // Refuse to attest while clock interval uncertainty is too wide (e.g. a
    // long-stalled first frame before subsequent frames tighten cMax).
    if (this.cMax - this.cMin > MAX_CLOCK_UNCERTAINTY_MS) return;

    // Guaranteed-sound lower bound on true capture perf (never newer than real
    // capture time). Must prove capture occurred strictly in currentGeneration.
    const capPerfMin = this.cMin + this.rtpAccumMs;
    if (capPerfMin < this.genFirstWrittenPerf - 1) return;
    if (this.lastOldGenWrittenPerf !== undefined && capPerfMin <= this.lastOldGenWrittenPerf + 0.5) return;

    const captureMs = Math.round(this.firstWrittenWall + this.rtpAccumMs);
    if (encPerf - capPerfMin > 1800 || nowWall - captureMs > 1800 || captureMs > nowWall + 50) return;
    if (this.genAttested && encPerf - this.lastStamp < SEND_META_EVERY_MS) return;

    this.lastStamp = encPerf;
    this.genAttested = true;
    this.#emitFrame(sessionId, nonce, captureMs, this.currentGeneration, rtp);
  }

  #emitFrame(sessionId, nonce, captureMs, streamGeneration, rtpTimestamp) {
    this.send({
      type: 'rtc-frame',
      sessionId,
      nonce,
      captureMs,
      streamGeneration,
      rtpTimestamp,
      frameSequence: this.nextSequence(),
      ...(this.encoderImpl ? { encoder: this.encoderImpl } : {}),
      ...(this.powerEfficient !== undefined ? { powerEfficient: this.powerEfficient } : {}),
    });
  }

  async #pollStats() {
    if (!this.peer || this.abort.signal.aborted || typeof this.peer.getStats !== 'function') return;
    try {
      const report = await this.peer.getStats();
      if (this.abort.signal.aborted) return;
      for (const stat of report.values()) {
        if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
          if (typeof stat.encoderImplementation === 'string' && stat.encoderImplementation.length > 0 && stat.encoderImplementation.length <= 64) {
            this.encoderImpl = stat.encoderImplementation;
          }
          if (typeof stat.powerEfficientEncoder === 'boolean') {
            this.powerEfficient = stat.powerEfficientEncoder;
          }
          break;
        }
      }
    } catch { /* peer closed */ }
  }

  sample(frame, captureMs, streamGeneration) {
    if (this.abort.signal.aborted) return;
    if (streamGeneration > this.currentGeneration) this.onGeneration(streamGeneration);
    if (streamGeneration !== this.currentGeneration) return;
    if (!this.writer || this.writing || this.peer?.connectionState !== 'connected') return;
    const perfMs = this.perf();
    const rect = frame?.visibleRect;
    if (this.hd && rect) {
      if (rect.width < this.encode.width || rect.height < this.encode.height) { this.fail(); return; }
      // Anchor the cadence to the encoder clock. Restarting the interval at
      // each accepted frame silently halves a 75 Hz source targeting 60 fps.
      const interval = 1000 / this.maxFps;
      const due = this.nextSampleAt ?? perfMs;
      if (perfMs + 0.5 < due) return;
      this.nextSampleAt = perfMs - due >= interval ? perfMs + interval : due + interval;
    }
    if (this.firstWrittenPerf === undefined) {
      this.firstWrittenPerf = perfMs;
      this.firstWrittenWall = captureMs;
    }
    if (this.genFirstWrittenPerf === undefined) {
      this.genFirstWrittenPerf = Math.max(perfMs, this.genResetPerf ?? perfMs);
    }
    this.lastWrittenPerf = perfMs;
    const timestamp = Math.max((this.lastTimestamp ?? 0) + 1000, Math.floor(perfMs) * 1000);
    this.lastTimestamp = timestamp;
    let picture;
    if (rect && (rect.width > this.encode.width || rect.height > this.encode.height) && this.OffscreenCanvas) {
      if (!this.canvas) {
        this.canvas = new this.OffscreenCanvas(this.encode.width, this.encode.height);
        this.context = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
      }
      this.context.drawImage(frame, 0, 0, this.encode.width, this.encode.height);
      picture = new this.VideoFrame(this.canvas, { timestamp });
    } else {
      // Zero-copy GPU VideoFrame handle clone (no OffscreenCanvas 2D pixel copy).
      picture = new this.VideoFrame(frame, { timestamp });
    }
    this.timestamps.set(timestamp, { captureMs, streamGeneration });
    while (this.timestamps.size > 260) this.timestamps.delete(this.timestamps.keys().next().value);
    this.writing = true;
    this.writer.write(picture).catch(() => this.fail()).finally(() => { picture.close?.(); this.writing = false; });
  }

  fail() {
    if (this.abort.signal.aborted) return;
    const { sessionId, nonce } = this.command;
    this.close();
    this.send({ type: 'rtc-failed', sessionId, nonce });
  }

  close() {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    clearInterval(this.statsTimer);
    this.statsTimer = undefined;
    try { this.inputChannel?.close(); } catch { /* already closed */ }
    this.inputChannel = undefined;
    this.peer?.close();
    this.track?.stop();
    void this.writer?.abort().catch(() => {});
    this.timestamps.clear();
  }
}
