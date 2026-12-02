// RemoteScreenViewer seams (#48/#49 P1): an injected transport and an injected
// input-validity check, with the Electron main-process port as the default.
// Synthetic session data only; no capture, no sockets, no native input.
import { afterEach, expect, it, vi } from "vitest";
import type { ScreenJoin } from "../src/client-protocol/remote-screen.js";
import { writeScreenFrame } from "../src/client-protocol/screen-wire.js";
import { RemoteScreenViewer, screenCanvasFocused, type ViewerState } from "../client/src/remote-screen-viewer.js";
import type { ScreenViewerPort, ScreenViewerTransport } from "../client/src/screen-viewer-transport.js";
import { ScreenTouch } from "../client/src/screen-touch.js";

class FakeDecoder { state = "unconfigured"; configure() { this.state = "configured"; } decode() {} close() { this.state = "closed"; } }
class FakeChunk { constructor(readonly init: unknown) {} }
Object.assign(globalThis, { VideoDecoder: FakeDecoder, EncodedVideoChunk: FakeChunk });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const display = { id: "display", nativeId: "1", name: "Display", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const };
const session = { id: "screen_seam", desktopId: "desktop_seam", deviceId: "viewer_seam", deviceName: "Viewer", generation: "generation_seam", display, controlAllowed: true, state: "viewing" as const, createdAt: 1 };
const join: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 2, serverTime: 1 };
const network = { url: "https://example.invalid", publicKey: "synthetic" };
const lease = { id: "l".repeat(43), expiresAt: Date.now() + 60_000, challenge: "h".repeat(43), challengeExpiresAt: Date.now() + 60_000 };
const stamp = { sessionId: session.id, generation: session.generation };
const stream = (streamGeneration: number) => ({ type: "stream", streamGeneration, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } });
const ready = (streamGeneration: number, frameSequence: number) => ({ type: "frame-ready", ...stamp, streamGeneration, frameSequence, expiresAt: Date.now() + 60_000 });
const frame = (streamGeneration: number, sequence: number) => writeScreenFrame({ key: true, codec: "vp8", sequence, geometryRevision: 1, streamGeneration, captureMs: 1, width: 1280, height: 720 }, new Uint8Array([1, 2, 3])).buffer;
const viewing = { type: "state", session, serverTime: 1 };
const controlling = (streamGeneration: number) => ({ type: "state", session: { ...session, state: "controlling" }, serverTime: 1, streamGeneration, lease });
const canvas = () => ({ focus: vi.fn() }) as unknown as HTMLCanvasElement & { focus: ReturnType<typeof vi.fn> };

/** A transport the test drives: it records the open request and hands over a recording port. */
function fakeTransport({ rejectOpen }: { rejectOpen?: Error } = {}) {
  const log: string[] = [], posted: Record<string, unknown>[] = [], opened: { join: ScreenJoin; network: unknown }[] = [];
  let events: Parameters<ReturnType<ScreenViewerTransport>["open"]>[1] | undefined, deliver: ((message: unknown) => void) | undefined;
  const port: ScreenViewerPort = {
    postMessage: message => { posted.push(message); log.push(`post:${String(message.type)}`); },
    start: receive => { deliver = receive; log.push("start"); },
    close: () => log.push("port-close"),
  };
  const transport: ScreenViewerTransport = joined => ({
    open: async (value, handlers) => { opened.push({ join: joined, network: value }); events = handlers; if (rejectOpen) throw rejectOpen; },
    close: () => log.push("channel-close"),
  });
  return { transport, port, log, posted, opened, attach: () => events!.attach(port), fail: (reason: string) => events!.fail(reason), deliver: (message: unknown) => deliver!(message) };
}
/** Opens, attaches and walks the real control handshake up to a live lease. */
async function controllingViewer(inputActive: () => boolean) {
  const f = fakeTransport(), states: ViewerState[] = [], target = canvas();
  const viewer = new RemoteScreenViewer(join, target, state => states.push(state), { transport: f.transport, inputActive });
  await viewer.open(network); f.attach();
  f.deliver(viewing); f.deliver(stream(1)); f.deliver(frame(1, 1)); f.deliver(ready(1, 1));
  // As the Host does: control → new key-frame stream → its frame → the lease.
  viewer.control();
  f.deliver(stream(2)); f.deliver(ready(2, 2)); f.deliver(controlling(2));
  expect(viewer.state).toMatchObject({ controlling: true, fresh: true, pending: false });
  return { f, viewer, states, target };
}

