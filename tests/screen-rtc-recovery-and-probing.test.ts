// Negative-first regression tests for #80 UDP disconnect recovery & route selection:
// 1. Missing single route stats sample while painting must not falsely retire UDP
// 2. Genuine UDP interruption preserves TCP session and automatically retries UDP with backoff
// 3. Healthy relay probes viable direct path make-before-break while keeping active stream alive, avoiding flapping
// 4. Hub + Target concurrent direct probe, legacy target / control lease protection, and #732 relay reconnect recovery
import { afterEach, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, randomUUID, sign, X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ScreenRtcReceiver } from "../client/src/screen-rtc-receiver.js";
import { RemoteScreenViewer } from "../client/src/remote-screen-viewer.js";
import type { ScreenViewerTransport } from "../client/src/screen-viewer-transport.js";
import { HubRemoteScreen } from "../src/hub/remote-screen.js";
import { HubStore } from "../src/hub/store.js";
import { HubAuth, deviceProof, hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { RelayServer } from "../src/relay/server.js";
import { RelayTunnel } from "../src/relay/tunnel.js";
import { screenConfigureText, type ScreenJoin } from "../src/client-protocol/remote-screen.js";
import { deviceActionProofText } from "../src/client-protocol/device-actions.js";
import { writeScreenFrame } from "../src/client-protocol/screen-wire.js";
import {
  SCREEN_RTC_FEATURE,
  SCREEN_RTC_H264_FEATURE,
  SCREEN_RTC_INPUT_FEATURE,
  SCREEN_RTC_SEQUENCE_START,
  screenRtcOfferText,
  type ScreenRtcFrame,
  type ScreenRtcMode,
} from "../src/client-protocol/screen-rtc.js";
import { deviceFields, enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { ScreenService } from "../client/electron/screen-service.mjs";
import { screenServiceTicket } from "../client/electron/screen-host-control.mjs";
import { WebSocket } from "ws";

const session = {
  id: "screen_rtc_rec", generation: "generation_rtc_rec", desktopId: "desktop_rtc_rec", deviceId: "viewer_rtc_rec",
  deviceName: "Fixture", state: "viewing" as const, controlAllowed: false, createdAt: 1,
  display: { id: "display", nativeId: "1", name: "Fixture", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const },
} satisfies ScreenJoin["session"];
const baseJoin: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 2, serverTime: 1, rtc: true };
const signature = "A".repeat(86) + "==";
const makeNonce = (ch: string) => ch.repeat(43);

const lanSdp = (direction: "recvonly" | "sendonly") => [
  "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", `a=${direction}`,
  `a=fingerprint:sha-256 ${Array(32).fill("11").join(":")}`,
  "a=candidate:1 1 udp 123 192.168.1.20 5555 typ host",
].join("\n");

const relaySdp = (direction: "recvonly" | "sendonly", addr = "203.0.113.10", port = 8443) => [
  "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", `a=${direction}`,
  `a=fingerprint:sha-256 ${Array(32).fill("22").join(":")}`,
  `a=candidate:1 1 udp 123 ${addr} ${port} typ relay raddr 0.0.0.0 rport 0`,
].join("\n");

const makeStamp = (rtpTimestamp: number, nonce: string, seq = SCREEN_RTC_SEQUENCE_START + rtpTimestamp): ScreenRtcFrame => ({
  type: "rtc-frame", sessionId: session.id, nonce, streamGeneration: 1, frameSequence: seq, rtpTimestamp, captureMs: 1,
});

type StatsMode =
  | "ok"
  | "missing_pair"
  | "missing_transport"
  | "missing_local"
  | "missing_inbound"
  | "dtls_failed"
  | "tcp_protocol"
  | "mode_mismatch";

function receiverLab(opts: {
  direct?: boolean;
  initialStats?: StatsMode;
  join?: ScreenJoin;
  allowModes?: (mode: ScreenRtcMode) => boolean;
  canBackgroundUpgrade?: () => boolean;
} = {}) {
  const currentJoin = opts.join ?? baseJoin;
  const allowModes = opts.allowModes ?? (() => true);
  let nonceIdx = 0;
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

  type PeerRec = {
    id: number;
    mode: ScreenRtcMode;
    nonce: string;
    peer: FakePeer;
    video: FakeVideo;
    statsMode: StatsMode;
    closed: boolean;
    tick: (rtpTimestamp: number, width?: number, height?: number) => void;
  };
  const peers: PeerRec[] = [];
  let pendingMode: ScreenRtcMode = "lan";
  let pendingNonce = makeNonce("a");

  class FakeVideo {
    style: Record<string, string> = {};
    srcObject: unknown = null;
    muted = false; playsInline = false; autoplay = false;
    private cb?: VideoFrameRequestCallback;
    private nextCb = 0;
    setAttribute = vi.fn();
    remove = vi.fn();
    play = vi.fn(async () => {});
    requestVideoFrameCallback = vi.fn((next: VideoFrameRequestCallback) => { this.cb = next; return ++this.nextCb; });
    cancelVideoFrameCallback = vi.fn(() => { this.cb = undefined; });
    fire(rtpTimestamp: number, width = 640, height = 360) {
      const deliver = this.cb;
      deliver?.(performance.now(), { rtpTimestamp, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width, height } as VideoFrameCallbackMetadata);
    }
  }

  let latestVideo!: FakeVideo;
  const scratchContext = { drawImage: vi.fn() };
  const direct = opts.direct ? new FakeVideo() : undefined;
  const makeScratch = () => ({ width: 0, height: 0, getContext: () => scratchContext });

  class FakePeer {
    iceGatheringState = "complete";
    connectionState = "connected";
    iceConnectionState = "connected";
    localDescription?: RTCSessionDescriptionInit;
    ontrack?: (ev: unknown) => void;
    onconnectionstatechange?: () => void;
    oniceconnectionstatechange?: () => void;
    rec: PeerRec;
    constructor() {
      const mode = pendingMode;
      const nonce = pendingNonce;
      const peer = this;
      const rec: PeerRec = {
        id: peers.length, mode, nonce, peer, video: direct ?? (undefined as unknown as FakeVideo),
        statsMode: opts.initialStats ?? "ok", closed: false,
        tick: (rtp, w = 640, h = 360) => rec.video.fire(rtp, w, h),
      };
      this.rec = rec;
      peers.push(rec);
    }
    addTransceiver = () => ({ setCodecPreferences: vi.fn() });
    createOffer = async () => ({ type: "offer", sdp: this.rec.mode === "relay" ? relaySdp("recvonly") : lanSdp("recvonly") });
    setLocalDescription = async (v: RTCSessionDescriptionInit) => { this.localDescription = v; };
    setRemoteDescription = vi.fn(async () => {});
    close = vi.fn(() => { this.rec.closed = true; this.connectionState = "closed"; });
    getStats = async () => {
      const sm = this.rec.statsMode;
      if (sm === "missing_inbound") return new Map<string, Record<string, unknown>>();
      const isRelay = this.rec.mode === "relay";
      const useRelayPair = sm === "mode_mismatch" ? !isRelay : isRelay;
      const map = new Map<string, Record<string, unknown>>([
        ["video", { type: "inbound-rtp", kind: "video", transportId: "transport", codecId: "codec", bytesReceived: 200, framesDropped: 0 }],
        ["codec", { mimeType: "video/VP8" }],
      ]);
      if (sm === "missing_transport") return map;
      map.set("transport", {
        dtlsState: sm === "dtls_failed" ? "failed" : "connected",
        ...(sm === "missing_pair" ? {} : { selectedCandidatePairId: "pair" }),
      });
      if (sm === "missing_pair") return map;
      map.set("pair", { localCandidateId: "local", remoteCandidateId: "remote" });
      if (sm !== "missing_local") {
        map.set("local", {
          protocol: sm === "tcp_protocol" ? "tcp" : "udp",
          candidateType: useRelayPair ? "relay" : "host",
          address: useRelayPair ? "203.0.113.10" : "192.168.1.20",
        });
      }
      map.set("remote", {
        protocol: "udp",
        candidateType: useRelayPair ? "relay" : "host",
        address: useRelayPair ? "203.0.113.10" : "192.168.1.21",
      });
      return map;
    };
  }

  vi.stubGlobal("RTCPeerConnection", FakePeer);
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }] }) });
  vi.stubGlobal("document", {
    body: { append: vi.fn() },
    createElement: (tag: string) => {
      if (tag === "video") {
        latestVideo = new FakeVideo();
        const unassigned = peers.findLast(p => !p.video);
        if (unassigned) unassigned.video = latestVideo;
        return latestVideo;
      }
      return makeScratch();
    },
  });

  const requests: Record<string, unknown>[] = [];
  let rejectAllWith: string | undefined;
  const request = vi.fn(async (value: Record<string, unknown>) => {
    requests.push(value);
    if (value.type === "close") return { ok: true };
    if (rejectAllWith) throw new Error(rejectAllWith);
    if (value.type === "prepare") {
      const mode = value.mode as ScreenRtcMode;
      if (!allowModes(mode)) throw new Error(mode === "relay" ? "screen_rtc_relay_unavailable" : "screen_rtc_candidate_unavailable");
      const nonce = makeNonce(chars[nonceIdx++ % chars.length]!);
      pendingMode = mode;
      pendingNonce = nonce;
      return {
        nonce, mode,
        ...(mode === "relay" ? { ice: { address: "203.0.113.10", port: 8443, username: "u".repeat(24), credential: "p".repeat(32) } } : {}),
      };
    }
    if (value.type === "offer") {
      const rec = peers.findLast(p => p.nonce === value.nonce);
      const isRelay = rec?.mode === "relay";
      return { sdp: isRelay ? relaySdp("sendonly") : lanSdp("sendonly"), signature };
    }
    throw new Error("unexpected signaling request");
  });

  const draw = vi.fn(), receipt = vi.fn(), stats = vi.fn(), fallback = vi.fn(), failure = vi.fn();
  const receiver = new ScreenRtcReceiver(
    currentJoin,
    { request, signOffer: async () => signature, verifyAnswer: () => true },
    draw, receipt, stats, fallback, failure,
    { videoElement: direct as unknown as HTMLVideoElement | undefined, canBackgroundUpgrade: opts.canBackgroundUpgrade, commitProbe: () => true },
  );

  // Patch FakePeer constructor's video assignment order: in ScreenRtcReceiver, video is created AFTER pc.
  return {
    receiver, peers, requests, draw, receipt, stats, fallback, failure,
    setRejectAll: (err?: string) => { rejectAllWith = err; },
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* ignore */ }
  }
});

