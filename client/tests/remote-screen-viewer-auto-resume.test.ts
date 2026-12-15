import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenJoin } from "../../src/client-protocol/remote-screen.js";
import { SCREEN_RTC_INPUT_CHANNEL, SCREEN_RTC_SEQUENCE_START } from "../../src/client-protocol/screen-rtc.js";
import { writeScreenFrame } from "../../src/client-protocol/screen-wire.js";
import enCatalog from "../src/locales/en.json" with { type: "json" };
import jaCatalog from "../src/locales/ja.json" with { type: "json" };
import {
  isAutoResumeEligibleReason,
  RemoteScreenViewer,
  SCREEN_AUTO_RESUME_ALLOWLIST,
  SCREEN_AUTO_RESUME_BACKOFF_MS,
  SCREEN_AUTO_RESUME_GLOBAL_MAX,
  SCREEN_AUTO_RESUME_GLOBAL_WINDOW_MS,
  SCREEN_AUTO_RESUME_MAX_ATTEMPTS,
  SCREEN_AUTO_RESUME_STABLE_MS,
  SCREEN_AUTO_RESUME_WINDOW_MS,
  type ViewerState,
} from "../src/remote-screen-viewer.js";
import type { ScreenViewerPort, ScreenViewerTransport } from "../src/screen-viewer-transport.js";

// Synthetic transport/decoder/clock only: verifies the bounded auto-resume
// allowlist, 60 s window, backoff/cap, and focus/visibility safety gates.
const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance", "Date"] });
  vi.setSystemTime(10_000);
});
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const display = {
  id: "display", nativeId: "1", name: "Synthetic display", revision: 1,
  x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const,
};
const baseSession = {
  id: "screen_auto_resume", generation: "generation_auto_resume",
  desktopId: "desktop_auto_resume", deviceId: "viewer_auto_resume",
  deviceName: "Synthetic viewer", createdAt: 10_000,
  state: "viewing" as const, controlAllowed: true, display,
};
const baseJoin: ScreenJoin = {
  session: baseSession,
  controlTicket: "c".repeat(43),
  mediaTicket: "m".repeat(43),
  expiresAt: 40_000,
  serverTime: 10_000,
};
const stamp = { sessionId: baseSession.id, generation: baseSession.generation };
const makeLease = (letter = "l") => ({
  id: letter.repeat(43),
  challenge: "h".repeat(43),
  expiresAt: Date.now() + 6_000,
  challengeExpiresAt: Date.now() + 3_000,
});

async function createRig(options: { rtc?: boolean; useDefaultInputActive?: boolean } = {}) {
  const posted: Record<string, unknown>[] = [];
  const states: ViewerState[] = [];
  let deliver!: (message: unknown) => void;
  const port: ScreenViewerPort = {
    postMessage: message => { posted.push(message); },
    start: receive => { deliver = receive; },
    close: () => {},
  };
  let attach!: () => void;
  const transport: ScreenViewerTransport = () => ({
    open: async (_network, handlers) => { attach = () => handlers.attach(port); },
    close: () => {},
  });

  const canvas = {
    width: 1280,
    height: 720,
    focus: vi.fn(),
    getContext: () => ({ drawImage: vi.fn() }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  } as unknown as HTMLCanvasElement & { focus: ReturnType<typeof vi.fn> };

  const otherElement = {};
  const docState = {
    visibilityState: "visible" as "visible" | "hidden",
    focused: true,
    activeElement: canvas as unknown,
  };
  vi.stubGlobal("document", {
    get visibilityState() { return docState.visibilityState; },
    get activeElement() { return docState.activeElement; },
    hasFocus: () => docState.focused,
  });

  let decoded!: (frame: unknown) => void;
  vi.stubGlobal("VideoDecoder", class {
    state = "unconfigured";
    constructor(init: { output: (frame: unknown) => void }) { decoded = init.output; }
    configure() { this.state = "configured"; }
    decode() {}
    close() { this.state = "closed"; }
  });
  vi.stubGlobal("EncodedVideoChunk", class { constructor(readonly init: unknown) {} });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(performance.now()); return 1; });

  // Optional RTC setup for screen_transport_fallback tests.
  const nonce = "u".repeat(43);
  const sdp = (dir: "recvonly" | "sendonly") => [
    "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", `a=${dir}`,
    `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`,
    "a=candidate:1 1 udp 1 127.0.0.1 5555 typ host",
  ].join("\n");
  let presented: VideoFrameRequestCallback | undefined;
  const video = {
    style: {}, srcObject: null, muted: false, playsInline: false, autoplay: false,
    play: async () => {}, remove: () => {},
    requestVideoFrameCallback: (cb: VideoFrameRequestCallback) => { presented = cb; return 1; },
    cancelVideoFrameCallback: () => { presented = undefined; },
  } as unknown as HTMLVideoElement;
  const dc = {
    label: SCREEN_RTC_INPUT_CHANNEL, readyState: "connecting", bufferedAmount: 0,
    onopen: undefined as (() => void) | undefined,
    onclose: undefined as (() => void) | undefined,
    onerror: undefined as (() => void) | undefined,
    send: vi.fn(),
    close: () => { dc.readyState = "closed"; },
  };
  const peers: Array<{ connectionState: string; onconnectionstatechange?: () => void }> = [];
  if (options.rtc) {
    class FakePeer {
      iceGatheringState = "complete"; connectionState = "connected"; localDescription?: RTCSessionDescriptionInit;
      onconnectionstatechange?: () => void;
      constructor() { peers.push(this); }
      addTransceiver = () => ({ setCodecPreferences: () => {} });
      createDataChannel = () => dc;
      createOffer = async () => ({ type: "offer", sdp: sdp("recvonly") });
      setLocalDescription = async (v: RTCSessionDescriptionInit) => { this.localDescription = v; };
      setRemoteDescription = async () => {};
      close = () => {};
      getStats = async () => new Map<string, Record<string, unknown>>([
        ["v", { type: "inbound-rtp", kind: "video", transportId: "t", codecId: "c", bytesReceived: 100, framesDropped: 0 }],
        ["t", { dtlsState: "connected", selectedCandidatePairId: "p" }],
        ["p", { localCandidateId: "l", remoteCandidateId: "r" }],
        ["l", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
        ["r", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
        ["c", { mimeType: "video/VP8" }],
      ]);
    }
    vi.stubGlobal("RTCPeerConnection", FakePeer);
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }] }) });
  }
  const rtcSignaling = options.rtc ? {
    request: async (req: Record<string, unknown>) => {
      if (req.type === "close") return { ok: true };
      if (req.type === "prepare") return { nonce, mode: req.mode };
      return { sdp: sdp("sendonly"), signature: "A".repeat(86) + "==" };
    },
    signOffer: async () => "A".repeat(86) + "==",
    verifyAnswer: () => true,
  } : undefined;

  const join: ScreenJoin = {
    ...baseJoin,
    serverTime: Date.now(),
    ...(options.rtc ? { rtc: true, rtcInput: true } : {}),
  };
  const viewer = new RemoteScreenViewer(
    join,
    canvas,
    state => states.push({ ...state }),
    {
      transport,
      serverTimeOffsetMs: 0,
      ...(options.useDefaultInputActive === false ? { inputActive: () => docState.focused && docState.activeElement === canvas && docState.visibilityState === "visible" } : {}),
      ...(options.rtc ? { rtcSignaling, videoElement: video } : {}),
    },
  );
  cleanups.push(() => viewer.dispose());
  await viewer.open({});
  attach();

  let tcpGen = 1;
  let tcpSeq = 0;
  let udpIndex = 0;

  const api = {
    viewer,
    posted,
    states,
    docState,
    canvas,
    otherElement,
    dc,
    openDc() {
      dc.readyState = "open";
      dc.onopen?.();
    },
    /** A genuine UDP transport failure (DTLS/ICE failed) on the active peer. */
    async failPeer() {
      const peer = peers.at(-1)!;
      peer.connectionState = "failed";
      peer.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(1);
    },
    deliver: (msg: unknown) => deliver(msg),
    controls: () => posted.filter(m => m.type === "control"),
    releases: () => posted.filter(m => m.type === "release"),
    tcpStream(gen: number) {
      tcpGen = gen;
      deliver({
        type: "stream", streamGeneration: gen, geometryRevision: 1,
        codec: "vp8", codecString: "vp8", width: 1280, height: 720,
        contentRect: { x: 0, y: 0, width: 1280, height: 720 },
      });
    },
    tcpFrame(freshMs = 2_000) {
      const seq = ++tcpSeq;
      deliver(writeScreenFrame({
        key: true, codec: "vp8", sequence: seq, geometryRevision: 1,
        streamGeneration: tcpGen, captureMs: Date.now(), width: 1280, height: 720,
      }, new Uint8Array([1, 2, 3])).buffer);
      decoded({ timestamp: seq, close() {} });
      deliver({
        type: "frame-ready", ...stamp, streamGeneration: tcpGen,
        frameSequence: seq, expiresAt: Date.now() + freshMs,
      });
      return seq;
    },
    udpFrame(gen: number, freshMs = 2_000) {
      const seq = SCREEN_RTC_SEQUENCE_START + udpIndex;
      const rtpTimestamp = 100 * ++udpIndex;
      deliver({ type: "rtc-frame", ...stamp, nonce, streamGeneration: gen, frameSequence: seq, rtpTimestamp, captureMs: Date.now() });
      presented?.(performance.now(), {
        rtpTimestamp, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0,
        presentedFrames: udpIndex, width: 1280, height: 720,
      } as VideoFrameCallbackMetadata);
      deliver({ type: "frame-ready", ...stamp, streamGeneration: gen, frameSequence: seq, expiresAt: Date.now() + freshMs });
      return seq;
    },
    grantTcpControl(gen: number, leaseLetter = "l") {
      deliver({ type: "state", session: { ...baseSession, state: "connecting" }, serverTime: Date.now(), streamGeneration: gen, controlPending: true });
      api.tcpStream(gen);
      api.tcpFrame();
      deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: gen, lease: makeLease(leaseLetter) });
    },
    grantUdpControl(gen: number, leaseLetter = "u") {
      deliver({ type: "state", session: { ...baseSession, state: "connecting" }, serverTime: Date.now(), streamGeneration: gen, controlPending: true });
      api.udpFrame(gen);
      deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: gen, lease: makeLease(leaseLetter) });
    },
    dropControl(reason?: string, extra: Partial<ScreenJoin["session"]> = {}, gen = tcpGen) {
      deliver({
        type: "state",
        session: { ...baseSession, state: "viewing", ...(reason !== undefined ? { reason } : {}), ...extra },
        serverTime: Date.now(),
        streamGeneration: gen,
      });
    },
  };

  deliver({ type: "state", session: baseSession, serverTime: Date.now(), streamGeneration: 1 });
  api.tcpStream(1);
  api.tcpFrame();
  return api;
}

