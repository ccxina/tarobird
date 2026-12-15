import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { ScreenViewers } from '../screen-viewer.mjs';

// The main-process focus gate turns a `control` from an unfocused window into a
// Hub `release`. The Hub answers nothing for a session it never leased, so the
// document must be told, or it waits for a lease forever ("等待新画面…").
class Port extends EventEmitter { constructor() { super(); this.posted = []; } start() {} close() { this.emit('close'); } postMessage(value) { this.posted.push(value); } }
class Channel { constructor() { this.port1 = new Port(); this.port2 = new Port(); } }

async function harness({ focused, visible = true, minimized = false }) {
  const received = [];
  const menuShortcuts = [];
  let serverSocket;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  server.on('connection', ws => ws.on('message', raw => {
    const value = JSON.parse(String(raw));
    if (value.type === 'hello') {
      if (value.ticket === 'c'.repeat(43)) serverSocket = ws;
      ws.send(JSON.stringify({ type: 'attached', sessionId: 'screen_session' }));
      return;
    }
    received.push(value);
  }));
  const display = { id: 'display', nativeId: '1', name: 'Display', revision: 1, x: 0, y: 0, width: 640, height: 360, scale: 1, rotation: 0 };
  const session = { id: 'screen_session', desktopId: 'desktop', deviceId: 'viewer', deviceName: 'Viewer', generation: 'generation', display, controlAllowed: true, state: 'viewing', createdAt: Date.now() };
  const join = { session, controlTicket: 'c'.repeat(43), mediaTicket: 'm'.repeat(43), expiresAt: Date.now() + 30000, serverTime: Date.now() };
  const state = { focused, visible, minimized };
  let page;
  const window = {
    isDestroyed: () => false,
    isFocused: () => state.focused,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    webContents: {
      postMessage: (_channel, _value, ports) => { page = ports[0]; },
      setIgnoreMenuShortcuts: value => menuShortcuts.push(value),
    },
  };
  const viewers = new ScreenViewers(window, { MessageChannelMain: Channel });
  await viewers.open({ channelId: randomUUID(), join, network: { url: `http://127.0.0.1:${server.address().port}`, publicKey: 'a'.repeat(59) + '=' } }, () => true);
  const main = viewers.viewers.get('screen_session').port;
  const fromPage = data => main.emit('message', { data });
  const fromHub = data => serverSocket.send(JSON.stringify(data));
  const until = async check => { for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 20)); return check(); };
  await until(() => viewers.viewers.get('screen_session')?.controlReady);
  return { viewers, session, state, received, menuShortcuts, main, page, fromPage, fromHub, until, close: () => { viewers.retire(); server.close(); } };
}

test('a control refused by the focus gate is reported to the document, never forwarded', async () => {
  const h = await harness({ focused: false });
  try {
    h.fromPage({ type: 'control', sessionId: 'screen_session', generation: 'generation', frameSequence: 1 });
    assert.equal(await h.until(() => h.received.length > 0), true);
    assert.deepEqual(h.received.map(v => v.type), ['release'], 'the Hub only sees a release');
    assert.ok(h.main.posted.some(v => v?.type === 'control-refused'), 'the document learns its request was refused');
  } finally { h.close(); }
});

test('a focused window still forwards control and is not told it was refused', async () => {
  const h = await harness({ focused: true });
  try {
    h.fromPage({ type: 'control', sessionId: 'screen_session', generation: 'generation', frameSequence: 1 });
    assert.equal(await h.until(() => h.received.length > 0), true);
    assert.deepEqual(h.received.map(v => v.type), ['control']);
    assert.equal(h.main.posted.some(v => v?.type === 'control-refused'), false);
  } finally { h.close(); }
});