it("does not retire an actively painting UDP connection on a single missing route stats sample, while still retiring on explicit route failure or media stall", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  const lab = receiverLab();
  try {
    void lab.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    const p = lab.peers[0]!;
    lab.receiver.receive(makeStamp(10, p.nonce));
    p.tick(10);
    expect(lab.draw).toHaveBeenCalledTimes(1);

    // Each kind of missing stats entry for a poll while frames keep painting MUST NOT trigger fallback!
    for (const [idx, kind] of (["missing_pair", "missing_transport", "missing_local", "missing_inbound"] as const).entries()) {
      p.statsMode = kind;
      await vi.advanceTimersByTimeAsync(250);
      p.tick(11 + idx);
      expect(lab.fallback).not.toHaveBeenCalled();
      expect(p.closed).toBe(false);
      expect(lab.draw).toHaveBeenCalledTimes(2 + idx * 2);
      // Restore normal stats on next tick.
      p.statsMode = "ok";
      await vi.advanceTimersByTimeAsync(250);
      p.tick(20 + idx);
      expect(lab.fallback).not.toHaveBeenCalled();
      expect(lab.draw).toHaveBeenCalledTimes(3 + idx * 2);
    }

    // Contrast: an explicit non-UDP protocol violation STILL retires immediately!
    p.statsMode = "tcp_protocol";
    await vi.advanceTimersByTimeAsync(250);
    expect(lab.fallback).toHaveBeenCalledTimes(1);
    expect(p.closed).toBe(true);
  } finally {
    lab.receiver.stop();
  }
});

it("keeps only the latest direct video frame while waiting for verified route stats", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  const lab = receiverLab({ direct: true, initialStats: "missing_pair" });
  try {
    void lab.receiver.start();
    await vi.advanceTimersByTimeAsync(20);
    const p = lab.peers[0]!;
    lab.receiver.receive(makeStamp(1, p.nonce));
    p.tick(1);
    p.tick(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(lab.draw).not.toHaveBeenCalled();
    lab.receiver.receive(makeStamp(2, p.nonce));
    expect(lab.draw).not.toHaveBeenCalled();
    p.statsMode = "ok";
    await vi.advanceTimersByTimeAsync(250);
    expect(lab.draw).toHaveBeenCalledTimes(1);
    expect(lab.draw.mock.calls[0]?.[0]).toMatchObject({ directVideo: true, stamp: makeStamp(2, p.nonce) });
  } finally { lab.receiver.stop(); }
});

it("discards the waiting picture when route verification explicitly fails", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  const lab = receiverLab({ direct: true, initialStats: "tcp_protocol" });
  try {
    void lab.receiver.start();
    await vi.advanceTimersByTimeAsync(20);
    const p = lab.peers[0]!;
    lab.receiver.receive(makeStamp(1, p.nonce));
    p.tick(1);
    await vi.advanceTimersByTimeAsync(250);
    p.statsMode = "ok";
    await vi.advanceTimersByTimeAsync(250);
    expect(lab.draw).not.toHaveBeenCalled();
    lab.receiver.receive(makeStamp(2, p.nonce));
    p.tick(2);
    expect(lab.draw).toHaveBeenCalledOnce();
  } finally { lab.receiver.stop(); }
});

