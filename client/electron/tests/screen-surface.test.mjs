import test from 'node:test';
import assert from 'node:assert/strict';
import { ScreenSurfaceHost, surfaceOptions } from '../screen-surface-host.mjs';
import { surfaceReaders } from '../screen-surface-reader.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const hd = { display: { nativeId: '17' }, encode: { width: 2560, height: 1440 }, fps: 60, profile: { quality: 'qhd', h264Only: true } };

test('native capture uses only an exact HD display binding and leaves other routes alone', () => {
  assert.equal(surfaceOptions(hd, 'darwin').displayId, 17);
  for (const nativeId of ['0', '-1', '17.0', '4294967296', 'NaN', '']) {
    assert.equal(surfaceOptions({ ...hd, display: { nativeId } }, 'darwin'), undefined);
  }
  for (const fps of [15, 30, undefined]) assert.equal(surfaceOptions({ ...hd, fps }, 'darwin'), undefined);
  assert.equal(surfaceOptions({ ...hd, profile: { quality: 'balanced' } }, 'darwin'), undefined);
  assert.equal(surfaceOptions(hd, 'linux'), undefined);
  assert.equal(surfaceOptions(hd, 'win32'), undefined);
  const physical = { x: -2560, y: -10, ...hd.encode, monitorKey: 'first' };
  assert.equal(surfaceOptions({ ...hd, physical }, 'win32'), undefined);
  assert.deepEqual(surfaceOptions({ ...hd, physical, identify: () => 'first' }, 'win32'), { ...physical, displayId: 0, fps: 60, monitorKey: 'first' });
  for (const changes of [{ width: 3840 }, { height: 1536 }, { x: 1.5 }, { y: undefined }]) {
    assert.equal(surfaceOptions({ ...hd, physical: { ...physical, ...changes }, identify: () => 'first' }, 'win32'), undefined);
  }
});

function pipeline(platform, behavior = {}) {
  const sources = [], leases = [], failures = [], transfers = [], messages = [];
  const options = { ...hd.encode, fps: 60 };
  const frame = timestamp => ({ displayWidth: options.width, displayHeight: options.height, timestamp,
    closed: 0, close() { this.closed++; } });
  let time = 0;
  const readers = surfaceReaders(message => {
    if (behavior.holdAcceptance && message.type === 'surface-accepted') return;
    host.message(message);
  }, () => time);
  const host = new ScreenSurfaceHost({
    sessionId: 'test', options: behavior.options ?? options, identify: behavior.identify, platform, timeoutMs: behavior.timeoutMs,
    failed: () => failures.push('ended'),
    send: message => {
      messages.push(message);
      if (message.type === 'surface-bind') readers.bind(message);
      else if (message.type === 'surface-unbind') readers.unbind(message);
    },
    create(_opts, wake) {
      if (behavior.refuse) throw new Error('unavailable');
      const source = { stop() { this.stopped = true; }, wake,
        take() {
          const next = this.next;
          this.next = undefined;
          if (next === 'error') throw new Error('capture stopped');
          return next;
        },
        offer(timestamp) {
          const lease = { handle: Buffer.alloc(8), timestamp, releases: 0, release() { this.releases++; } };
          leases.push(lease);
          this.next?.release();
          this.next = lease;
          wake();
        },
      };
      sources.push(source);
      return source;
    },
    target: () => 'sandbox',
    sharedTexture: {
      importSharedTexture({ textureInfo, allReferencesReleased }) {
        if (behavior.rejectImport) throw new Error('unsupported');
        assert.deepEqual(Object.keys(textureInfo.handle), [platform === 'win32' ? 'ntHandle' : 'ioSurface']);
        return { textureInfo, allReferencesReleased, released: 0, release() { this.released++; } };
      },
      async sendSharedTexture({ frame: target, importedSharedTexture: texture }, token) {
        assert.equal(target, 'sandbox');
        transfers.push(texture);
        if (behavior.rejectTransfer) throw new Error('gpu unavailable');
        const picture = frame(texture.textureInfo.timestamp);
        if (behavior.wrongSize) picture.displayWidth++;
        texture.picture = picture;
        if (!behavior.wrongSize && transfers.length === 1) {
          for (let i = 0; i < 30; i++) {
            readers.receive(token, frame(i));
            time += 17;
          }
        }
        readers.receive(token, picture);
      },
    },
  });
  return { host, frame, readers, sources, failures, transfers, leases, messages };
}

