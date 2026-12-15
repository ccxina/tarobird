import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScreenRtcReceiver } from "../client/src/screen-rtc-receiver.js";
import { SCREEN_RTC_HD_PROBE_MS, screenRtcApplyStartBitrate, screenRtcCodecs, screenRtcGather } from "../src/client-protocol/screen-rtc-browser.js";
import { SCREEN_MAX_CONTROL_BYTES, type ScreenJoin } from "../src/client-protocol/remote-screen.js";
import {
  SCREEN_RTC_LAN_ESTIMATE_MULTIPLE, SCREEN_RTC_LAN_GUARD, screenRtcBitrateBudget, screenRtcEstimateHints,
  screenRtcLanGuardStart, screenRtcLanGuardStep, type ScreenRtcLanGuardReport, type ScreenRtcLanGuardState,
} from "../src/client-protocol/screen-quality.js";
import { SCREEN_RTC_INPUT_CHANNEL, SCREEN_RTC_SEQUENCE_START, type ScreenRtcFrame } from "../src/client-protocol/screen-rtc.js";

const session = {
  id: "screen_fixture", generation: "generation_fixture", desktopId: "desktop_fixture", deviceId: "viewer_fixture",
  deviceName: "Fixture", state: "viewing", controlAllowed: false, createdAt: 1,
  display: { id: "display", nativeId: "1", name: "Fixture", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 },
} satisfies ScreenJoin["session"];
const join: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 2, serverTime: 1, rtc: true };
const nonce = "a".repeat(43);
const signature = "A".repeat(86) + "==";
const sdp = (direction: "recvonly" | "sendonly") => [
  "v=0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  `a=${direction}`,
  `a=fingerprint:sha-256 ${Array(32).fill("00").join(":")}`,
  "a=candidate:1 1 udp 123 127.0.0.1 5555 typ host",
].join("\n");
const stamp = (rtpTimestamp: number, attemptNonce = nonce): ScreenRtcFrame => ({
  type: "rtc-frame", sessionId: session.id, nonce: attemptNonce,
  streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START + rtpTimestamp, rtpTimestamp, captureMs: 1,
});