it("paces a confirmed stream with repeated missed refreshes and ACKs only the picture actually drawn", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("MediaStream", class {});
  let input: ReadableStreamDefaultController<VideoFrame> | undefined;
  const cancel = vi.fn();
  vi.stubGlobal("MediaStreamTrackProcessor", class {
    readable = new ReadableStream<VideoFrame>({ start(c) { input = c; }, cancel });
  });
  const lab = receiverLab({ direct: true });
  try {
    void lab.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    const p = lab.peers[0]!;
    p.peer.ontrack!({ track: { kind: "video" } });
    const stats = p.peer.getStats;
    p.peer.getStats = async () => {
      const report = await stats();
      report.get("video")!.framesDecoded = Math.floor(performance.now() * 0.06);
      return report;
    };
    lab.receiver.receive(makeStamp(10, p.nonce));
    p.tick(10);
    expect(lab.draw.mock.calls.at(-1)?.[0].directVideo).toBe(true);
    const advance = async () => {
      for (let i = 0; i < 45; i++) {
        await vi.advanceTimersByTimeAsync(33);
        p.tick(Math.round(performance.now()));
      }
    };
    await advance();
    expect(input).toBeUndefined();
    lab.receiver.confirmActiveFrame();
    await advance();
    expect(input).toBeDefined();
    const push = (rtpTimestamp: number) => {
      const frame = { close: vi.fn(), metadata: () => ({ rtpTimestamp }), displayWidth: 640, displayHeight: 360 };
      input!.enqueue(frame as unknown as VideoFrame);
      return frame;
    };
    const count = lab.draw.mock.calls.length;
    const first = push(4000), second = push(4100);
    await vi.advanceTimersByTimeAsync(1);
    p.tick(4100);
    const stamp = makeStamp(4100, p.nonce);
    lab.receiver.receive(stamp);
    expect(lab.draw).toHaveBeenCalledTimes(count + 1);
    expect(lab.receipt).not.toHaveBeenCalled();
    expect(lab.draw.mock.calls.at(-1)?.[0].picture).toBe(first);
    expect(first.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(16);
    expect(lab.draw.mock.calls.at(-1)?.[0]).toMatchObject({ picture: second, stamp });
    expect(lab.draw.mock.calls.at(-1)?.[0].directVideo).toBeFalsy();
    p.tick(4100);
    await vi.advanceTimersByTimeAsync(500);
    p.tick(4200);
    expect(lab.draw).toHaveBeenCalledTimes(count + 2);
    const resumed = push(4200), pending = push(4300);
    await vi.advanceTimersByTimeAsync(1);
    expect(lab.draw.mock.calls.at(-1)?.[0].picture).toBe(resumed);
    expect(resumed.close).toHaveBeenCalledOnce();
    expect(pending.close).not.toHaveBeenCalled();
    lab.receiver.stop();
    await vi.advanceTimersByTimeAsync(20);
    expect(pending.close).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(lab.draw).toHaveBeenCalledTimes(count + 3);
  } finally { lab.receiver.stop(); }
});

it("keeps an idle UDP screen but recovers when new frame stamps continue without any video paint", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  const lab = receiverLab();
  try {
    void lab.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    const p = lab.peers[0]!;
    lab.receiver.receive(makeStamp(10, p.nonce));
    p.tick(10);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(p.closed).toBe(false);
    // Motion after a long idle must get its own grace period.
    lab.receiver.receive(makeStamp(11, p.nonce));
    await vi.advanceTimersByTimeAsync(500);
    p.tick(11);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(p.closed).toBe(false);
    // Replayed metadata and isolated packets are not sustained motion.
    for (let i = 0; i < 8; i++) {
      lab.receiver.receive(makeStamp(12, p.nonce));
      await vi.advanceTimersByTimeAsync(500);
    }
    lab.receiver.receive(makeStamp(13, p.nonce));
    await vi.advanceTimersByTimeAsync(2_000);
    lab.receiver.receive(makeStamp(14, p.nonce));
    expect(p.closed).toBe(false);
    p.tick(14);
    // A short burst of lost video recovers before the grace expires.
    for (let i = 0; i < 5; i++) {
      lab.receiver.receive(makeStamp(15 + i, p.nonce));
      await vi.advanceTimersByTimeAsync(500);
    }
    p.tick(19);
    expect(p.closed).toBe(false);
    // ICE and the route stats remain healthy but video alone is stuck.
    for (let i = 0; i < 16; i++) {
      lab.receiver.receive(makeStamp(20 + i, p.nonce));
      await vi.advanceTimersByTimeAsync(250);
      if (i < 12) expect(p.closed).toBe(false);
    }
    expect(p.closed).toBe(true);
    expect(lab.fallback).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(lab.peers.length).toBeGreaterThan(1);
  } finally {
    lab.receiver.stop();
  }
});

it("automatically retries UDP recovery with backoff after fallback once the route returns, and stops retrying when unauthorized", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  let routeAvailable = true;
  const lab = receiverLab({ allowModes: mode => routeAvailable && mode === "lan" });
  try {
    void lab.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    const first = lab.peers[0]!;
    lab.receiver.receive(makeStamp(1, first.nonce));
    first.tick(1);
    expect(lab.draw).toHaveBeenCalledTimes(1);

    // Genuine interruption: DTLS fails while route is unavailable -> falls back to TCP.
    routeAvailable = false;
    first.statsMode = "dtls_failed";
    await vi.advanceTimersByTimeAsync(250);
    expect(lab.fallback).toHaveBeenCalledTimes(1);
    expect(first.closed).toBe(true);

    // Restore UDP route and advance simulated time past the 5 s initial retry delay -> receiver MUST automatically retry and recover UDP!
    routeAvailable = true;
    await vi.advanceTimersByTimeAsync(5_250);
    expect(lab.peers.length).toBeGreaterThanOrEqual(2);
    const recovered = lab.peers.at(-1)!;
    expect(recovered.closed).toBe(false);
    lab.receiver.receive(makeStamp(2, recovered.nonce));
    recovered.tick(2);
    expect(lab.draw).toHaveBeenCalledTimes(2);
    expect(lab.draw.mock.calls[1]?.[0]).toMatchObject({ route: "udp_lan_direct" });

    // Rapid flap (< 10 s stable) must increase retry backoff rather than thrashing at fixed short intervals.
    routeAvailable = false;
    recovered.statsMode = "dtls_failed";
    await vi.advanceTimersByTimeAsync(250);
    expect(lab.fallback).toHaveBeenCalledTimes(2);
    const preparesAfterFlap = lab.requests.filter(r => r.type === "prepare").length;
    // After 5 s it should still be backing off (> 5 s), not immediately hammering.
    await vi.advanceTimersByTimeAsync(5_500);
    expect(lab.requests.filter(r => r.type === "prepare").length).toBe(preparesAfterFlap);

    // Explicit policy revocation (screen_rtc_not_authorized) stops retries permanently.
    lab.setRejectAll("screen_rtc_not_authorized");
    await vi.advanceTimersByTimeAsync(30_000);
    const afterUnauthorized = lab.requests.filter(r => r.type === "prepare").length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(lab.requests.filter(r => r.type === "prepare").length).toBe(afterUnauthorized);
  } finally {
    lab.receiver.stop();
  }
});

