// Poor-connection remote screen control regressions (#390).
// Uses real HubServer, RemoteScreenSockets, ScreenService, createCaptureCore,
// RemoteScreenViewer, ScreenRtcReceiver, RelayServer, and RelayTunnel with
// loopback TCP impairment proxies (simulated bandwidth/RTT/jitter/stall) and
// synthetic canvas/input recorders — never touches OS input or real devices.
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash, randomUUID, sign, X509Certificate } from "node:crypto";
import { WebSocket } from "ws";
import { afterEach, expect, it } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { RelayServer } from "../src/relay/server.js";
import { RelayTunnel } from "../src/relay/tunnel.js";
import { probeScreenUdp } from "../src/relay/screen-udp-probe.js";
import { startHubControl } from "../src/hub/service.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { screenConfigureText, type ScreenJoin } from "../src/client-protocol/remote-screen.js";
import { SCREEN_RTC_SEQUENCE_START, screenRtcOfferText } from "../src/client-protocol/screen-rtc.js";
import { deviceActionProofText } from "../src/client-protocol/device-actions.js";
import { writeScreenFrame } from "../src/client-protocol/screen-wire.js";
import { deviceFields, enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { RemoteScreenViewer, SCREEN_CONTROL_UPGRADE_WAIT_MS, type ViewerState } from "../client/src/remote-screen-viewer.js";
import type { ScreenViewerPort, ScreenViewerTransport } from "../client/src/screen-viewer-transport.js";
// @ts-expect-error untyped Electron main module
import { ScreenService } from "../client/electron/screen-service.mjs";
// @ts-expect-error untyped Electron main module
import { screenServiceTicket } from "../client/electron/screen-host-control.mjs";
// @ts-expect-error untyped Electron main module
import { createCaptureCore } from "../client/electron/screen-capture-core.mjs";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
});

function installViewerGlobals() {
  const prev = {
    VideoDecoder: (globalThis as any).VideoDecoder,
    EncodedVideoChunk: (globalThis as any).EncodedVideoChunk,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
  };
  class FakeVideoDecoder {
    state = "unconfigured";
    private cfg: { output: (f: any) => void; error: (e: any) => void };
    constructor(cfg: { output: (f: any) => void; error: (e: any) => void }) { this.cfg = cfg; }
    configure() { this.state = "configured"; }
    decode(chunk: { timestamp: number }) {
      setTimeout(() => { if (this.state === "configured") this.cfg.output({ timestamp: chunk.timestamp, close() {} }); }, 6);
    }
    close() { this.state = "closed"; }
  }
  class FakeEncodedVideoChunk { timestamp: number; constructor(init: { timestamp: number }) { this.timestamp = init.timestamp; } }
  (globalThis as any).VideoDecoder = FakeVideoDecoder;
  (globalThis as any).EncodedVideoChunk = FakeEncodedVideoChunk;
  (globalThis as any).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 6);
  cleanups.push(() => Object.assign(globalThis, prev));
}

const wait = async (check: () => unknown, ms = 6000) => {
  const deadline = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error("test_wait_timeout");
    await new Promise(r => setTimeout(r, 15));
  }
};

type Impairment = { bytesPerSec: number; oneWayMs: number; jitterMs: number; blackhole: boolean };

async function startImpairedTcpProxy(targetPort: number, cfg: Impairment) {
  let seed = 1337;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff; };
  const sockets = new Set<net.Socket>();
  function pipe(src: net.Socket, dst: net.Socket) {
    const queue: { data: Buffer; deliverAt: number }[] = [];
    let nextWireFreeAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drain = () => {
      timer = undefined;
      if (dst.destroyed) { queue.length = 0; return; }
      if (cfg.blackhole) { timer = setTimeout(drain, 20); return; }
      const now = performance.now();
      while (queue.length && queue[0]!.deliverAt <= now) dst.write(queue.shift()!.data);
      if (queue.length) timer = setTimeout(drain, Math.max(1, Math.ceil(queue[0]!.deliverAt - now)));
    };
    src.on("data", (chunk: Buffer) => {
      if (dst.destroyed) return;
      const now = performance.now();
      const serialMs = Number.isFinite(cfg.bytesPerSec) ? (chunk.length / cfg.bytesPerSec) * 1000 : 0;
      const endAt = Math.max(now, nextWireFreeAt) + serialMs;
      nextWireFreeAt = endAt;
      const jitter = cfg.jitterMs > 0 ? (rand() * 2 - 1) * cfg.jitterMs : 0;
      const prev = queue.length ? queue[queue.length - 1]!.deliverAt : 0;
      queue.push({ data: chunk, deliverAt: Math.max(prev, endAt + Math.max(0, cfg.oneWayMs + jitter)) });
      if (!timer) drain();
    });
    src.on("error", () => dst.destroy());
    dst.on("close", () => { if (timer) clearTimeout(timer); queue.length = 0; });
  }
  const server = net.createServer(client => {
    const upstream = net.connect(targetPort, "127.0.0.1");
    sockets.add(client); sockets.add(upstream);
    client.on("close", () => { sockets.delete(client); upstream.destroy(); });
    upstream.on("close", () => { sockets.delete(upstream); client.destroy(); });
    pipe(client, upstream); pipe(upstream, client);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>(r => server.close(() => r()));
  };
  cleanups.push(close);
  return { port: (server.address() as net.AddressInfo).port, close };
}