async function startTcpControlling() {
  const rig = await createRig();
  rig.viewer.control();
  expect(rig.controls()).toHaveLength(1);
  rig.grantTcpControl(2, "a");
  expect(rig.viewer.state).toMatchObject({ controlling: true, pending: false, fresh: true });
  return rig;
}

describe("isAutoResumeEligibleReason (default-closed security allowlist)", () => {
  it("exports bounded recovery constants", () => {
    expect(SCREEN_AUTO_RESUME_WINDOW_MS).toBe(60_000);
    expect(SCREEN_AUTO_RESUME_BACKOFF_MS).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(SCREEN_AUTO_RESUME_MAX_ATTEMPTS).toBe(4);
    expect(SCREEN_AUTO_RESUME_STABLE_MS).toBe(60_000);
    expect(SCREEN_AUTO_RESUME_GLOBAL_MAX).toBe(5);
    expect(SCREEN_AUTO_RESUME_GLOBAL_WINDOW_MS).toBe(600_000);
  });

  it.each([
    "screen_frame_stale",
    "screen_frame_or_lease_expired",
    "screen_transport_fallback",
    "screen_lease_invalid",
    "screen_lease_expired",
    "screen_renew_expired",
    "screen_input_stale",
    "screen_stream_changed",
    "screen_decode_failed",
  ])("allows explicitly allowlisted transient reason: %s", reason => {
    expect(SCREEN_AUTO_RESUME_ALLOWLIST.has(reason)).toBe(true);
    expect(isAutoResumeEligibleReason(reason)).toBe(true);
  });

  it.each([
    undefined,
    null,
    "",
    "screen_control_stopped",
    "screen_local_takeover",
    "screen_takeover_unavailable",
    "screen_input_denied",
    "screen_permission_denied",
    "screen_accessibility_denied",
    "screen_permission_revoked",
    "screen_capture_denied",
    "screen_locked",
    "screen_session_locked",
    "screen_control_taken",
    "screen_control_busy",
    "screen_busy",
    "screen_desktop_busy",
    "screen_control_revoked",
    "screen_control_not_authorized",
    "screen_not_authorized",
    "screen_disabled",
    "screen_policy_changed",
    "screen_service_offline",
    "screen_service_stopped",
    "screen_service_unavailable",
    "screen_host_unavailable",
    "screen_host_offline",
    "screen_host_stopped",
    "screen_stopped",
    "screen_geometry_changed",
    "screen_control_timeout",
    "screen_unknown_future_code",
  ])("denies non-allowlisted reason by default: %s", reason => {
    expect(isAutoResumeEligibleReason(reason)).toBe(false);
  });
});

