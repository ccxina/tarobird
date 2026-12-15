import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScreenInputEvent, ScreenJoin } from "../../src/client-protocol/remote-screen.js";
import { SCREEN_RTC_INPUT_CHANNEL, SCREEN_RTC_SEQUENCE_START } from "../../src/client-protocol/screen-rtc.js";
import { writeScreenFrame } from "../../src/client-protocol/screen-wire.js";
import { RemoteScreenViewer, screenCanvasFocused, screenCanvasRenewActive, type ViewerState } from "../src/remote-screen-viewer.js";
import type { ScreenViewerPort, ScreenViewerTransport } from "../src/screen-viewer-transport.js";

// Synthetic transport/decoder doubles only: verifies the desktop dual-monitor
// focus-pause contract (#766) without touching OS input or real displays.
const display = { id: "display", nativeId: "1", name: "Display", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const };
const session = {
  id: "screen_focus_pause", desktopId: "desktop_focus_pause", deviceId: "viewer_focus_pause",
  deviceName: "Desktop Viewer", generation: "generation_focus_pause", display,
  controlAllowed: true, state: "viewing" as const, createdAt: 1000,
};
const baseJoin: ScreenJoin = {
  session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 31_000, serverTime: 1000,
};
const stamp = { sessionId: session.id, generation: session.generation };

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
});

afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function installDocument(canvas: unknown) {
  const doc = {
    focused: true,
    activeElement: canvas as unknown,
    visibilityState: "visible" as "visible" | "hidden",
  };
  vi.stubGlobal("document", {
    hasFocus: () => doc.focused,
    get activeElement() { return doc.activeElement; },
    get visibilityState() { return doc.visibilityState; },
  });
  return doc;
}

function fakeTransport() {
  const posted: Record<string, unknown>[] = [];
  let attach!: (port: ScreenViewerPort) => void;
  let deliver!: (message: unknown) => void;
  const port: ScreenViewerPort = {
    postMessage: message => { posted.push(message); },
    start: receive => { deliver = receive; },
    close: () => {},
  };
  const transport: ScreenViewerTransport = () => ({
    open: async (_network, handlers) => { attach = handlers.attach; },
    close: () => {},
  });
  return { transport, posted, attach: () => attach(port), deliver: (message: unknown) => deliver(message) };
}

function installDecoderGlobals() {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal("EncodedVideoChunk", class { timestamp: number; constructor(init: { timestamp: number }) { this.timestamp = init.timestamp; } });
  vi.stubGlobal("VideoDecoder", class {
    state = "unconfigured";
    constructor(private callbacks: { output: (frame: unknown) => void }) {}
    configure() { this.state = "configured"; }
    close() { this.state = "closed"; }
    decode(chunk: { timestamp: number }) { this.callbacks.output({ timestamp: chunk.timestamp, close() {} }); }
  });
}