function wsViewerTransport(proxyPort: number): ScreenViewerTransport {
  return (join: ScreenJoin) => {
    let controlWs: WebSocket | undefined, mediaWs: WebSocket | undefined, closed = false;
    let deliver: ((v: unknown) => void) | undefined, onFail: ((r: string) => void) | undefined;
    const queued: Record<string, unknown>[] = []; let controlReady = false;
    const fail = (reason: string) => {
      if (closed) return; closed = true;
      try { controlWs?.close(); } catch {} try { mediaWs?.close(); } catch {}
      onFail?.(reason);
    };
    const sendControl = (msg: Record<string, unknown>) => {
      if (closed) return; if (!controlReady) { queued.push(msg); return; }
      if (controlWs?.readyState === WebSocket.OPEN) controlWs.send(JSON.stringify(msg));
    };
    const port: ScreenViewerPort = {
      start(r) { deliver = r; },
      close() { closed = true; controlWs?.close(); mediaWs?.close(); },
      postMessage(m) { if (m.type !== "received" && m.type !== "input-focus") sendControl(m); },
    };
    return {
      async open(_n, events) {
        onFail = events.fail;
        controlWs = new WebSocket(`ws://127.0.0.1:${proxyPort}/screen/v1/control`, { perMessageDeflate: false });
        mediaWs = new WebSocket(`ws://127.0.0.1:${proxyPort}/screen/v1/media`, { perMessageDeflate: false });
        controlWs.on("open", () => controlWs!.send(JSON.stringify({ type: "hello", ticket: join.controlTicket })));
        mediaWs.on("open", () => mediaWs!.send(JSON.stringify({ type: "hello", ticket: join.mediaTicket })));
        controlWs.on("message", raw => {
          const v = JSON.parse(raw.toString());
          if (v.type === "attached") { controlReady = true; for (const q of queued.splice(0)) sendControl(q); }
          deliver?.(v);
        });
        mediaWs.on("message", (raw, binary) => {
          if (binary) {
            const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
            deliver?.(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
          } else {
            const v = JSON.parse(raw.toString());
            if (v.type === "stream") deliver?.(v);
          }
        });
        controlWs.on("close", (_c, r) => fail(r.toString() || "screen_control_closed"));
        mediaWs.on("close", (_c, r) => fail(r.toString() || "screen_media_closed"));
        controlWs.on("error", () => fail("screen_control_error"));
        mediaWs.on("error", () => fail("screen_media_error"));
        events.attach(port);
      },
      close() { closed = true; controlWs?.close(); mediaWs?.close(); },
    };
  };
}

async function setupTcpRig(opts: { keyBytes: number; deltaBytes: number; fps: number; impairment: Impairment }) {
  installViewerGlobals();
  const dir = await mkdtemp(path.join(os.tmpdir(), "screen-poor-link-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const hub = await HubServer.start({ stateDir: dir });
  cleanups.push(() => hub.close());
  const owner = testDevice("local"), viewerDev = testDevice("viewer");
  await hub.enrollLocalController(deviceFields(owner));
  await enrollTrusted(hub.auth, viewerDev);
  const local = await loginFor(hub.auth, owner), remote = await loginFor(hub.auth, viewerDev);

  const configurePermission = async (permission: "view" | "control", expectedRevision = 0) => {
    const command = { operation: "screen.configure" as const, expectedRevision, enabled: true, requestId: randomUUID(), grants: [{ deviceId: viewerDev.deviceId, publicKey: viewerDev.publicKey, permission }] };
    const statement = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
    await hub.remoteScreen.configure(local.session, command, { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") });
  };
  await configurePermission("control", 0);

  const stopControl = await startHubControl(dir, () => ({ running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }), () => {},
    { screenServiceTicket: (id: string) => hub.remoteScreen.serviceTicket(id) });
  cleanups.push(stopControl);

  const posted: { kind: string; args: unknown[] }[] = [];
  let cursor = { x: 0, y: 0 };
  const monitor = { alive: false };
  const addon = {
    screenSession: () => ({ available: true, onConsole: true, locked: false, unique: "00000000-0000-0000-0000-000000000001", audit: 1 }),
    screenDisplayUuid: () => "display", screenCursor: () => cursor, screenCaptureAccess: () => true,
    screenMouse: (...args: any[]) => { posted.push({ kind: "mouse", args }); cursor = { x: args[2], y: args[3] }; },
    screenScroll: (...args: any[]) => posted.push({ kind: "scroll", args }),
    screenKey: (...args: any[]) => posted.push({ kind: "key", args }),
    screenText: (t: string) => posted.push({ kind: "text", args: [t] }),
    screenReleaseAll: () => { posted.push({ kind: "releaseAll", args: [] }); return 0; },
    screenReleaseStale: () => {},
    screenMonitorStart: () => { monitor.alive = true; },
    screenMonitorPoll: () => ({ alive: monitor.alive, failed: false, foreign: 0, interrupted: 0 }),
    screenMonitorStop: () => { monitor.alive = false; },
  };
  const electron = {
    screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, rotation: 0, label: "Display" }] }),
    powerMonitor: new EventEmitter(),
    systemPreferences: { getMediaAccessStatus: () => "granted", isTrustedAccessibilityClient: () => true },
    shell: { openExternal: async () => {} },
  };

  let captureCore: any, frameTimer: ReturnType<typeof setInterval> | undefined, capturePaused = false;
  const service = new ScreenService({
    electron, addon, stateDir: path.join(dir, "app"), platform: "darwin",
    hostControl: { ticket: (id: string) => screenServiceTicket(dir, id) },
    captureHost: (hooks: any) => {
      let frameTs = 0; const frameResolvers: ((v: any) => void)[] = [];
      captureCore = createCaptureCore({
        send: (msg: any) => hooks.onMessage(msg), writeScreenFrame,
        getDisplayMedia: async () => {
          const track = { contentHint: "", getSettings: () => ({ cursor: "always", width: 1920, height: 1080 }), addEventListener: () => {}, stop: () => { if (frameTimer) clearInterval(frameTimer); } };
          frameTimer = setInterval(() => { if (capturePaused) return; const r = frameResolvers.shift(); if (r) r({ done: false, value: { timestamp: ++frameTs * 1000, displayWidth: 1920, displayHeight: 1080, close() {} } }); }, Math.round(1000 / opts.fps));
          return { getVideoTracks: () => [track], getTracks: () => [track] };
        },
        MediaStreamTrackProcessor: class { readable = { getReader: () => ({ read: () => new Promise(r => frameResolvers.push(r)), cancel: () => { if (frameTimer) clearInterval(frameTimer); } }) }; },
        OffscreenCanvas: class { getContext() { return { drawImage() {} }; } },
        VideoFrame: class { timestamp: number; displayWidth = 1920; displayHeight = 1080; constructor(_c: any, i: any) { this.timestamp = i.timestamp; } close() {} },
        VideoEncoder: class {
          state = "unconfigured"; encodeQueueSize = 0; private cb: any;
          static async isConfigSupported() { return { supported: true }; }
          constructor(cb: any) { this.cb = cb; }
          configure() { this.state = "configured"; }
          encode(frame: any, encOpts: any) {
            const isKey = !!encOpts?.keyFrame, size = isKey ? opts.keyBytes : opts.deltaBytes, ts = frame.timestamp;
            setTimeout(() => { if (this.state === "configured") this.cb.output({ type: isKey ? "key" : "delta", timestamp: ts, byteLength: size, copyTo(d: Uint8Array) { d.fill(isKey ? 0x65 : 0x41); } }); }, 4);
          }
          close() { this.state = "closed"; }
        },
      });
      return {
        start: (cfg: any) => captureCore.handle({ type: "start", ...cfg, geometryRevision: cfg.display.revision }),
        reset: (sessionId: string, streamGeneration: number, geometryRevision: number) => { void captureCore.handle({ type: "reset", sessionId, streamGeneration, geometryRevision }); return true; },
        pause: (sessionId: string, paused: boolean, streamGeneration: number) => { void captureCore.handle({ type: "pause", sessionId, paused, streamGeneration, geometryRevision: 1 }); return true; },
        keyframe: (sessionId: string) => void captureCore.handle({ type: "keyframe", sessionId }),
        credit: (sessionId: string, frameSequence: number, streamGeneration: number, heldMs?: number) => void captureCore.handle({ type: "credit", sessionId, frameSequence, streamGeneration, heldMs }),
        stop: (sessionId: string) => void captureCore.handle({ type: "stop", sessionId }),
        close: () => { if (frameTimer) clearInterval(frameTimer); },
      };
    },
  });
  cleanups.push(() => { if (frameTimer) clearInterval(frameTimer); service.dispose(); });
  await service.start();
  await wait(() => service.status().registered);

  const imp: Impairment = { ...opts.impairment };
  const proxy = await startImpairedTcpProxy(Number(new URL(hub.url).port), imp);
  const join = await hub.remoteScreen.open(remote.session, { desktopId: service.desktopId, displayId: "display", displayRevision: 1, requestId: randomUUID(), codecs: ["h264"], flight: 3 }, { route: "tcp_vps_relay" });

  let renderedFrames = 0;
  const states: ViewerState[] = [];
  const fakeCanvas = { width: 0, height: 0, focus: () => {}, getContext: () => ({ drawImage: () => { renderedFrames++; } }), getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }) } as unknown as HTMLCanvasElement;
  const viewer = new RemoteScreenViewer(join, fakeCanvas, st => states.push({ ...st }), { transport: wsViewerTransport(proxy.port), inputActive: () => true, flight: 3, routeHint: "tcp_vps_relay" });
  cleanups.push(() => viewer.dispose());
  await viewer.open({ url: `http://127.0.0.1:${proxy.port}`, publicKey: hub.auth.publicKey });
  await wait(() => viewer.state.fresh, 8000);
  return { hub, service, viewer, states, posted, imp, proxy, configurePermission, setCapturePaused: (v: boolean) => { capturePaused = v; }, get renderedFrames() { return renderedFrames; } };
}

