import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createCaptureCore } from '../screen-capture-core.mjs';
import { ScreenCaptureHost, CAPTURE_PORT_CHANNEL } from '../screen-capture-host.mjs';
import { ScreenIndicator } from '../screen-indicator.mjs';
import { ScreenService, screenAudioCaptureSupported } from '../screen-service.mjs';
import { installDesktopLifecycle } from '../lifecycle.mjs';
import { writeScreenFrame } from '../../../src/client-protocol/screen-wire.ts';
import { SCREEN_CONTROL_QUALITY_CAPABILITY } from '../../../src/client-protocol/remote-screen.ts';
import { SCREEN_RTC_AUDIO_CONTROL_CAPABILITY, SCREEN_RTC_AUDIO_FEATURE, SCREEN_RTC_CONTROL_CAPABILITY } from '../../../src/client-protocol/screen-rtc.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));

function electronCaptureFake() {
  const windows = [];
  let displayMediaHandler;
  let permissionCheck;
  let permissionRequest;
  const ses = {
    webRequest: { onBeforeRequest() {} },
    protocol: { isProtocolHandled: async () => false, handle() {}, unhandle() {} },
    setPermissionCheckHandler(fn) { permissionCheck = fn; },
    setPermissionRequestHandler(fn) { permissionRequest = fn; },
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler(fn) { displayMediaHandler = fn; },
    on() {},
    removeListener() {},
  };
  class Port extends EventEmitter {
    constructor(peer) { super(); this.peer = peer; this.closed = false; }
    start() {}
    postMessage(data) { if (!this.closed) this.peer.emit('message', { data }); }
    close() { this.closed = true; }
  }
  class MessageChannelMain {
    constructor() {
      const a = new Port(), b = new Port();
      a.peer = b; b.peer = a;
      this.port1 = a; this.port2 = b;
    }
  }
  class BrowserWindow {
    constructor() {
      this.destroyed = false;
      this.sentToPage = [];
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { processId: 10, routingId: 20 },
        setWindowOpenHandler() {},
        postMessage: (channel, _msg, ports) => {
          if (channel === CAPTURE_PORT_CHANNEL) {
            this.page = ports[0];
            this.page.on('message', ({ data }) => {
              this.sentToPage.push(data);
              this.onPage?.(data);
            });
            queueMicrotask(() => this.page.postMessage({ type: 'ready' }));
          }
        },
      });
      windows.push(this);
    }
    loadURL() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  return {
    electron: { BrowserWindow, MessageChannelMain, session: { fromPartition: () => ses } },
    windows,
    get displayMediaHandler() { return displayMediaHandler; },
    get permissionCheck() { return permissionCheck; },
    get permissionRequest() { return permissionRequest; },
  };
}

test('screenAudioCaptureSupported: Windows and macOS 14.2+ supported, older macOS and Linux unsupported', () => {
  assert.equal(screenAudioCaptureSupported('win32', '10.0.22631'), true);
  assert.equal(screenAudioCaptureSupported('darwin', '22.0.0'), false);
  assert.equal(screenAudioCaptureSupported('darwin', '23.1.0'), false);
  assert.equal(screenAudioCaptureSupported('darwin', '23.2.0'), true);
  assert.equal(screenAudioCaptureSupported('darwin', '24.0.0'), true);
  assert.equal(screenAudioCaptureSupported('darwin', '27.2.0'), true);
  assert.equal(screenAudioCaptureSupported('darwin', '21.6.0'), false);
  assert.equal(screenAudioCaptureSupported('linux', '6.8.0'), false);
});

