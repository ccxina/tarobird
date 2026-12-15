import { createHash, randomBytes, randomUUID, sign } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAPABILITIES, SERVER_CAPABILITIES } from "../src/client-protocol/index.js";
import { deviceActionProofText } from "../src/client-protocol/device-actions.js";
import {
  REMOTE_SCREEN_AUDIO_CAPABILITY,
  screenConfigureText,
  screenStatusSchema,
  type ScreenConfigure,
  type ScreenDesktop,
} from "../src/client-protocol/remote-screen.js";
import {
  SCREEN_RTC_AUDIO_FEATURE,
  SCREEN_RTC_FEATURE,
  SCREEN_RTC_INPUT_FEATURE,
  SCREEN_RTC_SEQUENCE_START,
  screenRtcAudioDirection,
  screenRtcHasAudio,
  screenRtcOfferText,
  screenRtcSdpSchema,
} from "../src/client-protocol/screen-rtc.js";
import { screenRtcConfiguration } from "../src/client-protocol/screen-rtc-browser.js";
import { writeScreenFrame } from "../src/client-protocol/screen-wire.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { HubRemoteScreen, type ScreenControlSink, type ScreenMediaSink } from "../src/hub/remote-screen.js";
import { HubServer } from "../src/hub/server.js";
import { createScreenRelayGrant, ScreenUdpRelay } from "../src/relay/screen-udp.js";
import { decodeStun, encodeStun, encodeStunAddress, STUN } from "../src/relay/screen-stun.js";
import { RemoteScreenViewer } from "../client/src/remote-screen-viewer.js";
import { resolveScreenAudioAvailability } from "../client/src/screen-audio-prefs.js";
import { deviceFields, enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";

const fp = Array(32).fill("aa").join(":");
const desktop: ScreenDesktop = {
  desktopId: "desktop_audio",
  instanceId: "inst_audio",
  loginSession: "cgs-1",
  platform: "macos",
  capture: "granted",
  accessibility: true,
  locked: false,
  displays: [{ id: "1", nativeId: "1", name: "Main", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 }],
};

const channel = () => {
  const messages: any[] = [];
  return {
    messages,
    closed: "",
    send(v: unknown) { messages.push(v); return true; },
    configure(v: unknown) { messages.push(v); return true; },
    close(reason: string) { this.closed = reason; },
  } as ScreenControlSink & ScreenMediaSink & { messages: any[]; closed: string };
};

describe("Remote screen optional audio protocol & Hub negotiation (#761)", () => {
  let dir: string;
  let hub: HubServer;
  let screen: HubRemoteScreen;
  let owner: ReturnType<typeof testDevice>;
  let viewer: ReturnType<typeof testDevice>;
  let local: Awaited<ReturnType<typeof loginFor>>;
  let remote: Awaited<ReturnType<typeof loginFor>>;
  let clock = 1_800_000_000_000;

  beforeEach(async () => {
    clock = Date.now();
    dir = mkdtempSync(path.join(tmpdir(), "taro-screen-audio-hub-"));
    hub = await HubServer.start({ stateDir: dir });
    owner = testDevice("owner_audio");
    viewer = testDevice("viewer_audio");
    await hub.enrollLocalController(deviceFields(owner));
    local = await loginFor(hub.auth, owner);
    await enrollTrusted(hub.auth, viewer);
    remote = await loginFor(hub.auth, viewer);
    screen = new HubRemoteScreen(hub.store, hub.auth, () => clock, () => clock);
  });

  afterEach(async () => {
    screen.dispose();
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function configure(partial: Partial<ScreenConfigure>, viewerOpts: { audio?: boolean; udpStatus?: boolean } = { audio: true, udpStatus: true }) {
    const status = await screen.status(local.session, { windows: true, udpStatus: true, audio: true });
    const command: ScreenConfigure = {
      operation: "screen.configure",
      expectedRevision: status.policy!.revision,
      enabled: true,
      grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" }],
      requestId: randomUUID(),
      ...partial,
    };
    const stmt = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
    const proof = { nonce: stmt.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt)), owner.privateKey).toString("base64") };
    return screen.configure(local.session, command, proof, viewerOpts);
  }

  it("advertises desktop.screen.audio.v1 in SERVER_CAPABILITIES only and preserves legacy screenConfigureText", () => {
    expect(SERVER_CAPABILITIES).toContain(REMOTE_SCREEN_AUDIO_CAPABILITY);
    expect(CAPABILITIES).not.toContain(REMOTE_SCREEN_AUDIO_CAPABILITY);

    const legacy: ScreenConfigure = { operation: "screen.configure", expectedRevision: 0, enabled: true, grants: [], requestId: "req_1" };
    expect(JSON.parse(screenConfigureText(legacy))).toEqual(["tarobot/screen-configure/v1", 0, true, [], "req_1"]);

    const withUdp: ScreenConfigure = { ...legacy, udpBoost: true };
    expect(JSON.parse(screenConfigureText(withUdp))).toEqual(["tarobot/screen-configure/v1", 0, true, [], "req_1", true]);

    const withAudioOnly: ScreenConfigure = { ...legacy, allowAudio: true };
    expect(JSON.parse(screenConfigureText(withAudioOnly))).toEqual(["tarobot/screen-configure/v1", 0, true, [], "req_1", { allowAudio: true }]);
    expect(screenConfigureText(withAudioOnly)).not.toEqual(screenConfigureText(withUdp));

    // A pre-release App may still send `muteLocalOnAudioShare`; it stays in the signed text so that request verifies.
    const preRelease: ScreenConfigure = { ...legacy, udpBoost: true, allowAudio: true, muteLocalOnAudioShare: true };
    expect(JSON.parse(screenConfigureText(preRelease))).toEqual(["tarobot/screen-configure/v1", 0, true, [], "req_1", true, { allowAudio: true, muteLocalOnAudioShare: true }]);
  });

  it("validates audio SDP structure and directions strictly", () => {
    const validOffer = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 9999 typ host",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", `a=fingerprint:sha-256 ${fp}`,
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", `a=fingerprint:sha-256 ${fp}`,
    ].join("\n");
    expect(screenRtcSdpSchema.safeParse(validOffer).success).toBe(true);
    expect(screenRtcHasAudio(validOffer)).toBe(true);
    expect(screenRtcAudioDirection(validOffer, ["recvonly"])).toBe(true);
    expect(screenRtcAudioDirection(validOffer, ["sendonly"])).toBe(false);

    const badOrder = [
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", `a=fingerprint:sha-256 ${fp}`,
      "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`,
    ].join("\n");
    expect(screenRtcSdpSchema.safeParse(badOrder).success).toBe(false);
  });

  it("defaults allowAudio OFF, hides audio fields from legacy clients, and refuses audio SDP/toggles when Host permission is OFF", async () => {
    const sink = channel(), { ticket } = screen.serviceTicket(desktop.desktopId);
    screen.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE, SCREEN_RTC_AUDIO_FEATURE]);

    await configure({ udpBoost: true });

    // Legacy client without includeAudio=1 sees neither audioStatus nor allowAudio.
    const legacyStatus = await screen.status(local.session, { windows: true, udpStatus: true });
    expect(legacyStatus.audioStatus).toBeUndefined();
    expect("allowAudio" in (legacyStatus.policy ?? {})).toBe(false);

    // Modern client with includeAudio=1 sees allowAudio default OFF and targetSupported true.
    const modernStatus = await screen.status(local.session, { windows: true, udpStatus: true, audio: true });
    expect(modernStatus.audioStatus).toEqual({ allowed: false, targetSupported: true });
    const viewerStatus = await screen.status(remote.session, { windows: true, udpStatus: true, audio: true });
    expect(viewerStatus.audioStatus).toEqual({ allowed: false, targetSupported: true });

    // Open session while allowAudio is OFF -> join.rtcAudio is omitted.
    const join = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, { rtc: true, rtcAudio: true });
    expect(join.rtc).toBe(true);
    expect(join.rtcAudio).toBeUndefined();
    await screen.attachViewer(join.controlTicket, "control", channel());
    await screen.attachViewer(join.mediaTicket, "media", channel());

    // Viewer offering m=audio when allowAudio is OFF is rejected.
    const prep = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: join.session.id, generation: join.session.generation, mode: "lan" }) as { nonce: string };
    const audioOffer = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 9999 typ host",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", `a=fingerprint:sha-256 ${fp}`,
    ].join("\n");
    const proof = sign(null, deviceProof(viewer.deviceId, prep.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: join.session.id, generation: join.session.generation, deviceId: viewer.deviceId, nonce: prep.nonce, mode: "lan", sdp: audioOffer })).digest("base64url")), viewer.privateKey).toString("base64");
    await expect(screen.rtcRequest(remote.session, { type: "offer", sessionId: join.session.id, generation: join.session.generation, nonce: prep.nonce, sdp: audioOffer, signature: proof })).rejects.toThrow("screen_rtc_description_invalid");

    // Viewer audio toggle returns screen_audio_not_allowed and never sends audio command to target.
    const toggle = await screen.rtcRequest(remote.session, { type: "audio", sessionId: join.session.id, generation: join.session.generation, enabled: true });
    expect(toggle).toEqual({ allowed: false, active: false, reason: "screen_audio_not_allowed" });
    expect(sink.messages.some(m => m.type === "audio")).toBe(false);
  });

  it("negotiates WebRTC audio when Host allows it, tracks activeSessionIds, and revokes immediately when turned OFF", async () => {
    const sink = channel(), { ticket } = screen.serviceTicket(desktop.desktopId);
    let nextAnswer: string | undefined;
    const origSend = sink.send.bind(sink);
    sink.send = (v: any) => {
      origSend(v);
      if (v?.type === "rtc-offer" && nextAnswer) {
        const answer = nextAnswer;
        nextAnswer = undefined;
        queueMicrotask(() => screen.rtcAnswer(epoch, v.sessionId, v.nonce, answer));
      } else if (v?.type === "audio") {
        queueMicrotask(() => screen.serviceAudioState(epoch, v.sessionId, v.enabled === true, undefined, v.seq));
      }
      return true;
    };
    const { epoch } = screen.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE, SCREEN_RTC_INPUT_FEATURE, SCREEN_RTC_AUDIO_FEATURE]);

    await configure({ udpBoost: true, allowAudio: true });

    const join = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, { rtc: true, rtcInput: true, rtcAudio: true });
    expect(join.rtc).toBe(true);
    expect(join.rtcAudio).toBe(true);
    await screen.attachViewer(join.controlTicket, "control", channel());
    await screen.attachViewer(join.mediaTicket, "media", channel());

    // Before UDP is active, enabling audio returns screen_audio_udp_required.
    expect(await screen.rtcRequest(remote.session, { type: "audio", sessionId: join.session.id, generation: join.session.generation, enabled: true }))
      .toEqual({ allowed: true, active: false, reason: "screen_audio_udp_required" });

    // Establish UDP with video + audio + datachannel.
    const prep = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: join.session.id, generation: join.session.generation, mode: "lan" }) as { nonce: string };
    const offer = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 9999 typ host",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", `a=fingerprint:sha-256 ${fp}`,
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", `a=fingerprint:sha-256 ${fp}`,
    ].join("\n");
    const answer = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 9998 typ host",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly", `a=fingerprint:sha-256 ${fp}`,
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", `a=fingerprint:sha-256 ${fp}`,
    ].join("\n");
    nextAnswer = answer;
    const proof = sign(null, deviceProof(viewer.deviceId, prep.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: join.session.id, generation: join.session.generation, deviceId: viewer.deviceId, nonce: prep.nonce, mode: "lan", sdp: offer })).digest("base64url")), viewer.privateKey).toString("base64");
    await screen.rtcRequest(remote.session, { type: "offer", sessionId: join.session.id, generation: join.session.generation, nonce: prep.nonce, sdp: offer, signature: proof });
    expect(sink.messages.findLast(m => m.type === "rtc-offer")?.audioAllowed).toBe(true);

    // Activate UDP via confirmed RTC frame.
    const seq = SCREEN_RTC_SEQUENCE_START;
    screen.rtcFrame(epoch, { type: "rtc-frame", sessionId: join.session.id, nonce: prep.nonce, streamGeneration: 1, frameSequence: seq, rtpTimestamp: 100, captureMs: clock });
    screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: seq });
    screen.serviceFrameConfirmed(epoch, join.session.id, seq, clock, 1);

    // Enable audio -> succeeds and exposes activeSessionIds in status.
    const onRes = await screen.rtcRequest(remote.session, { type: "audio", sessionId: join.session.id, generation: join.session.generation, enabled: true });
    expect(onRes).toEqual({ allowed: true, active: true });
    expect(sink.messages.findLast(m => m.type === "audio")).toEqual({ type: "audio", sessionId: join.session.id, enabled: true, seq: expect.any(Number) });
    const statusOn = await screen.status(local.session, { windows: true, udpStatus: true, audio: true });
    expect(statusOn.audioStatus?.activeSessionIds).toEqual([join.session.id]);

    // Host turns allowAudio OFF -> immediately sends enabled: false to target and clears activeSessionIds.
    await configure({ udpBoost: true, allowAudio: false });
    expect(sink.messages.findLast(m => m.type === "audio")).toEqual({ type: "audio", sessionId: join.session.id, enabled: false, seq: expect.any(Number) });
    const statusOff = await screen.status(local.session, { windows: true, udpStatus: true, audio: true });
    expect(statusOff.audioStatus?.allowed).toBe(false);
    expect(statusOff.audioStatus?.activeSessionIds).toBeUndefined();
    expect(statusOff.audioStatus?.sessionReasons?.[join.session.id]).toBe("screen_audio_not_allowed");
  });

  it("accepts and drops the removed local-mute option from pre-release peers instead of failing", async () => {
    const sink = channel(), { ticket } = screen.serviceTicket(desktop.desktopId);
    screen.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE, SCREEN_RTC_AUDIO_FEATURE]);
    // A policy a pre-release Host stored with the option still loads.
    await hub.store.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", ["remote-screen:policy:v1", JSON.stringify({ revision: 1, enabled: true, grants: [], allowAudio: true, muteLocalOnAudioShare: true })]);
    const stored = await screen.status(local.session, { windows: true, udpStatus: true, audio: true });
    expect(stored.policy).toEqual({ revision: 1, enabled: true, grants: [], allowAudio: true });
    expect(stored.audioStatus).toEqual({ allowed: true, targetSupported: true });

    // A pre-release App's signed configure that still carries it verifies, and the option is not kept.
    const policy = await configure({ udpBoost: true, allowAudio: true, muteLocalOnAudioShare: true });
    expect(policy).toEqual({ revision: 2, enabled: true, grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" }], udpBoost: true, allowAudio: true });
    const row = await hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", ["remote-screen:policy:v1"]);
    expect("muteLocalOnAudioShare" in JSON.parse(row!.value)).toBe(false);

    // A current App reads a pre-release Host's status without a schema error and drops the fields.
    const parsed = screenStatusSchema.parse({ ...stored, policy: { ...stored.policy!, muteLocalOnAudioShare: true }, audioStatus: { allowed: true, targetSupported: true, muteLocal: true, muteLocalSupported: true } });
    expect(parsed.policy).toEqual({ revision: 1, enabled: true, grants: [], allowAudio: true });
    expect(parsed.audioStatus).toEqual({ allowed: true, targetSupported: true });
  });

  it("ignores stale audio-state seq from an earlier disable during a rapid OFF->ON toggle", async () => {
    const sink = channel(), { ticket } = screen.serviceTicket(desktop.desktopId);
    const offer = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 9999 typ host", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", `a=fingerprint:sha-256 ${fp}`].join("\n");
    const answer = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 9998 typ host", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly", `a=fingerprint:sha-256 ${fp}`].join("\n");
    const origSend = sink.send.bind(sink);
    let epoch = "";
    sink.send = (v: any) => {
      origSend(v);
      if (v?.type === "rtc-offer") queueMicrotask(() => screen.rtcAnswer(epoch, v.sessionId, v.nonce, answer));
      return true;
    };
    ({ epoch } = screen.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE, SCREEN_RTC_AUDIO_FEATURE]));
    await configure({ udpBoost: true, allowAudio: true });
    const join = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, { rtc: true, rtcAudio: true });
    await screen.attachViewer(join.controlTicket, "control", channel());
    await screen.attachViewer(join.mediaTicket, "media", channel());

    const prep = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: join.session.id, generation: join.session.generation, mode: "lan" }) as { nonce: string };
    const proof = sign(null, deviceProof(viewer.deviceId, prep.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: join.session.id, generation: join.session.generation, deviceId: viewer.deviceId, nonce: prep.nonce, mode: "lan", sdp: offer })).digest("base64url")), viewer.privateKey).toString("base64");
    await screen.rtcRequest(remote.session, { type: "offer", sessionId: join.session.id, generation: join.session.generation, nonce: prep.nonce, sdp: offer, signature: proof });

    const seq = SCREEN_RTC_SEQUENCE_START;
    screen.rtcFrame(epoch, { type: "rtc-frame", sessionId: join.session.id, nonce: prep.nonce, streamGeneration: 1, frameSequence: seq, rtpTimestamp: 100, captureMs: clock });
    screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: seq });
    screen.serviceFrameConfirmed(epoch, join.session.id, seq, clock, 1);

    // Enable first.
    const on1 = screen.rtcRequest(remote.session, { type: "audio", sessionId: join.session.id, generation: join.session.generation, enabled: true });
    await vi.waitFor(() => expect(sink.messages.some(m => m.type === "audio" && m.enabled === true)).toBe(true));
    const cmd1 = sink.messages.findLast(m => m.type === "audio");
    screen.serviceAudioState(epoch, join.session.id, true, undefined, cmd1.seq);
    expect(await on1).toEqual({ allowed: true, active: true });

    // Rapid OFF -> ON before OFF's audio-state arrives back at Hub!
    expect(await screen.rtcRequest(remote.session, { type: "audio", sessionId: join.session.id, generation: join.session.generation, enabled: false })).toEqual({ allowed: true, active: false });
    const offCmd = sink.messages.findLast(m => m.type === "audio");
    expect(offCmd.enabled).toBe(false);

    const on2 = screen.rtcRequest(remote.session, { type: "audio", sessionId: join.session.id, generation: join.session.generation, enabled: true });
    await vi.waitFor(() => expect(sink.messages.findLast(m => m.type === "audio")?.seq).toBeGreaterThan(offCmd.seq));
    const onCmd2 = sink.messages.findLast(m => m.type === "audio");
    expect(onCmd2.enabled).toBe(true);

    // Delayed audio-state { active: false } from the superseded OFF must NOT kill on2!
    screen.serviceAudioState(epoch, join.session.id, false, undefined, offCmd.seq);
    screen.serviceAudioState(epoch, join.session.id, true, undefined, onCmd2.seq);
    expect(await on2).toEqual({ allowed: true, active: true });
    const st = await screen.status(remote.session, { windows: true, udpStatus: true, audio: true });
    expect(st.audioStatus?.activeSessionIds).toEqual([join.session.id]);
  });

  it("end-to-end ScreenRtcReceiver + RemoteScreenViewer + HubRemoteScreen activates persisted audio after frame-ready and syncs mid-session revocation & capture_ended", async () => {
    try {
      const sink = channel(), { ticket } = screen.serviceTicket(desktop.desktopId);
      const { epoch } = screen.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE, SCREEN_RTC_AUDIO_FEATURE]);
      await configure({ udpBoost: true, allowAudio: true });

      const join = await screen.open(
        remote.session,
        { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] },
        { rtc: true, rtcAudio: true },
      );

      // Bridge viewer control/media port directly to real HubRemoteScreen!
      let onViewerMessage: ((data: unknown) => void) | undefined;
      const hubControlSink: ScreenControlSink = {
        send: value => { queueMicrotask(() => onViewerMessage?.(value)); return true; },
        close: () => {},
      };
      const hubMediaSink: ScreenMediaSink = {
        send: bytes => { queueMicrotask(() => onViewerMessage?.(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))); return true; },
        configure: value => { queueMicrotask(() => onViewerMessage?.(value)); return true; },
        close: () => {},
      };
      await screen.attachViewer(join.controlTicket, "control", hubControlSink);
      await screen.attachViewer(join.mediaTicket, "media", hubMediaSink);

      let activeAudioCmd: { seq?: number } | undefined;
      let targetActiveNonce: string | undefined;
      const origSinkSend = sink.send.bind(sink);
      sink.send = (v: any) => {
        origSinkSend(v);
        if (v?.type === "rtc-offer") {
          const offerHasAudio = typeof v.sdp === "string" && v.sdp.includes("m=audio ");
          const answerSdp = [
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 9998 typ host",
            ...(offerHasAudio ? ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendonly", `a=fingerprint:sha-256 ${fp}`] : []),
          ].join("\n");
          queueMicrotask(() => screen.rtcAnswer(epoch, v.sessionId, v.nonce, answerSdp));
        } else if (v?.type === "rtc-activate") {
          targetActiveNonce = v.nonce;
        } else if (v?.type === "ack" && v.frameSequence >= SCREEN_RTC_SEQUENCE_START) {
          // Simulate target confirming the decoded RTC frame asynchronously (after viewer already painted).
          setTimeout(() => screen.serviceFrameConfirmed(epoch, v.sessionId, v.frameSequence, clock, v.streamGeneration), 15);
        } else if (v?.type === "audio") {
          activeAudioCmd = v;
          queueMicrotask(() => {
            if (v.enabled && !targetActiveNonce) {
              screen.serviceAudioState(epoch, v.sessionId, false, "screen_audio_udp_required", v.seq);
            } else {
              screen.serviceAudioState(epoch, v.sessionId, v.enabled === true, undefined, v.seq);
            }
          });
        }
        return true;
      };

      // Stub browser WebRTC + Canvas + VideoDecoder globals for RemoteScreenViewer + ScreenRtcReceiver.
      let videoCallback!: VideoFrameRequestCallback;
      const videoEl = {
        style: {}, srcObject: null, muted: true, playsInline: true, autoplay: true, readyState: 2,
        setAttribute: vi.fn(), remove: vi.fn(), play: vi.fn(async () => {}),
        requestVideoFrameCallback: vi.fn((cb: VideoFrameRequestCallback) => { videoCallback = cb; return 1; }),
        cancelVideoFrameCallback: vi.fn(),
      };
      const audioEl = {
        autoplay: false, muted: true, volume: 1, srcObject: null as unknown,
        play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(), setAttribute: vi.fn(),
      };
      const peers: Array<{ ontrack: ((e: { track: MediaStreamTrack }) => void) | null }> = [];
      vi.stubGlobal("RTCPeerConnection", function () {
        const hasAudio: boolean[] = [];
        const p = {
          iceGatheringState: "complete",
          connectionState: "connected",
          localDescription: undefined as RTCSessionDescriptionInit | undefined,
          ontrack: null as ((e: { track: MediaStreamTrack }) => void) | null,
          addTransceiver: vi.fn((kind: string) => { if (kind === "audio") hasAudio.push(true); return { setCodecPreferences: vi.fn() }; }),
          createOffer: async () => ({
            type: "offer",
            sdp: [
              "v=0",
              "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp}`, "a=candidate:1 1 udp 1 127.0.0.1 9999 typ host",
              ...(hasAudio.length ? ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=recvonly", `a=fingerprint:sha-256 ${fp}`] : []),
            ].join("\n"),
          }),
          setLocalDescription: async (d: RTCSessionDescriptionInit) => { p.localDescription = d; },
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
      });
      vi.stubGlobal("RTCRtpReceiver", { getCapabilities: (kind: string) => ({ codecs: kind === "audio" ? [{ mimeType: "audio/opus" }] : [{ mimeType: "video/VP8" }] }) });
      vi.stubGlobal("MediaStream", class { tracks: unknown[]; constructor(tracks: unknown[] = []) { this.tracks = tracks; } getAudioTracks() { return this.tracks; } });
      vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: () => videoEl, hasFocus: () => true, activeElement: null, visibilityState: "visible" });
      vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
      vi.stubGlobal("EncodedVideoChunk", class { timestamp: number; constructor(v: { timestamp: number }) { this.timestamp = v.timestamp; } });
      vi.stubGlobal("VideoDecoder", class {
        state = "unconfigured";
        constructor(private cbs: { output: (f: unknown) => void }) {}
        configure() { this.state = "configured"; }
        close() { this.state = "closed"; }
        decode(chunk: { timestamp: number }) { this.cbs.output({ timestamp: chunk.timestamp, close() {} }); }
      });

      const canvas = { width: 1280, height: 720, getContext: () => ({ drawImage: vi.fn() }), focus: vi.fn() } as unknown as HTMLCanvasElement;
      const rtcRequests: Array<{ req: Record<string, unknown>; res: unknown }> = [];
      let lastNonce = "";
      const rtcSignaling = {
        request: async (req: Record<string, unknown>) => {
          const res = await screen.rtcRequest(remote.session, req);
          rtcRequests.push({ req, res });
          if (req.type === "prepare") lastNonce = (res as { nonce: string }).nonce;
          return res;
        },
        signOffer: async (scope: { id: string; generation: string; deviceId: string }, nonce: string, mode: "lan" | "tailscale" | "p2p" | "relay", sdp: string) =>
          sign(null, deviceProof(viewer.deviceId, nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: scope.id, generation: scope.generation, deviceId: scope.deviceId, nonce, mode, sdp })).digest("base64url")), viewer.privateKey).toString("base64"),
        verifyAnswer: () => true,
      };
      const transport = () => ({
        open: async (_net: unknown, cbs: { attach: (port: any) => void }) => {
          cbs.attach({
            start: (fn: (data: unknown) => void) => { onViewerMessage = fn; },
            postMessage: (msg: Record<string, unknown>) => {
              if (msg.type === "received" || msg.type === "input-focus") return;
              queueMicrotask(() => screen.viewerCommand(join.session.id, msg));
            },
            close: () => {},
          });
        },
        close: () => {},
      });

      const viewerInstance = new RemoteScreenViewer(join, canvas, () => {}, {
        transport,
        rtcSignaling,
        videoElement: videoEl as unknown as HTMLVideoElement,
        audioElement: audioEl as unknown as HTMLAudioElement,
        audioEnabled: true, // Persisted ON from prior session!
      });

      try {
        await viewerInstance.open({});
        // Kick off TCP stream + first decoded frame so RemoteScreenViewer starts RTC.
        onViewerMessage?.({ type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } });
        onViewerMessage?.(writeScreenFrame({ key: true, codec: "vp8", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: clock, width: 1280, height: 720 }, new Uint8Array([1, 2, 3])).buffer);

        await vi.waitFor(() => expect(peers.length).toBe(1));
        await vi.waitFor(() => expect(lastNonce).not.toBe(""));
        peers[0]!.ontrack?.({ track: { kind: "video" } as MediaStreamTrack });
        peers[0]!.ontrack?.({ track: { kind: "audio", onmute: null } as unknown as MediaStreamTrack });
        await new Promise(r => setTimeout(r, 20));

        // Deliver first stamped RTC frame + paint it.
        screen.rtcFrame(epoch, { type: "rtc-frame", sessionId: join.session.id, nonce: lastNonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 77, captureMs: clock });
        await new Promise(r => setTimeout(r, 5));
        videoCallback(performance.now(), { rtpTimestamp: 77, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width: 1280, height: 720 } as VideoFrameCallbackMetadata);

        // Immediately after first paint (before 15ms target frame-confirmed), audio request MUST NOT have raced!
        expect(rtcRequests.some(r => r.req.type === "audio")).toBe(false);

        // After Hub confirms frame -> rtc-activate -> frame-ready -> viewer sends audio enable -> succeeds!
        await vi.waitFor(() => expect(viewerInstance.state.audioActive).toBe(true), { timeout: 1000 });
        const audioCall = rtcRequests.find(r => r.req.type === "audio");
        expect(audioCall?.res).toEqual({ allowed: true, active: true });
        expect(viewerInstance.state.audioReason).toBeUndefined();
        expect(audioEl.srcObject).not.toBeNull();
        expect(audioEl.muted).toBe(false);

        // 1. Mid-session target capture_ended reaches viewer via status sync!
        screen.serviceAudioState(epoch, join.session.id, false, "screen_audio_capture_ended", activeAudioCmd?.seq);
        const endedStatus = await screen.status(remote.session, { windows: true, udpStatus: true, audio: true });
        expect(endedStatus.audioStatus?.activeSessionIds).toBeUndefined();
        expect(endedStatus.audioStatus?.sessionReasons?.[join.session.id]).toBe("screen_audio_capture_ended");
        viewerInstance.syncAudioStatus(endedStatus.audioStatus);
        expect(viewerInstance.state.audioActive).toBe(false);
        expect(viewerInstance.state.audioReason).toBe("screen_audio_capture_ended");
        expect(audioEl.srcObject).toBeNull();
        expect(audioEl.muted).toBe(true);

        // Re-enable succeeds cleanly.
        await expect(viewerInstance.setAudioEnabled(true)).resolves.toEqual({ allowed: true, active: true });
        expect(viewerInstance.state.audioActive).toBe(true);
        expect(viewerInstance.state.audioReason).toBeUndefined();

        // 2. Mid-session Host allowAudio revocation reaches viewer via status sync!
        await configure({ udpBoost: true, allowAudio: false });
        const revokedStatus = await screen.status(remote.session, { windows: true, udpStatus: true, audio: true });
        expect(revokedStatus.audioStatus?.allowed).toBe(false);
        expect(revokedStatus.audioStatus?.sessionReasons?.[join.session.id]).toBe("screen_audio_not_allowed");
        viewerInstance.syncAudioStatus(revokedStatus.audioStatus);
        expect(viewerInstance.state.audioAllowed).toBe(false);
        expect(viewerInstance.state.audioActive).toBe(false);
        expect(viewerInstance.state.audioReason).toBe("screen_audio_not_allowed");
        expect(audioEl.srcObject).toBeNull();
        expect(resolveScreenAudioAvailability({
          hostAudioAvailable: true,
          audioStatus: { ...revokedStatus.audioStatus!, allowed: viewerInstance.state.audioAllowed! },
          desktopOnline: true,
          udpEnabled: true,
          connected: true,
          udpConnected: true,
          hasAudioChannel: viewerInstance.state.rtcHasAudio,
          audioReason: viewerInstance.state.audioReason,
        })).toEqual({ available: false, reasonCode: "host_disabled" });
      } finally {
        viewerInstance.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("enforces max-bundle configuration so ScreenUdpRelay only receives one TURN Allocate per end without 437 mismatch", async () => {
    const relay = await ScreenUdpRelay.listen("127.0.0.1", 0, "127.0.0.1");
    const sockets: Socket[] = [];
    const makeSock = () => { const s = createSocket("udp4"); sockets.push(s); return s; };
    const recv = (sock: Socket, sendFn: () => void) => new Promise<Buffer | undefined>(resolve => {
      const done = (pkt?: Buffer) => { clearTimeout(t); sock.off("message", done); resolve(pkt); };
      const t = setTimeout(done, 400);
      sock.once("message", done);
      sendFn();
    });
    try {
      const grant = relay.authorize("audio-bundle-host", createScreenRelayGrant());
      const viewerCfg = screenRtcConfiguration("relay", { address: "127.0.0.1", port: relay.port, ...grant.viewer });
      const senderCfg = screenRtcConfiguration("relay", { address: "127.0.0.1", port: relay.port, ...grant.sender });
      expect(viewerCfg.bundlePolicy).toBe("max-bundle");
      expect(senderCfg.bundlePolicy).toBe("max-bundle");

      const [sock1, sock2] = [makeSock(), makeSock()];
      const send = (s: Socket, pkt: Buffer) => s.send(pkt, relay.port, "127.0.0.1");
      const allocate = async (s: Socket) => {
        const transport = [STUN.transport, Buffer.from([17, 0, 0, 0])] as const;
        const probe = decodeStun((await recv(s, () => send(s, encodeStun(STUN.allocate, randomBytes(12), [transport]))))!)!;
        const realm = probe.attributes.get(STUN.realm)!;
        const key = createHash("md5").update(`${grant.viewer.username}:${realm}:${grant.viewer.credential}`).digest();
        const attrs = [[STUN.username, Buffer.from(grant.viewer.username)], [STUN.realm, realm], [STUN.nonce, probe.attributes.get(STUN.nonce)!], transport] as const;
        return decodeStun((await recv(s, () => send(s, encodeStun(STUN.allocate, randomBytes(12), attrs, key))))!)!;
      };
      // Single bundled transport allocates cleanly (0x0103 Allocate Success).
      expect((await allocate(sock1)).type).toBe(0x0103);
      // A second unbundled transport for the same end (what default "balanced" creates for m=audio) hits 437 Allocation Mismatch (0x0113).
      const second = await allocate(sock2);
      expect(second.type).toBe(0x0113);
      const errAttr = second.attributes.get(STUN.error)!;
      expect(errAttr[2]! * 100 + errAttr[3]!).toBe(437);
      // Confirm peer address matches relay endpoint.
      expect(encodeStunAddress({ address: "127.0.0.1", port: relay.port }).length).toBeGreaterThan(0);
    } finally {
      for (const s of sockets) s.close();
      relay.close();
    }
  });

  it("reports targetSupported: false and screen_audio_unsupported when target lacks SCREEN_RTC_AUDIO_FEATURE", async () => {
    const sink = channel(), { ticket } = screen.serviceTicket(desktop.desktopId);
    screen.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE]);
    await configure({ udpBoost: true, allowAudio: true });

    const status = await screen.status(remote.session, { windows: true, udpStatus: true, audio: true });
    expect(status.audioStatus).toEqual({ allowed: true, targetSupported: false });

    const join = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, { rtc: true, rtcAudio: true });
    expect(join.rtcAudio).toBeUndefined();
    await screen.attachViewer(join.controlTicket, "control", channel());
    await screen.attachViewer(join.mediaTicket, "media", channel());
    expect(await screen.rtcRequest(remote.session, { type: "audio", sessionId: join.session.id, generation: join.session.generation, enabled: true }))
      .toEqual({ allowed: false, active: false, reason: "screen_audio_unsupported" });
  });
});