it("probes for a direct path while keeping a healthy relay-first stream alive, promotes only after a verified direct frame, and backs off without interrupting relay when direct is unavailable", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  let directAvailable = false;
  let allowUpgrade = true;
  const lab = receiverLab({
    join: { ...baseJoin, rtcRelayFirst: true },
    allowModes: mode => mode === "relay" || (directAvailable && mode === "lan"),
    canBackgroundUpgrade: () => allowUpgrade,
  });
  try {
    void lab.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    const relayPeer = lab.peers[0]!;
    expect(relayPeer.mode).toBe("relay");
    lab.receiver.receive(makeStamp(10, relayPeer.nonce));
    relayPeer.tick(10);
    expect(lab.draw).toHaveBeenCalledTimes(1);
    expect(lab.draw.mock.calls[0]?.[0]).toMatchObject({ route: "udp_vps_relay" });

    // Advance 25 s with advancing relay frames while direct is NOT available:
    // Receiver must probe direct at least once within a minute, back off, and NEVER interrupt or fall back the relay!
    for (let i = 1; i <= 50; i++) {
      await vi.advanceTimersByTimeAsync(500);
      relayPeer.tick(10 + i);
    }
    const directPrepares = lab.requests.filter(r => r.type === "prepare" && r.mode !== "relay");
    expect(directPrepares.length).toBeGreaterThanOrEqual(1);
    expect(lab.fallback).not.toHaveBeenCalled();
    expect(relayPeer.closed).toBe(false);

    // Now make a viable direct LAN path available and keep advancing relay frames!
    directAvailable = true;
    // While controlling (canBackgroundUpgrade = false), do NOT disrupt the active relay!
    allowUpgrade = false;
    const peersBeforeHold = lab.peers.length;
    for (let i = 51; i <= 95; i++) {
      await vi.advanceTimersByTimeAsync(500);
      relayPeer.tick(10 + i);
    }
    expect(lab.peers.length).toBe(peersBeforeHold);
    expect(relayPeer.closed).toBe(false);

    // Release control (canBackgroundUpgrade = true): next direct probe runs while relay keeps painting!
    allowUpgrade = true;
    let directPeer: (typeof lab.peers)[number] | undefined;
    for (let i = 96; i <= 220; i++) {
      await vi.advanceTimersByTimeAsync(500);
      if (!relayPeer.closed) relayPeer.tick(10 + i);
      directPeer = lab.peers.find(p => p.mode === "lan" && !p.closed);
      if (directPeer) break;
    }
    expect(directPeer).toBeDefined();
    // Before direct delivers a verified stamped frame, relay MUST remain open and active!
    expect(relayPeer.closed).toBe(false);
    expect(lab.fallback).not.toHaveBeenCalled();
    const drawsBeforePromo = lab.draw.mock.calls.length;
    relayPeer.tick(500);
    expect(lab.draw.mock.calls.length).toBe(drawsBeforePromo + 1);

    // A decoded frame on the probe is only a receipt. Keep painting relay
    // until the capture service confirms a frame from this exact attempt.
    await vi.advanceTimersByTimeAsync(250);
    const directStamp = makeStamp(600, directPeer!.nonce);
    lab.receiver.receive(directStamp);
    directPeer!.tick(600);
    expect(lab.receipt).toHaveBeenCalledWith(directStamp, true);
    lab.receiver.confirmProbeFrame(directStamp.frameSequence - 1, true);
    await vi.advanceTimersByTimeAsync(200);
    expect(relayPeer.closed).toBe(false);
    relayPeer.tick(501);
    expect(lab.draw.mock.calls.at(-1)?.[0]).toMatchObject({ route: "udp_vps_relay" });
    lab.receiver.confirmProbeFrame(directStamp.frameSequence, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(lab.receiver.committingProbe).toBe(true);
    lab.receiver.cancelProbe();
    expect(lab.receiver.resolveCommit(directPeer!.nonce, directStamp.frameSequence - 1, true)).toBe(false);
    expect(relayPeer.closed).toBe(false);
    expect(lab.receiver.resolveCommit(directPeer!.nonce, directStamp.frameSequence, true)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(lab.fallback).not.toHaveBeenCalled();
    expect(relayPeer.closed).toBe(true);
    expect(directPeer!.closed).toBe(false);
    expect(lab.draw.mock.calls.at(-1)?.[0]).toMatchObject({ route: "udp_lan_direct" });

    // Anti-flapping: if the newly promoted direct route drops quickly (< 10 s stable),
    // recovery prefers relay first and delays subsequent direct probing instead of thrashing.
    directPeer!.statsMode = "dtls_failed";
    await vi.advanceTimersByTimeAsync(250);
    expect(lab.fallback).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_250);
    const recoveredRelay = lab.peers.at(-1)!;
    expect(recoveredRelay.mode).toBe("relay");
    lab.receiver.receive(makeStamp(700, recoveredRelay.nonce, SCREEN_RTC_SEQUENCE_START + 700));
    recoveredRelay.tick(700);
    expect(lab.draw.mock.calls.at(-1)?.[0]).toMatchObject({ route: "udp_vps_relay" });
    const directCountAfterRecovery = lab.requests.filter(r => r.type === "prepare" && r.mode !== "relay").length;
    // Within the 10 s normal direct-probe interval, cooldown/backoff prevents immediate flapping back to direct.
    for (let i = 1; i <= 22; i++) {
      await vi.advanceTimersByTimeAsync(500);
      recoveredRelay.tick(700 + i);
    }
    expect(lab.requests.filter(r => r.type === "prepare" && r.mode !== "relay").length).toBe(directCountAfterRecovery);
  } finally {
    lab.receiver.stop();
  }
});