test('ScreenCaptureHost refuses unsolicited audio requests and grants plain loopback only when authorized', async () => {
  const fake = electronCaptureFake();
  const messages = [];
  const host = new ScreenCaptureHost({
    electron: fake.electron,
    root: '/x',
    preload: '/p.cjs',
    resolveSource: async () => ({ id: 'screen:1:0' }),
    onMessage: m => messages.push(m),
    onGone() {},
  });

  const startPromise = host.start({ sessionId: 's1', display: { id: 'd1', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 640, height: 360 } });
  await tick();
  const win = fake.windows[0];
  const frame = win.webContents.mainFrame;

  // Permission check refuses audio before explicit audio authorization.
  assert.equal(fake.permissionCheck(win.webContents, 'display-capture', 'tarobot-screen://capture', { requestingOrigin: 'tarobot-screen://capture', mediaTypes: ['video'] }), true);
  assert.equal(fake.permissionCheck(win.webContents, 'display-capture', 'tarobot-screen://capture', { requestingOrigin: 'tarobot-screen://capture', mediaTypes: ['video', 'audio'] }), false);

  // Unsolicited audioRequested during video start is strictly refused.
  let deniedGrant;
  fake.displayMediaHandler({ frame, audioRequested: true }, g => { deniedGrant = g; });
  assert.deepEqual(deniedGrant, {});

  // Normal video-only request succeeds with video only.
  let videoGrant;
  fake.displayMediaHandler({ frame, audioRequested: false }, g => { videoGrant = g; });
  assert.deepEqual(videoGrant, { video: { id: 'screen:1:0' } });

  win.page.postMessage({ type: 'started', sessionId: 's1' });
  await startPromise;

  // Still refuses unsolicited audio request after session started.
  let unsolicited;
  fake.displayMediaHandler({ frame, audioRequested: true }, g => { unsolicited = g; });
  assert.deepEqual(unsolicited, {});

  // Authorized grant -> audio: 'loopback' (never 'loopbackWithMute'; the target's speakers are left alone).
  win.onPage = data => {
    if (data.type === 'audio' && data.enabled) {
      assert.equal(fake.permissionCheck(win.webContents, 'display-capture', 'tarobot-screen://capture', { requestingOrigin: 'tarobot-screen://capture', mediaTypes: ['video', 'audio'] }), true);
      // Armed loopback never opens the microphone ('media' audio).
      assert.equal(fake.permissionCheck(win.webContents, 'media', 'tarobot-screen://capture', { requestingOrigin: 'tarobot-screen://capture', mediaTypes: ['audio'] }), false);
      assert.equal(fake.permissionCheck(win.webContents, 'media', 'tarobot-screen://capture', { requestingOrigin: 'tarobot-screen://capture', mediaTypes: ['video', 'audio'] }), false);
      assert.equal(fake.permissionCheck(win.webContents, 'media', 'tarobot-screen://capture', { requestingOrigin: 'tarobot-screen://capture', mediaTypes: ['video'] }), true);
      let grant;
      fake.displayMediaHandler({ frame, audioRequested: true }, g => { grant = g; });
      assert.equal('muteLocal' in data, false);
      assert.deepEqual(grant, { video: { id: 'screen:1:0' }, audio: 'loopback' });
      // A second immediate request without re-authorization is refused.
      let second;
      fake.displayMediaHandler({ frame, audioRequested: true }, g => { second = g; });
      assert.deepEqual(second, {});
      win.page.postMessage({ type: 'audio-state', sessionId: 's1', active: true, audioSeq: data.audioSeq });
    }
  };
  const loopbackResult = await host.setAudio('s1', { enabled: true });
  assert.equal(loopbackResult.active, true);

  // Disabling sends audio enabled: false (with monotonic audioSeq) and revokes audio permission check.
  const offResult = await host.setAudio('s1', { enabled: false });
  assert.equal(offResult.active, false);
  assert.equal(fake.permissionCheck(win.webContents, 'display-capture', 'tarobot-screen://capture', { requestingOrigin: 'tarobot-screen://capture', mediaTypes: ['video', 'audio'] }), false);
  const lastAudioMsg = win.sentToPage.at(-1);
  assert.equal(lastAudioMsg.type, 'audio');
  assert.equal(lastAudioMsg.sessionId, 's1');
  assert.equal(lastAudioMsg.enabled, false);
  assert.equal('muteLocal' in lastAudioMsg, false);
  assert.equal(typeof lastAudioMsg.audioSeq, 'number');

  host.close();
});

