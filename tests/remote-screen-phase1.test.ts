import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CAPABILITIES, SERVER_CAPABILITIES } from "../src/client-protocol/index.js";
import {
  REMOTE_SCREEN_ADAPTIVE_CAPABILITY,
  REMOTE_SCREEN_UDP_BOOST_CAPABILITY,
  SCREEN_SERVICE_ADAPTIVE_FEATURE,
  screenConfigureSchema,
  screenConfigureText,
  screenDisplaySchema,
  screenPolicySchema,
  screenStatusSchema,
  type ScreenJoin,
} from "../src/client-protocol/remote-screen.js";
import { screenAdaptiveResolutionLadder } from "../src/client-protocol/screen-quality.js";
import {
  ScreenMetricsTracker,
  estimateServerTimeOffset,
  simulateScreenNetwork,
  tcpRouteFromConnectionRoute,
  type FakeNetworkProfile,
} from "../src/client-protocol/screen-metrics.js";
import { deviceActionProofText } from "../src/client-protocol/device-actions.js";
import { writeScreenFrame } from "../src/client-protocol/screen-wire.js";
import { HubServer } from "../src/hub/server.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { deviceFields, enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { SCREEN_RTC_FEATURE, SCREEN_RTC_SEQUENCE_START, screenRtcOfferText } from "../src/client-protocol/screen-rtc.js";
import { ScreenRtcReceiver } from "../client/src/screen-rtc-receiver.js";
import { RemoteScreenViewer, type ViewerState } from "../client/src/remote-screen-viewer.js";
import type { ScreenViewerPort, ScreenViewerTransport } from "../client/src/screen-viewer-transport.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const close of cleanups.reverse()) await close();
  cleanups.length = 0;
});

/** Pre-PR#135 strict schemas (v1.6.0): neither udpStatus nor policy.udpBoost exists. */
const legacyPolicySchema = z.object({
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  grants: z.array(z.object({ deviceId: z.string(), publicKey: z.string(), permission: z.enum(["view", "control"]) }).strict()),
}).strict();
const legacyStatusSchema = z.object({
  supported: z.literal(true),
  enabled: z.boolean(),
  canManage: z.boolean(),
  permission: z.enum(["none", "view", "control"]),
  policy: legacyPolicySchema.optional(),
  devices: z.unknown().optional(),
  desktop: z.object({
    desktopId: z.string(), instanceId: z.string(), loginSession: z.string(), platform: z.literal("macos"),
    capture: z.enum(["granted", "denied", "not-determined", "unavailable"]), accessibility: z.boolean(), locked: z.boolean(),
    displays: z.array(screenDisplaySchema).max(16),
  }).strict().nullable(),
  sessions: z.array(z.unknown()).max(2),
  serverTime: z.number(),
}).strict();