for (const platform of ['darwin', 'win32']) {
  test(platform + ' holds the lease through GPU release and limits outstanding transfers', async () => {
    const { host, sources, leases, readers, transfers, messages } = pipeline(platform);
    host.message({ type: 'surface-probe' });
    const source = sources[0];
    source.offer(1);
    await tick();
    assert.equal(messages.at(-1).type, 'surface-switch');
    const reader = readers.claim('test', host.token);
    assert.equal((await reader.read()).value.timestamp, 1);
    for (let i = 2; i <= 5; i++) { await tick(); source.offer(i); }
    await tick();
    assert.deepEqual(transfers.map(t => t.textureInfo.timestamp), [1, 2, 3]);
    assert.deepEqual(leases.map(l => l.releases), [0, 0, 0, 1, 0]);
    assert.equal(transfers[1].picture.closed, 1);
    transfers[0].allReferencesReleased();
    await tick();
    assert.equal((await reader.read()).value.timestamp, 5);
    assert.equal(transfers[2].picture.closed, 1);
    assert.equal(transfers.every(t => t.released === 1), true);
    assert.ok(messages.every(m => !('handle' in m) && !('displayId' in m)));
    host.close();
    reader.stop();
    assert.equal(source.stopped, true);
    for (const transfer of transfers.slice(1)) transfer.allReferencesReleased();
    assert.ok(leases.every(l => l.releases === 1));
  });
}

test('a comparison interrupted by stream reset can rebind once and never accepts the retired token', async () => {
  const { host, messages, sources, readers, frame, failures } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  const first = host.token;
  sources[0].offer(1);
  await tick();
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.message({ type: 'surface-decline', token: first, recheck: true });
  assert.equal(sources[0].stopped, true);
  assert.equal(sources.length, 2);
  assert.notEqual(host.token, first);
  const stale = frame(1);
  readers.receive(first, stale);
  assert.equal(stale.closed, 1);
  host.message({ type: 'surface-first', token: first });
  assert.equal(messages.at(-1).type, 'surface-bind');
  host.message({ type: 'surface-first', token: host.token });
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.message({ type: 'surface-decline', token: host.token, recheck: true });
  assert.equal(sources[1].stopped, true);
  assert.equal(sources.length, 2);
  assert.equal(host.token, undefined);
  assert.deepEqual(failures, []);
});

test('a pause between switch and acceptance can offer the resumed display again', async () => {
  const { host, messages, sources } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  const token = host.token;
  sources[0].offer(1);
  await tick();
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.pause();
  host.resume();
  assert.notEqual(host.token, token);
  host.message({ type: 'surface-accepted', token });
  host.message({ type: 'surface-first', token: host.token });
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.close();
});

test('a paused display stops capture, rejects old textures and resumes on a new binding', async () => {
  const { host, sources, readers, frame, failures, transfers } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  const token = host.token;
  sources[0].offer(1);
  await tick();
  const reader = readers.claim('test', token);
  host.pause();
  assert.equal(sources[0].stopped, true);
  assert.equal(transfers[0].picture.closed, 1);
  host.resume();
  assert.notEqual(host.token, token);
  const stale = frame(2);
  readers.receive(token, stale);
  assert.equal(stale.closed, 1);
  host.message({ type: 'surface-error', token });
  const next = reader.read();
  sources[1].offer(3);
  assert.equal((await next).value.timestamp, 3);
  assert.deepEqual(failures, []);
  await tick();
  sources[1].next = 'error';
  sources[1].wake();
  assert.equal(sources[1].stopped, true);
  assert.deepEqual(failures, ['ended']);
  reader.stop();
});

test('rejecting an import, transfer or mismatched texture returns the original grant without starting native', async () => {
  for (const option of ['refuse', 'rejectImport', 'rejectTransfer', 'wrongSize']) {
    const { host, failures, transfers, sources, leases } = pipeline('darwin', { [option]: true });
    host.message({ type: 'surface-probe' });
    sources[0]?.offer(1);
    await tick();
    assert.equal(host.token, undefined);
    assert.equal(failures.length, 0);
    if (sources.length) assert.equal(sources[0].stopped, true);
    transfers[0]?.allReferencesReleased();
    if (leases.length) assert.equal(leases[0].releases, 1);
    if (option === 'wrongSize') assert.equal(transfers[0].picture.closed, 1);
  }
});

test('cancelling or timing out before the first sample cannot revive a stopped source', async () => {
  for (const cancel of [true, false]) {
    const { host, sources, failures, transfers } = pipeline('darwin', { timeoutMs: 10 });
    host.message({ type: 'surface-probe' });
    if (cancel) host.close();
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(host.token, undefined);
    sources[0].wake();
    assert.equal(sources[0].stopped, true);
    assert.equal(transfers.length + failures.length, 0);
  }
});

