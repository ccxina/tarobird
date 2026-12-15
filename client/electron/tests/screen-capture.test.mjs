import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createCaptureCore, CAPTURE_CREDITS, CAPTURE_KEEPALIVE_MS } from '../screen-capture-core.mjs';
import { ScreenRtcSender } from '../screen-rtc-sender.mjs';
import { SCREEN_RTC_SEQUENCE_START, screenRtcFrameSchema } from '../../../src/client-protocol/screen-rtc.ts';
import { SCREEN_RTC_HD_PROBE_MS } from '../../../src/client-protocol/screen-rtc-browser.ts';
import { ScreenCaptureHost, CAPTURE_PORT_CHANNEL, captureAsset } from '../screen-capture-host.mjs';
import { readScreenFrame, writeScreenFrame } from '../../../src/client-protocol/screen-wire.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

/** Fake browser APIs: encoders record encodes; tests emit their output. */
function browser({ configGate, rtcEnv, claimSurface } = {}) {
  const sent = [], encoders = [], frames = [], timers = [];
  let clock = 1_800_000_000_000, perf = 0, pushFrame;
  class Encoder {
    static async isConfigSupported(config) { if (configGate) await configGate.promise; return { supported: config.bitrateMode === 'quantizer' }; }
    constructor({ output, error }) { this.output = output; this.error = error; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.encodes = []; encoders.push(this); }
    configure(config) { this.config = config; this.state = 'configured'; }
    encode(frame, options) { this.encodes.push({ frame: frame.id, timestamp: frame.timestamp, options }); }
    close() { this.state = 'closed'; }
    /** Outputs the oldest not-yet-output encode (real encoders keep the input timestamp). */
    emit(type = 'delta') { const input = this.encodes[this.emitted = (this.emitted ?? 0) + 1, this.emitted - 1]; this.output({ type, timestamp: input?.timestamp, byteLength: 3, copyTo: target => target.set([1, 2, 3]) }); }
  }
  const frame = (id = frames.length + 1) => { const f = { id, displayWidth: 1280, displayHeight: 720, timestamp: id, closed: false, close() { this.closed = true; } }; frames.push(f); return f; };
  const track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ cursor: 'always', width: 1280, height: 720 }), addEventListener() {} };
  class Processor {
    constructor() {
      this.readable = { getReader: () => ({ read: () => new Promise(resolve => { pushFrame = value => resolve(value === undefined ? { done: true } : { value, done: false }); }), cancel() {} }) };
    }
  }
  const core = createCaptureCore({ send: m => sent.push(m), claimSurface, getDisplayMedia: async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
    VideoEncoder: Encoder, VideoFrame: class { constructor() { this.close = () => {}; } }, OffscreenCanvas: class { getContext() { return { drawImage() {} }; } },
    MediaStreamTrackProcessor: Processor, writeScreenFrame, now: () => Math.round(clock), perf: () => perf, ...(rtcEnv ? { rtcEnv } : {}),
    timers: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {} } });
  return { core, sent, encoders, frames, track, frame, push: value => { const p = pushFrame; pushFrame = undefined; p?.(value); },
    advance: ms => { perf += ms; clock += ms; }, timers };
}
const start = (b, extra = {}) => b.core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['h264'], encode: { width: 1280, height: 720 }, fps: 15, ...extra });
const frames = b => b.sent.filter(m => m.type === 'frame');

test('first frame of a generation is a key frame carrying the target capture time; header round-trips', async () => {
  const b = browser(); await start(b); await tick();
  assert.equal(b.sent.find(m => m.type === 'stream').stream.codecString, 'avc1.640028');
  assert.equal(b.encoders[0].config.bitrateMode, 'quantizer');
  b.push(b.frame()); await tick();
  assert.deepEqual(b.encoders[0].encodes[0].options, { keyFrame: true, avc: { quantizer: 28 } });
  b.encoders[0].emit('key');
  const header = readScreenFrame(frames(b)[0].bytes);
  assert.deepEqual([header.key, header.sequence, header.streamGeneration, header.captureMs], [true, 1, 1, 1_800_000_000_000]);
});

test('reset retires queued output of the old generation; the next generation starts with its own key frame', async () => {
  const b = browser(); await start(b); await tick();
  b.push(b.frame()); await tick();                       // seq 1 queued in encoder gen 1, no output yet
  await b.core.handle({ type: 'reset', sessionId: 's1', streamGeneration: 2, geometryRevision: 1 });
  b.encoders[0].emit('delta');                           // late output of the retired encoder
  assert.equal(frames(b).length, 0, 'old generation output must be discarded');
  b.advance(100); b.push(b.frame()); await tick();
  assert.equal(b.encoders[1].encodes[0].options.keyFrame, true);
  b.encoders[1].emit('key');
  const header = readScreenFrame(frames(b)[0].bytes);
  assert.deepEqual([header.streamGeneration, header.sequence, header.key], [2, 2, true]);
  await assert.doesNotReject(b.core.handle({ type: 'reset', sessionId: 's1', streamGeneration: 2, geometryRevision: 1 }));
  assert.equal(b.sent.at(-1).type, 'ended', 'a non-increasing generation is refused');
});

test('credits bound outstanding frames at 3; the newest frame waits (older ones dropped before encode)', async () => {
  const b = browser(); await start(b); await tick();
  for (let i = 0; i < 6; i++) { b.advance(100); b.push(b.frame()); await tick(); }
  assert.equal(b.encoders[0].encodes.length, CAPTURE_CREDITS);
  assert.ok(b.frames.slice(3, 5).every(f => f.closed), 'superseded frames are closed without encoding');
  await b.core.handle({ type: 'credit', sessionId: 's1', frameSequence: 2, streamGeneration: 1 });
  assert.equal(b.encoders[0].encodes.length, 4);
  assert.equal(b.encoders[0].encodes[3].frame, 6, 'the latest captured frame is encoded next');
  await b.core.handle({ type: 'credit', sessionId: 's1', frameSequence: 3, streamGeneration: 9 });
  assert.equal(b.encoders[0].encodes.length, 4, 'cross-generation credit is ignored');
});

// The viewer's native packet bound (HubScreenSession BINARY_WINDOW/BINARY_RETAINED, page
// transport) relies on this: the window is per generation, and a reset starts a fresh one
// without any credit for packets of the old generation still on their way to the viewer.
test('a reset grants the next generation a full credit window while the old one is unacknowledged', async () => {
  const b = browser(); await start(b); await tick();
  for (let i = 0; i < CAPTURE_CREDITS; i++) { b.advance(100); b.push(b.frame()); await tick(); b.encoders[0].emit(i ? 'delta' : 'key'); }
  await b.core.handle({ type: 'reset', sessionId: 's1', streamGeneration: 2, geometryRevision: 1 });
  for (let i = 0; i < CAPTURE_CREDITS + 1; i++) { b.advance(100); b.push(b.frame()); await tick(); if (b.encoders[1].encodes.length > i) b.encoders[1].emit(i ? 'delta' : 'key'); }
  assert.deepEqual(frames(b).map(f => readScreenFrame(f.bytes).streamGeneration), [1, 1, 1, 2, 2, 2], 'no credit returned between any of the six');
  assert.equal(b.encoders[1].encodes.length, CAPTURE_CREDITS, 'the new generation is still bounded at its own window');
});

test('pause drops the held raw frame; resume never encodes a frame captured before the pause', async () => {
  const b = browser(); await start(b); await tick();
  for (let i = 0; i < 4; i++) { b.advance(100); b.push(b.frame()); await tick(); }
  const held = b.frames[3];
  await b.core.handle({ type: 'pause', sessionId: 's1', paused: true, streamGeneration: 1 });
  assert.equal(held.closed, true);
  await b.core.handle({ type: 'pause', sessionId: 's1', paused: false, streamGeneration: 2 });
  assert.equal(b.encoders[1].encodes.length, 0, 'nothing old is reused');
  b.advance(100); b.push(b.frame()); await tick();
  assert.deepEqual([b.encoders[1].encodes[0].frame, b.encoders[1].encodes[0].options.keyFrame], [5, true]);
});

test('stop while a start awaits encoder configuration leaves no encoder, stream or track behind', async () => {
  const gate = deferred(), b = browser({ configGate: gate });
  const running = start(b); await tick();
  const stopped = b.core.handle({ type: 'stop', sessionId: 's1' }); // applied synchronously
  assert.equal(b.core.sessions.size, 0);
  gate.resolve(); await Promise.all([running, stopped]); await tick();
  assert.equal(b.encoders.length, 0);
  assert.equal(b.sent.some(m => m.type === 'stream' || m.type === 'started'), false);
  assert.equal(b.track.stopped, true);
  assert.equal(b.core.sessions.size, 0);
});

test('stop that arrives before its start runs cancels that start', async () => {
  const b = browser();
  const first = start(b); const stopped = b.core.handle({ type: 'stop', sessionId: 's1' });
  await Promise.all([first, stopped]); await tick();
  assert.equal(b.core.sessions.size, 0);
  assert.equal(b.encoders.filter(e => e.state === 'configured').length, 0);
});

for (const outcome of ['recovers', 'unsupported', 'closed', 'closed during retry']) {
  test(`HD UDP sender ${outcome} without starting an unconfirmed peer`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = deferred(), second = deferred();
    let probes = 0;
    const encodingInfo = t.mock.fn(() => ++probes === 1 ? first.promise : second.promise);
    const capabilities = Object.getOwnPropertyDescriptor(navigator, 'mediaCapabilities');
    Object.defineProperty(navigator, 'mediaCapabilities', { configurable: true, value: { encodingInfo } });
    t.after(() => {
      if (capabilities) Object.defineProperty(navigator, 'mediaCapabilities', capabilities);
      else delete navigator.mediaCapabilities;
    });
    const reachedPeer = new Error('fixture reached peer creation');
    const sender = new ScreenRtcSender({
      command: { mode: 'lan' }, encode: { width: 2560, height: 1440 }, profile: { quality: 'qhd', h264Only: true, fps: 60, bitrate: 5_000_000 },
      OffscreenCanvas: class { getContext() {} },
      rtcEnv: { RTCPeerConnection: class { constructor() { throw reachedPeer; } } },
    });
    const opened = sender.open();
    const result = opened.catch(error => error);
    if (outcome === 'unsupported') {
      first.resolve({ supported: false });
      await tick();
      second.resolve({ supported: false });
    } else if (outcome === 'closed') sender.close();
    else {
      t.mock.timers.tick(SCREEN_RTC_HD_PROBE_MS);
      await tick();
      assert.equal(encodingInfo.mock.callCount(), 2);
      if (outcome === 'closed during retry') sender.close();
      second.resolve({ supported: true });
    }
    const actual = await result;
    if (outcome === 'recovers') assert.equal(actual, reachedPeer);
    else assert.notEqual(actual, reachedPeer);
    first.resolve({ supported: true });
    await tick();
    assert.equal(encodingInfo.mock.callCount(), outcome === 'closed' ? 1 : 2);
    assert.deepEqual(encodingInfo.mock.calls[0].arguments[0].video, {
      contentType: 'video/H264; profile-level-id=640033', width: 2560, height: 1440, bitrate: 16_000_000, framerate: 60,
    });
    if (outcome === 'unsupported') {
      assert.deepEqual(encodingInfo.mock.calls[1].arguments[0].video, {
        contentType: 'video/VP8', width: 2560, height: 1440, bitrate: 16_000_000, framerate: 30,
      });
    }
    sender.close();
  });
}

// ---------------- capture host (main) ----------------
function electronFake() {
  const handlers = {}, windows = [];
  const ses = { webRequest: { onBeforeRequest: fn => { handlers.request = fn; } }, protocol: { isProtocolHandled: async () => false, handle: (s, fn) => { handlers.asset = fn; }, unhandle() {} },
    setPermissionCheckHandler: fn => { handlers.check = fn; }, setPermissionRequestHandler: fn => { handlers.permission = fn; }, setDevicePermissionHandler: fn => { handlers.device = fn; },
    setDisplayMediaRequestHandler: (fn, options) => { handlers.display = fn; handlers.displayOptions = options; }, on() {}, removeListener() {} };
  class Port extends EventEmitter { postMessage(data) { this.peer.emit('message', { data: structuredClone(data) }); } start() {} close() {} }
  class BrowserWindow {
    constructor(options) { this.options = options; windows.push(this); const contents = new EventEmitter();
      Object.assign(contents, { mainFrame: { processId: 7, routingId: 9 }, setWindowOpenHandler() {}, postMessage: (channel, _m, [port]) => { this.channel = channel; this.page = port; port.on('message', ({ data }) => this.onPage?.(data)); port.postMessage({ type: 'ready' }); } });
      this.webContents = contents; this.destroyed = false; }
    async loadURL(url) { this.url = url; }
    isDestroyed() { return this.destroyed; } destroy() { this.destroyed = true; }
  }
  class MessageChannelMain { constructor() { this.port1 = new Port(); this.port2 = new Port(); this.port1.peer = this.port2; this.port2.peer = this.port1; } }
  return { electron: { BrowserWindow, MessageChannelMain, session: { fromPartition: () => ses } }, handlers, windows };
}

test('host answers each getDisplayMedia with its own bound source: a second start waits for the first to be started', async () => {
  const fake = electronFake(), messages = [], resolved = [];
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage: m => messages.push(m), onGone() {},
    resolveSource: async display => { resolved.push(display.id); return { id: `source-${display.id}` }; } });
  const one = host.start({ sessionId: 'a', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  const two = host.start({ sessionId: 'b', display: { id: 'B', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 20));
  const window = fake.windows[0];
  assert.equal(window.channel, CAPTURE_PORT_CHANNEL);
  assert.equal(window.options.webPreferences.sandbox, true); assert.equal(window.options.show, false); assert.equal(fake.handlers.displayOptions.useSystemPicker, false);
  assert.deepEqual(resolved, ['A'], 'second source is not resolved before the first start completes');
  const answer = () => new Promise(resolve => fake.handlers.display({ frame: { processId: 7, routingId: 9 }, audioRequested: false }, resolve));
  assert.deepEqual(await answer(), { video: { id: 'source-A' } });
  assert.deepEqual(await answer(), {}, 'a second request before `started` gets nothing');
  window.page.postMessage({ type: 'started', sessionId: 'a' }); await one;
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(resolved, ['A', 'B']);
  assert.deepEqual(await answer(), { video: { id: 'source-B' } });
  window.page.postMessage({ type: 'started', sessionId: 'b' }); await two;
  assert.deepEqual(await new Promise(resolve => fake.handlers.display({ frame: { processId: 1, routingId: 1 }, audioRequested: false }, resolve)), {}, 'other frames never get a source');
  host.close();
});

test('capture session blocks network and serves only the two capture files with CSP', async () => {
  const fake = electronFake();
  const host = new ScreenCaptureHost({ electron: fake.electron, root: fileURLToPath(new URL('.', import.meta.url)), preload: '/p.cjs', onMessage() {}, onGone() {}, resolveSource: async () => ({}) });
  const run = host.start({ sessionId: 'a', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 20));
  const verdict = url => new Promise(resolve => fake.handlers.request({ url }, resolve));
  assert.deepEqual(await verdict('https://example.com/'), { cancel: true });
  assert.deepEqual(await verdict('ws://127.0.0.1:1/'), { cancel: true });
  assert.deepEqual(await verdict('tarobot-screen://capture/capture.js'), { cancel: false });
  assert.equal(fake.handlers.device(), false);
  assert.equal(fake.handlers.check(fake.windows[0].webContents, 'media', '', { requestingUrl: 'tarobot-screen://capture/capture.html', mediaTypes: ['video'] }), true);
  assert.equal(fake.handlers.check(fake.windows[0].webContents, 'media', '', { requestingUrl: 'tarobot-screen://capture/capture.html', mediaTypes: ['audio'] }), false);
  assert.equal(fake.handlers.check(fake.windows[0].webContents, 'notifications', '', { requestingUrl: 'tarobot-screen://capture/capture.html' }), false);
  assert.equal(fake.handlers.check({}, 'media', '', { requestingUrl: 'tarobot-screen://capture/capture.html' }), false);
  const serve = captureAsset(fileURLToPath(new URL('.', import.meta.url)));
  assert.equal((await serve({ url: 'tarobot-screen://capture/../package.json' })).status, 404);
  assert.equal((await serve({ url: 'tarobot-screen://capture/other.js' })).status, 404);
  assert.equal((await serve({ url: 'tarobot-screen://evil/capture.html' })).status, 404);
  fake.windows[0].page.postMessage({ type: 'ended', sessionId: 'a', reason: 'screen_capture_failed' });
  await assert.rejects(run, /screen_capture_failed/);
  host.close();
});

// ---------------- sharing indicator ----------------
test('indicator: one inactive, click-through, capturable badge per shared display; removed when sharing ends', async () => {
  const { ScreenIndicator } = await import('../screen-indicator.mjs');
  const windows = [], loads = [];
  class BrowserWindow {
    constructor(options) { this.options = options; this.calls = []; this.destroyed = false; windows.push(this);
      this.webContents = { setWindowOpenHandler() {}, on() {} }; }
    setIgnoreMouseEvents(v) { this.calls.push(['ignoreMouse', v]); } setAlwaysOnTop(...v) { this.calls.push(['top', ...v]); }
    setVisibleOnAllWorkspaces(v) { this.calls.push(['workspaces', v]); } once(name, fn) { if (name === 'ready-to-show') this.ready = fn; }
    showInactive() { this.calls.push(['showInactive']); } setBounds(b) { this.calls.push(['bounds', b]); }
    loadURL(url) { loads.push(url); return Promise.resolve(); } isDestroyed() { return this.destroyed; } destroy() { this.destroyed = true; }
  }
  const ses = { webRequest: { onBeforeRequest() {} }, protocol: { handle() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  const electron = { BrowserWindow, app: { getLocale: () => 'zh-CN' }, session: { fromPartition: () => ses },
    screen: { getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 25, width: 1512, height: 957 } }, { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1080 } }] } };
  const indicator = new ScreenIndicator({ electron, root: '/x' });
  indicator.update([{ nativeId: '1', deviceName: 'Windows <b>PC</b>', controlling: true }, { nativeId: '2', deviceName: 'MacBook', controlling: false }]);
  assert.equal(windows.length, 2);
  for (const window of windows) {
    assert.equal(window.options.focusable, false); assert.equal(window.options.type, 'panel'); assert.equal(window.options.show, false);
    assert.equal(window.options.webPreferences.sandbox, true);
    assert.deepEqual(window.calls.find(c => c[0] === 'ignoreMouse'), ['ignoreMouse', true]);
    window.ready(); assert.ok(window.calls.some(c => c[0] === 'showInactive'));
  }
  assert.equal(windows[1].options.x, -1920 + 1920 - 330 - 12, 'placed on its own (negative-origin) display');
  const hash = new URLSearchParams(new URL(loads[0]).hash.slice(1));
  assert.deepEqual([hash.get('names'), hash.get('control'), hash.get('lang')], ['Windows <b>PC</b>', '1', 'zh']);
  indicator.update([{ nativeId: '2', deviceName: 'MacBook', controlling: false }]);
  assert.equal(windows[0].destroyed, true); assert.equal(windows[1].destroyed, false);
  indicator.update([]);
  assert.equal(windows[1].destroyed, true);
});