describe("RemoteScreenViewer bounded auto-resume on allowlisted transient drops", () => {
  it("auto-resumes after viewer stale-frame pause (screen_frame_stale) once a fresh frame arrives", async () => {
    const rig = await startTcpControlling();

    // Let frame freshness (2000 ms) + stale release grace (400 ms) elapse.
    await vi.advanceTimersByTimeAsync(2_500);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      fresh: false,
      reason: "screen_frame_stale",
      autoResuming: true,
      autoResumeExhausted: false,
    });
    expect(rig.controls()).toHaveLength(1);

    // Hub echoes viewing state from viewer's release command without a reason; auto-resume stays armed.
    rig.dropControl(undefined, {}, 2);
    expect(rig.viewer.state.autoResuming).toBe(true);

    // Still no fresh frame after 5 s -> no control request sent yet.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rig.controls()).toHaveLength(1);

    // Fresh frame arrives; continuous frames at 200 ms must not debounce the 1 s backoff.
    rig.tcpFrame();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(200);
      rig.tcpFrame();
    }
    expect(rig.controls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(rig.controls()).toHaveLength(2);
    expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });

    // Host grants the reclaimed lease.
    rig.grantTcpControl(3, "b");
    expect(rig.viewer.state).toMatchObject({
      controlling: true,
      pending: false,
      autoResuming: false,
      autoResumeExhausted: false,
      reason: undefined,
    });
  });

  it.each([
    "screen_frame_stale",
    "screen_frame_or_lease_expired",
    "screen_lease_invalid",
    "screen_lease_expired",
    "screen_renew_expired",
    "screen_input_stale",
    "screen_decode_failed",
  ])("auto-resumes after Host transient drop reason: %s", async reason => {
    const rig = await startTcpControlling();

    rig.dropControl(reason, {}, 2);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      reason,
      autoResuming: true,
      autoResumeExhausted: false,
    });
    expect(rig.controls()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(rig.controls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(rig.controls()).toHaveLength(2);

    rig.grantTcpControl(3, "b");
    expect(rig.viewer.state).toMatchObject({
      controlling: true,
      autoResuming: false,
      autoResumeExhausted: false,
      reason: undefined,
    });
  });

  it("auto-resumes after UDP-to-TCP fallback (screen_transport_fallback) during active UDP control with open DataChannel", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1);
    rig.openDc();
    rig.viewer.control();
    expect(rig.controls()).toHaveLength(1);
    rig.grantUdpControl(2, "u");
    expect(rig.viewer.state).toMatchObject({
      controlling: true,
      rtcVideoActive: true,
      inputTransport: "udp_datachannel",
    });

    // A genuine UDP transport failure triggers retire() -> onInputChannel(false) -> fallbackRtc().
    // (#789: a painted UDP peer is no longer retired on picture age alone.)
    const releasesBefore = rig.releases().length;
    rig.udpFrame(2, 5_000);
    await rig.failPeer();
    expect(rig.releases().length).toBe(releasesBefore + 1);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      fresh: false,
      rtcVideoActive: false,
      inputTransport: undefined,
      reason: "screen_transport_fallback",
      autoResuming: true,
      autoResumeExhausted: false,
    });
    expect(rig.controls()).toHaveLength(1);

    // Hub echoes viewing state from viewer's release without reason; auto-resume must remain armed.
    rig.dropControl(undefined, {}, 2);
    expect(rig.viewer.state.autoResuming).toBe(true);

    // Hub resets to TCP stream generation 3 and delivers a fresh TCP picture.
    rig.deliver({ type: "state", session: { ...baseSession, state: "connecting" }, serverTime: Date.now(), streamGeneration: 3 });
    rig.tcpStream(3);
    rig.tcpFrame();
    expect(rig.viewer.state.autoResuming).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
    rig.grantTcpControl(4, "t");
    expect(rig.viewer.state).toMatchObject({
      controlling: true,
      inputTransport: "tcp",
      autoResuming: false,
      autoResumeExhausted: false,
      reason: undefined,
    });
  });

  it("auto-resumes after standalone DataChannel close or closed-channel sendInput while UDP video stays live", async () => {
    for (const mode of ["onclose", "onerror", "send-closed"] as const) {
      const rig = await createRig({ rtc: true });
      await vi.advanceTimersByTimeAsync(250);
      rig.udpFrame(1);
      rig.openDc();
      rig.viewer.control();
      expect(rig.controls()).toHaveLength(1);
      rig.grantUdpControl(2, "u");
      expect(rig.viewer.state).toMatchObject({
        controlling: true,
        fresh: true,
        rtcVideoActive: true,
        inputTransport: "udp_datachannel",
      });

      const releasesBefore = rig.releases().length;
      if (mode === "onclose") {
        rig.dc.readyState = "closed";
        rig.dc.onclose?.();
      } else if (mode === "onerror") {
        rig.dc.readyState = "closed";
        rig.dc.onerror?.();
      } else {
        // DataChannel transitions to closed before onclose fires; sendInput() hits the closed fallback.
        rig.dc.readyState = "closed";
        expect(rig.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(false);
        // Subsequent onclose must not send a duplicate release.
        rig.dc.onclose?.();
      }

      expect(rig.releases().length).toBe(releasesBefore + 1);
      expect(rig.viewer.state).toMatchObject({
        controlling: false,
        fresh: true,
        rtcVideoActive: true,
        inputTransport: undefined,
        reason: "screen_transport_fallback",
        autoResuming: true,
        autoResumeExhausted: false,
      });

      // Target's screen_lease_invalid release arrives while auto-resume is armed; stays armed.
      rig.dropControl("screen_lease_invalid", {}, 2);
      expect(rig.viewer.state.autoResuming).toBe(true);

      await vi.advanceTimersByTimeAsync(999);
      expect(rig.controls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(rig.controls()).toHaveLength(2);
      expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });

      // Reclaimed lease runs over TCP input on the live UDP video stream.
      rig.grantUdpControl(3, "v");
      expect(rig.viewer.state).toMatchObject({
        controlling: true,
        rtcVideoActive: true,
        inputTransport: "tcp",
        autoResuming: false,
        autoResumeExhausted: false,
        reason: undefined,
      });
    }
  });

  it("preserves already-armed auto-resume when UDP screen_frame_stale precedes fallbackRtc() and TCP recovery", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1);
    rig.openDc();
    rig.viewer.control();
    rig.grantUdpControl(2, "u");
    expect(rig.viewer.state).toMatchObject({
      controlling: true,
      rtcVideoActive: true,
      inputTransport: "udp_datachannel",
    });

    // Realistic latency (500 ms capture/network delay -> 1500 ms remaining freshness):
    // pauseControl("screen_frame_stale") fires at +1900..2000 ms, before the UDP
    // transport itself is found failed and fallbackRtc() runs.
    rig.udpFrame(2, 1_500);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      fresh: false,
      rtcVideoActive: true,
      reason: "screen_frame_stale",
      autoResuming: true,
      autoResumeExhausted: false,
    });

    // The UDP transport then fails -> fallbackRtc(). (#789: a stale picture alone
    // no longer retires a painted UDP peer.)
    await rig.failPeer();
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      fresh: false,
      rtcVideoActive: false,
      reason: "screen_transport_fallback",
      autoResuming: true,
      autoResumeExhausted: false,
    });
    expect(rig.controls()).toHaveLength(1);

    // TCP stream recovers and delivers a fresh picture -> auto-resumes after 1 s backoff.
    rig.deliver({ type: "state", session: { ...baseSession, state: "connecting" }, serverTime: Date.now(), streamGeneration: 3 });
    rig.tcpStream(3);
    rig.tcpFrame();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
    rig.grantTcpControl(4, "t");
    expect(rig.viewer.state).toMatchObject({
      controlling: true,
      inputTransport: "tcp",
      autoResuming: false,
      autoResumeExhausted: false,
      reason: undefined,
    });
  });

  it("preserves already-armed auto-resume (without extending 60s window) when Hub screen_frame_or_lease_expired precedes TCP stream fallback", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1);
    rig.openDc();
    rig.viewer.control();
    rig.grantUdpControl(2, "u");
    expect(rig.viewer.state).toMatchObject({ controlling: true, rtcVideoActive: true, inputTransport: "udp_datachannel" });

    // Hub expires lease before UDP retires; viewer arms auto-resume (and schedules backoff on the current frame).
    rig.dropControl("screen_frame_or_lease_expired", {}, 2);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      rtcVideoActive: true,
      reason: "screen_frame_or_lease_expired",
      autoResuming: true,
      autoResumeExhausted: false,
    });

    // 300 ms later, replacement TCP stream arrives and calls rtc.fallback("media") -> fallbackRtc().
    await vi.advanceTimersByTimeAsync(300);
    rig.tcpStream(3);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      fresh: false,
      rtcVideoActive: false,
      reason: "screen_transport_fallback",
      autoResuming: true,
      autoResumeExhausted: false,
    });

    // Prior UDP backoff timer must have been cleared (no control request while TCP has no fresh frame).
    await vi.advanceTimersByTimeAsync(1_500);
    expect(rig.controls()).toHaveLength(1);

    // Fresh TCP frame arrives -> auto-resumes cleanly.
    rig.tcpFrame();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
    rig.grantTcpControl(4, "t");
    expect(rig.viewer.state).toMatchObject({ controlling: true, autoResuming: false, autoResumeExhausted: false });

    // Separate check: fallbackRtc() must NOT extend the original 60 s startedAt anchor.
    const rigWindow = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rigWindow.udpFrame(1);
    rigWindow.openDc();
    rigWindow.viewer.control();
    rigWindow.grantUdpControl(2, "u");
    rigWindow.dropControl("screen_frame_or_lease_expired", {}, 2);
    // Keep UDP alive (no fresh frames) until 20 s after initial loss, then trigger TCP fallback.
    rigWindow.deliver({ type: "state", session: { ...baseSession, state: "viewing" }, serverTime: Date.now(), streamGeneration: 3 });
    await vi.advanceTimersByTimeAsync(20_000);
    rigWindow.tcpStream(3);
    expect(rigWindow.viewer.state.autoResuming).toBe(true);
    // 39.75 s later (59.75 s from original loss): still within original 60 s window.
    await vi.advanceTimersByTimeAsync(39_750);
    expect(rigWindow.viewer.state).toMatchObject({ autoResuming: true, autoResumeExhausted: false });
    // 250 ms later (60 s from original loss, NOT 80 s): exhausted!
    await vi.advanceTimersByTimeAsync(250);
    expect(rigWindow.viewer.state).toMatchObject({ autoResuming: false, autoResumeExhausted: true });
  });

  it("never arms auto-resume when fallbackRtc() interrupts an ungranted first Start click", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1, 5_000);
    rig.openDc();
    rig.viewer.control();
    expect(rig.controls()).toHaveLength(1);
    expect(rig.viewer.state).toMatchObject({ controlling: false, pending: true });

    // The UDP transport fails before the first lease is ever granted.
    await rig.failPeer();
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      pending: false,
      rtcVideoActive: false,
      reason: "screen_transport_fallback",
    });
    expect(rig.viewer.state.autoResuming).toBeFalsy();

    rig.tcpStream(2);
    rig.tcpFrame();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rig.controls()).toHaveLength(1);
  });

  it("retries with bounded backoff (1s -> 2s -> 4s -> 8s) up to 4 attempts, then stops with exhausted status until user clicks Start", async () => {
    const rig = await startTcpControlling();

    rig.dropControl("screen_lease_expired", {}, 2);
    expect(rig.viewer.state).toMatchObject({ autoResuming: true, autoResumeExhausted: false });

    const expectedBackoffs = [1_000, 2_000, 4_000, 8_000];
    for (let i = 0; i < expectedBackoffs.length; i++) {
      const delay = expectedBackoffs[i]!;
      // Keep picture fresh during long backoff intervals (4 s, 8 s).
      let elapsed = 0;
      while (elapsed < delay - 1) {
        const step = Math.min(500, delay - 1 - elapsed);
        await vi.advanceTimersByTimeAsync(step);
        elapsed += step;
        rig.tcpFrame();
      }
      expect(rig.controls()).toHaveLength(1 + i);
      await vi.advanceTimersByTimeAsync(1);
      expect(rig.controls()).toHaveLength(2 + i);
      expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });

      // Host rejects each attempt with a transient reason.
      rig.tcpFrame();
      rig.dropControl("screen_lease_invalid", {}, 2);
    }

    // After 4 failed attempts, auto-resume stops cleanly with autoResumeExhausted: true.
    expect(rig.controls()).toHaveLength(5); // 1 initial manual + 4 auto-resume
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      pending: false,
      autoResuming: false,
      autoResumeExhausted: true,
    });

    // No 5th auto-resume attempt ever fires even with fresh frames for 30 s.
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      rig.tcpFrame();
    }
    expect(rig.controls()).toHaveLength(5);

    // Explicit user click clears exhausted status and acquires control normally.
    rig.viewer.control();
    expect(rig.controls()).toHaveLength(6);
    expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: false, autoResumeExhausted: false });
    rig.grantTcpControl(3, "m");
    expect(rig.viewer.state).toMatchObject({ controlling: true, autoResuming: false, autoResumeExhausted: false });
  });

  it("stops auto-resume after the 60s recovery window expires and never fires past 60s", async () => {
    const rig = await startTcpControlling();

    // Stale pause arms auto-resume without fresh frames.
    await vi.advanceTimersByTimeAsync(2_500);
    expect(rig.viewer.state).toMatchObject({ autoResuming: true, autoResumeExhausted: false });

    // Duplicate transient notification at 30 s must NOT extend the 60 s window.
    await vi.advanceTimersByTimeAsync(30_000);
    rig.dropControl("screen_frame_or_lease_expired", {}, 2);
    expect(rig.viewer.state.autoResuming).toBe(true);

    // Still inside 60 s at 59.5 s.
    await vi.advanceTimersByTimeAsync(29_500);
    expect(rig.viewer.state).toMatchObject({ autoResuming: true, autoResumeExhausted: false });

    // Cross the 60 s mark -> auto-resume stops with exhausted state.
    await vi.advanceTimersByTimeAsync(500);
    expect(rig.viewer.state).toMatchObject({ autoResuming: false, autoResumeExhausted: true });

    // A fresh frame arriving after 60 s must never trigger control.
    rig.tcpFrame();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig.controls()).toHaveLength(1);
  });

  it("does not fire an attempt whose backoff would cross the 60s window boundary", async () => {
    const rig = await startTcpControlling();

    await vi.advanceTimersByTimeAsync(2_500);
    expect(rig.viewer.state.autoResuming).toBe(true);

    // Fresh frame arrives at 59.5 s after loss: 1 s backoff would land at 60.5 s (> 60 s).
    await vi.advanceTimersByTimeAsync(59_500);
    rig.tcpFrame();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(rig.controls()).toHaveLength(1);
    expect(rig.viewer.state).toMatchObject({ autoResuming: false, autoResumeExhausted: true });
  });

  it("aborts an in-flight auto-resume request if the 60s window expires before Host grants a lease", async () => {
    const rig = await startTcpControlling();

    await vi.advanceTimersByTimeAsync(2_500);
    await vi.advanceTimersByTimeAsync(58_000);
    rig.tcpFrame();
    // Fires Attempt #1 at 59 s (within 60 s).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
    expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });

    // Host never responds before 60 s -> abort in-flight request with release.
    const releasesBefore = rig.releases().length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.releases().length).toBe(releasesBefore + 1);
    expect(rig.viewer.state).toMatchObject({ controlling: false, pending: false, autoResuming: false, autoResumeExhausted: true });

    // A late controlling state after 60 s is ignored.
    rig.deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: 3, lease: makeLease("z") });
    expect(rig.viewer.state.controlling).toBe(false);
  });

  it("enforces the exact 60s deadline on non-250ms-aligned in-flight attempts and rejects past-deadline leases in message(\"state\")", async () => {
    // Part A: exact deadline timer fires at 60 000 ms even when loss is offset from the 250 ms interval.
    const rigA = await startTcpControlling();
    await vi.advanceTimersByTimeAsync(100);
    // Stream generation bump clears picture so auto-resume waits until a fresh frame arrives.
    rigA.dropControl("screen_lease_expired", {}, 3);
    expect(rigA.viewer.state).toMatchObject({ autoResuming: true, fresh: false });

    await vi.advanceTimersByTimeAsync(58_500);
    rigA.tcpStream(3);
    rigA.tcpFrame();
    // Fires Attempt #1 at 59.5 s (500 ms before the non-aligned 60 s deadline, 650 ms before next 250 ms tick).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rigA.controls()).toHaveLength(2);
    expect(rigA.viewer.state).toMatchObject({ pending: true, autoResuming: true });

    const releasesBeforeA = rigA.releases().length;
    await vi.advanceTimersByTimeAsync(499);
    expect(rigA.releases().length).toBe(releasesBeforeA);
    expect(rigA.viewer.state).toMatchObject({ pending: true, autoResuming: true });

    // Exact 60.000 s boundary (150 ms before the next 250 ms setInterval tick): aborts immediately.
    await vi.advanceTimersByTimeAsync(1);
    expect(rigA.releases().length).toBe(releasesBeforeA + 1);
    expect(rigA.viewer.state).toMatchObject({ controlling: false, pending: false, autoResuming: false, autoResumeExhausted: true });

    // Late controlling state before the next 250 ms tick is ignored.
    rigA.deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: 4, lease: makeLease("z") });
    expect(rigA.viewer.state.controlling).toBe(false);

    // Part B: direct message("state") guard rejects an in-flight lease that arrives at/past 60 s before timers fire.
    const rigB = await startTcpControlling();
    await vi.advanceTimersByTimeAsync(100);
    rigB.dropControl("screen_lease_expired", {}, 3);
    await vi.advanceTimersByTimeAsync(58_500);
    rigB.tcpStream(3);
    rigB.tcpFrame();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rigB.controls()).toHaveLength(2);
    expect(rigB.viewer.state).toMatchObject({ pending: true, autoResuming: true });

    const releasesBeforeB = rigB.releases().length;
    const nowAtPastDeadline = performance.now() + 500;
    const perfSpy = vi.spyOn(performance, "now").mockReturnValue(nowAtPastDeadline);
    try {
      rigB.deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now() + 500, streamGeneration: 4, lease: makeLease("y") });
    } finally {
      perfSpy.mockRestore();
    }
    expect(rigB.viewer.state).toMatchObject({ state: "viewing", controlling: false, pending: false, autoResuming: false, autoResumeExhausted: true });
    expect(rigB.releases().length).toBe(releasesBeforeB + 1);

    // Advancing past the original deadline must not send a duplicate release.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rigB.releases().length).toBe(releasesBeforeB + 1);
  });
});

