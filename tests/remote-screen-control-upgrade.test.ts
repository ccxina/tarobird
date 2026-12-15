// Start control while the first UDP attempt of a viewing is still in flight.
// Before this file the click stopped the attempt and pinned the whole lease to
// TCP video and 32 ms TCP pointer pacing. The real RemoteScreenViewer and the
// real ScreenRtcReceiver run against a scripted peer, signaling and port:
// synthetic session data only; no capture, no sockets, no native input.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScreenJoin } from "../src/client-protocol/remote-screen.js";
import { SCREEN_RTC_INPUT_CHANNEL, SCREEN_RTC_SEQUENCE_START } from "../src/client-protocol/screen-rtc.js";
import { writeScreenFrame } from "../src/client-protocol/screen-wire.js";
import * as viewerModule from "../client/src/remote-screen-viewer.js";
import { RemoteScreenViewer, type ViewerState } from "../client/src/remote-screen-viewer.js";
import type { ScreenViewerPort, ScreenViewerTransport } from "../client/src/screen-viewer-transport.js";

/** The longest a Start request may wait for the UDP attempt, counted from the attempt's start. */
const BUDGET_MS = 2000;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const display = { id: "display", nativeId: "1", name: "Display", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const };
const session = { id: "screen_upgrade", desktopId: "desktop_upgrade", deviceId: "viewer_upgrade", deviceName: "Viewer", generation: "generation_upgrade", display, controlAllowed: true, state: "viewing" as const, createdAt: 1 };
const baseJoin: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 2, serverTime: 1 };
const stamp = { sessionId: session.id, generation: session.generation };
const nonce = "u".repeat(43);
const sdp = (direction: "recvonly" | "sendonly") => ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", `a=${direction}`,
  `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`, "a=candidate:1 1 udp 1 127.0.0.1 5555 typ host"].join("\n");
const leaseOf = (letter: string) => ({ id: letter.repeat(43), expiresAt: Date.now() + 6000, challenge: "h".repeat(43), challengeExpiresAt: Date.now() + 3000 });

type Options = { join?: Partial<ScreenJoin>; signaling?: boolean };
/** A viewer with one painted, confirmed TCP picture. With `rtc` in the join its
 * first UDP attempt has just started and is held at the offer until the test
 * answers or refuses it. */