test('host: stop or close while a start is queued, opening or resolving cancels it promptly with no start sent and no renderer left', async () => {
  for (const phase of ['resolving', 'queued', 'closed']) {
    const fake = electronFake(), sent = [];
    let releaseSource;
    const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {},
      resolveSource: display => display.id === 'A' ? new Promise(resolve => { releaseSource = () => resolve({ id: 'source-A' }); }) : Promise.resolve({ id: 'source-B' }) });
    const first = host.start({ sessionId: 'a', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
    const second = host.start({ sessionId: 'b', display: { id: 'B', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
    await new Promise(r => setTimeout(r, 20));
    fake.windows[0].onPage = data => sent.push(data);
    const started = Date.now();
    if (phase === 'resolving') host.stop('a');
    else if (phase === 'queued') host.stop('b');
    else host.close();
    if (phase !== 'queued') await assert.rejects(first, /screen_capture_cancelled/);
    if (phase !== 'resolving') await assert.rejects(second, /screen_capture_cancelled/);
    assert.ok(Date.now() - started < 200, `${phase}: cancellation settles promptly`);
    releaseSource(); await new Promise(r => setTimeout(r, 20));
    if (phase === 'queued') {
      assert.deepEqual(sent.map(m => [m.type, m.sessionId]), [['start', 'a']], 'the cancelled queued start never reaches the page');
      fake.windows[0].page.postMessage({ type: 'started', sessionId: 'a' }); await first;
    } else assert.deepEqual(sent.filter(m => m.type === 'start' && m.sessionId === 'a'), [], `${phase}: no start after stop`);
    if (phase === 'resolving') { await new Promise(r => setTimeout(r, 20)); assert.deepEqual(sent.map(m => m.sessionId), ['b'], 'the next queued start proceeds'); }
    if (phase === 'closed') assert.equal(fake.windows[0].destroyed, true);
    host.close();
    if (phase === 'resolving') await assert.rejects(second, /screen_capture_cancelled/, 'close also cancels a start awaiting the page');
  }
});

test('core: a synchronous encode failure ends the whole session instead of escaping the pump', async () => {
  const b = browser(); await start(b); await tick();
  b.encoders[0].encode = () => { throw new Error('encode_boom'); };
  b.push(b.frame()); await tick();
  assert.equal(b.core.sessions.size, 0);
  assert.equal(b.sent.at(-1).type, 'ended'); assert.equal(b.sent.at(-1).reason, 'screen_capture_failed');
  assert.equal(b.track.stopped, true);
});

/** Drives the fake clock and fires the pacing timers that fall due (the fake
 * clearTimeout is a no-op; a stale timer only re-runs an idempotent pump). */
function scheduler(b) {
  let at = 0;
  const stamp = () => { for (const timer of b.timers) if (timer.at === undefined) timer.at = at + timer.ms; };
  const to = target => {
    for (;;) {
      stamp();
      const next = b.timers.filter(timer => !timer.fired && timer.at <= target).sort((x, y) => x.at - y.at)[0];
      if (!next) break;
      if (next.at > at) { b.advance(next.at - at); at = next.at; }
      next.fired = true; next.fn();
    }
    if (target > at) { b.advance(target - at); at = target; }
    stamp();
  };
  /** Delivers one source frame at `time`, then answers every encode (output + viewer ACK). */
  const deliver = async time => {
    to(time); b.push(b.frame()); await tick();
    const encoder = b.encoders[0];
    while ((encoder.emitted ?? 0) < encoder.encodes.length) encoder.emit((encoder.emitted ?? 0) === 0 ? 'key' : 'delta');
    const session = b.core.sessions.get('s1');
    assert.ok(session, `session ended at ${time}: ${JSON.stringify(b.sent.filter(m => m.type === 'ended'))}`);
    await b.core.handle({ type: 'credit', sessionId: 's1', frameSequence: session.sequence, streamGeneration: 1 });
  };
  return { to, deliver, encodes: () => b.encoders[0].encodes.length };
}

test('cadence: the named rate is used up to 120, an unnamed rate is the legacy 15 and nothing runs above 120', async () => {
  for (const [fps, effective] of [[120, 120], [60, 60], [30, 30], [undefined, 15], [240, 120], [15, 15]]) {
    const b = browser(); await start(b, { fps }); await tick();
    assert.equal(b.core.sessions.get('s1').interval, 1000 / effective, `fps ${fps}`);
    assert.equal(b.encoders[0].config.framerate, effective);
  }
});

test('cadence: a source with jitter around 30 fps is encoded at 30, not held for a timer on every early frame', async () => {
  const b = browser(); await start(b, { fps: 30 }); await tick();
  const run = scheduler(b), interval = 1000 / 30;
  // One second of frames, alternately 3 ms early and 3 ms late against the nominal grid.
  for (let i = 0; i <= 30; i++) await run.deliver(Math.max(0, i * interval + (i % 2 ? -3 : 3)));
  assert.equal(run.encodes(), 31, 'every frame of the 31 grid points within one second is encoded');
  assert.equal(b.timers.length, 0, 'frames inside the tolerance are encoded on arrival, with no pacing timer at all');
  assert.equal(b.frames.filter(frame => !frame.closed).length, 0, 'no source frame is left open');
});

test('cadence: a late pacing timer delays that frame only; the schedule does not slide', async () => {
  const b = browser(); await start(b, { fps: 30 }); await tick();
  const run = scheduler(b), interval = 1000 / 30;
  await run.deliver(0);                                   // slot 0; next slot at 33.3
  run.to(20); b.push(b.frame()); await tick();            // 13 ms early: held for its slot
  assert.equal(run.encodes(), 1);
  b.advance(20); b.timers.at(-1).fn();                    // the timer fires 6.7 ms late, at 40
  assert.equal(run.encodes(), 2);
  b.encoders[0].emit('delta'); await b.core.handle({ type: 'credit', sessionId: 's1', frameSequence: 2, streamGeneration: 1 });
  // The following slot is still 66.7, not 40 + 33.3: a frame at 62 is inside the tolerance.
  b.advance(22); b.push(b.frame()); await tick();
  assert.equal(run.encodes(), 3, 'the late timer is not carried into the next frame');
  assert.ok(Math.abs(b.core.sessions.get('s1').dueAt - 3 * interval) < 1e-6);
});

test('cadence: a source faster than the profile never exceeds it, and idle time is not made up with a burst', async () => {
  const b = browser(); await start(b, { fps: 30 }); await tick();
  const run = scheduler(b);
  for (let time = 0; time <= 1000; time += 1000 / 120) await run.deliver(time);   // 120 fps source for one second
  assert.ok(run.encodes() >= 30 && run.encodes() <= 31, `encoded ${run.encodes()} of 121 offered`);
  const before = run.encodes();
  // Two idle seconds, then three frames 5 ms apart: one goes at once, the others wait for their slots.
  await run.deliver(3000); await run.deliver(3005); await run.deliver(3010);
  assert.equal(run.encodes(), before + 1, 'no burst after idle');
  await run.deliver(3000 + 1000 / 30);
  assert.equal(run.encodes(), before + 2);
});

test('core: a raw frame that waited too long for a credit is dropped, never encoded stale', async () => {
  const b = browser(); await start(b); await tick();
  for (let i = 0; i < 4; i++) { b.advance(100); b.push(b.frame()); await tick(); }   // 3 credits used, frame 4 held
  b.advance(1600);
  await b.core.handle({ type: 'credit', sessionId: 's1', frameSequence: 3, streamGeneration: 1 });
  assert.equal(b.encoders[0].encodes.length, 3, 'the stale held frame is not encoded');
  assert.equal(b.frames[3].closed, true);
});

test('core: shrinks flight window under high delivery latency to prevent TCP bufferbloat and recovers on fast ACKs', async () => {
  const b = browser(); await start(b, { fps: 30 }); await tick();
  // Frame 1 (key) sent at t=0, ACKed after 800 ms -> deliveryMs enters congested zone (cap = 2).
  b.push(b.frame()); await tick();
  b.encoders[0].emit('key');
  b.advance(800);
  await b.core.handle({ type: 'credit', sessionId: 's1', frameSequence: 1, streamGeneration: 1 });
  // Feed 3 rapid frames: congested flight cap (2) holds the 3rd instead of queuing 3 deep.
  for (let i = 0; i < 3; i++) { b.advance(40); b.push(b.frame()); await tick(); if (b.encoders[0].encodes.length > i + 1) b.encoders[0].emit('delta'); }
  assert.ok(b.core.sessions.get('s1').outstanding.size <= 2, 'flight shrinks to at most 2 under 800 ms delivery');
  // Recover with fast 30 ms ACKs -> flight returns to normal 3-frame window.
  for (let seq = 2; seq <= 12; seq++) {
    b.advance(30);
    const s = b.core.sessions.get('s1');
    for (const k of [...s.outstanding.keys()]) await b.core.handle({ type: 'credit', sessionId: 's1', frameSequence: k, streamGeneration: 1 });
    b.advance(40); b.push(b.frame()); await tick();
    if (b.encoders[0].encodes.length > b.sent.filter(m => m.type === 'frame').length) b.encoders[0].emit('delta');
  }
  const s = b.core.sessions.get('s1');
  for (const k of [...s.outstanding.keys()]) await b.core.handle({ type: 'credit', sessionId: 's1', frameSequence: k, streamGeneration: 1 });
  for (let i = 0; i < 3; i++) { b.advance(40); b.push(b.frame()); await tick(); }
  assert.equal(b.core.sessions.get('s1').outstanding.size, 3, 'healthy delivery restores the 3-frame flight window');
});

test('host: stop or close while the renderer is still opening leaves no window, and never tears down a newer one', async () => {
  for (const step of ['protocol', 'load']) {
    for (const how of ['stop', 'close']) {
      const fake = electronFake(), gate = deferred();
      if (step === 'protocol') { const original = fake.electron.session.fromPartition(); original.protocol.isProtocolHandled = async () => { await gate.promise; return false; }; }
      const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, resolveSource: async () => ({ id: 'src' }) });
      if (step === 'load') {
        const Base = fake.electron.BrowserWindow;
        fake.electron.BrowserWindow = class extends Base { async loadURL(url) { await gate.promise; this.url = url; } };
      }
      const pending = host.start({ sessionId: 'a', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
      await new Promise(r => setTimeout(r, 10));
      if (how === 'stop') host.stop('a'); else host.close();
      await assert.rejects(pending, /screen_capture_cancelled/);
      gate.resolve(); await new Promise(r => setTimeout(r, 20));
      assert.equal(host.active, false, `${step}/${how}: no renderer after cancellation`);
      assert.ok(fake.windows.every(w => w.destroyed), `${step}/${how}: any created window is destroyed`);
      host.close();
    }
  }
  // A superseded open that fails late must not close the renderer of a newer open.
  const fake = electronFake(), gate = deferred(), Base = fake.electron.BrowserWindow;
  let first = true;
  fake.electron.BrowserWindow = class extends Base { async loadURL(url) { if (first) { first = false; await gate.promise; } this.url = url; } };
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, resolveSource: async () => ({ id: 'src' }) });
  const old = host.start({ sessionId: 'a', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10)); host.close(); await assert.rejects(old, /screen_capture_cancelled/);
  const fresh = host.start({ sessionId: 'b', display: { id: 'B', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10));
  gate.resolve(); await new Promise(r => setTimeout(r, 20));
  assert.equal(host.active, true, 'the newer renderer survives the old open failing');
  fake.windows.at(-1).page.postMessage({ type: 'started', sessionId: 'b' }); await fresh;
  host.close();
});

test('host: a cancelled start releases the queue at once; its late open neither unregisters the new protocol nor touches the new renderer', async () => {
  const fake = electronFake(), gate = deferred(), calls = [];
  const ses = fake.electron.session.fromPartition();
  let first = true;
  ses.protocol.isProtocolHandled = async () => { if (first) { first = false; await gate.promise; return true; } return false; };
  ses.protocol.unhandle = () => calls.push('unhandle'); const handle = ses.protocol.handle; ses.protocol.handle = (...a) => { calls.push('handle'); return handle(...a); };
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, resolveSource: async () => ({ id: 'src' }) });
  const old = host.start({ sessionId: 'old', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10)); host.stop('old'); await assert.rejects(old, /screen_capture_cancelled/);
  const fresh = host.start({ sessionId: 'fresh', display: { id: 'B', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(fake.windows.length, 1, 'the fresh start opened without waiting for the old await');
  fake.windows[0].page.postMessage({ type: 'started', sessionId: 'fresh' }); await fresh;
  gate.resolve(); await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(calls, ['handle'], 'the late old open did not unhandle the new protocol');
  assert.equal(host.active, true); assert.equal(fake.windows[0].destroyed, false);
  host.close();
});

test('host: a stop while the page has not yet reported ready settles at once, without the 10 s ready timer', async () => {
  const fake = electronFake(), Base = fake.electron.BrowserWindow;
  let quiet = true;
  fake.electron.BrowserWindow = class extends Base {
    constructor(options) { super(options); const post = this.webContents.postMessage;
      this.webContents.postMessage = (channel, message, ports) => { if (!quiet) return post(channel, message, ports); this.channel = channel; this.page = ports[0]; }; }
  };
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, resolveSource: async () => ({ id: 'src' }) });
  const old = host.start({ sessionId: 'old', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10));
  const at = Date.now(); host.stop('old'); await assert.rejects(old, /screen_capture_cancelled/);
  quiet = false;
  const fresh = host.start({ sessionId: 'fresh', display: { id: 'B', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(Date.now() - at < 500, 'no wait for the old ready timer');
  assert.equal(fake.windows[0].destroyed, true, 'the never-ready renderer is gone');
  fake.windows.at(-1).page.postMessage({ type: 'started', sessionId: 'fresh' }); await fresh;
  host.close();
});

test('host: a cancelled start whose display request is still in flight cannot take the next session\'s source', async () => {
  const fake = electronFake();
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {},
    resolveSource: async display => ({ id: `source-${display.id}` }) });
  const answer = () => new Promise(resolve => fake.handlers.display({ frame: { processId: 7, routingId: 9 }, audioRequested: false }, resolve));
  const a = host.start({ sessionId: 'a', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 20));                     // 'start' sent to the page; its request not yet handled
  const b = host.start({ sessionId: 'b', display: { id: 'B', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  host.stop('a'); await assert.rejects(a, /screen_capture_cancelled/);
  await new Promise(r => setTimeout(r, 20));                     // b has bound its own source
  assert.deepEqual(await answer(), {}, 'a\'s late request gets nothing');
  assert.deepEqual(await answer(), { video: { id: 'source-B' } }, 'b gets exactly its own source');
  fake.windows[0].page.postMessage({ type: 'started', sessionId: 'b' }); await b;
  host.close();
});

test('host: a start stopped while its source is still resolving releases the queue before that resolution returns', async () => {
  const fake = electronFake(), sent = [];
  let releaseOld;
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {},
    resolveSource: display => display.id === 'A' ? new Promise(resolve => { releaseOld = () => resolve({ id: 'source-A' }); }) : Promise.resolve({ id: 'source-B' }) });
  const other = host.start({ sessionId: 'keep', display: { id: 'K', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10));
  fake.windows[0].onPage = data => sent.push([data.type, data.sessionId]);
  fake.windows[0].page.postMessage({ type: 'started', sessionId: 'keep' }); await other;   // renderer stays open for a live session
  const old = host.start({ sessionId: 'old', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10));                                                  // old is now awaiting resolveSource
  host.stop('old'); await assert.rejects(old, /screen_capture_cancelled/);
  const fresh = host.start({ sessionId: 'fresh', display: { id: 'B', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(sent, [['start', 'fresh']], 'fresh started while the old resolution is still outstanding');
  const answer = () => new Promise(resolve => fake.handlers.display({ frame: { processId: 7, routingId: 9 }, audioRequested: false }, resolve));
  assert.deepEqual(await answer(), { video: { id: 'source-B' } });
  fake.windows[0].page.postMessage({ type: 'started', sessionId: 'fresh' }); await fresh;
  releaseOld(); await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(sent, [['start', 'fresh']], 'the abandoned resolution, when it returns, sends nothing');
  assert.deepEqual(await answer(), {}, 'and binds no source');
  assert.equal(host.active, true);
  host.close();
});

test('host: the viewer capacity on start and the held time on a receipt reach the page as given; neither is added when absent', async () => {
  const fake = electronFake(), sent = [], pause = () => new Promise(r => setTimeout(r, 10));
  let release;
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {},
    resolveSource: display => new Promise(resolve => { release = () => resolve({ id: `source-${display.id}` }); }) });
  const begin = async (id, extra) => {
    const started = host.start({ sessionId: id, display: { id, revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 }, ...extra });
    await pause(); fake.windows.at(-1).onPage = data => sent.push(data);   // the page window may be a new one after the last session ended
    release(); await pause();
    await new Promise(resolve => fake.handlers.display({ frame: { processId: 7, routingId: 9 }, audioRequested: false }, resolve));
    fake.windows.at(-1).page.postMessage({ type: 'started', sessionId: id }); await started;
  };
  await begin('A', { flight: 12 }); host.credit('A', 5, 1, 14); host.credit('A', 6, 1, 0); host.credit('A', 7, 1);
  host.stop('A'); await pause();
  await begin('B', {}); await pause();
  const starts = sent.filter(m => m.type === 'start'), credits = sent.filter(m => m.type === 'credit');
  assert.deepEqual(starts.map(m => [m.sessionId, m.flight, 'flight' in m]), [['A', 12, true], ['B', undefined, false]]);
  assert.deepEqual(credits, [{ type: 'credit', sessionId: 'A', frameSequence: 5, streamGeneration: 1, heldMs: 14 }, { type: 'credit', sessionId: 'A', frameSequence: 6, streamGeneration: 1, heldMs: 0 },
    { type: 'credit', sessionId: 'A', frameSequence: 7, streamGeneration: 1 }]);
  host.close?.();
});

test('host: cancelling a QUEUED start never lets a later start overtake the still-active earlier one', async () => {
  const fake = electronFake(), sent = [];
  let releaseA;
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {},
    resolveSource: display => display.id === 'A' ? new Promise(resolve => { releaseA = () => resolve({ id: 'source-A' }); }) : Promise.resolve({ id: `source-${display.id}` }) });
  const start = id => host.start({ sessionId: id, display: { id, revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  const a = start('A');
  await new Promise(r => setTimeout(r, 10));                    // A is active, awaiting resolveSource
  fake.windows[0].onPage = data => sent.push(data.sessionId);
  const b = start('B');
  host.stop('B'); await assert.rejects(b, /screen_capture_cancelled/);   // B was only queued
  const c = start('C');
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(sent, [], 'C waits behind the still-active A');
  releaseA(); await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(sent, ['A']);
  const answer = () => new Promise(resolve => fake.handlers.display({ frame: { processId: 7, routingId: 9 }, audioRequested: false }, resolve));
  assert.deepEqual(await answer(), { video: { id: 'source-A' } });
  fake.windows[0].page.postMessage({ type: 'started', sessionId: 'A' }); await a;
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(sent, ['A', 'C'], 'one pending source/start at a time, in order');
  assert.deepEqual(await answer(), { video: { id: 'source-C' } });
  fake.windows[0].page.postMessage({ type: 'started', sessionId: 'C' }); await c;
  host.close();
});

test('host: reopening the renderer never accumulates session listeners; close removes its own', async () => {
  const fake = electronFake();
  const ses = fake.electron.session.fromPartition();
  const emitter = new EventEmitter();
  ses.on = (name, fn) => { emitter.on(name, fn); return ses; };
  ses.removeListener = (name, fn) => { emitter.removeListener(name, fn); return ses; };
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, resolveSource: async () => ({ id: 'src' }) });
  for (let cycle = 0; cycle < 12; cycle++) {
    const run = host.start({ sessionId: `s${cycle}`, display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
    await new Promise(r => setTimeout(r, 5));
    fake.windows.at(-1).page.postMessage({ type: 'started', sessionId: `s${cycle}` }); await run;
    assert.equal(emitter.listenerCount('will-download'), 1, `cycle ${cycle}: exactly one listener while open`);
    host.stop(`s${cycle}`); await new Promise(r => setTimeout(r, 5));
    assert.equal(host.active, false);
    assert.equal(emitter.listenerCount('will-download'), 0, `cycle ${cycle}: removed with the renderer`);
  }
  // A start cancelled before its open passed the protocol check registers nothing.
  const gate = deferred(); ses.protocol.isProtocolHandled = async () => { await gate.promise; return false; };
  const cancelled = host.start({ sessionId: 'late', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 5)); host.stop('late'); await assert.rejects(cancelled, /screen_capture_cancelled/);
  gate.resolve(); await new Promise(r => setTimeout(r, 10));
  assert.equal(emitter.listenerCount('will-download'), 0);
  host.close();
});

test('host: one overall start deadline bounds a hung open/source step and lets later starts proceed', async () => {
  const fake = electronFake();
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, startTimeoutMs: 80,
    resolveSource: display => display.id === 'hang' ? new Promise(() => {}) : Promise.resolve({ id: 'ok' }) });
  const hung = host.start({ sessionId: 'a', display: { id: 'hang', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  const next = host.start({ sessionId: 'b', display: { id: 'fine', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await assert.rejects(hung, /screen_capture_timeout/);
  await new Promise(r => setTimeout(r, 20));
  fake.windows.at(-1).page.postMessage({ type: 'started', sessionId: 'b' }); await next;
  host.stop('b'); await new Promise(r => setTimeout(r, 10));
  assert.equal(host.active, false, 'renderer released after the timed-out and the finished start');
  host.close();
});

test('service+host: pause/reset that arrive while capture is still opening are applied once it has started', async t => {
  const { ScreenService } = await import('../screen-service.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises'); const os = await import('node:os'); const pathModule = await import('node:path');
  // Real Hub protocol: hide = pause(true, g+1); show = pause(false, g+1) (same generation).
  for (const [label, commands, expected, afterStart] of [
    ['still opening: hidden then shown', [{ paused: true, streamGeneration: 2 }, { paused: false, streamGeneration: 2 }], ['start:1', 'reset:2'], []],
    ['still opening: stays hidden', [{ paused: true, streamGeneration: 2 }], ['start:1', 'pause:2'], []],
    ['started: hidden then shown', [], ['start:1', 'pause:2', 'pause:2'], [{ paused: true, streamGeneration: 2 }, { paused: false, streamGeneration: 2 }]],
    ['started: a repeated resume does not restart the chain', [], ['start:1', 'pause:2', 'pause:2'], [{ paused: true, streamGeneration: 2 }, { paused: false, streamGeneration: 2 }, { paused: false, streamGeneration: 2 }]],
    ['started: a second hide/show uses the next generation', [], ['start:1', 'pause:2', 'pause:2', 'pause:3', 'pause:3'],
      [{ paused: true, streamGeneration: 2 }, { paused: false, streamGeneration: 2 }, { paused: true, streamGeneration: 3 }, { paused: false, streamGeneration: 3 }]],
  ]) {
    const fake = electronFake(), pageLog = [], gate = deferred();
    const stateDir = await mkdtemp(pathModule.join(os.tmpdir(), 'screen-reconcile-')); t.after(() => rm(stateDir, { recursive: true, force: true }));
    const sockets = [];
    class Socket extends EventEmitter { static OPEN = 1;
      constructor(url) { super(); this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.sent = []; sockets.push(this); }
      send(data, options, callback) { (typeof options === 'function' ? options : callback)?.(); this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
      open() { this.readyState = 1; this.emit('open'); } receive(v) { this.emit('message', Buffer.from(JSON.stringify(v)), false); }
      close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); } terminate() { this.close(); } }
    const display = { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1, rotation: 0, label: 'D' };
    let host;
    const service = new ScreenService({ platform: 'darwin', stateDir, WebSocketClass: Socket,
      electron: { screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [display] }), powerMonitor: new EventEmitter(), shell: {},
        systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true } },
      addon: { screenMouse() {}, screenSession: () => ({ available: true, onConsole: true, locked: false, unique: '00000000-0000-0000-0000-000000000001' }), screenDisplayUuid: () => 'display', screenReleaseAll: () => 0, screenMonitorStop() {} },
      hostControl: { ticket: async () => ({ ticket: 'T'.repeat(43), instancePort: 1 }) },
      captureHost: hooks => (host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', ...hooks, resolveSource: async () => { await gate.promise; return { id: 'src' }; } })) });
    t.after(() => service.dispose());
    await service.start();
    for (let i = 0; i < 200 && !sockets.length; i++) await new Promise(r => setTimeout(r, 5));
    const [control] = sockets; control.open(); control.receive({ type: 'registered', epoch: 'e', serverTime: Date.now() });
    const session = { id: 'screen_1', desktopId: service.desktopId, deviceId: 'v', deviceName: 'V', generation: 'g', display: service.status().desktop.displays[0], controlAllowed: true, state: 'connecting', createdAt: Date.now() };
    control.receive({ type: 'start', session, mediaTicket: 'M'.repeat(43), streamGeneration: 1, codecs: ['h264'] });
    const media = sockets.find(s => s.url.endsWith('/target-media')); media.open(); media.receive({ type: 'attached', sessionId: session.id });
    await new Promise(r => setTimeout(r, 10));
    fake.windows[0].onPage = data => pageLog.push(`${data.type}:${data.streamGeneration ?? ''}`);
    for (const c of commands) control.receive({ type: 'pause', sessionId: session.id, ...c });
    gate.resolve(); await new Promise(r => setTimeout(r, 10));
    fake.windows[0].page.postMessage({ type: 'started', sessionId: session.id }); await new Promise(r => setTimeout(r, 10));
    for (const c of afterStart) control.receive({ type: 'pause', sessionId: session.id, ...c });
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual([...pageLog], expected, label);
    host.close();
  }
});

test('host: a cancelled start whose await never returns frees its id, and a queued start recovers from its hung opening', async () => {
  // Same id retried after the first attempt timed out on a source that never resolves.
  {
    const fake = electronFake(); let calls = 0;
    const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, startTimeoutMs: 60,
      resolveSource: () => ++calls === 1 ? new Promise(() => {}) : Promise.resolve({ id: 'src' }) });
    const s = () => host.start({ sessionId: 'same', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
    await assert.rejects(s(), /screen_capture_timeout/);
    const retry = s(); await new Promise(r => setTimeout(r, 20));
    fake.windows.at(-1).page.postMessage({ type: 'started', sessionId: 'same' }); await retry;
    host.close();
  }
  // The first opening never gets past the protocol check; the queued start opens afresh.
  {
    const fake = electronFake(), ses = fake.electron.session.fromPartition(); let checks = 0;
    ses.protocol.isProtocolHandled = () => ++checks === 1 ? new Promise(() => {}) : Promise.resolve(false);
    const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, startTimeoutMs: 60, resolveSource: async () => ({ id: 'src' }) });
    const a = host.start({ sessionId: 'a', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
    const b = host.start({ sessionId: 'b', display: { id: 'B', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
    await assert.rejects(a, /screen_capture_timeout/);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(checks, 2, 'b began a fresh opening');
    fake.windows.at(-1).page.postMessage({ type: 'started', sessionId: 'b' }); await b;
    assert.equal(host.active, true);
    host.close();
  }
});

test('host: a cancelled run reaching its cleanup late never stops a newer session that reuses the id', async () => {
  const fake = electronFake();
  const host = new ScreenCaptureHost({ electron: fake.electron, root: '/x', preload: '/p.cjs', onMessage() {}, onGone() {}, resolveSource: async () => ({ id: 'src' }) });
  const keep = host.start({ sessionId: 'keep', display: { id: 'K', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10)); fake.windows[0].page.postMessage({ type: 'started', sessionId: 'keep' }); await keep;
  const sent = []; fake.windows[0].onPage = data => sent.push(`${data.type}:${data.sessionId}`);
  const first = host.start({ sessionId: 'x', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10));                // first 'x' is waiting for the page
  host.stop('x'); await assert.rejects(first, /screen_capture_cancelled/);
  const second = host.start({ sessionId: 'x', display: { id: 'A', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 2, height: 2 } });
  await new Promise(r => setTimeout(r, 10));
  fake.windows[0].page.postMessage({ type: 'started', sessionId: 'x' }); await second;
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(sent, ['start:x', 'stop:x', 'start:x'], 'exactly one stop, for the first attempt');
  host.close();
});

test('adaptive resolution: lowers resolution before coarsening QP under congestion, steps back up when calm, and aborts cleanly on stop/reset', async () => {
  const intervals = [];
  let configGate;
  const sent = [], encoders = [], framesList = [];
  let clock = 1_800_000_000_000, perf = 0, pushFrame;
  class Encoder {
    static async isConfigSupported(config) { if (configGate) await configGate.promise; return { supported: config.bitrateMode === 'quantizer' }; }
    constructor({ output, error }) { this.output = output; this.error = error; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.encodes = []; encoders.push(this); }
    configure(config) { this.config = config; this.state = 'configured'; }
    encode(frame, options) { this.encodes.push({ timestamp: frame.timestamp, options }); }
    close() { this.state = 'closed'; }
    emit(type = 'delta') { const input = this.encodes[this.emitted = (this.emitted ?? 0) + 1, this.emitted - 1]; this.output({ type, timestamp: input?.timestamp, byteLength: 100, copyTo: target => target.fill(1) }); }
  }
  const frame = (id = framesList.length + 1) => { const f = { id, displayWidth: 1920, displayHeight: 1080, timestamp: id, closed: false, close() { this.closed = true; } }; framesList.push(f); return f; };
  const track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ cursor: 'always', width: 1920, height: 1080 }), addEventListener() {} };
  class Processor {
    constructor() {
      this.readable = { getReader: () => ({ read: () => new Promise(resolve => { pushFrame = value => resolve(value === undefined ? { done: true } : { value, done: false }); }), cancel() {} }) };
    }
  }
  const core = createCaptureCore({ send: m => sent.push(m), getDisplayMedia: async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
    VideoEncoder: Encoder, VideoFrame: class { constructor(_c, o) { this.timestamp = o?.timestamp ?? 0; this.close = () => {}; } }, OffscreenCanvas: class { constructor(w, h) { this.width = w; this.height = h; } getContext() { return { drawImage() {} }; } },
    MediaStreamTrackProcessor: Processor, writeScreenFrame, now: () => Math.round(clock), perf: () => perf,
    timers: { setTimeout: () => 0, clearTimeout() {}, setInterval: fn => { intervals.push(fn); return intervals.length; }, clearInterval() {} } });

  await core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['h264'], encode: { width: 1920, height: 1080 }, fps: 60, profile: { qpBase: 28, qpMax: 40 }, adaptiveResolution: true });
  await tick();
  const adapt = intervals[0];
  const session = core.sessions.get('s1');
  assert.deepEqual(session.encode, { width: 1920, height: 1080 });

  // 1s transient spike raises QP within the soft margin (28 -> 31) without resizing.
  perf += 1000; clock += 1000;
  session.starved = 1; adapt(); await tick();
  assert.equal(session.qp, 31);
  assert.deepEqual(session.encode, { width: 1920, height: 1080 });
  assert.equal(sent.filter(m => m.type === 'stream').length, 1);

  // 2nd congested second steps DOWN resolution (1440x810) and resets QP to qpBase (28) for crisp text.
  perf += 1000; clock += 1000;
  session.starved = 1; adapt(); await tick(); await tick();
  assert.deepEqual(session.encode, { width: 1440, height: 810 });
  assert.equal(session.qp, 28);
  assert.equal(encoders[0].state, 'closed', 'old encoder retired on adaptive downscale');
  const resizedStream = sent.filter(m => m.type === 'stream').at(-1).stream;
  assert.deepEqual([resizedStream.streamGeneration, resizedStream.width, resizedStream.height], [1, 1440, 810]);

  // First frame after downscale is a keyframe at 1440x810; late old-encoder output is discarded.
  encoders[0].emit('delta');
  pushFrame(frame()); await tick();
  assert.equal(encoders.at(-1).encodes[0].options.keyFrame, true);
  assert.equal(encoders.at(-1).encodes[0].options.avc.quantizer, 28);
  encoders.at(-1).emit('key');
  const latestFrame = sent.filter(m => m.type === 'frame').at(-1);
  const header = readScreenFrame(latestFrame.bytes);
  assert.deepEqual([header.key, header.streamGeneration, header.width, header.height], [true, 1, 1440, 810]);

  // Sustained congestion walks down to the lowest rung (960x540), then uses full QP up to qpMax (40).
  for (let s = 0; s < 16; s++) { perf += 1000; clock += 1000; session.starved = 1; adapt(); await tick(); await tick(); }
  assert.deepEqual(session.encode, { width: 960, height: 540 });
  assert.equal(session.qp, 40, 'only uses coarse QP once at the lowest resolution rung');

  // Sustained calm refines QP first, then steps resolution back up to 1920x1080.
  for (let s = 0; s < 45; s++) { perf += 1000; clock += 1000; adapt(); await tick(); await tick(); }
  assert.deepEqual(session.encode, { width: 1920, height: 1080 });
  assert.equal(session.qp, 28);

  // Race-safety: stop while an async reconfigureResolution is awaiting isConfigSupported must not revive an encoder.
  perf += 2500; clock += 2500;
  session.qp = 31; session.starved = 1;
  configGate = deferred();
  adapt();
  await tick();
  const encoderCountBeforeStop = encoders.length;
  await core.handle({ type: 'stop', sessionId: 's1' });
  configGate.resolve();
  await tick(); await tick();
  assert.equal(encoders.length, encoderCountBeforeStop, 'aborted resize never creates an encoder after stop');
  assert.equal(core.sessions.size, 0);
});

test('adaptive resolution: skips unsupported ladder step to next supported rung, and falls back to full QP ramp when no lower rung is supported (#80 R2)', async () => {
  const runCase = async (supportedWidths) => {
    const intervals = [];
    const sent = [], encoders = [], probed = [];
    let clock = 1_800_000_000_000, perf = 0;
    class Encoder {
      static async isConfigSupported(config) {
        probed.push(`${config.width}x${config.height}`);
        return { supported: config.bitrateMode === 'quantizer' && supportedWidths.has(config.width) };
      }
      constructor({ output, error }) { this.output = output; this.error = error; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.encodes = []; encoders.push(this); }
      configure(config) { this.config = config; this.state = 'configured'; }
      encode(frame, options) { this.encodes.push({ timestamp: frame.timestamp, options }); }
      close() { this.state = 'closed'; }
    }
    const track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ cursor: 'always', width: 1920, height: 1080 }), addEventListener() {} };
    class Processor {
      constructor() {
        this.readable = { getReader: () => ({ read: () => new Promise(() => {}), cancel() {} }) };
      }
    }
    const core = createCaptureCore({ send: m => sent.push(m), getDisplayMedia: async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
      VideoEncoder: Encoder, VideoFrame: class { constructor(_c, o) { this.timestamp = o?.timestamp ?? 0; this.close = () => {}; } }, OffscreenCanvas: class { constructor(w, h) { this.width = w; this.height = h; } getContext() { return { drawImage() {} }; } },
      MediaStreamTrackProcessor: Processor, writeScreenFrame, now: () => Math.round(clock), perf: () => perf,
      timers: { setTimeout: () => 0, clearTimeout() {}, setInterval: fn => { intervals.push(fn); return intervals.length; }, clearInterval() {} } });

    await core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['h264'], encode: { width: 1920, height: 1080 }, fps: 60, profile: { qpBase: 28, qpMax: 40 }, adaptiveResolution: true });
    await tick();
    const adapt = intervals[0];
    const session = core.sessions.get('s1');
    for (let s = 0; s < 14; s++) {
      perf += 1000; clock += 1000;
      session.starved = 1;
      adapt();
      await tick(); await tick();
    }
    return { session, sent, encoders, probed };
  };

  // Case A: 1440x810 is unsupported, 960x540 IS supported -> skips 1440x810 cleanly, adopts 960x540, and probes 1440x810 only once (3 rates x 2 bitrateModes = 6).
  const skipped = await runCase(new Set([1920, 960]));
  assert.deepEqual(skipped.session.encode, { width: 960, height: 540 });
  const streamWidths = skipped.sent.filter(m => m.type === 'stream').map(m => m.stream.width);
  assert.deepEqual(streamWidths, [1920, 960]);
  assert.equal(skipped.probed.filter(k => k === '1440x810').length, 6, '1440x810 is probed for one config attempt only and never re-probed');

  // Case B: NO lower rung is supported -> keeps running 1920x1080 encoder AND resumes full QP ramp up to qpMax (40).
  const qpFallback = await runCase(new Set([1920]));
  assert.deepEqual(qpFallback.session.encode, { width: 1920, height: 1080 });
  assert.equal(qpFallback.encoders.length, 1, 'running encoder stays alive without teardown');
  assert.equal(qpFallback.encoders[0].state, 'configured');
  assert.equal(qpFallback.session.qp, 40, 'full QP ramp to qpMax restored when no lower rung is supported');
  assert.equal(qpFallback.probed.filter(k => k === '1440x810').length, 6, '1440x810 never re-probed across 14 congestion windows');
  assert.equal(qpFallback.probed.filter(k => k === '960x540').length, 6, '960x540 never re-probed across 14 congestion windows');
});

test('adaptive resolution: syncs pacing cadence to negotiated lower fps on step-down and restores full fps on step-up/reset (#80 R3)', async () => {
  const sent = [];
  const encoders = [];
  const intervals = [];
  let clock = 50_000, perf = 50_000;
  let feedResolve;
  class Encoder {
    static async isConfigSupported(config) {
      // 1920x1080 supports 60 fps, 1440x810 only supports 30 fps.
      const supported = config.bitrateMode === 'quantizer' && (
        (config.width === 1920 && config.framerate <= 60)
        || (config.width === 1440 && config.framerate <= 30)
      );
      return { supported };
    }
    constructor({ output, error }) { this.output = output; this.error = error; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.encodes = []; encoders.push(this); }
    configure(config) { this.config = config; this.state = 'configured'; }
    encode(frame, options) {
      this.encodes.push({ timestamp: frame.timestamp, options });
      const bytes = new Uint8Array(64);
      this.output({ type: options?.keyFrame ? 'key' : 'delta', timestamp: frame.timestamp, byteLength: bytes.byteLength, copyTo(dst) { new Uint8Array(dst).set(bytes); } });
    }
    close() { this.state = 'closed'; }
  }
  const track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ cursor: 'always', width: 1920, height: 1080 }), addEventListener() {} };
  class Processor {
    constructor() {
      this.readable = {
        getReader: () => ({
          read: () => new Promise(resolve => { feedResolve = resolve; }),
          cancel() {},
        }),
      };
    }
  }
  const core = createCaptureCore({
    send: m => {
      sent.push(m);
      if (m.type === 'frame') void core.handle({ type: 'credit', sessionId: 's1', frameSequence: m.sequence, streamGeneration: m.streamGeneration, heldMs: 0 });
    },
    getDisplayMedia: async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
    VideoEncoder: Encoder,
    VideoFrame: class { constructor(_c, o) { this.timestamp = o?.timestamp ?? 0; this.displayWidth = 1920; this.displayHeight = 1080; this.close = () => {}; } },
    OffscreenCanvas: class { constructor(w, h) { this.width = w; this.height = h; } getContext() { return { drawImage() {} }; } },
    MediaStreamTrackProcessor: Processor,
    writeScreenFrame,
    now: () => Math.round(clock),
    perf: () => perf,
    timers: { setTimeout: () => 0, clearTimeout() {}, setInterval: fn => { intervals.push(fn); return intervals.length; }, clearInterval() {} },
  });

  await core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['h264'], encode: { width: 1920, height: 1080 }, fps: 60, profile: { qpBase: 28, qpMax: 40 }, adaptiveResolution: true });
  await tick();
  const adapt = intervals[0];
  const session = core.sessions.get('s1');
  assert.equal(session.chosen.fps, 60);
  assert.ok(Math.abs(session.interval - (1000 / 60)) < 0.01);

  // Trigger step-down to 1440x810@30fps under congestion.
  for (let s = 0; s < 3; s++) {
    perf += 1000; clock += 1000;
    session.starved = 1;
    adapt();
    await tick(); await tick();
  }
  assert.deepEqual(session.encode, { width: 1440, height: 810 });
  assert.equal(session.chosen.fps, 30);
  assert.equal(session.profile.fps, 30);
  assert.ok(Math.abs(session.interval - (1000 / 30)) < 0.01, 'pacing interval syncs to 30 fps');

  // Feed 60Hz frames over 204ms: must encode at 30fps cadence (<= 7 frames, not 12).
  const downEncoder = session.encoder;
  for (let t = 0; t < 12; t++) {
    perf += 17; clock += 17;
    const resolve = feedResolve;
    feedResolve = undefined;
    resolve?.({ done: false, value: { timestamp: perf * 1000, displayWidth: 1920, displayHeight: 1080, close() {} } });
    await tick();
  }
  assert.ok(downEncoder.encodes.length <= 7, `expected <=7 frames at 30fps over 204ms, got ${downEncoder.encodes.length}`);
  assert.ok(downEncoder.encodes.length >= 5, `expected >=5 frames at 30fps over 204ms, got ${downEncoder.encodes.length}`);

  // Reset while stepped down preserves 30fps cadence for the active rung.
  await core.handle({ type: 'reset', sessionId: 's1', streamGeneration: 2, geometryRevision: 2 });
  await tick();
  assert.equal(session.chosen.fps, 30);
  assert.ok(Math.abs(session.interval - (1000 / 30)) < 0.01);

  // Calm period refines QP back to qpBase and steps back up to 1920x1080, restoring full 60fps cadence!
  for (let s = 0; s < 14; s++) {
    perf += 1000; clock += 1000;
    session.starved = 0; session.crowded = 0;
    adapt();
    await tick(); await tick();
  }
  assert.deepEqual(session.encode, { width: 1920, height: 1080 });
  assert.equal(session.chosen.fps, 60);
  assert.equal(session.profile.fps, 60);
  assert.ok(Math.abs(session.interval - (1000 / 60)) < 0.01, 'step-up restores 60 fps pacing interval');
});

