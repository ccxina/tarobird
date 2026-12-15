// A Linux X11 computer as the controlled target (#753), against a real HubServer,
// its real control socket, and its real HTTP/WebSocket screen API. The native
// addon is a recorder and capture a fake: nothing is posted or captured.
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { randomUUID, sign } from "node:crypto";
import { WebSocket } from "ws";
import { afterEach, expect, it } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { deviceFields, enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";
import { hashSecret } from "../src/hub/auth.js";
import { SCREEN_CONTROL_LINUX_CAPABILITY, screenConfigureText, screenJoinSchema, screenStatusSchema } from "../src/client-protocol/remote-screen.js";
import { deviceActionProofText } from "../src/client-protocol/device-actions.js";
import { writeScreenFrame } from "../src/client-protocol/screen-wire.js";
// @ts-expect-error untyped Electron main module
import { readHeldJournal } from "../client/electron/screen-held-journal.mjs";
// @ts-expect-error untyped Electron main module
import { ScreenService } from "../client/electron/screen-service.mjs";
// @ts-expect-error untyped Electron main module
import { screenServiceTicket } from "../client/electron/screen-host-control.mjs";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.reverse()) await close(); cleanups.length = 0; });
const wait = async (check: () => unknown, ms = 3000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error("test_wait_timeout"); await new Promise(r => setTimeout(r, 5)); } };
type Any = any;