async function rig({ join: extra = { rtc: true, rtcInput: true, rtcHandover: true }, signaling = true }: Options = {}) {
  const join: ScreenJoin = { ...baseJoin, ...extra };
  // An HD quality is an H.264 stream at the display's own size.
  const hd = join.quality === "qhd", codec = hd ? "h264" as const : "vp8" as const, codecString = hd ? "avc1.640033" : "vp8", width = hd ? 2560 : 1280, height = hd ? 1440 : 720;
  const posted: Record<string, unknown>[] = [], states: ViewerState[] = [], requests: Record<string, unknown>[] = [], dcMessages: Record<string, unknown>[] = [];
  let deliver!: (message: unknown) => void;
  const port: ScreenViewerPort = { postMessage: message => { posted.push(message); }, start: receive => { deliver = receive; }, close: () => {} };
  let attach!: () => void;
  const transport: ScreenViewerTransport = () => ({ open: async (_network, handlers) => { attach = () => handlers.attach(port); }, close: () => {} });

  const dc: { label: string; readyState: string; bufferedAmount: number; onopen?: () => void; onclose?: () => void; onerror?: () => void; send: (text: string) => void; close: () => void } = {
    label: SCREEN_RTC_INPUT_CHANNEL, readyState: "connecting", bufferedAmount: 0, send: text => { const msg = JSON.parse(text); if (msg?.type !== "ping") dcMessages.push(msg); }, close: () => { dc.readyState = "closed"; } };
  let created = 0;
  let presented: VideoFrameRequestCallback | undefined;
  const video = { style: {}, srcObject: null, muted: false, playsInline: false, autoplay: false, play: async () => {}, remove: () => {},
    requestVideoFrameCallback: (callback: VideoFrameRequestCallback) => { presented = callback; return 1; }, cancelVideoFrameCallback: () => { presented = undefined; } } as unknown as HTMLVideoElement;
  class Peer {
    iceGatheringState = "complete"; connectionState = "connected"; localDescription?: RTCSessionDescriptionInit;
    addTransceiver = () => ({ setCodecPreferences: () => {} });
    createDataChannel = () => { created++; return dc; };
    createOffer = async () => ({ type: "offer", sdp: sdp("recvonly") });
    setLocalDescription = async (value: RTCSessionDescriptionInit) => { this.localDescription = value; };
    setRemoteDescription = async () => {};
    close = () => {};
    getStats = async () => new Map<string, Record<string, unknown>>([
      ["v", { type: "inbound-rtp", kind: "video", transportId: "t", codecId: "c", bytesReceived: 100, framesDropped: 0 }],
      ["t", { dtlsState: "connected", selectedCandidatePairId: "p" }], ["p", { localCandidateId: "l", remoteCandidateId: "r" }],
      ["l", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }], ["r", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["c", { mimeType: "video/H264" }]]);
  }
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264", sdpFmtpLine: "packetization-mode=1;profile-level-id=640034" }] }) });
  let decoded!: (frame: unknown) => void;
  vi.stubGlobal("VideoDecoder", class { state = "unconfigured"; constructor(init: { output: (frame: unknown) => void }) { decoded = init.output; } configure() { this.state = "configured"; } decode() {} close() { this.state = "closed"; } });
  vi.stubGlobal("EncodedVideoChunk", class { constructor(readonly init: unknown) {} });
  const frames: Array<() => void> = [];
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => { frames.push(callback); return frames.length; });

  // The attempt stays "in flight" at its offer until the test settles it.
  const offers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  let refuseCode: string | undefined;
  const rtcSignaling = {
    request: async (request: Record<string, unknown>) => {
      requests.push(request);
      if (request.type === "close") return { ok: true };
      if (refuseCode) throw new Error(refuseCode);
      if (request.type === "prepare") return { nonce, mode: request.mode };
      return new Promise((resolve, reject) => { offers.push({ resolve, reject }); });
    },
    signOffer: async () => "A".repeat(86) + "==", verifyAnswer: () => true,
  };
  let active = true;
  const surface = { width: 1280, height: 720, focus: vi.fn(), getContext: () => ({ drawImage: vi.fn() }), getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }) } as unknown as HTMLCanvasElement & { focus: ReturnType<typeof vi.fn> };
  const viewer = new RemoteScreenViewer(join, surface, state => states.push(state), { transport, inputActive: () => active, videoElement: video, ...(signaling ? { rtcSignaling } : {}) });
  await viewer.open({}); attach();

  let tcpSequence = 0, tcpGeneration = 1, udpIndex = 0;
  const api = {
    viewer, posted, states, requests, dcMessages, surface, dc,
    deliver: (message: unknown) => deliver(message),
    focus: (value: boolean) => { active = value; },
    channels: () => created,
    posts: (type: string) => posted.filter(message => message.type === type),
    /** A new TCP stream generation, as the Host announces one after a reset. */
    tcpStream(generation: number) {
      tcpGeneration = generation;
      deliver({ type: "stream", streamGeneration: generation, geometryRevision: 1, codec, codecString, width, height, contentRect: { x: 0, y: 0, width, height } });
    },
    /** One TCP frame: decoded, painted and confirmed fresh by the Host. Returns its sequence. */
    tcp() {
      const sequence = ++tcpSequence;
      deliver(writeScreenFrame({ key: true, codec, sequence, geometryRevision: 1, streamGeneration: tcpGeneration, captureMs: 1, width, height }, new Uint8Array([1, 2, 3])).buffer);
      decoded({ timestamp: sequence, close() {} });
      for (const callback of frames.splice(0)) callback();
      deliver({ type: "frame-ready", ...stamp, streamGeneration: tcpGeneration, frameSequence: sequence, expiresAt: Date.now() + 60_000 });
      return sequence;
    },
    /** Time passes with a live TCP stream: a confirmed frame every 250 ms. */
    async live(ms: number) { for (let left = ms; left > 0; left -= 250) { await vi.advanceTimersByTimeAsync(Math.min(250, left)); if (left >= 250) api.tcp(); } },
    /** The Host answers the held offer; the receiver then learns its route. */
    async answer() { for (const offer of offers.splice(0)) offer.resolve({ sdp: sdp("sendonly"), signature: "A".repeat(86) + "==" }); await vi.advanceTimersByTimeAsync(250); },
    /** Every route of the attempt is refused: the attempt ends as failed. */
    async refuse(code = "screen_rtc_not_authorized") { refuseCode = code; for (const offer of offers.splice(0)) offer.reject(new Error("screen_rtc_answer_unavailable")); await vi.advanceTimersByTimeAsync(1); },
    allowRequests() { refuseCode = undefined; },
    /** The next stamped UDP picture is presented. Returns its frame sequence. */
    udp(generation = 1) {
      const frameSequence = SCREEN_RTC_SEQUENCE_START + udpIndex, rtpTimestamp = 100 * ++udpIndex;
      deliver({ type: "rtc-frame", ...stamp, nonce, streamGeneration: generation, frameSequence, rtpTimestamp, captureMs: Date.now() });
      presented?.(performance.now(), { rtpTimestamp, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: udpIndex, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
      return frameSequence;
    },
    /** An unstamped UDP frame of the given size is presented. */
    present(size: { width: number; height: number }) {
      presented?.(performance.now(), { rtpTimestamp: 100 * ++udpIndex, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: udpIndex, ...size } as VideoFrameCallbackMetadata);
    },
    udpReady: (frameSequence: number, generation = 1) => deliver({ type: "frame-ready", ...stamp, streamGeneration: generation, frameSequence, expiresAt: Date.now() + 2000 }),
    /** Time passes with a live UDP picture: a presented and confirmed frame every 250 ms. */
    async udpLive(ms: number, generation = 1) { for (let left = ms; left > 0; left -= 250) { await vi.advanceTimersByTimeAsync(Math.min(250, left)); if (left >= 250) api.udpReady(api.udp(generation), generation); } },
    openChannel() { dc.readyState = "open"; dc.onopen?.(); },
    /** As the Host does after `control`: a new generation, its first confirmed picture, then the lease. */
    grant(lease: ReturnType<typeof leaseOf>, generation: number, route: "udp" | "tcp") {
      deliver({ type: "state", session, serverTime: Date.now(), streamGeneration: generation, controlPending: true });
      let frameSequence: number;
      if (route === "udp") { frameSequence = api.udp(generation); api.udpReady(frameSequence, generation); }
      else { api.tcpStream(generation); frameSequence = api.tcp(); }
      deliver({ type: "state", session: { ...session, state: "controlling" }, serverTime: Date.now(), streamGeneration: generation, lease });
      return frameSequence;
    },
  };
  deliver({ type: "state", session, serverTime: Date.now() });
  api.tcpStream(1);
  api.tcp(); // paints the first TCP picture: the UDP attempt starts here
  await vi.advanceTimersByTimeAsync(0);
  return api;
}
const closed = (r: Awaited<ReturnType<typeof rig>>) => r.requests.some(request => request.type === "close");

it("names the wait budget the tests below are written against", () => {
  expect((viewerModule as Record<string, unknown>).SCREEN_CONTROL_UPGRADE_WAIT_MS).toBe(BUDGET_MS);
});

it("Start during an in-flight UDP attempt keeps the attempt and takes the lease on the DataChannel", async () => {
  const r = await rig();
  expect(r.viewer.state).toMatchObject({ fresh: true, rtcProgress: "trying" });
  r.viewer.control();
  // The click is held: nothing reaches the Host and the attempt is not stopped.
  expect(r.posts("control")).toEqual([]);
  expect(closed(r)).toBe(false);
  expect(r.viewer.state).toMatchObject({ pending: true, controlling: false });
  expect(r.surface.focus).toHaveBeenCalledTimes(1);
  // A second click and any input while waiting do nothing on either channel.
  r.viewer.control();
  expect(r.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(false);
  expect(r.viewer.pointerMove({ clientX: 5, clientY: 5 })).toBe(false);
  expect(r.posts("control").length + r.posts("input").length + r.dcMessages.length).toBe(0);

  await r.live(500);
  await r.answer();
  const first = r.udp();
  r.openChannel();
  // Presented but not yet confirmed by the Host: still no request.
  expect(r.posts("control")).toEqual([]);
  expect(r.viewer.state).toMatchObject({ pending: true, rtcVideoActive: true });
  r.udpReady(first);
  // Exactly one request, against the UDP picture.
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: first, ...stamp }]);
  expect(closed(r)).toBe(false);

  const lease = leaseOf("d");
  r.grant(lease, 2, "udp");
  expect(r.viewer.state).toMatchObject({ controlling: true, pending: false, fresh: true, rtcVideoActive: true });
  // A drag: down, moves and up all travel on the DataChannel, in order, with one sequence space.
  expect(r.viewer.input({ kind: "button", x: 0.2, y: 0.2, button: 0, down: true, clicks: 1 })).toBe(true);
  expect(r.viewer.input({ kind: "move", x: 0.4, y: 0.4 })).toBe(true);
  await vi.advanceTimersByTimeAsync(20);
  expect(r.viewer.input({ kind: "button", x: 0.4, y: 0.4, button: 0, down: false, clicks: 1 })).toBe(true);
  expect(r.posts("input")).toEqual([]);
  expect(r.dcMessages.map(message => (message.event as { kind: string }).kind)).toEqual(["button", "move", "button"]);
  expect(r.dcMessages.map(message => message.sequence)).toEqual([1, 2, 3]);
  expect(r.dcMessages.every(message => message.leaseId === lease.id)).toBe(true);
  // Stop: one release to the Host, and the UDP picture stays.
  r.viewer.release();
  expect(r.posts("release")).toHaveLength(1);
  expect(r.viewer.state).toMatchObject({ controlling: false, pending: false, rtcVideoActive: true });
  expect(r.posts("control")).toHaveLength(1);
  r.viewer.dispose();
});

