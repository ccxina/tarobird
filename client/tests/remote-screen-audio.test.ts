import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenJoin } from "../../src/client-protocol/remote-screen.js";
import { screenRtcConfiguration } from "../../src/client-protocol/screen-rtc-browser.js";
import { SCREEN_RTC_SEQUENCE_START, type ScreenRtcFrame } from "../../src/client-protocol/screen-rtc.js";
import { setLocale } from "../src/i18n.js";
import { RemoteScreenViewer } from "../src/remote-screen-viewer.js";
import {
  DEFAULT_SCREEN_AUDIO_PREF,
  readScreenAudioPref,
  resolveScreenAudioAvailability,
  screenAudioReasonLabel,
  writeScreenAudioPref,
} from "../src/screen-audio-prefs.js";
import { ScreenRtcReceiver } from "../src/screen-rtc-receiver.js";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

describe("remote screen audio preferences & localized availability reasons", () => {
  afterEach(() => { setLocale("zh"); });

  it("defaults OFF and persists the sound switch independently per Host", () => {
    const store = memoryStorage();
    expect(readScreenAudioPref("host-a", store)).toEqual(DEFAULT_SCREEN_AUDIO_PREF);
    expect(readScreenAudioPref("host-a", store).enabled).toBe(false);

    writeScreenAudioPref("host-a", { enabled: true }, store);
    writeScreenAudioPref("host-b", { enabled: false }, store);

    expect(readScreenAudioPref("host-a", store)).toEqual({ enabled: true });
    expect(readScreenAudioPref("host-b", store)).toEqual({ enabled: false });
    expect(readScreenAudioPref("host-c", store)).toEqual(DEFAULT_SCREEN_AUDIO_PREF);
  });

  it("reads only the on/off switch from preferences saved with the removed mute and volume fields", () => {
    const store = memoryStorage();
    store.setItem("tarobird.screenAudioPrefs.v1", JSON.stringify({ "host-old": { enabled: true, muted: true, volume: 0.3 } }));
    expect(readScreenAudioPref("host-old", store)).toEqual({ enabled: true });
    expect(writeScreenAudioPref("host-old", { enabled: false }, store)).toEqual({ enabled: false });
    expect(JSON.parse(store.getItem("tarobird.screenAudioPrefs.v1")!)).toEqual({ "host-old": { enabled: false } });
  });

  it("handles corrupt or throwing storage gracefully without failing", () => {
    const broken = { getItem: () => "{not-json", setItem: () => { throw new Error("quota"); } };
    expect(readScreenAudioPref("host-a", broken)).toEqual(DEFAULT_SCREEN_AUDIO_PREF);
    expect(writeScreenAudioPref("host-a", { enabled: true }, broken)).toEqual({ enabled: true });
  });

  it("classifies unavailable reasons accurately and localizes in zh / en / ja", () => {
    expect(resolveScreenAudioAvailability({
      hostAudioAvailable: false, udpEnabled: true, connected: false, udpConnected: false,
    })).toEqual({ available: false, reasonCode: "host_outdated" });

    expect(resolveScreenAudioAvailability({
      hostAudioAvailable: true, audioStatus: { allowed: true, targetSupported: false }, desktopOnline: true,
      udpEnabled: true, connected: false, udpConnected: false,
    })).toEqual({ available: false, reasonCode: "target_unsupported" });

    expect(resolveScreenAudioAvailability({
      hostAudioAvailable: true, audioStatus: { allowed: false, targetSupported: true }, desktopOnline: true,
      udpEnabled: true, connected: false, udpConnected: false,
    })).toEqual({ available: false, reasonCode: "host_disabled" });

    // TCP transport (UDP disabled OR UDP fell back to TCP).
    expect(resolveScreenAudioAvailability({
      hostAudioAvailable: true, audioStatus: { allowed: true, targetSupported: true }, desktopOnline: true,
      udpEnabled: false, connected: true, udpConnected: false, rtcProgress: "not_negotiated",
    })).toEqual({ available: false, reasonCode: "udp_required" });

    expect(resolveScreenAudioAvailability({
      hostAudioAvailable: true, audioStatus: { allowed: true, targetSupported: true }, desktopOnline: true,
      udpEnabled: true, connected: true, udpConnected: false, rtcProgress: "ice",
    })).toEqual({ available: false, reasonCode: "udp_required" });

    // Available when Host allows sound and UDP is enabled/connected.
    expect(resolveScreenAudioAvailability({
      hostAudioAvailable: true, audioStatus: { allowed: true, targetSupported: true }, desktopOnline: true,
      udpEnabled: true, connected: true, udpConnected: true, rtcProgress: "trying",
    })).toEqual({ available: true });

    // Localized reason strings across zh, en, ja.
    setLocale("zh");
    expect(screenAudioReasonLabel("udp_required")).toBe("声音仅在 UDP 下可用");
    expect(screenAudioReasonLabel("host_disabled")).toBe("被控电脑未允许共享声音");
    setLocale("en");
    expect(screenAudioReasonLabel("udp_required")).toBe("Sound is only available over UDP");
    expect(screenAudioReasonLabel("host_disabled")).toBe("Controlled computer hasn't allowed sound sharing");
    setLocale("ja");
    expect(screenAudioReasonLabel("udp_required")).toBe("音声は UDP 接続時のみ利用できます");
    expect(screenAudioReasonLabel("host_disabled")).toBe("操作対象コンピューターで音声共有が許可されていません");

    // Stale screen_audio_udp_required must NOT lock out audio once UDP is connected with an audio track.
    expect(resolveScreenAudioAvailability({
      hostAudioAvailable: true, audioStatus: { allowed: true, targetSupported: true }, desktopOnline: true,
      udpEnabled: true, connected: true, udpConnected: true, hasAudioChannel: true,
      rtcProgress: "trying", audioReason: "screen_audio_udp_required",
    })).toEqual({ available: true });
    // Without an audio track on the peer, screen_audio_udp_required still reports udp_required.
    expect(resolveScreenAudioAvailability({
      hostAudioAvailable: true, audioStatus: { allowed: true, targetSupported: true }, desktopOnline: true,
      udpEnabled: true, connected: true, udpConnected: true, hasAudioChannel: false,
      rtcProgress: "trying", audioReason: "screen_audio_udp_required",
    })).toEqual({ available: false, reasonCode: "udp_required" });
  });

  it("keeps audioAllowed undefined on non-RTC TCP sessions so Host allowAudio=true reports udp_required rather than host_disabled", () => {
    const canvas = { width: 640, height: 360, getContext: () => ({ drawImage: vi.fn() }), focus: vi.fn() } as unknown as HTMLCanvasElement;
    const tcpJoin: ScreenJoin = {
      session: {
        id: "screen_tcp_audio", generation: "gen_tcp", desktopId: "desktop_1", deviceId: "viewer_1",
        deviceName: "Viewer", state: "viewing", controlAllowed: false, createdAt: 1,
        display: { id: "1", nativeId: "1", name: "Main", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 },
      },
      controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 10_000, serverTime: 1,
    };
    const transport = () => ({ open: vi.fn(async () => {}), close: vi.fn() });
    const viewer = new RemoteScreenViewer(tcpJoin, canvas, () => {}, { transport });
    try {
      expect(viewer.state.audioAllowed).toBeUndefined();
      const hostStatus = { allowed: true, targetSupported: true };
      const effectiveAudioStatus = { ...hostStatus, ...(viewer.state.audioAllowed !== undefined ? { allowed: viewer.state.audioAllowed } : {}) };
      const availability = resolveScreenAudioAvailability({
        hostAudioAvailable: true,
        audioStatus: effectiveAudioStatus,
        desktopOnline: true,
        udpEnabled: false,
        connected: true,
        udpConnected: false,
        rtcProgress: viewer.state.rtcProgress,
        audioReason: viewer.state.audioReason,
      });
      expect(availability).toEqual({ available: false, reasonCode: "udp_required" });
      expect(screenAudioReasonLabel(availability.reasonCode)).toBe("声音仅在 UDP 下可用");
    } finally {
      viewer.dispose();
    }
  });

  it("configures max-bundle across all RTC modes to prevent TURN 437 allocation races", () => {
    expect(screenRtcConfiguration("lan")).toMatchObject({ bundlePolicy: "max-bundle" });
    expect(screenRtcConfiguration("tailscale")).toMatchObject({ bundlePolicy: "max-bundle" });
    expect(screenRtcConfiguration("p2p", { address: "203.0.113.10", port: 3478 })).toMatchObject({ bundlePolicy: "max-bundle" });
    expect(screenRtcConfiguration("relay", { address: "203.0.113.10", port: 3478, username: "u".repeat(24), credential: "p".repeat(32) })).toMatchObject({
      bundlePolicy: "max-bundle",
      iceTransportPolicy: "relay",
    });
  });
});

