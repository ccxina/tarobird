import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenJoin, ScreenStatus } from "../../src/client-protocol/remote-screen.js";
import { SCREEN_RTC_INPUT_CHANNEL, SCREEN_RTC_SEQUENCE_START } from "../../src/client-protocol/screen-rtc.js";
import { writeScreenFrame } from "../../src/client-protocol/screen-wire.js";
import type { HubConnection } from "../src/connection.js";
import { setLocale } from "../src/i18n.js";
import { RemoteScreenPanel } from "../src/RemoteScreenPanel.js";
import { RemoteScreenViewer, type ViewerState } from "../src/remote-screen-viewer.js";
import { resolveScreenAudioAvailability, screenAudioReasonLabel } from "../src/screen-audio-prefs.js";
import {
  DEFAULT_SCREEN_TRANSPORT_PREFERENCE,
  SCREEN_TRANSPORT_PREFERENCE_STORAGE_KEY,
  canRetryUdpIssue,
  normalizeScreenTransportPreference,
  readScreenTransportPreference,
  resolveEffectiveScreenTransport,
  resolveHostUdpAvailability,
  transportCurrentPathSummary,
  transportHeaderPillLabel,
  transportOptionDescriptors,
  transportPreferenceLabel,
  transportStatusBadgeLabel,
  transportSwitchHelpLabel,
  transportUdpNoticeLabel,
  writeScreenTransportPreference,
  type ScreenTransportPreference,
} from "../src/screen-transport-preference.js";
import type { ScreenViewerPort, ScreenViewerTransport } from "../src/screen-viewer-transport.js";

const mobileApp = vi.hoisted(() => ({ value: false }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => mobileApp.value, getPlatform: () => mobileApp.value ? "ios" : "web" } }));
vi.mock("../src/mobile-screen-viewer-transport.js", () => ({
  isMobileScreenApp: () => mobileApp.value,
  mobileScreenViewerTransport: vi.fn(),
  screenViewerFlight: vi.fn(async () => 3),
}));
vi.mock("../src/use-screen-fullscreen.js", () => ({
  useScreenFullscreen: () => ({ active: false, supported: false, error: undefined, toggle: vi.fn(), exit: vi.fn(async () => true) }),
}));
vi.mock("../src/use-screen-mobile-lifecycle.js", () => ({
  useScreenMobileLifecycle: () => true,
}));

function memoryStorage(initial?: Record<string, string>) {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    raw: () => data.get(SCREEN_TRANSPORT_PREFERENCE_STORAGE_KEY),
  };
}