it("a UDP attempt that fails within the budget hands the same click to TCP at once", async () => {
  const r = await rig();
  r.viewer.control();
  await r.live(500);
  expect(r.posts("control")).toEqual([]);
  const before = performance.now();
  await r.refuse();
  // No second click and no waiting for the deadline.
  expect(performance.now() - before).toBeLessThan(50);
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: 3, ...stamp }]);
  expect(r.viewer.state).toMatchObject({ pending: true, controlling: false, rtcProgress: "signaling" });
  const lease = leaseOf("t");
  r.grant(lease, 2, "tcp");
  expect(r.viewer.state).toMatchObject({ controlling: true, pending: false });
  expect(r.viewer.input({ kind: "key", code: "ShiftLeft", down: true })).toBe(true);
  expect(r.viewer.input({ kind: "key", code: "ShiftLeft", down: false })).toBe(true);
  expect(r.posts("input").map(message => (message.event as { down: boolean }).down)).toEqual([true, false]);
  expect(r.dcMessages).toEqual([]);
  // The budget's timer is gone: nothing more is requested later.
  await r.live(BUDGET_MS);
  expect(r.posts("control")).toHaveLength(1);
  r.viewer.dispose();
});

it("an attempt still unresolved at the budget proceeds on TCP at the deadline and upgrades to UDP mid-lease without dropping control", async () => {
  const r = await rig();
  r.viewer.control();
  await r.live(BUDGET_MS - 250);
  await vi.advanceTimersByTimeAsync(249);
  expect(r.posts("control")).toEqual([]);
  expect(closed(r)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: 8, ...stamp }]);
  expect(closed(r)).toBe(false);
  expect(r.viewer.state).toMatchObject({ pending: true, rtcProgress: "trying" });
  // TCP control is granted while the in-flight UDP attempt finishes, then UDP takes over without dropping control.
  const lease = leaseOf("t");
  r.grant(lease, 2, "tcp");
  expect(r.viewer.state.controlling).toBe(true);
  expect(r.viewer.input({ kind: "key", code: "ShiftLeft", down: true })).toBe(true);
  await r.answer();
  r.openChannel();
  const udpSeq = r.udp(2);
  r.udpReady(udpSeq, 2);
  expect(r.posts("release")).toHaveLength(0);
  expect(r.viewer.state).toMatchObject({ controlling: true, rtcVideoActive: true, inputTransport: "udp_datachannel" });
  // Held ShiftLeft was fenced over TCP before switching to DataChannel.
  expect(r.posts("input").map(message => (message.event as { down: boolean }).down)).toEqual([true, false]);
  expect(r.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(true);
  expect(r.dcMessages).toHaveLength(1);
  expect((r.dcMessages[0]!.event as { code: string }).code).toBe("KeyA");
  r.viewer.dispose();
});

