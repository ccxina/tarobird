// Negative-first regression tests for #80 interaction feedback:
// 1. Prompt first wheel event + lossless continuous wheel coalescing (including >2000 px bursts & backpressure)
// 2. Continuous drag final coordinate + button release ordering under TCP token exhaustion & DC backpressure
// 3. Stale-frame button release cancelling any queued pre-release move timer
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScreenJoin, ScreenInputEvent } from "../src/client-protocol/remote-screen.js";
import { SCREEN_RTC_INPUT_CHANNEL, SCREEN_RTC_SEQUENCE_START } from "../src/client-protocol/screen-rtc.js";
import { writeScreenFrame } from "../src/client-protocol/screen-wire.js";
import { RemoteScreenViewer, type ViewerState } from "../client/src/remote-screen-viewer.js";
import type { ScreenViewerPort, ScreenViewerTransport } from "../client/src/screen-viewer-transport.js";
import { ScreenInput } from "../client/electron/screen-input.mjs";

class FakeDecoder { state = "unconfigured"; configure() { this.state = "configured"; } decode() {} close() { this.state = "closed"; } }
class FakeChunk { constructor(readonly init: unknown) {} }

const display = { id: "display", nativeId: "1", name: "Display", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const };
const session = { id: "screen_input_fb", desktopId: "desktop_input_fb", deviceId: "viewer_input_fb", deviceName: "Viewer", generation: "generation_input_fb", display, controlAllowed: true, state: "viewing" as const, createdAt: 1 };
const baseJoin: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 2, serverTime: 1 };
const stamp = { sessionId: session.id, generation: session.generation };
const lease = () => ({ id: "l".repeat(43), expiresAt: Date.now() + 60_000, challenge: "h".repeat(43), challengeExpiresAt: Date.now() + 60_000 });
const stream = (streamGeneration: number) => ({ type: "stream", streamGeneration, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } });
const frame = (streamGeneration: number, sequence: number) => writeScreenFrame({ key: true, codec: "vp8", sequence, geometryRevision: 1, streamGeneration, captureMs: 1, width: 1280, height: 720 }, new Uint8Array([1, 2, 3])).buffer;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  vi.stubGlobal("VideoDecoder", FakeDecoder);
  vi.stubGlobal("EncodedVideoChunk", FakeChunk);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fakeTransport() {
  const posted: Record<string, unknown>[] = [];
  let attachFn!: (port: ScreenViewerPort) => void;
  let deliver!: (message: unknown) => void;
  const port: ScreenViewerPort = {
    postMessage: message => { posted.push(message); },
    start: receive => { deliver = receive; },
    close: () => {},
  };
  const transport: ScreenViewerTransport = () => ({
    open: async (_network, handlers) => { attachFn = handlers.attach; },
    close: () => {},
  });
  return { transport, posted, attach: () => attachFn(port), deliver: (m: unknown) => deliver(m) };
}

async function setupTcpControlling() {
  const f = fakeTransport();
  const states: ViewerState[] = [];
  const surface = {
    width: 1280, height: 720, focus: vi.fn(),
    getContext: () => ({ drawImage: vi.fn() }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  } as unknown as HTMLCanvasElement;
  const viewer = new RemoteScreenViewer(baseJoin, surface, s => states.push(s), {
    transport: f.transport, inputActive: () => true, serverTimeOffsetMs: 0,
  });
  await viewer.open({});
  f.attach();
  const nowWall = Date.now();
  f.deliver({ type: "state", session, serverTime: nowWall });
  f.deliver(stream(1));
  f.deliver(frame(1, 1));
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 1, frameSequence: 1, expiresAt: nowWall + 2000 });
  viewer.control();
  f.deliver(stream(2));
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 2, frameSequence: 2, expiresAt: nowWall + 2000 });
  const activeLease = lease();
  f.deliver({ type: "state", session: { ...session, state: "controlling" }, serverTime: nowWall, streamGeneration: 2, lease: activeLease });
  expect(viewer.state).toMatchObject({ controlling: true, fresh: true });
  return { f, viewer, activeLease, nowWall };
}