test('ScreenRtcSender zero-copy VideoFrame clone, 90 kHz interval proof (no delayed-keyframe re-stamping), and DataChannel input', async t => {
  const makeFixture = async (encoderImplementation = 'VideoToolbox') => {
    const sent = [];
    let seq = SCREEN_RTC_SEQUENCE_START;
    let wallMs = 10_000;
    let perfMs = 100;
    let createdCanvas = 0;
    let genTrack;
    let writtenFrames = [];
    let transformFn;
    let peerRef;
    const setParamsCalls = [];
    const remoteOfferReceived = [];
    class FakePeer {
      constructor() { peerRef = this; this.iceGatheringState = 'complete'; this.connectionState = 'connected'; }
      async setRemoteDescription(desc) { remoteOfferReceived.push(desc.sdp); }
      addTrack(track) {
        this.addedTrack = track;
        const sender = {
          createEncodedStreams: () => ({
            readable: { pipeThrough(ts) { transformFn = ts.transform; return { pipeTo() { return Promise.resolve(); } }; } },
            writable: {},
          }),
          getParameters: () => ({ encodings: [{}] }),
          setParameters: async p => { setParamsCalls.push(structuredClone(p)); },
        };
        this.sender = sender;
        return sender;
      }
      getTransceivers() { return [{ sender: this.sender, setCodecPreferences: c => { this.prefs = c; } }]; }
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\na=sendonly\r\na=fingerprint:sha-256 ' + Array(32).fill('aa').join(':') + '\r\na=candidate:1 1 udp 1 127.0.0.1 9000 typ host\r\n' };
      }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async getStats() {
        return new Map([['out', { type: 'outbound-rtp', kind: 'video', encoderImplementation, powerEfficientEncoder: true, framesEncoded: 60, totalEncodeTime: 0.42 }]]);
      }
      close() { this.closed = true; }
    }
    class FakeTrackGen {
      constructor() {
        genTrack = this;
        this.contentHint = 'text';
        this.stopped = false;
        this.writable = { getWriter: () => ({ write: async f => { writtenFrames.push(f); }, abort: async () => {} }) };
      }
      stop() { this.stopped = true; }
    }
    class FakeVideoFrame {
      constructor(src, opts) { this.src = src; this.timestamp = opts?.timestamp; this.closed = false; }
      close() { this.closed = true; }
    }
    class FakeOffscreenCanvas {
      constructor() { createdCanvas++; }
      getContext() { return { drawImage() {} }; }
    }
    const offerSdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1;profile-level-id=640034\r\na=recvonly\r\n';
    const sender = new ScreenRtcSender({
      command: { sessionId: 's1', nonce: 'n'.repeat(43), mode: 'lan', sdp: offerSdp },
      send: msg => sent.push(msg),
      nextSequence: () => seq++,
      encode: { width: 1920, height: 1080 },
      profile: { quality: 'balanced', h264Only: false, fps: 60, bitrate: 2_500_000 },
      streamGeneration: 1,
      VideoFrame: FakeVideoFrame,
      OffscreenCanvas: FakeOffscreenCanvas,
      now: () => wallMs,
      perf: () => perfMs,
      rtcEnv: {
        RTCPeerConnection: FakePeer,
        MediaStreamTrackGenerator: FakeTrackGen,
        MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
        TransformStream: class { constructor(transformer) { this.transform = transformer.transform; } },
        RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=640034' }, { mimeType: 'video/VP8' }] }) },
      },
    });
    t.after(() => sender.close());
    await sender.open();
    return {
      sender, sent, setParamsCalls, remoteOfferReceived,
      get genTrack() { return genTrack; },
      get createdCanvas() { return createdCanvas; },
      get writtenFrames() { return writtenFrames; },
      get peerRef() { return peerRef; },
      get transformFn() { return transformFn; },
      advance(ms) { wallMs += ms; perfMs += ms; },
      get wallMs() { return wallMs; },
      get perfMs() { return perfMs; },
      sample(gen) { sender.sample({ visibleRect: { width: 1920, height: 1080 } }, wallMs, gen); },
    };
  };

  // Chromium encoder diagnostics are optional. Vendor punctuation, unknown
  // strings or oversized names must never invalidate the media frame receipt.
  for (const [reported, expected] of [
    ['VideoToolbox', 'VideoToolbox'], ['ExternalEncoder (AMD)', 'ExternalEncoder AMD'],
    ['bad\nlabel', undefined], ['x'.repeat(65), undefined],
  ]) {
    const f = await makeFixture(reported);
    f.peerRef.onconnectionstatechange();
    await tick();
    f.sample(1);
    await tick();
    f.advance(10);
    f.transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 1000 }) }, { enqueue() {} });
    const frame = f.sent.find(message => message.type === 'rtc-frame');
    assert.ok(screenRtcFrameSchema.safeParse(frame).success, 'the deployed Host schema must accept the complete stamp');
    assert.equal(frame.encoder, expected);
    assert.equal(frame.powerEfficient, true);
  }

  // #747: the LAN estimate is pinned. Three bad receiver reports in a row give
  // the pin up: the same offer is applied again with the adaptive hints and
  // answered locally, once; the encoder ceiling is left alone.
  {
    const f = await makeFixture();
    let at = 0, fractionLost = 0.2, answered = 0;
    f.peerRef.getStats = async () => new Map([
      ['out', { type: 'outbound-rtp', kind: 'video', encoderImplementation: 'VideoToolbox', timestamp: at, bytesSent: at * 1000, retransmittedBytesSent: 0 }],
      ['rin', { type: 'remote-inbound-rtp', kind: 'video', timestamp: at, fractionLost }],
    ]);
    const setLocalDescription = f.peerRef.setLocalDescription.bind(f.peerRef);
    f.peerRef.setLocalDescription = async description => { answered += 1; return setLocalDescription(description); };
    const report = async (fresh = true) => { if (fresh) at += 1000; f.peerRef.onconnectionstatechange(); await tick(); };
    await report();
    await report();
    await report(false);
    assert.equal(f.remoteOfferReceived.length, 1, 'two bad reports, one of them read twice, change nothing');
    fractionLost = 0;
    await report();
    fractionLost = 0.2;
    await report();
    await report();
    assert.equal(f.remoteOfferReceived.length, 1, 'a clean report in between starts the count again');
    await report();
    assert.equal(f.remoteOfferReceived.length, 2, 'the third bad report in a row applies the offer again');
    assert.ok(f.remoteOfferReceived[1].includes('x-google-start-bitrate=4000;x-google-min-bitrate=1000;x-google-max-bitrate=10000'), 'with the adaptive hints');
    const withoutHints = sdp => sdp.replace(/;?x-google-[a-z-]+=\d+/g, '');
    assert.equal(withoutHints(f.remoteOfferReceived[1]), withoutHints(f.remoteOfferReceived[0]), 'and nothing else in it changed');
    assert.equal(answered, 1, 'and answers it locally');
    assert.equal(f.setParamsCalls.length, 1, 'the encoder ceiling is left alone');
    for (let index = 0; index < 5; index += 1) await report();
    assert.equal(f.remoteOfferReceived.length, 2, 'it happens once per session');
    assert.equal(f.sent.filter(message => message.type === 'rtc-failed').length, 0);
  }
  // A pinned sender can spend more than its whole encoder budget on RTX
  // while still waiting for the next receiver report.
  {
    const f = await makeFixture();
    let at = 0, bytes = 0, resent = 0;
    f.peerRef.getStats = async () => new Map([
      ['out', { type: 'outbound-rtp', kind: 'video', timestamp: at, bytesSent: bytes, retransmittedBytesSent: resent }],
      ['rin', { type: 'remote-inbound-rtp', kind: 'video', timestamp: 0, fractionLost: 0 }],
    ]);
    const poll = async (total, retry, ms = 125) => {
      at += ms; bytes += total; resent += retry;
      f.peerRef.onconnectionstatechange(); await tick();
    };
    await poll(0, 0);
    await poll(1_500_000, 0); // Normal hardware overshoot.
    await poll(1_500_000, 0);
    await poll(1_500_000, 1_000_000);
    await poll(0, 0, 0); // Re-reading one sample is not sustained overload.
    await poll(10_000, 8_000); // High fraction on an idle link.
    await poll(10_000, 8_000);
    await poll(1_500_000, 1_000_000);
    assert.equal(f.remoteOfferReceived.length, 1);
    await poll(1_500_000, 1_000_000);
    assert.equal(f.remoteOfferReceived.length, 2, 'unpin before the next receiver report');
    assert.match(f.remoteOfferReceived[1], /x-google-min-bitrate=1000;/);
    await poll(1_500_000, 1_000_000);
    assert.equal(f.remoteOfferReceived.length, 2);
    assert.equal(f.setParamsCalls.length, 1);
  }
  // A pin that cannot be given up ends UDP, so the viewer falls back to TCP.
  {
    const f = await makeFixture();
    let at = 0;
    f.peerRef.getStats = async () => new Map([['rin', { type: 'remote-inbound-rtp', kind: 'video', timestamp: at, fractionLost: 0.5 }]]);
    f.peerRef.setRemoteDescription = async () => { throw new Error('refused'); };
    for (let index = 0; index < 3; index += 1) { at += 1000; f.peerRef.onconnectionstatechange(); await tick(); }
    assert.equal(f.sent.filter(message => message.type === 'rtc-failed').length, 1);
    assert.equal(f.peerRef.closed, true);
  }

  // A clock that jumps back by hours can keep delivering pixels without
  // any more usable receipts. Ordinary wrap, duplicates and one late sample
  // are harmless. A second advancing sample on the wrong clock is not.
  {
    const f = await makeFixture();
    f.sample(1); await tick();
    const sendTimestamp = rtpTimestamp => {
      f.advance(50);
      f.transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp }) }, { enqueue() {} });
    };
    sendTimestamp(0xfffffff0);
    sendTimestamp(4484);
    sendTimestamp(4484);
    sendTimestamp(0xd0000000);
    sendTimestamp(18_000);
    sendTimestamp(0xd0002000);
    sendTimestamp(0xd0002000);
    assert.equal(f.sent.some(m => m.type === 'rtc-failed'), false);
    assert.equal(f.sent.filter(m => m.type === 'rtc-frame').length, 3);
    sendTimestamp(0xd0003000);
    assert.equal(f.sent.filter(m => m.type === 'rtc-failed').length, 1);
    assert.equal(f.sent.filter(m => m.type === 'rtc-frame').length, 3);
  }
  // Even a two-second reset can exhaust the full control freshness
  // window. A few reordered frames within that window are ignored.
  {
    const f = await makeFixture();
    f.sample(1); await tick();
    const sendTimestamp = rtpTimestamp => {
      f.advance(50);
      f.transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp }) }, { enqueue() {} });
    };
    for (const t of [900_000, 891_000, 895_500, 913_500, 733_500]) sendTimestamp(t);
    assert.equal(f.sent.some(m => m.type === 'rtc-failed'), false);
    sendTimestamp(738_000);
    assert.equal(f.sent.filter(m => m.type === 'rtc-failed').length, 1);
  }

  // Case 1 (calibrated): Gen 1 encodes frame 0, then a Gen 1 keyframe is delayed 2.05s across onGeneration(2).
  // Must NOT re-stamp the delayed Gen 1 keyframe as Gen 2 or fresh captureMs!
  {
    const f = await makeFixture();
    assert.equal(f.genTrack.contentHint, '', 'WebRTC track clears text contentHint');
    assert.ok(f.remoteOfferReceived[0].includes('x-google-start-bitrate='), 'local remote offer receives start bitrate hint');
    // #747: on a LAN route the estimate (which also sets the pacing rate) is
    // pinned at five times the encoder ceiling; the encoder ceiling stays.
    assert.ok(f.remoteOfferReceived[0].includes('x-google-start-bitrate=50000;x-google-min-bitrate=50000;x-google-max-bitrate=50000'), 'LAN offer pins the estimate above the encoder ceiling');
    assert.equal(f.setParamsCalls[0].encodings[0].maxBitrate, 10_000_000);
    assert.equal(f.setParamsCalls[0].encodings[0].maxFramerate, 60);
    f.peerRef.onconnectionstatechange();
    await tick();

    // Gen 1 frame 0 (wall 10000, perf 100) encodes at +10ms (rtp 1000).
    f.sample(1); await tick();
    assert.equal(f.createdCanvas, 0, 'matching source size uses zero-copy VideoFrame clone, zero OffscreenCanvas');
    f.advance(10);
    f.transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 1000 }) }, { enqueue() {} });
    const frame1 = f.sent.find(m => m.type === 'rtc-frame');
    assert.equal(frame1.streamGeneration, 1);
    assert.equal(frame1.captureMs, 10_000);
    assert.equal(frame1.encoder, 'VideoToolbox');
    assert.equal(frame1.powerEfficient, true);

    // Gen 1 frame 1 captured at wall=10010, perf=110 (rtp = 1000 + 10*90 = 1900), stalls 2.05s in encoder!
    f.sample(1); await tick();
    f.advance(1000);
    f.sender.onGeneration(2);
    f.advance(1050); // wall=12060, perf=2160
    f.sample(2); await tick();
    // Delayed Gen 1 keyframe pops out now with its true capture RTP (1900): MUST be rejected!
    f.transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 1900 }) }, { enqueue() {} });
    assert.equal(f.sent.filter(m => m.type === 'rtc-frame').length, 1, 'delayed 2.05s Gen 1 keyframe must never be stamped as Gen 2');

    // Genuine Gen 2 frame captured at wall=12060 (+2060ms from frame 0 -> rtp = 1000 + 2060*90 = 186400) encodes at +10ms.
    f.advance(10);
    f.transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 1000 + 2060 * 90 }) }, { enqueue() {} });
    const frame2 = f.sent.filter(m => m.type === 'rtc-frame')[1];
    assert.equal(frame2.streamGeneration, 2);
    assert.equal(frame2.captureMs, 12_060, 'Gen 2 captureMs matches actual Gen 2 capture time');

    // Same-generation frame delayed >1800ms must also be rejected as stale (never re-stamped with now()).
    f.advance(2050);
    f.transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp: 1000 + 2080 * 90 }) }, { enqueue() {} });
    assert.equal(f.sent.filter(m => m.type === 'rtc-frame').length, 2, 'stale same-gen frame dropped');

    // DataChannel "screen-input" forwards valid kinds, rejects invalid/oversized payloads, and notifies on close.
    const dc = { label: 'screen-input', close() {} };
    f.peerRef.ondatachannel({ channel: dc });
    dc.onmessage({ data: JSON.stringify({ type: 'input', event: { kind: 'move', x: 0.2, y: 0.3 } }) });
    dc.onmessage({ data: JSON.stringify({ type: 'input', event: { kind: 'text', text: 'hello' } }) });
    dc.onmessage({ data: JSON.stringify({ type: 'input', event: { kind: 'bogus' } }) });
    dc.onmessage({ data: '{invalid json' });
    dc.onmessage({ data: 'x'.repeat(20_000) });
    const dcInputs = f.sent.filter(m => m.type === 'rtc-input');
    assert.equal(dcInputs.length, 2);
    assert.deepEqual(dcInputs.map(m => m.input.event.kind), ['move', 'text']);
    dc.onclose();
    assert.equal(f.sent.some(m => m.type === 'rtc-input-closed'), true);
    f.sender.close();
    assert.equal(f.genTrack.stopped, true);
  }

  // Case 2 (uncalibrated): Gen 1 frame 0 (wall=10010) stalls 2.05s BEFORE any frame ever encoded;
  // onGeneration(2) occurs mid-stall; Gen 2 samples at wall=12060. Delayed Gen 1 keyframe arrives first -> rejected;
  // subsequent Gen 2 frame tightens [cMin, cMax] and attests exact Gen 2 captureMs=12060.
  {
    const f = await makeFixture();
    f.advance(10); // wall=10010, perf=110
    f.sample(1); await tick();
    f.advance(1000);
    f.sender.onGeneration(2);
    f.advance(1050); // wall=12060, perf=2160
    f.sample(2); await tick();
    f.transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 5000 }) }, { enqueue() {} });
    assert.equal(f.sent.filter(m => m.type === 'rtc-frame').length, 0, 'uncalibrated delayed Gen 1 keyframe must be rejected');

    f.advance(15); // wall=12075, perf=2175; Gen 2 frame captured at +2050ms -> rtp = 5000 + 2050*90
    f.transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp: 5000 + 2050 * 90 }) }, { enqueue() {} });
    const frames = f.sent.filter(m => m.type === 'rtc-frame');
    assert.equal(frames.length, 1);
    assert.equal(frames[0].streamGeneration, 2);
    assert.equal(frames[0].captureMs, 12_060);
  }
});