it("a click after the budget has passed is sent on TCP immediately without cancelling the in-flight UDP attempt", async () => {
  const r = await rig();
  await r.live(BUDGET_MS);
  expect(r.viewer.state.rtcProgress).toBe("trying");
  r.viewer.control();
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: 9, ...stamp }]);
  await vi.advanceTimersByTimeAsync(1);
  expect(closed(r)).toBe(false);
  r.viewer.dispose();
});

it("an attempt that already ended before the click does not delay it", async () => {
  const r = await rig();
  await r.refuse();
  expect(r.viewer.state.rtcProgress).toBe("signaling");
  r.tcp();
  r.viewer.control();
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: 2, ...stamp }]);
  r.viewer.dispose();
});

it("an HD attempt that never starts (no HD decoder for UDP) releases a held click to TCP as soon as that is known", async () => {
  const probes: Array<(value: { supported: boolean }) => void> = [];
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo: () => new Promise<{ supported: boolean }>(resolve => { probes.push(resolve); }) } });
  const r = await rig({ join: { rtc: true, rtcInput: true, quality: "qhd" } });
  expect(probes).toHaveLength(1);
  r.viewer.control();
  expect(r.posts("control")).toEqual([]);
  expect(r.viewer.state.pending).toBe(true);
  // H.264 and then VP8 are both reported unsupported: the attempt never opens a connection.
  for (let answered = 0; answered < probes.length; answered++) { probes[answered]!({ supported: false }); await vi.advanceTimersByTimeAsync(1); }
  expect(r.requests).toEqual([]);
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: 1, ...stamp }]);
  expect(r.viewer.state).toMatchObject({ pending: true, rtcHdDecoderUnavailable: true });
  r.viewer.dispose();
});