async function setupDcControlling() {
  const dcMessages: Record<string, unknown>[] = [];
  const dc: {
    label: string; readyState: string; bufferedAmount: number;
    onopen?: () => void; onclose?: () => void; onerror?: () => void;
    send: (text: string) => void; close: () => void;
  } = {
    label: SCREEN_RTC_INPUT_CHANNEL, readyState: "connecting", bufferedAmount: 0,
    send: text => { const msg = JSON.parse(text); if (msg?.type !== "ping") dcMessages.push(msg); },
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
  let decodeOut!: (frame: unknown) => void;
  vi.stubGlobal("VideoDecoder", class { state = "unconfigured"; constructor(init: { output: (frame: unknown) => void }) { decodeOut = init.output; } configure() { this.state = "configured"; } decode() {} close() { this.state = "closed"; } });
  const rafs: Array<() => void> = [];
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => { rafs.push(cb); return rafs.length; });

  const nonce = "w".repeat(43);
  const f = fakeTransport();
  const surface = {
    width: 1280, height: 720, focus: vi.fn(),
    getContext: () => ({ drawImage: vi.fn() }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  } as unknown as HTMLCanvasElement;
  const viewer = new RemoteScreenViewer({ ...baseJoin, rtc: true, rtcInput: true }, surface, () => {}, {
    transport: f.transport, inputActive: () => true, videoElement: video, serverTimeOffsetMs: 0,
    rtcSignaling: {
      request: async req => req.type === "prepare" ? { nonce, mode: req.mode } : req.type === "offer" ? { sdp: validSdp("sendonly"), signature: "A".repeat(86) + "==" } : { ok: true },
      signOffer: async () => "A".repeat(86) + "==", verifyAnswer: () => true,
    },
  });
  await viewer.open({});
  f.attach();
  const nowWall = Date.now();
  f.deliver({ type: "state", session, serverTime: nowWall });
  f.deliver(stream(1));
  f.deliver(frame(1, 1));
  decodeOut({ timestamp: 1, close() {} });
  rafs.splice(0).forEach(cb => cb());
  await vi.advanceTimersByTimeAsync(250);
  f.deliver({ type: "rtc-frame", ...stamp, nonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 100, captureMs: nowWall });
  rVfc(performance.now(), { rtpTimestamp: 100, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width: 1280, height: 720 });
  dc.readyState = "open"; dc.onopen?.();
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, expiresAt: nowWall + 2000 });
  viewer.control();
  f.deliver({ type: "state", session: { ...session, state: "viewing" }, serverTime: nowWall, streamGeneration: 2, controlPending: true });
  const seq2 = SCREEN_RTC_SEQUENCE_START + 1;
  f.deliver({ type: "rtc-frame", ...stamp, nonce, streamGeneration: 2, frameSequence: seq2, rtpTimestamp: 200, captureMs: nowWall });
  rVfc(performance.now(), { rtpTimestamp: 200, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 2, width: 1280, height: 720 });
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 2, frameSequence: seq2, expiresAt: nowWall + 2000 });
  const activeLease = lease();
  f.deliver({ type: "state", session: { ...session, state: "controlling" }, serverTime: nowWall, streamGeneration: 2, lease: activeLease });
  expect(viewer.state).toMatchObject({ controlling: true, fresh: true, inputTransport: "udp_datachannel" });
  return { f, viewer, dc, dcMessages, activeLease, nowWall, seq2 };
}

function makeTargetInput(activeLease: { id: string; expiresAt: number }, nowWall: number, frameSequence: number) {
  const mouseEvents: Array<{ kind: string; button: string; x: number; y: number }> = [];
  const targetInput = new ScreenInput({
    native: {
      mouse: (kind: string, button: string, x: number, y: number) => mouseEvents.push({ kind, button, x, y }),
      scroll() {}, key() {}, text() {}, location: () => ({ x: 0, y: 0 }), releaseAll: () => 0,
    },
    geometry: { find: () => display },
    frames: () => ({ captureMs: nowWall, receivedMono: 0, displayId: display.id, geometryRevision: display.revision }),
    ready: () => null, wall: () => nowWall, monotonic: () => 0,
  });
  expect(targetInput.grant({ sessionId: session.id, generation: session.generation, leaseId: activeLease.id, expiresAt: activeLease.expiresAt, frameSequence, streamGeneration: 2 })).toEqual({ ok: true });
  return { targetInput, mouseEvents };
}