describe("screen transport preference persistence & Scheme C resolvers", () => {
  beforeEach(() => { setLocale("zh"); });
  afterEach(() => { setLocale("zh"); });

  it("defaults to auto and isolates saved preferences per Host on this device", () => {
    const store = memoryStorage();
    expect(readScreenTransportPreference("host-a", store)).toBe(DEFAULT_SCREEN_TRANSPORT_PREFERENCE);
    expect(readScreenTransportPreference("", store)).toBe("auto");

    writeScreenTransportPreference("host-a", "tcp", store);
    writeScreenTransportPreference("host-b", "udp", store);
    expect(readScreenTransportPreference("host-a", store)).toBe("tcp");
    expect(readScreenTransportPreference("host-b", store)).toBe("udp");
    expect(readScreenTransportPreference("host-c", store)).toBe("auto");
  });

  it("normalizes corrupted or invalid storage values safely", () => {
    expect(normalizeScreenTransportPreference("bad")).toBe("auto");
    expect(normalizeScreenTransportPreference(null)).toBe("auto");
    const broken = memoryStorage({ [SCREEN_TRANSPORT_PREFERENCE_STORAGE_KEY]: "{not-json" });
    expect(readScreenTransportPreference("host-a", broken)).toBe("auto");
    const invalid = memoryStorage({ [SCREEN_TRANSPORT_PREFERENCE_STORAGE_KEY]: JSON.stringify({ "host-a": "quic", "host-b": "tcp" }) });
    expect(readScreenTransportPreference("host-a", invalid)).toBe("auto");
    expect(readScreenTransportPreference("host-b", invalid)).toBe("tcp");
  });

  it("uses Scheme C option labels, path summary line, and zh/en/ja handover help", () => {
    const avail = resolveHostUdpAvailability({ hostUdpBoostAvailable: true, status: { udpStatus: { enabled: true, state: "connected", route: "udp_lan_direct" } } });
    const opts = transportOptionDescriptors(avail);
    expect(opts.map(o => o.label)).toEqual(["自动（推荐）", "UDP（低延迟）", "TCP（稳定）"]);
    expect(transportPreferenceLabel("udp")).toBe("UDP（低延迟）");
    expect(transportPreferenceLabel("tcp")).toBe("TCP（稳定）");

    const udpBehavior = resolveEffectiveScreenTransport({
      preference: "auto",
      hostUdpAvailability: avail,
      sessionState: "controlling",
      udpConnected: true,
      rtcProgress: "trying",
    });
    expect(transportStatusBadgeLabel({ preference: "auto", behavior: udpBehavior, route: "udp_lan_direct" })).toBe("UDP 直连");
    expect(transportHeaderPillLabel({ preference: "auto", behavior: udpBehavior, route: "udp_lan_direct" })).toBe("已连通 UDP · 直连");
    const summary = transportCurrentPathSummary({
      preference: "auto",
      behavior: udpBehavior,
      route: "udp_lan_direct",
      inputTransport: "udp_datachannel",
    });
    expect(summary.pathText).toBe("当前路径：局域网直连（输入走 DataChannel）");
    // Auto has no quality gate yet (#747, separate work): the line reports the connection, not a quality verdict.
    expect(summary.statusText).toBe("UDP 已连通");
    expect(summary.statusTone).toBe("ok");
    expect(opts[0].description).toBe("UDP 连通后自动升级，连不通时留在 TCP");

    const failedBehavior = resolveEffectiveScreenTransport({
      preference: "udp",
      hostUdpAvailability: avail,
      sessionState: "viewing",
      udpConnected: false,
      rtcProgress: "ice",
      rtcAttemptActive: false,
    });
    expect(failedBehavior.udpIssue).toBe("ice");
    expect(canRetryUdpIssue("ice")).toBe(true);
    const failedSummary = transportCurrentPathSummary({ preference: "udp", behavior: failedBehavior, route: "tcp_lan_direct" });
    expect(failedSummary.statusText).toBe("当前走 TCP");
    expect(failedSummary.statusTone).toBe("warn");

    // Preserve #796 review safeguard: only promise control-safe switching when rtcHandover is negotiated.
    for (const [locale, safe, unsafe] of [
      ["zh", "切换立即生效，保持控制不断开 · 按本机+主机记住", "控制中切换可能会停止控制，需要重新开始控制；按设备与主机记住选择。"],
      ["en", "Applies immediately without dropping control · Remembered per device & Host", "Switching during control may stop it; start control again afterwards. Remembered per device and Host."],
      ["ja", "操作を中断せず即座に反映 · デバイスとホストごとに記憶", "操作中に切り替えると操作が停止することがあり、その場合は再度操作を開始してください。デバイスとホストごとに記憶されます。"],
    ] as const) {
      setLocale(locale);
      expect(transportSwitchHelpLabel(true)).toBe(safe);
      expect(transportSwitchHelpLabel(false)).toBe(unsafe);
      expect(transportSwitchHelpLabel(false)).not.toMatch(/不断开|without dropping|中断せず/);
    }
  });

  it("reports audio unavailable with 「已选 TCP」 when viewer selects TCP across zh/en/ja", () => {
    const avail = resolveScreenAudioAvailability({
      hostAudioAvailable: true,
      audioStatus: { allowed: true, targetSupported: true },
      desktopOnline: true,
      udpEnabled: true,
      transportPreference: "tcp",
      connected: true,
      udpConnected: false,
      rtcProgress: "waiting",
    });
    expect(avail).toEqual({ available: false, reasonCode: "tcp_selected" });
    for (const [locale, expected] of [
      ["zh", "当前已选 TCP，声音仅在 UDP 下可用"],
      ["en", "TCP is selected; sound is only available over UDP"],
      ["ja", "TCP を選択中です。音声は UDP でのみ利用できます"],
    ] as const) {
      setLocale(locale);
      expect(screenAudioReasonLabel("tcp_selected")).toBe(expected);
    }
  });
});