describe("RemoteScreenViewer auto-resume loop bounds and non-human stream resets", () => {
  /** Sends fresh frames until the next control request (or `limitMs`). */
  async function framesUntilControl(rig: Awaited<ReturnType<typeof createRig>>, before: number, limitMs = 20_000) {
    for (let elapsed = 0; elapsed < limitMs && rig.controls().length === before; elapsed += 250) {
      rig.tcpFrame();
      await vi.advanceTimersByTimeAsync(250);
    }
    return rig.controls().length > before;
  }

  it("gives up when every reclaim is dropped again at once (no reset of attempts or window on reclaim)", async () => {
    const rig = await startTcpControlling();
    const start = performance.now();
    let gen = 3;
    rig.dropControl("screen_lease_expired", {}, 2);
    // Reclaim -> immediate drop, as long as the viewer keeps asking.
    for (let loop = 0; loop < 11 && !rig.viewer.state.autoResumeExhausted; loop++) {
      if (!await framesUntilControl(rig, rig.controls().length)) break;
      rig.grantTcpControl(gen, String.fromCharCode(98 + loop));
      expect(rig.viewer.state.controlling).toBe(true);
      rig.dropControl("screen_lease_expired", {}, gen++);
    }
    expect(rig.viewer.state).toMatchObject({ controlling: false, pending: false, autoResuming: false, autoResumeExhausted: true });
    const automatic = rig.controls().length - 1;
    expect(automatic).toBe(SCREEN_AUTO_RESUME_MAX_ATTEMPTS);
    // Backoff kept growing across reclaims: 1 + 2 + 4 + 8 s, never 11 requests in 11 s.
    expect(performance.now() - start).toBeGreaterThanOrEqual(15_000);

    // No further automatic request even with fresh pictures for two minutes.
    for (let i = 0; i < 120; i++) { await vi.advanceTimersByTimeAsync(1_000); rig.tcpFrame(); }
    expect(rig.controls()).toHaveLength(1 + automatic);
  });

  it("starts a new episode only after a reclaimed lease was held 60 s, and caps automatic requests at 5 per 10 minutes", async () => {
    const rig = await startTcpControlling();
    let gen = 3;
    for (let cycle = 0; cycle < SCREEN_AUTO_RESUME_GLOBAL_MAX; cycle++) {
      rig.dropControl("screen_lease_expired", {}, gen - 1);
      expect(rig.viewer.state.autoResuming).toBe(true);
      const before = rig.controls().length;
      const lostAt = performance.now();
      expect(await framesUntilControl(rig, before)).toBe(true);
      // A fresh episode each time: the first backoff step (1 s), not a carried-over longer one.
      expect(performance.now() - lostAt).toBeLessThan(SCREEN_AUTO_RESUME_BACKOFF_MS[1]);
      rig.grantTcpControl(gen++, String.fromCharCode(98 + cycle));
      expect(rig.viewer.state.controlling).toBe(true);
      // Hold the reclaimed lease past the stability period.
      for (let held = 0; held <= SCREEN_AUTO_RESUME_STABLE_MS; held += 500) {
        await vi.advanceTimersByTimeAsync(500);
        rig.tcpFrame();
      }
      expect(rig.viewer.state.controlling).toBe(true);
    }
    // Five automatic requests in about five minutes: the next loss gives up at once, visibly.
    rig.dropControl("screen_lease_expired", {}, gen - 1);
    expect(rig.viewer.state).toMatchObject({ controlling: false, autoResuming: false, autoResumeExhausted: true });
    const total = rig.controls().length;
    for (let i = 0; i < 30; i++) { await vi.advanceTimersByTimeAsync(1_000); rig.tcpFrame(); }
    expect(rig.controls()).toHaveLength(total);
  });

  it("auto-resumes when the Host resets the stream under a held lease without a reason, but not after our own Stop", async () => {
    const rig = await startTcpControlling();
    // Host stream reset: lease gone, no reason, next generation.
    rig.deliver({ type: "state", session: { ...baseSession, state: "connecting" }, serverTime: Date.now(), streamGeneration: 3 });
    expect(rig.viewer.state).toMatchObject({ controlling: false, autoResuming: true, autoResumeExhausted: false });
    rig.tcpStream(3);
    expect(await framesUntilControl(rig, 1)).toBe(true);
    expect(rig.controls()).toHaveLength(2);
    rig.grantTcpControl(4, "b");
    expect(rig.viewer.state).toMatchObject({ controlling: true, autoResuming: false });

    // Our own Stop, then the Host's echo without a reason: never armed.
    rig.viewer.release();
    rig.dropControl(undefined, {}, 4);
    expect(rig.viewer.state).toMatchObject({ controlling: false, autoResuming: false, autoResumeExhausted: false });
    for (let i = 0; i < 10; i++) { await vi.advanceTimersByTimeAsync(1_000); rig.tcpFrame(); }
    expect(rig.controls()).toHaveLength(2);
  });
});