async function setupTcpControlling() {
  installDecoderGlobals();
  const canvas = {
    width: 1280, height: 720, focus: vi.fn(),
    getContext: () => ({ drawImage: vi.fn() }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  } as unknown as HTMLCanvasElement;
  const doc = installDocument(canvas);
  const f = fakeTransport();
  const states: ViewerState[] = [];
  const viewer = new RemoteScreenViewer(baseJoin, canvas, state => states.push({ ...state }), {
    transport: f.transport,
    serverTimeOffsetMs: 0,
  });
  cleanups.push(() => viewer.dispose());
  await viewer.open({});
  f.attach();

  const stream = (gen: number) => ({
    type: "stream", streamGeneration: gen, geometryRevision: 1,
    codec: "vp8", codecString: "vp8", width: 1280, height: 720,
    contentRect: { x: 0, y: 0, width: 1280, height: 720 },
  });
  const frame = (gen: number, seq: number) => writeScreenFrame(
    { key: true, codec: "vp8", sequence: seq, geometryRevision: 1, streamGeneration: gen, captureMs: Date.now(), width: 1280, height: 720 },
    new Uint8Array([1, 2, 3]),
  ).buffer;
  const frameReady = (gen: number, seq: number) => ({
    type: "frame-ready", ...stamp, streamGeneration: gen, frameSequence: seq, expiresAt: Date.now() + 2000,
  });

  f.deliver({ type: "state", session, serverTime: Date.now() });
  f.deliver(stream(1));
  f.deliver(frame(1, 1));
  f.deliver(frameReady(1, 1));

  viewer.control();
  f.deliver(stream(2));
  f.deliver(frame(2, 2));
  f.deliver(frameReady(2, 2));
  const leaseId = "l".repeat(43);
  const leaseState = (challenge: string) => ({
    type: "state",
    session: { ...session, state: "controlling" },
    streamGeneration: 2,
    serverTime: Date.now(),
    lease: { id: leaseId, expiresAt: Date.now() + 6000, challenge, challengeExpiresAt: Date.now() + 3000 },
  });
  f.deliver(leaseState("c".repeat(43)));
  expect(viewer.state).toMatchObject({ controlling: true, fresh: true, inputPaused: false });

  return { f, viewer, canvas, doc, states, leaseId, frameReady, leaseState };
}

it("distinguishes desktop input focus from lease-renewal visibility", () => {
  const canvas = {} as HTMLCanvasElement;
  const chatInput = {} as HTMLElement;
  const doc = installDocument(canvas);

  expect(screenCanvasFocused(canvas)).toBe(true);
  expect(screenCanvasRenewActive(canvas)).toBe(true);

  // Window blurs (other monitor): input pauses, renewal stays active while visible.
  doc.focused = false;
  expect(screenCanvasFocused(canvas)).toBe(false);
  expect(screenCanvasRenewActive(canvas)).toBe(true);

  // Same-window focus moves to chat input: both input and renewal stop.
  doc.focused = true;
  doc.activeElement = chatInput;
  expect(screenCanvasFocused(canvas)).toBe(false);
  expect(screenCanvasRenewActive(canvas)).toBe(false);

  // Window hidden/minimized: both input and renewal stop.
  doc.activeElement = canvas;
  doc.visibilityState = "hidden";
  expect(screenCanvasFocused(canvas)).toBe(false);
  expect(screenCanvasRenewActive(canvas)).toBe(false);
});

it("window blur lifts held keys and buttons, blocks input, keeps renewing lease for 30s, and resumes on the same lease", async () => {
  const { f, viewer, doc, leaseId, frameReady, leaseState } = await setupTcpControlling();

  // Hold modifier + key + mouse button, plus queue a coalesced move and wheel.
  expect(viewer.input({ kind: "key", code: "ShiftLeft", down: true })).toBe(true);
  expect(viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(true);
  expect(viewer.input({ kind: "button", x: 0.3, y: 0.4, button: 0, down: true, clicks: 1 })).toBe(true);
  expect(viewer.input({ kind: "move", x: 0.35, y: 0.45 })).toBe(true);
  expect(viewer.input({ kind: "move", x: 0.4, y: 0.5 })).toBe(true); // queued behind 32ms pacing
  viewer.wheel({ kind: "wheel", x: 0.4, y: 0.5, dx: 0, dy: 20 });
  viewer.wheel({ kind: "wheel", x: 0.4, y: 0.5, dx: 0, dy: 30 }); // queued behind 34ms coalescing

  const inputsBeforeBlur = f.posted.filter(m => m.type === "input").length;

  // User clicks another monitor -> window loses OS focus while remaining visible.
  doc.focused = false;
  viewer.pauseInput();

  // Held inputs lifted immediately (non-modifier key before modifier key, then button), with zero release.
  const lifted = f.posted.filter(m => m.type === "input").slice(inputsBeforeBlur);
  expect(lifted.map(m => m.event)).toEqual([
    { kind: "key", code: "KeyA", down: false },
    { kind: "key", code: "ShiftLeft", down: false },
    { kind: "button", x: 0.35, y: 0.45, button: 0, down: false, clicks: 1 },
  ]);
  expect(viewer.state).toMatchObject({ controlling: true, inputPaused: true });
  expect(f.posted.filter(m => m.type === "release")).toEqual([]);
  expect(f.posted.filter(m => m.type === "input-focus").at(-1)).toMatchObject({ enabled: false });

  // Advance past move/wheel timers: queued ephemeral events were cancelled and never fire.
  await vi.advanceTimersByTimeAsync(100);
  expect(f.posted.filter(m => m.type === "input")).toHaveLength(inputsBeforeBlur + 3);

  // Stay unfocused for 30 seconds while typing/moving elsewhere: no input passes, lease keeps renewing.
  let seq = 2;
  let renewCount = 0;
  for (let sec = 0; sec < 30; sec++) {
    expect(viewer.input({ kind: "key", code: "KeyZ", down: true })).toBe(false);
    expect(viewer.input({ kind: "button", x: 0.5, y: 0.5, button: 0, down: true, clicks: 1 })).toBe(false);
    expect(viewer.pointerMove({ clientX: 500, clientY: 300 })).toBe(false);
    viewer.wheel({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 50 });

    await vi.advanceTimersByTimeAsync(1000);
    seq++;
    f.deliver(frameReady(2, seq));
    const renews = f.posted.filter(m => m.type === "renew");
    if (renews.length > renewCount) {
      renewCount = renews.length;
      const nextChallenge = String(renewCount).padStart(43, "r");
      f.deliver(leaseState(nextChallenge));
    }
  }
  expect(renewCount).toBeGreaterThanOrEqual(20);
  expect(f.posted.filter(m => m.type === "input")).toHaveLength(inputsBeforeBlur + 3);
  expect(f.posted.filter(m => m.type === "release")).toEqual([]);
  expect(viewer.state).toMatchObject({ controlling: true, inputPaused: true });

  // Cannot resume while window is still unfocused.
  expect(viewer.resumeInput()).toBe(false);
  expect(viewer.state.inputPaused).toBe(true);

  // User returns and clicks the remote picture on monitor 1.
  doc.focused = true;
  expect(viewer.resumeInput()).toBe(true);
  expect(viewer.state).toMatchObject({ controlling: true, inputPaused: false });
  expect(f.posted.filter(m => m.type === "input-focus").at(-1)).toMatchObject({ enabled: true });

  expect(viewer.input({ kind: "button", x: 0.6, y: 0.7, button: 0, down: true, clicks: 1 })).toBe(true);
  expect(viewer.input({ kind: "button", x: 0.6, y: 0.7, button: 0, down: false, clicks: 1 })).toBe(true);
  expect(f.posted.filter(m => m.type === "control")).toHaveLength(1);
  const resumedClick = f.posted.filter(m => m.type === "input").slice(-2);
  expect(resumedClick.map(m => [m.leaseId, (m.event as ScreenInputEvent).kind, (m.event as { down?: boolean }).down])).toEqual([
    [leaseId, "button", true],
    [leaseId, "button", false],
  ]);
  expect(Number(resumedClick[0]!.sequence)).toBeGreaterThan(Number(lifted.at(-1)!.sequence));
});

it("lifts held inputs over the pinned DataChannel on blur, renews over TCP, and resumes on the same DataChannel lease", async () => {
  installDecoderGlobals();
  const dcMessages: Record<string, unknown>[] = [];
  const dc: {
    label: string; readyState: string; bufferedAmount: number;
    onopen?: () => void; onclose?: () => void; onerror?: () => void;
    send: (text: string) => void; close: () => void;
  } = {
    label: SCREEN_RTC_INPUT_CHANNEL, readyState: "connecting", bufferedAmount: 0,
    send: text => { dcMessages.push(JSON.parse(text)); },
    close: () => { dc.readyState = "closed"; },
  };
  let rVfc!: VideoFrameRequestCallback;
  const video = {
    style: {}, srcObject: null, muted: false, playsInline: false, autoplay: false,
    play: async () => {}, remove: () => {},
    requestVideoFrameCallback: (cb: VideoFrameRequestCallback) => { rVfc = cb; return 1; },
    cancelVideoFrameCallback: () => {},
  } as unknown as HTMLVideoElement;
  const validSdp = (dir: "recvonly" | "sendonly") => [
    "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", `a=${dir}`,
    `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`,
    "a=candidate:1 1 udp 1 127.0.0.1 5555 typ host",
  ].join("\n");
  class FakePeer {
    iceGatheringState = "complete"; connectionState = "connected"; localDescription?: RTCSessionDescriptionInit;
    addTransceiver = () => ({ setCodecPreferences: () => {} });
    createDataChannel = () => dc;
    createOffer = async () => ({ type: "offer", sdp: validSdp("recvonly") });
    setLocalDescription = async (v: RTCSessionDescriptionInit) => { this.localDescription = v; };
    setRemoteDescription = async () => {};
    close = () => {};
    getStats = async () => new Map<string, Record<string, unknown>>([
      ["v", { type: "inbound-rtp", kind: "video", transportId: "t", codecId: "c", bytesReceived: 100, framesDropped: 0 }],
      ["t", { dtlsState: "connected", selectedCandidatePairId: "p" }],
      ["p", { localCandidateId: "l", remoteCandidateId: "r" }],
      ["l", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["r", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["c", { mimeType: "video/H264" }],
    ]);
  }
  vi.stubGlobal("RTCPeerConnection", FakePeer);
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264", sdpFmtpLine: "packetization-mode=1;profile-level-id=640034" }] }) });

  const canvas = {
    width: 1280, height: 720, focus: vi.fn(),
    getContext: () => ({ drawImage: vi.fn() }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  } as unknown as HTMLCanvasElement;
  const doc = installDocument(canvas);
  const f = fakeTransport();
  const nonce = "d".repeat(43);
  const viewer = new RemoteScreenViewer({ ...baseJoin, rtc: true, rtcInput: true }, canvas, () => {}, {
    transport: f.transport, videoElement: video, serverTimeOffsetMs: 0,
    rtcSignaling: {
      request: async req => req.type === "prepare" ? { nonce, mode: req.mode } : req.type === "offer" ? { sdp: validSdp("sendonly"), signature: "A".repeat(86) + "==" } : { ok: true },
      signOffer: async () => "A".repeat(86) + "==",
      verifyAnswer: () => true,
    },
  });
  cleanups.push(() => viewer.dispose());
  await viewer.open({});
  f.attach();
  f.deliver({ type: "state", session, serverTime: Date.now() });
  f.deliver({ type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } });
  f.deliver(writeScreenFrame({ key: true, codec: "vp8", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: Date.now(), width: 1280, height: 720 }, new Uint8Array([1, 2, 3])).buffer);
  await vi.advanceTimersByTimeAsync(250);

  f.deliver({ type: "rtc-frame", ...stamp, nonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 100, captureMs: Date.now() });
  rVfc(performance.now(), { rtpTimestamp: 100, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width: 1280, height: 720 });
  dc.readyState = "open"; dc.onopen?.();
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, expiresAt: Date.now() + 2000 });

  viewer.control();
  f.deliver({ type: "state", session, serverTime: Date.now(), streamGeneration: 2, controlPending: true });
  const seq2 = SCREEN_RTC_SEQUENCE_START + 1;
  f.deliver({ type: "rtc-frame", ...stamp, nonce, streamGeneration: 2, frameSequence: seq2, rtpTimestamp: 200, captureMs: Date.now() });
  rVfc(performance.now(), { rtpTimestamp: 200, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 2, width: 1280, height: 720 });
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 2, frameSequence: seq2, expiresAt: Date.now() + 2000 });
  const leaseId = "u".repeat(43);
  f.deliver({ type: "state", session: { ...session, state: "controlling" }, streamGeneration: 2, serverTime: Date.now(), lease: { id: leaseId, expiresAt: Date.now() + 6000, challenge: "h".repeat(43), challengeExpiresAt: Date.now() + 3000 } });
  expect(viewer.state).toMatchObject({ controlling: true, inputTransport: "udp_datachannel" });

  expect(viewer.input({ kind: "key", code: "ControlLeft", down: true })).toBe(true);
  expect(viewer.input({ kind: "button", x: 0.2, y: 0.2, button: 0, down: true, clicks: 1 })).toBe(true);

  // Even under high DataChannel bufferedAmount, non-ephemeral held lifts stay on DataChannel and never spill to TCP.
  dc.bufferedAmount = 100_000;
  doc.focused = false;
  viewer.pauseInput();

  expect(f.posted.filter(m => m.type === "input")).toEqual([]);
  expect(f.posted.filter(m => m.type === "release")).toEqual([]);
  // #789 adds idle DataChannel heartbeat pings; only input messages matter here.
  const dcInputs = () => dcMessages.filter(m => m.type === "input");
  expect(dcInputs().map(m => [(m.event as ScreenInputEvent).kind, (m.event as { down?: boolean }).down])).toEqual([
    ["key", true], ["button", true], ["key", false], ["button", false],
  ]);

  // Lease renews over TCP while unfocused.
  await vi.advanceTimersByTimeAsync(1000);
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 2, frameSequence: seq2 + 1, expiresAt: Date.now() + 2000 });
  expect(f.posted.filter(m => m.type === "renew")).toHaveLength(1);

  // Focus returns: click lands on the same DataChannel lease.
  dc.bufferedAmount = 0;
  doc.focused = true;
  expect(viewer.resumeInput()).toBe(true);
  expect(viewer.input({ kind: "button", x: 0.5, y: 0.5, button: 0, down: true, clicks: 1 })).toBe(true);
  expect(dcInputs().at(-1)).toMatchObject({ leaseId, sequence: 5, event: { kind: "button", down: true } });
});