it("a Host without UDP, or a viewer without signaling, keeps the immediate TCP request", async () => {
  for (const options of [{ join: {} }, { join: { rtc: true, rtcInput: true }, signaling: false }] as Options[]) {
    const r = await rig(options);
    expect(r.viewer.state.rtcProgress).toBe("not_negotiated");
    r.viewer.control();
    expect(r.posts("control")).toEqual([{ type: "control", frameSequence: 1, ...stamp }]);
    expect(r.requests).toEqual([]);
    r.grant(leaseOf("t"), 2, "tcp");
    expect(r.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(true);
    expect(r.posts("input")).toHaveLength(1);
    r.viewer.dispose();
    vi.unstubAllGlobals();
  }
});

it("a Host with UDP video but no DataChannel input sends the waited lease's input over TCP only", async () => {
  const r = await rig({ join: { rtc: true } });
  r.viewer.control();
  await r.answer();
  const first = r.udp();
  r.udpReady(first);
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: first, ...stamp }]);
  const second = r.grant(leaseOf("t"), 2, "udp");
  expect(r.channels()).toBe(0);
  expect(r.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(true);
  expect(r.viewer.input({ kind: "key", code: "KeyA", down: false })).toBe(true);
  expect(r.posts("input").map(message => message.frameSequence)).toEqual([second, second]);
  expect(r.dcMessages).toEqual([]);
  r.viewer.dispose();
});

it("a DataChannel that opens mid-lease fences held TCP inputs and upgrades subsequent input to DataChannel", async () => {
  const r = await rig();
  r.viewer.control();
  await r.answer();
  const first = r.udp();
  r.udpReady(first);
  r.grant(leaseOf("t"), 2, "udp");
  expect(r.viewer.input({ kind: "key", code: "ShiftLeft", down: true })).toBe(true);
  // The channel opens mid-lease: the held ShiftLeft is cleanly released on TCP first (fence),
  // and subsequent input upgrades onto the DataChannel without dropping control.
  r.openChannel();
  expect(r.posts("release")).toHaveLength(0);
  expect(r.viewer.state).toMatchObject({ controlling: true, inputTransport: "udp_datachannel" });
  expect(r.posts("input").map(message => (message.event as { down: boolean }).down)).toEqual([true, false]);
  expect(r.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(true);
  expect(r.viewer.input({ kind: "key", code: "KeyA", down: false })).toBe(true);
  expect(r.dcMessages.map(message => (message.event as { code?: string; down?: boolean }).code + ":" + (message.event as { down?: boolean }).down)).toEqual(["KeyA:true", "KeyA:false"]);
  r.viewer.dispose();
});

it("Stop while waiting cancels the request; the UDP picture still arrives for viewing", async () => {
  const r = await rig();
  r.viewer.control();
  expect(r.viewer.state.pending).toBe(true);
  r.viewer.release();
  expect(r.viewer.state).toMatchObject({ pending: false, controlling: false });
  expect(closed(r)).toBe(false);
  await r.answer();
  const first = r.udp();
  r.openChannel();
  r.udpReady(first);
  await r.udpLive(BUDGET_MS * 2);
  expect(r.posts("control")).toEqual([]);
  expect(r.viewer.state).toMatchObject({ pending: false, controlling: false, rtcVideoActive: true });
  // A later click is an ordinary request on the UDP picture.
  const next = r.udp(); r.udpReady(next);
  r.viewer.control();
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: next, ...stamp }]);
  r.viewer.dispose();
});