describe("Issue #80 Phase 1: Remote screen observability & opt-in UDP boost", () => {
  it("advertises desktop.screen.udp-boost.v1 only in SERVER_CAPABILITIES", () => {
    expect(SERVER_CAPABILITIES).toContain(REMOTE_SCREEN_UDP_BOOST_CAPABILITY);
    expect(CAPABILITIES).not.toContain(REMOTE_SCREEN_UDP_BOOST_CAPABILITY);
  });

  it("tracks FPS, capture-to-display latency (latest & p95), bitrate, resolution, and dropped/skipped frames, and expires stale latency", () => {
    const tracker = new ScreenMetricsTracker();
    tracker.setRoute("tcp_lan_direct", { udpRequested: false, udpConnected: false });

    // Deliver 10 frames in 500ms, skipping sequence #4 to simulate 1 dropped frame and recording 2 skipped frames.
    const sequences = [1, 2, 3, 5, 6, 7, 8, 9, 10, 11];
    sequences.forEach((seq, idx) => {
      const now = 1000 + idx * 50;
      tracker.recordFrameReceived({
        sequence: seq,
        streamGeneration: 1,
        bytes: 12_500, // 100 kbits per frame -> 10 frames = 1000 kbps
        width: 1920,
        height: 1080,
        codec: "h264",
        nowMs: now,
      });
      tracker.recordFrameRendered({ nowMs: now, latencyMs: 18 + idx * 2 });
    });
    tracker.recordFrameSkipped(2);

    const snap = tracker.snapshot(1500);
    expect(snap.fps).toBe(10);
    expect(snap.bitrateKbps).toBe(1000);
    expect(snap.width).toBe(1920);
    expect(snap.height).toBe(1080);
    expect(snap.codec).toBe("h264");
    expect(snap.droppedFrames).toBe(1);
    expect(snap.skippedFrames).toBe(2);
    expect(snap.latencyMs).toBe(36);
    expect(snap.p95LatencyMs).toBeGreaterThanOrEqual(34);
    expect(snap.route).toBe("tcp_lan_direct");
    expect(snap.udpRequested).toBe(false);
    expect(snap.udpConnected).toBe(false);

    // After a stall (> 2s without new frames), FPS, bitrate, and stale latency clear.
    const stalled = tracker.snapshot(3600);
    expect(stalled.fps).toBe(0);
    expect(stalled.bitrateKbps).toBe(0);
    expect(stalled.latencyMs).toBeNull();
    expect(stalled.p95LatencyMs).toBeNull();
    expect(stalled.sampleCount).toBe(0);

    // Stream reset immediately clears sliding-window samples while preserving cumulative counters and route.
    tracker.recordFrameRendered({ nowMs: 4000, latencyMs: 42 });
    expect(tracker.snapshot(4100).latencyMs).toBe(42);
    tracker.resetStream(2);
    const afterReset = tracker.snapshot(4100);
    expect(afterReset.fps).toBe(0);
    expect(afterReset.latencyMs).toBeNull();
    expect(afterReset.p95LatencyMs).toBeNull();
    expect(afterReset.droppedFrames).toBe(1);
    expect(afterReset.skippedFrames).toBe(2);
    expect(afterReset.route).toBe("tcp_lan_direct");
  });

  it("simulates TCP vs UDP accurately without double-counting skipped frames as dropped, and computes simulation-wide p95", () => {
    const cappedTcp: FakeNetworkProfile = {
      name: "Capped TCP 0% loss",
      route: "tcp_vps_relay",
      transport: "tcp",
      baseRttMs: 40,
      jitterMs: 0,
      packetLossRate: 0,
      bandwidthKbps: 4_000,
    };
    const capped = simulateScreenNetwork(cappedTcp, { targetFps: 60, durationSec: 2, frameBytes: 12_000 });
    expect(capped.framesSent).toBe(82);
    expect(capped.framesRendered).toBe(82);
    expect(capped.skippedFrames).toBe(38);
    expect(capped.droppedFrames).toBe(0);

    expect(() => simulateScreenNetwork(cappedTcp, { durationSec: 0 })).toThrow(RangeError);
    expect(() => simulateScreenNetwork(cappedTcp, { targetFps: -1 })).toThrow(RangeError);

    const pairs: Array<[FakeNetworkProfile, FakeNetworkProfile]> = [
      [
        { name: "LAN TCP", route: "tcp_lan_direct", transport: "tcp", baseRttMs: 4, jitterMs: 2, packetLossRate: 0, bandwidthKbps: 40_000 },
        { name: "LAN UDP", route: "udp_lan_direct", transport: "udp", baseRttMs: 4, jitterMs: 2, packetLossRate: 0, bandwidthKbps: 40_000 },
      ],
      [
        { name: "VPS Relay TCP", route: "tcp_vps_relay", transport: "tcp", baseRttMs: 45, jitterMs: 12, packetLossRate: 0.03, bandwidthKbps: 4_000 },
        { name: "VPS Relay UDP", route: "udp_vps_relay", transport: "udp", baseRttMs: 45, jitterMs: 12, packetLossRate: 0.03, bandwidthKbps: 8_000 },
      ],
      [
        { name: "Tailscale TCP", route: "tcp_tailscale", transport: "tcp", baseRttMs: 32, jitterMs: 8, packetLossRate: 0.02, bandwidthKbps: 4_000 },
        { name: "Tailscale UDP", route: "udp_tailscale_direct", transport: "udp", baseRttMs: 28, jitterMs: 6, packetLossRate: 0.02, bandwidthKbps: 10_000 },
      ],
      [
        { name: "Phone 4G/5G TCP", route: "tcp_vps_relay", transport: "tcp", baseRttMs: 75, jitterMs: 25, packetLossRate: 0.05, bandwidthKbps: 3_500 },
        { name: "Phone 4G/5G UDP", route: "udp_vps_relay", transport: "udp", baseRttMs: 70, jitterMs: 20, packetLossRate: 0.05, bandwidthKbps: 6_000 },
      ],
    ];

    for (const [tcpProfile, udpProfile] of pairs) {
      const tcpRes = simulateScreenNetwork(tcpProfile, { targetFps: 60, durationSec: 2, frameBytes: 12_000 });
      const udpRes = simulateScreenNetwork(udpProfile, { targetFps: 60, durationSec: 2, frameBytes: 12_000 });
      expect(tcpRes.framesRendered).toBeGreaterThan(0);
      expect(udpRes.framesRendered).toBeGreaterThan(0);
      expect(tcpRes.framesSent).toBeLessThanOrEqual(120);
      if (tcpProfile.packetLossRate > 0) {
        // Under packet loss, TCP head-of-line blocking inflates p95 latency relative to UDP.
        expect(udpRes.p95LatencyMs).toBeLessThan(tcpRes.p95LatencyMs);
      }
    }
  });

  it("maps connection routes and estimates server clock offset with NTP midpoint without cancelling network delay", () => {
    expect(tcpRouteFromConnectionRoute("Direct")).toBe("tcp_lan_direct");
    expect(tcpRouteFromConnectionRoute("Tailscale")).toBe("tcp_tailscale");
    expect(tcpRouteFromConnectionRoute("VPS")).toBe("tcp_vps_relay");
    expect(tcpRouteFromConnectionRoute(undefined)).toBe("tcp_default");

    // Symmetric 100ms RTT (D=50ms each way) with +5000ms server clock skew.
    const skew = 5000;
    const t0 = 10_000;
    const serverTimeAtHalf = t0 + skew + 50;
    const t1 = 10_100;
    expect(estimateServerTimeOffset(serverTimeAtHalf, t0, t1)).toBe(skew);

    // Wall clock step backward falls back to monotonic RTT.
    expect(estimateServerTimeOffset(serverTimeAtHalf, 10_500, 10_100, 100)).toBe(serverTimeAtHalf - 10_050);
  });

  it("preserves symmetric network RTT in RemoteScreenViewer E2E latency and suppresses metrics before port attach or while hidden", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const outputs: ((frame: { timestamp: number; close(): void }) => void)[] = [];
    class Decoder {
      state = "unconfigured";
      constructor(init: { output: (frame: { timestamp: number; close(): void }) => void }) { outputs.push(init.output); }
      configure() { this.state = "configured"; }
      decode() {}
      close() { this.state = "closed"; }
    }
    vi.stubGlobal("VideoDecoder", Decoder);
    vi.stubGlobal("EncodedVideoChunk", class { constructor(readonly init: unknown) {} });
    const repaints: (() => void)[] = [];
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => { repaints.push(run); return repaints.length; });

    // Simulate high worker uptime (>= 5s) + +5000ms server clock skew + 100ms symmetric RTT (50ms one-way).
    let wallNow = 20_000;
    let monoNow = 10_000;
    const skew = 5000;
    vi.spyOn(Date, "now").mockImplementation(() => wallNow);
    vi.spyOn(performance, "now").mockImplementation(() => monoNow);

    const openStart = wallNow;
    const serverTime = openStart + skew + 50; // arrived at server after 50ms uplink
    wallNow += 100; monoNow += 100; // response returned after 50ms downlink
    const serverTimeOffsetMs = estimateServerTimeOffset(serverTime, openStart, wallNow);

    const display = { id: "d1", nativeId: "1", name: "Display", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const };
    const session = { id: "screen_lat", desktopId: "desktop_lat", deviceId: "viewer_lat", deviceName: "Viewer", generation: "gen_lat", display, controlAllowed: true, state: "viewing" as const, createdAt: 1 };
    const join: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: wallNow + 30_000, serverTime };

    let deliver: ((msg: unknown) => void) | undefined;
    let attachPort: (() => void) | undefined;
    const port: ScreenViewerPort = { postMessage: () => {}, start: fn => { deliver = fn; }, close: () => {} };
    const transport: ScreenViewerTransport = () => ({
      open: async (_net, handlers) => { attachPort = () => handlers.attach(port); },
      close: () => {},
    });
    const canvas = { width: 0, height: 0, focus() {}, getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement;
    const states: ViewerState[] = [];
    const viewer = new RemoteScreenViewer(join, canvas, s => states.push(s), {
      transport,
      inputActive: () => true,
      routeHint: "tcp_vps_relay",
      serverTimeOffsetMs,
    });
    await viewer.open({});

    // Before port attach, 500ms timer must NOT emit spurious metrics state updates.
    monoNow += 3000; wallNow += 3000;
    vi.advanceTimersByTime(3000);
    expect(states).toEqual([]);

    attachPort!();
    deliver!({ type: "state", session, serverTime: wallNow + skew });
    deliver!({ type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "h264", codecString: "avc1.640028", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } });

    // Frame captured on server at T_cap; encode=5ms, downlink=50ms -> arrives at client at T_cap - skew + 55ms.
    const captureMs = wallNow + skew;
    wallNow += 55; monoNow += 55;
    const pkt = writeScreenFrame({ key: true, codec: "h264", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs, width: 1280, height: 720 }, new Uint8Array([0, 0, 0, 1, 0x65]));
    deliver!(pkt.buffer);
    // Decode + paint takes 10ms -> true E2E = 5 + 50 + 10 = 65ms.
    wallNow += 10; monoNow += 10;
    outputs.at(-1)!({ timestamp: 1, close() {} });
    repaints.splice(0).forEach(fn => fn());

    // Advance 500ms so metrics snapshot publishes.
    monoNow += 500; wallNow += 500;
    vi.advanceTimersByTime(500);
    expect(viewer.state.metrics).toMatchObject({
      fps: 1,
      latencyMs: 65,
      p95LatencyMs: 65,
      route: "tcp_vps_relay",
    });

    // Live route failover updates metrics immediately.
    viewer.setRoute("tcp_tailscale", { udpRequested: true, udpConnected: false });
    expect(viewer.state.metrics?.route).toBe("tcp_tailscale");
    expect(viewer.state.metrics?.udpRequested).toBe(true);

    // While hidden, stream metrics reset and 500ms timer must not emit periodic re-renders.
    viewer.visibility(false);
    const countAfterHide = states.length;
    monoNow += 2000; wallNow += 2000;
    vi.advanceTimersByTime(2000);
    expect(states.length).toBe(countAfterHide);

    viewer.dispose();
  });

  it("gates udpStatus and policy.udpBoost behind includeUdpStatus=1, omits false udpBoost in SQLite, and classifies routes on Hub", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "screen-phase1-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const hub = await HubServer.start({ stateDir: dir });
    cleanups.push(() => hub.close());

    const owner = testDevice("local_p1");
    const viewer = testDevice("viewer_p1");
    await hub.enrollLocalController(deviceFields(owner));
    await enrollTrusted(hub.auth, viewer);
    const local = await loginFor(hub.auth, owner);
    const remote = await loginFor(hub.auth, viewer);

    const api = (route: string, token: string, body?: unknown) =>
      fetch(hub.url + route, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const signConfigure = async (command: Parameters<typeof screenConfigureText>[0]) => {
      const statement = await hub.auth.prepareDeviceAction(
        { operation: "screen-grant", target: hashSecret(screenConfigureText(command)) },
        local.token,
        local.session,
      );
      return {
        command,
        proof: {
          nonce: statement.nonce,
          signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64"),
        },
      };
    };

    // 1. Enable udpBoost via new App (includeUdpStatus=1).
    const enableCmd = {
      operation: "screen.configure" as const,
      expectedRevision: 0,
      enabled: true,
      grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "view" as const }],
      udpBoost: true,
      requestId: randomUUID(),
    };
    const enableRes = await api("/api/screens/configure?includeUdpStatus=1", local.token, await signConfigure(enableCmd));
    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toMatchObject({ revision: 1, enabled: true, udpBoost: true });

    // 2. Legacy client (no includeUdpStatus=1) receives strict v1.6.0-compatible status (no udpStatus, no policy.udpBoost).
    for (const query of ["", "?includeWindows=1", "?includeUdpStatus=0", "?includeUdpStatus=true"]) {
      const legacy = await (await api(`/api/screens/status${query}`, local.token)).json();
      expect(legacyStatusSchema.safeParse(legacy).success).toBe(true);
      expect(Object.hasOwn(legacy, "udpStatus")).toBe(false);
      expect(Object.hasOwn(legacy.policy, "udpBoost")).toBe(false);
    }

    // 3. Opted-in client (includeUdpStatus=1) receives udpStatus with classified route (loopback -> tcp_lan_direct) and policy.udpBoost.
    const optedIn = screenStatusSchema.parse(await (await api("/api/screens/status?includeWindows=1&includeUdpStatus=1", local.token)).json());
    expect(optedIn.policy?.udpBoost).toBe(true);
    expect(optedIn.udpStatus).toEqual({
      enabled: true,
      state: "fallback_tcp",
      route: "tcp_lan_direct",
      reasonCode: "udp_transport_unavailable",
    });

    // 4. Legacy controller updating enabled/grants (without udpBoost or includeUdpStatus=1) preserves udpBoost in DB and gets strict legacy policy reply.
    const legacyUpdateCmd = {
      operation: "screen.configure" as const,
      expectedRevision: 1,
      enabled: true,
      grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" as const }],
      requestId: randomUUID(),
    };
    const legacyUpdateRes = await api("/api/screens/configure", local.token, await signConfigure(legacyUpdateCmd));
    expect(legacyUpdateRes.status).toBe(200);
    const legacyPolicyReply = await legacyUpdateRes.json();
    expect(legacyPolicySchema.safeParse(legacyPolicyReply).success).toBe(true);
    expect(Object.hasOwn(legacyPolicyReply, "udpBoost")).toBe(false);
    // Preserved for opted-in clients:
    const stillEnabled = await (await api("/api/screens/status?includeUdpStatus=1", remote.token)).json();
    expect(stillEnabled.udpStatus.enabled).toBe(true);

    // 5. Turning udpBoost off omits udpBoost from SQLite `meta` completely (downgrade safe).
    const disableUdpCmd = {
      operation: "screen.configure" as const,
      expectedRevision: 2,
      enabled: true,
      grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" as const }],
      udpBoost: false,
      requestId: randomUUID(),
    };
    const disableRes = await api("/api/screens/configure?includeUdpStatus=1", local.token, await signConfigure(disableUdpCmd));
    expect(disableRes.status).toBe(200);
    const storedRow = await hub.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key='remote-screen:policy:v1'");
    const storedJson = JSON.parse(storedRow!.value);
    expect(Object.hasOwn(storedJson, "udpBoost")).toBe(false);
    expect(legacyPolicySchema.safeParse(storedJson).success).toBe(true);

    // 6. Active media socket route classification (Tailscale / VPS relay) flows into HubRemoteScreen.status().
    const { ticket } = hub.remoteScreen.serviceTicket("desktop_route");
    hub.remoteScreen.registerService(ticket, {
      desktopId: "desktop_route",
      instanceId: "inst_1",
      loginSession: "login_1",
      platform: "macos",
      capture: "granted",
      accessibility: true,
      locked: false,
      displays: [{ id: "d1", nativeId: "1", name: "Display", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 }],
    }, { send: () => true, close: () => {} });
    const joined = await hub.remoteScreen.open(remote.session, { desktopId: "desktop_route", displayId: "d1", displayRevision: 1, requestId: randomUUID() });
    await hub.remoteScreen.attachViewer(joined.controlTicket, "control", { send: () => true, close: () => {} });
    await hub.remoteScreen.attachViewer(joined.mediaTicket, "media", { send: () => true, configure: () => true, close: () => {} }, { route: "tcp_tailscale" });
    const tailscaleStatus = await hub.remoteScreen.status(remote.session, { udpStatus: true, route: "tcp_lan_direct" });
    expect(tailscaleStatus.udpStatus?.route).toBe("tcp_tailscale");
  });

  it("advertises relay-first on an authenticated route and keeps diagnostics with the reported session", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "screen-relay-order-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const preferRelay = vi.fn((routeId: string) => routeId === "verified_legacy");
    const peer = { username: "x".repeat(24), credential: "y".repeat(32) };
    const relay = { address: "127.0.0.1", port: 7443, sender: peer, viewer: peer, close: () => {}, selection: { mode: "auto" as const, relayId: "shared" } };
    const hub = await HubServer.start({ stateDir: dir,
      screenUdpRelay: { endpoint: () => undefined, lease: async id => id === "working" ? relay : undefined, preferRelay,
        failure: id => id === "verified_legacy" ? "ambiguous" : "unavailable" } });
    cleanups.push(() => hub.close());

    const owner = testDevice("order_owner"), viewer = testDevice("order_viewer"), secondViewer = testDevice("order_second");
    await hub.enrollLocalController(deviceFields(owner));
    await enrollTrusted(hub.auth, viewer);
    await enrollTrusted(hub.auth, secondViewer);
    const local = await loginFor(hub.auth, owner), remote = await loginFor(hub.auth, viewer), second = await loginFor(hub.auth, secondViewer);
    const command = { operation: "screen.configure" as const, expectedRevision: 0, enabled: true, udpBoost: true, requestId: randomUUID(),
      grants: [viewer, secondViewer].map(device => ({ deviceId: device.deviceId, publicKey: device.publicKey, permission: "view" as const })) };
    const statement = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
    await hub.remoteScreen.configure(local.session, command,
      { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") });
    const desktopId = "desktop_order";
    const sdp = (direction: "recvonly" | "sendonly") =>
      ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=fingerprint:sha-256 " + Array(32).fill("AA").join(":"),
        "a=" + direction, "a=candidate:1 1 udp 1 127.0.0.1 7443 typ relay"].join("\r\n");
    const { epoch } = hub.remoteScreen.registerService(hub.remoteScreen.serviceTicket(desktopId).ticket, {
      desktopId, instanceId: "instance", loginSession: "login", platform: "macos", capture: "granted", accessibility: true, locked: false,
      displays: [{ id: "d1", nativeId: "1", name: "Display", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 }],
    }, { send: raw => {
      const message = raw as { type: string; sessionId: string; nonce: string };
      if (message.type === "rtc-offer") hub.remoteScreen.rtcAnswer(epoch, message.sessionId, message.nonce, sdp("sendonly"));
      return true;
    }, close: () => {} }, [SCREEN_RTC_FEATURE]);
    const request = { desktopId, displayId: "d1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] };
    const capable = { rtc: true, rtcRelayFirst: true, relayId: "verified_legacy" };
    const join = await hub.remoteScreen.open(remote.session, request, capable);
    expect(join.rtc).toBe(true);
    expect(join.rtcRelayFirst).toBe(true);
    expect(preferRelay).toHaveBeenCalledWith("verified_legacy");

    // A retry from a strict older viewer must keep the original session and omit the new field.
    const replay = await hub.remoteScreen.open(remote.session, request, { rtc: true, relayId: "verified_legacy" });
    expect(replay.session.id).toBe(join.session.id);
    expect(replay.rtcRelayFirst).toBeUndefined();
    const sink = { send: () => true, configure: () => true, close: () => {} };
    await hub.remoteScreen.attachViewer(join.controlTicket, "control", sink);
    await hub.remoteScreen.attachViewer(join.mediaTicket, "media", sink, { relayId: "verified_legacy", route: "tcp_vps_relay" });
    await expect(hub.remoteScreen.rtcRequest(remote.session,
      { type: "prepare", sessionId: join.session.id, generation: join.session.generation, mode: "relay" }))
      .rejects.toMatchObject({ code: "screen_rtc_relay_unavailable" });
    const diagnostic = async (token: string, capable: boolean) => {
      const response = await fetch(hub.url + "/api/screens/status?includeUdpStatus=1&screenRtc=1" + (capable ? "&includeScreenUdpRoute=1" : ""),
        { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      return screenStatusSchema.parse(await response.json()).udpStatus!;
    };
    expect(await diagnostic(local.token, true)).toMatchObject({ relaySelection: "ambiguous", state: "fallback_tcp" });
    expect(await diagnostic(local.token, false)).not.toHaveProperty("relaySelection");
    expect(await diagnostic(remote.token, true)).not.toHaveProperty("relaySelection");

    const healthy = await hub.remoteScreen.open(second.session, { ...request, requestId: randomUUID() }, { rtc: true });
    await hub.remoteScreen.attachViewer(healthy.controlTicket, "control", sink);
    await hub.remoteScreen.attachViewer(healthy.mediaTicket, "media", sink, { relayId: "working", route: "tcp_vps_relay" });
    const scope = { sessionId: healthy.session.id, generation: healthy.session.generation };
    const { nonce } = await hub.remoteScreen.rtcRequest(second.session, { type: "prepare", ...scope, mode: "relay" }) as { nonce: string };
    const offer = sdp("recvonly");
    const proof = screenRtcOfferText({ ...scope, deviceId: secondViewer.deviceId, nonce, sdp: offer, mode: "relay" });
    const digest = createHash("sha256").update(proof).digest("base64url");
    await hub.remoteScreen.rtcRequest(second.session, { type: "offer", ...scope, nonce, sdp: offer,
      signature: sign(null, deviceProof(secondViewer.deviceId, nonce, digest), secondViewer.privateKey).toString("base64") });
    const frameSequence = SCREEN_RTC_SEQUENCE_START, captureMs = Date.now();
    hub.remoteScreen.rtcFrame(epoch, { type: "rtc-frame", sessionId: scope.sessionId, nonce, streamGeneration: 1, frameSequence, captureMs, rtpTimestamp: 1 });
    hub.remoteScreen.viewerCommand(scope.sessionId, { type: "ack", ...scope, frameSequence });
    hub.remoteScreen.serviceFrameConfirmed(epoch, scope.sessionId, frameSequence, captureMs, 1);
    expect(await diagnostic(local.token, true)).toMatchObject({ relaySelection: "auto", state: "connected", tcpRoute: "tcp_vps_relay" });
    expect(await diagnostic(local.token, false)).not.toHaveProperty("relaySelection");
    expect(await diagnostic(remote.token, true)).toEqual({ enabled: true, state: "fallback_tcp", route: "tcp_vps_relay", reasonCode: "udp_transport_unavailable" });
    expect(await diagnostic(second.token, true)).toEqual({ enabled: true, state: "connected", route: "udp_connected", tcpRoute: "tcp_vps_relay" });
    await hub.remoteScreen.stop(second.session, scope.sessionId);
    expect(await diagnostic(local.token, true)).toMatchObject({ relaySelection: "ambiguous", state: "fallback_tcp" });

    await hub.remoteScreen.stop(remote.session, join.session.id);
    const other = await hub.remoteScreen.open(remote.session, { ...request, requestId: randomUUID() }, { ...capable, relayId: "other" });
    expect(other.rtcRelayFirst).toBeUndefined();
    await hub.remoteScreen.stop(remote.session, other.session.id);

    const direct = await fetch(hub.url + "/api/screens/sessions?screenRtc=1&screenRtcRelayFirst=1", {
      method: "POST", headers: { Authorization: `Bearer ${remote.token}`, "content-type": "application/json", "x-relay-id": "verified_legacy" },
      body: JSON.stringify({ ...request, requestId: randomUUID() }),
    });
    expect(direct.status).toBe(201);
    expect((await direct.json()).rtcRelayFirst).toBeUndefined();
  });

  it("keeps the original direct options when the preferred relay fails", async () => {
    const seen: unknown[] = [];
    const receiver = new ScreenRtcReceiver({ session: { id: "screen_order", generation: "generation_order" }, rtcRelayFirst: true } as ScreenJoin, {
      request: async request => { seen.push(request.mode); throw new Error("unreachable"); },
      signOffer: async () => "",
      verifyAnswer: () => false,
    }, () => {}, () => {}, () => {}, () => {});
    receiver.start();
    await expect.poll(() => seen).toEqual(["relay", "lan", "tailscale", "p2p"]);
    receiver.stop();
  });

  it("accepts opt-in udpBoost in screen policy/configure while preserving legacy signed command text when omitted", () => {
    const legacy = { operation: "screen.configure" as const, expectedRevision: 0, enabled: true, grants: [], requestId: "req_legacy_1" };
    expect(screenConfigureSchema.parse(legacy).udpBoost).toBeUndefined();
    const legacyText = screenConfigureText(legacy);
    expect(JSON.parse(legacyText)).toEqual(["tarobot/screen-configure/v1", 0, true, [], "req_legacy_1"]);

    const withUdp = { ...legacy, requestId: "req_udp_1", udpBoost: true };
    expect(screenConfigureSchema.parse(withUdp).udpBoost).toBe(true);
    expect(JSON.parse(screenConfigureText(withUdp))).toEqual(["tarobot/screen-configure/v1", 0, true, [], "req_udp_1", true]);

    const parsedPolicy = screenPolicySchema.parse({ revision: 1, enabled: true, grants: [], udpBoost: true });
    expect(parsedPolicy.udpBoost).toBe(true);

    const parsedStatus = screenStatusSchema.parse({
      supported: true,
      enabled: true,
      canManage: true,
      permission: "control",
      policy: parsedPolicy,
      desktop: null,
      sessions: [],
      serverTime: Date.now(),
      udpStatus: { enabled: true, state: "fallback_tcp", route: "tcp_default", reasonCode: "udp_transport_unavailable" },
    });
    expect(parsedStatus.udpStatus?.state).toBe("fallback_tcp");
  });
});

describe("Issue #80 Phase 3: resolution-first adaptive TCP fallback & bounded decoder keyframe recovery", () => {
  it("advertises desktop.screen.adaptive.v1 in SERVER_CAPABILITIES only and builds aspect-preserving even ladders", () => {
    expect(SERVER_CAPABILITIES).toContain(REMOTE_SCREEN_ADAPTIVE_CAPABILITY);
    expect(CAPABILITIES).not.toContain(REMOTE_SCREEN_ADAPTIVE_CAPABILITY);

    for (const [w, h, minRungs] of [[1920, 1080, 4], [1818, 1136, 4], [2560, 1440, 4], [3072, 1920, 4], [720, 1280, 4], [640, 360, 1]] as const) {
      const ladder = screenAdaptiveResolutionLadder(w, h);
      expect(ladder.length).toBeGreaterThanOrEqual(minRungs);
      expect(ladder[0]).toEqual({ width: w, height: h });
      for (let i = 0; i < ladder.length; i++) {
        const rung = ladder[i]!;
        expect(rung.width % 2).toBe(0);
        expect(rung.height % 2).toBe(0);
        expect(Math.abs(rung.width / rung.height - w / h)).toBeLessThanOrEqual(0.01);
        if (i > 0) {
          expect(rung.width).toBeLessThan(ladder[i - 1]!.width);
          expect(rung.height).toBeLessThan(ladder[i - 1]!.height);
        }
      }
    }
  });

  it("improves FPS and cuts skipped frames on bandwidth-constrained TCP links with adaptiveResolution enabled", () => {
    const constrained: FakeNetworkProfile[] = [
      { name: "VPS Relay TCP", route: "tcp_vps_relay", transport: "tcp", baseRttMs: 45, jitterMs: 12, packetLossRate: 0.03, bandwidthKbps: 4_000 },
      { name: "Tailscale TCP", route: "tcp_tailscale", transport: "tcp", baseRttMs: 32, jitterMs: 8, packetLossRate: 0.02, bandwidthKbps: 4_000 },
      { name: "Phone 4G/5G TCP", route: "tcp_vps_relay", transport: "tcp", baseRttMs: 75, jitterMs: 25, packetLossRate: 0.05, bandwidthKbps: 3_500 },
    ];
    for (const profile of constrained) {
      const fixed = simulateScreenNetwork(profile, { targetFps: 60, durationSec: 4, frameBytes: 12_000 });
      const adaptive = simulateScreenNetwork(profile, { targetFps: 60, durationSec: 4, frameBytes: 12_000, adaptiveResolution: true });
      expect(adaptive.resolutionChanges).toBeGreaterThanOrEqual(1);
      expect(adaptive.finalWidth).toBeLessThan(1920);
      expect(adaptive.skippedFrames).toBeLessThan(fixed.skippedFrames);
      expect(adaptive.avgFps).toBeGreaterThan(fixed.avgFps);
    }

    const lan: FakeNetworkProfile = { name: "LAN TCP", route: "tcp_lan_direct", transport: "tcp", baseRttMs: 4, jitterMs: 2, packetLossRate: 0, bandwidthKbps: 40_000 };
    const lanAdaptive = simulateScreenNetwork(lan, { targetFps: 60, durationSec: 4, frameBytes: 12_000, adaptiveResolution: true });
    expect(lanAdaptive.resolutionChanges).toBe(0);
    expect(lanAdaptive.finalWidth).toBe(1920);
    expect(lanAdaptive.finalHeight).toBe(1080);
  });

  it("allows rate-limited same-generation resolution updates on opted-in adaptive sessions, requires a keyframe, and preserves control leases", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "screen-phase3-hub-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let now = 1_800_000_000_000;
    const hub = await HubServer.start({ stateDir: dir });
    cleanups.push(() => hub.close());
    // Replace remoteScreen clock via a dedicated HubRemoteScreen sharing store/auth for deterministic time control.
    const { HubRemoteScreen } = await import("../src/hub/remote-screen.js");
    const screen = new HubRemoteScreen(hub.store, hub.auth, () => now, () => now - 1_800_000_000_000);
    cleanups.push(async () => screen.dispose());

    const owner = testDevice("local_p3");
    const viewerDev = testDevice("viewer_p3");
    await hub.enrollLocalController(deviceFields(owner));
    await enrollTrusted(hub.auth, viewerDev);
    const local = await loginFor(hub.auth, owner);
    const remote = await loginFor(hub.auth, viewerDev);

    const configureCmd = {
      operation: "screen.configure" as const, expectedRevision: 0, enabled: true,
      grants: [{ deviceId: viewerDev.deviceId, publicKey: viewerDev.publicKey, permission: "control" as const }],
      requestId: randomUUID(),
    };
    const stmt = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(configureCmd)) }, local.token, local.session);
    await screen.configure(local.session, configureCmd, { nonce: stmt.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt)), owner.privateKey).toString("base64") });

    const serviceCommands: unknown[] = [];
    const desktop = {
      desktopId: "desk_p3", instanceId: "inst_p3", loginSession: "login_p3", platform: "macos" as const,
      capture: "granted" as const, accessibility: true, locked: false,
      displays: [{ id: "d1", nativeId: "1", name: "Main", revision: 1, x: 0, y: 0, width: 1920, height: 1080, scale: 1, rotation: 0 as const }],
    };
    const { epoch } = screen.registerService(screen.serviceTicket("desk_p3").ticket, desktop, { send: v => { serviceCommands.push(v); return true; }, close() {} }, [SCREEN_SERVICE_ADAPTIVE_FEATURE]);

    const join = await screen.open(remote.session, { desktopId: "desk_p3", displayId: "d1", displayRevision: 1, requestId: randomUUID(), codecs: ["h264", "vp8"], adaptiveResolution: true });
    const configuredStreams: unknown[] = [];
    const controlEvents: unknown[] = [];
    const closedReasons: string[] = [];
    await screen.attachViewer(join.controlTicket, "control", { send: v => { controlEvents.push(v); return true; }, close: r => closedReasons.push(r) });
    await screen.attachViewer(join.mediaTicket, "media", { send: () => true, configure: s => { configuredStreams.push(s); return true; }, close: r => closedReasons.push(r) });
    expect(serviceCommands.find(c => (c as { type?: string }).type === "start")).toMatchObject({ adaptiveResolution: true });

    const s1 = { type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "h264", codecString: "avc1.640028", width: 1920, height: 1080, contentRect: { x: 0, y: 0, width: 1920, height: 1080 } };
    expect(screen.stream(epoch, join.session.id, join.session.generation, s1)).toBe(true);
    const f1 = writeScreenFrame({ key: true, codec: "h264", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: now, width: 1920, height: 1080 }, new Uint8Array([1, 2, 3]));
    expect(screen.frame(epoch, join.session.id, join.session.generation, { key: true, codec: "h264", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: now, width: 1920, height: 1080 }, f1)).toBe(true);
    screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: 1 });
    screen.serviceFrameConfirmed(epoch, join.session.id, 1, now, 1);

    // Acquire control lease on generation 2.
    screen.viewerCommand(join.session.id, { type: "control", sessionId: join.session.id, generation: join.session.generation, frameSequence: 1 });
    expect(screen.stream(epoch, join.session.id, join.session.generation, { ...s1, streamGeneration: 2 })).toBe(true);
    now += 100;
    const f2 = writeScreenFrame({ key: true, codec: "h264", sequence: 2, geometryRevision: 1, streamGeneration: 2, captureMs: now, width: 1920, height: 1080 }, new Uint8Array([1, 2, 3]));
    expect(screen.frame(epoch, join.session.id, join.session.generation, { key: true, codec: "h264", sequence: 2, geometryRevision: 1, streamGeneration: 2, captureMs: now, width: 1920, height: 1080 }, f2)).toBe(true);
    screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: 2 });
    screen.serviceFrameConfirmed(epoch, join.session.id, 2, now, 2);
    const leaseCmd = serviceCommands.findLast(c => (c as { type?: string }).type === "lease") as { leaseId: string };
    screen.serviceLeaseReady(epoch, join.session.id, leaseCmd.leaseId);

    // Same-generation adaptive downscale after cooldown (>= 1500ms) succeeds, keeps lease active, and requires a keyframe.
    now += 1600;
    const s2 = { ...s1, streamGeneration: 2, width: 1440, height: 810, contentRect: { x: 0, y: 0, width: 1440, height: 810 } };
    expect(screen.stream(epoch, join.session.id, join.session.generation, s2)).toBe(true);
    expect(configuredStreams.at(-1)).toEqual(s2);
    expect(closedReasons).toEqual([]);
    const f3 = writeScreenFrame({ key: true, codec: "h264", sequence: 3, geometryRevision: 1, streamGeneration: 2, captureMs: now, width: 1440, height: 810 }, new Uint8Array([1, 2, 3]));
    expect(screen.frame(epoch, join.session.id, join.session.generation, { key: true, codec: "h264", sequence: 3, geometryRevision: 1, streamGeneration: 2, captureMs: now, width: 1440, height: 810 }, f3)).toBe(true);
    // Input still succeeds under the preserved control lease!
    screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: 3 });
    screen.serviceFrameConfirmed(epoch, join.session.id, 3, now, 2);
    expect(() => screen.viewerCommand(join.session.id, {
      type: "input", sessionId: join.session.id, desktopId: "desk_p3", generation: join.session.generation,
      displayId: "d1", displayRevision: 1, leaseId: leaseCmd.leaseId, sequence: 1, frameSequence: 3,
      expiresAt: now + 2000, event: { kind: "move", x: 0.5, y: 0.5 },
    })).not.toThrow();

    // Burst resize (< 1500ms cooldown) is rejected with screen_stream_invalid.
    now += 200;
    expect(screen.stream(epoch, join.session.id, join.session.generation, { ...s2, width: 960, height: 540, contentRect: { x: 0, y: 0, width: 960, height: 540 } })).toBe(false);
    expect(closedReasons).toContain("screen_stream_invalid");

    // Non-keyframe immediately after a valid adaptive resize closes with screen_frame_invalid_or_stale.
    const join2 = await screen.open(remote.session, { desktopId: "desk_p3", displayId: "d1", displayRevision: 1, requestId: randomUUID(), codecs: ["h264"], adaptiveResolution: true });
    const closed2: string[] = [];
    await screen.attachViewer(join2.controlTicket, "control", { send: () => true, close: r => closed2.push(r) });
    await screen.attachViewer(join2.mediaTicket, "media", { send: () => true, configure: () => true, close: r => closed2.push(r) });
    expect(screen.stream(epoch, join2.session.id, join2.session.generation, s1)).toBe(true);
    now += 1600;
    expect(screen.stream(epoch, join2.session.id, join2.session.generation, { ...s1, width: 1440, height: 810, contentRect: { x: 0, y: 0, width: 1440, height: 810 } })).toBe(true);
    const badDelta = writeScreenFrame({ key: false, codec: "h264", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: now, width: 1440, height: 810 }, new Uint8Array([1, 2, 3]));
    expect(screen.frame(epoch, join2.session.id, join2.session.generation, { key: false, codec: "h264", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: now, width: 1440, height: 810 }, badDelta)).toBe(false);
    expect(closed2).toContain("screen_frame_invalid_or_stale");
  });

  it("handles same-generation resize seamlessly and performs bounded automatic + manual keyframe recovery in RemoteScreenViewer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const decoders: Array<{ error: (e: unknown) => void; output: (frame: { timestamp: number; close(): void }) => void; throwNextDecode?: boolean; closed: boolean; config?: unknown }> = [];
    class Decoder {
      state = "unconfigured";
      readonly rec: (typeof decoders)[number];
      constructor(init: { error: (e: unknown) => void; output: (frame: { timestamp: number; close(): void }) => void }) {
        this.rec = { error: init.error, output: init.output, closed: false };
        decoders.push(this.rec);
      }
      configure(cfg: unknown) { this.rec.config = cfg; this.state = "configured"; }
      decode() { if (this.rec.throwNextDecode) { this.rec.throwNextDecode = false; throw new Error("corrupt_nal"); } }
      close() { this.state = "closed"; this.rec.closed = true; }
    }
    vi.stubGlobal("VideoDecoder", Decoder);
    vi.stubGlobal("EncodedVideoChunk", class { constructor(readonly init: unknown) {} });
    const repaints: (() => void)[] = [];
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => { repaints.push(run); return repaints.length; });

    let monoNow = 10_000;
    let wallNow = 1_800_000_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => monoNow);
    vi.spyOn(Date, "now").mockImplementation(() => wallNow);

    const display = { id: "d1", nativeId: "1", name: "Main", revision: 1, x: 0, y: 0, width: 1920, height: 1080, scale: 1, rotation: 0 as const };
    const session = { id: "screen_p3", desktopId: "desk_p3", deviceId: "viewer_p3", deviceName: "Viewer", generation: "gen_p3", display, controlAllowed: true, state: "viewing" as const, createdAt: 1 };
    const join: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: wallNow + 30_000, serverTime: wallNow };

    let deliver: ((msg: unknown) => void) | undefined;
    const posted: Record<string, unknown>[] = [];
    const port: ScreenViewerPort = { postMessage: m => posted.push(m), start: fn => { deliver = fn; }, close: () => {} };
    const transport: ScreenViewerTransport = () => ({ open: async (_net, handlers) => { handlers.attach(port); }, close: () => {} });
    const canvas = { width: 0, height: 0, focus() {}, getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement;
    const states: ViewerState[] = [];
    const viewer = new RemoteScreenViewer(join, canvas, s => states.push(s), { transport, inputActive: () => true, routeHint: "tcp_vps_relay", serverTimeOffsetMs: 0 });
    await viewer.open({});

    // Start gen 1 at 1920x1080, render frame 1, enter controlling state on gen 2.
    deliver!({ type: "state", session, serverTime: wallNow, streamGeneration: 1 });
    deliver!({ type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "h264", codecString: "avc1.640028", width: 1920, height: 1080, contentRect: { x: 0, y: 0, width: 1920, height: 1080 } });
    deliver!(writeScreenFrame({ key: true, codec: "h264", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: wallNow, width: 1920, height: 1080 }, new Uint8Array([1, 2])).buffer);
    decoders.at(-1)!.output({ timestamp: 1, close() {} });
    repaints.splice(0).forEach(fn => fn());
    deliver!({ type: "frame-ready", sessionId: session.id, generation: session.generation, streamGeneration: 1, frameSequence: 1, expiresAt: wallNow + 2000 });
    viewer.control();
    deliver!({ type: "stream", streamGeneration: 2, geometryRevision: 1, codec: "h264", codecString: "avc1.640028", width: 1920, height: 1080, contentRect: { x: 0, y: 0, width: 1920, height: 1080 } });
    deliver!(writeScreenFrame({ key: true, codec: "h264", sequence: 2, geometryRevision: 1, streamGeneration: 2, captureMs: wallNow, width: 1920, height: 1080 }, new Uint8Array([1, 2])).buffer);
    decoders.at(-1)!.output({ timestamp: 2, close() {} });
    repaints.splice(0).forEach(fn => fn());
    deliver!({ type: "frame-ready", sessionId: session.id, generation: session.generation, streamGeneration: 2, frameSequence: 2, expiresAt: wallNow + 2000 });
    deliver!({ type: "state", session: { ...session, state: "controlling" }, serverTime: wallNow, streamGeneration: 2, lease: { id: "l".repeat(43), expiresAt: wallNow + 6000, challenge: "k".repeat(43), challengeExpiresAt: wallNow + 3000 } });
    expect(viewer.state.controlling).toBe(true);
    expect(viewer.state.fresh).toBe(true);

    // Same-generation resize (gen 2 -> 1440x810) keeps controlling & fresh intact and updates HUD dimensions seamlessly.
    deliver!({ type: "stream", streamGeneration: 2, geometryRevision: 1, codec: "h264", codecString: "avc1.640028", width: 1440, height: 810, contentRect: { x: 0, y: 0, width: 1440, height: 810 } });
    expect(viewer.state.controlling).toBe(true);
    expect(viewer.state.fresh).toBe(true);
    expect(viewer.state.width).toBe(1440);
    expect(viewer.state.height).toBe(810);
    expect(viewer.state.metrics?.width).toBe(1440);
    expect(viewer.state.metrics?.height).toBe(810);

    // Transient synchronous decode throw triggers automatic keyframe request without closing session.
    decoders.at(-1)!.throwNextDecode = true;
    deliver!(writeScreenFrame({ key: true, codec: "h264", sequence: 3, geometryRevision: 1, streamGeneration: 2, captureMs: wallNow, width: 1440, height: 810 }, new Uint8Array([9, 9])).buffer);
    expect(viewer.state.state).not.toBe("closed");
    expect(posted.filter(m => m.type === "keyframe").length).toBe(1);
    // Stale frames arriving while recovering are skipped without crashing.
    deliver!(writeScreenFrame({ key: false, codec: "h264", sequence: 4, geometryRevision: 1, streamGeneration: 2, captureMs: wallNow, width: 1440, height: 810 }, new Uint8Array([9, 9])).buffer);
    expect(viewer.state.state).not.toBe("closed");

    // Recovery generation 3 arrives and decodes cleanly -> resets consecutive decode error counter.
    monoNow += 700; wallNow += 700;
    deliver!({ type: "stream", streamGeneration: 3, geometryRevision: 1, codec: "h264", codecString: "avc1.640028", width: 1440, height: 810, contentRect: { x: 0, y: 0, width: 1440, height: 810 } });
    deliver!(writeScreenFrame({ key: true, codec: "h264", sequence: 5, geometryRevision: 1, streamGeneration: 3, captureMs: wallNow, width: 1440, height: 810 }, new Uint8Array([1, 2])).buffer);
    decoders.at(-1)!.output({ timestamp: 5, close() {} });
    repaints.splice(0).forEach(fn => fn());

    // Manual requestKeyframe is rate-limited.
    monoNow += 700;
    expect(viewer.requestKeyframe()).toBe(true);
    expect(viewer.requestKeyframe()).toBe(false);

    // Persistent unrecovered decoder errors (> 3 consecutive) fail closed with screen_decode_failed.
    for (let attempt = 1; attempt <= 4; attempt++) {
      monoNow += 700; wallNow += 700;
      deliver!({ type: "stream", streamGeneration: 3 + attempt, geometryRevision: 1, codec: "h264", codecString: "avc1.640028", width: 1440, height: 810, contentRect: { x: 0, y: 0, width: 1440, height: 810 } });
      decoders.at(-1)!.error(new Error("fatal_decoder_error"));
    }
    expect(viewer.state.state).toBe("closed");
    expect(viewer.state.reason).toBe("screen_decode_failed");
    viewer.dispose();
  });
});