// Synthetic RemoteScreenViewer + ScreenRtcReceiver harness for viewer-side switching,
// and all 4 main interaction guarantees.
const display = { id: "display", nativeId: "1", name: "Display", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const };
const session = { id: "screen_switch", desktopId: "desktop_switch", deviceId: "viewer_switch", deviceName: "Viewer", generation: "generation_switch", display, controlAllowed: true, state: "viewing" as const, createdAt: 1 };
const baseJoin: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 2, serverTime: 1, rtc: true, rtcInput: true };
const stamp = { sessionId: session.id, generation: session.generation };
const sdp = (direction: "recvonly" | "sendonly", withAudio = false) => [
  "v=0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  `a=${direction}`,
  `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`,
  "a=candidate:1 1 udp 1 127.0.0.1 5555 typ host",
  ...(withAudio ? ["m=audio 9 UDP/TLS/RTP/SAVPF 111", `a=${direction}`] : []),
].join("\n");
const leaseOf = (letter: string) => ({ id: letter.repeat(43), expiresAt: Date.now() + 6000, challenge: "h".repeat(43), challengeExpiresAt: Date.now() + 3000 });

async function viewerRig(
  initialPreference: ScreenTransportPreference = "auto",
  opts: { rtcHandover?: boolean; rtcAudio?: boolean; audioEnabled?: boolean; inputFocused?: () => boolean } = {},
) {
  const posted: Record<string, unknown>[] = [];
  const states: ViewerState[] = [];
  const requests: Record<string, unknown>[] = [];
  const dcMessages: Record<string, unknown>[] = [];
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

  let dc: { label: string; readyState: string; bufferedAmount: number; onopen?: () => void; onclose?: () => void; onerror?: () => void; send: (text: string) => void; close: () => void } | undefined;
  let presented: VideoFrameRequestCallback | undefined;
  let onTrack: ((event: { track: { kind: string; readyState?: string; onmute?: (() => void) | null } }) => void) | undefined;
  const video = {
    style: {}, srcObject: null, muted: false, playsInline: false, autoplay: false, readyState: 2,
    play: async () => {}, remove: () => {},
    requestVideoFrameCallback: (callback: VideoFrameRequestCallback) => { presented = callback; return 1; },
    cancelVideoFrameCallback: () => { presented = undefined; },
  } as unknown as HTMLVideoElement;
  const audioEl = {
    srcObject: null as unknown, muted: true, autoplay: false,
    play: vi.fn(async () => {}),
    pause: vi.fn(),
    remove: vi.fn(),
  } as unknown as HTMLAudioElement & { play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn> };

  class Peer {
    iceGatheringState = "complete";
    connectionState = "connected";
    iceConnectionState = "connected";
    localDescription?: RTCSessionDescriptionInit;
    set ontrack(fn: typeof onTrack) { onTrack = fn; }
    get ontrack() { return onTrack; }
    addTransceiver = () => ({ setCodecPreferences: () => {} });
    createDataChannel = () => {
      dc = {
        label: SCREEN_RTC_INPUT_CHANNEL,
        readyState: "connecting",
        bufferedAmount: 0,
        send: text => { dcMessages.push(JSON.parse(text)); },
        close: () => { if (dc) dc.readyState = "closed"; },
      };
      return dc;
    };
    createOffer = async () => ({ type: "offer", sdp: sdp("recvonly", opts.rtcAudio) });
    setLocalDescription = async (value: RTCSessionDescriptionInit) => { this.localDescription = value; };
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
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { constructor(readonly tracks: unknown[]) {} getAudioTracks() { return this.tracks; } });
  vi.stubGlobal("RTCRtpReceiver", {
    getCapabilities: (kind: string) => kind === "audio"
      ? { codecs: [{ mimeType: "audio/opus" }] }
      : { codecs: [{ mimeType: "video/H264", sdpFmtpLine: "packetization-mode=1;profile-level-id=640034" }] },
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
  const frames: Array<() => void> = [];
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => { frames.push(callback); return frames.length; });

  let nonceIndex = 0;
  let activeNonce = "";
  const offers: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  const rtcSignaling = {
    request: async (request: Record<string, unknown>) => {
      requests.push(request);
      if (request.type === "close") return { ok: true };
      if (request.type === "audio") return { allowed: true, active: request.enabled === true };
      if (request.type === "prepare") {
        activeNonce = String.fromCharCode(97 + ((++nonceIndex) % 26)).repeat(43);
        return { nonce: activeNonce, mode: request.mode };
      }
      return new Promise((resolve, reject) => { offers.push({ resolve, reject }); });
    },
    signOffer: async () => "A".repeat(86) + "==",
    verifyAnswer: () => true,
  };

  const surface = {
    width: 1280, height: 720, focus: vi.fn(),
    getContext: () => ({ drawImage: vi.fn() }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  } as unknown as HTMLCanvasElement & { focus: ReturnType<typeof vi.fn> };

  const join: ScreenJoin = {
    ...baseJoin,
    serverTime: Date.now(),
    ...(opts.rtcHandover ? { rtcHandover: true } : {}),
    ...(opts.rtcAudio ? { rtcAudio: true } : {}),
  } as ScreenJoin;
  const viewer = new RemoteScreenViewer(join, surface, state => states.push(state), {
    transport,
    inputActive: opts.inputFocused ?? (() => true),
    videoElement: video,
    audioElement: audioEl,
    audioEnabled: opts.audioEnabled,
    rtcSignaling,
    routeHint: "tcp_lan_direct",
    udpRequested: true,
    serverTimeOffsetMs: 0,
    transportPreference: initialPreference,
  });
  await viewer.open({});
  attach();

  let tcpSequence = 0, tcpGeneration = 1, udpIndex = 0;
  const api = {
    viewer, posted, states, requests, dcMessages, audioEl,
    deliver: (message: unknown) => deliver(message),
    posts: (type: string) => posted.filter(m => m.type === type),
    rtcCloseCount: () => requests.filter(r => r.type === "close").length,
    rtcPrepareCount: () => requests.filter(r => r.type === "prepare").length,
    tcpStream(generation: number) {
      tcpGeneration = generation;
      deliver({ type: "stream", streamGeneration: generation, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } });
    },
    tcp(latencyMs = 20) {
      const sequence = ++tcpSequence;
      const captureMs = Date.now() - latencyMs;
      deliver(writeScreenFrame({ key: true, codec: "vp8", sequence, geometryRevision: 1, streamGeneration: tcpGeneration, captureMs, width: 1280, height: 720 }, new Uint8Array([1, 2, 3])).buffer);
      decoded({ timestamp: sequence, close() {} });
      for (const cb of frames.splice(0)) cb();
      deliver({ type: "frame-ready", ...stamp, streamGeneration: tcpGeneration, frameSequence: sequence, expiresAt: Date.now() + 60_000 });
      return sequence;
    },
    async answer() {
      for (const offer of offers.splice(0)) offer.resolve({ sdp: sdp("sendonly", opts.rtcAudio), signature: "A".repeat(86) + "==" });
      await vi.advanceTimersByTimeAsync(250);
    },
    attachAudioTrack() {
      onTrack?.({ track: { kind: "audio", readyState: "live", onmute: null } });
    },
    udp(streamGeneration: number, latencyMs = 15, confirmReady = true) {
      const sequence = SCREEN_RTC_SEQUENCE_START + (++udpIndex);
      const rtpTimestamp = 100 * udpIndex;
      const captureMs = Date.now() - latencyMs;
      deliver({ type: "rtc-frame", ...stamp, nonce: activeNonce, streamGeneration, frameSequence: sequence, rtpTimestamp, captureMs });
      presented?.(performance.now(), { rtpTimestamp, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
      if (confirmReady) {
        deliver({ type: "frame-ready", ...stamp, streamGeneration, frameSequence: sequence, expiresAt: Date.now() + 60_000 });
      }
      return sequence;
    },
    openDc() {
      if (!dc) throw new Error("no data channel");
      dc.readyState = "open";
      dc.onopen?.();
    },
    closeDc() {
      if (!dc) throw new Error("no data channel");
      dc.readyState = "closed";
      dc.onclose?.();
    },
    grant(lease: ReturnType<typeof leaseOf>, streamGeneration: number, path: "tcp" | "udp") {
      if (path === "tcp") {
        api.tcpStream(streamGeneration);
        deliver({ type: "state", session: { ...session, state: "controlling" }, streamGeneration, serverTime: Date.now(), lease });
        api.tcp();
      } else {
        deliver({ type: "state", session: { ...session, state: "controlling" }, streamGeneration, serverTime: Date.now(), lease });
        api.udp(streamGeneration);
      }
    },
    dropLease(streamGeneration: number, reason: string) {
      deliver({ type: "state", session: { ...session, state: "viewing", reason }, streamGeneration, serverTime: Date.now() });
    },
  };
  api.tcpStream(1);
  api.tcp();
  return api;
}

describe("RemoteScreenViewer transport selector & main interactions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T10:00:00.000Z"));
    vi.stubGlobal("document", {
      visibilityState: "visible",
      hasFocus: () => true,
      createElement: () => ({ style: {}, setAttribute: () => {}, remove: () => {} }),
      body: { append: () => {} },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("interaction 1 (#786): on legacy Host without rtcHandover, explicit UDP and retryUdp are blocked during bounded auto-resume", async () => {
    const r = await viewerRig("tcp", { rtcHandover: false });
    r.viewer.control();
    r.grant(leaseOf("r"), 2, "tcp");
    expect(r.viewer.state.controlling).toBe(true);

    // Trigger an allowlisted involuntary control loss -> #786 auto-resume arms.
    r.dropLease(2, "screen_frame_stale");
    expect(r.viewer.state.autoResuming).toBe(true);
    expect(r.rtcPrepareCount()).toBe(0);

    // Explicit switch to UDP and retryUdp MUST NOT start UDP while auto-resume is active on legacy Host.
    r.viewer.setTransportPreference("udp");
    await vi.advanceTimersByTimeAsync(10);
    expect(r.rtcPrepareCount()).toBe(0);
    expect(r.viewer.retryUdp()).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(r.rtcPrepareCount()).toBe(0);
    r.viewer.dispose();
  });

  it("interaction 2 (Stop): calling release() never synchronously starts or restarts UDP", async () => {
    const r = await viewerRig("auto", { rtcHandover: false });
    r.viewer.control();
    r.grant(leaseOf("s"), 2, "tcp");
    const preparesBeforeStop = r.rtcPrepareCount();

    r.viewer.release();
    expect(r.viewer.state.controlling).toBe(false);
    expect(r.rtcPrepareCount()).toBe(preparesBeforeStop);
    r.viewer.dispose();
  });

  it("interaction 3 (DC disconnect): routes through main handover (rtcHandover=true) and main pauseDataChannelControl + #786 auto-resume (rtcHandover=false)", async () => {
    // 1) Handover Host: DC close hands input to TCP while keeping control.
    const handover = await viewerRig("udp", { rtcHandover: true });
    await vi.advanceTimersByTimeAsync(1);
    await handover.answer();
    handover.udp(1);
    handover.openDc();
    handover.viewer.control();
    handover.grant(leaseOf("d"), 2, "udp");
    expect(handover.viewer.state).toMatchObject({ controlling: true, inputTransport: "udp_datachannel" });

    handover.closeDc();
    expect(handover.viewer.state).toMatchObject({ controlling: true, inputTransport: "tcp" });
    expect(handover.posts("release")).toEqual([]);
    handover.viewer.dispose();

    // 2) Legacy Host: DC close records lastAutoRelease AND arms #786 bounded auto-resume.
    const legacy = await viewerRig("udp", { rtcHandover: false });
    await vi.advanceTimersByTimeAsync(1);
    await legacy.answer();
    legacy.udp(1);
    legacy.openDc();
    legacy.viewer.control();
    legacy.grant(leaseOf("l"), 2, "udp");
    expect(legacy.viewer.state).toMatchObject({ controlling: true, inputTransport: "udp_datachannel" });

    legacy.closeDc();
    expect(legacy.viewer.state.controlling).toBe(false);
    expect(legacy.viewer.state.lastAutoRelease?.reason).toBe("screen_transport_fallback");
    expect(legacy.viewer.state.autoResuming).toBe(true);
    expect(legacy.posts("release")).toHaveLength(1);
    legacy.viewer.dispose();
  });

  it("interaction 4 (Audio on TCP): switching UDP -> TCP runs main fallback mute path, silences audio element, and preserves control on handover Host", async () => {
    const r = await viewerRig("udp", { rtcHandover: true, rtcAudio: true, audioEnabled: true });
    await vi.advanceTimersByTimeAsync(1);
    await r.answer();
    r.attachAudioTrack();
    r.udp(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(r.viewer.state.audioActive).toBe(true);
    expect(r.audioEl.muted).toBe(false);

    r.viewer.control();
    r.grant(leaseOf("u"), 2, "udp");
    expect(r.viewer.state.controlling).toBe(true);

    // Switch to TCP -> sound goes through main fallback mute path; control survives handover.
    r.viewer.setTransportPreference("tcp");
    await vi.advanceTimersByTimeAsync(1);
    expect(r.viewer.state.transportPreference).toBe("tcp");
    expect(r.viewer.state.audioActive).toBe(false);
    expect(r.viewer.state.rtcHasAudio).toBe(false);
    expect(r.viewer.state.metrics?.udpConnected).toBe(false);
    expect(r.audioEl.muted).toBe(true);
    expect(r.audioEl.srcObject).toBeNull();
    expect(r.rtcCloseCount()).toBeGreaterThanOrEqual(1);
    expect(r.viewer.state.controlling).toBe(true);
    expect(r.posts("release")).toEqual([]);
    r.viewer.dispose();
  });

  it("without rtcHandover, switching tcp -> auto waits until control ends while tcp -> udp settles control on UDP takeover", async () => {
    const r = await viewerRig("tcp", { rtcHandover: false });
    expect(r.viewer.state.transportHandover).toBe(false);
    r.viewer.control();
    r.grant(leaseOf("t"), 2, "tcp");
    expect(r.viewer.state).toMatchObject({ controlling: true, inputTransport: "tcp" });

    r.viewer.setTransportPreference("auto");
    await vi.advanceTimersByTimeAsync(1);
    expect(r.rtcPrepareCount()).toBe(0);
    expect(r.viewer.state.controlling).toBe(true);

    expect(r.viewer.input({ kind: "key", code: "KeyH", down: true })).toBe(true);
    r.viewer.setTransportPreference("udp");
    await vi.advanceTimersByTimeAsync(1);
    expect(r.rtcPrepareCount()).toBe(1);
    await r.answer();
    r.udp(2);
    expect(r.posts("input").map(m => [(m.event as { code: string }).code, (m.event as { down: boolean }).down])).toEqual([
      ["KeyH", true],
      ["KeyH", false],
    ]);
    expect(r.posts("release")).toHaveLength(1);
    expect(r.viewer.state).toMatchObject({ controlling: false, pending: false });
    r.viewer.dispose();
  });
});

describe("RemoteScreenViewer Auto quality gate (#747 m1)", () => {
  beforeEach(() => {
    // Date and performance advance together so capture-to-present latency stays what the rig sets.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    vi.setSystemTime(new Date("2026-12-11T10:00:00.000Z"));
    vi.stubGlobal("document", {
      visibilityState: "visible",
      hasFocus: () => true,
      createElement: () => ({ style: {}, setAttribute: () => {}, remove: () => {} }),
      body: { append: () => {} },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A TCP baseline, then UDP connected at `udpGeneration`. */
  async function onUdp(preference: ScreenTransportPreference, opts: { rtcHandover?: boolean } = {}) {
    const r = await viewerRig(preference, opts);
    for (let i = 0; i < 10; i++) r.tcp(20);
    await vi.advanceTimersByTimeAsync(1);
    await r.answer();
    r.udp(1, 15);
    expect(r.viewer.state.metrics?.udpConnected).toBe(true);
    return r;
  }
  /** 41 UDP frames over 5 s at `latencyMs` each. */
  async function slowUdp(r: Awaited<ReturnType<typeof viewerRig>>, generation: number, latencyMs: number) {
    for (let i = 0; i < 41; i++) {
      r.udp(generation, latencyMs);
      await vi.advanceTimersByTimeAsync(125);
    }
  }

  it("Auto returns to TCP when UDP is clearly slower, says why, and holds UDP off until retryAtMs", async () => {
    const r = await onUdp("auto", { rtcHandover: true });
    const prepares = r.rtcPrepareCount();
    await slowUdp(r, 1, 400);

    const gate = r.viewer.state.transportGate;
    expect(gate).toMatchObject({ reason: "udp_slower", udpMs: 400, tcpMs: 20 });
    // Demotion fires once both halves of the 5 s window are slow, before the feed loop ends.
    expect(gate!.retryAtMs - performance.now()).toBeGreaterThan(58_000);
    expect(gate!.retryAtMs - performance.now()).toBeLessThanOrEqual(60_000);
    expect(r.viewer.state.metrics?.udpConnected).toBe(false);
    expect(r.viewer.state.transportPreference).toBe("auto");
    expect(r.rtcCloseCount()).toBeGreaterThanOrEqual(1);

    // The Host restarts TCP; neither the new stream, TCP paints nor the 250 ms timer start UDP during the hold.
    r.tcpStream(2);
    r.tcp(20);
    await vi.advanceTimersByTimeAsync(gate!.retryAtMs - performance.now() - 300);
    r.tcp(20);
    expect(r.rtcPrepareCount()).toBe(prepares);
    expect(r.viewer.state.transportGate).toEqual(gate);

    // After retryAtMs the 250 ms viewer timer tries UDP again by itself.
    await vi.advanceTimersByTimeAsync(600);
    expect(r.rtcPrepareCount()).toBe(prepares + 1);
    await r.answer();
    r.udp(2, 15);
    expect(r.viewer.state.metrics?.udpConnected).toBe(true);
    expect(r.viewer.state.transportGate).toBeUndefined();

    // Still slow: the second demotion holds for 180 s.
    await slowUdp(r, 2, 400);
    const second = r.viewer.state.transportGate;
    expect(second?.reason).toBe("udp_slower");
    expect(second!.retryAtMs - performance.now()).toBeGreaterThan(178_000);
    expect(second!.retryAtMs - performance.now()).toBeLessThanOrEqual(180_000);
    r.viewer.dispose();
  });

  it("keeps control on a control-safe Host when Auto returns to TCP", async () => {
    const r = await onUdp("auto", { rtcHandover: true });
    r.viewer.control();
    r.grant(leaseOf("g"), 2, "udp");
    expect(r.viewer.state.controlling).toBe(true);
    await slowUdp(r, 2, 400);
    expect(r.viewer.state.transportGate?.reason).toBe("udp_slower");
    expect(r.viewer.state.controlling).toBe(true);
    expect(r.posts("release")).toEqual([]);
    r.viewer.dispose();
  });

  it("explicit UDP is never demoted by the gate", async () => {
    const r = await onUdp("udp", { rtcHandover: true });
    const closes = r.rtcCloseCount();
    await slowUdp(r, 1, 400);
    expect(r.viewer.state.transportGate).toBeUndefined();
    expect(r.viewer.state.metrics?.udpConnected).toBe(true);
    expect(r.rtcCloseCount()).toBe(closes);
    r.viewer.dispose();
  });

  it("does not demote when UDP is not clearly slower than TCP", async () => {
    const r = await onUdp("auto", { rtcHandover: true });
    await slowUdp(r, 1, 140);
    expect(r.viewer.state.transportGate).toBeUndefined();
    expect(r.viewer.state.metrics?.udpConnected).toBe(true);
    r.viewer.dispose();
  });

  it("changing the preference clears the gate and lets Auto try UDP at once", async () => {
    const r = await onUdp("auto", { rtcHandover: true });
    await slowUdp(r, 1, 400);
    expect(r.viewer.state.transportGate).toBeDefined();
    r.tcpStream(2);
    r.tcp(20);

    r.viewer.setTransportPreference("tcp");
    expect(r.viewer.state.transportGate).toBeUndefined();
    const prepares = r.rtcPrepareCount();
    r.viewer.setTransportPreference("auto");
    await vi.advanceTimersByTimeAsync(1);
    expect(r.rtcPrepareCount()).toBe(prepares + 1);
    expect(r.viewer.state.transportGate).toBeUndefined();
    r.viewer.dispose();
  });

  it("choosing UDP during the hold clears the gate and starts UDP", async () => {
    const r = await onUdp("auto", { rtcHandover: true });
    await slowUdp(r, 1, 400);
    r.tcpStream(2);
    r.tcp(20);
    const prepares = r.rtcPrepareCount();
    r.viewer.setTransportPreference("udp");
    await vi.advanceTimersByTimeAsync(1);
    expect(r.viewer.state.transportGate).toBeUndefined();
    expect(r.rtcPrepareCount()).toBe(prepares + 1);
    r.viewer.dispose();
  });
});

describe("RemoteScreenPanel Scheme C transport UI & audio TCP label integration", () => {
  let root: Root | undefined;
  let container: HTMLElement;
  let storageMap: Map<string, string>;

  beforeEach(() => {
    vi.useFakeTimers();
    setLocale("zh");
    storageMap = new Map();
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.defineProperty(dom.document, "visibilityState", { value: "visible", configurable: true });
    Object.defineProperty(dom.document, "hasFocus", { value: () => true, configurable: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("Element", dom.Element);
    vi.stubGlobal("HTMLElement", dom.HTMLElement);
    vi.stubGlobal("HTMLButtonElement", dom.HTMLButtonElement);
    vi.stubGlobal("HTMLInputElement", dom.HTMLInputElement);
    vi.stubGlobal("Node", dom.Node);
    vi.stubGlobal("Event", dom.Event);
    vi.stubGlobal("MouseEvent", dom.MouseEvent);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    });
    container = dom.document.getElementById("root") as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = undefined;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders Scheme C title/options/path line and updates audio button tooltip & popover to explain 「已选 TCP」 when TCP is chosen", async () => {
    const status: ScreenStatus = {
      supported: true,
      enabled: true,
      canManage: true,
      permission: "control",
      desktop: { desktopId: "d1", instanceId: "i1", loginSession: "s1", platform: "macos", capture: "granted", accessibility: true, locked: false, displays: [display] },
      sessions: [],
      serverTime: Date.now(),
      udpStatus: { enabled: true, state: "connected", route: "udp_lan_direct", tcpRoute: "tcp_lan_direct" },
      audioStatus: { allowed: true, targetSupported: true },
    };
    const conn = {
      subscribe: () => () => {},
      identity: { hubPublicKey: "host-scheme-c" },
      state: {
        status: "online",
        screenAvailable: true,
        screenQualityAvailable: true,
        screenAudioAvailable: true,
        screenUdpBoostAvailable: true,
        route: { name: "Direct", url: "http://127.0.0.1:8788" },
      },
      screenStatus: async () => status,
      screenOpen: async () => { throw new Error("unused"); },
      screenStop: async () => {},
    } as unknown as HubConnection;

    await act(async () => {
      root!.render(createElement(RemoteScreenPanel, { connection: conn, hostName: "macmini", visible: true, close: () => {}, openSettings: () => {} }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    const trigger = container.querySelector<HTMLButtonElement>('button[data-screen-transport="trigger"]');
    expect(trigger).toBeTruthy();
    await act(async () => { trigger!.click(); });

    const popover = container.querySelector('.screen-transport-popover');
    expect(popover?.textContent).toContain("传输通道与切换");
    expect(popover?.textContent).toContain("当前路径：");
    expect(popover?.textContent).toContain("自动（推荐）");
    expect(popover?.textContent).toContain("UDP（低延迟）");
    expect(popover?.textContent).toContain("TCP（稳定）");

    // Select TCP -> audio button immediately explains 「已选 TCP」.
    const tcpBtn = container.querySelector<HTMLButtonElement>('button[data-transport-option="tcp"]');
    expect(tcpBtn).toBeTruthy();
    await act(async () => { tcpBtn!.click(); });

    const audioBtn = container.querySelector<HTMLButtonElement>('button[data-screen-audio="toggle"]');
    expect(audioBtn).toBeTruthy();
    expect(audioBtn?.getAttribute("aria-disabled")).toBe("true");
    expect(audioBtn?.getAttribute("title")).toContain("已选 TCP");

    // Also verify mobile portrait renders Scheme C bottom sheet (not top dropdown) and 「声音 · 已选 TCP」.
    mobileApp.value = true;
    await act(async () => {
      root!.render(createElement(RemoteScreenPanel, { connection: conn, hostName: "macmini", visible: true, close: () => {}, openSettings: () => {} }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    const mobileAudioBtn = container.querySelector<HTMLButtonElement>('button[data-screen-audio="toggle"]');
    expect(mobileAudioBtn?.textContent).toContain("已选 TCP");
    const mobileTrigger = container.querySelector<HTMLButtonElement>('button[data-screen-transport="trigger"]');
    await act(async () => { mobileTrigger!.click(); });
    expect(container.querySelector('[data-screen-transport="sheet"]')).toBeTruthy();
    expect(container.querySelector('[data-screen-transport="backdrop"]')).toBeTruthy();
    expect(container.querySelector('.screen-transport-popover')).toBeNull();
    mobileApp.value = false;
  });
});