test('createCaptureCore does not block pause/credit/audio-off behind pending getDisplayMedia and settles paused audio immediately', async () => {
  const sent = [];
  const rtcConfigs = [];
  const videoTrack = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ cursor: 'always', width: 640, height: 360 }), addEventListener() {} };
  class Encoder {
    static async isConfigSupported(config) { return { supported: config.bitrateMode === 'quantizer' }; }
    constructor() { this.state = 'unconfigured'; this.encodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    encode() {}
    close() { this.state = 'closed'; }
  }
  class Processor {
    constructor() { this.readable = { getReader: () => ({ read: () => new Promise(() => {}), cancel() {} }) }; }
  }
  const rtcEnv = {
    RTCPeerConnection: class {
      constructor(cfg) {
        rtcConfigs.push(cfg);
        this.iceGatheringState = 'complete';
        this.connectionState = 'connected';
        this.videoTx = { sender: { createEncodedStreams: () => ({ readable: { pipeThrough: () => ({ pipeTo: () => Promise.resolve() }) }, writable: {} }), getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} }, setCodecPreferences() {} };
        this.audioTx = { receiver: { track: { kind: 'audio' } }, sender: { replaceTrack: async () => {}, setStreams() {}, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} }, direction: 'recvonly', setCodecPreferences() {} };
      }
      setRemoteDescription = async () => {};
      addTrack = () => this.videoTx.sender;
      getTransceivers = () => [this.videoTx, this.audioTx];
      createAnswer = async () => ({
        type: 'answer',
        sdp: ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=sendonly', `a=fingerprint:sha-256 ${Array(32).fill('00').join(':')}`, 'a=candidate:1 1 udp 123 127.0.0.1 5555 typ host', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', `a=${this.audioTx.direction}`, `a=fingerprint:sha-256 ${Array(32).fill('00').join(':')}`].join('\n'),
      });
      setLocalDescription = async desc => { this.localDescription = desc; };
      close() {}
    },
    RTCRtpSender: { getCapabilities: kind => ({ codecs: kind === 'audio' ? [{ mimeType: 'audio/opus' }] : [{ mimeType: 'video/VP8' }] }) },
    MediaStreamTrackGenerator: class { constructor() { this.writable = { getWriter: () => ({ write: async () => {}, abort: async () => {} }) }; } stop() {} },
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    TransformStream: class { constructor() {} },
  };

  let resolvePendingAudio;
  let audioCalls = 0;
  const core = createCaptureCore({
    send: m => sent.push(m),
    getDisplayMedia: constraints => {
      if (!constraints.audio) return Promise.resolve({ getVideoTracks: () => [videoTrack], getAudioTracks: () => [], getTracks: () => [videoTrack] });
      audioCalls++;
      return new Promise(resolve => { resolvePendingAudio = resolve; });
    },
    VideoEncoder: Encoder,
    VideoFrame: class { constructor() { this.close = () => {}; } },
    OffscreenCanvas: class { getContext() { return { drawImage() {} }; } },
    MediaStreamTrackProcessor: Processor,
    writeScreenFrame,
    rtcEnv,
    timers: { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} },
  });

  await core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['vp8'], encode: { width: 640, height: 360 }, fps: 15 });
  const nonce = 'n'.repeat(43);
  await core.handle({ type: 'rtc-offer', sessionId: 's1', nonce, mode: 'lan', sdp: 'v=0', audioAllowed: true });
  await tick();
  assert.equal(rtcConfigs[0]?.bundlePolicy, 'max-bundle');

  // 1. Trigger audio enable whose getDisplayMedia hangs indefinitely.
  await core.handle({ type: 'audio', sessionId: 's1', enabled: true, audioSeq: 1 });
  assert.equal(audioCalls, 1);

  // Subsequent commands (credit, audio:false, pause) MUST execute immediately without blocking behind getDisplayMedia!
  let audioOffRan = false;
  let pauseRan = false;
  await core.handle({ type: 'credit', sessionId: 's1', frameSequence: 1, streamGeneration: 1 });
  await core.handle({ type: 'audio', sessionId: 's1', enabled: false, audioSeq: 2 }).then(() => { audioOffRan = true; });
  assert.equal(audioOffRan, true);

  // Now resolve the hung getDisplayMedia -> its late tracks must be stopped immediately and NO stale active:true sent!
  const lateAudioTrack = { stopped: false, readyState: 'live', stop() { this.stopped = true; } };
  const lateVideoTrack = { stopped: false, stop() { this.stopped = true; } };
  resolvePendingAudio({ getVideoTracks: () => [lateVideoTrack], getAudioTracks: () => [lateAudioTrack], getTracks: () => [lateVideoTrack, lateAudioTrack] });
  await tick();
  assert.equal(lateAudioTrack.stopped, true);
  assert.equal(lateVideoTrack.stopped, true);
  assert.equal(sent.some(m => m.type === 'audio-state' && m.active === true), false);

  // 2. Enabling audio while paused (or missing session) emits audio-state immediately without hanging!
  await core.handle({ type: 'pause', sessionId: 's1', paused: true, streamGeneration: 2 }).then(() => { pauseRan = true; });
  assert.equal(pauseRan, true);
  sent.length = 0;
  await core.handle({ type: 'audio', sessionId: 's1', enabled: true, audioSeq: 3 });
  assert.deepEqual(sent.at(-1), { type: 'audio-state', sessionId: 's1', active: false, reason: 'screen_audio_udp_required', audioSeq: 3, mediaRequested: false });

  await core.handle({ type: 'audio', sessionId: 'missing', enabled: true, audioSeq: 4 });
  assert.deepEqual(sent.at(-1), { type: 'audio-state', sessionId: 'missing', active: false, reason: 'screen_audio_udp_required', audioSeq: 4, mediaRequested: false });

  await core.handle({ type: 'stop', sessionId: 's1' });
});