describe("ScreenRtcReceiver audio track lifecycle & background/visibility safety", () => {
  const session: ScreenJoin["session"] = {
    id: "screen_audio_rx", generation: "gen_audio_rx", desktopId: "desktop_1", deviceId: "viewer_1",
    deviceName: "Phone", state: "viewing", controlAllowed: false, createdAt: 1,
    display: { id: "1", nativeId: "1", name: "Main", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 },
  };
  const join: ScreenJoin = {
    session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 10_000, serverTime: 1, rtc: true, rtcAudio: true,
  };
  const nonce = "a".repeat(43);
  const signature = "A".repeat(86) + "==";
  const fp = Array(32).fill("00").join(":");
  const offerSdp = [
    "v=0",
    "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 5555 typ host",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", `a=fingerprint:sha-256 ${fp}`,
  ].join("\n");
  const answerSdp = [
    "v=0",
    "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 5556 typ host",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly", `a=fingerprint:sha-256 ${fp}`,
  ].join("\n");

  beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] }));
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  function setup(audioEnabled = false, opts: { joinOverride?: Partial<ScreenJoin>; onAudioStall?: () => void } = {}) {
    let videoCallback!: VideoFrameRequestCallback;
    const video = {
      style: {}, srcObject: null, muted: true, playsInline: true, autoplay: true,
      setAttribute: vi.fn(), remove: vi.fn(), play: vi.fn(async () => {}),
      requestVideoFrameCallback: vi.fn((cb: VideoFrameRequestCallback) => { videoCallback = cb; return 1; }),
      cancelVideoFrameCallback: vi.fn(),
    };
    const audioEl = {
      autoplay: false, muted: true, volume: 1, srcObject: null as unknown,
      play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(), setAttribute: vi.fn(),
    };
    const rtcConfigs: RTCConfiguration[] = [];
    type MockPeer = {
      iceGatheringState: string;
      connectionState: string;
      localDescription: RTCSessionDescriptionInit | undefined;
      ontrack: ((event: { track: MediaStreamTrack; receiver?: unknown }) => void) | null;
      addTransceiver: ReturnType<typeof vi.fn>;
      createOffer: () => Promise<{ type: string; sdp: string }>;
      setLocalDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
      setRemoteDescription: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      getStats: () => Promise<Map<string, Record<string, string | number>>>;
    };
    const peers: MockPeer[] = [];
    const transceivers: Array<{ kind: string; setCodecPreferences: ReturnType<typeof vi.fn> }> = [];
    const makePeer = (): MockPeer => {
      const p: MockPeer = {
        iceGatheringState: "complete",
        connectionState: "connected",
        localDescription: undefined as RTCSessionDescriptionInit | undefined,
        ontrack: null as ((event: { track: MediaStreamTrack; receiver?: unknown }) => void) | null,
        addTransceiver: vi.fn((kind: string) => {
          const tx = { kind, setCodecPreferences: vi.fn() };
          transceivers.push(tx);
          return tx;
        }),
        createOffer: async () => ({ type: "offer", sdp: transceivers.some(t => t.kind === "audio") ? offerSdp : [
          "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 5555 typ host",
        ].join("\n") }),
        setLocalDescription: async (desc: RTCSessionDescriptionInit) => { p.localDescription = desc; },
        setRemoteDescription: vi.fn(async () => {}),
        close: vi.fn(),
        getStats: async () => new Map<string, Record<string, string | number>>([
          ["video", { type: "inbound-rtp", kind: "video", transportId: "t", codecId: "c", bytesReceived: 100, framesDropped: 0 }],
          ["t", { dtlsState: "connected", selectedCandidatePairId: "p" }],
          ["p", { localCandidateId: "l", remoteCandidateId: "r" }],
          ["l", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
          ["r", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
          ["c", { mimeType: "video/VP8" }],
        ]),
      };
      peers.push(p);
      return p;
    };
    vi.stubGlobal("RTCPeerConnection", function (config: RTCConfiguration) { rtcConfigs.push(config); return makePeer(); });
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: (kind: string) => ({ codecs: kind === "audio" ? [{ mimeType: "audio/opus" }] : [{ mimeType: "video/VP8" }] }) });
    vi.stubGlobal("MediaStream", class { tracks: unknown[]; constructor(tracks: unknown[] = []) { this.tracks = tracks; } getAudioTracks() { return this.tracks; } });
    vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: () => video });

    const audioStates: Array<{ allowed: boolean; active: boolean; reason?: string }> = [];
    const requests: Array<Record<string, unknown>> = [];
    let audioEnabledByHub = opts.joinOverride ? opts.joinOverride.rtcAudio === true : true;
    const request = vi.fn(async (body: Record<string, unknown>) => {
      requests.push(body);
      if (body.type === "prepare") return { nonce, mode: body.mode };
      if (body.type === "offer") {
        const offerHasAudio = typeof body.sdp === "string" && body.sdp.includes("m=audio ");
        const sdp = offerHasAudio ? answerSdp : [
          "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 5556 typ host",
        ].join("\n");
        return { sdp, signature };
      }
      if (body.type === "audio") return { allowed: audioEnabledByHub, active: audioEnabledByHub && body.enabled === true };
      if (body.type === "close") return { ok: true };
      throw new Error("unexpected");
    });

    const receiver = new ScreenRtcReceiver(
      { ...join, ...opts.joinOverride },
      { request, signOffer: async () => signature, verifyAnswer: () => true },
      vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(),
      {
        videoElement: video as unknown as HTMLVideoElement,
        audioElement: audioEl as unknown as HTMLAudioElement,
        audioEnabled,
        onAudioState: s => audioStates.push(s),
        onAudioStall: opts.onAudioStall,
      },
    );

    const paintFirstFrame = async ({ confirm = true, withAudioTrack = true }: { confirm?: boolean; withAudioTrack?: boolean } = {}) => {
      void receiver.start();
      await vi.advanceTimersByTimeAsync(10);
      const peer = peers.at(-1)!;
      const audioTrack = { kind: "audio", onmute: null as (() => void) | null } as unknown as MediaStreamTrack;
      peer.ontrack?.({ track: { kind: "video" } as MediaStreamTrack });
      if (withAudioTrack) peer.ontrack?.({ track: audioTrack });
      await vi.advanceTimersByTimeAsync(10);
      const stamp: ScreenRtcFrame = {
        type: "rtc-frame", sessionId: session.id, nonce,
        streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 42, captureMs: 1,
      };
      receiver.receive(stamp);
      videoCallback(performance.now(), { rtpTimestamp: 42, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
      await vi.advanceTimersByTimeAsync(10);
      if (confirm) {
        receiver.confirmActiveFrame();
        await vi.advanceTimersByTimeAsync(10);
      }
      return { peer, audioTrack };
    };

    const paintCurrentPeer = async ({ confirm = true, withAudioTrack = true, rtp = 43 }: { confirm?: boolean; withAudioTrack?: boolean; rtp?: number } = {}) => {
      await vi.advanceTimersByTimeAsync(10);
      const peer = peers.at(-1)!;
      const audioTrack = { kind: "audio", onmute: null as (() => void) | null } as unknown as MediaStreamTrack;
      peer.ontrack?.({ track: { kind: "video" } as MediaStreamTrack });
      if (withAudioTrack) peer.ontrack?.({ track: audioTrack });
      await vi.advanceTimersByTimeAsync(10);
      const stamp: ScreenRtcFrame = {
        type: "rtc-frame", sessionId: session.id, nonce,
        streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START + rtp, rtpTimestamp: rtp, captureMs: 1,
      };
      receiver.receive(stamp);
      videoCallback(performance.now(), { rtpTimestamp: rtp, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
      await vi.advanceTimersByTimeAsync(10);
      if (confirm) {
        receiver.confirmActiveFrame();
        await vi.advanceTimersByTimeAsync(10);
      }
      return { peer, audioTrack };
    };

    return {
      receiver, peers, rtcConfigs, audioEl, transceivers, requests, audioStates,
      paintFirstFrame, paintCurrentPeer,
      setHubAudioAllowed: (v: boolean) => { audioEnabledByHub = v; },
    };
  }

  it("never attaches or plays audio when viewer toggle is OFF, plays on toggle ON, and stops immediately when hidden/backgrounded or on fallback", async () => {
    const f = setup(false);
    await f.paintFirstFrame();

    // Negotiated Opus audio transceiver with max-bundle, but ZERO audio requested or played while toggle is OFF!
    expect(f.rtcConfigs[0]?.bundlePolicy).toBe("max-bundle");
    expect(f.transceivers.some(t => t.kind === "audio")).toBe(true);
    expect(f.requests.some(r => r.type === "audio")).toBe(false);
    expect(f.audioEl.srcObject).toBeNull();
    expect(f.audioEl.play).not.toHaveBeenCalled();

    // Toggle ON -> sends { type: "audio", enabled: true }, attaches track unmuted, plays!
    const res = await f.receiver.setAudioEnabled(true);
    expect(res).toEqual({ allowed: true, active: true });
    expect(f.audioEl.srcObject).not.toBeNull();
    expect(f.audioEl.muted).toBe(false);
    expect(f.audioEl.play).toHaveBeenCalled();

    // Panel hidden / phone backgrounded -> immediately pauses, mutes, detaches srcObject, and stops remote audio capture!
    f.receiver.setAudioOutput({ visible: false });
    await vi.advanceTimersByTimeAsync(10);
    expect(f.audioEl.pause).toHaveBeenCalled();
    expect(f.audioEl.muted).toBe(true);
    expect(f.audioEl.srcObject).toBeNull();
    expect(f.requests.filter(r => r.type === "audio").at(-1)).toMatchObject({ type: "audio", enabled: false });

    // Clean stop leaves no stray audio.
    f.receiver.stop();
    expect(f.audioEl.srcObject).toBeNull();
  });

  it("waits for confirmActiveFrame before enabling saved or manual audio so it never races Hub frame confirmation", async () => {
    // 1. Saved audioEnabled: true does NOT send { type: "audio", enabled: true } on first paint before confirmActiveFrame.
    const f1 = setup(true);
    await f1.paintFirstFrame({ confirm: false });
    expect(f1.requests.some(r => r.type === "audio")).toBe(false);
    expect(f1.audioEl.srcObject).toBeNull();

    f1.receiver.confirmActiveFrame();
    await vi.advanceTimersByTimeAsync(10);
    expect(f1.requests.filter(r => r.type === "audio")).toHaveLength(1);
    expect(f1.audioEl.srcObject).not.toBeNull();
    expect(f1.audioStates.at(-1)).toMatchObject({ allowed: true, active: true });
    f1.receiver.stop();

    // 2. Manual setAudioEnabled(true) during the pre-confirmation window queues until confirmActiveFrame().
    const f2 = setup(false);
    await f2.paintFirstFrame({ confirm: false });
    let resolved: unknown;
    const pending = f2.receiver.setAudioEnabled(true).then(r => { resolved = r; return r; });
    await vi.advanceTimersByTimeAsync(10);
    expect(resolved).toBeUndefined();
    expect(f2.requests.some(r => r.type === "audio")).toBe(false);

    f2.receiver.confirmActiveFrame();
    await expect(pending).resolves.toEqual({ allowed: true, active: true });
    expect(f2.requests.filter(r => r.type === "audio")).toHaveLength(1);
    expect(f2.audioEl.srcObject).not.toBeNull();
    f2.receiver.stop();
  });

  it("stops and detaches audio immediately on UDP fallback to TCP", async () => {
    const f = setup(true);
    await f.paintFirstFrame();
    expect(f.audioEl.srcObject).not.toBeNull();
    expect(f.audioStates.at(-1)).toMatchObject({ allowed: true, active: true });

    f.receiver.fallback("media");
    await vi.advanceTimersByTimeAsync(10);
    expect(f.audioEl.pause).toHaveBeenCalled();
    expect(f.audioEl.muted).toBe(true);
    expect(f.audioEl.srcObject).toBeNull();
    expect(f.audioStates.at(-1)).toMatchObject({ active: false });
    f.receiver.stop();
  });

  it("notifies stall on active audio track mute, stops on external revocation/capture_ended, and renegotiates RTC when allowAudio turns ON mid-session", async () => {
    const onStall = vi.fn();
    const f = setup(true, { onAudioStall: onStall });
    const { audioTrack } = await f.paintFirstFrame();
    expect(f.audioEl.srcObject).not.toBeNull();

    // Track mutes while audio active -> triggers onAudioStall so viewer refreshes status immediately.
    (audioTrack as unknown as { onmute?: () => void }).onmute?.();
    expect(onStall).toHaveBeenCalledOnce();

    // External sync reports screen_audio_capture_ended -> detaches audio and reports reason.
    f.receiver.syncExternalAudioState({ allowed: true, active: false, reason: "screen_audio_capture_ended" });
    expect(f.audioEl.srcObject).toBeNull();
    expect(f.audioEl.muted).toBe(true);
    expect(f.audioStates.at(-1)).toEqual({ allowed: true, active: false, reason: "screen_audio_capture_ended" });

    // Re-enable succeeds, then external Host allowAudio revocation stops audio immediately.
    await expect(f.receiver.setAudioEnabled(true)).resolves.toEqual({ allowed: true, active: true });
    f.receiver.syncExternalAudioState({ allowed: false, active: false, reason: "screen_audio_not_allowed" });
    expect(f.audioEl.srcObject).toBeNull();
    expect(f.audioStates.at(-1)).toEqual({ allowed: false, active: false, reason: "screen_audio_not_allowed" });
    f.receiver.stop();

    // Mid-session allowAudio OFF -> ON on an audio-less UDP peer renegotiates RTC with m=audio instead of failing with screen_audio_udp_required.
    const f2 = setup(false, { joinOverride: { rtcAudio: undefined } });
    await f2.paintFirstFrame({ withAudioTrack: false });
    expect(f2.receiver.hasAudioChannel).toBe(false);
    expect(f2.transceivers.some(t => t.kind === "audio")).toBe(false);

    f2.setHubAudioAllowed(true);
    f2.receiver.syncExternalAudioState({ allowed: true, active: false });
    const enableRes = await f2.receiver.setAudioEnabled(true);
    expect(enableRes).toEqual({ allowed: true, active: false });
    await vi.advanceTimersByTimeAsync(10);

    // Renegotiation creates a second RTCPeerConnection WITH an audio transceiver and starts audio once confirmed!
    expect(f2.peers.length).toBeGreaterThanOrEqual(2);
    expect(f2.transceivers.some(t => t.kind === "audio")).toBe(true);
    await f2.paintCurrentPeer({ confirm: true, withAudioTrack: true, rtp: 99 });
    expect(f2.audioStates.at(-1)).toMatchObject({ allowed: true, active: true });
    expect(f2.audioEl.srcObject).not.toBeNull();
    f2.receiver.stop();
  });

  it("promoteProbe preserves active audio without redundant audio requests and resets audioActive when promoted peer lacks an audio track", async () => {
    const runProbeCase = async (probeHasAudio: boolean) => {
      const relayNonce = "r".repeat(43);
      const probeNonce = "p".repeat(43);
      let nextId = 0;
      const videos: Array<{ cb?: VideoFrameRequestCallback; [key: string]: unknown }> = [];
      const makeVideo = () => {
        const v: { cb?: VideoFrameRequestCallback; [key: string]: unknown } = {
          style: {}, srcObject: null, muted: true, playsInline: true, autoplay: true,
          setAttribute: vi.fn(), remove: vi.fn(), play: vi.fn(async () => {}),
          requestVideoFrameCallback: vi.fn((cb: VideoFrameRequestCallback) => { v.cb = cb; return ++nextId; }),
          cancelVideoFrameCallback: vi.fn(),
        };
        videos.push(v);
        return v;
      };
      const visibleVideo = makeVideo();
      const audioEl = {
        autoplay: false, muted: true, volume: 1, srcObject: null as unknown,
        play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(), setAttribute: vi.fn(),
      };
      const relayOfferSdp = [
        "v=0",
        "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 198.51.100.1 3478 typ relay",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", `a=fingerprint:sha-256 ${fp}`,
      ].join("\n");
      const relayAnswerSdp = [
        "v=0",
        "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 198.51.100.1 3478 typ relay",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly", `a=fingerprint:sha-256 ${fp}`,
      ].join("\n");
      const peers: Array<{ ontrack: ((e: { track: MediaStreamTrack }) => void) | null; close: ReturnType<typeof vi.fn> }> = [];
      vi.stubGlobal("RTCPeerConnection", function (cfg: RTCConfiguration) {
        const isRelay = cfg.iceTransportPolicy === "relay";
        const p = {
          iceGatheringState: "complete",
          connectionState: "connected",
          localDescription: undefined as RTCSessionDescriptionInit | undefined,
          ontrack: null as ((e: { track: MediaStreamTrack }) => void) | null,
          addTransceiver: vi.fn(() => ({ setCodecPreferences: vi.fn() })),
          createOffer: async () => ({ type: "offer", sdp: isRelay ? relayOfferSdp : offerSdp }),
          setLocalDescription: async (d: RTCSessionDescriptionInit) => { p.localDescription = d; },
          setRemoteDescription: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: async () => new Map<string, Record<string, string | number>>([
            ["video", { type: "inbound-rtp", kind: "video", transportId: "t", codecId: "c", bytesReceived: 100, framesDropped: 0 }],
            ["t", { dtlsState: "connected", selectedCandidatePairId: "p" }],
            ["p", { localCandidateId: "l", remoteCandidateId: "r" }],
            ["l", isRelay ? { protocol: "udp", candidateType: "relay", address: "198.51.100.1" } : { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
            ["r", isRelay ? { protocol: "udp", candidateType: "relay", address: "198.51.100.1" } : { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
            ["c", { mimeType: "video/VP8" }],
          ]),
        };
        peers.push(p);
        return p;
      });
      vi.stubGlobal("RTCRtpReceiver", { getCapabilities: (kind: string) => ({ codecs: kind === "audio" ? [{ mimeType: "audio/opus" }] : [{ mimeType: "video/VP8" }] }) });
      vi.stubGlobal("MediaStream", class { tracks: unknown[]; constructor(tracks: unknown[] = []) { this.tracks = tracks; } getAudioTracks() { return this.tracks; } });
      vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: (tag: string) => tag === "video" ? makeVideo() : { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }) } });

      const audioStates: Array<{ allowed: boolean; active: boolean; reason?: string }> = [];
      const audioRequests: Array<Record<string, unknown>> = [];
      let committed: { nonce: string; seq: number } | undefined;
      const request = vi.fn(async (body: Record<string, unknown>) => {
        if (body.type === "prepare") {
          return body.mode === "relay"
            ? { nonce: relayNonce, mode: "relay", ice: { address: "198.51.100.1", port: 3478, username: "u".repeat(24), credential: "p".repeat(32) } }
            : { nonce: probeNonce, mode: body.mode };
        }
        if (body.type === "offer") {
          return { sdp: body.nonce === relayNonce ? relayAnswerSdp : answerSdp, signature };
        }
        if (body.type === "audio") {
          audioRequests.push(body);
          return { allowed: true, active: body.enabled === true };
        }
        if (body.type === "close") return { ok: true };
        throw new Error("unexpected");
      });

      const receiver = new ScreenRtcReceiver(
        { ...join, rtcRelayFirst: true },
        { request, signOffer: async () => signature, verifyAnswer: () => true },
        vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(),
        {
          videoElement: visibleVideo as unknown as HTMLVideoElement,
          audioElement: audioEl as unknown as HTMLAudioElement,
          audioEnabled: true,
          onAudioState: s => audioStates.push(s),
          commitProbe: (n, seq, activate) => {
            if (!activate) committed = { nonce: n, seq };
            return true;
          },
        },
      );

      // 1. Start relay peer, paint and confirm -> audio activates once.
      void receiver.start();
      await vi.advanceTimersByTimeAsync(10);
      const relayTrack = { kind: "audio", id: "relay-audio", onmute: null } as unknown as MediaStreamTrack;
      peers[0]!.ontrack?.({ track: { kind: "video" } as MediaStreamTrack });
      peers[0]!.ontrack?.({ track: relayTrack });
      await vi.advanceTimersByTimeAsync(10);
      receiver.receive({ type: "rtc-frame", sessionId: session.id, nonce: relayNonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 1, captureMs: 1 });
      visibleVideo.cb!(performance.now(), { rtpTimestamp: 1, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
      receiver.confirmActiveFrame();
      await vi.advanceTimersByTimeAsync(10);
      expect(audioRequests).toHaveLength(1);
      expect(receiver.isAudioActive).toBe(true);

      // 2. Keep relay painted while waiting for the direct probe timer (10s).
      for (let t = 0; t < 11; t++) {
        visibleVideo.cb!(performance.now(), { rtpTimestamp: t + 2, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: t + 2, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(peers.length).toBeGreaterThanOrEqual(2);
      const probePeer = peers[1]!;
      const probeVideo = videos[1]!;
      const probeTrack = { kind: "audio", id: "probe-audio", onmute: null } as unknown as MediaStreamTrack;
      probePeer.ontrack?.({ track: { kind: "video" } as MediaStreamTrack });
      if (probeHasAudio) probePeer.ontrack?.({ track: probeTrack });
      await vi.advanceTimersByTimeAsync(10);
      const probeSeq = SCREEN_RTC_SEQUENCE_START + 50;
      receiver.receive({ type: "rtc-frame", sessionId: session.id, nonce: probeNonce, streamGeneration: 1, frameSequence: probeSeq, rtpTimestamp: 50, captureMs: 1 });
      probeVideo.cb!(performance.now(), { rtpTimestamp: 50, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
      await vi.advanceTimersByTimeAsync(10);
      receiver.confirmProbeFrame(probeSeq, true);
      await vi.advanceTimersByTimeAsync(10);
      expect(committed).toEqual({ nonce: probeNonce, seq: probeSeq });

      // 3. Commit promotion!
      expect(receiver.resolveCommit(probeNonce, probeSeq, true)).toBe(true);
      await vi.advanceTimersByTimeAsync(10);

      // NEVER fires a redundant sendRemoteAudio(true) during probe promotion!
      expect(audioRequests).toHaveLength(1);
      if (probeHasAudio) {
        expect(receiver.isAudioActive).toBe(true);
        expect((audioEl.srcObject as { getAudioTracks: () => unknown[] }).getAudioTracks()[0]).toBe(probeTrack);
      } else {
        expect(receiver.isAudioActive).toBe(false);
        expect(audioEl.srcObject).toBeNull();
        expect(audioStates.at(-1)).toMatchObject({ allowed: true, active: false });
      }
      receiver.stop();
    };

    await runProbeCase(true);
    await runProbeCase(false);
  });
});