function fixture(currentJoin = join) {
  let callback: VideoFrameRequestCallback;
  let nextCallback = 0;
  const video = {
    style: {}, srcObject: null, setAttribute: vi.fn(), remove: vi.fn(),
    requestVideoFrameCallback: vi.fn((next: VideoFrameRequestCallback) => {
      callback = next;
      return ++nextCallback;
    }),
    cancelVideoFrameCallback: vi.fn(),
  };
  const scratchContext = { drawImage: vi.fn() };
  const scratch = { width: 0, height: 0, getContext: () => scratchContext };
  let dtlsState = "connected";
  class FakePeer {
    iceGatheringState = "complete";
    connectionState = "connected";
    localDescription?: RTCSessionDescriptionInit;
    addTransceiver = () => ({ setCodecPreferences: vi.fn() });
    createOffer = async () => ({ type: "offer", sdp: sdp("recvonly") });
    setLocalDescription = async (value: RTCSessionDescriptionInit) => { this.localDescription = value; };
    setRemoteDescription = vi.fn(async (_value: RTCSessionDescriptionInit) => {});
    close = vi.fn();
    getStats = async () => new Map<string, Record<string, string | number>>([
      ["video", { type: "inbound-rtp", kind: "video", transportId: "transport", codecId: "codec", bytesReceived: 120, framesDropped: 1 }],
      ["transport", { dtlsState, selectedCandidatePairId: "pair" }],
      ["pair", { localCandidateId: "local", remoteCandidateId: "remote" }],
      ["local", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["remote", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["codec", { mimeType: "video/VP8" }],
    ]);
  }
  const peer = new FakePeer();
  vi.stubGlobal("RTCPeerConnection", function () { return peer; });
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }] }) });
  vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: (tag: string) => tag === "video" ? video : scratch });
  let releaseClose!: () => void;
  const closeReply = new Promise<void>(resolve => { releaseClose = resolve; });
  const request = vi.fn(async (value: Record<string, unknown>) => {
    if (value.type === "prepare") return { nonce, mode: value.mode };
    if (value.type === "offer") return { sdp: sdp("sendonly"), signature };
    if (value.type === "close") return closeReply;
    throw new Error("Unexpected signaling request");
  });
  const draw = vi.fn(), receipt = vi.fn(), stats = vi.fn(), fallback = vi.fn();
  const receiver = new ScreenRtcReceiver(currentJoin, { request, signOffer: async () => signature, verifyAnswer: () => true }, draw, receipt, stats, fallback);
  const tickFrame = (rtpTimestamp: number, width = 640, height = 360) => {
    const deliver = callback;
    const meta = { rtpTimestamp, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width, height };
    deliver(performance.now(), meta);
    return () => deliver(performance.now(), meta);
  };
  return { receiver, peer, video, scratch, scratchContext, draw, receipt, stats, fallback, request, releaseClose, tickFrame,
    loseRoute: () => { dtlsState = "failed"; } };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each([true, false])("takes over only with a matching stamp and first picture (stamp first: %s)", async stampFirst => {
  const f = fixture();
  try {
    f.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    expect(f.peer.setRemoteDescription).toHaveBeenCalledOnce();
    f.receiver.receive(stamp(10, "b".repeat(43)));
    if (stampFirst) f.receiver.receive(stamp(10));
    else f.tickFrame(10);
    expect(f.draw).not.toHaveBeenCalled();
    if (stampFirst) f.tickFrame(10);
    else f.receiver.receive(stamp(10));

    expect(f.draw).toHaveBeenCalledExactlyOnceWith({ picture: stampFirst ? f.video : f.scratch, width: 640, height: 360, route: "udp_lan_direct", stamp: stamp(10) });
    expect(f.receipt).not.toHaveBeenCalled();
    expect(f.scratchContext.drawImage).toHaveBeenCalledTimes(stampFirst ? 0 : 1);

    f.tickFrame(11);
    expect(f.draw).toHaveBeenCalledTimes(2);
    f.receiver.receive(stamp(11));
    expect(f.receipt).toHaveBeenCalledExactlyOnceWith(stamp(11));
    expect(f.draw).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(50);
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});

it("matches late control stamps to recent successful paints exactly once, in sequence", async () => {
  const f = fixture();
  try {
    void f.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    f.receiver.receive(stamp(10));
    f.tickFrame(10);
    f.receiver.confirmActiveFrame();
    const shown = performance.now();
    f.tickFrame(11);
    f.tickFrame(13); // Picture 12 never appeared.
    f.draw.mockReturnValueOnce(false);
    f.tickFrame(14);
    f.tickFrame(15);
    await vi.advanceTimersByTimeAsync(120);
    f.receiver.receive(stamp(11, "b".repeat(43)));
    f.receiver.receive(stamp(12));
    expect(f.receipt).not.toHaveBeenCalled();
    f.receiver.receive(stamp(11));
    expect(f.receipt).toHaveBeenCalledExactlyOnceWith(stamp(11), false, shown);
    f.receiver.receive(stamp(11));
    f.receiver.receive(stamp(14));
    expect(f.receipt).toHaveBeenCalledOnce();
    f.receiver.receive(stamp(13));
    expect(f.receipt).toHaveBeenCalledTimes(2);
    f.tickFrame(16);
    f.tickFrame(17);
    f.receiver.receive(stamp(16));
    f.receiver.receive(stamp(15));
    expect(f.receipt).toHaveBeenCalledTimes(3);
    f.tickFrame(18);
    await vi.advanceTimersByTimeAsync(501);
    f.receiver.receive(stamp(17));
    expect(f.receipt).toHaveBeenCalledTimes(3);
    f.receiver.receive(stamp(19));
    f.receiver.receive(stamp(20));
    f.tickFrame(20);
    f.tickFrame(19);
    expect(f.draw.mock.calls.at(-1)?.[0].stamp).toBeUndefined();
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});

it("falls back to TCP once after a painted route fails and discards late frames during close", async () => {
  const f = fixture();
  try {
    f.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    f.receiver.receive(stamp(30));
    const lateFrame = f.tickFrame(30);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.stats).toHaveBeenCalledExactlyOnceWith({ bytes: 120, dropped: 1, codec: "vp8" });

    f.loseRoute();
    await vi.advanceTimersByTimeAsync(250);
    expect(f.fallback).toHaveBeenCalledOnce();
    expect(f.peer.close).toHaveBeenCalledOnce();
    expect(f.video.cancelVideoFrameCallback).toHaveBeenCalledOnce();

    lateFrame();
    f.receiver.receive(stamp(30));
    f.receiver.receive(stamp(31));
    f.receiver.stop();
    f.receiver.stop();
    f.releaseClose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.request.mock.calls.map(([request]) => request.type)).toEqual(["prepare", "offer", "close"]);
    expect(f.request.mock.calls[2]?.[0]).toEqual({ type: "close", sessionId: session.id, generation: session.generation, nonce });
    expect(f.draw).toHaveBeenCalledOnce();
    expect(f.receipt).not.toHaveBeenCalled();
    expect(f.fallback).toHaveBeenCalledOnce();
    expect(f.peer.close).toHaveBeenCalledOnce();
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});

it("keeps HD TCP until a full-size UDP picture, tolerates graceful aspect-preserving scaling, and retires on corrupt geometry", async () => {
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo: async () => ({ supported: true }) } });
  const f = fixture({ ...join, quality: "sharp" });
  try {
    f.receiver.start({ width: 3072, height: 1920 });
    await vi.advanceTimersByTimeAsync(250);
    // Before initial switch off TCP, scaled-down HD frames are ignored.
    f.receiver.receive(stamp(1));
    f.tickFrame(1, 1920, 1200);
    expect(f.draw).not.toHaveBeenCalled();
    // Full-size HD frame activates UDP.
    f.receiver.receive(stamp(2));
    f.tickFrame(2, 3072, 1920);
    expect(f.draw).toHaveBeenCalledOnce();
    // Transient aspect-preserving downscale (1920x1200 == 1.6 aspect) stays on UDP without retiring.
    f.tickFrame(3, 1920, 1200);
    expect(f.draw).toHaveBeenCalledTimes(2);
    expect(f.fallback).not.toHaveBeenCalled();
    // Corrupt aspect ratio or sub-minimum size still retires back to TCP.
    f.tickFrame(4, 1920, 720);
    expect(f.draw).toHaveBeenCalledTimes(2);
    expect(f.fallback).toHaveBeenCalledOnce();
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});