it("HubRemoteScreen allows concurrent direct probe on active relay only when target supports it and no lease is held, preserves relay on probe failure, and promotes cleanly on confirmed direct frame", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-rtc-probe-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const hub = await HubServer.start({ stateDir: dir });
  cleanups.push(() => hub.close());
  const owner = testDevice("owner"), viewer = testDevice("viewer");
  await hub.enrollLocalController(deviceFields(owner));
  await enrollTrusted(hub.auth, viewer);
  const local = await loginFor(hub.auth, owner), remote = await loginFor(hub.auth, viewer);

  const relayCloses: number[] = [];
  let now = 1_800_000_000_000;
  let mono = 1000;
  const screen = new HubRemoteScreen(hub.store, hub.auth, () => now, () => mono, {
    endpoint: () => ({ address: "203.0.113.10", port: 8443 }),
    lease: async () => ({
      address: "203.0.113.10", port: 8443,
      sender: { username: "s".repeat(24), credential: "c".repeat(32) },
      viewer: { username: "v".repeat(24), credential: "d".repeat(32) },
      close: () => { relayCloses.push(now); },
    }),
    preferRelay: () => true,
  });
  cleanups.push(() => screen.dispose());

  const cfg = { operation: "screen.configure" as const, expectedRevision: 0, enabled: true, udpBoost: true, requestId: randomUUID(), grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" as const }] };
  const proof = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(cfg)) }, local.token, local.session);
  await screen.configure(local.session, cfg, { nonce: proof.nonce, signature: sign(null, Buffer.from(deviceActionProofText(proof)), owner.privateKey).toString("base64") });

  const serviceCommands: Record<string, unknown>[] = [];
  const desktop = {
    desktopId: "desktop_probe", instanceId: "inst_1", loginSession: "login_1", platform: "macos" as const,
    capture: "granted" as const, accessibility: true, locked: false,
    displays: [{ id: "d1", nativeId: "1", name: "Main", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const }],
  };
  let currentEpoch = "";
  const serviceSink = {
    send: (v: unknown) => {
      const cmd = v as Record<string, unknown>;
      serviceCommands.push(cmd);
      if (cmd.type === "rtc-offer") {
        const answerSdp = cmd.mode === "relay" ? relaySdp("sendonly") : lanSdp("sendonly");
        queueMicrotask(() => screen.rtcAnswer(currentEpoch, String(cmd.sessionId), String(cmd.nonce), answerSdp));
      }
      return true;
    },
    close: () => {},
  };

  // First test OLD target (without screen.rtc-probe-v1): concurrent direct prepare MUST fail with screen_rtc_busy and NOT harm active relay!
  const { ticket: oldTicket } = screen.serviceTicket(desktop.desktopId);
  const { epoch: oldEpoch } = screen.registerService(oldTicket, desktop, serviceSink, [SCREEN_RTC_FEATURE, SCREEN_RTC_H264_FEATURE, SCREEN_RTC_INPUT_FEATURE]);
  currentEpoch = oldEpoch;
  const oldJoin = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "d1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, { rtc: true, rtcRelayFirst: true, relayId: "r1" });
  const viewerEvents: Record<string, unknown>[] = [];
  await screen.attachViewer(oldJoin.controlTicket, "control", { send: v => { viewerEvents.push(v as Record<string, unknown>); return true; }, close: () => {} });
  await screen.attachViewer(oldJoin.mediaTicket, "media", { send: () => true, configure: () => true, close: () => {} }, { relayId: "r1" });

  const signOffer = (joinObj: ScreenJoin, nonce: string, mode: ScreenRtcMode, sdpText: string) => {
    const text = screenRtcOfferText({ sessionId: joinObj.session.id, generation: joinObj.session.generation, deviceId: viewer.deviceId, nonce, mode, sdp: sdpText });
    return sign(null, deviceProof(viewer.deviceId, nonce, createHash("sha256").update(text).digest("base64url")), viewer.privateKey).toString("base64");
  };

  const oldPrep = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: oldJoin.session.id, generation: oldJoin.session.generation, mode: "relay" }) as { nonce: string };
  await screen.rtcRequest(remote.session, { type: "offer", sessionId: oldJoin.session.id, generation: oldJoin.session.generation, nonce: oldPrep.nonce, sdp: relaySdp("recvonly"), signature: signOffer(oldJoin, oldPrep.nonce, "relay", relaySdp("recvonly")) });
  screen.rtcFrame(oldEpoch, { type: "rtc-frame", sessionId: oldJoin.session.id, nonce: oldPrep.nonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 100, captureMs: now });
  screen.viewerCommand(oldJoin.session.id, { type: "ack", sessionId: oldJoin.session.id, generation: oldJoin.session.generation, frameSequence: SCREEN_RTC_SEQUENCE_START });
  screen.serviceFrameConfirmed(oldEpoch, oldJoin.session.id, SCREEN_RTC_SEQUENCE_START, now, 1);

  // Old target without probe feature -> rejected cleanly with screen_rtc_busy; relay lease stays open!
  await expect(screen.rtcRequest(remote.session, { type: "prepare", sessionId: oldJoin.session.id, generation: oldJoin.session.generation, mode: "lan" }))
    .rejects.toMatchObject({ code: "screen_rtc_busy" });
  expect(relayCloses).toHaveLength(0);
  screen.closeSession(oldJoin.session.id, "done");
  screen.serviceLost(oldEpoch, "re-register");
  relayCloses.length = 0;
  serviceCommands.length = 0;

  // Now register NEW target advertising screen.rtc-probe-v1!
  const { ticket: newTicket } = screen.serviceTicket(desktop.desktopId);
  const { epoch } = screen.registerService(newTicket, desktop, serviceSink, [SCREEN_RTC_FEATURE, SCREEN_RTC_H264_FEATURE, SCREEN_RTC_INPUT_FEATURE, "screen.rtc-probe-v1"]);
  currentEpoch = epoch;
  const join = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "d1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, { rtc: true, rtcRelayFirst: true, relayId: "r1" });
  await screen.attachViewer(join.controlTicket, "control", { send: () => true, close: () => {} });
  await screen.attachViewer(join.mediaTicket, "media", { send: () => true, configure: () => true, close: () => {} }, { relayId: "r1" });

  const relayPrep = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: join.session.id, generation: join.session.generation, mode: "relay" }) as { nonce: string };
  await screen.rtcRequest(remote.session, { type: "offer", sessionId: join.session.id, generation: join.session.generation, nonce: relayPrep.nonce, sdp: relaySdp("recvonly"), signature: signOffer(join, relayPrep.nonce, "relay", relaySdp("recvonly")) });
  screen.rtcFrame(epoch, { type: "rtc-frame", sessionId: join.session.id, nonce: relayPrep.nonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 100, captureMs: now });
  screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: SCREEN_RTC_SEQUENCE_START });
  screen.serviceFrameConfirmed(epoch, join.session.id, SCREEN_RTC_SEQUENCE_START, now, 1);

  // 1. Concurrent direct probe succeeds prepare, and closing a failed probe MUST NOT close relay or reset stream!
  const failedProbe = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: join.session.id, generation: join.session.generation, mode: "lan" }) as { nonce: string };
  expect(failedProbe.nonce).not.toBe(relayPrep.nonce);
  const abandonedSeq = SCREEN_RTC_SEQUENCE_START + 1;
  await screen.rtcRequest(remote.session, { type: "offer", sessionId: join.session.id, generation: join.session.generation, nonce: failedProbe.nonce, sdp: lanSdp("recvonly"), signature: signOffer(join, failedProbe.nonce, "lan", lanSdp("recvonly")) });
  screen.rtcFrame(epoch, { type: "rtc-frame", sessionId: join.session.id, nonce: failedProbe.nonce, streamGeneration: 1, frameSequence: abandonedSeq, rtpTimestamp: 150, captureMs: now });
  screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: abandonedSeq });
  screen.serviceFrameConfirmed(epoch, join.session.id, abandonedSeq, now, 1);
  // The viewer times out before the confirmation arrives. Neither its close nor
  // a late decision for the cancelled nonce may tear down the healthy relay.
  await screen.rtcRequest(remote.session, { type: "close", sessionId: join.session.id, generation: join.session.generation, nonce: failedProbe.nonce });
  screen.viewerCommand(join.session.id, { type: "rtc-promote", sessionId: join.session.id, generation: join.session.generation, nonce: failedProbe.nonce, frameSequence: abandonedSeq });
  expect(serviceCommands.some(c => c.type === "rtc-activate" && c.nonce === failedProbe.nonce)).toBe(false);
  expect(relayCloses).toHaveLength(0);
  expect(serviceCommands.filter(c => c.type === "reset")).toHaveLength(0);

  // 2. Second direct probe completes offer -> rtc-frame -> ack -> target confirmation:
  //    Hub promotes direct probe, releases relay lease, activates direct, with ZERO stream reset!
  now += 1000;
  const okProbe = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: join.session.id, generation: join.session.generation, mode: "lan" }) as { nonce: string };
  await screen.rtcRequest(remote.session, { type: "offer", sessionId: join.session.id, generation: join.session.generation, nonce: okProbe.nonce, sdp: lanSdp("recvonly"), signature: signOffer(join, okProbe.nonce, "lan", lanSdp("recvonly")) });
  expect(relayCloses).toHaveLength(0); // Relay STILL alive until direct frame confirms!

  const directSeq = abandonedSeq + 1;
  screen.rtcFrame(epoch, { type: "rtc-frame", sessionId: join.session.id, nonce: okProbe.nonce, streamGeneration: 1, frameSequence: directSeq, rtpTimestamp: 200, captureMs: now });
  screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: directSeq });
  screen.serviceFrameConfirmed(epoch, join.session.id, directSeq, now, 1);
  expect(relayCloses).toHaveLength(0);
  expect(serviceCommands.some(c => c.type === "rtc-activate" && c.nonce === okProbe.nonce)).toBe(false);
  screen.viewerCommand(join.session.id, { type: "rtc-promote", sessionId: join.session.id, generation: join.session.generation, nonce: failedProbe.nonce, frameSequence: directSeq });
  expect(relayCloses).toHaveLength(0);
  const promote = { type: "rtc-promote", sessionId: join.session.id, generation: join.session.generation, nonce: okProbe.nonce, frameSequence: directSeq };
  screen.viewerCommand(join.session.id, { ...promote, activate: true });
  screen.viewerCommand(join.session.id, promote);
  expect(relayCloses).toHaveLength(0);
  // The approval can take longer than a frame's input freshness window. The
  // viewer keeps receiving relay frames and only its final decision retires it.
  now += 2300;
  screen.viewerCommand(join.session.id, { ...promote, activate: true });
  expect(relayCloses).toHaveLength(1);
  expect(serviceCommands.filter(c => c.type === "reset")).toHaveLength(0);
  expect(serviceCommands.some(c => c.type === "rtc-activate" && c.nonce === okProbe.nonce)).toBe(true);
  expect(serviceCommands.some(c => c.type === "rtc-close" && c.nonce === relayPrep.nonce)).toBe(true);
});