test('window blur restores menu shortcuts, keeps lease alive for renew, lifts held inputs, drops new input, and resumes on refocus', async () => {
  const h = await harness({ focused: true });
  try {
    const leaseId = 'l'.repeat(43);
    const base = { sessionId: 'screen_session', generation: 'generation' };
    const input = (sequence, event, id = leaseId) => ({
      type: 'input', ...base, desktopId: 'desktop', displayId: 'display', displayRevision: 1,
      leaseId: id, sequence, frameSequence: 2, expiresAt: Date.now() + 2000, event,
    });

    // Hub grants control lease while focused.
    h.fromHub({
      type: 'state', session: { ...h.session, state: 'controlling' }, streamGeneration: 2, serverTime: Date.now(),
      lease: { id: leaseId, expiresAt: Date.now() + 6000, challenge: 'a'.repeat(43), challengeExpiresAt: Date.now() + 3000 },
    });
    assert.equal(await h.until(() => h.main.posted.some(v => v?.type === 'state' && v.lease?.id === leaseId)), true);

    h.fromPage({ type: 'input-focus', ...base, enabled: true });
    assert.equal(h.menuShortcuts.at(-1), true);

    // Hold a modifier key, regular key, and left mouse button while focused.
    h.fromPage(input(1, { kind: 'key', code: 'ShiftLeft', down: true }));
    h.fromPage(input(2, { kind: 'key', code: 'KeyA', down: true }));
    h.fromPage(input(3, { kind: 'button', x: 0.4, y: 0.5, button: 0, down: true, clicks: 1 }));
    assert.equal(await h.until(() => h.received.length === 3), true);

    // Window loses focus (e.g. clicking another monitor), still visible & not minimized.
    h.state.focused = false;
    h.viewers.windowBlur();
    assert.equal(h.menuShortcuts.at(-1), false, 'menu shortcuts restored immediately on blur');

    // Lifting held inputs while unfocused MUST still reach Hub without releasing the lease.
    h.fromPage(input(4, { kind: 'key', code: 'KeyA', down: false }));
    h.fromPage(input(5, { kind: 'key', code: 'ShiftLeft', down: false }));
    h.fromPage(input(6, { kind: 'button', x: 0.4, y: 0.5, button: 0, down: false, clicks: 1 }));
    assert.equal(await h.until(() => h.received.length === 6), true);

    // New inputs (or duplicate releases of already-lifted inputs) while unfocused MUST be dropped without releasing!
    h.fromPage(input(7, { kind: 'key', code: 'KeyB', down: true }));
    h.fromPage(input(8, { kind: 'move', x: 0.5, y: 0.5 }));
    h.fromPage(input(9, { kind: 'key', code: 'KeyA', down: false }));
    h.fromPage({ type: 'renew', ...base, leaseId: 'x'.repeat(43), challenge: 'a'.repeat(43), frameSequence: 2 });

    // Renewal on the active lease MUST be forwarded while unfocused and visible.
    h.fromPage({ type: 'renew', ...base, leaseId, challenge: 'a'.repeat(43), frameSequence: 2 });
    assert.equal(await h.until(() => h.received.length === 7), true);
    assert.deepEqual(h.received.map(v => v.type), ['input', 'input', 'input', 'input', 'input', 'input', 'renew']);
    assert.equal(h.received.some(v => v.type === 'release'), false, 'blur must not release the lease');

    // Window regains focus: input-focus & first click proceed immediately on the same lease.
    h.state.focused = true;
    h.fromPage({ type: 'input-focus', ...base, enabled: true });
    assert.equal(h.menuShortcuts.at(-1), true);
    h.fromPage(input(10, { kind: 'button', x: 0.6, y: 0.6, button: 0, down: true, clicks: 1 }));
    h.fromPage(input(11, { kind: 'button', x: 0.6, y: 0.6, button: 0, down: false, clicks: 1 }));
    assert.equal(await h.until(() => h.received.length === 9), true);
    assert.deepEqual(h.received.slice(7).map(v => [v.event.kind, v.event.down]), [['button', true], ['button', false]]);
  } finally { h.close(); }
});

test('minimizing or hiding an unfocused controlling window releases control and blocks further renew', async () => {
  for (const mode of ['minimize', 'hide']) {
    const h = await harness({ focused: true });
    try {
      const leaseId = 'm'.repeat(43);
      const base = { sessionId: 'screen_session', generation: 'generation' };
      h.fromHub({
        type: 'state', session: { ...h.session, state: 'controlling' }, streamGeneration: 2, serverTime: Date.now(),
        lease: { id: leaseId, expiresAt: Date.now() + 6000, challenge: 'b'.repeat(43), challengeExpiresAt: Date.now() + 3000 },
      });
      assert.equal(await h.until(() => h.main.posted.some(v => v?.type === 'state' && v.lease?.id === leaseId)), true);

      // First blur (stays alive), then minimize or hide (real ending).
      h.state.focused = false;
      h.viewers.windowBlur();
      if (mode === 'minimize') h.state.minimized = true;
      else h.state.visible = false;
      h.viewers.windowVisibility(false);

      assert.equal(await h.until(() => h.received.some(v => v.type === 'visibility' && v.visible === false)), true);
      assert.ok(h.main.posted.some(v => v?.type === 'native-visibility' && v.visible === false));

      // Any late renew while hidden/minimized triggers release instead of forwarding renew.
      h.fromPage({ type: 'renew', ...base, leaseId, challenge: 'b'.repeat(43), frameSequence: 2 });
      assert.equal(await h.until(() => h.received.some(v => v.type === 'release')), true);
      assert.equal(h.received.some(v => v.type === 'renew'), false);
    } finally { h.close(); }
  }
});