it("an injected transport carries the session exactly as the desktop port does", async () => {
  let active = true;
  const { f, viewer, target } = await controllingViewer(() => active);
  expect(f.opened).toEqual([{ join, network }]);
  expect(f.opened[0]!.join).toBe(join);
  expect(target.focus).toHaveBeenCalledTimes(1);
  // `received` is the only unstamped message; viewer commands carry the session and generation.
  expect(f.posted).toEqual([
    { type: "received", sequence: 1 },
    { type: "control", frameSequence: 1, ...stamp },
    { type: "input-focus", enabled: true, ...stamp },
  ]);
  expect(viewer.input({ kind: "key", code: "KeyA", down: true })).toBe(true);
  expect(f.posted.at(-1)).toEqual({ type: "input", desktopId: session.desktopId, displayId: display.id, displayRevision: display.revision,
    leaseId: lease.id, sequence: 1, frameSequence: 2, expiresAt: expect.any(Number), event: { kind: "key", code: "KeyA", down: true }, ...stamp });
  // The injected check gates input and the focus report like canvas focus does on the desktop.
  active = false;
  const before = f.posted.length;
  expect(viewer.input({ kind: "key", code: "KeyA", down: false })).toBe(false);
  expect(viewer.pointerMove({ clientX: 1, clientY: 1 })).toBe(false);
  expect(f.posted.length).toBe(before);
  f.deliver(controlling(2));
  expect(f.posted.at(-1)).toEqual({ type: "input-focus", enabled: false, ...stamp });
  viewer.dispose();
  expect(f.log.slice(-3)).toEqual(["post:disconnect", "port-close", "channel-close"]);
  viewer.dispose();
  expect(f.log.filter(entry => entry === "channel-close")).toHaveLength(1);
});

it("lease renewal follows the injected input check", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  let active = false;
  const { f, viewer } = await controllingViewer(() => active);
  vi.advanceTimersByTime(1000);
  expect(f.posted.filter(message => message.type === "renew")).toEqual([]);
  active = true;
  vi.advanceTimersByTime(1000);
  expect(f.posted.filter(message => message.type === "renew")).toEqual([{ type: "renew", leaseId: lease.id, challenge: lease.challenge, frameSequence: 2, ...stamp }]);
  viewer.dispose();
});

it("a transport failure or refused open ends the viewer once and releases the channel", async () => {
  const timeout = fakeTransport(), states: ViewerState[] = [];
  const late = new RemoteScreenViewer(join, canvas(), state => states.push(state), { transport: timeout.transport, inputActive: () => true });
  await late.open(network);
  timeout.fail("screen_connect_timeout");
  expect(states.at(-1)).toMatchObject({ state: "closed", reason: "screen_connect_timeout" });
  // A port that arrives after the viewer ended is closed and never started.
  timeout.attach();
  expect(timeout.log).toEqual(["channel-close", "port-close"]);

  const refused = fakeTransport({ rejectOpen: new Error("screen_viewer_denied") }), refusedStates: ViewerState[] = [];
  const viewer = new RemoteScreenViewer(join, canvas(), state => refusedStates.push(state), { transport: refused.transport, inputActive: () => true });
  await expect(viewer.open(network)).rejects.toThrow("screen_viewer_denied");
  expect(refusedStates.at(-1)).toMatchObject({ state: "closed", reason: "screen_viewer_denied" });
  expect(refused.log).toEqual(["channel-close"]);
});