test('ScreenService rtc-input enforces leaseReady, nonce, monotonic sequence across TCP<->DC handover, rate cap, release exemption, and control-safe DC close / rtc-close', async t => {
  const { ScreenService } = await import('../screen-service.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises'); const os = await import('node:os'); const pathModule = await import('node:path');
  const stateDir = await mkdtemp(pathModule.join(os.tmpdir(), 'screen-rtc-input-')); t.after(() => rm(stateDir, { recursive: true, force: true }));
  const sockets = [], posted = [];
  let captureCb, rtcCommand, wallMs = 50_000, monoMs = 1_000, releaseAllCount = 0;
  class Socket extends EventEmitter { static OPEN = 1;
    constructor(url) { super(); this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.sent = []; sockets.push(this); }
    send(data, options, callback) { (typeof options === 'function' ? options : callback)?.(); this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
    open() { this.readyState = 1; this.emit('open'); } receive(v) { this.emit('message', Buffer.from(JSON.stringify(v)), false); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); } terminate() { this.close(); } }
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1, rotation: 0, label: 'D' };
  const service = new ScreenService({
    platform: 'darwin', stateDir, WebSocketClass: Socket, wall: () => wallMs, monotonic: () => monoMs,
    electron: { screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [display] }), powerMonitor: new EventEmitter(), shell: {},
      systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true } },
    addon: {
      screenMouse: (...args) => posted.push(['mouse', ...args]),
      screenKey: (...args) => posted.push(['key', ...args]),
      screenText: text => posted.push(['text', text]),
      screenCursor: () => ({ x: 100, y: 100 }),
      screenMonitorAccess: () => true,
      screenSession: () => ({ available: true, onConsole: true, locked: false, unique: '00000000-0000-0000-0000-000000000001' }),
      screenDisplayUuid: () => 'display', screenReleaseAll: () => ++releaseAllCount,
      screenMonitorStart() {}, screenMonitorPoll: () => ({ alive: true, failed: false, foreign: 0, interrupted: 0 }), screenMonitorStop() {},
    },
    hostControl: { ticket: async () => ({ ticket: 'T'.repeat(43), instancePort: 1, capabilities: ['screen-quality-v1', 'screen-rtc-v1', 'screen-rtc-h264-v1', 'screen-rtc-input-v1', 'screen-rtc-handover-v1'] }) },
    captureHost: hooks => {
      captureCb = hooks.onMessage;
      return { start: async () => {}, stop() {}, close() {}, pause() {}, reset() {}, keyframe() {}, credit() {}, rtc: cmd => { rtcCommand = cmd; return true; } };
    },
  });
  t.after(() => service.dispose());
  await service.start();
  for (let i = 0; i < 200 && !sockets.length; i++) await new Promise(r => setTimeout(r, 5));
  const [control] = sockets; control.open(); control.receive({ type: 'registered', epoch: 'e', serverTime: wallMs });
  const hello = control.sent.find(m => m.type === 'hello');
  assert.ok(hello.features.includes('screen.rtc-handover-v1'), 'advertises rtc handover feature when Host supports it');
  const session = { id: 'screen_dc', desktopId: service.desktopId, deviceId: 'v', deviceName: 'V', generation: 'g1', display: service.status().desktop.displays[0], controlAllowed: true, state: 'connecting', createdAt: wallMs };
  control.receive({ type: 'start', session, mediaTicket: 'M'.repeat(43), streamGeneration: 1, codecs: ['h264'] });
  const media = sockets.find(s => s.url.endsWith('/target-media')); media.open(); media.receive({ type: 'attached', sessionId: session.id });
  await new Promise(r => setTimeout(r, 15));

  const nonce = 'n'.repeat(43);
  const validOfferSdp = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=recvonly', 'a=fingerprint:sha-256 ' + Array(32).fill('00').join(':'), 'a=candidate:1 1 udp 1 127.0.0.1 9999 typ host'].join('\n');
  control.receive({ type: 'rtc-offer', sessionId: session.id, nonce, mode: 'lan', sdp: validOfferSdp });
  assert.equal(rtcCommand.nonce, nonce);
  const { SCREEN_RTC_SEQUENCE_START } = await import('../../../src/client-protocol/screen-rtc.ts');
  const leaseId = 'L'.repeat(43);
  const rtcSeq = SCREEN_RTC_SEQUENCE_START;
  captureCb({ type: 'rtc-frame', sessionId: session.id, nonce, streamGeneration: 1, frameSequence: rtcSeq, rtpTimestamp: 9000, captureMs: wallMs });
  control.receive({ type: 'ack', sessionId: session.id, frameSequence: rtcSeq, streamGeneration: 1 });
  control.receive({ type: 'lease', sessionId: session.id, generation: 'g1', leaseId, expiresAt: wallMs + 5000, frameSequence: rtcSeq, streamGeneration: 1 });
  for (let i = 0; i < 200 && !control.sent.some(m => m.type === 'lease-ready'); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(control.sent.some(m => m.type === 'lease-ready' && m.leaseId === leaseId), JSON.stringify(control.sent));

  const mkInput = (sequence, event, overrides = {}) => ({
    type: 'input', sessionId: session.id, generation: 'g1', desktopId: service.desktopId,
    displayId: session.display.id, displayRevision: session.display.revision,
    leaseId, sequence, frameSequence: rtcSeq, expiresAt: wallMs + 2000, event, ...overrides,
  });

  // Wrong nonce and wrong leaseId are silently dropped.
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce: 'wrong', input: mkInput(1, { kind: 'move', x: 0.1, y: 0.1 }) });
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce, input: mkInput(1, { kind: 'move', x: 0.1, y: 0.1 }, { leaseId: 'wrong' }) });
  assert.equal(posted.length, 0);

  // Valid key down + text succeed over DataChannel.
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce, input: mkInput(1, { kind: 'key', code: 'KeyA', down: true }) });
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce, input: mkInput(2, { kind: 'text', text: 'ok' }) });
  assert.equal(posted.length, 2);

  // Replayed / stale cross-channel TCP input (sequence <= current) is rejected without lifting or injecting.
  control.receive(mkInput(2, { kind: 'key', code: 'KeyB', down: true }));
  assert.equal(posted.length, 2, 'replayed TCP sequence ignored');

  // Exhaust dcRateBudget (burst 300) with moves, then verify key up STILL passes without sticking!
  for (let s = 3; s <= 310; s++) {
    captureCb({ type: 'rtc-input', sessionId: session.id, nonce, input: mkInput(s, { kind: 'move', x: 0.2, y: 0.2 }) });
  }
  const beforeRelease = posted.length;
  assert.ok(beforeRelease <= 302, 'rate cap bounded excess move events');
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce, input: mkInput(311, { kind: 'key', code: 'KeyA', down: false }) });
  assert.equal(posted.length, beforeRelease + 1, 'key release must never be dropped by rate limit');

  // Hold ShiftLeft on DC, then close DC -> service fences held ShiftLeft and hands back to TCP WITHOUT dropping lease!
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce, input: mkInput(312, { kind: 'key', code: 'ShiftLeft', down: true }) });
  const releasesBeforeClose = releaseAllCount;
  captureCb({ type: 'rtc-input-closed', sessionId: session.id, nonce });
  assert.ok(service.input.lease, 'DC close keeps active control lease alive for TCP handover');
  assert.ok(releaseAllCount > releasesBeforeClose || posted.at(-1)?.[0] === 'key', 'held key lifted on DC close');
  const beforeTcpHandover = posted.length;
  control.receive(mkInput(313, { kind: 'key', code: 'KeyB', down: true }));
  assert.equal(posted.length, beforeTcpHandover + 1, 'subsequent TCP input succeeds immediately on the preserved lease');

  // UDP fallback (rtc-close + reset) lifts held keys and preserves the active control lease into generation 2!
  control.receive({ type: 'rtc-close', sessionId: session.id, nonce });
  control.receive({ type: 'reset', sessionId: session.id, streamGeneration: 2, geometryRevision: 1 });
  assert.ok(service.input.lease, 'rtc-close + reset handover keeps control lease alive');
  assert.equal(service.input.lease.leaseId, leaseId);
});

