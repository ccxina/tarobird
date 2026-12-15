import { screenRtcApplyStartBitrate, screenRtcAudioCodecs, screenRtcCodecs, screenRtcConfiguration, screenRtcGather, screenRtcHdRate } from '../../src/client-protocol/screen-rtc-browser.ts';
import { SCREEN_MAX_CONTROL_BYTES } from '../../src/client-protocol/remote-screen.ts';
import { SCREEN_RTC_HD_H264_MAX_FPS, SCREEN_RTC_HD_MAX_FPS, SCREEN_RTC_INPUT_CHANNEL, screenRtcEncoderName } from '../../src/client-protocol/screen-rtc.ts';
import { screenRtcBitrateBudget, screenRtcEstimateHints, screenRtcLanGuardStart, screenRtcLanGuardStep } from '../../src/client-protocol/screen-quality.ts';

const SEND_META_EVERY_MS = 40;
const MAX_STAMP_AGE_MS = 1800;
const STATS_POLL_MS = 1000;
const LAN_POLL_MS = 125;
const HD_SAMPLE_EARLY_MS = 2;
const MAX_DC_INPUT_BYTES = SCREEN_MAX_CONTROL_BYTES;
const MAX_CLOCK_UNCERTAINTY_MS = 500;
// Signed 32-bit 90 kHz RTP delta covers ~6.6 hours; allow long static-screen
// idle gaps while validating against monotonic elapsed time.
const MAX_RTP_GAP_MS = 20_000_000;
const MAX_RTP_FUTURE_SLOP_MS = 250;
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
  constructor({ command, send, nextSequence, encode, profile, streamGeneration = 1, audioTrack = null, VideoFrame, OffscreenCanvas, now, perf, rtcEnv }) {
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
    this.lanGuard = undefined;
    this.inputChannel = undefined;
    this.pendingAudioTrack = audioTrack;
    this.audioSender = undefined;
    this.mediaStream = undefined;
    this.nextSequence = nextSequence;
    this.lastStamp = -Infinity;
    this.abort = new AbortController();
    this.env = rtcEnv;
  }

  async open() {
    const { RTCPeerConnection, MediaStreamTrackGenerator, MediaStream, TransformStream } = this.env;
    const { mode, ice, sessionId, nonce, sdp } = this.command;
    const budget = screenRtcBitrateBudget(this.quality, mode ?? 'relay');
    if (this.hd) {
      this.maxFps = await screenRtcHdRate('encoding', this.encode.width, this.encode.height, budget.maxBitrate,
        this.maxFps, this.abort.signal, this.profile.compatibilityFps);
      if (!this.maxFps) throw new Error('screen_rtc_codec_unavailable');
    }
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
        if (parsed?.type === 'ping') {
          try { channel.send(JSON.stringify({ type: 'pong', ...(typeof parsed.t === 'number' ? { t: parsed.t } : {}) })); } catch { /* closing */ }
          return;
        }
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
    // On a LAN route the estimate may go above the encoder ceiling, so the
    // pacer can send an encoder overshoot at once instead of queueing it (#747).
    const remoteOfferSdp = screenRtcApplyStartBitrate(sdp, screenRtcEstimateHints(budget, mode ?? 'relay'));
    await peer.setRemoteDescription({ type: 'offer', sdp: remoteOfferSdp });
    this.abort.signal.throwIfAborted();
    this.mediaStream = new MediaStream([this.track]);
    const sender = peer.addTrack(this.track, this.mediaStream);
    const transceiver = peer.getTransceivers().find(value => value.sender === sender);
    const codecs = screenRtcCodecs(this.env.RTCRtpSender.getCapabilities('video')?.codecs);
    if (!codecs?.length || !transceiver) throw new Error('screen_rtc_codec_unavailable');
    transceiver.setCodecPreferences(codecs);
    const audioTransceiver = peer.getTransceivers().find(value => value !== transceiver && (value.receiver?.track?.kind === 'audio' || value.sender?.track?.kind === 'audio'));
    if (audioTransceiver) {
      if (this.command.audioAllowed === true) {
        audioTransceiver.direction = 'sendonly';
        const audioCodecs = screenRtcAudioCodecs(this.env.RTCRtpSender?.getCapabilities?.('audio')?.codecs);
        if (audioCodecs.length && typeof audioTransceiver.setCodecPreferences === 'function') {
          audioTransceiver.setCodecPreferences(audioCodecs);
        }
        this.audioSender = audioTransceiver.sender;
        try { this.audioSender?.setStreams?.(this.mediaStream); } catch { /* optional */ }
        if (this.pendingAudioTrack && this.audioSender) {
          await this.audioSender.replaceTrack(this.pendingAudioTrack);
        }
      } else {
        audioTransceiver.direction = 'inactive';
      }
    }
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
      if (peer.connectionState === 'connected') {
        void this.#pollStats();
      } else if (peer.connectionState === 'failed') this.fail();
    };
    peer.oniceconnectionstatechange = () => {
      if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') {
        void this.#pollStats();
      } else if (peer.iceConnectionState === 'failed') {
        // Transient `disconnected` waits for WebRTC ICE connectivity-check recovery
        // (receiver owns the bounded grace fallback); only terminal `failed` tears down.
        this.fail();
      }
    };
    const answer = await screenRtcGather(peer, await peer.createAnswer(), mode, this.abort.signal);
    const negotiatedH264 = /^a=rtpmap:\d+\s+H264\//im.test(answer);
    const targetFps = this.hd
      ? Math.min(this.maxFps, negotiatedH264 ? SCREEN_RTC_HD_H264_MAX_FPS : SCREEN_RTC_HD_MAX_FPS)
      : this.profile.fps;
    this.maxFps = targetFps;
    const params = sender.getParameters();
    if (params.encodings.length) {
      params.encodings[0].maxBitrate = budget.maxBitrate;
      params.encodings[0].maxFramerate = targetFps;
      // A full 3K relay can otherwise shrink to 2048x1280 within seconds
      // of taking over. Preserve the selected desktop detail on this path.
      params.degradationPreference = !this.hd ? 'maintain-framerate'
        : mode === 'relay' && this.quality === 'sharp' ? 'maintain-resolution' : 'balanced';
      await sender.setParameters(params);
    }
    // The LAN estimate is pinned, so it cannot lower the encoder on a slow
    // link. The receiver's reports are watched for one, and the pin is then
    // given up (#747).
    if (mode === 'lan') this.lanGuard = { budget, offerSdp: sdp, state: screenRtcLanGuardStart(), reportAt: undefined, sent: undefined };
    if (this.audioSender && typeof this.audioSender.getParameters === 'function') {
      try {
        const audioParams = this.audioSender.getParameters();
        if (audioParams?.encodings?.length) {
          audioParams.encodings[0].maxBitrate = mode === 'relay' ? 96_000 : 128_000;
          await this.audioSender.setParameters(audioParams);
        }
      } catch { /* optional audio bitrate tuning */ }
    }
    this.abort.signal.throwIfAborted();
    this.#startStatsTimer();
    this.send({ type: 'rtc-answer', sessionId, nonce, sdp: answer });
  }

  // An abrupt 30 -> 60 jump can double bytes before the hardware rate
  // controller reacts. On an adaptive link that backs up the RTP pacer
  // even at low RTT. Healthy pinned LAN routes can step up immediately.
  onCaptureSwitch(fps) {
    if (!Number.isFinite(fps) || fps <= 0 || fps >= this.maxFps || (this.lanGuard && !this.lanGuard.state.tripped)) return;
    this.captureRamp = { fps, at: this.perf(), duration: this.lanGuard?.state.tripped ? 4800 : 2400 };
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
      const encodeAgeMs = Math.max(0, encPerf - stamp.capturePerf);
      if (encodeAgeMs > MAX_STAMP_AGE_MS) return;
      const nowWall = this.now();
      const captureMs = Math.abs((nowWall - stamp.captureMs) - encodeAgeMs) > 250 ? Math.round(nowWall - encodeAgeMs) : stamp.captureMs;
      if (this.genAttested && encPerf - this.lastStamp < SEND_META_EVERY_MS) return;
      this.lastStamp = encPerf;
      this.genAttested = true;
      this.#emitFrame(sessionId, nonce, captureMs, stamp.streamGeneration, rtp);
      return;
    }

    // Path 2: Sound 90 kHz RTP clock interval proof when meta.timestamp is
    // omitted (macOS Electron hardware H.264). No keyframe bypasses checks.
    if (this.clockInvalid || this.firstWrittenPerf === undefined || this.genFirstWrittenPerf === undefined) {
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
      // One late slice can be reordered. Two advancing pictures on a
      // clock behind by the full freshness window would otherwise lose every
      // receipt while ICE and video stay live. Never re-anchor onto that
      // clock: retire the peer and let the viewer retry from TCP.
      if (deltaTicks <= -90 * MAX_STAMP_AGE_MS) {
        if (this.backwardRtp !== undefined && ((rtp - this.backwardRtp) | 0) > 0) {
          this.clockInvalid = true;
          this.fail();
        }
        this.backwardRtp = rtp;
        return;
      }
      if (deltaTicks <= 0) return;
      this.backwardRtp = undefined;
      const deltaMs = deltaTicks / 90;
      const monotonicElapsedMs = encPerf - this.firstWrittenPerf;
      if (deltaMs > MAX_RTP_GAP_MS || this.rtpAccumMs + deltaMs > monotonicElapsedMs + MAX_RTP_FUTURE_SLOP_MS) {
        this.clockInvalid = true;
        this.fail();
        return;
      }
      this.prevRtp = rtp;
      this.rtpAccumMs += deltaMs;
      this.cMax = Math.min(this.cMax, encPerf - this.rtpAccumMs);
    }

    // Detect clock inversion / SSRC discontinuity on the monotonic clock.
    // Zero-copy VideoFrame clones retain Chromium's original OS capture reference
    // time, so Frame 1 can legitimately predate `firstWrittenPerf` by its initial
    // capture-to-JS pipeline latency (bounded by MAX_RTP_FUTURE_SLOP_MS). Lower
    // `cMin` monotonically into that bounded window so `capPerfMin` and `captureMs`
    // remain sound and conservative, while still rejecting SSRC discontinuities.
    if (this.cMax < this.firstWrittenPerf - MAX_RTP_FUTURE_SLOP_MS) {
      this.clockInvalid = true;
      this.fail();
      return;
    }
    if (this.cMax < this.cMin) {
      this.cMin = this.cMax;
    }
    // Refuse to attest while clock interval uncertainty is too wide (e.g. a
    // long-stalled first frame before subsequent frames tighten cMax).
    if (this.cMax - this.cMin > MAX_CLOCK_UNCERTAINTY_MS) return;

    // Guaranteed-sound lower bound on true capture perf (never newer than real
    // capture time). Must prove capture occurred strictly in currentGeneration.
    const capPerfMin = this.cMin + this.rtpAccumMs;
    if (capPerfMin < this.genFirstWrittenPerf - 1) return;
    if (this.lastOldGenWrittenPerf !== undefined && capPerfMin <= this.lastOldGenWrittenPerf + 0.5) return;

    const encodeAgeMs = Math.max(0, encPerf - capPerfMin);
    if (encodeAgeMs > MAX_STAMP_AGE_MS) return;
    // Project the monotonic capture age onto the current OS wall clock so NTP
    // adjustments never falsely invalidate a healthy UDP stream.
    const captureMs = Math.round(this.now() - encodeAgeMs);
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

  #startStatsTimer() {
    clearInterval(this.statsTimer);
    const pinned = this.lanGuard && !this.lanGuard.state.tripped;
    this.statsTimer = setInterval(() => {
      // Poll quickly only during motion. Idle desktops keep the normal cadence.
      const now = this.perf();
      if (pinned && (this.lastWrittenPerf === undefined || now - this.lastWrittenPerf > 500)
        && now - this.lastPollAt < STATS_POLL_MS) return;
      void this.#pollStats();
    }, pinned ? LAN_POLL_MS : STATS_POLL_MS);
  }

  async #pollStats() {
    if (!this.peer || this.abort.signal.aborted || this.polling || typeof this.peer.getStats !== 'function') return;
    this.polling = true;
    this.lastPollAt = this.perf();
    try {
      const report = await this.peer.getStats();
      if (this.abort.signal.aborted) return;
      let outbound, remoteInbound;
      for (const stat of report.values()) {
        if (stat.kind !== 'video') continue;
        if (stat.type === 'outbound-rtp') outbound ??= stat;
        else if (stat.type === 'remote-inbound-rtp') remoteInbound ??= stat;
      }
      if (outbound) {
        this.encoderImpl = screenRtcEncoderName(outbound.encoderImplementation);
        if (typeof outbound.powerEfficientEncoder === 'boolean') {
          this.powerEfficient = outbound.powerEfficientEncoder;
        }
      }
      await this.#guardLan(remoteInbound, outbound);
    } catch { /* peer closed */ }
    finally { this.polling = false; }
  }

  /** A pinned pacer can retransmit several times the encoder budget before
   * the next receiver report. Check local counters independently. Require
   * two consecutive busy intervals dominated by retries, so a large initial
   * keyframe, a single Wi-Fi hiccup or repeated stats cannot trip this. */
  #retryStorm(guard, outbound) {
    const { timestamp: at, bytesSent: bytes, retransmittedBytesSent: resent } = outbound ?? {};
    if (![at, bytes, resent].every(Number.isFinite)) {
      guard.recent = undefined;
      return false;
    }
    const last = guard.recent;
    if (last && at - last.at < LAN_POLL_MS * 0.8) return false;
    guard.recent = { at, bytes, resent, overloaded: false };
    if (!last || at - last.at > LAN_POLL_MS * 2) return false;
    const sent = bytes - last.bytes, retries = resent - last.resent;
    const retryBps = retries * 8000 / (at - last.at);
    guard.recent.overloaded = retries <= sent && retries >= sent * 0.5 && retryBps >= guard.budget.maxBitrate;
    return guard.recent.overloaded && last.overloaded;
  }

  async #guardLan(remoteInbound, outbound) {
    const guard = this.lanGuard;
    if (!guard || guard.state.tripped) return;
    if (this.#retryStorm(guard, outbound)) {
      guard.state.tripped = true;
      await this.#unpinEstimate(guard);
      return;
    }
    // Keep the original sampling period for ordinary loss, RTT and retransmits.
    if (!Number.isFinite(remoteInbound?.timestamp)) return;
    if (guard.reportAt !== undefined && remoteInbound.timestamp - guard.reportAt < STATS_POLL_MS * 0.8) return;
    guard.reportAt = remoteInbound.timestamp;
    // What was sent, and sent again, since the previous report.
    let sentBps, resentBps;
    if (typeof outbound?.bytesSent === 'number' && typeof outbound.timestamp === 'number') {
      const last = guard.sent, resent = typeof outbound.retransmittedBytesSent === 'number' ? outbound.retransmittedBytesSent : undefined;
      if (last && outbound.timestamp > last.at && outbound.bytesSent >= last.bytes) {
        const perSecond = 8000 / (outbound.timestamp - last.at);
        sentBps = (outbound.bytesSent - last.bytes) * perSecond;
        if (resent !== undefined && last.resent !== undefined && resent >= last.resent) resentBps = (resent - last.resent) * perSecond;
      }
      guard.sent = { bytes: outbound.bytesSent, resent, at: outbound.timestamp };
    }
    guard.state = screenRtcLanGuardStep(guard.state, {
      fractionLost: remoteInbound.fractionLost,
      roundTripTimeMs: typeof remoteInbound.roundTripTime === 'number' ? remoteInbound.roundTripTime * 1000 : undefined,
      sentBps, resentBps,
    }, guard.budget);
    if (guard.state.tripped) await this.#unpinEstimate(guard);
  }

  /** Hands the bitrate back to libwebrtc's congestion control: the same
   * verified offer is applied again with the adaptive hints every other
   * route uses, and answered locally. Nothing goes on the wire. If that
   * cannot be done, UDP is given up and the viewer falls back to TCP. */
  async #unpinEstimate(guard) {
    const peer = this.peer;
    if (!peer || this.abort.signal.aborted) return;
    this.#startStatsTimer();
    try {
      await peer.setRemoteDescription({ type: 'offer', sdp: screenRtcApplyStartBitrate(guard.offerSdp, guard.budget) });
      if (this.abort.signal.aborted) return;
      await peer.setLocalDescription(await peer.createAnswer());
    } catch {
      if (!this.abort.signal.aborted) this.fail();
    }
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
      let fps = this.maxFps;
      if (this.captureRamp) {
        const elapsed = Math.max(0, perfMs - this.captureRamp.at);
        if (elapsed >= this.captureRamp.duration) this.captureRamp = undefined;
        else fps = Math.min(fps, this.captureRamp.fps + (fps - this.captureRamp.fps) * elapsed / this.captureRamp.duration);
      }
      const interval = 1000 / fps;
      const due = this.nextSampleAt ?? perfMs;
      if (perfMs + HD_SAMPLE_EARLY_MS < due) return;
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
    // Chromium keeps OS capture time inside a cloned frame, but uses the
    // supplied timestamp for a canvas keepalive or downscale. The capture
    // core already aligns both on the track clock. Replacing it with page
    // uptime can move the first keepalive days backwards in libwebrtc.
    const sourceTime = Number.isSafeInteger(frame.timestamp) && frame.timestamp >= 0
      ? frame.timestamp : Math.floor(perfMs) * 1000;
    const timestamp = Math.max((this.lastTimestamp ?? -1000) + 1000, sourceTime);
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
    this.timestamps.set(timestamp, { captureMs, capturePerf: perfMs, streamGeneration });
    while (this.timestamps.size > 260) this.timestamps.delete(this.timestamps.keys().next().value);
    this.writing = true;
    this.writer.write(picture).catch(() => this.fail()).finally(() => { picture.close?.(); this.writing = false; });
  }

  setAudioTrack(track) {
    this.pendingAudioTrack = track ?? null;
    if (this.abort.signal.aborted || !this.audioSender) return;
    void Promise.resolve(this.audioSender.replaceTrack(this.pendingAudioTrack)).catch(() => {});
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
    this.lanGuard = undefined;
    try { this.inputChannel?.close(); } catch { /* already closed */ }
    this.inputChannel = undefined;
    this.pendingAudioTrack = null;
    this.audioSender = undefined;
    this.mediaStream = undefined;
    this.peer?.close();
    this.track?.stop();
    void this.writer?.abort().catch(() => {});
    this.timestamps.clear();
  }
}