test('ScreenCaptureHost correlates audioSeq on rapid OFF->ON, handles paused/no-op fast paths, and protects second session after timeout', async () => {
  const fake = electronCaptureFake();
  const forwarded = [];
  const host = new ScreenCaptureHost({
    electron: fake.electron,
    root: '/x',
    preload: '/p.cjs',
    resolveSource: async display => ({ id: `screen:${display.id}:0` }),
    onMessage: m => forwarded.push(m),
    onGone() {},
    startTimeoutMs: 40,
  });

  // Start s1 and s2.
  const s1Start = host.start({ sessionId: 's1', display: { id: '1', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 640, height: 360 } });
  await tick();
  const win = fake.windows[0];
  const frame = win.webContents.mainFrame;
  fake.displayMediaHandler({ frame, audioRequested: false }, () => {});
  win.page.postMessage({ type: 'started', sessionId: 's1' });
  await s1Start;

  const s2Start = host.start({ sessionId: 's2', display: { id: '2', revision: 1 }, streamGeneration: 1, codecs: ['h264'], encode: { width: 640, height: 360 } });
  await tick();
  fake.displayMediaHandler({ frame, audioRequested: false }, () => {});
  win.page.postMessage({ type: 'started', sessionId: 's2' });
  await s2Start;

  // 1. Rapid OFF -> ON: delayed audio-state from earlier OFF must NOT kill the newer ON request!
  let offSeq;
  let onSeq;
  win.onPage = data => {
    if (data.type === 'audio' && data.sessionId === 's1' && !data.enabled) offSeq = data.audioSeq;
    if (data.type === 'audio' && data.sessionId === 's1' && data.enabled) onSeq = data.audioSeq;
  };
  await host.setAudio('s1', { enabled: false });
  assert.equal(typeof offSeq, 'number');

  const onPromise = host.setAudio('s1', { enabled: true });
  await tick();
  assert.ok(onSeq > offSeq);

  // Deliver delayed OFF audio-state AFTER ON has already armed #pendingAudio and #audioWaiters.
  forwarded.length = 0;
  win.page.postMessage({ type: 'audio-state', sessionId: 's1', active: false, audioSeq: offSeq });
  await tick();
  assert.equal(forwarded.length, 0, 'stale OFF audio-state must not be forwarded to ScreenService');

  // Now renderer runs ON getDisplayMedia -> #pendingAudio MUST still be intact!
  let onGrant;
  fake.displayMediaHandler({ frame, audioRequested: true }, g => { onGrant = g; });
  assert.deepEqual(onGrant, { video: { id: 'screen:1:0' }, audio: 'loopback' });
  win.page.postMessage({ type: 'audio-state', sessionId: 's1', active: true, audioSeq: onSeq });
  assert.equal((await onPromise).active, true);

  // 2. Duplicate no-op setAudio skips re-arming #pendingAudio and does not corrupt #discardAudio.
  const sentBeforeNoop = win.sentToPage.length;
  const noopRes = await host.setAudio('s1', { enabled: true });
  assert.deepEqual(noopRes, { active: true });
  assert.equal(win.sentToPage.length, sentBeforeNoop);

  // 3. Paused session settles immediately without waiting startTimeoutMs.
  host.pause('s1', true, 2);
  const pausedRes = await host.setAudio('s1', { enabled: true });
  assert.deepEqual(pausedRes, { active: false, reason: 'screen_audio_udp_required' });
  host.pause('s1', false, 3);

  // 4. Timeout on s1 increments #discardAudio so s1's late getDisplayMedia cannot steal s2's #pendingAudio!
  win.onPage = () => {};
  const timedOutS1 = await host.setAudio('s1', { enabled: true });
  assert.deepEqual(timedOutS1, { active: false, reason: 'screen_audio_capture_failed' });

  // Start valid setAudio on s2 (arms #pendingAudio for screen:2:0).
  let s2Seq;
  win.onPage = data => {
    if (data.type === 'audio' && data.sessionId === 's2' && data.enabled) s2Seq = data.audioSeq;
  };
  const s2AudioPromise = host.setAudio('s2', { enabled: true });
  await tick();
  assert.equal(typeof s2Seq, 'number');

  // Late getDisplayMedia from timed-out s1 arrives first -> MUST be discarded ({}), NOT granted s2's source!
  let lateS1Grant;
  fake.displayMediaHandler({ frame, audioRequested: true }, g => { lateS1Grant = g; });
  assert.deepEqual(lateS1Grant, {});

  // Real getDisplayMedia for s2 arrives next -> receives s2's proper loopback grant!
  let s2Grant;
  fake.displayMediaHandler({ frame, audioRequested: true }, g => { s2Grant = g; });
  assert.deepEqual(s2Grant, { video: { id: 'screen:2:0' }, audio: 'loopback' });
  win.page.postMessage({ type: 'audio-state', sessionId: 's2', active: true, audioSeq: s2Seq });
  assert.equal((await s2AudioPromise).active, true);

  host.close();
});