it.each([[2560, 1440], [1440, 2560]])("probes H.264 first at the actual HD stream size %i×%i", async (width, height) => {
  const f = fixture({ ...join, quality: "qhd" });
  const decodingInfo = vi.fn(async (config: MediaDecodingConfiguration) => ({
    supported: config.video?.width === width && config.video?.height === height,
  }));
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  try {
    await expect(f.receiver.start({ width, height })).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    expect(decodingInfo).toHaveBeenCalledExactlyOnceWith({
      type: "webrtc", video: expect.objectContaining({ contentType: "video/H264; profile-level-id=640033", width, height, framerate: 60 }),
    });
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ type: "prepare" }), expect.any(AbortSignal));
  } finally {
    f.receiver.stop(); f.releaseClose();
  }
});

it("falls back to probing VP8 when H.264 HD decoding is explicitly unsupported", async () => {
  const f = fixture({ ...join, quality: "qhd" });
  const decodingInfo = vi.fn(async (config: MediaDecodingConfiguration) => ({
    supported: config.video?.contentType === "video/VP8",
  }));
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  try {
    await expect(f.receiver.start({ width: 2560, height: 1440 })).resolves.toBe(true);
    expect(decodingInfo).toHaveBeenCalledTimes(2);
    expect(decodingInfo.mock.calls[0]?.[0].video?.contentType).toContain("video/H264");
    expect(decodingInfo.mock.calls[1]?.[0].video?.contentType).toBe("video/VP8");
  } finally {
    f.receiver.stop(); f.releaseClose();
  }
});