it("sustains remote control across a constrained jittery TCP link (800 kbps, 240 ms RTT) without dropping", async () => {
  const rig = await setupTcpRig({
    keyBytes: 120_000, deltaBytes: 35_000, fps: 15,
    impairment: { bytesPerSec: 100_000, oneWayMs: 120, jitterMs: 50, blackhole: false },
  });
  rig.viewer.control();
  await wait(() => rig.viewer.state.controlling, 6000);
  expect(rig.viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(true);
  expect(rig.viewer.input({ kind: "key", code: "KeyA", down: false })).toBe(true);

  let drops = 0;
  const start = performance.now();
  let step = 0;
  while (performance.now() - start < 4500) {
    if (!rig.viewer.state.controlling) drops++;
    rig.viewer.input({ kind: "move", x: 0.2 + (step++ % 5) * 0.1, y: 0.5 });
    await new Promise(r => setTimeout(r, 350));
  }
  expect(drops).toBe(0);
  expect(rig.viewer.state.controlling).toBe(true);
  expect(rig.viewer.state.fresh).toBe(true);
  expect(rig.posted.filter(p => p.kind === "releaseAll")).toHaveLength(0);
  expect(rig.posted.filter(p => p.kind === "key")).toHaveLength(2);
  expect(rig.posted.filter(p => p.kind === "mouse").length).toBeGreaterThanOrEqual(8);
}, 20_000);

it("survives a brief 1.5 s TCP stall without dropping control, blocks unmatched stale key-ups, and still lifts remotely held keys", async () => {
  const rig = await setupTcpRig({
    keyBytes: 120_000, deltaBytes: 25_000, fps: 15,
    impairment: { bytesPerSec: 500_000, oneWayMs: 40, jitterMs: 10, blackhole: false },
  });
  rig.viewer.control();
  await wait(() => rig.viewer.state.controlling);
  await new Promise(r => setTimeout(r, 400));

  // 1. Brief 1.5 s stall (still inside freshness): survives intact.
  rig.imp.blackhole = true;
  await new Promise(r => setTimeout(r, 1500));
  rig.imp.blackhole = false;
  await new Promise(r => setTimeout(r, 500));
  expect(rig.viewer.state.controlling).toBe(true);
  expect(rig.viewer.state.fresh).toBe(true);
  expect(rig.posted.filter(p => p.kind === "releaseAll")).toHaveLength(0);

  // 2. Enter the !fresh grace window with capture paused: a newly tapped unheld
  //    key/button has BOTH down and up blocked locally so unmatched up never
  //    terminates the lease early; when frames resume inside grace, the same lease survives.
  rig.setCapturePaused(true);
  await wait(() => !rig.viewer.state.fresh, 3000);
  expect(rig.viewer.state.controlling).toBe(true);
  expect(rig.viewer.input({ kind: "key", code: "KeyX", down: true })).toBe(false);
  expect(rig.viewer.input({ kind: "key", code: "KeyX", down: false })).toBe(false);
  expect(rig.viewer.input({ kind: "button", x: 0.5, y: 0.5, button: 0, down: true, clicks: 1 })).toBe(false);
  expect(rig.viewer.input({ kind: "button", x: 0.5, y: 0.5, button: 0, down: false, clicks: 1 })).toBe(false);
  rig.setCapturePaused(false);
  await wait(() => rig.viewer.state.fresh, 2000);
  await new Promise(r => setTimeout(r, 300));
  expect(rig.viewer.state.controlling).toBe(true);
  expect(rig.posted.filter(p => p.kind === "key")).toHaveLength(0);
  expect(rig.posted.filter(p => p.kind === "mouse")).toHaveLength(0);
  expect(rig.posted.filter(p => p.kind === "releaseAll")).toHaveLength(0);

  // 3. Contrast: a key actually pressed while fresh STILL allows its safety key-up
  //    to pass during !fresh so held inputs are never trapped.
  expect(rig.viewer.input({ kind: "key", code: "ShiftLeft", down: true })).toBe(true);
  await wait(() => rig.posted.filter(p => p.kind === "key").length === 1);
  rig.setCapturePaused(true);
  await wait(() => !rig.viewer.state.fresh, 3000);
  // Whether the user lifts ShiftLeft during !fresh (returns true) or Hub's strict
  // 2 s held-input timer already lifted it, Target receives ShiftLeft down + up and zero KeyX.
  rig.viewer.input({ kind: "key", code: "ShiftLeft", down: false });
  rig.setCapturePaused(false);
  await wait(() => rig.posted.filter(p => p.kind === "key").length >= 2, 3000);
  expect(rig.posted.filter(p => p.kind === "key").slice(0, 2).map(p => [p.args[0], p.args[1]])).toEqual([[0x38, true], [0x38, false]]);
}, 25_000);

it("preserves viewing across a longer stall, releases held input, never replays stale inputs or auto-resumes, and resumes in one click", async () => {
  const rig = await setupTcpRig({
    keyBytes: 120_000, deltaBytes: 25_000, fps: 15,
    impairment: { bytesPerSec: 500_000, oneWayMs: 30, jitterMs: 10, blackhole: false },
  });
  rig.viewer.control();
  await wait(() => rig.viewer.state.controlling);

  // Hold ShiftLeft before the network stall so ScreenInput.release() must lift it and call releaseAll on loss.
  expect(rig.viewer.input({ kind: "key", code: "ShiftLeft", down: true })).toBe(true);
  await wait(() => rig.posted.some(p => p.kind === "key"));

  rig.imp.blackhole = true;
  // Target releases held keys once freshness expires (~2 s); viewer pauses control with an explicit reason.
  await wait(() => rig.posted.some(p => p.kind === "releaseAll"), 4000);
  await wait(() => !rig.viewer.state.controlling && !rig.viewer.state.fresh, 4000);

  // Inputs attempted while stale MUST be rejected and never queued/replayed later.
  expect(rig.viewer.input({ kind: "key", code: "KeyX", down: true })).toBe(false);
  expect(rig.viewer.input({ kind: "key", code: "KeyX", down: false })).toBe(false);
  expect(rig.viewer.input({ kind: "button", x: 0.5, y: 0.5, button: 0, down: true, clicks: 1 })).toBe(false);

  // End stall: viewing recovers automatically with a clear pause reason and ZERO auto-takeover.
  rig.imp.blackhole = false;
  await wait(() => rig.viewer.state.fresh, 4000);
  await new Promise(r => setTimeout(r, 300));
  expect(rig.viewer.state.state).toBe("viewing");
  expect(rig.viewer.state.controlling).toBe(false);
  expect(["screen_frame_stale", "screen_frame_or_lease_expired"]).toContain(rig.viewer.state.reason);
  // Only ShiftLeft down (0x38) and its safety lift up (0x38) reached the target — never KeyX or the stale click.
  const keysAfterStall = rig.posted.filter(p => p.kind === "key");
  expect(keysAfterStall.map(p => [p.args[0], p.args[1]])).toEqual([[0x38, true], [0x38, false]]);
  expect(rig.posted.filter(p => p.kind === "mouse")).toHaveLength(0);

  // One click resumes control without closing or reopening the session, and a new key reaches the target.
  rig.viewer.control();
  await wait(() => rig.viewer.state.controlling, 4000);
  expect(rig.viewer.state.reason).toBeUndefined();
  expect(rig.viewer.input({ kind: "key", code: "KeyZ", down: true })).toBe(true);
  expect(rig.viewer.input({ kind: "key", code: "KeyZ", down: false })).toBe(true);
  await wait(() => rig.posted.filter(p => p.kind === "key").length === 4);
  expect(rig.posted.filter(p => p.kind === "key").slice(2).map(p => [p.args[0], p.args[1]])).toEqual([[0x06, true], [0x06, false]]);

  // Explicit release and owner revocation never auto-resume control.
  rig.viewer.release();
  await wait(() => !rig.viewer.state.controlling);
  await new Promise(r => setTimeout(r, 300));
  expect(rig.viewer.state.controlling).toBe(false);
  expect(rig.viewer.state.reason).toBeUndefined();

  rig.viewer.control();
  await wait(() => rig.viewer.state.controlling);
  await rig.configurePermission("view", 1);
  await wait(() => !rig.viewer.state.controlling && rig.viewer.state.controlAllowed === false);
  expect(rig.viewer.state.reason).toBe("screen_control_revoked");
  rig.viewer.control();
  await new Promise(r => setTimeout(r, 200));
  expect(rig.viewer.state.controlling).toBe(false);
}, 20_000);

it("UDP relay path: TCP control upgrades cleanly to UDP without dropping control, static screen stays on UDP, and real transport failure falls back to TCP keeping control", async () => {
  installViewerGlobals();
  const activeVideos: any[] = [];
  const activePeers: any[] = [];
  const prevDoc = (globalThis as any).document;
  const prevVideo = (globalThis as any).HTMLVideoElement;
  const prevStream = (globalThis as any).MediaStream;
  const prevRtp = (globalThis as any).RTCRtpReceiver;
  const prevPc = (globalThis as any).RTCPeerConnection;
  let offerDelayMs = 500;
  let relayAddr = "127.0.0.1", relayPort = 0;
  let dtlsState = "connected";

  class FakeVideo {
    muted = false; playsInline = false; autoplay = false; style: Record<string, string> = {}; srcObject: any = null;
    private cb?: (now: number, meta: any) => void;
    private nextId = 1;
    setAttribute() {}
    remove() { const i = activeVideos.indexOf(this); if (i >= 0) activeVideos.splice(i, 1); }
    async play() {}
    requestVideoFrameCallback(cb: (now: number, meta: any) => void) { this.cb = cb; return this.nextId++; }
    cancelVideoFrameCallback() { this.cb = undefined; }
    emitVideoFrame(rtpTimestamp: number, width = 1280, height = 720) {
      if (!this.srcObject) return;
      const cb = this.cb; this.cb = undefined; cb?.(performance.now(), { rtpTimestamp, width, height });
    }
  }
  (globalThis as any).HTMLVideoElement = FakeVideo;
  (globalThis as any).MediaStream = class { constructor(readonly tracks: any[]) {} };
  (globalThis as any).RTCRtpReceiver = { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }] }) };
  (globalThis as any).document = {
    body: { append(el: any) { activeVideos.push(el); } },
    createElement(tag: string) { return tag === "video" ? new FakeVideo() : { width: 0, height: 0, getContext: () => ({ drawImage() {} }) }; },
  };
  (globalThis as any).RTCPeerConnection = class FakePC extends EventTarget {
    connectionState = "new"; iceConnectionState = "new"; iceGatheringState = "new"; localDescription: any = null;
    ontrack?: (ev: any) => void; onicecandidate?: (ev: any) => void; onicegatheringstatechange?: () => void;
    onconnectionstatechange?: () => void; oniceconnectionstatechange?: () => void;
    constructor() { super(); activePeers.push(this); }
    addTransceiver() { return { setCodecPreferences() {} }; }
    async createOffer() { return { type: "offer", sdp: `v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\na=fingerprint:sha-256 ${"AA:".repeat(31)}AA\r\na=candidate:1 1 udp 16777215 ${relayAddr} ${relayPort} typ relay raddr 0.0.0.0 rport 0\r\n` }; }
    async setLocalDescription(d: any) {
      this.localDescription = d;
      setTimeout(() => { this.iceGatheringState = "complete"; this.onicecandidate?.({ candidate: null }); this.onicegatheringstatechange?.(); this.dispatchEvent(new Event("icegatheringstatechange")); }, offerDelayMs);
    }
    async setRemoteDescription() { this.connectionState = "connected"; this.iceConnectionState = "connected"; this.ontrack?.({ track: { kind: "video", readyState: "live", muted: false } }); }
    async getStats() {
      return new Map<string, any>([
        ["inbound", { type: "inbound-rtp", kind: "video", transportId: "t1", codecId: "c1", bytesReceived: 50000, framesDropped: 0 }],
        ["t1", { type: "transport", dtlsState, selectedCandidatePairId: "p1" }],
        ["p1", { type: "candidate-pair", localCandidateId: "lc", remoteCandidateId: "rc" }],
        ["lc", { type: "local-candidate", candidateType: "relay", protocol: "udp", address: relayAddr, port: relayPort }],
        ["rc", { type: "remote-candidate", candidateType: "relay", protocol: "udp", address: relayAddr, port: relayPort }],
        ["c1", { type: "codec", mimeType: "video/VP8" }],
      ]);
    }
    close() { this.connectionState = "closed"; }
  };
  cleanups.push(() => {
    (globalThis as any).document = prevDoc;
    (globalThis as any).HTMLVideoElement = prevVideo;
    (globalThis as any).MediaStream = prevStream;
    (globalThis as any).RTCRtpReceiver = prevRtp;
    (globalThis as any).RTCPeerConnection = prevPc;
  });

  const dir = await mkdtemp(path.join(os.tmpdir(), "screen-udp-poor-link-"));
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
  await wait(() => tunnel!.screenUdpEndpoint);
  expect(await probeScreenUdp("127.0.0.1", relay.status.tunnelPort)).toBe(true);

  const owner = testDevice("local"), viewerDev = testDevice("viewer");
  await hub.enrollLocalController(deviceFields(owner)); await enrollTrusted(hub.auth, viewerDev);
  const local = await loginFor(hub.auth, owner), remote = await loginFor(hub.auth, viewerDev);
  const command = { operation: "screen.configure" as const, expectedRevision: 0, enabled: true, udpBoost: true, requestId: randomUUID(), grants: [{ deviceId: viewerDev.deviceId, publicKey: viewerDev.publicKey, permission: "control" as const }] };
  const statement = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
  await hub.remoteScreen.configure(local.session, command, { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") });
  const stopControl = await startHubControl(dir, () => ({ running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }), () => {},
    { screenServiceTicket: (id: string) => hub.remoteScreen.serviceTicket(id) });
  cleanups.push(stopControl);

  const posted: string[] = []; const monitor = { alive: false };
  const addon = {
    screenSession: () => ({ available: true, onConsole: true, locked: false, unique: "00000000-0000-0000-0000-000000000001", audit: 1 }),
    screenDisplayUuid: () => "display", screenCursor: () => ({ x: 0, y: 0 }), screenCaptureAccess: () => true,
    screenMouse: () => posted.push("mouse"), screenScroll: () => {}, screenKey: () => posted.push("key"), screenText: () => {},
    screenReleaseAll: () => { posted.push("releaseAll"); return 0; }, screenReleaseStale: () => {},
    screenMonitorStart: () => { monitor.alive = true; },
    screenMonitorPoll: () => ({ alive: monitor.alive, failed: false, foreign: 0, interrupted: 0 }),
    screenMonitorStop: () => { monitor.alive = false; },
  };
  const electron = {
    screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1, rotation: 0, label: "Display" }] }),
    powerMonitor: new EventEmitter(),
    systemPreferences: { getMediaAccessStatus: () => "granted", isTrustedAccessibilityClient: () => true },
    shell: { openExternal: async () => {} },
  };

  let captureHooks: any, captureStarted = false, currentGen = 1, rtcNonce: string | undefined, rtcOnly = false, tcpSeq = 0, rtcSeq = SCREEN_RTC_SEQUENCE_START, rtpTs = 90000, rtcStalled = false;
  const service = new ScreenService({
    electron, addon, stateDir: path.join(dir, "app"), platform: "darwin",
    hostControl: { ticket: (id: string) => screenServiceTicket(dir, id) },
    captureHost: (hooks: any) => {
      captureHooks = hooks;
      return {
        start: async (s: any) => { currentGen = s.streamGeneration; captureStarted = true; hooks.onMessage({ type: "started", sessionId: s.sessionId, cursor: "always" }); },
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
        rtc: (c: any) => {
          if (c.type === "rtc-offer") {
            rtcNonce = c.nonce;
            const addr = c.ice?.address ?? relayAddr, port = c.ice?.port ?? relayPort;
            const sdp = `v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\na=fingerprint:sha-256 ${"BB:".repeat(31)}BB\r\na=candidate:1 1 udp 16777215 ${addr} ${port} typ relay raddr 0.0.0.0 rport 0\r\n`;
            queueMicrotask(() => hooks.onMessage({ type: "rtc-answer", sessionId: c.sessionId, nonce: c.nonce, sdp }));
            return true;
          }
          if (c.type === "rtc-activate") { rtcOnly = true; return true; }
          if (c.type === "rtc-close") { rtcNonce = undefined; rtcOnly = false; return true; }
          return false;
        },
      };
    },
  });
  cleanups.push(() => service.dispose());
  await service.start();
  await wait(() => service.status().registered);

  const join = await hub.remoteScreen.open(remote.session, { desktopId: service.desktopId, displayId: "display", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, { rtc: true, rtcHandover: true, rtcRelayFirst: true, relayId: "relay1", route: "tcp_vps_relay" });
  // Step 1 gates the first UDP offer until after TCP control is already active.
  let releaseFirstOffer: (() => void) | undefined;
  let holdFirstOffer = true;
  const rtcSignaling = {
    request: async (req: Record<string, unknown>) => {
      if (req.type === "offer" && holdFirstOffer) {
        holdFirstOffer = false;
        await new Promise<void>(r => { releaseFirstOffer = r; });
      }
      const res = await hub.remoteScreen.rtcRequest(remote.session, req) as any;
      if (req.type === "prepare" && res?.ice?.address && res?.ice?.port) { relayAddr = res.ice.address; relayPort = res.ice.port; }
      return res;
    },
    signOffer: async (scope: any, nonce: string, mode: any, sdp: string) => {
      const text = screenRtcOfferText({ sessionId: scope.id, generation: scope.generation, desktopId: scope.desktopId, deviceId: scope.deviceId, nonce, mode, sdp });
      return sign(null, deviceProof(scope.deviceId, nonce, createHash("sha256").update(text).digest("base64url")), viewerDev.privateKey).toString("base64");
    },
    verifyAnswer: () => true,
  };

  const fakeCanvas = { width: 0, height: 0, focus: () => {}, getContext: () => ({ drawImage: () => {} }) } as unknown as HTMLCanvasElement;
  const viewer = new RemoteScreenViewer(join, fakeCanvas, () => {}, { transport: wsViewerTransport(Number(new URL(hub.instanceUrl).port)), inputActive: () => true, rtcSignaling, udpRequested: true, routeHint: "tcp_vps_relay" });
  cleanups.push(() => viewer.dispose());
  await viewer.open({ url: hub.instanceUrl, publicKey: hub.auth.publicKey });
  await wait(() => captureStarted);
  captureHooks.onMessage({ type: "stream", sessionId: join.session.id, stream: { type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } } });
  const pump = setInterval(() => {
    const now = Date.now();
    captureHooks.onMessage({ type: "captured", sessionId: join.session.id, captureMs: now });
    if (!rtcOnly) {
      const seq = ++tcpSeq;
      captureHooks.onMessage({ type: "frame", sessionId: join.session.id, sequence: seq, streamGeneration: currentGen, captureMs: now, geometryRevision: 1, key: seq === 1,
        bytes: writeScreenFrame({ key: seq === 1, codec: "vp8", sequence: seq, geometryRevision: 1, streamGeneration: currentGen, captureMs: now, width: 1280, height: 720 }, new Uint8Array([1, 2, 3])) });
    }
    if (rtcNonce && !rtcStalled && activeVideos.length) {
      rtpTs += 3000;
      const seq = rtcSeq++;
      captureHooks.onMessage({ type: "rtc-frame", sessionId: join.session.id, nonce: rtcNonce, streamGeneration: currentGen, frameSequence: seq, rtpTimestamp: rtpTs, captureMs: now });
      activeVideos.at(-1)?.emitVideoFrame(rtpTs, 1280, 720);
    }
  }, 80);
  cleanups.push(() => clearInterval(pump));

  // 1. A Start click past the wait budget takes TCP control immediately without cancelling the in-flight UDP attempt;
  //    when the offer completes, TCP -> UDP upgrades seamlessly WITHOUT dropping control.
  await wait(() => viewer.state.fresh && viewer.state.rtcProgress === "trying");
  await new Promise(r => setTimeout(r, SCREEN_CONTROL_UPGRADE_WAIT_MS + 100));
  expect(viewer.state.rtcProgress).toBe("trying");
  await wait(() => viewer.state.fresh);
  viewer.control();
  await wait(() => viewer.state.controlling);
  expect(viewer.state.metrics?.udpConnected).toBe(false);

  // Release the held UDP offer mid-lease: upgrades to UDP while keeping control active!
  releaseFirstOffer?.();
  await wait(() => viewer.state.metrics?.udpConnected === true && viewer.state.fresh, 5000);
  expect(viewer.state.controlling).toBe(true);

  // 2. Brief 1.5 s frame gap during control keeps both control and UDP alive.
  rtcStalled = true;
  await new Promise(r => setTimeout(r, 1500));
  rtcStalled = false;
  await new Promise(r => setTimeout(r, 300));
  expect(viewer.state.controlling).toBe(true);
  expect(viewer.state.metrics?.udpConnected).toBe(true);

  // 3. A genuine UDP transport failure (DTLS failed) falls back to TCP WITHOUT dropping control,
  //    and input continues immediately over TCP with zero extra Start clicks.
  dtlsState = "failed";
  const peer = activePeers.at(-1);
  if (peer) { peer.connectionState = "failed"; peer.onconnectionstatechange?.(); }
  await wait(() => !viewer.state.metrics?.udpConnected && viewer.state.fresh, 5000);
  dtlsState = "connected";
  expect(viewer.state.controlling).toBe(true);
  expect(viewer.state.state).toBe("controlling");
  expect(viewer.input({ kind: "key", code: "KeyB", down: true })).toBe(true);
  expect(viewer.input({ kind: "key", code: "KeyB", down: false })).toBe(true);
  await wait(() => posted.filter(p => p === "key").length >= 2);

  // 4. Release control, wait for timer-driven UDP recovery, then hold a 3.0 s static desktop
  //    (zero new frames while DTLS/ICE remain connected): UDP stays alive without falling back!
  viewer.release();
  await wait(() => viewer.state.metrics?.udpConnected === true && viewer.state.fresh, 8000);
  rtcStalled = true;
  await new Promise(r => setTimeout(r, 3000));
  expect(viewer.state.metrics?.udpConnected).toBe(true);
  rtcStalled = false;
}, 30_000);