test('desktop cursor switches only on confirmed capture settings and restores the original constraints', async () => {
  const b = browser();
  await start(b);
  const video = { width: { max: 1280 }, frameRate: { max: 60 }, cursor: 'always' };
  b.track.getConstraints = () => ({ ...video });
  b.track.getSettings = () => ({ cursor: video.cursor });
  b.track.getCapabilities = () => ({ cursor: ['always', 'never'] });
  b.track.applyConstraints = async constraints => {
    assert.deepEqual(constraints.width, video.width);
    assert.deepEqual(constraints.frameRate, video.frameRate);
    video.cursor = constraints.cursor;
  };
  const change = enable => b.core.handle({ type: 'cursor-capture', sessionId: 's1', leaseId: 'lease-a', enable });
  await change(true);
  assert.equal(video.cursor, 'never');
  assert.equal(b.sent.at(-1).separate, true);
  await change(false);
  assert.equal(video.cursor, 'always');
  b.track.applyConstraints = async () => {};
  await change(true);
  assert.equal(b.sent.at(-1).separate, false);
  assert.equal(b.track.stopped, false);
});

for (const [sourceName, sampleCount, arrivalMs] of [
  ['75 Hz', 75, i => i * 1000 / 75],
  ['59.94 Hz with alternating 0.85 ms jitter', 60, i => i * 1001 / 60 + (i % 2 ? -0.85 : 0.85)],
]) test(`HD pacing preserves sixty updates from ${sourceName} without a catch-up burst`, async () => {
  let now = 0, frames = 0;
  const sender = new ScreenRtcSender({
    command: {}, encode: { width: 2560, height: 1440 }, profile: { h264Only: true, fps: 60 },
    VideoFrame: class { close() {} }, perf: () => now,
  });
  sender.peer = { connectionState: 'connected' };
  sender.writer = { write: async () => { frames++; } };
  const source = { visibleRect: sender.encode };
  for (let i = 0; i < sampleCount; i++) {
    now = arrivalMs(i);
    sender.sample(source, now, 1);
    await tick();
  }
  assert.equal(frames, 60);
  now += 2000;
  sender.sample(source, now, 1);
  await tick();
  now += 1;
  sender.sample(source, now, 1);
  await tick();
  assert.equal(frames, 61);
});