it.each(["unsupported", "timeout", "stop", "stop during retry"] as const)("keeps HD UDP idle on %s and ignores a late decoder result", async reason => {
  const f = fixture({ ...join, quality: "sharp" });
  let settles: Array<(supported: boolean) => void> = [];
  const decodingInfo = vi.fn(() => new Promise<object>(resolve => { settles.push(supported => resolve({ supported })); }));
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  try {
    const starting = f.receiver.start({ width: 3072, height: 1920 });
    expect(f.request).not.toHaveBeenCalled();
    if (reason === "stop") f.receiver.stop();
    else if (reason === "unsupported") {
      // H.264 returns unsupported, then VP8 fallback also returns unsupported.
      settles[0]!(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(decodingInfo).toHaveBeenCalledTimes(2);
      settles[1]!(false);
    } else {
      await vi.advanceTimersByTimeAsync(SCREEN_RTC_HD_PROBE_MS);
      expect(decodingInfo).toHaveBeenCalledTimes(2);
      if (reason === "stop during retry") f.receiver.stop();
      else await vi.advanceTimersByTimeAsync(SCREEN_RTC_HD_PROBE_MS);
    }
    await expect(starting).resolves.toBe(false);
    expect(decodingInfo).toHaveBeenCalledTimes(reason === "stop" ? 1 : 2);
    for (const settle of settles) settle(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    f.receiver.stop(); f.releaseClose();
  }
});

it("retries a transient HD decoder timeout and still requires a stamped full-size frame", async () => {
  const f = fixture({ ...join, quality: "qhd" });
  let settleFirst!: (value: { supported: boolean }) => void;
  const decodingInfo = vi.fn(async () => ({ supported: true }))
    .mockImplementationOnce(() => new Promise(resolve => { settleFirst = resolve; }));
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  try {
    const starting = f.receiver.start({ width: 2560, height: 1440 });
    expect(f.request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SCREEN_RTC_HD_PROBE_MS);
    await expect(starting).resolves.toBe(true);
    expect(decodingInfo).toHaveBeenCalledTimes(2);
    settleFirst({ supported: false });
    await vi.advanceTimersByTimeAsync(250);
    expect(f.request.mock.calls.filter(([call]) => call.type === "prepare")).toHaveLength(1);

    f.receiver.receive(stamp(1));
    f.tickFrame(1, 1280, 720);
    f.tickFrame(2, 2560, 1440);
    expect(f.draw).not.toHaveBeenCalled();
    f.receiver.receive(stamp(2));
    expect(f.draw).toHaveBeenCalledExactlyOnceWith({
      picture: f.scratch, width: 2560, height: 1440, route: "udp_lan_direct", stamp: stamp(2),
    });
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});

it("ranks hardware-backed H.264 profiles ahead of OpenH264 42e0 and VP8, and injects local start bitrate without altering fingerprints", () => {
  const ordered = screenRtcCodecs([
    { mimeType: "video/AV1", clockRate: 90000 },
    { mimeType: "video/VP8", clockRate: 90000 },
    { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f" },
    { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034" },
    { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f" },
    { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f" },
    { mimeType: "video/rtx", clockRate: 90000 },
  ]);
  expect(ordered.map(c => `${c.mimeType}:${c.sdpFmtpLine ?? ""}`)).toEqual([
    "video/H264:level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034",
    "video/H264:level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f",
    "video/H264:level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
    "video/H264:level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    "video/VP8:",
    "video/rtx:",
  ]);
  const sampleSdp = [
    "v=0",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "a=fingerprint:sha-256 " + Array(32).fill("aa").join(":"),
    "a=rtpmap:96 H264/90000",
    "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034",
  ].join("\r\n");
  const budget = screenRtcBitrateBudget("qhd", "lan");
  const hinted = screenRtcApplyStartBitrate(sampleSdp, budget);
  expect(hinted).toContain(`x-google-start-bitrate=${budget.startKbps}`);
  expect(hinted).toContain(`x-google-max-bitrate=${budget.maxKbps}`);
  expect(hinted).toContain("a=fingerprint:sha-256 " + Array(32).fill("aa").join(":"));
});

it("gives the LAN pin up after three bad receiver reports in a row, and only then (#747)", () => {
  const budget = screenRtcBitrateBudget("balanced", "lan");
  const feed = (reports: readonly ScreenRtcLanGuardReport[], state: ScreenRtcLanGuardState = screenRtcLanGuardStart()) =>
    reports.reduce((next, report) => screenRtcLanGuardStep(next, report, budget), state);
  const busy = 9_000_000, idle = 300_000;
  expect(screenRtcLanGuardStart()).toEqual({ bad: 0, tripped: false });
  expect(SCREEN_RTC_LAN_GUARD.badReports).toBe(3);

  // Loss the receiver counts.
  expect(feed([{ fractionLost: 0.5 }, { fractionLost: 0.5 }]).tripped).toBe(false);
  expect(feed([{ fractionLost: 0.1 }, { fractionLost: 0.1 }, { fractionLost: 0.1 }])).toEqual({ bad: 3, tripped: true });
  // One lost burst at a Wi-Fi spike is not a slow link: the count starts again.
  expect(feed([{ fractionLost: 0.9 }, { fractionLost: 0.9 }, { fractionLost: 0.05 }, { fractionLost: 0.9 }, { fractionLost: 0.9 }]).tripped).toBe(false);
  // A report with no figure at all changes nothing.
  expect(feed([{ fractionLost: 0.5 }, { fractionLost: 0.5 }, {}, { fractionLost: Number.NaN, roundTripTimeMs: -1 }, { fractionLost: 0.5 }]).tripped).toBe(true);

  // Loss repaired by retransmission before the receiver counts it.
  const resend = (share: number, sentBps = busy): ScreenRtcLanGuardReport => ({ fractionLost: 0, sentBps, resentBps: sentBps * share });
  expect(feed([resend(0.05), resend(0.3), resend(0.05)]).tripped).toBe(true);
  expect(feed(Array<ScreenRtcLanGuardReport>(30).fill(resend(0.04))).tripped).toBe(false);
  // A still screen sends too little for the share to mean anything.
  expect(feed(Array<ScreenRtcLanGuardReport>(30).fill(resend(0.5, idle))).tripped).toBe(false);

  // A queue on the path: round-trip time 200 ms above the lowest seen, while busy.
  const rtt = (roundTripTimeMs: number, sentBps = busy): ScreenRtcLanGuardReport => ({ fractionLost: 0, roundTripTimeMs, sentBps });
  const calm = feed([rtt(8), rtt(6), rtt(9)]);
  expect(calm).toEqual({ bad: 0, tripped: false, rttBaseMs: 6 });
  expect(feed([rtt(206), rtt(400), rtt(700)], calm)).toEqual({ bad: 3, tripped: true, rttBaseMs: 6 });
  expect(feed([rtt(206), rtt(400), rtt(120), rtt(400), rtt(400)], calm).tripped).toBe(false);
  // Wi-Fi delay spikes of 100-170 ms never count, busy or not.
  expect(feed(Array<ScreenRtcLanGuardReport>(60).fill(rtt(176)), calm).tripped).toBe(false);
  // Nor does any delay while little is sent, or while the send rate is unknown.
  expect(feed(Array<ScreenRtcLanGuardReport>(60).fill(rtt(900, idle)), calm).tripped).toBe(false);
  expect(feed(Array<ScreenRtcLanGuardReport>(60).fill({ fractionLost: 0, roundTripTimeMs: 900 }), calm).tripped).toBe(false);

  // Once tripped it stays tripped.
  const tripped = feed([{ fractionLost: 0.5 }, { fractionLost: 0.5 }, { fractionLost: 0.5 }]);
  expect(feed(Array<ScreenRtcLanGuardReport>(100).fill({ fractionLost: 0, roundTripTimeMs: 5, sentBps: busy, resentBps: 0 }), tripped)).toEqual(tripped);
});

it("pins the sender's bandwidth estimate above the encoder ceiling on a LAN route only (#747)", () => {
  expect(SCREEN_RTC_LAN_ESTIMATE_MULTIPLE).toBe(5);
  for (const quality of ["smooth", "balanced", "qhd", "sharp"] as const) {
    const budget = screenRtcBitrateBudget(quality, "lan");
    const pinned = budget.maxKbps * SCREEN_RTC_LAN_ESTIMATE_MULTIPLE;
    // One value for start, floor and ceiling: the estimate cannot fall back
    // towards the encoder ceiling after a Wi-Fi delay spike or an idle screen.
    expect(screenRtcEstimateHints(budget, "lan")).toEqual({ startKbps: pinned, minKbps: pinned, maxKbps: pinned });
    // The encoder ceiling itself does not move.
    expect(budget.maxBitrate).toBe(budget.maxKbps * 1000);
    for (const mode of ["tailscale", "p2p"] as const) {
      expect(screenRtcEstimateHints(screenRtcBitrateBudget(quality, mode), mode))
        .toEqual({ startKbps: budget.startKbps, minKbps: budget.minKbps, maxKbps: budget.maxKbps });
    }
    const relay = screenRtcBitrateBudget(quality, "relay");
    expect(screenRtcEstimateHints(relay, "relay")).toEqual({ startKbps: relay.startKbps, minKbps: relay.minKbps, maxKbps: relay.maxKbps });
  }
  const sdp = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=rtpmap:96 H264/90000", "a=fmtp:96 packetization-mode=1"].join("\r\n");
  const lan = screenRtcApplyStartBitrate(sdp, screenRtcEstimateHints(screenRtcBitrateBudget("balanced", "lan"), "lan"));
  expect(lan).toContain("a=fmtp:96 packetization-mode=1;x-google-start-bitrate=50000;x-google-min-bitrate=50000;x-google-max-bitrate=50000");
  const p2p = screenRtcApplyStartBitrate(sdp, screenRtcEstimateHints(screenRtcBitrateBudget("balanced", "p2p"), "p2p"));
  expect(p2p).toContain("x-google-start-bitrate=4000;x-google-min-bitrate=1000;x-google-max-bitrate=10000");
});

it("uses direct <video> playback with playoutDelayHint=0, DataChannel input, single fallback snapshot, and tolerates transient HD scale-down", async () => {
  const dcSent: string[] = [];
  const dc: {
    label: string;
    readyState: string;
    bufferedAmount: number;
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  } = {
    label: SCREEN_RTC_INPUT_CHANNEL,
    readyState: "connecting",
    bufferedAmount: 0,
    send: vi.fn((text: string) => { if (JSON.parse(text)?.type !== "ping") dcSent.push(text); }),
    close: vi.fn(),
  };
  let callback!: VideoFrameRequestCallback;
  const externalVideo = {
    style: {},
    srcObject: null as unknown,
    muted: false,
    playsInline: false,
    autoplay: false,
    play: vi.fn(async () => {}),
    remove: vi.fn(),
    requestVideoFrameCallback: vi.fn((next: VideoFrameRequestCallback) => { callback = next; return 1; }),
    cancelVideoFrameCallback: vi.fn(),
  } as unknown as HTMLVideoElement & { remove: ReturnType<typeof vi.fn> };
  const receiverObj = { playoutDelayHint: 1, jitterBufferTarget: 500 };
  let peerInstance!: { ontrack?: (ev: unknown) => void; close: ReturnType<typeof vi.fn> };
  class DirectPeer {
    iceGatheringState = "complete";
    connectionState = "connected";
    localDescription?: RTCSessionDescriptionInit;
    ontrack?: (ev: unknown) => void;
    constructor() { peerInstance = this; }
    addTransceiver = () => ({ setCodecPreferences: vi.fn() });
    createDataChannel = vi.fn((label: string) => { expect(label).toBe(SCREEN_RTC_INPUT_CHANNEL); return dc; });
    createOffer = async () => ({ type: "offer", sdp: sdp("recvonly") });
    setLocalDescription = async (value: RTCSessionDescriptionInit) => { this.localDescription = value; };
    setRemoteDescription = vi.fn(async () => {
      this.ontrack?.({ track: { kind: "video" }, receiver: receiverObj });
    });
    close = vi.fn();
    getStats = async () => new Map<string, Record<string, unknown>>([
      ["video", { type: "inbound-rtp", kind: "video", transportId: "transport", codecId: "codec", bytesReceived: 512, framesDropped: 0, decoderImplementation: "VideoToolbox", powerEfficientDecoder: true }],
      ["transport", { dtlsState: "connected", selectedCandidatePairId: "pair" }],
      ["pair", { localCandidateId: "local", remoteCandidateId: "remote" }],
      ["local", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["remote", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["codec", { mimeType: "video/H264" }],
    ]);
  }
  vi.stubGlobal("RTCPeerConnection", DirectPeer);
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264", sdpFmtpLine: "packetization-mode=1;profile-level-id=640034" }] }) });
  vi.stubGlobal("MediaStream", class { constructor(public tracks: unknown[]) {} });
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo: vi.fn(async () => ({ supported: true })) } });
  const draw = vi.fn(), receipt = vi.fn(), stats = vi.fn(), fallback = vi.fn(), onVideoRetire = vi.fn(), onInputChannel = vi.fn();
  const request = vi.fn(async (value: Record<string, unknown>) => {
    if (value.type === "prepare") return { nonce, mode: value.mode };
    if (value.type === "offer") return { sdp: sdp("sendonly"), signature };
    return { ok: true };
  });
  const rtc = new ScreenRtcReceiver(
    { ...join, quality: "qhd", rtcInput: true },
    { request, signOffer: async () => signature, verifyAnswer: () => true },
    draw, receipt, stats, fallback, undefined,
    { videoElement: externalVideo, onVideoRetire, onInputChannel },
  );
  try {
    await expect(rtc.start({ width: 2560, height: 1440 })).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(receiverObj.playoutDelayHint).toBe(0);
    expect(receiverObj.jitterBufferTarget).toBe(0);

    // First HD paint still requires exact 2560x1440; smaller initial frame is ignored.
    rtc.receive(stamp(1));
    callback(performance.now(), { rtpTimestamp: 1, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width: 1280, height: 720 });
    expect(draw).not.toHaveBeenCalled();

    // Exact full-size first frame paints in directVideo mode.
    rtc.receive(stamp(2));
    callback(performance.now(), { rtpTimestamp: 2, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 2, width: 2560, height: 1440 });
    expect(draw).toHaveBeenCalledExactlyOnceWith({ picture: externalVideo, width: 2560, height: 1440, route: "udp_lan_direct", stamp: stamp(2), directVideo: true });

    // Once painted, DataChannel input opens, sends valid payloads, drops ephemeral moves on high buffer,
    // keeps stateful key/button releases on the ordered DC even on high buffer, and rejects oversized ones.
    dc.readyState = "open";
    dc.onopen?.();
    expect(onInputChannel).toHaveBeenCalledWith(true);
    expect(rtc.inputOpen).toBe(true);
    expect(rtc.sendInput({ type: "input", event: { kind: "move", x: 0.5, y: 0.5 } }, true)).toBe("sent");
    expect(dcSent).toHaveLength(1);
    dc.bufferedAmount = 100_000;
    expect(rtc.sendInput({ type: "input", event: { kind: "move", x: 0.6, y: 0.5 } }, true)).toBe("dropped");
    expect(rtc.sendInput({ type: "input", event: { kind: "key", code: "ShiftLeft", down: false } }, false)).toBe("sent");
    expect(dcSent).toHaveLength(2);
    dc.bufferedAmount = 0;
    // A send() error while readyState still reports "open" immediately retires and closes the failed DataChannel.
    dc.send.mockImplementationOnce(() => { throw new Error("OperationError"); });
    expect(rtc.sendInput({ type: "input", event: { kind: "key", code: "KeyA", down: true } }, false)).toBe("closed");
    expect(rtc.inputOpen).toBe(false);
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(onInputChannel).toHaveBeenLastCalledWith(false);
    // Subsequent sends stay closed even though the mock DC still reports readyState === "open".
    expect(rtc.sendInput({ type: "input", event: { kind: "key", code: "KeyB", down: true } }, false)).toBe("closed");

    // Transient aspect-preserving downscale stays on UDP without retiring to TCP.
    callback(performance.now(), { rtpTimestamp: 3, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 3, width: 1280, height: 720 });
    expect(draw).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();

    // Stats forward optional decoderImplementation/powerEfficientDecoder when present.
    await vi.advanceTimersByTimeAsync(250);
    expect(stats).toHaveBeenCalledWith({ bytes: 512, dropped: 0, codec: "h264", decoderImplementation: "VideoToolbox", powerEfficientDecoder: true });

    // Retiring triggers one single snapshot to canvas and preserves caller-owned <video> in DOM.
    rtc.stop();
    expect(onVideoRetire).toHaveBeenCalledExactlyOnceWith(externalVideo, 1280, 720);
    expect(externalVideo.remove).not.toHaveBeenCalled();
    expect(peerInstance.close).toHaveBeenCalledOnce();
    expect(onInputChannel).toHaveBeenLastCalledWith(false);
  } finally {
    rtc.stop();
  }
});

it("screenRtcGather settles early after a matching candidate instead of waiting the full 5 s ceiling", async () => {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const peer = {
    iceGatheringState: "gathering",
    localDescription: { sdp: sdp("recvonly") },
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
    setLocalDescription: vi.fn(async () => {}),
  } as unknown as RTCPeerConnection;
  const ac = new AbortController();
  const gathering = screenRtcGather(peer, { type: "offer", sdp: sdp("recvonly") }, "lan", ac.signal);
  await vi.advanceTimersByTimeAsync(0);
  for (const fn of listeners.get("icecandidate") ?? []) {
    fn({ candidate: { type: "host", candidate: "candidate:1 1 udp 1 127.0.0.1 5555 typ host" } });
  }
  await vi.advanceTimersByTimeAsync(300);
  await expect(gathering).resolves.toContain("127.0.0.1");
});