describe("RemoteScreenViewer blocked reasons and cancellation (NEVER auto-resume)", () => {
  it("never auto-resumes after manual stop (release)", async () => {
    const rig = await startTcpControlling();

    rig.viewer.release();
    expect(rig.viewer.state).toMatchObject({ controlling: false, autoResuming: false, autoResumeExhausted: false });

    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      rig.tcpFrame();
    }
    expect(rig.controls()).toHaveLength(1);
  });

  it("allows immediate cancellation of auto-resume via release() both during wait and in-flight", async () => {
    // Case 1: cancel during backoff wait
    const rig1 = await startTcpControlling();
    rig1.dropControl("screen_lease_expired", {}, 2);
    expect(rig1.viewer.state.autoResuming).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    rig1.viewer.release();
    expect(rig1.viewer.state).toMatchObject({ autoResuming: false, autoResumeExhausted: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig1.controls()).toHaveLength(1);

    // Case 2: cancel while Attempt #1 is in flight
    const rig2 = await startTcpControlling();
    rig2.dropControl("screen_lease_expired", {}, 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig2.controls()).toHaveLength(2);
    expect(rig2.viewer.state).toMatchObject({ pending: true, autoResuming: true });
    rig2.viewer.release();
    expect(rig2.viewer.state).toMatchObject({ pending: false, autoResuming: false, autoResumeExhausted: false });
    rig2.deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: 3, lease: makeLease("z") });
    expect(rig2.viewer.state.controlling).toBe(false);
  });

  it.each([
    "screen_local_takeover",
    "screen_takeover_unavailable",
    "screen_input_denied",
    "screen_permission_denied",
    "screen_accessibility_denied",
    "screen_permission_revoked",
    "screen_locked",
    "screen_session_locked",
    "screen_service_offline",
    "screen_host_unavailable",
    "screen_control_taken",
    "screen_control_busy",
    "screen_busy",
    "screen_control_revoked",
    "screen_control_not_authorized",
    "screen_control_timeout",
    "screen_control_stopped",
    "screen_unknown_future_code",
  ])("never auto-resumes after blocked reason: %s", async reason => {
    const rig = await startTcpControlling();
    const controlAllowed = reason !== "screen_control_revoked" && reason !== "screen_control_not_authorized" && reason !== "screen_permission_revoked";

    rig.dropControl(reason, { controlAllowed }, 2);
    expect(rig.viewer.state.controlling).toBe(false);
    expect(rig.viewer.state.autoResuming).toBeFalsy();
    expect(rig.viewer.state.autoResumeExhausted).toBeFalsy();
    expect(rig.viewer.state.reason).toBe(reason);

    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      rig.tcpFrame();
    }
    expect(rig.controls()).toHaveLength(1);
  });

  it("cancels an armed auto-resume immediately when a blocked reason or control-refused arrives", async () => {
    // Blocked reason while waiting for fresh frame after screen_frame_stale
    const rig1 = await startTcpControlling();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(rig1.viewer.state.autoResuming).toBe(true);
    rig1.dropControl("screen_input_denied", {}, 2);
    expect(rig1.viewer.state).toMatchObject({ autoResuming: false, autoResumeExhausted: false, reason: "screen_input_denied" });
    rig1.tcpFrame();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rig1.controls()).toHaveLength(1);

    // Blocked reason rejecting an in-flight auto-resume attempt
    const rig2 = await startTcpControlling();
    rig2.dropControl("screen_lease_expired", {}, 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig2.controls()).toHaveLength(2);
    rig2.dropControl("screen_control_busy", {}, 2);
    expect(rig2.viewer.state).toMatchObject({ autoResuming: false, autoResumeExhausted: false, reason: "screen_control_busy" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig2.controls()).toHaveLength(2);

    // Electron main focus gate sends control-refused during in-flight auto-resume attempt
    const rig3 = await startTcpControlling();
    rig3.dropControl("screen_lease_expired", {}, 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig3.controls()).toHaveLength(2);
    rig3.deliver({ type: "control-refused" });
    expect(rig3.viewer.state).toMatchObject({ pending: false, autoResuming: false, autoResumeExhausted: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig3.controls()).toHaveLength(2);
  });

  // An unfocused OS window whose canvas keeps its focus slot is a #777 focus
  // pause, not a cancel: see "merged rules with focus pause and last auto-stop cause".
  it.each(["hidden_document", "canvas_blurred", "panel_hidden", "native_hidden", "panel_closed"] as const)(
    "never auto-resumes when panel is %s at loss time or before firing",
    async mode => {
      // Part A: condition already false when loss occurs
      const rigA = await startTcpControlling();
      if (mode === "hidden_document") rigA.docState.visibilityState = "hidden";
      if (mode === "canvas_blurred") rigA.docState.activeElement = rigA.otherElement;
      if (mode === "panel_hidden") rigA.viewer.visibility(false);
      if (mode === "native_hidden") rigA.deliver({ type: "native-visibility", visible: false });
      if (mode === "panel_closed") rigA.viewer.dispose();

      if (mode !== "panel_closed") {
        rigA.dropControl("screen_lease_expired", {}, 2);
        expect(rigA.viewer.state.autoResuming).toBeFalsy();
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(rigA.controls()).toHaveLength(1);

      // Part B: condition turns false while waiting in backoff -> cancels permanently even if restored later
      const rigB = await startTcpControlling();
      rigB.dropControl("screen_lease_expired", {}, 2);
      expect(rigB.viewer.state.autoResuming).toBe(true);
      await vi.advanceTimersByTimeAsync(250);

      if (mode === "hidden_document") rigB.docState.visibilityState = "hidden";
      if (mode === "canvas_blurred") rigB.docState.activeElement = rigB.otherElement;
      if (mode === "panel_hidden") rigB.viewer.visibility(false);
      if (mode === "native_hidden") rigB.deliver({ type: "native-visibility", visible: false });
      if (mode === "panel_closed") rigB.viewer.dispose();

      if (mode === "panel_closed") {
        expect(vi.getTimerCount()).toBe(0);
        return;
      }

      await vi.advanceTimersByTimeAsync(250);
      expect(rigB.viewer.state.autoResuming).toBe(false);
      expect(rigB.viewer.state.autoResumeExhausted).toBe(false);

      // Restoring visibility/focus afterward MUST NOT retroactively revive auto-resume.
      rigB.docState.visibilityState = "visible";
      rigB.docState.focused = true;
      rigB.docState.activeElement = rigB.canvas;
      if (mode === "panel_hidden") { rigB.viewer.visibility(true); rigB.tcpStream(3); }
      if (mode === "native_hidden") { rigB.deliver({ type: "native-visibility", visible: true }); rigB.tcpStream(3); }
      rigB.tcpFrame();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rigB.controls()).toHaveLength(1);
    },
  );

  it("aborts an in-flight auto-resume attempt if the canvas loses focus before the Host grants the lease", async () => {
    const rig = await startTcpControlling();
    rig.dropControl("screen_lease_expired", {}, 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
    expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });

    const releasesBefore = rig.releases().length;
    rig.docState.activeElement = rig.otherElement;
    await vi.advanceTimersByTimeAsync(250);
    expect(rig.releases().length).toBe(releasesBefore + 1);
    expect(rig.viewer.state).toMatchObject({ pending: false, autoResuming: false, autoResumeExhausted: false });

    // Even if Host's lease arrives on the wire after blur, viewer rejects it.
    rig.deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: 3, lease: makeLease("z") });
    expect(rig.viewer.state.controlling).toBe(false);
  });

  it.each(["canvas_blurred", "hidden_document"] as const)(
    "rejects an in-flight auto-resume controlling lease and sends release when %s happens immediately before delivery without advancing timers",
    async mode => {
      const rig = await startTcpControlling();
      rig.dropControl("screen_lease_expired", {}, 2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(rig.controls()).toHaveLength(2);
      expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });

      const releasesBefore = rig.releases().length;
      if (mode === "canvas_blurred") rig.docState.activeElement = rig.otherElement;
      if (mode === "hidden_document") rig.docState.visibilityState = "hidden";

      // Deliver Host's controlling state synchronously BEFORE any 250 ms timer tick runs.
      rig.deliver({
        type: "state",
        session: { ...baseSession, state: "controlling" },
        serverTime: Date.now(),
        streamGeneration: 3,
        lease: makeLease("z"),
      });

      expect(rig.viewer.state).toMatchObject({
        state: "viewing",
        controlling: false,
        pending: false,
        autoResuming: false,
        autoResumeExhausted: false,
      });
      expect(rig.releases().length).toBe(releasesBefore + 1);

      // Advancing timers must neither re-arm auto-resume nor emit duplicate releases.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(rig.controls()).toHaveLength(2);
      expect(rig.releases().length).toBe(releasesBefore + 1);
    },
  );

  it("never auto-resumes on standalone DataChannel close after leaving the picture", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1);
    rig.openDc();
    rig.viewer.control();
    rig.grantUdpControl(2, "u");
    expect(rig.viewer.state).toMatchObject({ controlling: true, inputTransport: "udp_datachannel" });

    const releasesBefore = rig.releases().length;
    rig.docState.activeElement = rig.otherElement;
    rig.dc.readyState = "closed";
    rig.dc.onclose?.();

    expect(rig.releases().length).toBe(releasesBefore + 1);
    expect(rig.viewer.state).toMatchObject({ controlling: false, autoResuming: false, autoResumeExhausted: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rig.controls()).toHaveLength(1);
  });

  it("never auto-resumes when the session closes (including screen_local_takeover or screen_locked close)", async () => {
    for (const reason of ["screen_local_takeover", "screen_locked", "screen_frame_stale"]) {
      const rig = await startTcpControlling();
      rig.deliver({
        type: "state",
        session: { ...baseSession, state: "closed", reason },
        serverTime: Date.now(),
        streamGeneration: 2,
      });
      expect(rig.viewer.state).toMatchObject({ state: "closed", controlling: false, autoResuming: false, autoResumeExhausted: false, reason });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rig.controls()).toHaveLength(1);
    }
  });
});