test('createCaptureCore keeps video audio:false, captures audio on demand, isolates audio failures, and tears down cleanly', async () => {
  const sent = [];
  const calls = [];
  const replacedTracks = [];
  let audioFailure = false;
  let lastAudioTrack;
  let lastDummyVideoTrack;

  const videoTrack = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ cursor: 'always', width: 640, height: 360 }), addEventListener() {} };
  class Encoder {
    static async isConfigSupported(config) { return { supported: config.bitrateMode === 'quantizer' }; }
    constructor() { this.state = 'unconfigured'; this.encodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    encode() {}
    close() { this.state = 'closed'; }
  }
  class Processor {
    constructor() { this.readable = { getReader: () => ({ read: () => new Promise(() => {}), cancel() {} }) }; }
  }

  const audioSender = {
    replaceTrack: async track => { replacedTracks.push(track); },
    setStreams() {},
    getParameters: () => ({ encodings: [{}] }),
    setParameters: async () => {},
  };
  const rtcEnv = {
    RTCPeerConnection: class {
      constructor() {
        this.iceGatheringState = 'complete';
        this.connectionState = 'connected';
        this.videoTx = { sender: { createEncodedStreams: () => ({ readable: { pipeThrough: () => ({ pipeTo: () => Promise.resolve() }) }, writable: {} }), getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} }, setCodecPreferences() {} };
        this.audioTx = { receiver: { track: { kind: 'audio' } }, sender: audioSender, direction: 'recvonly', setCodecPreferences() {} };
      }
      setRemoteDescription = async () => {};
      addTrack = () => this.videoTx.sender;
      getTransceivers = () => [this.videoTx, this.audioTx];
      createAnswer = async () => ({
        type: 'answer',
        sdp: [
          'v=0',
          'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=sendonly', `a=fingerprint:sha-256 ${Array(32).fill('00').join(':')}`,
          'a=candidate:1 1 udp 123 127.0.0.1 5555 typ host',
          'm=audio 9 UDP/TLS/RTP/SAVPF 111', `a=${this.audioTx.direction}`, `a=fingerprint:sha-256 ${Array(32).fill('00').join(':')}`,
        ].join('\n'),
      });
      setLocalDescription = async desc => { this.localDescription = desc; };
      close() {}
    },
    RTCRtpSender: { getCapabilities: kind => ({ codecs: kind === 'audio' ? [{ mimeType: 'audio/opus' }] : [{ mimeType: 'video/VP8' }] }) },
    MediaStreamTrackGenerator: class { constructor() { this.writable = { getWriter: () => ({ write: async () => {}, abort: async () => {} }) }; } stop() {} },
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    TransformStream: class { constructor() {} },
  };

  const core = createCaptureCore({
    send: m => sent.push(m),
    getDisplayMedia: async constraints => {
      calls.push(constraints);
      if (!constraints.audio) return { getVideoTracks: () => [videoTrack], getAudioTracks: () => [], getTracks: () => [videoTrack] };
      if (audioFailure) throw new Error('NotAllowedError');
      const listeners = {};
      lastDummyVideoTrack = { stopped: false, stop() { this.stopped = true; } };
      lastAudioTrack = {
        kind: 'audio', readyState: 'live', stopped: false,
        stop() { this.stopped = true; this.readyState = 'ended'; },
        addEventListener(name, fn) { listeners[name] = fn; },
        emitEnded() { this.readyState = 'ended'; listeners.ended?.(); },
      };
      return { getVideoTracks: () => [lastDummyVideoTrack], getAudioTracks: () => [lastAudioTrack], getTracks: () => [lastDummyVideoTrack, lastAudioTrack] };
    },
    VideoEncoder: Encoder,
    VideoFrame: class { constructor() { this.close = () => {}; } },
    OffscreenCanvas: class { getContext() { return { drawImage() {} }; } },
    MediaStreamTrackProcessor: Processor,
    writeScreenFrame,
    rtcEnv,
    timers: { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} },
  });

  await core.handle({ type: 'start', sessionId: 's1', streamGeneration: 1, geometryRevision: 1, codecs: ['vp8'], encode: { width: 640, height: 360 }, fps: 15 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].audio, false, 'initial screen capture must never request audio');

  // Open WebRTC with audioAllowed: true -> audio transceiver ready, still 0 audio capture!
  const nonce = 'n'.repeat(43);
  await core.handle({ type: 'rtc-offer', sessionId: 's1', nonce, mode: 'lan', sdp: 'v=0', audioAllowed: true });
  await tick();
  await core.handle({ type: 'rtc-activate', sessionId: 's1', nonce });
  assert.equal(calls.length, 1, 'activating UDP with viewer audio off still captures zero audio');

  // Enable audio -> captures system audio, immediately stops throwaway video track, replaces RTC audio track.
  await core.handle({ type: 'audio', sessionId: 's1', enabled: true });
  assert.equal(calls.length, 2);
  assert.equal(typeof calls[1].audio, 'object');
  assert.equal(lastDummyVideoTrack.stopped, true);
  assert.equal(replacedTracks.at(-1), lastAudioTrack);
  assert.deepEqual(sent.at(-1), { type: 'audio-state', sessionId: 's1', active: true });

  // OS ends audio track -> audio cleans up gracefully, video session remains alive!
  lastAudioTrack.emitEnded();
  assert.equal(replacedTracks.at(-1), null);
  assert.deepEqual(sent.at(-1), { type: 'audio-state', sessionId: 's1', active: false, reason: 'screen_audio_capture_ended' });
  assert.equal(videoTrack.stopped, false, 'audio track end must not stop video capture');
  assert.equal(core.sessions.has('s1'), true);

  // Audio capture failure -> reports failure without breaking video session.
  audioFailure = true;
  await core.handle({ type: 'audio', sessionId: 's1', enabled: true });
  assert.deepEqual(sent.at(-1), { type: 'audio-state', sessionId: 's1', active: false, reason: 'screen_audio_capture_failed' });
  assert.equal(videoTrack.stopped, false);

  // Re-enable succeeds, then rtc-close immediately stops audio track.
  audioFailure = false;
  await core.handle({ type: 'audio', sessionId: 's1', enabled: true });
  assert.equal(lastAudioTrack.stopped, false);
  await core.handle({ type: 'rtc-close', sessionId: 's1', nonce });
  assert.equal(lastAudioTrack.stopped, true);
  assert.deepEqual(sent.at(-1), { type: 'audio-state', sessionId: 's1', active: false });

  await core.handle({ type: 'stop', sessionId: 's1' });
  assert.equal(videoTrack.stopped, true);
});