/** The desktop bridge and window the default (Electron) transport talks to. */
function electronShell() {
  const calls: [string, Record<string, unknown>][] = [];
  const shell = Object.assign(new EventTarget(), { tarobotDesktop: { version: 1, engine: "electron", platform: "darwin", openSocket: async () => {}, on: () => () => {},
    invoke: async (command: string, args: Record<string, unknown>) => { calls.push([command, args]); return command === "screen_viewer_open" ? { sessionId: session.id } : null; } } });
  vi.stubGlobal("window", shell); vi.stubGlobal("location", { origin: "tarobot://app" });
  const post = (overrides: Record<string, unknown> = {}, ports: unknown[] = []) => {
    const channelId = calls.find(([command]) => command === "screen_viewer_open")![1].channelId;
    shell.dispatchEvent(Object.assign(new Event("message"), { source: shell, origin: "tarobot://app", data: { type: "tarobot:screen-port:v1", channelId, sessionId: session.id }, ports, ...overrides }));
  };
  return { calls, post };
}
const nextMessage = (port: MessagePort) => new Promise<Record<string, unknown>>(resolve => { port.onmessage = event => resolve(event.data); });

it("without a transport the viewer uses the Electron main-process port with the same IPC contract", async () => {
  const { calls, post } = electronShell(), states: ViewerState[] = [];
  const viewer = new RemoteScreenViewer(join, canvas(), state => states.push(state), { inputActive: () => true });
  await viewer.open(network);
  expect(calls).toHaveLength(1);
  const [command, args] = calls[0]!;
  expect(command).toBe("screen_viewer_open");
  expect(Object.keys(args)).toEqual(["channelId", "join", "network"]);
  expect(args.join).toBe(join); expect(args.network).toBe(network); expect(args.channelId).toMatch(/^[0-9a-f-]{36}$/);
  const channel = new MessageChannel(), other = new MessageChannel();
  // Only this window, this origin, this channel and session, with exactly one port.
  post({ source: {} }, [other.port2]); post({ origin: "https://example.invalid" }, [other.port2]);
  post({ data: { type: "tarobot:screen-port:v1", channelId: "other", sessionId: session.id } }, [other.port2]);
  post({}, [other.port2, channel.port2]); post({}, []);
  post({}, [channel.port2]);
  const sent = nextMessage(channel.port1);
  viewer.release();
  expect(await sent).toEqual({ type: "release", ...stamp });
  const received = new Promise<void>(resolve => { const seen = states.length; const poll = () => states.length > seen ? resolve() : setTimeout(poll, 1); poll(); });
  channel.port1.postMessage(viewing);
  await received;
  expect(viewer.state.state).toBe("viewing");
  const disconnect = nextMessage(channel.port1);
  viewer.dispose();
  expect(await disconnect).toEqual({ type: "disconnect", ...stamp });
  expect(calls.at(-1)).toEqual(["screen_viewer_close", { sessionId: session.id }]);
  channel.port1.close(); other.port1.close(); other.port2.close();
});

it("the Electron port that never arrives times out after ten seconds and closes the session", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const { calls } = electronShell(), states: ViewerState[] = [];
  const viewer = new RemoteScreenViewer(join, canvas(), state => states.push(state), { inputActive: () => true });
  await viewer.open(network);
  vi.advanceTimersByTime(9_999);
  expect(states).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(states.at(-1)).toMatchObject({ state: "closed", reason: "screen_connect_timeout" });
  expect(calls.map(([command]) => command)).toEqual(["screen_viewer_open", "screen_viewer_close"]);
  void viewer;
});

it("the default input check is canvas focus in a focused, visible window", () => {
  const target = canvas(), other = canvas();
  const documentWith = (value: Partial<{ focused: boolean; active: unknown; visibility: string }>) => vi.stubGlobal("document",
    { hasFocus: () => value.focused ?? true, activeElement: "active" in value ? value.active : target, visibilityState: value.visibility ?? "visible" });
  documentWith({}); expect(screenCanvasFocused(target)).toBe(true);
  documentWith({ active: other }); expect(screenCanvasFocused(target)).toBe(false);
  documentWith({ focused: false }); expect(screenCanvasFocused(target)).toBe(false);
  documentWith({ visibility: "hidden" }); expect(screenCanvasFocused(target)).toBe(false);
});