describe("auto-resume status translations (zh / en / ja)", () => {
  it("has non-empty English and Japanese translations for both auto-resume status strings", () => {
    const en = enCatalog as Record<string, string>;
    const ja = jaCatalog as Record<string, string>;
    for (const key of ["正在自动恢复控制…", "自动恢复控制已停止，请点击开始控制重试。"]) {
      expect(en[key]?.trim(), `en:${key}`).toBeTruthy();
      expect(ja[key]?.trim(), `ja:${key}`).toBeTruthy();
    }
  });
});

// The three rules agreed when #786 met #777 (focus pause) and #782 (last
// auto-stop cause): (1) DataChannel loss records the cause AND goes through
// bounded auto-resume; (2) a loss during a focus pause may still auto-resume;
// (3) a focus pause is not a manual Stop: it never cancels an in-flight
// reclaim, only an explicit Stop (release), dispose or close does.
describe("merged rules with #777 focus pause and #782 last auto-stop cause", () => {
  /** What the panel does on window blur: the OS window loses focus while the
   * canvas keeps its focus slot, then the viewer pauses input. */
  async function blurWindow(rig: Awaited<ReturnType<typeof createRig>>) {
    rig.docState.focused = false;
    rig.viewer.pauseInput();
    await vi.advanceTimersByTimeAsync(250);
  }

  it("rule 1: a DataChannel loss records the last auto-stop cause and auto-resumes", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1);
    rig.openDc();
    rig.viewer.control();
    rig.grantUdpControl(2, "u");
    expect(rig.viewer.state).toMatchObject({ controlling: true, inputTransport: "udp_datachannel" });
    expect(rig.viewer.state.lastAutoRelease).toBeUndefined();

    const releasesBefore = rig.releases().length;
    rig.dc.readyState = "closed";
    rig.dc.onclose?.();

    expect(rig.releases().length).toBe(releasesBefore + 1);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      reason: "screen_transport_fallback",
      autoResuming: true,
      lastAutoRelease: { reason: "screen_transport_fallback" },
    });
    expect(rig.viewer.state.lastAutoRelease?.time).toMatch(/^\d\d:\d\d:\d\d$/);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
    rig.grantUdpControl(3, "v");
    expect(rig.viewer.state).toMatchObject({ controlling: true, autoResuming: false, reason: undefined });
    // The notice of the last automatic stop stays after the reclaim.
    expect(rig.viewer.state.lastAutoRelease?.reason).toBe("screen_transport_fallback");
  });

  it("rule 1: the DataChannel loss cause is recorded even when auto-resume cannot arm", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1);
    rig.openDc();
    rig.viewer.control();
    rig.grantUdpControl(2, "u");

    rig.docState.activeElement = rig.otherElement;
    rig.dc.readyState = "closed";
    rig.dc.onclose?.();

    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      autoResuming: false,
      lastAutoRelease: { reason: "screen_transport_fallback" },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rig.controls()).toHaveLength(1);
  });

  it("rule 1: a DataChannel found closed while a focus pause lifts held keys still records the cause and auto-resumes", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1);
    rig.openDc();
    rig.viewer.control();
    rig.grantUdpControl(2, "u");
    expect(rig.viewer.state).toMatchObject({ controlling: true, inputTransport: "udp_datachannel" });
    expect(rig.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(true);
    expect(rig.viewer.input({ kind: "key", code: "KeyB", down: true })).toBe(true);

    // The channel is already closed, but its close event has not fired yet,
    // when the window blurs and the pause lifts the held keys over it.
    const releasesBefore = rig.releases().length;
    rig.dc.readyState = "closed";
    await blurWindow(rig);

    // The loss is settled once (not escalated to a Stop by the failed lift).
    expect(rig.releases().length).toBe(releasesBefore + 1);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      reason: "screen_transport_fallback",
      autoResuming: true,
      lastAutoRelease: { reason: "screen_transport_fallback" },
    });

    rig.docState.focused = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
  });

  it("rule 2: a lease lost during a focus pause arms auto-resume and reclaims once focus returns", async () => {
    const rig = await startTcpControlling();
    await blurWindow(rig);
    expect(rig.viewer.state).toMatchObject({ controlling: true, inputPaused: true });

    rig.dropControl("screen_lease_expired", {}, 2);
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      inputPaused: false,
      autoResuming: true,
      autoResumeExhausted: false,
      lastAutoRelease: { reason: "screen_lease_expired" },
    });

    // The App refuses `control` from an unfocused window, so the due attempt
    // waits instead of being spent; frames keep the picture fresh meanwhile.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      rig.tcpFrame();
    }
    expect(rig.controls()).toHaveLength(1);
    expect(rig.viewer.state).toMatchObject({ autoResuming: true, pending: false });

    rig.docState.focused = true;
    await vi.advanceTimersByTimeAsync(250);
    expect(rig.controls()).toHaveLength(2);
    expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });
    rig.deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: 3, lease: makeLease("z") });
    expect(rig.viewer.state).toMatchObject({ controlling: true, autoResuming: false, autoResumeExhausted: false });
  });

  it("rule 2: a DataChannel loss during a focus pause records the cause and waits for focus to reclaim", async () => {
    const rig = await createRig({ rtc: true });
    await vi.advanceTimersByTimeAsync(250);
    rig.udpFrame(1);
    rig.openDc();
    rig.viewer.control();
    rig.grantUdpControl(2, "u");
    await blurWindow(rig);
    expect(rig.viewer.state).toMatchObject({ controlling: true, inputPaused: true, inputTransport: "udp_datachannel" });

    rig.dc.readyState = "closed";
    rig.dc.onclose?.();
    expect(rig.viewer.state).toMatchObject({
      controlling: false,
      autoResuming: true,
      lastAutoRelease: { reason: "screen_transport_fallback" },
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(1);
    expect(rig.viewer.state.autoResuming).toBe(true);

    rig.docState.focused = true;
    await vi.advanceTimersByTimeAsync(250);
    expect(rig.controls()).toHaveLength(2);
    rig.grantUdpControl(3, "v");
    expect(rig.viewer.state).toMatchObject({ controlling: true, autoResuming: false });
  });

  it("rule 2: a window blur while waiting in backoff keeps the episode, and the 60 s window still bounds it", async () => {
    const rig = await startTcpControlling();
    rig.dropControl("screen_lease_expired", {}, 2);
    expect(rig.viewer.state.autoResuming).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    await blurWindow(rig);
    expect(rig.viewer.state).toMatchObject({ autoResuming: true, autoResumeExhausted: false });

    for (let i = 0; i < 61; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      rig.tcpFrame();
    }
    expect(rig.controls()).toHaveLength(1);
    expect(rig.viewer.state).toMatchObject({ autoResuming: false, autoResumeExhausted: true });

    // Coming back after the window has run out sends nothing on its own.
    rig.docState.focused = true;
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      rig.tcpFrame();
    }
    expect(rig.controls()).toHaveLength(1);
  });

  it("rule 3: pauseInput on window blur keeps an in-flight reclaim; its lease is accepted with input paused", async () => {
    const rig = await startTcpControlling();
    rig.dropControl("screen_lease_expired", {}, 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
    expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });

    const releasesBefore = rig.releases().length;
    await blurWindow(rig);
    expect(rig.releases().length).toBe(releasesBefore);
    expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true, autoResumeExhausted: false });

    rig.deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: 3, lease: makeLease("z") });
    expect(rig.viewer.state).toMatchObject({ controlling: true, pending: false, autoResuming: false });
    // The reclaimed lease enters the same focus pause as any held lease.
    await vi.advanceTimersByTimeAsync(250);
    expect(rig.viewer.state).toMatchObject({ controlling: true, inputPaused: true });
    expect(rig.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(false);
    expect(rig.releases().length).toBe(releasesBefore);

    rig.docState.focused = true;
    expect(rig.viewer.resumeInput()).toBe(true);
    expect(rig.viewer.state).toMatchObject({ controlling: true, inputPaused: false });
  });

  it("rule 3: an explicit Stop still cancels an in-flight reclaim that survived a focus pause", async () => {
    const rig = await startTcpControlling();
    rig.dropControl("screen_lease_expired", {}, 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.controls()).toHaveLength(2);
    await blurWindow(rig);
    expect(rig.viewer.state).toMatchObject({ pending: true, autoResuming: true });

    const releasesBefore = rig.releases().length;
    rig.viewer.release();
    expect(rig.releases().length).toBe(releasesBefore + 1);
    expect(rig.viewer.state).toMatchObject({ pending: false, autoResuming: false, autoResumeExhausted: false });
    rig.deliver({ type: "state", session: { ...baseSession, state: "controlling" }, serverTime: Date.now(), streamGeneration: 3, lease: makeLease("z") });
    expect(rig.viewer.state.controlling).toBe(false);

    rig.docState.focused = true;
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      rig.tcpFrame();
    }
    expect(rig.controls()).toHaveLength(2);
  });

  it("rule 3: a manual Start still pending on window blur is released as before (#777)", async () => {
    const rig = await createRig();
    rig.viewer.control();
    expect(rig.controls()).toHaveLength(1);
    expect(rig.viewer.state.pending).toBe(true);
    const releasesBefore = rig.releases().length;
    await blurWindow(rig);
    expect(rig.releases().length).toBe(releasesBefore + 1);
    expect(rig.viewer.state).toMatchObject({ pending: false, controlling: false, autoResuming: false });
  });
});