test('ScreenRtcSender survives 2-minute static-screen RTP gap, re-anchors NTP drift, answers DC heartbeat pings, tolerates brief ICE disconnect without calling dead restartIce, and uses maintain-framerate', async t => {
  const sent = [];
  const setParamsCalls = [];
  let transformFn, peerRef, wallMs = 50_000, perfMs = 100, restartIceCalls = 0, seq = SCREEN_RTC_SEQUENCE_START;
  const offerSdp = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=rtpmap:96 H264/90000', 'a=fmtp:96 packetization-mode=1;profile-level-id=42e01f', 'a=recvonly',
    'a=fingerprint:sha-256 ' + Array(32).fill('aa').join(':'), 'a=candidate:1 1 udp 1 127.0.0.1 9999 typ host'].join('\n');
  const answerSdp = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=rtpmap:96 H264/90000', 'a=sendonly',
    'a=fingerprint:sha-256 ' + Array(32).fill('bb').join(':'), 'a=candidate:1 1 udp 1 127.0.0.1 8888 typ host'].join('\n');
  const sender = new ScreenRtcSender({
    command: { sessionId: 's1', nonce: 'h'.repeat(43), mode: 'lan', sdp: offerSdp },
    encode: { width: 1280, height: 720 },
    profile: { fps: 60, h264Only: false, bitrate: 1_200_000 },
    streamGeneration: 1,
    send: msg => sent.push(msg),
    nextSequence: () => seq++,
    now: () => wallMs,
    perf: () => perfMs,
    VideoFrame: class { constructor(s) { this.visibleRect = s.visibleRect; } close() {} },
    rtcEnv: {
      RTCPeerConnection: class {
        constructor() { this.connectionState = 'connected'; this.iceConnectionState = 'connected'; this.iceGatheringState = 'complete'; peerRef = this; }
        async setRemoteDescription() {}
        addTrack() {
          const s = {
            getParameters: () => ({ encodings: [{}] }),
            setParameters: async p => setParamsCalls.push(structuredClone(p)),
            createEncodedStreams: () => ({
              readable: { pipeThrough(ts) { transformFn = ts.transform; return { pipeTo() { return Promise.resolve(); } }; } },
              writable: {},
            }),
          };
          this.sender = s;
          return s;
        }
        getTransceivers() { return [{ sender: this.sender, setCodecPreferences() {} }]; }
        async createAnswer() { return { type: 'answer', sdp: answerSdp }; }
        async setLocalDescription(d) { this.localDescription = d; }
        async getStats() { return new Map(); }
        restartIce() { restartIceCalls++; }
        close() { this.connectionState = 'closed'; }
      },
      RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' }] }) },
      MediaStreamTrackGenerator: class { constructor() { this.contentHint = 'text'; this.writable = { getWriter: () => ({ write: async () => {}, abort: async () => {}, releaseLock() {} }) }; } stop() {} },
      MediaStream: class {},
      TransformStream: class { constructor(spec) { this.transform = spec.transform; } },
    },
  });
  t.after(() => sender.close());
  await sender.open();
  assert.equal(setParamsCalls[0].degradationPreference, 'maintain-framerate', 'lower presets keep maintain-framerate');
  assert.equal(setParamsCalls[0].encodings[0].maxFramerate, 60);
  peerRef.onconnectionstatechange?.();
  await tick();

  // Frame 1 at t=0.
  sender.sample({ visibleRect: { width: 1280, height: 720 } }, wallMs, 1);
  await tick();
  wallMs += 10; perfMs += 10;
  transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 1000 }) }, { enqueue() {} });
  assert.equal(sent.filter(m => m.type === 'rtc-frame').length, 1);

  // 120-second completely static desktop (far past the old 10 s MAX_RTP_GAP_MS kill switch!):
  wallMs += 120_000; perfMs += 120_000;
  sender.sample({ visibleRect: { width: 1280, height: 720 } }, wallMs, 1);
  await tick();
  wallMs += 10; perfMs += 10;
  transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp: 1000 + 120_010 * 90 }) }, { enqueue() {} });
  assert.equal(sent.some(m => m.type === 'rtc-failed'), false, '2-minute static screen gap must NEVER kill UDP');
  const framesAfterStatic = sent.filter(m => m.type === 'rtc-frame');
  assert.equal(framesAfterStatic.length, 2);
  assert.equal(framesAfterStatic[1].captureMs, wallMs - 10);

  // NTP wall-clock adjustment of +750 ms re-anchors cleanly without calling fail().
  wallMs += 750; // wall jumps +750 ms while perf stands still
  wallMs += 50; perfMs += 50;
  sender.sample({ visibleRect: { width: 1280, height: 720 } }, wallMs, 1);
  await tick();
  wallMs += 10; perfMs += 10;
  transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp: 1000 + 120_070 * 90 }) }, { enqueue() {} });
  assert.equal(sent.some(m => m.type === 'rtc-failed'), false, 'NTP drift must re-anchor instead of killing UDP');
  assert.equal(sent.filter(m => m.type === 'rtc-frame').length, 3);

  // DataChannel heartbeat ping -> replies with pong without forwarding as input.
  const dcReplies = [];
  const dc = { label: 'screen-input', readyState: 'open', send: text => dcReplies.push(JSON.parse(text)), close() {} };
  peerRef.ondatachannel({ channel: dc });
  dc.onmessage({ data: JSON.stringify({ type: 'ping' }) });
  assert.deepEqual(dcReplies, [{ type: 'pong' }]);
  assert.equal(sent.some(m => m.type === 'rtc-input'), false);

  // Brief ICE disconnected waits for WebRTC connectivity checks without calling dead restartIce() or failing UDP.
  peerRef.iceConnectionState = 'disconnected';
  peerRef.oniceconnectionstatechange?.();
  assert.equal(restartIceCalls, 0);
  assert.equal(sent.some(m => m.type === 'rtc-failed'), false);
  // Terminal ICE failed tears down cleanly.
  peerRef.iceConnectionState = 'failed';
  peerRef.oniceconnectionstatechange?.();
  assert.equal(sent.some(m => m.type === 'rtc-failed'), true);
  sender.close();
});

test('ScreenCaptureCore preserves active UDP stream during concurrent direct probe, cleans failed probe, and promotes verified probe', async () => {
  const peers = [];
  const rtcEnv = {
    RTCPeerConnection: class {
      constructor() {
        this.connectionState = 'connected';
        this.iceGatheringState = 'complete';
        this.closed = false;
        this.transceivers = [];
        peers.push(this);
      }
      async setRemoteDescription() {}
      addTrack(track) {
        const sender = {
          track,
          getParameters: () => ({ encodings: [{}] }),
          setParameters: async () => {},
          createEncodedStreams: () => ({
            readable: new ReadableStream({ start() {} }),
            writable: new WritableStream({ write() {} }),
          }),
        };
        this.transceivers.push({ sender, setCodecPreferences() {} });
        return sender;
      }
      getTransceivers() { return this.transceivers; }
      async createAnswer() { return { type: 'answer', sdp: 'v=0\nm=video 9 UDP/TLS/RTP/SAVPF 96\na=sendonly\na=fingerprint:sha-256 ' + Array(32).fill('11').join(':') + '\na=candidate:1 1 udp 1 192.168.1.2 5555 typ host\n' }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async getStats() { return new Map(); }
      close() { this.closed = true; this.connectionState = 'closed'; }
    },
    RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: 'video/VP8' }] }) },
    MediaStreamTrackGenerator: class {
      constructor() { this.writable = new WritableStream({ write() {} }); }
      stop() {}
    },
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    TransformStream,
  };
  const b = browser({ rtcEnv });
  await start(b);
  const offerSdp = 'v=0\nm=video 9 UDP/TLS/RTP/SAVPF 96\na=recvonly\na=fingerprint:sha-256 ' + Array(32).fill('22').join(':') + '\na=candidate:1 1 udp 1 192.168.1.3 5555 typ host\n';
  const relayNonce = 'r'.repeat(43), probe1Nonce = 'p'.repeat(43), probe2Nonce = 'q'.repeat(43);

  await b.core.handle({ type: 'rtc-offer', sessionId: 's1', nonce: relayNonce, mode: 'lan', sdp: offerSdp });
  await tick();
  await b.core.handle({ type: 'rtc-activate', sessionId: 's1', nonce: relayNonce });
  const session = b.core.sessions.get('s1');
  assert.equal(session.rtcOnly, true);
  assert.equal(session.rtc.command.nonce, relayNonce);
  assert.equal(peers[0].closed, false);

  // Concurrent probe arrives while relay is active: MUST NOT close active relay sender!
  await b.core.handle({ type: 'rtc-offer', sessionId: 's1', nonce: probe1Nonce, mode: 'lan', sdp: offerSdp });
  await tick();
  assert.equal(session.rtc.command.nonce, relayNonce);
  assert.equal(session.rtcProbe.command.nonce, probe1Nonce);
  assert.equal(peers[0].closed, false);
  assert.equal(peers[1].closed, false);

  // Closing the failed probe closes ONLY probe1; active relay remains untouched!
  await b.core.handle({ type: 'rtc-close', sessionId: 's1', nonce: probe1Nonce });
  assert.equal(session.rtc.command.nonce, relayNonce);
  assert.equal(session.rtcProbe, undefined);
  assert.equal(session.rtcOnly, true);
  assert.equal(peers[0].closed, false);
  assert.equal(peers[1].closed, true);

  // Second probe succeeds and activates: promotes probe2, closes old relay cleanly!
  await b.core.handle({ type: 'rtc-offer', sessionId: 's1', nonce: probe2Nonce, mode: 'lan', sdp: offerSdp });
  await tick();
  await b.core.handle({ type: 'rtc-activate', sessionId: 's1', nonce: probe2Nonce });
  assert.equal(session.rtc.command.nonce, probe2Nonce);
  assert.equal(session.rtcProbe, undefined);
  assert.equal(session.rtcOnly, true);
  assert.equal(peers[0].closed, true);
  assert.equal(peers[2].closed, false);

  await b.core.handle({ type: 'stop', sessionId: 's1' });
});

test('ScreenService ignores rtc-input and rtc-input-closed from a non-active direct probe while an active relay lease is running', async t => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ScreenService } = await import('../screen-service.mjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'screen-svc-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'screen-desktop.json'), JSON.stringify({ format: 1, desktopId: 'desktop-probe' }));
  let controlWs, captureCb;
  class FakeWS extends EventEmitter {
    static OPEN = 1;
    constructor(url) {
      super(); this.url = url; this.readyState = 1; this.bufferedAmount = 0; this.sent = [];
      if (url.endsWith('/target')) controlWs = this;
      queueMicrotask(() => this.emit('open'));
    }
    send(data, cb) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); if (typeof cb === 'function') cb(); }
    close() { this.readyState = 3; this.emit('close', 1000, Buffer.from('')); }
    terminate() { this.close(); }
    receive(obj) { this.emit('message', Buffer.from(JSON.stringify(obj)), false); }
  }
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1, rotation: 0, label: 'Display' };
  const posted = [];
  const service = new ScreenService({
    platform: 'darwin', stateDir: dir, WebSocketClass: FakeWS,
    electron: { screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [display] }), powerMonitor: new EventEmitter(), shell: {},
      systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true } },
    addon: {
      screenMouse: (...a) => posted.push(['mouse', ...a]), screenScroll() {}, screenKey: (...a) => posted.push(['key', ...a]), screenText() {},
      screenSession: () => ({ available: true, onConsole: true, locked: false, unique: '00000000-0000-0000-0000-000000000001', audit: 1 }),
      screenDisplayUuid: () => 'display-probe', screenCursor: () => ({ x: 0, y: 0 }), screenReleaseAll: () => 0,
      screenMonitorStart() {}, screenMonitorPoll: () => ({ alive: true, failed: false, foreign: 0, interrupted: 0 }), screenMonitorStop() {},
    },
    hostControl: { ticket: async () => ({ ticket: 'T'.repeat(43), instancePort: 1, capabilities: ['screen-quality-v1', 'screen-rtc-v1', 'screen-rtc-input-v1', 'screen-rtc-probe-v1'] }) },
    captureHost: ({ onMessage }) => { captureCb = onMessage; return { start: async () => {}, reset: () => true, pause: () => true, credit() {}, keyframe() {}, stop() {}, close() {}, rtc: () => true }; },
  });
  t.after(() => service.dispose());
  await service.start();
  await tick();
  controlWs.receive({ type: 'registered', epoch: 'ep1', serverTime: Date.now() });
  const hello = controlWs.sent.find(m => m.type === 'hello');
  assert.ok(hello.features.includes('screen.rtc-probe-v1'));

  const session = { id: 's_probe', desktopId: 'desktop-probe', deviceId: 'v1', deviceName: 'V', generation: 'g1', controlAllowed: true, state: 'viewing', createdAt: 1,
    display: { id: 'display-probe', nativeId: '1', name: 'Display', revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 } };
  controlWs.receive({ type: 'start', session, mediaTicket: 'M'.repeat(43), streamGeneration: 1, codecs: ['vp8'] });
  await tick();
  const relayNonce = 'r'.repeat(43), probeNonce = 'p'.repeat(43);
  const validOfferSdp = 'v=0\nm=video 9 UDP/TLS/RTP/SAVPF 96\na=recvonly\na=fingerprint:sha-256 ' + Array(32).fill('aa').join(':') + '\na=candidate:1 1 udp 1 127.0.0.1 5555 typ host';
  controlWs.receive({ type: 'rtc-offer', sessionId: session.id, nonce: relayNonce, mode: 'lan', sdp: validOfferSdp });
  controlWs.receive({ type: 'rtc-activate', sessionId: session.id, nonce: relayNonce });
  const now = Date.now();
  captureCb({ type: 'rtc-frame', sessionId: session.id, nonce: relayNonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 100, captureMs: now });
  controlWs.receive({ type: 'ack', sessionId: session.id, frameSequence: SCREEN_RTC_SEQUENCE_START, streamGeneration: 1 });
  const leaseId = 'L'.repeat(43);
  controlWs.receive({ type: 'lease', sessionId: session.id, generation: 'g1', leaseId, expiresAt: now + 6000, frameSequence: SCREEN_RTC_SEQUENCE_START, streamGeneration: 1 });
  for (let i = 0; i < 40 && !controlWs.sent.some(m => m.type === 'lease-ready'); i++) await new Promise(r => setTimeout(r, 15));
  assert.ok(controlWs.sent.some(m => m.type === 'lease-ready'));

  const mkInput = (seq, event) => ({ type: 'input', sessionId: session.id, desktopId: 'desktop-probe', generation: 'g1', displayId: 'display-probe', displayRevision: 1, leaseId, sequence: seq, frameSequence: SCREEN_RTC_SEQUENCE_START, expiresAt: now + 2000, event });
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce: relayNonce, input: mkInput(1, { kind: 'key', code: 'ShiftLeft', down: true }) });
  assert.equal(posted.length, 1);

  // Concurrent probe opens, then fails and fires rtc-input + rtc-input-closed with probeNonce:
  // MUST NOT inject input or release the active relay's control lease!
  controlWs.receive({ type: 'rtc-offer', sessionId: session.id, nonce: probeNonce, mode: 'lan', sdp: validOfferSdp });
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce: probeNonce, input: mkInput(2, { kind: 'key', code: 'KeyA', down: true }) });
  assert.equal(posted.length, 1, 'non-active probe cannot inject rtc-input');
  captureCb({ type: 'rtc-input-closed', sessionId: session.id, nonce: probeNonce });
  assert.ok(service.input.lease, 'non-active probe DC close must not release active relay lease');

  // Non-active probe rtc-close / rtc-failed must NOT drop held inputs on the healthy relay DC lease or arm rtcFallbackUntil!
  const postedBeforeProbeClose = posted.length;
  controlWs.receive({ type: 'rtc-close', sessionId: session.id, nonce: probeNonce });
  assert.equal(posted.length, postedBeforeProbeClose, 'probe rtc-close must not call releaseHeld() on healthy relay DC lease');
  // Re-open another probe and fail it via rtc-failed: still must NOT lift held relay keys!
  const probe2Nonce = 'q'.repeat(43);
  controlWs.receive({ type: 'rtc-offer', sessionId: session.id, nonce: probe2Nonce, mode: 'lan', sdp: validOfferSdp });
  captureCb({ type: 'rtc-failed', sessionId: session.id, nonce: probe2Nonce });
  assert.equal(posted.length, postedBeforeProbeClose, 'probe rtc-failed must not call releaseHeld() on healthy relay DC lease');
  // Held ShiftLeft is still tracked and lifts cleanly on DC key-up.
  captureCb({ type: 'rtc-input', sessionId: session.id, nonce: relayNonce, input: mkInput(2, { kind: 'key', code: 'ShiftLeft', down: false }) });
  assert.equal(posted.length, postedBeforeProbeClose + 1);
  assert.equal(posted.at(-1)[2], false);
  assert.ok(service.input.lease, 'relay lease remains intact after probe close/fail');
});