it("a phone two-finger scroll reaches the Host as one move, then wheels fixed at the gesture start", async () => {
  let active = true;
  const { f, viewer } = await controllingViewer(() => active);
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  // Wired exactly as RemoteScreenPanel: wheels coalesce in the viewer, the rest go through input().
  const touch = new ScreenTouch({ width: 400, height: 225, imageWidth: 1280, imageHeight: 720 },
    event => { if (event.kind === "wheel") viewer.wheel(event); else viewer.input(event); }, () => {});
  touch.setControl(viewer.state.controlling && viewer.state.fresh);
  const sent = () => f.posted.filter(message => message.type === "input").map(message => message.event as { kind: string; x: number; y: number; dy?: number });
  const before = sent().length;
  touch.down(1, { x: 180, y: 160 }, 0); touch.down(2, { x: 220, y: 160 }, 0);
  // Fingers travel 150 CSS px up; the old wheel position would have followed them to y≈0.
  for (let n = 1; n <= 15; n++) { touch.move(1, { x: 180, y: 160 - 10 * n }); touch.move(2, { x: 220, y: 160 - 10 * n }); touch.flush(); if (n % 5 === 0) await sleep(45); }
  touch.up(1); touch.up(2); await sleep(60);
  const events = sent().slice(before), origin = { x: .5, y: 160 / 225 };
  expect(events[0]).toEqual({ kind: "move", ...origin });
  expect(events.length).toBeGreaterThan(1);
  expect(events.slice(1).every(event => event.kind === "wheel" && event.x === origin.x && event.y === origin.y)).toBe(true);
  expect(events.slice(1).reduce((sum, event) => sum + (event.dy ?? 0), 0)).toBe(150);
  // Losing effective input mid-gesture sends nothing more, exactly as before.
  active = false; const stopped = sent().length;
  touch.down(1, { x: 180, y: 160 }, 0); touch.down(2, { x: 220, y: 160 }, 0);
  for (let n = 1; n <= 5; n++) { touch.move(1, { x: 180, y: 160 - 10 * n }); touch.move(2, { x: 220, y: 160 - 10 * n }); touch.flush(); }
  touch.up(1); touch.up(2); await sleep(60);
  expect(sent().length).toBe(stopped);
});

it("a viewer opened with a capacity takes that many frames before their receipts and says how long it held each; without one it stays at three", async () => {
  const outputs: ((frame: unknown) => void)[] = [];
  class Decoder { state = "unconfigured"; constructor(init: { output: (frame: unknown) => void }) { outputs.push(init.output); } configure() { this.state = "configured"; } decode() {} close() { this.state = "closed"; } }
  vi.stubGlobal("VideoDecoder", Decoder);
  const repaints: (() => void)[] = []; vi.stubGlobal("requestAnimationFrame", (run: () => void) => { repaints.push(run); return repaints.length; });
  let now = 1000; vi.spyOn(performance, "now").mockImplementation(() => now);
  const surface = () => ({ width: 0, height: 0, focus() {}, getContext: () => ({ drawImage() {} }) }) as unknown as HTMLCanvasElement;
  const open = async (flight?: number) => {
    const f = fakeTransport(), states: ViewerState[] = [];
    const viewer = new RemoteScreenViewer(join, surface(), state => states.push(state), { transport: f.transport, inputActive: () => true, ...(flight ? { flight } : {}) });
    await viewer.open(network); f.attach(); f.deliver(viewing); f.deliver(stream(1));
    return { f, viewer, states };
  };
  const decoded = (sequence: number) => { outputs.at(-1)!({ timestamp: sequence, close() {} }); repaints.splice(0).forEach(run => run()); };
  const acks = (f: ReturnType<typeof fakeTransport>) => f.posted.filter(message => message.type === "ack");

  // Eight named: six frames wait undecoded without a failure, and each receipt carries the time the frame spent here.
  const wide = await open(8);
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));   // a refusal lands asynchronously
  for (let sequence = 1; sequence <= 6; sequence++) wide.f.deliver(frame(1, sequence));
  await settle(); expect(wide.viewer.state.state).not.toBe("closed");
  now = 1012; decoded(1); now = 1031.4; decoded(2);
  expect(acks(wide.f)).toEqual([{ type: "ack", frameSequence: 1, heldMs: 12, ...stamp }, { type: "ack", frameSequence: 2, heldMs: 31, ...stamp }]);
  for (let sequence = 7; sequence <= 10; sequence++) wide.f.deliver(frame(1, sequence));   // 3..10: eight held
  await settle(); expect(wide.viewer.state.state).not.toBe("closed");
  wide.f.deliver(frame(1, 11));
  await vi.waitFor(() => expect(wide.viewer.state).toMatchObject({ state: "closed", reason: "screen_decoder_congested" }));
  wide.viewer.dispose();

  // A capacity outside the range is brought inside it; a held time is never reported above two seconds.
  const most = await open(400);
  for (let sequence = 1; sequence <= 16; sequence++) most.f.deliver(frame(1, sequence));
  await settle(); expect(most.viewer.state.state).not.toBe("closed");
  now += 9000; decoded(1);
  expect(acks(most.f)).toEqual([{ type: "ack", frameSequence: 1, heldMs: 2000, ...stamp }]);
  most.f.deliver(frame(1, 17)); most.f.deliver(frame(1, 18));
  await vi.waitFor(() => expect(most.viewer.state).toMatchObject({ state: "closed", reason: "screen_decoder_congested" }));
  most.viewer.dispose();

  // None named: three, and the receipt it always sent.
  const plain = await open();
  for (let sequence = 1; sequence <= 3; sequence++) plain.f.deliver(frame(1, sequence));
  decoded(1);
  expect(acks(plain.f)).toEqual([{ type: "ack", frameSequence: 1, ...stamp }]);
  plain.f.deliver(frame(1, 4)); plain.f.deliver(frame(1, 5));
  await vi.waitFor(() => expect(plain.viewer.state).toMatchObject({ state: "closed", reason: "screen_decoder_congested" }));
  plain.viewer.dispose();
});