it("sends the first wheel event immediately on TCP and coalesces continuous scrolling without losing displacement (including >2000 px bursts)", async () => {
  const { f, viewer } = await setupTcpControlling();
  const wheels = () => f.posted
    .filter(m => m.type === "input" && (m.event as ScreenInputEvent).kind === "wheel")
    .map(m => m.event as Extract<ScreenInputEvent, { kind: "wheel" }>);

  // First wheel event must go immediately (0 ms delay, not waiting 34 ms).
  viewer.wheel({ kind: "wheel", x: 0.5, y: 0.5, dx: 10, dy: 40 });
  expect(wheels()).toHaveLength(1);
  expect(wheels()[0]).toMatchObject({ dx: 10, dy: 40 });

  // Continuous wheels within the 34 ms coalescing window coalesce into one packet without dropping overflow past 2000 px.
  vi.advanceTimersByTime(5);
  viewer.wheel({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 1200 });
  vi.advanceTimersByTime(5);
  viewer.wheel({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 1300 });
  // Still inside the 34 ms window: not sent yet.
  expect(wheels()).toHaveLength(1);

  // At 34 ms after the first wheel, sends clamped chunk (2000) and retains remainder (500).
  vi.advanceTimersByTime(24);
  expect(wheels()).toHaveLength(2);
  expect(wheels()[1]!.dy).toBe(2000);
  expect(wheels()[1]!.dy).toBeLessThanOrEqual(2000);

  // Next slot drains the remaining 500 px — zero displacement lost!
  vi.advanceTimersByTime(34);
  expect(wheels()).toHaveLength(3);
  expect(wheels()[2]!.dy).toBe(500);
  expect(wheels().reduce((sum, w) => sum + w.dy, 0)).toBe(2540);
  expect(wheels().reduce((sum, w) => sum + w.dx, 0)).toBe(10);

  // After an idle pause >= 34 ms, the next scroll gesture's first wheel goes immediately again.
  vi.advanceTimersByTime(40);
  viewer.wheel({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: -60 });
  expect(wheels()).toHaveLength(4);
  expect(wheels()[3]!.dy).toBe(-60);

  viewer.dispose();
});

it("sends the first wheel event immediately on DataChannel and preserves displacement across coalescing and transient backpressure", async () => {
  const { viewer, dc, dcMessages } = await setupDcControlling();
  const wheels = () => dcMessages
    .filter(m => (m.event as ScreenInputEvent).kind === "wheel")
    .map(m => m.event as Extract<ScreenInputEvent, { kind: "wheel" }>);

  viewer.wheel({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 20 });
  expect(wheels()).toHaveLength(1);
  expect(wheels()[0]!.dy).toBe(20);

  // Coalesce within 10 ms window while DataChannel buffer is temporarily congested.
  dc.bufferedAmount = 100_000;
  viewer.wheel({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 30 });
  viewer.wheel({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 45 });
  vi.advanceTimersByTime(10);
  expect(wheels()).toHaveLength(1);

  // Once DataChannel drains, queued scroll displacement flushes intact instead of being lost.
  dc.bufferedAmount = 0;
  vi.advanceTimersByTime(10);
  expect(wheels()).toHaveLength(2);
  expect(wheels()[1]!.dy).toBe(75);
  expect(wheels().reduce((sum, w) => sum + w.dy, 0)).toBe(95);

  viewer.dispose();
});

it("flushes the final drag coordinate strictly before button release on TCP even when ephemeral tokens are exhausted", async () => {
  const { f, viewer, activeLease, nowWall } = await setupTcpControlling();
  const { targetInput, mouseEvents } = makeTargetInput(activeLease, nowWall, 2);

  // Start dragging at (0.1, 0.1).
  expect(viewer.input({ kind: "button", x: 0.1, y: 0.1, button: 0, down: true, clicks: 1 })).toBe(true);

  // Exhaust the 30-token TCP ephemeral bucket by combining moves with rapid stateful presses (which force-consume tokens).
  for (let i = 0; i < 35; i++) {
    viewer.input({ kind: "move", x: 0.1 + (i % 20) * 0.01, y: 0.2 });
    viewer.input({ kind: "key", code: "ShiftLeft", down: true });
    viewer.input({ kind: "key", code: "ShiftLeft", down: false });
  }
  // Queue the final drag position (0.85, 0.75) inside the 32 ms move pacing interval while ephemeral tokens are 0,
  // then immediately release the mouse button.
  vi.advanceTimersByTime(2);
  viewer.pointerMove({ clientX: 0.85 * 1280, clientY: 0.75 * 720 });
  expect(viewer.input({ kind: "button", x: 0.85, y: 0.75, button: 0, down: false, clicks: 1 })).toBe(true);

  // Advance timers: no stray move may fire AFTER button up.
  const inputsAtRelease = f.posted.filter(m => m.type === "input").length;
  vi.advanceTimersByTime(200);
  const inputsAfter = f.posted.filter(m => m.type === "input");
  const trailingMoves = inputsAfter.slice(inputsAtRelease).filter(m => (m.event as ScreenInputEvent).kind === "move");
  expect(trailingMoves).toEqual([]);

  // Verify exact order: final move (0.85, 0.75) strictly BEFORE button up (0.85, 0.75), and target releases at (0.85, 0.75)!
  const mouseWire = inputsAfter.filter(m => {
    const k = (m.event as ScreenInputEvent).kind;
    return k === "move" || k === "button";
  });
  expect(mouseWire.at(-2)?.event).toEqual({ kind: "move", x: 0.85, y: 0.75 });
  expect(mouseWire.at(-1)?.event).toEqual({ kind: "button", x: 0.85, y: 0.75, button: 0, down: false, clicks: 1 });

  for (const msg of inputsAfter) {
    expect(targetInput.apply(msg)).toBeNull();
  }
  const finalDrag = mouseEvents.at(-2)!;
  const finalUp = mouseEvents.at(-1)!;
  expect(finalDrag.kind).toBe("drag");
  expect(finalUp.kind).toBe("up");
  expect(finalUp.x).toBe(finalDrag.x);
  expect(finalUp.y).toBe(finalDrag.y);
  expect(finalUp.x).toBe(0.85 * 1280);
  expect(finalUp.y).toBe(0.75 * 720);

  viewer.dispose();
});

