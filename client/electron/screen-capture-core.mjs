// Capture/encode logic of the isolated capture renderer. Browser APIs are
// injected so the generation, credit and race rules are testable without a
// real screen. The page entry (screen-capture-page.mjs) passes real globals.
import { SCREEN_ADAPTIVE_QP_SOFT_MARGIN, SCREEN_FLIGHT_MAX, SCREEN_FLIGHT_MIN, screenAdaptiveResolutionLadder, screenH264Codec, screenH264EncoderCodec, screenRateLadder } from '../../src/client-protocol/screen-quality.ts';
import { SCREEN_RTC_SEQUENCE_START } from '../../src/client-protocol/screen-rtc.ts';
import { ScreenRtcSender } from './screen-rtc-sender.mjs';
/** Frames kept unacknowledged at once (the flight window). Three for any
 * viewer. A viewer that says it can hold more (`flight`) and reports how long
 * it held each frame lets the window follow the path: the frames really in
 * transit, which is the network round trip (the shortest seen this session)
 * divided by the pace receipts actually come back at while frames are still
 * owed (a quarter of a frame is allowed for noise in the two measurements),
 * plus two for the viewer's own decode and repaint. That pace is never taken
 * as faster than the session's interval. So a viewer, a link or a phone
 * bridge that returns frames slowly keeps a window near three however long
 * the path: more frames in flight would only queue in front of it. A path that
 * is long and returns receipts at the frame rate widens it, up to what the
 * viewer holds, and only once that pace has been seen over a few receipts:
 * until then, as at the start of every session, it is three. Beyond three
 * frames the unacknowledged bytes are bounded too. */
export const CAPTURE_CREDITS = SCREEN_FLIGHT_MIN;
/** Receipts whose spacing must have been seen before the window may widen. */
const PACE_SAMPLES = 8;
/** Unacknowledged bytes allowed beyond three frames: half of what the Hub lets
 * wait unsent for a viewer (1 MiB) before it ends the session as congested. */
export const FLIGHT_BYTES = 512 * 1024;
/** Observed delivery latencies (sent -> ACK) where TCP queueing starts pushing
 * frame age toward SCREEN_FRAME_FRESH_MS (2000 ms). Shrinking the flight window
 * below CAPTURE_CREDITS eliminates self-inflicted bufferbloat on constrained links
 * without reducing throughput on healthy or high-BDP paths. */
const CONGESTION_FLIGHT_TWO_MS = 650, CONGESTION_FLIGHT_ONE_MS = 1650;
const INFLIGHT_STALL_TWO_MS = 550, INFLIGHT_STALL_ONE_MS = 1550;
const flightWindow = session => Number.isFinite(session.rtt) && session.paced >= PACE_SAMPLES
  ? Math.min(session.flight, Math.max(CAPTURE_CREDITS, 2 + Math.floor(session.rtt / Math.max(session.interval, session.cadence) + 0.25))) : CAPTURE_CREDITS;
const effectiveFlightWindow = (session, at) => {
  let oldest = 0;
  for (const entry of session.outstanding.values()) {
    if (entry.sent && entry.sentAt !== undefined) oldest = Math.max(oldest, at - entry.sentAt);
  }
  const delivery = session.deliveryMs ?? 0;
  // Step down 3 -> 2 first so constrained links keep 2-frame pipelining without
  // TCP bufferbloat; only drop to stop-and-wait (1) when even 2-in-flight approaches
  // SCREEN_FRAME_FRESH_MS (2000 ms).
  if (delivery >= CONGESTION_FLIGHT_ONE_MS || oldest >= INFLIGHT_STALL_ONE_MS) return 1;
  if (delivery >= CONGESTION_FLIGHT_TWO_MS || oldest >= INFLIGHT_STALL_TWO_MS) return 2;
  return flightWindow(session);
};
/** A raw frame that waited this long for a credit is dropped, never encoded:
 * the Host refuses frames older than 2 s, and a stale delta cannot be skipped. */
export const CAPTURE_HELD_MAX_MS = 1500;
/** Idle interval before re-emitting the latest frame from a live, unmuted
 * damage-driven capture track so static desktops keep TCP and UDP fresh.
 * Re-sending stops when the track ends or mutes, and while the encoder or the
 * transport is backlogged. It cannot tell a capturer that silently stops
 * delivering frames while its track stays live and unmuted from a static
 * desktop (which may deliver no new frame for minutes), so such a stall is not
 * detected here: the viewer keeps the last picture and control is not ended by
 * staleness. */
export const CAPTURE_KEEPALIVE_MS = 750;
/** Encoded-byte pacing below the Hub's per-source media budget (by default
 * 500 B/ms with a 1 MiB burst, ten times that rate for a viewer on the local
 * network; exceeding it ends the session as `screen_bandwidth_exceeded`).
 * Two gates share one bucket. Before encode, the newest raw frame waits
 * (latest wins, as for credits) while the bucket cannot cover what is already
 * committed plus the expected frame, and the quantizer rises. After encode,
 * every packet waits in FIFO order until the bucket covers its ACTUAL size:
 * several encodes may be in flight and their outputs can arrive together.
 * With a smaller cap and slower refill than the Hub's, the Hub bucket stays at
 * least 256 KiB above this one when send and arrival coincide, so a packet
 * this gate sends always fits there. A legal packet above this cap (≤1 MiB)
 * waits for a full bucket with nothing unacknowledged in flight. Nothing
 * encoded is dropped or reordered: a packet that cannot leave before it would
 * be too old for the Host ends the session (`screen_congested`). */
export const PACE_BYTES_PER_MS = 425, PACE_BYTES_PER_MS_MAX = 4250, PACE_BURST_BYTES = 768 * 1024;
/** Latest send age for a packet: the Host refuses frames older than 2 s on arrival. */
export const OUTPUT_MAX_AGE_MS = 1800;
/** Legacy (balanced) encoder settings, used when main sends no profile. */
const QP_BASE = 28, QP_MAX = 40, BITRATE = 2_500_000;
/** The most this renderer will capture and encode per second, and the rate
 * used when main names none (the pre-quality behaviour). */
export const FPS_MAX = 120, FPS_LEGACY = 15;
/** A frame may be encoded this fraction of an interval before its slot: the
 * source's own jitter around the same nominal rate must not hold every frame
 * for a timer. The slots still advance by exactly one interval each. */
const EARLY_FRACTION = 0.25;
const bounded = (value, min, max, fallback) => Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
/** Main's quality profile, clamped to what this renderer will ever encode. */
function encoderProfile(fps, profile) {
  const qpBase = Math.round(bounded(profile?.qpBase, 10, 51, QP_BASE));
  return { quality: typeof profile?.quality === 'string' ? profile.quality : undefined, fps: bounded(fps, 1, FPS_MAX, FPS_LEGACY), qpBase, qpMax: Math.round(bounded(profile?.qpMax, qpBase, 51, Math.max(qpBase, QP_MAX))),
    bitrate: Math.round(bounded(profile?.bitrate, 250_000, 4_000_000, BITRATE)), h264Only: profile?.h264Only === true,
    // Bytes per millisecond this session may send: main names it when the Host granted more than the default budget.
    pace: bounded(profile?.bytesPerMs, PACE_BYTES_PER_MS, PACE_BYTES_PER_MS_MAX, PACE_BYTES_PER_MS) };
}