test('ScreenService preserves active TCP control lease across Hub reset when an unactivated background UDP attempt emitted an rtc-frame before failing/closing', async t => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ScreenService } = await import('../screen-service.mjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'screen-svc-tcp-handover-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'screen-desktop.json'), JSON.stringify({ format: 1, desktopId: 'desktop-tcp-ho' }));
  let controlWs, captureCb;
  class FakeWS extends EventEmitter {
    static OPEN = 1;
    constructor(url) {
      super(); this.url = url; this.readyState = 1; this.bufferedAmount = 0; this.sent = [];
      if (url.endsWith('/target')) controlWs = this;
      queueMicrotask(() => this.emit('open'));
    }
    send(data, cb) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); if (typeof cb === 'function') cb(); }
    close() { this.readyState = 3; this.emit('close', 1000, Buffer.from('')); }
    terminate() { this.close(); }
    receive(obj) { this.emit('message', Buffer.from(JSON.stringify(obj)), false); }
  }
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1, rotation: 0, label: 'Display' };
  const posted = [];
  const service = new ScreenService({
    platform: 'darwin', stateDir: dir, WebSocketClass: FakeWS,
    electron: { screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [display] }), powerMonitor: new EventEmitter(), shell: {},
      systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true } },
    addon: {
      screenMouse: (...a) => posted.push(['mouse', ...a]), screenScroll() {}, screenKey: (...a) => posted.push(['key', ...a]), screenText() {},
      screenSession: () => ({ available: true, onConsole: true, locked: false, unique: '00000000-0000-0000-0000-000000000001', audit: 1 }),
      screenDisplayUuid: () => 'display-tcp-ho', screenCursor: () => ({ x: 0, y: 0 }), screenReleaseAll: () => 0,
      screenMonitorStart() {}, screenMonitorPoll: () => ({ alive: true, failed: false, foreign: 0, interrupted: 0 }), screenMonitorStop() {},
    },
    hostControl: { ticket: async () => ({ ticket: 'T'.repeat(43), instancePort: 1, capabilities: ['screen-quality-v1', 'screen-rtc-v1', 'screen-rtc-input-v1', 'screen-rtc-handover-v1'] }) },
    captureHost: ({ onMessage }) => { captureCb = onMessage; return { start: async () => {}, reset: () => true, pause: () => true, credit() {}, keyframe() {}, stop() {}, close() {}, rtc: () => true }; },
  });
  t.after(() => service.dispose());
  await service.start();
  await tick();
  controlWs.receive({ type: 'registered', epoch: 'ep1', serverTime: Date.now() });

  const session = { id: 's_tcpho', desktopId: 'desktop-tcp-ho', deviceId: 'v1', deviceName: 'V', generation: 'g1', controlAllowed: true, state: 'viewing', createdAt: 1,
    display: { id: 'display-tcp-ho', nativeId: '1', name: 'Display', revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 } };
  controlWs.receive({ type: 'start', session, mediaTicket: 'M'.repeat(43), streamGeneration: 1, codecs: ['vp8'] });
  await tick();

  // Confirm a TCP frame in gen 1 and acquire a TCP control lease.
  const now = Date.now();
  captureCb({ type: 'frame', sessionId: session.id, sequence: 1, streamGeneration: 1, captureMs: now, geometryRevision: 1, bytes: new Uint8Array([1, 2, 3]) });
  controlWs.receive({ type: 'ack', sessionId: session.id, frameSequence: 1, streamGeneration: 1 });
  const leaseId = 'L'.repeat(43);
  controlWs.receive({ type: 'lease', sessionId: session.id, generation: 'g1', leaseId, expiresAt: now + 6000, frameSequence: 1, streamGeneration: 1 });
  for (let i = 0; i < 40 && !controlWs.sent.some(m => m.type === 'lease-ready'); i++) await new Promise(r => setTimeout(r, 15));
  assert.ok(controlWs.sent.some(m => m.type === 'lease-ready'));

  // Hold ShiftLeft over TCP (`#leaseInputChannel === 'tcp'`, `activeRtcNonce === undefined`).
  const mkTcpInput = (seq, frameSequence, event) => ({
    type: 'input', sessionId: session.id, desktopId: 'desktop-tcp-ho', generation: 'g1',
    displayId: 'display-tcp-ho', displayRevision: 1, leaseId, sequence: seq,
    frameSequence, expiresAt: now + 2000, event,
  });
  controlWs.receive(mkTcpInput(1, 1, { kind: 'key', code: 'ShiftLeft', down: true }));
  assert.equal(posted.length, 1);

  // Case 1: Background UDP attempt emits an rtc-frame (NOT yet rtc-activated) and Hub sends rtc-close + reset(gen 2).
  const udpNonce1 = 'u'.repeat(43);
  const validOfferSdp = 'v=0\nm=video 9 UDP/TLS/RTP/SAVPF 96\na=recvonly\na=fingerprint:sha-256 ' + Array(32).fill('aa').join(':') + '\na=candidate:1 1 udp 1 127.0.0.1 5555 typ host';
  controlWs.receive({ type: 'rtc-offer', sessionId: session.id, nonce: udpNonce1, mode: 'lan', sdp: validOfferSdp });
  captureCb({ type: 'rtc-frame', sessionId: session.id, nonce: udpNonce1, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 100, captureMs: now });
  controlWs.receive({ type: 'rtc-close', sessionId: session.id, nonce: udpNonce1 });
  controlWs.receive({ type: 'reset', sessionId: session.id, streamGeneration: 2 });
  assert.ok(service.input.lease, 'TCP lease must survive Hub reset after unactivated framed UDP rtc-close');
  assert.equal(controlWs.sent.some(m => m.type === 'lease-denied'), false);
  assert.equal(posted.at(-1)[2], false, 'held ShiftLeft was lifted as input fence');

  // Case 2: Same flow via target-side rtc-failed before rtc-activate -> Hub sends reset(gen 3).
  captureCb({ type: 'frame', sessionId: session.id, sequence: 2, streamGeneration: 2, captureMs: now, geometryRevision: 1, bytes: new Uint8Array([1, 2, 3]) });
  controlWs.receive({ type: 'ack', sessionId: session.id, frameSequence: 2, streamGeneration: 2 });
  controlWs.receive(mkTcpInput(2, 2, { kind: 'key', code: 'KeyA', down: true }));
  const udpNonce2 = 'v'.repeat(43);
  controlWs.receive({ type: 'rtc-offer', sessionId: session.id, nonce: udpNonce2, mode: 'lan', sdp: validOfferSdp });
  captureCb({ type: 'rtc-frame', sessionId: session.id, nonce: udpNonce2, streamGeneration: 2, frameSequence: SCREEN_RTC_SEQUENCE_START + 1, rtpTimestamp: 200, captureMs: now });
  captureCb({ type: 'rtc-failed', sessionId: session.id, nonce: udpNonce2 });
  controlWs.receive({ type: 'rtc-close', sessionId: session.id, nonce: udpNonce2 });
  controlWs.receive({ type: 'reset', sessionId: session.id, streamGeneration: 3 });
  assert.ok(service.input.lease, 'TCP lease must survive Hub reset after unactivated framed UDP rtc-failed');
  assert.equal(controlWs.sent.some(m => m.type === 'lease-denied'), false);
});

test('ScreenRtcSender 90 kHz proof tolerates bounded zero-copy VideoFrame Frame-1 pipeline lag without false clockInvalid, keeps Gen-2 attestation sound, and rejects >250 ms SSRC jumps', async t => {
  const sent = [];
  let transformFn, peerRef, wallMs = 50_000, perfMs = 1_641.7, seq = SCREEN_RTC_SEQUENCE_START;
  const offerSdp = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=rtpmap:96 H264/90000', 'a=fmtp:96 packetization-mode=1;profile-level-id=640033', 'a=recvonly',
    'a=fingerprint:sha-256 ' + Array(32).fill('aa').join(':'), 'a=candidate:1 1 udp 1 127.0.0.1 9999 typ host'].join('\n');
  const answerSdp = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=rtpmap:96 H264/90000', 'a=sendonly',
    'a=fingerprint:sha-256 ' + Array(32).fill('bb').join(':'), 'a=candidate:1 1 udp 1 127.0.0.1 8888 typ host'].join('\n');
  const sender = new ScreenRtcSender({
    command: { sessionId: 's1', nonce: 'q'.repeat(43), mode: 'lan', sdp: offerSdp },
    encode: { width: 2560, height: 1440 },
    profile: { quality: 'qhd', fps: 60, h264Only: false, bitrate: 3_000_000 },
    streamGeneration: 1,
    send: msg => sent.push(msg),
    nextSequence: () => seq++,
    now: () => wallMs,
    perf: () => perfMs,
    VideoFrame: class { constructor(s) { this.visibleRect = s.visibleRect; } close() {} },
    rtcEnv: {
      RTCPeerConnection: class {
        constructor() { this.connectionState = 'connected'; this.iceConnectionState = 'connected'; this.iceGatheringState = 'complete'; peerRef = this; }
        async setRemoteDescription() {}
        addTrack() {
          const s = {
            getParameters: () => ({ encodings: [{}] }),
            setParameters: async () => {},
            createEncodedStreams: () => ({
              readable: { pipeThrough(ts) { transformFn = ts.transform; return { pipeTo() { return Promise.resolve(); } }; } },
              writable: {},
            }),
          };
          this.sender = s;
          return s;
        }
        getTransceivers() { return [{ sender: this.sender, setCodecPreferences() {} }]; }
        async createAnswer() { return { type: 'answer', sdp: answerSdp }; }
        async setLocalDescription(d) { this.localDescription = d; }
        async getStats() { return new Map(); }
        close() { this.connectionState = 'closed'; }
      },
      RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=640033' }] }) },
      MediaStreamTrackGenerator: class { constructor() { this.writable = { getWriter: () => ({ write: async () => {}, abort: async () => {}, releaseLock() {} }) }; } stop() {} },
      MediaStream: class {},
      TransformStream: class { constructor(spec) { this.transform = spec.transform; } },
    },
  });
  t.after(() => sender.close());
  await sender.open();
  peerRef.onconnectionstatechange?.();
  await tick();

  // Frame 1 arrived with ~97 ms capture-to-JS lag (matching real macOS QHD VideoToolbox trace).
  sender.sample({ visibleRect: { width: 2560, height: 1440 } }, wallMs, 1);
  await tick();
  wallMs += 113.1; perfMs += 113.1;
  transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 90_000 }) }, { enqueue() {} });
  assert.equal(sent.filter(m => m.type === 'rtc-frame').length, 1);

  // Later frame arrives with minimal lag -> RTP delta (369 ms) exceeds encPerf - firstWrittenPerf (293.1 ms) by 75.9 ms.
  wallMs += 158.6; perfMs += 158.6;
  sender.sample({ visibleRect: { width: 2560, height: 1440 } }, wallMs, 1);
  await tick();
  wallMs += 21.4; perfMs += 21.4;
  transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp: 90_000 + 369 * 90 }) }, { enqueue() {} });
  assert.equal(sent.some(m => m.type === 'rtc-failed'), false, 'bounded Frame-1 pipeline lag must not trigger false clockInvalid');
  const framesAfterLag = sent.filter(m => m.type === 'rtc-frame');
  assert.equal(framesAfterLag.length, 2);
  assert.ok(framesAfterLag[1].captureMs <= wallMs, 'conservative captureMs never exceeds current wall clock');

  // Gen-2 reset still rejects delayed pre-reset Gen-1 frames and attests fresh Gen-2 frames cleanly.
  wallMs += 100; perfMs += 100;
  sender.onGeneration(2);
  wallMs += 50; perfMs += 50;
  sender.sample({ visibleRect: { width: 2560, height: 1440 } }, wallMs, 2);
  await tick();
  transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 90_000 + 375 * 90 }) }, { enqueue() {} });
  assert.equal(sent.filter(m => m.type === 'rtc-frame').length, 2, 'delayed Gen-1 frame rejected after cMin tightening');
  wallMs += 10; perfMs += 10;
  transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 90_000 + 520 * 90 }) }, { enqueue() {} });
  assert.equal(sent.filter(m => m.type === 'rtc-frame').length, 3, 'fresh Gen-2 frame attested');
  assert.equal(sent.filter(m => m.type === 'rtc-frame')[2].streamGeneration, 2);

  // Discontinuous SSRC / >250 ms future RTP jump still fails closed.
  wallMs += 10; perfMs += 10;
  transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp: 90_000 + 1_200 * 90 }) }, { enqueue() {} });
  assert.equal(sent.some(m => m.type === 'rtc-failed'), true, '>250 ms RTP jump still triggers fail()');
});

test('static screen keepalive keeps live capture fresh over >10s, handles reset on static screen, and stops on mute/end', async () => {
  const sent = [], encoders = [], pendingTimers = [];
  let clock = 2_000_000_000_000, perf = 0, pushFrame, timerSeq = 0;
  const listeners = new Map();
  const track = {
    readyState: 'live',
    muted: false,
    stopped: false,
    stop() { this.stopped = true; this.readyState = 'ended'; },
    getSettings: () => ({ cursor: 'always', width: 1280, height: 720 }),
    addEventListener(name, fn) { listeners.set(name, fn); },
  };
  class Encoder {
    static async isConfigSupported(config) { return { supported: config.bitrateMode === 'quantizer' }; }
    constructor({ output, error }) { this.output = output; this.error = error; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.encodes = []; encoders.push(this); }
    configure(config) { this.config = config; this.state = 'configured'; }
    encode(frame, options) {
      this.encodes.push({ timestamp: frame.timestamp, options });
      this.output({ type: options?.keyFrame ? 'key' : 'delta', timestamp: frame.timestamp, byteLength: 4, copyTo: dst => dst.set([1, 2, 3, 4]) });
    }
    close() { this.state = 'closed'; }
  }
  class FakeVideoFrame {
    constructor(src, opts) { this.src = src; this.timestamp = opts?.timestamp ?? src?.timestamp ?? 0; this.displayWidth = 1280; this.displayHeight = 720; this.closed = false; }
    close() { this.closed = true; }
  }
  class FakeCanvas {
    constructor(w, h) { this.width = w; this.height = h; this.draws = 0; }
    getContext() { return { drawImage: () => { this.draws++; } }; }
  }
  class Processor {
    constructor() {
      this.readable = { getReader: () => ({ read: () => new Promise(resolve => { pushFrame = value => resolve(value === undefined ? { done: true } : { value, done: false }); }), cancel() {} }) };
    }
  }
  const core = createCaptureCore({
    send: m => {
      sent.push(m);
      if (m.type === 'frame') void core.handle({ type: 'credit', sessionId: 's1', frameSequence: m.sequence, streamGeneration: m.streamGeneration, heldMs: 0 });
    },
    getDisplayMedia: async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
    VideoEncoder: Encoder, VideoFrame: FakeVideoFrame, OffscreenCanvas: FakeCanvas,
    MediaStreamTrackProcessor: Processor, writeScreenFrame, now: () => Math.round(clock), perf: () => perf,
    timers: {
      setTimeout: (fn, ms) => { const entry = { id: ++timerSeq, fn, at: perf + ms, cancelled: false }; pendingTimers.push(entry); return entry.id; },
      clearTimeout: id => { const entry = pendingTimers.find(t => t.id === id); if (entry) entry.cancelled = true; },
      setInterval: () => 0, clearInterval() {},
    },
  });
  const advanceTo = async targetPerf => {
    for (;;) {
      const next = pendingTimers.filter(t => !t.cancelled && t.at <= targetPerf).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      const delta = Math.max(0, next.at - perf);
      perf += delta; clock += delta;
      next.cancelled = true;
      next.fn();
      await tick();
    }
    if (targetPerf > perf) { const delta = targetPerf - perf; perf += delta; clock += delta; }
  };

  await core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['h264'], encode: { width: 1280, height: 720 }, fps: 30 });
  await tick();
  // Deliver ONE real frame, then leave the screen completely static for 12 seconds (>10s).
  let cloned;
  const firstFrame = { timestamp: 1000, displayWidth: 1280, displayHeight: 720, closed: false, clone() { cloned = new FakeVideoFrame(this, { timestamp: this.timestamp }); return cloned; }, close() { this.closed = true; } };
  pushFrame(firstFrame);
  await tick();
  assert.equal(sent.filter(m => m.type === 'frame').length, 1);

  await advanceTo(12_000);
  const emittedFrames = sent.filter(m => m.type === 'frame');
  const emittedCaptured = sent.filter(m => m.type === 'captured');
  assert.ok(emittedFrames.length >= Math.floor(12_000 / CAPTURE_KEEPALIVE_MS), `expected keepalive frames over 12s, got ${emittedFrames.length}`);
  assert.ok(emittedCaptured.length >= emittedFrames.length);
  assert.equal(cloned.closed, true, 'cloned OS capture frame is released once materialized to keepalive canvas');
  // Max gap between consecutive frame captureMs stays well inside 2000ms freshness window.
  for (let i = 1; i < emittedFrames.length; i++) {
    assert.ok(emittedFrames[i].captureMs - emittedFrames[i - 1].captureMs <= 1000, 'no freshness gap during 12s static screen');
  }

  // Reset (as on Start control) during a static screen promptly emits a keyframe for the new generation.
  const beforeReset = sent.filter(m => m.type === 'frame').length;
  await core.handle({ type: 'reset', sessionId: 's1', streamGeneration: 2, geometryRevision: 1 });
  await advanceTo(12_100);
  const gen2Frames = sent.filter(m => m.type === 'frame' && m.streamGeneration === 2);
  assert.ok(gen2Frames.length >= 1 && gen2Frames[0].key === true, 'static screen emits prompt keyframe on generation reset');
  assert.ok(sent.filter(m => m.type === 'frame').length > beforeReset);

  // A brief mute stops re-sending at once; an unmute inside the target's stale
  // window (SCREEN_FRAME_FRESH_MS + 500 ms of no captured heartbeat) resumes it
  // with the held picture, so a static screen keeps control across the blip.
  const framesBeforeBlip = sent.filter(m => m.type === 'frame').length;
  track.muted = true;
  listeners.get('mute')?.();
  await advanceTo(13_100);
  assert.equal(sent.filter(m => m.type === 'frame').length, framesBeforeBlip, 'muted capture track must not fabricate keepalive frames');
  track.muted = false;
  listeners.get('unmute')?.();
  await advanceTo(15_000);
  assert.ok(sent.filter(m => m.type === 'frame').length > framesBeforeBlip, 'unmuted live track resumes keepalive without a new real frame');
  const blipCaptured = sent.filter(m => m.type === 'captured');
  for (let i = 1; i < blipCaptured.length; i++) {
    assert.ok(blipCaptured[i].captureMs - blipCaptured[i - 1].captureMs < 2_500, 'brief mute stays inside the stale window');
  }

  // A track that stays muted never fabricates frames: the target's stale check
  // then ends control. (A capturer that stops while its track stays live and
  // unmuted is indistinguishable from the static screen above and is NOT
  // detected by the keepalive.)
  const framesBeforeMute = sent.filter(m => m.type === 'frame').length;
  track.muted = true;
  listeners.get('mute')?.();
  await advanceTo(20_000);
  assert.equal(sent.filter(m => m.type === 'frame').length, framesBeforeMute, 'muted capture track must not fabricate keepalive frames');

  // Ended track fails the session cleanly.
  track.readyState = 'ended';
  listeners.get('ended')?.();
  assert.equal(sent.at(-1).type, 'ended');
  assert.equal(sent.at(-1).reason, 'screen_capture_failed');
});