test('ScreenService advertises audio feature by OS, routes audio commands, and updates privacy indicator + tray', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'taro-screen-audio-'));
  try {
    const sockets = [];
    class FakeSocket extends EventEmitter {
      static OPEN = 1;
      constructor(url) {
        super();
        this.url = url; this.readyState = 1; this.bufferedAmount = 0; this.sent = [];
        sockets.push(this);
        queueMicrotask(() => this.emit('open'));
      }
      send(data, _opts, cb) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); (typeof _opts === 'function' ? _opts : cb)?.(); }
      close() { this.readyState = 3; this.emit('close', 1000, ''); }
      terminate() { this.close(); }
    }
    const electron = {
      screen: { getAllDisplays: () => [{ id: 1, label: 'Main', bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1, rotation: 0 }], on() {}, removeListener() {} },
      powerMonitor: { on() {}, removeListener() {} },
      systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true },
    };
    const addon = {
      screenMouse() {}, screenPhysicalButton() {}, screenScroll() {}, screenKey() {}, screenText() {}, screenCursor: () => ({ x: 0, y: 0 }),
      screenReleaseAll() {}, screenReleaseStale() {}, screenSession: () => ({ available: true, onConsole: true, locked: false, unique: '1' }),
      screenDisplayUuid: () => 'uuid-1', screenMonitorAccess: () => true, screenMonitorStart() {}, screenMonitorStop() {}, screenMonitorPoll: () => ({ alive: true, foreign: 0 }),
    };

    // 1. Old macOS (Darwin 21 / macOS 12) omits SCREEN_RTC_AUDIO_FEATURE.
    const oldMac = new ScreenService({
      electron, addon, stateDir, platform: 'darwin', osRelease: '21.6.0', WebSocketClass: FakeSocket,
      hostControl: { ticket: async () => ({ ticket: 't'.repeat(43), instancePort: 1234, capabilities: [SCREEN_CONTROL_QUALITY_CAPABILITY, SCREEN_RTC_CONTROL_CAPABILITY, SCREEN_RTC_AUDIO_CONTROL_CAPABILITY] }) },
      captureHost: () => ({ start: async () => {}, stop() {}, close() {}, rtc: () => true, setAudio: async () => ({ active: false }) }),
    });
    await oldMac.start();
    await tick();
    const oldHello = sockets.at(-1).sent[0];
    assert.equal(oldHello.features.includes(SCREEN_RTC_AUDIO_FEATURE), false);
    oldMac.dispose();

    // 2. macOS 14+ (Darwin 23.2) advertises SCREEN_RTC_AUDIO_FEATURE and updates onSharing on audio toggle.
    const sharingUpdates = [];
    const setAudioCalls = [];
    let onCaptureMessage;
    const service = new ScreenService({
      electron, addon, stateDir, platform: 'darwin', osRelease: '23.2.0', WebSocketClass: FakeSocket,
      hostControl: { ticket: async () => ({ ticket: 't'.repeat(43), instancePort: 1234, capabilities: [SCREEN_CONTROL_QUALITY_CAPABILITY, SCREEN_RTC_CONTROL_CAPABILITY, SCREEN_RTC_AUDIO_CONTROL_CAPABILITY] }) },
      captureHost: ({ onMessage }) => {
        onCaptureMessage = onMessage;
        return {
          start: async () => {},
          stop() {},
          close() {},
          rtc: () => true,
          setAudio: async (sessionId, opts) => {
            setAudioCalls.push({ sessionId, ...opts });
            onCaptureMessage({ type: 'audio-state', sessionId, active: opts.enabled === true });
            return { active: opts.enabled === true };
          },
        };
      },
      onSharing: items => sharingUpdates.push(items),
    });
    await service.start();
    await tick();
    const controlWs = sockets.at(-1);
    const hello = controlWs.sent[0];
    assert.equal(hello.features.includes(SCREEN_RTC_AUDIO_FEATURE), true);
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'registered', epoch: 'ep_1', serverTime: Date.now() })), false);

    // Start a viewing session and activate RTC.
    const display = hello.desktop.displays[0];
    controlWs.emit('message', Buffer.from(JSON.stringify({
      type: 'start',
      session: { id: 's_audio', desktopId: hello.desktop.desktopId, deviceId: 'dev_1', deviceName: 'Viewer Phone', generation: 'g1', display, controlAllowed: false, state: 'connecting', createdAt: Date.now() },
      mediaTicket: 'm'.repeat(43), streamGeneration: 1, codecs: ['vp8'],
    })), false);
    await tick();
    const mediaWs = sockets.at(-1);
    mediaWs.emit('message', Buffer.from(JSON.stringify({ type: 'attached', sessionId: 's_audio' })), false);
    await tick();

    const nonce = 'r'.repeat(43);
    const fp = Array(32).fill('00').join(':');
    const offerSdp = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=recvonly', `a=fingerprint:sha-256 ${fp}`, 'a=candidate:1 1 udp 1 127.0.0.1 9999 typ host', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=recvonly', `a=fingerprint:sha-256 ${fp}`].join('\n');
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'rtc-offer', sessionId: 's_audio', nonce, sdp: offerSdp, mode: 'lan', audioAllowed: true })), false);
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'rtc-activate', sessionId: 's_audio', nonce })), false);

    // Enable audio. A pre-release Host may still send `muteLocal`; it is accepted and ignored.
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'audio', sessionId: 's_audio', enabled: true, muteLocal: true })), false);
    await tick();
    assert.deepEqual(setAudioCalls.at(-1), { sessionId: 's_audio', enabled: true });
    assert.equal(sharingUpdates.at(-1)[0].audio, true);
    assert.equal(service.status().sessions[0].audio, true);
    assert.deepEqual(controlWs.sent.at(-1), { type: 'audio-state', sessionId: 's_audio', active: true });

    // Disable audio -> clears privacy indicator audio flag immediately.
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'audio', sessionId: 's_audio', enabled: false })), false);
    await tick();
    assert.equal(sharingUpdates.at(-1)[0].audio, false);
    assert.equal(service.status().sessions[0].audio, undefined);
    assert.deepEqual(controlWs.sent.at(-1), { type: 'audio-state', sessionId: 's_audio', active: false });

    // Sound only travels over UDP: closing a direct probe keeps it, but the Hub
    // closing the active peer (TCP fallback or handover, #789) stops it.
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'audio', sessionId: 's_audio', enabled: true })), false);
    await tick();
    assert.equal(service.status().sessions[0].audio, true);
    const probeNonce = 'p'.repeat(43);
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'rtc-offer', sessionId: 's_audio', nonce: probeNonce, sdp: offerSdp, mode: 'lan', audioAllowed: true })), false);
    const callsBeforeProbeClose = setAudioCalls.length;
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'rtc-close', sessionId: 's_audio', nonce: probeNonce })), false);
    await tick();
    assert.equal(setAudioCalls.length, callsBeforeProbeClose);
    assert.equal(service.status().sessions[0].audio, true);
    controlWs.emit('message', Buffer.from(JSON.stringify({ type: 'rtc-close', sessionId: 's_audio', nonce })), false);
    await tick();
    assert.deepEqual(setAudioCalls.at(-1), { sessionId: 's_audio', enabled: false });
    assert.equal(service.status().sessions[0].audio, undefined);
    assert.equal(sharingUpdates.at(-1)[0].audio, false);

    service.dispose();
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('ScreenIndicator, indicator page, and tray menu surface sound sharing in zh/en/ja', async () => {
  // 1. Indicator window widens when audio is shared and sets audio=1 in hash.
  const windows = [], loads = [];
  class BrowserWindow {
    constructor(options) { this.options = options; this.bounds = []; this.destroyed = false; windows.push(this); this.webContents = { setWindowOpenHandler() {}, on() {} }; }
    setIgnoreMouseEvents() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} once() {} showInactive() {}
    setBounds(b) { this.bounds.push(b); }
    loadURL(url) { loads.push(url); return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  const ses = { webRequest: { onBeforeRequest() {} }, protocol: { handle() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  const electron = {
    BrowserWindow, app: { getLocale: () => 'zh-CN' }, session: { fromPartition: () => ses },
    screen: { getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 25, width: 1512, height: 957 } }] },
  };
  const indicator = new ScreenIndicator({ electron, root: '/x' });
  indicator.update([{ nativeId: '1', deviceName: 'Viewer', controlling: false, audio: true }]);
  assert.equal(windows[0].options.width, 390);
  assert.equal(new URLSearchParams(new URL(loads[0]).hash.slice(1)).get('audio'), '1');
  indicator.update([{ nativeId: '1', deviceName: 'Viewer', controlling: false, audio: false }]);
  assert.equal(windows[0].bounds.at(-1).width, 330);
  assert.equal(new URLSearchParams(new URL(loads[1]).hash.slice(1)).get('audio'), null);
  indicator.close();

  // 2. Indicator page text in zh/en/ja.
  const nodes = { label: { textContent: '' }, clock: { textContent: '' } }, listeners = {};
  const location = { hash: '#lang=zh&names=Phone&control=1&audio=1&since=1000' };
  vm.runInNewContext(readFileSync(new URL('../screen-indicator-page.js', import.meta.url), 'utf8'), {
    document: { getElementById: id => nodes[id] }, location, URLSearchParams, Date: { now: () => 5000 },
    addEventListener: (type, fn) => { listeners[type] = fn; }, setInterval: () => 0,
  });
  assert.equal(nodes.label.textContent, '正在共享屏幕和声音 · Phone · 控制中');
  location.hash = '#lang=en&names=Phone&control=0&audio=1&since=1000'; listeners.hashchange();
  assert.equal(nodes.label.textContent, 'Sharing screen & sound · Phone');
  location.hash = '#lang=ja&names=Phone&control=1&audio=1&since=1000'; listeners.hashchange();
  assert.equal(nodes.label.textContent, '画面と音声を共有中 · Phone · 操作中');

  // 3. Tray menu & tooltip in lifecycle.mjs show sound sharing status.
  let tooltip = '', menuTemplate = [];
  const trayElectron = {
    app: Object.assign(new EventEmitter(), { getLocale: () => 'zh-CN', isReady: () => true, quit() {}, relaunch() {} }),
    Menu: { buildFromTemplate: tpl => { menuTemplate = tpl; return tpl; }, setApplicationMenu() {} },
    Tray: class { setToolTip(t) { tooltip = t; } setContextMenu() {} on() {} destroy() {} },
    nativeImage: { createFromPath: () => ({ resize: () => ({ isEmpty: () => false, setTemplateImage() {} }) }) },
    globalShortcut: { register: () => true, unregister() {}, unregisterAll() {} },
    dialog: { showMessageBoxSync: () => 0, showMessageBox: async () => {} },
  };
  const lifecycle = installDesktopLifecycle(trayElectron, {
    createWindow: async () => ({ on() {}, isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {}, webContents: { on() {}, send() {} } }),
    icon: '/fake.png',
    platform: 'darwin',
  });
  await lifecycle.start();
  lifecycle.setSharing([{ deviceName: 'Phone', controlling: false, audio: true }]);
  assert.equal(tooltip, 'TaroBird · 正在共享屏幕和声音');
  assert.ok(menuTemplate.some(item => item.label === '正在共享屏幕和声音：Phone（查看中）'));
  lifecycle.setSharing([{ deviceName: 'Phone', controlling: true, audio: false }]);
  assert.equal(tooltip, 'TaroBird · 正在共享屏幕');
  assert.ok(menuTemplate.some(item => item.label === '正在共享屏幕：Phone（控制中）'));
});