it.each(["release", "visibility", "native-visibility", "dispose", "host-revoke"] as const)(
  "real ending (%s) still ends control immediately while input is paused",
  async ending => {
    const { f, viewer, doc } = await setupTcpControlling();
    doc.focused = false;
    viewer.pauseInput();
    expect(viewer.state).toMatchObject({ controlling: true, inputPaused: true });

    if (ending === "release") {
      viewer.release();
      expect(f.posted.filter(m => m.type === "release")).toHaveLength(1);
    } else if (ending === "visibility") {
      viewer.visibility(false);
      expect(f.posted.filter(m => m.type === "release")).toHaveLength(1);
      expect(f.posted.filter(m => m.type === "visibility" && m.visible === false)).toHaveLength(1);
    } else if (ending === "native-visibility") {
      f.deliver({ type: "native-visibility", visible: false });
      expect(f.posted.filter(m => m.type === "release")).toHaveLength(1);
    } else if (ending === "dispose") {
      viewer.dispose();
      expect(f.posted.filter(m => m.type === "disconnect")).toHaveLength(1);
      return;
    } else if (ending === "host-revoke") {
      f.deliver({
        type: "state",
        session: { ...session, state: "viewing", controlAllowed: false, reason: "screen_control_revoked" },
        streamGeneration: 2,
        serverTime: Date.now(),
      });
      expect(viewer.state.reason).toBe("screen_control_revoked");
    }

    expect(viewer.state).toMatchObject({ controlling: false, inputPaused: false });
  },
);

it("cancels a pending (ungranted) control request on window blur instead of granting in the background", async () => {
  installDecoderGlobals();
  const canvas = {
    width: 1280, height: 720, focus: vi.fn(),
    getContext: () => ({ drawImage: vi.fn() }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  } as unknown as HTMLCanvasElement;
  const doc = installDocument(canvas);
  const f = fakeTransport();
  const viewer = new RemoteScreenViewer(baseJoin, canvas, () => {}, { transport: f.transport, serverTimeOffsetMs: 0 });
  cleanups.push(() => viewer.dispose());
  await viewer.open({});
  f.attach();
  f.deliver({ type: "state", session, serverTime: Date.now() });
  f.deliver({ type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } });
  f.deliver(writeScreenFrame({ key: true, codec: "vp8", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: Date.now(), width: 1280, height: 720 }, new Uint8Array([1, 2, 3])).buffer);
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 1, frameSequence: 1, expiresAt: Date.now() + 2000 });

  viewer.control();
  expect(viewer.state.pending).toBe(true);
  doc.focused = false;
  viewer.pauseInput();
  expect(viewer.state).toMatchObject({ pending: false, controlling: false, inputPaused: false });
  expect(f.posted.filter(m => m.type === "release")).toHaveLength(1);
});