it("losing focus while waiting drops the request before any route can grant it", async () => {
  const r = await rig();
  r.viewer.control();
  r.focus(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(r.viewer.state).toMatchObject({ pending: false, controlling: false });
  r.focus(true);
  await r.answer();
  const first = r.udp();
  r.udpReady(first);
  await r.udpLive(BUDGET_MS);
  expect(r.posts("control")).toEqual([]);
  r.viewer.dispose();
});

it("focus lost between two watchdog ticks is still refused at the moment the request would be sent", async () => {
  const udp = await rig();
  udp.viewer.control();
  await udp.answer();
  const first = udp.udp();
  udp.focus(false);
  udp.udpReady(first);
  expect(udp.posts("control")).toEqual([]);
  expect(udp.viewer.state.pending).toBe(false);
  udp.viewer.dispose();
  vi.unstubAllGlobals();

  const tcp = await rig();
  tcp.viewer.control();
  await tcp.live(500);
  tcp.focus(false);
  await tcp.refuse();
  expect(tcp.posts("control")).toEqual([]);
  expect(tcp.viewer.state.pending).toBe(false);
  tcp.viewer.dispose();
});

it("hiding the viewer while waiting cancels the request and nothing is sent after it is shown again", async () => {
  const r = await rig();
  r.viewer.control();
  r.viewer.visibility(false);
  expect(r.viewer.state).toMatchObject({ pending: false, controlling: false });
  r.viewer.visibility(true);
  await vi.advanceTimersByTimeAsync(BUDGET_MS * 2);
  expect(r.posts("control")).toEqual([]);
  r.viewer.dispose();
});

it("a control grant withdrawn while waiting cancels the request", async () => {
  const r = await rig();
  r.viewer.control();
  r.deliver({ type: "state", session: { ...session, controlAllowed: false }, serverTime: Date.now(), streamGeneration: 1 });
  expect(r.viewer.state).toMatchObject({ pending: false, controlAllowed: false });
  await r.answer();
  const first = r.udp();
  r.udpReady(first);
  await r.udpLive(BUDGET_MS);
  expect(r.posts("control")).toEqual([]);
  r.viewer.dispose();
});

it("an unrelated state report while waiting does not end the wait", async () => {
  const r = await rig();
  r.viewer.control();
  r.deliver({ type: "state", session, serverTime: Date.now(), streamGeneration: 1 });
  expect(r.viewer.state.pending).toBe(true);
  await r.answer();
  const first = r.udp();
  r.udpReady(first);
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: first, ...stamp }]);
  r.viewer.dispose();
});

it("a first UDP picture near the deadline has a bounded confirmation interval", async () => {
  for (const [delay, accepted] of [[100, true], [550, false]] as const) {
    const r = await rig();
    r.viewer.control();
    await r.live(1700);
    await r.answer();
    const sequence = r.udp(); // First paint at 1950 ms.
    await vi.advanceTimersByTimeAsync(delay);
    r.udpReady(sequence);
    expect(r.posts("control")).toHaveLength(accepted ? 1 : 0);
    expect(r.viewer.state.rtcVideoActive).toBe(accepted);
    r.viewer.dispose();
  }
});

it("late UDP confirmations cannot revive a Start click after the negotiation deadline", async () => {
  const r = await rig();
  r.viewer.control();
  await r.answer();
  const first = r.udp();
  r.deliver({ type: "frame-ready", ...stamp, streamGeneration: 1, frameSequence: first, expiresAt: baseJoin.serverTime + 100 });
  await vi.advanceTimersByTimeAsync(BUDGET_MS);
  r.udpReady(r.udp());
  expect(r.posts("control")).toEqual([]);
  expect(r.viewer.state.pending).toBe(false);
  r.viewer.dispose();
});