export function createCaptureCore(env) {
  const { send, getDisplayMedia, VideoEncoder, VideoFrame, OffscreenCanvas, MediaStreamTrackProcessor, writeScreenFrame,
    now = Date.now, perf = () => performance.now(), timers = globalThis, rtcEnv } = env;
  const sessions = new Map(), chains = new Map(), cancelled = new Set();

  function fail(session, reason, error) {
    if (session && sessions.get(session.sessionId) === session) close(session);
    send({ type: 'ended', sessionId: session?.sessionId, reason, detail: String(error?.name ?? error?.message ?? '').slice(0, 64) });
  }
  /** Commands of one session run strictly in order; sessions do not block each
   * other. Stop is applied at once (even before its start has run) and the
   * epoch barrier makes any in-flight start/reset abandon its work. */
  function handle(message) {
    const id = message?.sessionId;
    if (typeof id !== 'string') return Promise.resolve();
    if (message.type === 'stop') {
      const session = sessions.get(id);
      if (session) close(session); else if (chains.has(id)) cancelled.add(id);
      return chains.get(id) ?? Promise.resolve();
    }
    const run = (chains.get(id) ?? Promise.resolve()).then(() => command(message)).catch(error => {
      const session = sessions.get(id);
      if (session) fail(session, 'screen_capture_failed', error);
      else if (message.type === 'start') send({ type: 'ended', sessionId: id, reason: 'screen_capture_failed', detail: String(error?.name ?? '').slice(0, 64) });
    });
    chains.set(id, run);
    void run.then(() => { if (chains.get(id) === run) { chains.delete(id); cancelled.delete(id); } });
    return run;
  }
  async function command(message) {
    const session = sessions.get(message.sessionId);
    switch (message.type) {
      case 'start': return start(message);
      case 'surface-switch': {
        if (!session || !session.probing || session.paused || session.surface || !trackLive(session.track)
          || (session.captureCadence?.slow ?? 0) < 2 || canSeparateCursor(session.track)
          || session.geometryRevision !== session.probing.geometry) {
          send({ type: 'surface-decline', sessionId: message.sessionId, token: message.token });
          return;
        }
        const probe = session.probing;
        if (session.streamGeneration !== probe.generation || probe.retired === message.token) {
          // Never adopt a measurement across an encoder reset. If the same
          // display is still slow, allow one new binding with fresh samples.
          const recheck = !probe.retired;
          if (recheck) session.probing = { generation: session.streamGeneration, geometry: probe.geometry, retired: message.token };
          send({ type: 'surface-decline', sessionId: session.sessionId, token: message.token, ...(recheck ? { recheck: true } : {}) });
          return;
        }
        const track = session.track, reader = session.reader;
        let surface;
        try { surface = env.claimSurface(session.sessionId, message.token); }
        catch {
          // A failed or paused probe can unbind while the switch is queued.
          send({ type: 'surface-decline', sessionId: session.sessionId, token: message.token });
          return;
        }
        session.rtc?.onCaptureSwitch(session.captureCadence.fps);
        session.rtcProbe?.onCaptureSwitch(session.captureCadence.fps);
        session.track = session.surface = surface;
        clearKeepalive(session);
        session.held?.frame.close();
        session.held = undefined;
        void Promise.resolve(reader.cancel()).catch(() => {});
        track.stop();
        void read(session, surface);
        send({ type: 'capture-backend', sessionId: session.sessionId, nativeSurface: true });
        return;
      }
      case 'reset': if (session) await restart(session, message.streamGeneration, message.geometryRevision); return;
      case 'pause':
        if (!session) return;
        if (message.paused) { session.captureCadence = undefined; session.probing = undefined; clearKeepalive(session); stopAudio(session, true); session.rtc?.close(); session.rtc = undefined; session.rtcProbe?.close(); session.rtcProbe = undefined; session.rtcOnly = false; retire(session); session.paused = true; return; }
        session.paused = false; await restart(session, message.streamGeneration, session.geometryRevision); return;
      case 'audio': {
        const audioSeq = message.audioSeq;
        if (!session) {
          if (message.enabled === true) {
            send({ type: 'audio-state', sessionId: message.sessionId, active: false, reason: 'screen_audio_udp_required', ...(audioSeq !== undefined ? { audioSeq } : {}), mediaRequested: false });
          }
          return;
        }
        if (!message.enabled) {
          stopAudio(session, true, undefined, audioSeq);
          return;
        }
        if (session.paused) {
          stopAudio(session, true, 'screen_audio_udp_required', audioSeq, false);
          return;
        }
        // Launch asynchronously (like rtc-offer) so pause, reset, credit,
        // rtc-close and audio:false preempt immediately while getDisplayMedia is pending.
        void setAudio(session, audioSeq).catch(() => {});
        return;
      }
      case 'cursor-capture':
        if (session) await setCursorCapture(session, message.leaseId, message.enable);
        return;
      case 'rtc-offer': {
        if (!session || session.paused || !rtcEnv) { send({ type: 'rtc-failed', sessionId: message.sessionId, nonce: message.nonce }); return; }
        const isProbe = Boolean(session.rtc && session.rtcOnly);
        const rtc = new ScreenRtcSender({ command: message, send, nextSequence: () => session.nextRtcSequence++,
          encode: session.baseEncode ?? session.encode, profile: { ...session.profile,
            fps: session.profile.h264Only ? session.captureFps : session.baseFps, compatibilityFps: session.baseFps },
          streamGeneration: session.streamGeneration, audioTrack: isProbe ? null : (session.audioTrack ?? null), VideoFrame, OffscreenCanvas, now, perf, rtcEnv });
        if (isProbe) {
          // Keep the active UDP stream untouched while probing a candidate direct path.
          session.rtcProbe?.close();
          session.rtcProbe = rtc;
        } else {
          session.rtc?.close();
          session.rtcProbe?.close();
          session.rtcProbe = undefined;
          session.rtc = rtc;
        }
        // Gathering must not delay pause, reset or local takeover.
        void rtc.open().catch(() => rtc.fail());
        return;
      }
      case 'rtc-activate':
        if (session?.rtcProbe?.command.nonce === message.nonce && !session.rtcProbe.abort.signal.aborted) {
          const promoted = session.rtcProbe;
          session.rtcProbe = undefined;
          session.rtc?.setAudioTrack?.(null);
          session.rtc?.close();
          session.rtc = promoted;
          session.rtcOnly = true;
          promoted.setAudioTrack?.(session.audioTrack ?? null);
          retire(session);
        } else if (session?.rtc?.command.nonce === message.nonce && !session.rtc.abort.signal.aborted) {
          session.rtcProbe?.close();
          session.rtcProbe = undefined;
          session.rtcOnly = true;
          session.rtc.setAudioTrack?.(session.audioTrack ?? null);
          retire(session);
        }
        return;
      case 'rtc-close':
        if (session?.rtcProbe?.command.nonce === message.nonce) {
          session.rtcProbe.close();
          session.rtcProbe = undefined;
        } else if (session?.rtc?.command.nonce === message.nonce) {
          stopAudio(session, true);
          session.rtc.close();
          session.rtc = undefined;
          session.rtcOnly = false;
        }
        return;
      case 'credit': if (session) credit(session, message); return;
      case 'keyframe': if (session) session.needKey = true; return;
      default: throw new Error('screen_capture_command');
    }
  }
  const live = (session, epoch) => sessions.get(session.sessionId) === session && session.epoch === epoch;
  const trackLive = track => !!track && track.readyState === 'live' && track.muted !== true;

  function cloneFrame(frame, timestamp) {
    if (typeof frame?.clone === 'function') {
      try { return frame.clone(); } catch { /* fall through */ }
    }
    try { return new VideoFrame(frame, { timestamp }); } catch { return undefined; }
  }

  /** Stops re-sending but keeps the held picture, so a track that unmutes can resume. */
  function pauseKeepalive(session) {
    session.keepaliveToken = (session.keepaliveToken ?? 0) + 1;
    timers.clearTimeout(session.keepaliveTimer);
    session.keepaliveTimer = undefined;
  }

  function clearKeepalive(session) {
    pauseKeepalive(session);
    session.lastFrame?.close?.();
    session.lastFrame = undefined;
    session.keepaliveCanvas = undefined;
    session.keepaliveContext = undefined;
    session.keepaliveDirty = false;
  }

  function scheduleKeepalive(session, delayMs = CAPTURE_KEEPALIVE_MS, force = false) {
    if (sessions.get(session.sessionId) !== session || session.paused || !trackLive(session.track)) return;
    if (!force && session.keepaliveTimer !== undefined) return;
    timers.clearTimeout(session.keepaliveTimer);
    const token = ++session.keepaliveToken;
    const wait = Math.max(1, Math.round(delayMs));
    session.keepaliveTimer = timers.setTimeout(() => {
      if (session.keepaliveToken !== token) return;
      session.keepaliveTimer = undefined;
      emitKeepalive(session);
    }, wait);
  }

  function feedCapturedFrame(session, frame, captureMs, capturePerf) {
    send({ type: 'captured', sessionId: session.sessionId, captureMs, captureAgeMs: 0 });
    try { session.rtc?.sample(frame, captureMs, session.streamGeneration); } catch { session.rtc?.fail(); }
    if (session.rtcProbe) { try { session.rtcProbe.sample(frame, captureMs, session.streamGeneration); } catch { session.rtcProbe.fail(); } }
    if (!session.encoder) { frame.close(); return; }
    // Latest wins: a frame that never got its turn is dropped before encode.
    // Only one the viewer or the encoder held up counts as crowding, not one
    // the schedule or the byte budget skipped.
    if (session.held) { session.held.frame.close(); if (session.held.blocked) session.crowded++; }
    session.held = { frame, captureMs, capturePerf, epoch: session.epoch };
    pump(session);
  }

  function emitKeepalive(session) {
    if (sessions.get(session.sessionId) !== session || session.paused || !trackLive(session.track)) {
      clearKeepalive(session);
      return;
    }
    if (!session.encoder && !session.rtc && !session.rtcProbe) return;
    const perfNow = perf();
    const elapsed = perfNow - (session.lastFeedPerf ?? -Infinity);
    const needPromptKey = !session.rtcOnly && !!session.encoder && !session.chainStarted && session.needKey;
    const needRtcGen = session.rtcOnly && !!session.rtc && !session.rtc.genAttested;
    if (!needPromptKey && !needRtcGen && elapsed < CAPTURE_KEEPALIVE_MS - 10) {
      scheduleKeepalive(session, CAPTURE_KEEPALIVE_MS - elapsed, true);
      return;
    }
    // Materialize the latest captured frame once per static period onto an
    // offscreen canvas and close the cloned VideoFrame so no OS capture buffer
    // stays pinned across long idle periods.
    if (session.lastFrame && session.keepaliveDirty) {
      const width = session.baseEncode.width, height = session.baseEncode.height;
      if (!session.keepaliveCanvas || session.keepaliveCanvas.width !== width || session.keepaliveCanvas.height !== height) {
        session.keepaliveCanvas = new OffscreenCanvas(width, height);
        session.keepaliveContext = session.keepaliveCanvas.getContext('2d', { alpha: false, desynchronized: true });
      }
      session.keepaliveContext?.drawImage(session.lastFrame, 0, 0, width, height);
      session.lastFrame.close?.();
      session.lastFrame = undefined;
      session.keepaliveDirty = false;
    }
    if (!session.keepaliveCanvas) return;
    // Never re-send while the active encoder or transport is stalled or
    // backlogged, so those failures still release on staleness. (A capturer
    // that stops while its track stays live and unmuted is not detected; see
    // CAPTURE_KEEPALIVE_MS.)
    const rtcAccepting = (!!session.rtc && session.rtc.peer?.connectionState === 'connected' && !session.rtc.writing)
      || (!!session.rtcProbe && session.rtcProbe.peer?.connectionState === 'connected' && !session.rtcProbe.writing);
    const tcpAccepting = !!session.encoder && session.encoder.state === 'configured'
      && session.encoder.encodeQueueSize === 0 && !session.held
      && session.outstanding.size < effectiveFlightWindow(session, perfNow)
      && session.outbox.length === 0;
    if (!rtcAccepting && !tcpAccepting) {
      scheduleKeepalive(session, CAPTURE_KEEPALIVE_MS, true);
      return;
    }
    const baseTs = session.lastRealTimestamp ?? session.lastFrameTimestamp ?? 0;
    const elapsedUs = session.lastRealPerf !== undefined
      ? Math.round(Math.max(0, perfNow - session.lastRealPerf) * 1000)
      : Math.round(CAPTURE_KEEPALIVE_MS * 1000);
    const timestamp = Math.max((session.lastFrameTimestamp ?? -1000) + 1000, baseTs + elapsedUs);
    const captureMs = now();
    let frame;
    try { frame = new VideoFrame(session.keepaliveCanvas, { timestamp }); } catch { return; }
    session.lastFrameTimestamp = timestamp;
    session.lastFeedPerf = perfNow;
    feedCapturedFrame(session, frame, captureMs, perfNow);
    scheduleKeepalive(session, CAPTURE_KEEPALIVE_MS, true);
  }

  async function start({ sessionId, probeSurface, streamGeneration, geometryRevision, codecs, encode, fps, profile, flight, adaptiveResolution }) {
    if (cancelled.delete(sessionId)) return;
    if (sessions.has(sessionId)) throw new Error('screen_capture_duplicate');
    const settings = encoderProfile(fps, profile);
    const baseEncode = { width: encode.width, height: encode.height };
    const ladder = adaptiveResolution === true ? screenAdaptiveResolutionLadder(baseEncode.width, baseEncode.height) : [baseEncode];
    const session = { sessionId, codecs, encode: ladder[0], baseEncode, ladder, adaptiveResolution: adaptiveResolution === true && ladder.length > 1,
      resIndex: 0, resChangedAt: -Infinity, resCalm: 0, resizing: false, resizeToken: 0, unsupportedResolutions: new Set(),
      captureFps: settings.fps, baseFps: settings.fps, profile: settings, interval: 1000 / settings.fps, sequence: 0, nextRtcSequence: SCREEN_RTC_SEQUENCE_START, outstanding: new Map(), pendingOutput: [],
      geometryRevision, streamGeneration: 0, paused: false, needKey: true, qp: settings.qpBase, crowded: 0, encoded: 0, calm: 0, held: undefined, dueAt: -Infinity, epoch: 0,
      // The viewer's capacity, the shortest network round trip its receipts have shown and the pace they come back at
      // (session-wide: the path and the viewer do not change with a generation).
      flight: Math.round(bounded(flight, CAPTURE_CREDITS, SCREEN_FLIGHT_MAX, CAPTURE_CREDITS)), rtt: Infinity, deliveryMs: undefined, cadence: undefined, paced: 0, creditAt: undefined, owed: false,
      // Session-wide, across generations: bytes sent count against the Hub budget whatever their chain.
      bucket: PACE_BURST_BYTES, bucketAt: perf(), lastKeyBytes: 0, lastDeltaBytes: 0, starved: 0, outbox: [], outputTimer: undefined,
      lastFeedPerf: -Infinity, lastFrameTimestamp: undefined, lastRealTimestamp: undefined, lastRealPerf: undefined, lastFrame: undefined, keepaliveCanvas: undefined, keepaliveContext: undefined, keepaliveDirty: false, keepaliveTimer: undefined, keepaliveToken: 0,
      audioTrack: undefined, audioEnabled: false, audioEpoch: 0, activeAudioSeq: undefined };
    sessions.set(sessionId, session);
    const epoch = session.epoch;
    // The capture itself is constrained to the encoded size and rate: a lower
    // quality never captures full resolution only to discard it.
    const stream = await getDisplayMedia({ audio: false,
      video: { cursor: 'always', frameRate: { max: settings.fps, ...(settings.h264Only ? { ideal: settings.fps } : {}) }, width: { max: encode.width }, height: { max: encode.height } } });
    if (!live(session, epoch)) { for (const track of stream.getTracks()) track.stop(); return; }
    const [track] = stream.getVideoTracks();
    session.probeSurface = probeSurface === true && !canSeparateCursor(track);
    session.track = track;
    track.contentHint = 'text';
    track.addEventListener?.('ended', () => { if (session.track === track) fail(session, 'screen_capture_failed', new Error('track_ended')); });
    // A muted track delivers nothing, so re-sending stops at once. If it stays
    // muted, the target's stale-capture check ends control (no captured
    // heartbeat for SCREEN_FRAME_FRESH_MS + 500 ms) with `screen_frame_stale`;
    // if it unmutes inside that grace, re-sending resumes with the held picture.
    track.addEventListener?.('mute', () => { if (session.track === track) pauseKeepalive(session); });
    track.addEventListener?.('unmute', () => { if (session.track === track && (session.lastFrame || session.keepaliveCanvas)) scheduleKeepalive(session, 50, true); });
    const actual = track.getSettings?.() ?? {};
    session.canvas = new OffscreenCanvas(encode.width, encode.height);
    session.context = session.canvas.getContext('2d', { alpha: false, desynchronized: true });
    await restart(session, streamGeneration, geometryRevision);
    if (sessions.get(sessionId) !== session) return;
    send({ type: 'started', sessionId, canSeparateCursor: canSeparateCursor(track), cursor: actual.cursor ?? 'unknown', width: actual.width ?? 0, height: actual.height ?? 0 });
    session.adapt = timers.setInterval(() => adapt(session), 1000);
    void read(session, track);
  }

  function stopAudio(session, notify = false, reason = undefined, audioSeq = undefined, mediaRequested = undefined) {
    session.audioEpoch++;
    const hadAudio = session.audioEnabled || !!session.audioTrack;
    const effectiveSeq = audioSeq ?? session.activeAudioSeq;
    session.audioEnabled = false;
    session.activeAudioSeq = undefined;
    const track = session.audioTrack;
    session.audioTrack = undefined;
    try { session.rtc?.setAudioTrack?.(null); } catch { /* closing */ }
    try { session.rtcProbe?.setAudioTrack?.(null); } catch { /* closing */ }
    if (track) { try { track.stop(); } catch { /* already stopped */ } }
    if (notify && (hadAudio || reason)) {
      send({
        type: 'audio-state',
        sessionId: session.sessionId,
        active: false,
        ...(reason ? { reason } : {}),
        ...(effectiveSeq !== undefined ? { audioSeq: effectiveSeq } : {}),
        ...(mediaRequested === false ? { mediaRequested: false } : {}),
      });
    }
  }

  async function setAudio(session, audioSeq = undefined) {
    // Only reuse an already-live track when called without a main-authorized
    // audioSeq; whenever ScreenCaptureHost arms #pendingAudio (passing audioSeq),
    // always invoke getDisplayMedia so #pendingAudio / #discardAudio stay 1:1.
    if (audioSeq === undefined && session.audioTrack && session.audioTrack.readyState !== 'ended' && session.audioEnabled) {
      session.rtc?.setAudioTrack?.(session.audioTrack);
      send({ type: 'audio-state', sessionId: session.sessionId, active: true });
      return;
    }
    stopAudio(session, false);
    const audioEpoch = ++session.audioEpoch;
    session.audioEnabled = true;
    session.activeAudioSeq = audioSeq;
    let stream;
    try {
      stream = await getDisplayMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        video: { width: { max: 32 }, height: { max: 32 }, frameRate: { max: 1 } },
      });
    } catch {
      if (sessions.get(session.sessionId) === session && session.audioEpoch === audioEpoch) {
        session.audioEnabled = false; session.activeAudioSeq = undefined;
        send({ type: 'audio-state', sessionId: session.sessionId, active: false, reason: 'screen_audio_capture_failed', ...(audioSeq !== undefined ? { audioSeq } : {}) });
      }
      return;
    }
    for (const videoTrack of stream?.getVideoTracks?.() ?? []) {
      try { videoTrack.stop(); } catch { /* already stopped */ }
    }
    const [audioTrack] = stream?.getAudioTracks?.() ?? [];
    if (sessions.get(session.sessionId) !== session || session.paused || session.audioEpoch !== audioEpoch) {
      for (const t of stream?.getAudioTracks?.() ?? []) { try { t.stop(); } catch { /* already stopped */ } }
      return;
    }
    if (!audioTrack || audioTrack.readyState === 'ended') {
      session.audioEnabled = false; session.activeAudioSeq = undefined;
      send({ type: 'audio-state', sessionId: session.sessionId, active: false, reason: 'screen_audio_capture_failed', ...(audioSeq !== undefined ? { audioSeq } : {}) });
      return;
    }
    session.audioTrack = audioTrack;
    audioTrack.addEventListener?.('ended', () => {
      if (sessions.get(session.sessionId) === session && session.audioTrack === audioTrack) {
        stopAudio(session, true, 'screen_audio_capture_ended');
      }
    });
    session.rtc?.setAudioTrack?.(audioTrack);
    send({ type: 'audio-state', sessionId: session.sessionId, active: true, ...(audioSeq !== undefined ? { audioSeq } : {}) });
  }

  function canSeparateCursor(track) {
    try {
      const modes = track.getCapabilities?.().cursor;
      return typeof track.applyConstraints === 'function' && Array.isArray(modes)
        && modes.includes('always') && modes.includes('never');
    } catch { return false; }
  }

  async function setCursorCapture(session, leaseId, enable) {
    const track = session.track;
    if (!track) return;
    // Some Electron capture backends ignore cursor constraints. Only advertise
    // a separate pointer after reading back the applied track setting.
    if (canSeparateCursor(track)) {
      const desired = enable ? 'never' : 'always';
      if (track.getSettings().cursor !== desired) {
        try { await track.applyConstraints({ ...track.getConstraints(), cursor: desired }); }
        catch { /* read back the actual mode */ }
      }
    }
    if (sessions.get(session.sessionId) !== session) return;
    const separate = track.getSettings?.().cursor === 'never';
    if (!enable && separate) throw new Error('screen_cursor_restore_failed');
    send({ type: 'cursor-capture', sessionId: session.sessionId, leaseId, separate });
  }

  async function config(session, targetEncode = session.encode, requiredCodec = undefined) {
    const { width, height } = targetEncode, { bitrate } = session.profile;
    // The profile's rate first; an encoder that cannot take it at this size
    // gets the next lower standard rate instead of no picture at all. Codec
    // preference stays outermost: H.264 at a lower rate before VP8 at any.
    const rates = screenRateLadder(session.baseFps ?? session.profile.fps), declared = screenH264Codec(width, height);
    const candidates = [];
    for (const fps of rates) {
      // The encoder is told the level its size and rate need. The stream still
      // declares the size's own level, the string viewers have always opened
      // their decoder with; decoders follow the level in the bitstream.
      const level = screenH264EncoderCodec(width, height, fps);
      if ((!requiredCodec || requiredCodec === 'h264') && session.codecs.includes('h264') && declared && level) candidates.push({ codec: 'h264', codecString: declared, fps, config: { codec: level, avc: { format: 'annexb' }, hardwareAcceleration: 'prefer-hardware' } });
    }
    // HD keeps its negotiated H.264 TCP codec even when RTP uses VP8.
    if ((!requiredCodec || requiredCodec === 'vp8') && session.codecs.includes('vp8') && !session.profile.h264Only) for (const fps of rates) candidates.push({ codec: 'vp8', codecString: 'vp8', fps, config: { codec: 'vp8' } });
    for (const candidate of candidates) {
      // Quantizer mode: VideoToolbox's bitrate modes held output for seconds at
      // low targets in the prototype; per-frame QP adapts without reconfiguring.
      for (const bitrateMode of ['quantizer', 'variable']) {
        const full = { ...candidate.config, width, height, framerate: candidate.fps, latencyMode: 'realtime', bitrateMode, ...(bitrateMode === 'variable' ? { bitrate } : {}) };
        try { if ((await VideoEncoder.isConfigSupported(full)).supported) return { ...candidate, config: full }; } catch { /* next */ }
      }
    }
    throw new Error('screen_codec_unsupported');
  }

  /** Retires the whole current generation: encoder, queued output metadata,
   * credits, the held raw frame and the pacing timer. Late callbacks of the
   * old encoder are discarded; nothing from it continues into a new chain. */
  function retire(session) {
    session.epoch++; session.resizeToken++; session.resizing = false;
    const encoder = session.encoder; session.encoder = undefined;
    session.outstanding.clear(); session.pendingOutput = []; session.outbox = []; session.owed = false;
    session.held?.frame.close(); session.held = undefined;
    timers.clearTimeout(session.pacing); session.pacing = undefined;
    timers.clearTimeout(session.outputTimer); session.outputTimer = undefined;
    if (encoder && encoder.state !== 'closed') { try { encoder.close(); } catch { /* closed */ } }
  }
  const resolutionKey = (size) => `${size.width}x${size.height}`;
  function nextSupportedLadderIndex(session, direction) {
    for (let idx = session.resIndex + direction; idx >= 0 && idx < session.ladder.length; idx += direction) {
      if (!session.unsupportedResolutions.has(resolutionKey(session.ladder[idx]))) return idx;
    }
    return -1;
  }
  async function reconfigureResolution(session, direction) {
    if (!session.adaptiveResolution || session.paused || session.rtcOnly || session.resizing || !session.chosen) return;
    if (direction !== 1 && direction !== -1) return;
    const beforeEpoch = session.epoch, generation = session.streamGeneration, token = ++session.resizeToken;
    session.resizing = true;
    let chosen;
    let chosenIndex = -1;
    let chosenEncode;
    for (let idx = session.resIndex + direction; idx >= 0 && idx < session.ladder.length; idx += direction) {
      const candidate = session.ladder[idx];
      if (!candidate || (candidate.width === session.encode.width && candidate.height === session.encode.height)) continue;
      const key = resolutionKey(candidate);
      if (session.unsupportedResolutions.has(key)) continue;
      try {
        chosen = await config(session, candidate, session.chosen.codec);
        chosenIndex = idx;
        chosenEncode = candidate;
        break;
      } catch {
        // Record unsupported resolution for this session so adaptive logic moves on
        // to the next supported ladder step or falls back to normal QP adaptation.
        session.unsupportedResolutions.add(key);
        if (!live(session, beforeEpoch) || session.resizeToken !== token || session.paused || session.rtcOnly || session.streamGeneration !== generation) {
          if (session.resizeToken === token) session.resizing = false;
          return;
        }
      }
    }
    if (!chosen || !chosenEncode || chosenIndex < 0) {
      if (session.resizeToken === token) {
        session.resizing = false;
        // If no lower ladder resolution is supported during step-down, resume full QP ramp immediately.
        if (direction === 1 && nextSupportedLadderIndex(session, 1) === -1) {
          session.qp = Math.min(session.profile.qpMax, session.qp + 3);
        }
      }
      return;
    }
    if (!live(session, beforeEpoch) || session.resizeToken !== token || session.paused || session.rtcOnly || session.streamGeneration !== generation) {
      if (session.resizeToken === token) session.resizing = false;
      return;
    }
    retire(session);
    const epoch = session.epoch;
    session.resIndex = chosenIndex;
    session.encode = chosenEncode;
    session.chosen = chosen;
    session.profile = { ...session.profile, fps: chosen.fps };
    session.interval = 1000 / chosen.fps;
    session.dueAt = -Infinity;
    session.resChangedAt = perf();
    session.qp = session.profile.qpBase;
    session.needKey = true;
    session.chainStarted = false;
    try {
      session.canvas = new OffscreenCanvas(chosenEncode.width, chosenEncode.height);
      session.context = session.canvas.getContext('2d', { alpha: false, desynchronized: true });
      const encoder = new VideoEncoder({
        output: chunk => output(session, epoch, generation, chunk),
        error: error => { if (session.encoder === encoder) fail(session, 'screen_capture_failed', error); },
      });
      encoder.configure(chosen.config);
      session.encoder = encoder;
      send({ type: 'stream', sessionId: session.sessionId, stream: { type: 'stream', streamGeneration: generation, geometryRevision: session.geometryRevision, codec: chosen.codec, codecString: chosen.codecString,
        width: chosenEncode.width, height: chosenEncode.height, contentRect: { x: 0, y: 0, width: chosenEncode.width, height: chosenEncode.height } } });
      pump(session);
    } catch (error) {
      if (sessions.get(session.sessionId) === session) fail(session, 'screen_capture_failed', error);
    }
  }
  async function restart(session, streamGeneration, geometryRevision) {
    if (!Number.isInteger(streamGeneration) || streamGeneration <= session.streamGeneration) throw new Error('screen_generation_invalid');
    retire(session);
    const epoch = session.epoch;
    session.streamGeneration = streamGeneration; session.geometryRevision = geometryRevision; session.needKey = true; session.chainStarted = false;
    session.rtc?.onGeneration?.(streamGeneration);
    session.rtcProbe?.onGeneration?.(streamGeneration);
    if (session.rtcOnly) {
      if (trackLive(session.track) && (session.lastFrame || session.keepaliveCanvas)) scheduleKeepalive(session, 50, true);
      return;
    }
    const chosen = session.chosen ?? await config(session);
    // A stop, pause or newer reset that ran while we awaited wins.
    if (!live(session, epoch) || session.paused) return;
    session.chosen = chosen;
    // The rate the encoder accepted at base resolution caps future step-ups;
    // active cadence always follows the currently configured encoder's fps.
    if (session.resIndex === 0 && chosen.fps < session.baseFps) session.baseFps = chosen.fps;
    if (chosen.fps !== session.profile.fps || session.interval !== 1000 / chosen.fps) {
      session.profile = { ...session.profile, fps: chosen.fps };
      session.interval = 1000 / chosen.fps;
    }
    session.dueAt = -Infinity;
    const encoder = new VideoEncoder({
      output: chunk => output(session, epoch, streamGeneration, chunk),
      error: error => { if (session.encoder === encoder) fail(session, 'screen_capture_failed', error); },
    });
    encoder.configure(chosen.config);
    session.encoder = encoder;
    // The Hub starts its size-change cooldown on every new stream, including
    // a TCP restart after UDP failed. The adaptation timer keeps its old phase.
    session.resChangedAt = perf();
    const { width, height } = session.encode;
    send({ type: 'stream', sessionId: session.sessionId, stream: { type: 'stream', streamGeneration, geometryRevision, codec: chosen.codec, codecString: chosen.codecString,
      width, height, contentRect: { x: 0, y: 0, width, height } } });
    pump(session);
    if (trackLive(session.track) && (session.lastFrame || session.keepaliveCanvas)) scheduleKeepalive(session, 50, true);
  }

  // Sample real capture arrivals, never static keepalives or transport
  // receipts. Two motion windows near 30 FPS justify one bounded comparison.
  function observeCapture(session, at) {
    const sample = session.captureCadence ??= { at, frames: 0, slow: 0 };
    const elapsed = at - sample.at;
    if (elapsed >= 500) {
      const fps = sample.frames * 1000 / elapsed;
      sample.fps = fps;
      sample.slow = elapsed <= 800 && fps >= 22 && fps <= 38 ? sample.slow + 1 : 0;
      sample.frames = 0;
      sample.at = at;
      if (sample.slow >= 2 && !session.probing) {
        session.probing = { generation: session.streamGeneration, geometry: session.geometryRevision };
        send({ type: 'surface-probe', sessionId: session.sessionId });
      }
    }
    sample.frames++;
  }

  async function read(session, track) {
    // At most one queued frame. captureMs is the target OS Unix time when the
    // frame leaves the capture queue and is never re-stamped later.
    const reader = session.surface ?? new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
    session.reader = reader;
    for (;;) {
      let result;
      try { result = await reader.read(); } catch (error) { if (session.track === track && sessions.get(session.sessionId) === session) fail(session, 'screen_capture_failed', error); return; }
      if (session.track !== track) { result.value?.close(); return; }
      if (result.done) { if (sessions.get(session.sessionId) === session) fail(session, 'screen_capture_failed', new Error('capture_done')); return; }
      const frame = result.value, captureMs = now(), capturePerf = perf();
      if (sessions.get(session.sessionId) !== session || session.paused || !session.encoder && !session.rtc && !session.rtcProbe) { frame.close(); if (sessions.get(session.sessionId) !== session) return; continue; }
      if (session.probeSurface && !session.surface) observeCapture(session, capturePerf);
      const prevFeedPerf = session.lastFeedPerf;
      const rawTs = Number.isFinite(frame.timestamp) ? frame.timestamp : undefined;
      let inputFrame = frame;
      // Chromium can timestamp from track start while native surfaces use
      // OS uptime. Map that epoch once, preserving native spacing and the
      // existing RTP timeline. Leave aligned clocks untouched.
      const previousTs = session.lastFrameTimestamp;
      const elapsedUs = Number.isFinite(prevFeedPerf) ? Math.round(Math.max(0, capturePerf - prevFeedPerf) * 1000) : 0;
      if (session.surface && session.surfaceOffset === undefined && rawTs !== undefined) {
        const offset = previousTs === undefined ? 0 : previousTs + elapsedUs - rawTs;
        session.surfaceOffset = Math.abs(offset) > 100_000 ? offset : 0;
      }
      let effectiveTs = rawTs === undefined ? undefined : rawTs + (session.surfaceOffset ?? 0);
      if (effectiveTs === undefined || (session.lastFrameTimestamp !== undefined && effectiveTs <= session.lastFrameTimestamp)) {
        const baseTs = previousTs ?? 0;
        effectiveTs = Math.max(baseTs + 1000, baseTs + elapsedUs);
      }
      if (effectiveTs !== rawTs) {
        try {
          const wrapped = new VideoFrame(frame, { timestamp: effectiveTs });
          frame.close();
          inputFrame = wrapped;
        } catch {
          effectiveTs = rawTs ?? effectiveTs;
        }
      }
      session.lastFeedPerf = capturePerf;
      session.lastFrameTimestamp = effectiveTs;
      session.lastRealTimestamp = effectiveTs;
      session.lastRealPerf = capturePerf;
      if (trackLive(track)) {
        session.lastFrame?.close?.();
        session.lastFrame = cloneFrame(inputFrame, effectiveTs);
        session.keepaliveDirty = !!session.lastFrame;
        scheduleKeepalive(session);
      }
      feedCapturedFrame(session, inputFrame, captureMs, capturePerf);
    }
  }

  /** Never throws: a synchronous draw/encode/send failure ends the whole
   * session (renderer callers are timers, the read loop and credits). */
  function pump(session) {
    try { encodeNext(session); } catch (error) { if (sessions.get(session.sessionId) === session) fail(session, 'screen_capture_failed', error); }
  }
  function encodeNext(session) {
    const encoder = session.encoder;
    if (!session.held || !encoder || session.paused || encoder.state !== 'configured') return;
    if (session.held.epoch !== session.epoch || perf() - session.held.capturePerf > CAPTURE_HELD_MAX_MS) { session.held.frame.close(); session.held = undefined; return; }
    const atNow = perf();
    const flightCap = effectiveFlightWindow(session, atNow);
    if (session.outstanding.size >= flightCap || encoder.encodeQueueSize > 0) { session.held.blocked = true; return; }
    // When congested (flight < CAPTURE_CREDITS), capture the next frame just-in-time
    // right before the current in-flight frame finishes the wire instead of immediately
    // 16-66 ms later so the new frame does not age out sitting in the TCP send buffer.
    let jitWait = 0;
    if (flightCap < CAPTURE_CREDITS && session.outstanding.size > 0) {
      let lastSentAt = -Infinity, keySentAt = -Infinity;
      for (const entry of session.outstanding.values()) {
        if (entry.sent && entry.sentAt !== undefined) {
          if (entry.sentAt > lastSentAt) lastSentAt = entry.sentAt;
          if (entry.key && entry.sentAt > keySentAt) keySentAt = entry.sentAt;
        }
      }
      if (lastSentAt > -Infinity && session.cadence !== undefined) {
        const targetGap = Math.max(session.interval, Math.min(750, session.cadence * 0.8));
        jitWait = Math.max(jitWait, lastSentAt + targetGap - atNow);
      }
      if (keySentAt > -Infinity && session.deliveryMs !== undefined) {
        const keyGap = Math.min(700, Math.max(session.interval, session.deliveryMs * 0.5));
        jitWait = Math.max(jitWait, keySentAt + keyGap - atNow);
      }
    }
    // Bytes: packets waiting to leave, encodes still in flight and the next
    // frame are each expected to cost what the last one of their kind did.
    refill(session);
    const expect = key => key ? session.lastKeyBytes : session.lastDeltaBytes;
    const committed = session.outbox.reduce((n, entry) => n + entry.bytes.byteLength, 0) + session.pendingOutput.reduce((n, entry) => n + expect(entry.key), 0);
    // Beyond three frames everything not yet acknowledged counts: what has left, what waits to leave and the next frame.
    if (session.outstanding.size >= CAPTURE_CREDITS) {
      let unacknowledged = committed + expect(session.needKey);
      for (const entry of session.outstanding.values()) unacknowledged += entry.bytes ?? 0;
      if (unacknowledged > FLIGHT_BYTES) { session.held.blocked = true; return; }
    }
    // A downshift retires the old delta chain and needs a fresh keyframe.
    // Spending the entire burst on deltas first can leave the viewer frozen
    // for lastKeyBytes / pace (over 700 ms for a 300 kB key on a relay).
    // Reserve the same bounded estimate the next key will need. Only pace
    // raw frames here: flush() still charges every encoded byte exactly once.
    const reserve = !session.needKey && session.adaptiveResolution && nextSupportedLadderIndex(session, 1) !== -1
      ? Math.min(PACE_BURST_BYTES / 2, session.lastKeyBytes) : 0;
    const need = Math.min(PACE_BURST_BYTES, committed + reserve + Math.min(PACE_BURST_BYTES / 2, expect(session.needKey)));
    // Cadence follows a schedule of slots one interval apart, not the time of
    // the previous encode: a late timer or a late frame delays that one frame
    // only, instead of pushing every later frame back by the same amount.
    const at = perf(), early = session.dueAt - at;
    const wait = Math.max(early > session.interval * EARLY_FRACTION ? early : 0, jitWait, session.bucket < need ? (need - session.bucket) / session.profile.pace : 0);
    if (session.bucket < need) session.starved++;
    if (wait > 1) { timers.clearTimeout(session.pacing); session.pacing = timers.setTimeout(() => pump(session), wait); return; }
    const { frame, captureMs, capturePerf } = session.held; session.held = undefined;
    const sequence = ++session.sequence, key = session.needKey;
    // More than one interval behind (idle, slow viewer, byte wait): the schedule
    // restarts here, so lost time is never made up with a burst.
    session.needKey = false; session.dueAt = (at - session.dueAt > session.interval ? at : session.dueAt) + session.interval; session.encoded++;
    session.outstanding.set(sequence, { captureMs });
    session.pendingOutput.push({ sequence, captureMs, capturePerf, timestamp: frame.timestamp, key, generation: session.streamGeneration, geometryRevision: session.geometryRevision });
    let source = frame;
    try {
      if (frame.displayWidth !== session.encode.width || frame.displayHeight !== session.encode.height) {
        session.context.drawImage(frame, 0, 0, session.encode.width, session.encode.height);
        source = new VideoFrame(session.canvas, { timestamp: frame.timestamp });
      }
      const options = { keyFrame: key };
      if (session.chosen.config.bitrateMode === 'quantizer') {
        // During a motion burst use the existing soft QP margin as soon as
        // the remaining delta budget falls below a quarter burst. Leave the
        // one-second resolution decision and the keyframe quality alone.
        const pressure = reserve > 0 && session.bucket - committed - reserve < PACE_BURST_BYTES / 4;
        const soft = Math.min(session.profile.qpMax, session.profile.qpBase + SCREEN_ADAPTIVE_QP_SOFT_MARGIN);
        // Once no smaller size is available, waiting a full second per
        // QP step loses most of the first scroll. React to oversized deltas
        // while low on bytes, without changing the key or persistent QP.
        const slot = session.profile.pace * 1000 / Math.min(60, session.profile.fps);
        const expensive = !key && session.adaptiveResolution && !reserve
          && session.bucket - committed < PACE_BURST_BYTES / 4 && session.lastDeltaBytes > slot * 1.25;
        const extra = session.lastDeltaBytes > slot * 2 ? 6 : 3;
        const quantizer = pressure ? Math.max(session.qp, soft)
          : expensive ? Math.min(session.profile.qpMax, session.qp + extra) : session.qp;
        options[session.chosen.codec === 'vp8' ? 'vp8' : 'avc'] = { quantizer };
      }
      encoder.encode(source, options);
    } finally { if (source !== frame) source.close(); frame.close(); }
  }

  function output(session, epoch, generation, chunk) {
    try { emit(session, epoch, generation, chunk); } catch (error) { if (sessions.get(session.sessionId) === session) fail(session, 'screen_capture_failed', error); }
  }
  function emit(session, epoch, generation, chunk) {
    if (!live(session, epoch) || generation !== session.streamGeneration) return; // retired generation
    // An output keeps its input's timestamp. A realtime encoder may drop an
    // input and never output it: forget those and return their credits, so
    // neither the metadata nor the flight window can drift or leak.
    const index = session.pendingOutput.findIndex(entry => entry.timestamp === chunk.timestamp);
    if (index < 0) return;
    const dropped = session.pendingOutput.splice(0, index), meta = session.pendingOutput.shift();
    for (const lost of dropped) session.outstanding.delete(lost.sequence);
    if (meta.generation !== generation) return;
    // A generation must start with a key frame (the Hub ends the session
    // otherwise). A delta before it references nothing the viewer has: it is
    // never sent, its credit returns and the next encode is a key frame.
    if (!session.chainStarted && chunk.type !== 'key') { session.outstanding.delete(meta.sequence); session.needKey = true; pump(session); return; }
    session.chainStarted = true;
    if (dropped.length) pump(session);
    const payload = new Uint8Array(chunk.byteLength); chunk.copyTo(payload);
    const encodeAge = Math.max(0, perf() - meta.capturePerf);
    const wireCaptureMs = Math.abs((now() - meta.captureMs) - encodeAge) > 250 ? Math.round(now() - encodeAge) : meta.captureMs;
    meta.captureMs = wireCaptureMs;
    let bytes;
    try {
      bytes = writeScreenFrame({ key: chunk.type === 'key', codec: session.chosen.codec, sequence: meta.sequence, geometryRevision: meta.geometryRevision,
        streamGeneration: generation, captureMs: wireCaptureMs, width: session.encode.width, height: session.encode.height }, payload);
    } catch (error) { fail(session, 'screen_congested', error); return; }
    if (chunk.type === 'key') session.lastKeyBytes = bytes.byteLength; else session.lastDeltaBytes = bytes.byteLength;
    // Bounded by the flight window; sent strictly in encode order.
    session.outbox.push({ bytes, meta, key: chunk.type === 'key', generation, epoch });
    flush(session);
  }
  /** Sends queued packets in order while the bucket covers each one's real size. */
  function flush(session) {
    timers.clearTimeout(session.outputTimer); session.outputTimer = undefined;
    while (session.outbox.length) {
      const head = session.outbox[0];
      if (!live(session, head.epoch) || head.generation !== session.streamGeneration) { session.outbox = []; return; }
      const age = Math.max(0, perf() - head.meta.capturePerf), size = head.bytes.byteLength;
      if (age > OUTPUT_MAX_AGE_MS) { fail(session, 'screen_congested', new Error('screen_output_stale')); return; }
      refill(session);
      const inFlight = [...session.outstanding.values()].some(entry => entry.sent);
      const fits = size <= PACE_BURST_BYTES ? session.bucket >= size : session.bucket >= PACE_BURST_BYTES && !inFlight;
      if (!fits) {
        session.starved++;
        // Re-checked when bytes refill, when an ACK clears the flight, and at
        // the age limit at the latest: never an unbounded wait.
        const refillMs = Math.max(0, (Math.min(size, PACE_BURST_BYTES) - session.bucket) / session.profile.pace);
        session.outputTimer = timers.setTimeout(() => drain(session), Math.max(1, Math.min(refillMs || OUTPUT_MAX_AGE_MS, OUTPUT_MAX_AGE_MS - age + 1)));
        return;
      }
      session.outbox.shift(); session.bucket -= size;
      let behindKey = false;
      for (const [seq, other] of session.outstanding) {
        if (seq !== head.meta.sequence && other.sent && other.key) { behindKey = true; break; }
      }
      const credit = session.outstanding.get(head.meta.sequence); if (credit) { credit.sent = true; credit.sentAt = perf(); credit.bytes = size; credit.key = head.key; credit.behindKey = behindKey; }
      // Copied, never transferred: Electron 45.1.0 main hangs on ArrayBuffer transfer.
      send({ type: 'frame', sessionId: session.sessionId, bytes: head.bytes, sequence: head.meta.sequence, streamGeneration: head.generation, captureMs: head.meta.captureMs,
        captureAgeMs: Math.round(age), geometryRevision: head.meta.geometryRevision, key: head.key });
    }
  }
  function drain(session) {
    try { flush(session); } catch (error) { if (sessions.get(session.sessionId) === session) fail(session, 'screen_capture_failed', error); }
  }

  function credit(session, { frameSequence, streamGeneration, heldMs }) {
    const entry = session.outstanding.get(frameSequence);
    if (streamGeneration !== session.streamGeneration || !entry) return;
    const at = perf();
    if (entry.sentAt !== undefined) {
      const sample = Math.max(0, at - entry.sentAt);
      // Keyframes (and deltas queued directly behind an in-flight keyframe) are
      // much larger/slower than steady-state deltas; let them trigger step-down
      // to 2 (JIT pipelining), but do not let one keyframe burst force stop-and-wait (1).
      const effectiveSample = (entry.key || entry.behindKey) ? Math.min(sample, CONGESTION_FLIGHT_ONE_MS - 100) : sample;
      session.deliveryMs = session.deliveryMs === undefined
        ? effectiveSample
        : session.deliveryMs + (effectiveSample - session.deliveryMs) * (effectiveSample > session.deliveryMs ? 0.5 : 0.25);
    }
    // The network's share of this frame's round trip: the time since it left, less what the viewer says it held it.
    // A figure that would make it negative is the viewer's mistake and is left out, not kept as a round trip of zero.
    if (Number.isFinite(heldMs) && heldMs >= 0) { const sample = at - entry.sentAt - heldMs; if (sample >= 0) session.rtt = Math.min(session.rtt, sample); }
    // In-order TCP: an ACK for N also covers every earlier frame of this generation.
    let released = 0;
    for (const sequence of [...session.outstanding.keys()]) if (sequence <= frameSequence) { session.outstanding.delete(sequence); released++; }
    // The pace receipts come back at, per frame, smoothed over the last few. Counted only when
    // frames were still owed after the previous receipt: an idle screen is not a slow viewer.
    if (session.owed && session.creditAt !== undefined) { const gap = (at - session.creditAt) / released; session.cadence = session.cadence === undefined ? gap : session.cadence + (gap - session.cadence) / 8; session.paced++; }
    session.creditAt = at; session.owed = session.outstanding.size > 0;
    drain(session);
    if (sessions.get(session.sessionId) === session) pump(session);
  }
  function refill(session) {
    const at = perf();
    session.bucket = Math.min(PACE_BURST_BYTES, session.bucket + Math.max(0, at - session.bucketAt) * session.profile.pace); session.bucketAt = at;
  }
  /** Once a second: credit starvation (slow viewer) or byte starvation (busy
   * picture) coarsens the quantizer up to the profile ceiling; three calm
   * seconds with a comfortable byte budget refine it back towards the base.
   * `crowded` counts frames replaced while the viewer still owed receipts for
   * a full window. At the legacy rate more than two of them in a second
   * coarsen, as they always did. Above it the share decides, not the count:
   * only when fewer than a quarter of the frames that wanted to go got through
   * (a viewer below about 15 of 60). A viewer that follows at 20 or 40 keeps
   * its picture quality, and so does a short burst of motion over a long
   * round trip, which fills the window for a moment without anyone being slow. */
  function adapt(session) {
    const { qpBase, qpMax, fps } = session.profile;
    refill(session);
    const crowded = session.crowded > 2 && (fps <= FPS_LEGACY || session.crowded > 3 * session.encoded);
    const congested = crowded || session.starved > 0;
    if (!session.adaptiveResolution) {
      if (congested) { session.qp = Math.min(qpMax, session.qp + 3); session.calm = 0; }
      else if (session.bucket < PACE_BURST_BYTES / 4) session.calm = 0;
      else if (++session.calm >= 3) session.qp = Math.max(qpBase, session.qp - 1);
      session.crowded = 0; session.starved = 0; session.encoded = 0;
      return;
    }
    if (!session.paused && !session.rtcOnly && session.encoder) {
      const qpSoftMax = Math.min(qpMax, qpBase + SCREEN_ADAPTIVE_QP_SOFT_MARGIN);
      const elapsed = perf() - session.resChangedAt;
      if (congested) {
        session.calm = 0; session.resCalm = 0;
        const nextDown = nextSupportedLadderIndex(session, 1);
        if (nextDown !== -1) {
          if (session.qp >= qpSoftMax && elapsed >= 2000 && !session.resizing) void reconfigureResolution(session, 1);
          else session.qp = Math.min(qpSoftMax, session.qp + 3);
        } else {
          session.qp = Math.min(qpMax, session.qp + 3);
        }
      } else if (session.bucket < PACE_BURST_BYTES / 4) {
        session.calm = 0; session.resCalm = 0;
      } else {
        if (++session.calm >= 3) session.qp = Math.max(qpBase, session.qp - 1);
        const nextUp = nextSupportedLadderIndex(session, -1);
        if (nextUp !== -1 && session.qp === qpBase && session.bucket >= PACE_BURST_BYTES / 2) {
          if (++session.resCalm >= 6 && elapsed >= 6000 && !session.resizing) {
            session.resCalm = 0; session.calm = 0;
            void reconfigureResolution(session, -1);
          }
        } else {
          session.resCalm = 0;
        }
      }
    }
    session.crowded = 0; session.starved = 0; session.encoded = 0;
  }
  function close(session) {
    clearKeepalive(session);
    stopAudio(session, false);
    session.rtc?.close();
    session.rtcProbe?.close();
    sessions.delete(session.sessionId);
    timers.clearInterval(session.adapt);
    retire(session);
    try { session.reader?.cancel?.(); } catch { /* closed */ }
    session.track?.stop();
  }
  return { handle, sessions };
}