test('the native challenger must sustain the higher rate before it can replace the active track', () => {
  for (const [step, success] of [[17, true], [22, false], [33, false], [900, false]]) {
    const messages = [];
    let time = 1;
    const readers = surfaceReaders(m => messages.push(m), () => time);
    readers.bind({ sessionId: 'a', token: 'one', ...hd.encode });
    for (let i = 0; i < 60 && messages.length < 2; i++) {
      readers.receive('one', { displayWidth: 2560, displayHeight: 1440, close() {} });
      time += step;
    }
    assert.equal(messages.at(-1).type, success ? 'surface-first' : 'surface-error');
    readers.unbind({ sessionId: 'a', token: 'one' });
    assert.throws(() => readers.claim('a', 'one'), /screen_surface_unavailable/);
  }
});
test('pausing a pending probe never starts it again on resume', () => {
  const { host, sources, failures } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  host.pause();
  host.resume();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].stopped, true);
  assert.equal(host.token, undefined);
  assert.deepEqual(failures, []);
});

test('a blocked arrival ends a stalled GPU stream while an idle desktop stays live', async () => {
  const { host, sources, failures, transfers, readers } = pipeline('darwin', { timeoutMs: 25 });
  host.message({ type: 'surface-probe' });
  for (let i = 0; i < 3; i++) { sources[0].offer(i); await tick(); }
  const reader = readers.claim('test', host.token);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(failures, []);
  sources[0].offer(4);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(failures, ['ended']);
  assert.equal(sources[0].stopped, true);
  for (const transfer of transfers) transfer.allReferencesReleased();
  reader.stop();
});

test('Windows pins the admitted monitor before probing and refuses a new occupant on resume', async () => {
  let monitor = 'first';
  const rect = { x: 0, y: 0, ...hd.encode, monitorKey: 'first' };
  const identify = () => monitor;
  const options = surfaceOptions({ ...hd, physical: rect, identify }, 'win32');
  assert.equal(options.monitorKey, 'first');
  for (const unavailable of [() => null, () => 'replacement', () => undefined, () => '', () => { throw new Error('unavailable'); }]) {
    assert.equal(surfaceOptions({ ...hd, physical: rect, identify: unavailable }, 'win32'), undefined);
  }
  const { host, sources, readers, failures, messages } = pipeline('win32', { options, identify });
  host.message({ type: 'surface-probe' });
  sources[0].offer(1);
  await tick();
  const reader = readers.claim('test', host.token);
  host.pause();
  monitor = 'replacement';
  host.resume();
  assert.equal(sources.length, 1);
  assert.deepEqual(failures, ['ended']);
  assert.ok(messages.every(message => !('monitorKey' in message)));
  reader.stop();
});

test('a failed challenger cannot terminate Chromium while the renderer is declining the switch', async () => {
  const { host, sources, failures, messages, readers } = pipeline('darwin');
  host.message({ type: 'surface-probe' });
  sources[0].offer(1);
  await tick();
  const token = host.token;
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.message({ type: 'surface-accepted', token: 'stale' });
  host.message({ type: 'surface-error', token });
  host.message({ type: 'surface-decline', token });
  assert.equal(sources[0].stopped, true);
  assert.deepEqual(failures, []);
  assert.throws(() => readers.claim('test', token), /screen_surface_unavailable/);
});

test('terminal unbind releases a claimed reader even if its acknowledgement is still in flight', async () => {
  const { host, readers, sources, failures } = pipeline('win32', { holdAcceptance: true });
  host.message({ type: 'surface-probe' });
  sources[0].offer(1);
  await tick();
  const reader = readers.claim('test', host.token);
  (await reader.read()).value.close();
  const pending = reader.read();
  host.message({ type: 'surface-error', token: host.token });
  assert.deepEqual(await pending, { done: true });
  assert.equal(reader.readyState, 'ended');
  assert.equal(sources[0].stopped, true);
  assert.deepEqual(failures, []);
});

test('a slow native warm-up must still pass one full fast sample within the existing deadline', () => {
  let time = 0;
  const messages = [];
  const readers = surfaceReaders(message => messages.push(message.type), () => time);
  readers.bind({ sessionId: 'test', token: 'probe', ...hd.encode });
  const push = () => readers.receive('probe', { displayWidth: 2560, displayHeight: 1440, close() {} });
  push();
  for (let i = 0; i < 15; i++) { time += 34; push(); }
  assert.deepEqual(messages, ['surface-bound']);
  assert.throws(() => readers.claim('test', 'probe'), /screen_surface_unavailable/);
  for (let i = 0; i < 29; i++) { time += 17; push(); }
  assert.deepEqual(messages, ['surface-bound']);
  time += 17;
  push();
  assert.deepEqual(messages, ['surface-bound', 'surface-first']);
  readers.claim('test', 'probe').stop();
});