it("during a stale picture only releases of keys or buttons actually pressed under the current lease bypass freshness", async () => {
  let now = 10_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const f = fakeTransport(), states: ViewerState[] = [];
  const serverNow = Date.now();
  const timedJoin: ScreenJoin = { ...join, serverTime: serverNow };
  const viewer = new RemoteScreenViewer(timedJoin, canvas(), state => states.push(state), { transport: f.transport, inputActive: () => true });
  await viewer.open(network); f.attach();
  f.deliver({ ...viewing, serverTime: serverNow });
  f.deliver(stream(1));
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 1, frameSequence: 1, expiresAt: serverNow + 2000 });
  viewer.control();
  f.deliver(stream(2));
  f.deliver({ type: "frame-ready", ...stamp, streamGeneration: 2, frameSequence: 2, expiresAt: serverNow + 2000 });
  f.deliver({ type: "state", session: { ...session, state: "controlling" }, serverTime: serverNow, streamGeneration: 2, lease });

  // Press ShiftLeft while fresh -> recorded as held under this lease.
  expect(viewer.input({ kind: "key", code: "ShiftLeft", down: true })).toBe(true);
  // Advance past picture freshness (2050 ms > 2000 ms) while still inside the 400 ms pause grace.
  now += 2050;
  const sentBefore = f.posted.length;
  // Unheld key/button down+up are both blocked locally (never send an unmatched stale up).
  expect(viewer.input({ kind: "key", code: "KeyX", down: true })).toBe(false);
  expect(viewer.input({ kind: "key", code: "KeyX", down: false })).toBe(false);
  expect(viewer.input({ kind: "button", x: 0.5, y: 0.5, button: 0, down: true, clicks: 1 })).toBe(false);
  expect(viewer.input({ kind: "button", x: 0.5, y: 0.5, button: 0, down: false, clicks: 1 })).toBe(false);
  expect(f.posted).toHaveLength(sentBefore);
  // Previously held ShiftLeft release still passes once, then a duplicate up is blocked.
  expect(viewer.input({ kind: "key", code: "ShiftLeft", down: false })).toBe(true);
  expect(f.posted.at(-1)).toMatchObject({ type: "input", event: { kind: "key", code: "ShiftLeft", down: false } });
  expect(viewer.input({ kind: "key", code: "ShiftLeft", down: false })).toBe(false);
  viewer.dispose();
});