it("protects #732 active TCP stream across RelayTunnel control reconnect, falls back cleanly to TCP, and auto-recovers UDP on the same session", async () => {
  const wait = async (cond: () => boolean | Promise<boolean>, ms = 12_000) => {
    const end = performance.now() + ms;
    while (!(await cond())) {
      if (performance.now() > end) throw new Error("wait timed out");
      await new Promise(r => setTimeout(r, 30));
    }
  };
  let relayAddr = "127.0.0.1", relayPort = 0;
  let udpStalled = false;
  const activeVideos: Array<{ emitVideoFrame: (rtp: number, w?: number, h?: number) => void }> = [];

  class FakeVideo {
    muted = false; playsInline = false; autoplay = false; style: Record<string, string> = {}; srcObject: unknown = null;
    private cb?: (now: number, meta: Record<string, number>) => void;
    private nextId = 1;
    setAttribute() {}
    remove() { const i = activeVideos.indexOf(this); if (i >= 0) activeVideos.splice(i, 1); }
    async play() {}
    requestVideoFrameCallback(cb: (now: number, meta: Record<string, number>) => void) { this.cb = cb; return this.nextId++; }
    cancelVideoFrameCallback() { this.cb = undefined; }
    emitVideoFrame(rtpTimestamp: number, width = 1280, height = 720) {
      if (!this.srcObject) return;
      const cb = this.cb; this.cb = undefined; cb?.(performance.now(), { rtpTimestamp, width, height });
    }
  }
  vi.stubGlobal("HTMLVideoElement", FakeVideo);
  vi.stubGlobal("MediaStream", class { constructor(readonly tracks: unknown[]) {} });
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }] }) });
  vi.stubGlobal("VideoDecoder", class {
    state = "unconfigured";
    private out: (frame: { timestamp: number; close(): void }) => void;
    constructor(init: { output: (frame: { timestamp: number; close(): void }) => void }) { this.out = init.output; }
    configure() { this.state = "configured"; }
    decode(chunk: { timestamp: number }) { this.out({ timestamp: chunk.timestamp, close() {} }); }
    close() { this.state = "closed"; }
  });
  vi.stubGlobal("EncodedVideoChunk", class { timestamp: number; constructor(init: { timestamp: number }) { this.timestamp = init.timestamp; } });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => { setTimeout(cb, 0); return 1; });
  vi.stubGlobal("document", {
    body: { append(el: FakeVideo) { activeVideos.push(el); } },
    createElement(tag: string) { return tag === "video" ? new FakeVideo() : { width: 0, height: 0, getContext: () => ({ drawImage() {} }) }; },
  });
  vi.stubGlobal("RTCPeerConnection", class FakePC extends EventTarget {
    connectionState = "new"; iceConnectionState = "new"; iceGatheringState = "new"; localDescription: unknown = null;
    ontrack?: (ev: unknown) => void; onicecandidate?: (ev: unknown) => void; onicegatheringstatechange?: () => void;
    addTransceiver() { return { setCodecPreferences() {} }; }
    async createOffer() { return { type: "offer", sdp: relaySdp("recvonly", relayAddr, relayPort) }; }
    async setLocalDescription(d: unknown) {
      this.localDescription = d;
      setTimeout(() => { this.iceGatheringState = "complete"; this.onicecandidate?.({ candidate: null }); this.onicegatheringstatechange?.(); this.dispatchEvent(new Event("icegatheringstatechange")); }, 20);
    }
    async setRemoteDescription() { this.connectionState = "connected"; this.iceConnectionState = "connected"; this.ontrack?.({ track: { kind: "video" } }); }
    async getStats() {
      return new Map<string, Record<string, unknown>>([
        ["inbound", { type: "inbound-rtp", kind: "video", transportId: "t1", codecId: "c1", bytesReceived: 50000, framesDropped: 0 }],
        ["t1", { type: "transport", dtlsState: "connected", selectedCandidatePairId: "p1" }],
        ["p1", { type: "candidate-pair", localCandidateId: "lc", remoteCandidateId: "rc" }],
        ["lc", { type: "local-candidate", candidateType: "relay", protocol: "udp", address: relayAddr, port: relayPort }],
        ["rc", { type: "remote-candidate", candidateType: "relay", protocol: "udp", address: relayAddr, port: relayPort }],
        ["c1", { type: "codec", mimeType: "video/VP8" }],
      ]);
    }
    close() { this.connectionState = "closed"; }
  });

  const dir = await mkdtemp(path.join(os.tmpdir(), "screen-732-udp-recover-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const openssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=Fixture CA", "-addext", "basicConstraints=critical,CA:TRUE"]);
  const certPair = async (name: string, purpose: string) => {
    openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}.test`]);
    await writeFile(path.join(dir, `${name}.ext`), `subjectAltName=DNS:${name}.test\nextendedKeyUsage=${purpose}\n`);
    openssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-days", "1", "-extfile", `${name}.ext`]);
    return { key: await readFile(path.join(dir, `${name}.key`)), cert: await readFile(path.join(dir, `${name}.pem`)) };
  };
  const ca = await readFile(path.join(dir, "ca.pem")), serverPair = await certPair("relay", "serverAuth"), clientPair = await certPair("host", "clientAuth");
  const fingerprint = new X509Certificate(clientPair.cert).fingerprint256;

  let tunnel: RelayTunnel | undefined;
  const hub = await HubServer.start({ stateDir: dir, screenUdpRelay: {
    endpoint: () => tunnel?.screenUdpEndpoint,
    lease: () => tunnel?.screenUdpLease() ?? Promise.resolve(undefined),
    preferRelay: () => true,
  } });
  cleanups.push(() => hub.close());
  const relay = await RelayServer.start({ publicHost: "127.0.0.1", publicPort: 0, tunnelHost: "127.0.0.1", tunnelPort: 0,
    serverName: "hub.test", clientFingerprint256: fingerprint, tls: { ca, ...serverPair }, screenUdp: { address: "127.0.0.1", hosts: [fingerprint] } });
  cleanups.push(() => relay.close());
  tunnel = new RelayTunnel({ host: "127.0.0.1", port: relay.status.tunnelPort, servername: "relay.test", tls: { ca, ...clientPair },
    targetHost: "127.0.0.1", targetPort: Number(new URL(hub.url).port) });
  tunnel.start();
  cleanups.push(() => tunnel!.stop());
  await wait(() => !!tunnel!.screenUdpEndpoint);

  const owner = testDevice("local732"), viewerDev = testDevice("viewer732");
  await hub.enrollLocalController(deviceFields(owner)); await enrollTrusted(hub.auth, viewerDev);
  const local = await loginFor(hub.auth, owner), remote = await loginFor(hub.auth, viewerDev);
  const command = { operation: "screen.configure" as const, expectedRevision: 0, enabled: true, udpBoost: true, requestId: randomUUID(), grants: [{ deviceId: viewerDev.deviceId, publicKey: viewerDev.publicKey, permission: "control" as const }] };
  const statement = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
  await hub.remoteScreen.configure(local.session, command, { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") });
  const stopControl = await startHubControl(dir, () => ({ running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }), () => {},
    { screenServiceTicket: (id: string) => hub.remoteScreen.serviceTicket(id) });
  cleanups.push(stopControl);

  const addon = {
    screenSession: () => ({ available: true, onConsole: true, locked: false, unique: "00000000-0000-0000-0000-000000000001", audit: 1 }),
    screenDisplayUuid: () => "display", screenCursor: () => ({ x: 0, y: 0 }), screenCaptureAccess: () => true,
    screenMouse: () => {}, screenScroll: () => {}, screenKey: () => {}, screenText: () => {},
    screenReleaseAll: () => 0, screenReleaseStale: () => {},
    screenMonitorStart: () => {}, screenMonitorPoll: () => ({ alive: true, failed: false, foreign: 0, interrupted: 0 }), screenMonitorStop: () => {},
  };
  const electron = {
    screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1, rotation: 0, label: "Display" }] }),
    powerMonitor: new EventEmitter(),
    systemPreferences: { getMediaAccessStatus: () => "granted", isTrustedAccessibilityClient: () => true },
    shell: { openExternal: async () => {} },
  };

  let captureHooks: { onMessage: (m: Record<string, unknown>) => void } | undefined;
  let captureStarted = false, currentGen = 1, rtcNonce: string | undefined, rtcOnly = false, tcpSeq = 0, rtcSeq = SCREEN_RTC_SEQUENCE_START, rtpTs = 90000;
  const service = new ScreenService({
    electron, addon, stateDir: path.join(dir, "app"), platform: "darwin",
    hostControl: { ticket: (id: string) => screenServiceTicket(dir, id) },
    captureHost: (hooks: { onMessage: (m: Record<string, unknown>) => void }) => {
      captureHooks = hooks;
      return {
        start: async (s: { sessionId: string; streamGeneration: number }) => { currentGen = s.streamGeneration; captureStarted = true; hooks.onMessage({ type: "started", sessionId: s.sessionId, cursor: "always" }); },
        reset: (id: string, gen: number) => {
          currentGen = gen;
          if (!rtcOnly) {
            hooks.onMessage({ type: "stream", sessionId: id, stream: { type: "stream", streamGeneration: gen, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } } });
            const seq = ++tcpSeq;
            hooks.onMessage({ type: "captured", sessionId: id, captureMs: Date.now() });
            hooks.onMessage({ type: "frame", sessionId: id, sequence: seq, streamGeneration: gen, captureMs: Date.now(), geometryRevision: 1, key: true,
              bytes: writeScreenFrame({ key: true, codec: "vp8", sequence: seq, geometryRevision: 1, streamGeneration: gen, captureMs: Date.now(), width: 1280, height: 720 }, new Uint8Array([1, 2, 3])) });
          }
          return true;
        },
        pause: () => true, keyframe: () => {}, credit: () => {}, stop: () => {}, close: () => {},
        rtc: (c: { type: string; sessionId: string; nonce: string; ice?: { address: string; port: number } }) => {
          if (c.type === "rtc-offer") {
            rtcNonce = c.nonce;
            const addr = c.ice?.address ?? relayAddr, port = c.ice?.port ?? relayPort;
            queueMicrotask(() => hooks.onMessage({ type: "rtc-answer", sessionId: c.sessionId, nonce: c.nonce, sdp: relaySdp("sendonly", addr, port) }));
            return true;
          }
          if (c.type === "rtc-activate") { rtcOnly = true; return true; }
          if (c.type === "rtc-close") { if (rtcNonce === c.nonce) { rtcNonce = undefined; rtcOnly = false; } return true; }
          return false;
        },
      };
    },
  });
  cleanups.push(() => service.dispose());
  await service.start();
  await wait(() => service.status().registered);

  const join = await hub.remoteScreen.open(remote.session, { desktopId: service.desktopId, displayId: "display", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, { rtc: true, rtcRelayFirst: true, relayId: "relay1", route: "tcp_vps_relay" });
  const wsTransport: ScreenViewerTransport = joined => {
    let receive: ((value: unknown) => void) | undefined, closed = false;
    let control: WebSocket, media: WebSocket;
    return {
      async open(_network, events) {
        const port = Number(new URL(hub.instanceUrl).port);
        const mk = (kind: "control" | "media", ticket: string) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/screen/v1/${kind}`);
          ws.binaryType = "arraybuffer";
          ws.on("open", () => ws.send(JSON.stringify({ type: "hello", ticket })));
          ws.on("message", (data, isBinary) => {
            if (isBinary) {
              const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
              receive?.(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
            } else {
              receive?.(JSON.parse(String(data)));
            }
          });
          ws.on("close", () => { if (!closed) events.fail("screen_channel_closed"); });
          return ws;
        };
        control = mk("control", joined.controlTicket);
        media = mk("media", joined.mediaTicket);
        events.attach({
          start: cb => { receive = cb; },
          close: () => { closed = true; control.close(); media.close(); },
          postMessage: msg => { if (control.readyState === WebSocket.OPEN && msg.type !== "received" && msg.type !== "input-focus") control.send(JSON.stringify(msg)); },
        });
      },
      close: () => { closed = true; control?.close(); media?.close(); },
    };
  };

  const rtcSignaling = {
    request: async (req: Record<string, unknown>) => {
      if (req.type === "prepare" && req.mode !== "relay") throw new Error("screen_rtc_candidate_unavailable");
      const res = await hub.remoteScreen.rtcRequest(remote.session, req) as { ice?: { address: string; port: number } };
      if (req.type === "prepare" && res?.ice?.address && res?.ice?.port) { relayAddr = res.ice.address; relayPort = res.ice.port; }
      return res;
    },
    signOffer: async (scope: { id: string; generation: string; deviceId: string }, nonce: string, mode: ScreenRtcMode, sdp: string) => {
      const text = screenRtcOfferText({ sessionId: scope.id, generation: scope.generation, deviceId: scope.deviceId, nonce, mode, sdp });
      return sign(null, deviceProof(scope.deviceId, nonce, createHash("sha256").update(text).digest("base64url")), viewerDev.privateKey).toString("base64");
    },
    verifyAnswer: () => true,
  };

  const fakeCanvas = { width: 0, height: 0, focus: () => {}, getContext: () => ({ drawImage: () => {} }) } as unknown as HTMLCanvasElement;
  const viewer = new RemoteScreenViewer(join, fakeCanvas, () => {}, { transport: wsTransport, inputActive: () => true, rtcSignaling, udpRequested: true, routeHint: "tcp_vps_relay" });
  cleanups.push(() => viewer.dispose());
  await viewer.open({});
  await wait(() => captureStarted);
  captureHooks!.onMessage({ type: "stream", sessionId: join.session.id, stream: { type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } } });
  const pump = setInterval(() => {
    const now = Date.now();
    captureHooks!.onMessage({ type: "captured", sessionId: join.session.id, captureMs: now });
    if (!rtcOnly) {
      const seq = ++tcpSeq;
      captureHooks!.onMessage({ type: "frame", sessionId: join.session.id, sequence: seq, streamGeneration: currentGen, captureMs: now, geometryRevision: 1, key: seq === 1,
        bytes: writeScreenFrame({ key: seq === 1, codec: "vp8", sequence: seq, geometryRevision: 1, streamGeneration: currentGen, captureMs: now, width: 1280, height: 720 }, new Uint8Array([1, 2, 3])) });
    }
    if (rtcNonce && !udpStalled && activeVideos.length) {
      rtpTs += 3000;
      const seq = rtcSeq++;
      captureHooks!.onMessage({ type: "rtc-frame", sessionId: join.session.id, nonce: rtcNonce, streamGeneration: currentGen, frameSequence: seq, rtpTimestamp: rtpTs, captureMs: now });
      activeVideos.at(-1)?.emitVideoFrame(rtpTs, 1280, 720);
    }
  }, 80);
  cleanups.push(() => clearInterval(pump));

  // 1. Upgrades to UDP over relay.
  await wait(() => viewer.state.metrics?.udpConnected === true && viewer.state.fresh);

  // 2. Simulate #732 RelayTunnel control drop (clears relay UDP allocations while keeping active TCP streams alive),
  //    causing UDP to stall and fall back cleanly to TCP on the SAME session!
  udpStalled = true;
  (tunnel as unknown as { control?: { destroy: () => void } }).control?.destroy();
  await wait(() => viewer.state.metrics?.udpConnected === false && viewer.state.fresh && viewer.state.state !== "closed", 8_000);
  expect(viewer.state.state).toBe("viewing");

  // 3. #732 RelayTunnel reconnects control and re-advertises screen-udp-ready; restore UDP delivery.
  await wait(() => tunnel!.online && !!tunnel!.screenUdpEndpoint, 8_000);
  udpStalled = false;

  // 4. Viewer automatically retries UDP and recovers UDP on the SAME session without reconnecting!
  await wait(() => viewer.state.metrics?.udpConnected === true && viewer.state.fresh, 12_000);
  const sessions = (await hub.remoteScreen.status(remote.session)).sessions;
  expect(sessions).toHaveLength(1);
  expect(sessions[0]?.id).toBe(join.session.id);
}, 30_000);