it("a UDP picture that is presented but never confirmed ends the request with the fallback reason, and the next click works on TCP", async () => {
  const r = await rig();
  r.viewer.control();
  await r.answer();
  r.udp();
  expect(r.viewer.state).toMatchObject({ pending: true, rtcVideoActive: true });
  // No frame-ready ever arrives: the viewer retires the UDP picture itself.
  await vi.advanceTimersByTimeAsync(3000);
  expect(r.posts("control")).toEqual([]);
  expect(r.viewer.state).toMatchObject({ pending: false, controlling: false, rtcVideoActive: false, reason: "screen_transport_fallback" });
  // The Host restarts TCP on a new generation; an ordinary click then takes control.
  r.deliver({ type: "state", session, serverTime: Date.now(), streamGeneration: 2 });
  r.tcpStream(2);
  const sequence = r.tcp();
  r.viewer.control();
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: sequence, ...stamp }]);
  r.viewer.dispose();
});

it("a UDP picture retired without a failure report still ends the held request, and later state reports do not bring it back", async () => {
  const r = await rig();
  r.viewer.control();
  await r.answer();
  r.udp();
  expect(r.viewer.state).toMatchObject({ pending: true, rtcVideoActive: true });
  // The stream leaves its size contract: the receiver retires it on the spot and reports no failure stage.
  r.present({ width: 1280, height: 300 });
  expect(r.viewer.state).toMatchObject({ pending: false, controlling: false, rtcVideoActive: false, reason: "screen_transport_fallback" });
  r.deliver({ type: "state", session, serverTime: Date.now(), streamGeneration: 2 });
  expect(r.viewer.state.pending).toBe(false);
  r.tcpStream(2);
  const sequence = r.tcp();
  await vi.advanceTimersByTimeAsync(BUDGET_MS * 2);
  expect(r.posts("control")).toEqual([]);
  r.tcp();
  r.viewer.control();
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: sequence + 1, ...stamp }]);
  r.viewer.dispose();
});

it("a TCP picture that went stale by the deadline drops the request instead of asking against old video", async () => {
  const r = await rig();
  r.viewer.control();
  // No further TCP frames: the picture's two seconds of freshness run out with the budget.
  await vi.advanceTimersByTimeAsync(BUDGET_MS + 250);
  expect(r.posts("control")).toEqual([]);
  expect(r.viewer.state).toMatchObject({ pending: false, controlling: false, fresh: false });
  r.viewer.dispose();
});

it("the Host turning UDP off while waiting sends the request on TCP at once", async () => {
  const r = await rig();
  r.viewer.control();
  await r.live(250);
  r.viewer.setRoute("tcp_default", { udpRequested: false });
  expect(r.posts("control")).toEqual([{ type: "control", frameSequence: 2, ...stamp }]);
  expect(r.viewer.state).toMatchObject({ pending: true, rtcProgress: "not_negotiated" });
  r.viewer.dispose();
});

it("disposing while waiting leaves no timer behind and sends nothing", async () => {
  const r = await rig();
  r.viewer.control();
  const before = r.posted.length;
  r.viewer.dispose();
  // At once, not after the deadline has had its chance to run.
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(BUDGET_MS * 2);
  expect(vi.getTimerCount()).toBe(0);
  expect(r.posted.slice(before).map(message => message.type)).toEqual(["disconnect"]);
});

it("a failed UDP attempt retries on its timer during an active TCP lease without needing release or manual refresh", async () => {
  const r = await rig();
  await r.refuse("screen_rtc_answer_unavailable");
  r.allowRequests();
  r.tcp();
  r.viewer.control();
  r.grant(leaseOf("t"), 2, "tcp");
  const prepares = () => r.requests.filter(request => request.type === "prepare").length;
  const during = prepares();
  // Even without releasing control, keep TCP fresh while the retry timer schedules the next UDP attempt.
  for (let i = 0; i < 6; i++) {
    await vi.advanceTimersByTimeAsync(1_000);
    r.tcp(2);
  }
  expect(r.viewer.state.controlling).toBe(true);
  expect(prepares()).toBeGreaterThan(during);
  expect(r.viewer.state.rtcProgress).toBe("trying");
  r.viewer.dispose();
});