it("delivers final pointerup drag coordinate before button release on DataChannel even after a backpressure-dropped move", async () => {
  const { viewer, dc, dcMessages, activeLease, nowWall, seq2 } = await setupDcControlling();
  const { targetInput, mouseEvents } = makeTargetInput(activeLease, nowWall, seq2);

  expect(viewer.input({ kind: "button", x: 0.2, y: 0.2, button: 0, down: true, clicks: 1 })).toBe(true);
  expect(viewer.input({ kind: "move", x: 0.5, y: 0.5 })).toBe(true);
  vi.advanceTimersByTime(10);

  // Brief DataChannel backpressure drops an intermediate/final move, then pointerup releases at (0.8, 0.7).
  dc.bufferedAmount = 100_000;
  viewer.input({ kind: "move", x: 0.8, y: 0.7 });
  expect(viewer.input({ kind: "button", x: 0.8, y: 0.7, button: 0, down: false, clicks: 1 })).toBe(true);

  const kinds = dcMessages.map(m => (m.event as ScreenInputEvent).kind);
  expect(kinds).toEqual(["button", "move", "move", "button"]);
  expect(dcMessages.at(-2)?.event).toEqual({ kind: "move", x: 0.8, y: 0.7 });
  expect(dcMessages.at(-1)?.event).toEqual({ kind: "button", x: 0.8, y: 0.7, button: 0, down: false, clicks: 1 });

  for (const msg of dcMessages) expect(targetInput.apply(msg)).toBeNull();
  const finalDrag = mouseEvents.at(-2)!;
  const finalUp = mouseEvents.at(-1)!;
  expect(finalDrag.kind).toBe("drag");
  expect(finalUp.kind).toBe("up");
  expect(finalUp.x).toBe(0.8 * 1280);
  expect(finalUp.y).toBe(0.7 * 720);

  // Plain click at a fixed coordinate emits no redundant move before button up.
  const countBeforeClick = dcMessages.length;
  dc.bufferedAmount = 0;
  expect(viewer.input({ kind: "button", x: 0.3, y: 0.4, button: 0, down: true, clicks: 1 })).toBe(true);
  expect(viewer.input({ kind: "button", x: 0.3, y: 0.4, button: 0, down: false, clicks: 1 })).toBe(true);
  expect(dcMessages.slice(countBeforeClick).map(m => (m.event as ScreenInputEvent).kind)).toEqual(["button", "button"]);

  viewer.dispose();
});

it("cancels any queued pre-release move timer when button up fires during a stale-frame window", async () => {
  const { f, viewer, nowWall } = await setupTcpControlling();
  expect(viewer.input({ kind: "button", x: 0.2, y: 0.2, button: 0, down: true, clicks: 1 })).toBe(true);

  // Deliver a frame with only 15 ms of freshness left so we can cross localExpiresAt BEFORE the 32 ms moveTimer expires.
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 2, frameSequence: 3, expiresAt: nowWall + 15 });
  expect(viewer.input({ kind: "move", x: 0.5, y: 0.5 })).toBe(true);
  expect(viewer.input({ kind: "move", x: 0.6, y: 0.6 })).toBe(true);

  // Advance 20 ms: picture is now stale (15 ms expired), moveTimer still has ~12 ms left!
  vi.advanceTimersByTime(20);
  expect(viewer.input({ kind: "button", x: 0.6, y: 0.6, button: 0, down: false, clicks: 1 })).toBe(true);
  const countAtRelease = f.posted.filter(m => m.type === "input").length;

  // Fresh frame arrives 2 ms later — the old pre-release move(0.6, 0.6) MUST NOT fire after button up!
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 2, frameSequence: 4, expiresAt: nowWall + 60_000 });
  vi.advanceTimersByTime(50);
  expect(f.posted.filter(m => m.type === "input")).toHaveLength(countAtRelease);

  viewer.dispose();
});