async function fixture({ swappedMouse = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "screen-x11-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const appState = path.join(dir, "app");
  const hub = await HubServer.start({ stateDir: dir }); cleanups.push(() => hub.close());
  const owner = testDevice("local"), viewer = testDevice("viewer");
  await hub.enrollLocalController(deviceFields(owner)); await enrollTrusted(hub.auth, viewer);
  const local = await loginFor(hub.auth, owner), remote = await loginFor(hub.auth, viewer);
  const command = { operation: "screen.configure" as const, expectedRevision: 0, enabled: true, requestId: randomUUID(), grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" as const }] };
  const statement = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
  await hub.remoteScreen.configure(local.session, command, { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") });
  const tickets: Any[] = [];
  const stopControl = await startHubControl(dir, () => ({ running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }), () => {},
    { screenServiceTicket: (id: string) => hub.remoteScreen.serviceTicket(id) }); cleanups.push(stopControl);

  const posted: Any[] = [], monitor = { alive: false, foreign: 0 };
  const addon = {
    screenTargetPlatform: () => "linux",
    screenUnsupportedReason: () => null,
    screenMonitors: () => [{ x: 0, y: 0, width: 2560, height: 1440 }],
    screenReleasePending: () => 0,
    screenReleaseCandidates: (keys: number[], buttons: string[]) => { posted.push(["releaseCandidates", keys, buttons]); return 0; },
    screenDisplayUuid: () => null,
    screenPhysicalButton: (name: string) => swappedMouse ? (name === "left" ? "right" : name === "right" ? "left" : name) : name,
    screenSession: () => ({ available: true, onConsole: true, locked: false, unique: "1000-42-_0" }),
    screenCursor: () => ({ x: 0, y: 0 }),
    screenCursorShape: () => "default",
    screenCaptureAccess: () => true,
    screenMonitorAccess: () => true,
    screenMouse: (...a: Any[]) => posted.push(["mouse", ...a]),
    screenScroll: (...a: Any[]) => posted.push(["scroll", ...a]),
    screenKey: (...a: Any[]) => posted.push(["key", ...a]),
    screenText: (t: string) => posted.push(["text", t]),
    screenReleaseAll: () => { posted.push(["releaseAll"]); return 0; },
    screenMonitorStart: () => { monitor.alive = true; },
    screenMonitorPoll: () => { const f = monitor.foreign; monitor.foreign = 0; return { alive: monitor.alive, failed: false, foreign: f, interrupted: 0 }; },
    screenMonitorStop: () => { monitor.alive = false; },
  };
  const display = { id: 42, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 2, rotation: 0, label: "DP-1" };
  const macOnly = () => { throw new Error("a Mac permission API was used on Linux"); };
  const electron = {
    screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [display], dipToScreenPoint: () => ({ x: 0, y: 0 }) }),
    powerMonitor: new EventEmitter(),
    systemPreferences: { getMediaAccessStatus: macOnly, isTrustedAccessibilityClient: macOnly },
    shell: { openExternal: async () => {} },
  };
  const capture: Any = { starts: [] as Any[], resets: [] as Any[] };
  const service = new ScreenService({
    electron, addon, stateDir: appState, platform: "linux",
    hostControl: { ticket: async (id: string) => { const ticket = await screenServiceTicket(dir, id); tickets.push(ticket); return ticket; } },
    captureHost: (hooks: Any) => Object.assign(capture, {
      hooks,
      start: async (s: Any) => { capture.starts.push(s); hooks.onMessage({ type: "started", sessionId: s.sessionId, cursor: "always" }); },
      reset: (id: string, generation: number) => { capture.resets.push([id, generation]); return true; },
      pause: () => true, keyframe: () => {}, credit: () => {}, stop: () => {}, close: () => {},
    }),
  });
  cleanups.push(async () => service.dispose());
  let sequence = 0;
  const emit = (sessionId: string, generation: number, size: { width: number; height: number }, captureMs = Date.now()) => {
    capture.hooks.onMessage({ type: "stream", sessionId, stream: { type: "stream", streamGeneration: generation, geometryRevision: 1, codec: "h264", codecString: "avc1.640028", ...size, contentRect: { x: 0, y: 0, ...size } } });
    capture.hooks.onMessage({ type: "captured", sessionId, captureMs });
    const seq = ++sequence;
    capture.hooks.onMessage({
      type: "frame", sessionId, sequence: seq, streamGeneration: generation, captureMs, geometryRevision: 1, key: true,
      bytes: writeScreenFrame({ key: true, codec: "h264", sequence: seq, geometryRevision: 1, streamGeneration: generation, captureMs, ...size }, new Uint8Array([0, 0, 0, 1, 0x65])),
    });
    return seq;
  };
  const api = (route: string, token: string, body?: unknown) => fetch(hub.url + route, { method: body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  await service.start();
  await wait(() => service.status().registered);
  return { dir, appState, hub, local, remote, service, capture, posted, monitor, emit, tickets, api };
}

function connect(url: string) {
  const ws = new WebSocket(url); const values: Any[] = [];
  ws.on("message", (data, binary) => values.push(binary ? new Uint8Array(data as Buffer) : JSON.parse(data.toString())));
  ws.on("error", () => {});
  cleanups.push(async () => ws.terminate());
  return { ws, values, ready: new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); }), send: (v: unknown) => ws.send(JSON.stringify(v)) };
}

it("Host advertises screen-linux-v1, hides Linux desktop from legacy viewers without includeLinux=1, and serves it with includeLinux=1", async () => {
  const f = await fixture();
  expect(f.tickets[0].capabilities).toContain(SCREEN_CONTROL_LINUX_CAPABILITY);
  expect(f.service.status()).toMatchObject({
    supported: true, registered: true,
    desktop: { platform: "linux", capture: "granted", accessibility: true, locked: false, loginSession: "x11-1000-42-_0" },
  });

  // Viewers without includeLinux=1 (including Windows-only viewers) do not see a Linux desktop.
  for (const query of ["", "?includeWindows=1", "?includeLinux=0"]) {
    const legacy = await (await f.api(`/api/screens/status${query}`, f.remote.token)).json();
    expect(legacy.desktop, query).toBeNull();
  }
  const openBody = { desktopId: f.service.desktopId, displayId: "x11-42", displayRevision: 1, requestId: randomUUID(), codecs: ["h264"] };
  const refused = await f.api("/api/screens/sessions?includeWindows=1", f.remote.token, openBody);
  expect([refused.status, (await refused.json()).error]).toEqual([409, "screen_client_update_required"]);

  // Current clients pass includeLinux=1 and receive the Linux desktop.
  const current = screenStatusSchema.parse(await (await f.api("/api/screens/status?includeWindows=1&includeLinux=1", f.remote.token)).json());
  expect(current.desktop).toMatchObject({ platform: "linux", desktopId: f.service.desktopId, displays: [{ id: "x11-42", width: 1280, height: 720, scale: 2 }] });
});

it("views and controls a Linux X11 desktop end to end with XKB keycodes, HiDPI physical pixels, left-handed pointer mapping, wheel ticks, and held journal", async () => {
  const f = await fixture({ swappedMouse: true });
  const status = screenStatusSchema.parse(await (await f.api("/api/screens/status?includeWindows=1&includeLinux=1", f.remote.token)).json());
  const display = status.desktop!.displays[0]!;
  const opened = await f.api("/api/screens/sessions?includeWindows=1&includeLinux=1", f.remote.token, {
    desktopId: status.desktop!.desktopId, displayId: display.id, displayRevision: display.revision, requestId: randomUUID(), codecs: ["h264"],
  });
  expect(opened.status).toBe(201);
  const join = screenJoinSchema.parse(await opened.json()), session = join.session;
  const base = f.hub.instanceUrl.replace("http:", "ws:");
  const control = connect(base + "/screen/v1/control"), media = connect(base + "/screen/v1/media");
  await Promise.all([control.ready, media.ready]);
  control.send({ type: "hello", ticket: join.controlTicket });
  media.send({ type: "hello", ticket: join.mediaTicket });
  await wait(() => f.capture.starts.length === 1);
  const size = f.capture.starts[0].encode;

  const first = f.emit(session.id, 1, size);
  control.send({ type: "ack", sessionId: session.id, generation: session.generation, frameSequence: first });
  await wait(() => control.values.some(v => v.type === "frame-ready"));
  control.send({ type: "control", sessionId: session.id, generation: session.generation, frameSequence: first });
  await wait(() => f.capture.resets.length === 1);
  const key = f.emit(session.id, f.capture.resets[0][1], size);
  control.send({ type: "ack", sessionId: session.id, generation: session.generation, frameSequence: key });
  await wait(() => control.values.some(v => v.type === "state" && v.lease && v.session.state === "controlling"));
  const recent = control.values.slice().reverse();
  const state = recent.find(v => v.type === "state" && v.lease);
  const ready = recent.find(v => v.type === "frame-ready");
  await stat(path.join(f.appState, "screen-control.active"));

  let sequence = 0;
  const input = (event: Any) => control.send({
    type: "input", sessionId: session.id, desktopId: status.desktop!.desktopId, generation: session.generation,
    displayId: display.id, displayRevision: display.revision, leaseId: state.lease.id, sequence: ++sequence,
    frameSequence: ready.frameSequence, expiresAt: ready.expiresAt, event,
  });
  input({ kind: "key", code: "ControlLeft", down: true });
  input({ kind: "key", code: "KeyC", down: true });
  input({ kind: "key", code: "KeyC", down: false });
  input({ kind: "key", code: "ControlLeft", down: false });
  // Swapped mouse: logical left button (0) posts physical "right".
  input({ kind: "button", x: 1, y: 1, button: 0, down: true, clicks: 1 });
  await wait(() => f.posted.some(call => call[0] === "mouse"));
  expect(readHeldJournal(path.join(f.appState, "screen-control.held.log"))).toMatchObject({ state: "valid", keys: [], buttons: ["right"] });
  input({ kind: "button", x: 1, y: 1, button: 0, down: false, clicks: 1 });
  input({ kind: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 200 });
  input({ kind: "text", text: "你好\n" });
  await wait(() => f.posted.some(call => call[0] === "text"));

  expect(f.posted.filter(call => ["key", "mouse", "scroll", "text"].includes(call[0]))).toEqual([
    ["key", 0x25, true, 0, true, false],
    ["key", 0x36, true, 0, false, false],
    ["key", 0x36, false, 0, false, false],
    ["key", 0x25, false, 0, true, false],
    ["mouse", "down", "right", 2559, 1439, 1, 0],
    ["mouse", "up", "right", 2559, 1439, 1, 0],
    ["scroll", 1280, 720, -2, 0, 0],
    ["text", "你好\n"],
  ]);
  expect(await readFile(path.join(f.appState, "screen-control.held.log"), "utf8")).toBe(
    "tarobot-screen-held 1 x11-1000-42-_0\n+key 37\n+key 54\n-key 54\n-key 37\n+button right\n-button right\n+key 36\n-key 36\n",
  );

  // Local physical input immediately triggers takeover and ends control.
  f.monitor.foreign = 1;
  await wait(() => control.values.some(v => v.type === "state" && v.session.state === "closed" && v.session.reason === "screen_local_takeover"));
  await wait(() => stat(path.join(f.appState, "screen-control.active")).then(() => false, () => true));
  expect(f.posted.at(-1)).toEqual(["releaseAll"]);
});