test('ScreenRtcSender Path 2 survives NTP wall-clock jumps without failing UDP', async t => {
  const sent = [];
  let seq = SCREEN_RTC_SEQUENCE_START, wallMs = 50_000, perfMs = 100, transformFn;
  class FakePeer {
    constructor() { this.iceGatheringState = 'complete'; this.connectionState = 'connected'; }
    async setRemoteDescription() {}
    addTrack() {
      const sender = {
        createEncodedStreams: () => ({
          readable: { pipeThrough(ts) { transformFn = ts.transform; return { pipeTo() { return Promise.resolve(); } }; } },
          writable: {},
        }),
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async () => {},
      };
      this.sender = sender;
      return sender;
    }
    getTransceivers() { return [{ sender: this.sender, setCodecPreferences() {} }]; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\na=sendonly\r\na=fingerprint:sha-256 ' + Array(32).fill('aa').join(':') + '\r\na=candidate:1 1 udp 1 127.0.0.1 9000 typ host\r\n' }; }
    async setLocalDescription(desc) { this.localDescription = desc; }
    async getStats() { return new Map(); }
    close() {}
  }
  const sender = new ScreenRtcSender({
    command: { sessionId: 's1', nonce: 'n'.repeat(43), mode: 'lan', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\na=recvonly\r\n' },
    send: msg => sent.push(msg), nextSequence: () => seq++, encode: { width: 1920, height: 1080 },
    profile: { quality: 'balanced', h264Only: false, fps: 60, bitrate: 2_500_000 }, streamGeneration: 1,
    VideoFrame: class { close() {} }, OffscreenCanvas: class { getContext() { return { drawImage() {} }; } },
    now: () => wallMs, perf: () => perfMs,
    rtcEnv: {
      RTCPeerConnection: FakePeer,
      MediaStreamTrackGenerator: class { constructor() { this.writable = { getWriter: () => ({ write: async () => {}, abort: async () => {} }) }; } stop() {} },
      MediaStream: class {}, TransformStream: class { constructor(tr) { this.transform = tr.transform; } },
      RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=640034' }] }) },
    },
  });
  t.after(() => sender.close());
  await sender.open();
  sender.sample({ visibleRect: { width: 1920, height: 1080 } }, wallMs, 1);
  await tick();
  wallMs += 10; perfMs += 10;
  transformFn({ type: 'key', getMetadata: () => ({ rtpTimestamp: 9000 }) }, { enqueue() {} });
  assert.equal(sent.filter(m => m.type === 'rtc-frame').length, 1);

  // Simulate a +5 second NTP wall-clock jump while monotonic perf advances 510 ms from Frame 1 capture.
  wallMs += 5_500; perfMs += 500;
  sender.sample({ visibleRect: { width: 1920, height: 1080 } }, wallMs, 1);
  await tick();
  wallMs += 10; perfMs += 10;
  transformFn({ type: 'delta', getMetadata: () => ({ rtpTimestamp: 9000 + 510 * 90 }) }, { enqueue() {} });
  assert.equal(sent.some(m => m.type === 'rtc-failed'), false, 'wall-clock jump must not fail UDP sender');
  assert.equal(sender.clockInvalid, false);
  const framesOut = sent.filter(m => m.type === 'rtc-frame');
  assert.equal(framesOut.length, 2);
  assert.equal(framesOut[1].captureMs, wallMs - 10, 'captureMs projects monotonic age onto current wall clock');
});

test('static screen keepalive feeds active UDP (rtcOnly) sender over >10s without dropping', async () => {
  const sent = [], pendingTimers = [], written = [];
  let clock = 2_000_000_000_000, perf = 0, pushFrame, timerSeq = 0;
  const track = {
    readyState: 'live', muted: false, stopped: false,
    stop() { this.stopped = true; this.readyState = 'ended'; },
    getSettings: () => ({ cursor: 'always', width: 1280, height: 720 }),
    addEventListener() {},
  };
  const rtcEnv = {
    RTCPeerConnection: class {
      constructor() { this.connectionState = 'connected'; this.iceGatheringState = 'complete'; this.transceivers = []; }
      async setRemoteDescription() {}
      addTrack(t) {
        const sender = { track: t, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {},
          createEncodedStreams: () => ({ readable: new ReadableStream({ start() {} }), writable: new WritableStream({ write() {} }) }) };
        this.transceivers.push({ sender, setCodecPreferences() {} });
        return sender;
      }
      getTransceivers() { return this.transceivers; }
      async createAnswer() { return { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\na=fingerprint:sha-256 ' + Array(32).fill('11').join(':') + '\r\na=candidate:1 1 udp 1 192.168.1.2 5555 typ host\n' }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async getStats() { return new Map(); }
      close() { this.connectionState = 'closed'; }
    },
    RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: 'video/VP8' }] }) },
    MediaStreamTrackGenerator: class {
      constructor() { this.writable = { getWriter: () => ({ write: async f => { written.push(f.timestamp); }, abort: async () => {} }) }; }
      stop() {}
    },
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    TransformStream,
  };
  class Encoder {
    static async isConfigSupported(config) { return { supported: config.bitrateMode === 'quantizer' }; }
    constructor({ output, error }) { this.output = output; this.error = error; this.state = 'unconfigured'; this.encodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    encode() {}
    close() { this.state = 'closed'; }
  }
  class FakeVideoFrame {
    constructor(src, opts) { this.src = src; this.timestamp = opts?.timestamp ?? src?.timestamp ?? 0; this.displayWidth = 1280; this.displayHeight = 720; this.visibleRect = { width: 1280, height: 720 }; }
    close() {}
  }
  class Processor {
    constructor() { this.readable = { getReader: () => ({ read: () => new Promise(r => { pushFrame = v => r({ value: v, done: false }); }), cancel() {} }) }; }
  }
  const core = createCaptureCore({
    send: m => sent.push(m),
    getDisplayMedia: async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
    VideoEncoder: Encoder, VideoFrame: FakeVideoFrame,
    OffscreenCanvas: class { constructor(w, h) { this.width = w; this.height = h; } getContext() { return { drawImage() {} }; } },
    MediaStreamTrackProcessor: Processor, writeScreenFrame, now: () => Math.round(clock), perf: () => perf, rtcEnv,
    timers: {
      setTimeout: (fn, ms) => { const entry = { id: ++timerSeq, fn, at: perf + ms, cancelled: false }; pendingTimers.push(entry); return entry.id; },
      clearTimeout: id => { const entry = pendingTimers.find(t => t.id === id); if (entry) entry.cancelled = true; },
      setInterval: () => 0, clearInterval() {},
    },
  });
  const advanceTo = async targetPerf => {
    for (;;) {
      const next = pendingTimers.filter(t => !t.cancelled && t.at <= targetPerf).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      const delta = Math.max(0, next.at - perf);
      perf += delta; clock += delta;
      next.cancelled = true;
      next.fn();
      await tick();
    }
    if (targetPerf > perf) { const delta = targetPerf - perf; perf += delta; clock += delta; }
  };

  await core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['vp8'], encode: { width: 1280, height: 720 }, fps: 30 });
  const nonce = 'r'.repeat(43);
  await core.handle({ type: 'rtc-offer', sessionId: 's1', nonce, mode: 'lan', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\na=fingerprint:sha-256 ' + Array(32).fill('22').join(':') + '\r\na=candidate:1 1 udp 1 192.168.1.3 5555 typ host\n' });
  await tick();
  await core.handle({ type: 'rtc-activate', sessionId: 's1', nonce });
  // One initial frame, then 12 seconds of static screen on UDP-only (`rtcOnly: true`).
  const epoch = 560_000_000_000;
  pushFrame({ timestamp: epoch, displayWidth: 1280, displayHeight: 720, visibleRect: { width: 1280, height: 720 }, clone() { return new FakeVideoFrame(this, { timestamp: epoch }); }, close() {} });
  await tick();
  await advanceTo(12_000);
  await core.handle({ type: 'stop', sessionId: 's1' });
  assert.ok(written.length >= Math.floor(12_000 / CAPTURE_KEEPALIVE_MS), `expected UDP keepalive samples over 12s, got ${written.length}`);
  assert.equal(written[0], epoch, 'keep the original TimeTicks epoch through the UDP generator');
  assert.equal(written[1], epoch + CAPTURE_KEEPALIVE_MS * 1000, 'the canvas keepalive follows the OS frame');
  assert.ok(written.every((pts, i) => !i || pts > written[i - 1]));
  assert.equal(sent.some(m => m.type === 'rtc-failed'), false);
});

test('static screen keepalive preserves coherent monotonic timestamps across track-relative and large TimeTicks epochs', async () => {
  const runScenario = async ({ initialPerf, firstFrameTs, postKeepaliveRealTs }) => {
    const sent = [], encoders = [], pendingTimers = [];
    let clock = 2_000_000_000_000, perf = initialPerf, pushFrame, timerSeq = 0;
    const track = {
      readyState: 'live', muted: false, stopped: false,
      stop() { this.stopped = true; this.readyState = 'ended'; },
      getSettings: () => ({ cursor: 'always', width: 1280, height: 720 }),
      addEventListener() {},
    };
    class Encoder {
      static async isConfigSupported(config) { return { supported: config.bitrateMode === 'variable' }; }
      constructor({ output, error }) { this.output = output; this.error = error; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.encodes = []; encoders.push(this); }
      configure(config) { this.config = config; this.state = 'configured'; }
      encode(frame, options) {
        this.encodes.push({ timestamp: frame.timestamp, options });
        this.output({ type: options?.keyFrame ? 'key' : 'delta', timestamp: frame.timestamp, byteLength: 4, copyTo: dst => dst.set([1, 2, 3, 4]) });
      }
      close() { this.state = 'closed'; }
    }
    class FakeVideoFrame {
      constructor(src, opts) { this.src = src; this.timestamp = opts?.timestamp ?? src?.timestamp ?? 0; this.displayWidth = 1280; this.displayHeight = 720; this.closed = false; }
      close() { this.closed = true; }
    }
    class FakeCanvas {
      constructor(w, h) { this.width = w; this.height = h; }
      getContext() { return { drawImage() {} }; }
    }
    class Processor {
      constructor() {
        this.readable = { getReader: () => ({ read: () => new Promise(resolve => { pushFrame = value => resolve(value === undefined ? { done: true } : { value, done: false }); }), cancel() {} }) };
      }
    }
    const core = createCaptureCore({
      send: m => {
        sent.push(m);
        if (m.type === 'frame') void core.handle({ type: 'credit', sessionId: 's1', frameSequence: m.sequence, streamGeneration: m.streamGeneration, heldMs: 0 });
      },
      getDisplayMedia: async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
      VideoEncoder: Encoder, VideoFrame: FakeVideoFrame, OffscreenCanvas: FakeCanvas,
      MediaStreamTrackProcessor: Processor, writeScreenFrame, now: () => Math.round(clock), perf: () => perf,
      timers: {
        setTimeout: (fn, ms) => { const entry = { id: ++timerSeq, fn, at: perf + ms, cancelled: false }; pendingTimers.push(entry); return entry.id; },
        clearTimeout: id => { const entry = pendingTimers.find(t => t.id === id); if (entry) entry.cancelled = true; },
        setInterval: () => 0, clearInterval() {},
      },
    });
    const advanceBy = async deltaMs => {
      const targetPerf = perf + deltaMs;
      for (;;) {
        const next = pendingTimers.filter(t => !t.cancelled && t.at <= targetPerf).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        const step = Math.max(0, next.at - perf);
        perf += step; clock += step;
        next.cancelled = true;
        next.fn();
        await tick();
      }
      if (targetPerf > perf) { const rem = targetPerf - perf; perf += rem; clock += rem; }
    };

    await core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['h264'], encode: { width: 1280, height: 720 }, fps: 30 });
    await tick();
    pushFrame(new FakeVideoFrame(null, { timestamp: firstFrameTs }));
    await tick();
    // Two keepalive intervals (1500 ms total static screen).
    await advanceBy(1600);
    // Then a real frame arrives 100 ms later.
    await advanceBy(100);
    pushFrame(new FakeVideoFrame(null, { timestamp: postKeepaliveRealTs }));
    await tick();
    await core.handle({ type: 'stop', sessionId: 's1' });
    return { timestamps: encoders[0].encodes.map(e => e.timestamp), framesSent: sent.filter(m => m.type === 'frame').length };
  };

  // 1. Track-relative timestamps starting at 1000 us while perfNow is already 50_000 ms (50_000_000 us),
  //    followed by a real frame whose track-relative timestamp is slightly behind the last keepalive.
  const trackRel = await runScenario({ initialPerf: 50_000, firstFrameTs: 1_000, postKeepaliveRealTs: 1_450_000 });
  assert.equal(trackRel.timestamps.length, 4);
  assert.equal(trackRel.framesSent, 4);
  assert.equal(trackRel.timestamps[0], 1_000);
  assert.equal(trackRel.timestamps[1], 751_000, 'keepalive stays on track-relative epoch (+750 ms, not perfNow*1000)');
  assert.equal(trackRel.timestamps[2], 1_501_000, 'second keepalive advances by +750 ms');
  assert.ok(trackRel.timestamps[3] > trackRel.timestamps[2], 'real frame after keepalive never jumps backwards in PTS');

  // 2. Large OS-uptime TimeTicks timestamps (86_400_000_000 us >> perfNow * 1000):
  //    keepalives advance by true elapsed 750_000 us (NOT +1000 us / 1000 fps rate-control distortion).
  const ticksBase = 86_400_000_000;
  const timeTicks = await runScenario({ initialPerf: 100, firstFrameTs: ticksBase, postKeepaliveRealTs: ticksBase + 1_700_000 });
  assert.equal(timeTicks.timestamps.length, 4);
  assert.equal(timeTicks.framesSent, 4);
  assert.equal(timeTicks.timestamps[1] - timeTicks.timestamps[0], 750_000);
  assert.equal(timeTicks.timestamps[2] - timeTicks.timestamps[1], 750_000);
  assert.equal(timeTicks.timestamps[3], ticksBase + 1_700_000);
});

test('a transport reset during native measurement permits only a fresh comparison for the same display', async () => {
  for (const behavior of ['same', 'other display', 'second reset']) {
    const b = browser({ claimSurface: (_, token) => {
      assert.equal(token, 'fresh');
      return { readyState: 'live', read: () => new Promise(() => {}), stop() {} };
    } });
    b.track.readyState = 'live';
    await start(b, { fps: 60, probeSurface: true, profile: { quality: 'sharp', h264Only: true } });
    for (let i = 0; i < 36; i++) { b.advance(34); b.push(b.frame()); await tick(); }
    assert.equal(b.sent.filter(m => m.type === 'surface-probe').length, 1);
    await b.core.handle({ type: 'reset', sessionId: 's1', streamGeneration: 2, geometryRevision: behavior === 'other display' ? 2 : 1 });
    await b.core.handle({ type: 'surface-switch', sessionId: 's1', token: 'retired' });
    assert.equal(b.sent.at(-1).type, 'surface-decline');
    assert.equal(b.sent.at(-1).recheck === true, behavior !== 'other display');
    assert.equal(b.track.stopped, false);
    if (behavior !== 'other display') {
      await b.core.handle({ type: 'surface-switch', sessionId: 's1', token: 'retired' });
      assert.equal(b.sent.at(-1).type, 'surface-decline');
      assert.equal(b.sent.at(-1).recheck, undefined);
      assert.equal(b.track.stopped, false);
      if (behavior === 'second reset') await b.core.handle({ type: 'reset', sessionId: 's1', streamGeneration: 3, geometryRevision: 1 });
      await b.core.handle({ type: 'surface-switch', sessionId: 's1', token: 'fresh' });
      assert.equal(b.sent.at(-1).type, behavior === 'same' ? 'capture-backend' : 'surface-decline');
      assert.equal(b.sent.at(-1).recheck, undefined);
      assert.equal(b.track.stopped, behavior === 'same');
    }
    await b.core.handle({ type: 'stop', sessionId: 's1' });
  }
});

for (const behavior of ['slow', 'recovered', 'idle', 'fast', 'reset', 'lost binding', 'separate pointer']) {
  test('surface comparison preserves an admitted session and its encoder: ' + behavior, async () => {
    let accept;
    const surface = { readyState: 'live', stopped: false, stop() { this.stopped = true; },
      read: () => new Promise(resolve => { accept = value => resolve({ value }); }) };
    const b = browser({ claimSurface: (sessionId, token) => {
      assert.equal(sessionId, 's1');
      assert.equal(token, 'current');
      if (behavior === 'lost binding') throw new Error('screen_surface_unavailable');
      return surface;
    } });
    b.track.readyState = 'live';
    if (behavior === 'separate pointer') {
      b.track.applyConstraints = async () => {};
      b.track.getCapabilities = () => ({ cursor: ['never', 'always'] });
    }
    await start(b, { fps: 60, probeSurface: true, profile: { quality: 'qhd', h264Only: true } });
    const push = async ms => { b.advance(ms); b.push(b.frame()); await tick(); };
    for (let i = 0; i < 74; i++) await push(behavior === 'idle' ? 500 : behavior === 'fast' ? 17 : 34);
    const slow = !['fast', 'idle', 'separate pointer'].includes(behavior);
    assert.equal(b.sent.filter(m => m.type === 'surface-probe').length, Number(slow));
    if (behavior === 'recovered') for (let i = 0; i < 62; i++) await push(17);
    if (behavior === 'reset') await b.core.handle({ type: 'reset', sessionId: 's1', streamGeneration: 2, geometryRevision: 1 });
    const previous = b.core.sessions.get('s1').encoder;
    await b.core.handle({ type: 'surface-switch', sessionId: 's1', token: 'current' });
    const selected = behavior === 'slow';
    assert.equal(b.sent.at(-1).type, selected ? 'capture-backend' : 'surface-decline');
    assert.equal(b.track.stopped, selected);
    assert.equal(b.core.sessions.get('s1').encoder, previous);
    if (selected) {
      const stale = b.frame();
      b.push(stale);
      await tick();
      assert.equal(stale.closed, true);
      const session = b.core.sessions.get('s1');
      const previousTs = session.lastFrameTimestamp;
      b.advance(16);
      const nativeTs = 86_400_000_000;
      accept({ ...b.frame(), timestamp: nativeTs });
      await tick();
      assert.equal(b.sent.at(-1).type, 'captured');
      assert.equal(session.lastFrameTimestamp, previousTs + 16_000);
      b.advance(18);
      accept({ ...b.frame(), timestamp: nativeTs + 16_667 });
      await tick();
      assert.equal(session.lastFrameTimestamp, previousTs + 16_000 + 16_667);
    }
    await b.core.handle({ type: 'stop', sessionId: 's1' });
    assert.equal(surface.stopped, selected);
    assert.ok(!b.sent.some(m => m.type === 'ended'));
  });
}
test('a faster capture ramps up on adaptive paths and steps up directly on healthy LAN', async () => {
  for (const tripped of [undefined, true, false]) {
    let now = 0;
    const sender = new ScreenRtcSender({
      command: {}, encode: { width: 2560, height: 1440 }, profile: { h264Only: true, fps: 60 },
      VideoFrame: class { close() {} }, perf: () => now,
    });
    sender.peer = { connectionState: 'connected' };
    sender.writer = { write: async () => {} };
    if (tripped !== undefined) sender.lanGuard = { state: { tripped } };
    sender.onCaptureSwitch(30);
    for (const [at, target] of [[0, 30], [1200, 45], [2400, 60]]) {
      now = tripped ? at * 2 : at;
      sender.sample({ visibleRect: sender.encode }, now, 1);
      await tick();
      const fps = 1000 / (sender.nextSampleAt - now);
      assert.ok(Math.abs(fps - (tripped === false ? 60 : target)) < 0.01);
    }
    assert.equal(sender.captureRamp, undefined);
  }
});
