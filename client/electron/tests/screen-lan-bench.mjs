// #747 same-instrument LAN A/B bench: real Electron capture -> isolated Hub
// (TLS listener on a LAN address) -> a viewer browser on another machine,
// over TCP (WebCodecs frames on the Hub WebSocket) and UDP (WebRTC, `lan`).
//
//   node --import tsx client/electron/tests/screen-lan-bench.mjs --lab <dir.noindex> --electron <Electron binary>
//     --bind <LAN IPv4> [--port 47800] [--quality smooth|balanced|qhd|sharp] [--source-size WxH]
//     [--local-viewer headless|headed|none] [--plan <json or file>] [--label <text>] [--source-clock raf|timer]
//     [--shape-kbps N [--shape-queue-ms 300] [--local-shape-ip <interface IPv4>]] [--main-hints]
//
// Then open the printed https://<bind>:<port>/ URL in Chrome/Edge on the other machine.
import { spawn, execFileSync } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { createSocket as createUdpSocket } from 'node:dgram';
import { createHash, createHmac, randomUUID, sign } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { limitBrowserCapture } from './screen-surface-fixture.mjs';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../../../node_modules/esbuild/lib/main.js';
import { HubServer } from '../../../src/hub/server.ts';
import { startHubControl } from '../../../src/hub/service.ts';
import { deviceProof, hashSecret } from '../../../src/hub/auth.ts';
import { screenConfigureText } from '../../../src/client-protocol/remote-screen.ts';
import { screenRtcOfferText } from '../../../src/client-protocol/screen-rtc.ts';
import { deviceActionProofText } from '../../../src/client-protocol/device-actions.ts';
import { SCREEN_FLIGHT_MAX } from '../../../src/client-protocol/screen-quality.ts';
import { deviceFields, enrollTrusted, loginFor, testDevice } from '../../../tests/helpers/pairing-invite.ts';
import { isolatedRoot } from '../isolation.mjs';
import { helperEnvironment } from '../helper-rpc.mjs';

const { values } = parseArgs({ options: { lab: { type: 'string' }, electron: { type: 'string' }, bind: { type: 'string' }, port: { type: 'string' }, quality: { type: 'string' },
  'source-size': { type: 'string' }, 'local-viewer': { type: 'string' }, plan: { type: 'string' }, label: { type: 'string' }, 'source-clock': { type: 'string' }, 'timeout-min': { type: 'string' },
  'target-fieldtrials': { type: 'string' }, 'viewer-fieldtrials': { type: 'string' }, rounds: { type: 'string' }, 'target-app-trials': { type: 'boolean' },
  'surface-lab': { type: 'string' }, 'limit-browser-capture': { type: 'boolean' }, 'shape-kbps': { type: 'string' }, 'local-shape-ip': { type: 'string' }, 'shape-queue-ms': { type: 'string' }, 'main-hints': { type: 'boolean' } } });
const usage = 'usage: --lab <dir.noindex> --electron <executable> --bind <LAN IPv4> [--port 47800] [--quality smooth|balanced|qhd|sharp] [--source-size WxH] [--local-viewer headless|headed|none] [--plan default|burst|steady|<json>|<file>] [--label text] [--target-fieldtrials "<trials>"] [--target-app-trials] [--viewer-fieldtrials "<trials>"] [--shape-kbps N [--shape-queue-ms 300] [--local-shape-ip <interface IPv4>]] [--main-hints]';
// --shape-kbps: the UDP (WebRTC) media goes through a userspace UDP proxy on the bind address whose
// target -> viewer direction is a token bucket of N kbps with a FIFO capped at --shape-queue-ms of data.
const shapeKbps = values['shape-kbps'] !== undefined ? Number(values['shape-kbps']) : undefined;
const shapeQueueMs = Number(values['shape-queue-ms'] ?? 300);
if (shapeKbps !== undefined && !(shapeKbps >= 100 && shapeKbps <= 1_000_000)) throw new Error('--shape-kbps 100..1000000');
if (!(shapeQueueMs >= 1 && shapeQueueMs <= 10_000)) throw new Error('--shape-queue-ms 1..10000');
// --main-hints: the capture page puts main's LAN bitrate behaviour back (bench-only, see the banner).
const mainHints = !!values['main-hints'];
const targetFieldTrials = values['target-fieldtrials'] || undefined, viewerFieldTrials = values['viewer-fieldtrials'] || undefined;
// The page and its helper routes have no sign-in (throwaway identities, synthetic screen), so the
// server listens on the one address it is given and never on every interface.
if (!values.lab || !values.electron || !values.bind || !isIPv4(values.bind) || values.bind === '0.0.0.0') throw new Error(usage);
const bind = values.bind, port = Number(values.port ?? 47800);
const quality = values.quality ?? 'balanced';
if (!['smooth', 'balanced', 'qhd', 'sharp'].includes(quality)) throw new Error(usage);
const localViewer = values['local-viewer'] ?? 'none';
if (!['headless', 'headed', 'none'].includes(localViewer)) throw new Error(usage);
// Chromium ICE may not use loopback candidates. Keep HTTP and the isolated
// Hub on loopback, and allow just the two local endpoints through the shaper.
const localShapeIp = values['local-shape-ip'];
if (localShapeIp !== undefined && (shapeKbps === undefined || localViewer === 'none' || !bind.startsWith('127.')
  || !isIPv4(localShapeIp) || !Object.values(networkInterfaces()).flat().some(n => n && !n.internal && n.address === localShapeIp))) {
  throw new Error('--local-shape-ip needs a local interface IPv4, --shape-kbps, --local-viewer headless|headed and a loopback --bind');
}
const shapeBind = localShapeIp ?? bind;
const sourceClock = values['source-clock'] ?? 'raf';
if (!['raf', 'timer'].includes(sourceClock)) throw new Error('--source-clock raf|timer');
const defaultSize = { smooth: [1280, 800], balanced: [1920, 1080], qhd: [2560, 1440], sharp: [3072, 1920] }[quality];
const [sourceW, sourceH] = values['source-size'] ? values['source-size'].split('x').map(Number) : defaultSize;
if (!(sourceW >= 640 && sourceH >= 360 && sourceW <= 3072 && sourceH <= 1920)) throw new Error('--source-size WxH within 640x360..3072x1920');
const label = values.label ?? `${quality}-${new Date().toISOString().slice(0, 16)}`;
const hd = quality === 'qhd' || quality === 'sharp';
// Plans: `pointer` entries run control + the pointer sweep. settleMs = wait after switching before measuring.
const PLANS = {
  default: { rounds: 2, transports: ['tcp', 'udp'], scenarios: [{ name: 'static', seconds: 8 }, { name: 'drag', seconds: 15 }, { name: 'scroll', seconds: 15 }, { name: 'video', seconds: 15 }, { name: 'pointer', seconds: 15 }] },
  // Onset after idle: measuring starts right after the switch; earlier-scenario frames are dropped by scenario id.
  burst: { rounds: 2, transports: ['tcp', 'udp'], scenarios: [{ name: 'static', seconds: 6, settleMs: 300 }, { name: 'video', seconds: 12, settleMs: 0 }, { name: 'static', seconds: 4, settleMs: 300 },
    { name: 'scroll', seconds: 12, settleMs: 0 }, { name: 'pointer', seconds: 12 }] },
  // Long steady load (for a shaped link): read the per-second `series` of the video scenario.
  steady: { rounds: 1, transports: ['tcp', 'udp'], scenarios: [{ name: 'static', seconds: 4, settleMs: 300 }, { name: 'video', seconds: 60, settleMs: 0 }] },
};
let planName = 'default', planOverride;
if (values.plan && PLANS[values.plan]) planName = values.plan;
else if (values.plan) planOverride = JSON.parse(existsSync(values.plan) ? readFileSync(values.plan, 'utf8') : values.plan);
const plan = { ...PLANS[planName], ...(planOverride ?? {}) };
if (values.rounds) plan.rounds = Math.max(1, Number(values.rounds));
if (plan.pointerSeconds && !plan.scenarios.some(s => s.name === 'pointer')) plan.scenarios = [...plan.scenarios, { name: 'pointer', seconds: plan.pointerSeconds }];
let expectedRuns = plan.rounds * plan.transports.length; // the viewer reports its resolved plan via /plan
const timeoutMs = Number(values['timeout-min'] ?? 30) * 60_000;

// Bench-only banner for the capture renderer bundle: keeps each RTCPeerConnection
// and prints one compact WebRTC sender sample per second as `BENCHSTAT {json}`
// (copied to target.log by the bench main). No production file changes.
// It also logs the bitrate hints in the offer the sender applies (`offer-hints`), and with
// --main-hints puts main's `balanced` hints back in that offer (start 4000, min 1000, max 10000 kbps).
const CAPTURE_STATS_BANNER = `(() => {
  const Native = globalThis.RTCPeerConnection; if (!Native) return;
  const MAIN_HINTS = ${mainHints};
  const peers = [];
  const hintsOf = sdp => [...new Set(String(sdp).match(/x-google-(?:start|min|max)-bitrate=\\d+/g) || [])].join(';');
  const nativeSetRemote = Native.prototype.setRemoteDescription;
  Native.prototype.setRemoteDescription = function (description, ...rest) {
    if (description && description.type === 'offer' && typeof description.sdp === 'string') {
      const before = hintsOf(description.sdp);
      if (MAIN_HINTS) description = { type: 'offer', sdp: description.sdp
        .replace(/x-google-start-bitrate=\\d+/g, 'x-google-start-bitrate=4000').replace(/x-google-min-bitrate=\\d+/g, 'x-google-min-bitrate=1000')
        .replace(/x-google-max-bitrate=\\d+/g, 'x-google-max-bitrate=10000') };
      console.log('BENCHSTAT ' + JSON.stringify({ kind: 'offer-hints', at: Date.now(), mainHints: MAIN_HINTS, before, after: hintsOf(description.sdp) }));
    }
    return nativeSetRemote.call(this, description, ...rest);
  };
  globalThis.RTCPeerConnection = class extends Native { constructor(...args) { super(...args); peers.push({ pc: this, id: peers.length, prev: undefined }); } };
  setInterval(async () => {
    for (const entry of peers) {
      const pc = entry.pc;
      if (pc.connectionState !== 'connected') continue;
      let stats; try { stats = await pc.getStats(); } catch { continue; }
      const all = [...stats.values()];
      const out = all.find(s => s.type === 'outbound-rtp' && s.kind === 'video');
      if (!out) continue;
      const transport = stats.get(out.transportId);
      const pair = (transport && stats.get(transport.selectedCandidatePairId)) || all.find(s => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
      // The receiver's latest report about this stream, and the encoder ceiling now in force.
      const rin = all.find(s => s.type === 'remote-inbound-rtp' && s.kind === 'video');
      let ceiling;
      try { const vs = pc.getSenders().find(s => s.track && s.track.kind === 'video'); ceiling = vs && vs.getParameters().encodings[0] && vs.getParameters().encodings[0].maxBitrate; } catch {}
      const now = { at: Date.now(), bytesSent: out.bytesSent, framesEncoded: out.framesEncoded, framesSent: out.framesSent, hugeFramesSent: out.hugeFramesSent,
        keyFramesEncoded: out.keyFramesEncoded, totalEncodeTime: out.totalEncodeTime, totalPacketSendDelay: out.totalPacketSendDelay, packetsSent: out.packetsSent,
        retransmittedBytesSent: out.retransmittedBytesSent, nackCount: out.nackCount, pliCount: out.pliCount };
      const p = entry.prev; entry.prev = now;
      if (!p) continue;
      const d = k => (typeof now[k] === 'number' && typeof p[k] === 'number') ? now[k] - p[k] : undefined;
      const dt = (now.at - p.at) / 1000, enc = d('framesEncoded'), pk = d('packetsSent');
      const r = v => v === undefined || !Number.isFinite(v) ? undefined : Math.round(v * 10) / 10;
      console.log('BENCHSTAT ' + JSON.stringify({ kind: 'sender', at: now.at, pc: entry.id,
        encoder: out.encoderImplementation, efficient: out.powerEfficientEncoder,
        targetKbps: r(out.targetBitrate / 1000), kbps: r(d('bytesSent') * 8 / 1000 / dt), encFps: r(enc / dt), sentFps: r(d('framesSent') / dt),
        huge: d('hugeFramesSent'), keys: d('keyFramesEncoded'), encMs: enc ? r(d('totalEncodeTime') / enc * 1000) : undefined,
        sendDelayMs: pk ? r(d('totalPacketSendDelay') / pk * 1000) : undefined, qlr: out.qualityLimitationReason, qlrChanges: out.qualityLimitationResolutionChanges,
        w: out.frameWidth, h: out.frameHeight, fps: out.framesPerSecond, rtxKbps: r(d('retransmittedBytesSent') * 8 / 1000 / dt), nack: d('nackCount'), pli: d('pliCount'),
        impl: out.encoderImplementation, availKbps: r(pair && pair.availableOutgoingBitrate / 1000), rttMs: r(pair && pair.currentRoundTripTime * 1000),
        rinRttMs: r(rin && rin.roundTripTime * 1000), fractionLost: rin && typeof rin.fractionLost === 'number' ? Math.round(rin.fractionLost * 1000) / 1000 : undefined,
        rinLost: rin && rin.packetsLost, rinAt: rin && Math.round(rin.timestamp), ceilingKbps: typeof ceiling === 'number' ? Math.round(ceiling / 1000) : undefined }));
    }
  }, 1000);
})();`;

const freePort = (host, wanted) => new Promise(resolve => {
  const probe = createNetServer();
  probe.once('error', () => resolve(false));
  probe.listen(wanted, host, () => probe.close(() => resolve(true)));
});
if (!(await freePort(bind, port))) throw new Error(`port ${port} on ${bind} is busy; pass --port`);
let hubPort = port + 1;
while (!(await freePort(bind, hubPort))) hubPort++;

/**
 * Userspace link shaper for the WebRTC media (--shape-kbps). Two UDP sockets on the bind address:
 * the viewer's offer is rewritten to name P1 and the answer to name P2 (viewer page shim), so
 * target -> P1 -> (shaped) -> P2 -> viewer and viewer -> P2 -> P1 -> target (not shaped).
 * Target -> viewer: token bucket of `kbps` (depth max(3000 B, 5 ms)), FIFO capped at `queueMs`
 * of data at that rate, tail drop. A peer's address is the one the page signalled (bind IP +
 * the port of its own host candidate) or, until then, the first source seen on that socket.
 */
/** A STUN Binding success response carries the requester's address as the responder saw it: here
 * a shaper port, which would make the requester learn a peer-reflexive candidate (a NAT the real
 * LAN does not have). Rewrite XOR-MAPPED-ADDRESS to `to` (the address the shaper delivers to) and
 * re-sign it: MESSAGE-INTEGRITY is HMAC-SHA1 keyed with the responder's ICE password, then
 * FINGERPRINT. Returns the message unchanged if it is not such a response or the key is unknown. */
function rewriteStunMapped(msg, to, password) {
  if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0101 || msg.readUInt32BE(4) !== 0x2112a442 || 20 + msg.readUInt16BE(2) !== msg.length) return { msg, changed: false };
  const out = Buffer.from(msg);
  let mapped = -1, integrity = -1, fingerprint = -1;
  for (let at = 20; at + 4 <= out.length;) {
    const type = out.readUInt16BE(at), length = out.readUInt16BE(at + 2);
    if (type === 0x0020 && length === 8 && out[at + 5] === 0x01) mapped = at;
    else if (type === 0x0008 && length === 20) integrity = at;
    else if (type === 0x8028 && length === 4) fingerprint = at;
    at += 4 + length + ((4 - (length % 4)) % 4);
  }
  if (mapped < 0) return { msg, changed: false };
  if (integrity < 0 || !password) return { msg, changed: false, unsigned: true };
  out.writeUInt16BE(to.port ^ 0x2112, mapped + 6);
  const ip = to.address.split('.').map(Number);
  out.writeUInt32BE((((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) ^ 0x2112a442) >>> 0, mapped + 8);
  const total = out.readUInt16BE(2);
  out.writeUInt16BE(integrity + 24 - 20, 2);
  createHmac('sha1', password).update(out.subarray(0, integrity)).digest().copy(out, integrity + 4);
  out.writeUInt16BE(total, 2);
  if (fingerprint > integrity) out.writeUInt32BE((crc32(out.subarray(0, fingerprint)) ^ 0x5354554e) >>> 0, fingerprint + 4);
  return { msg: out, changed: true };
}
async function startShaper(host, fromPort, kbps, queueMs, file) {
  const bindUdp = async start => {
    for (let p = start; p <= 47990; p++) {
      const socket = createUdpSocket('udp4');
      const ok = await new Promise(resolve => { socket.once('error', () => resolve(false)); socket.bind(p, host, () => resolve(true)); });
      if (ok) return socket;
      try { socket.close(); } catch { /* never bound */ }
    }
    throw new Error('no free UDP port for the shaper in ' + start + '..47990');
  };
  const p1 = await bindUdp(fromPort), p2 = await bindUdp(p1.address().port + 1);
  const rate = kbps / 8; // bytes per ms
  const depth = Math.max(3000, rate * 5), queueCap = rate * queueMs;
  const peer = { viewer: undefined, target: undefined }, signalled = { viewer: undefined, target: undefined };
  const sources = { viewer: {}, target: {} };
  const icePwd = { viewer: undefined, target: undefined }, stun = { rewritten: 0, unsigned: 0 };
  const stunFix = (msg, to, password) => {
    const r = rewriteStunMapped(msg, to, password);
    if (r.changed) stun.rewritten++;
    // Key not known yet (the page's report is in flight): drop it rather than let a wrong mapped
    // address through; ICE retransmits the check.
    else if (r.unsigned) { stun.unsigned++; return undefined; }
    return r.msg;
  };
  const zero = () => ({ t2v: { fwdPkts: 0, fwdBytes: 0, dropPkts: 0, dropBytes: 0, unroutablePkts: 0, delaySum: 0, delayMax: 0, queueMsMax: 0 }, v2t: { fwdPkts: 0, fwdBytes: 0, unroutablePkts: 0 }, lateMax: 0 });
  const total = zero(); let sec = zero();
  const records = [];
  let tokens = depth, last = performance.now(), queue = [], queued = 0, timer, due = 0;
  const destination = side => signalled[side] ?? peer[side];
  const both = (f) => { f(total); f(sec); };
  const deliver = (item, now) => {
    const to = destination('viewer');
    if (!to) { both(s => { s.t2v.unroutablePkts++; }); return; }
    const out = stunFix(item.msg, to, icePwd.target);
    if (!out) return;
    p2.send(out, to.port, to.address);
    const delay = now - item.at;
    both(s => { s.t2v.fwdPkts++; s.t2v.fwdBytes += item.msg.length; s.t2v.delaySum += delay; s.t2v.delayMax = Math.max(s.t2v.delayMax, delay); });
  };
  const pump = () => {
    const now = performance.now();
    if (timer !== undefined) { both(s => { s.lateMax = Math.max(s.lateMax, now - due); }); timer = undefined; }
    tokens = Math.min(depth, tokens + (now - last) * rate); last = now;
    while (queue.length && queue[0].msg.length <= tokens) { const item = queue.shift(); queued -= item.msg.length; tokens -= item.msg.length; deliver(item, now); }
    if (queue.length) { const wait = Math.max(1, (queue[0].msg.length - tokens) / rate); due = now + wait; timer = setTimeout(pump, wait); }
  };
  const learn = (side, rinfo) => {
    const key = `${rinfo.address}:${rinfo.port}`;
    sources[side][key] = (sources[side][key] ?? 0) + 1;
    if (!peer[side]) peer[side] = { address: rinfo.address, port: rinfo.port };
  };
  p1.on('message', (msg, rinfo) => { // from the target
    if (localShapeIp && rinfo.address !== localShapeIp) return;
    learn('target', rinfo);
    if (queued + msg.length > queueCap) { both(s => { s.t2v.dropPkts++; s.t2v.dropBytes += msg.length; }); return; }
    queue.push({ msg, at: performance.now() }); queued += msg.length;
    both(s => { s.t2v.queueMsMax = Math.max(s.t2v.queueMsMax, queued / rate); });
    if (timer === undefined) pump();
  });
  p2.on('message', (msg, rinfo) => { // from the viewer
    if (localShapeIp && rinfo.address !== localShapeIp) return;
    learn('viewer', rinfo);
    const to = destination('target');
    if (!to) { both(s => { s.v2t.unroutablePkts++; }); return; }
    const out = stunFix(msg, to, icePwd.viewer);
    if (!out) return;
    p1.send(out, to.port, to.address);
    both(s => { s.v2t.fwdPkts++; s.v2t.fwdBytes += msg.length; });
  });
  const round1 = v => Math.round(v * 10) / 10;
  const tick = setInterval(() => {
    const s = sec; sec = zero();
    if (!s.t2v.fwdPkts && !s.t2v.dropPkts && !s.v2t.fwdPkts && !s.t2v.unroutablePkts && !s.v2t.unroutablePkts) return;
    const line = { at: Date.now(), t2v: { fwdPkts: s.t2v.fwdPkts, fwdKbps: Math.round(s.t2v.fwdBytes * 8 / 1000), dropPkts: s.t2v.dropPkts, dropBytes: s.t2v.dropBytes,
      unroutablePkts: s.t2v.unroutablePkts, delayMsMean: s.t2v.fwdPkts ? round1(s.t2v.delaySum / s.t2v.fwdPkts) : undefined, delayMsMax: round1(s.t2v.delayMax), queueMsMax: round1(s.t2v.queueMsMax) },
      v2t: { fwdPkts: s.v2t.fwdPkts, fwdKbps: Math.round(s.v2t.fwdBytes * 8 / 1000), unroutablePkts: s.v2t.unroutablePkts }, timerLateMsMax: round1(s.lateMax) };
    records.push(line);
    void appendFile(file, JSON.stringify(line) + '\n');
  }, 1000);
  return {
    p1: p1.address().port, p2: p2.address().port, records,
    /** The page's report of a real candidate port; a new viewer offer starts a new attempt. */
    signal(side, port, address, password) {
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
      if (side === 'viewer') { peer.viewer = undefined; peer.target = undefined; signalled.target = undefined; icePwd.target = undefined; }
      signalled[side] = { address: host, port, candidateAddress: address };
      icePwd[side] = typeof password === 'string' && password ? password : undefined;
    },
    summary: () => ({ kbps, queueMs, bucketBytes: Math.round(depth), queueCapBytes: Math.round(queueCap), bind: host, p1: p1.address().port, p2: p2.address().port,
      peers: Object.fromEntries(['viewer', 'target'].map(side => [side, { used: destination(side) ? `${destination(side).address}:${destination(side).port}` : undefined,
        learnedFrom: signalled[side] ? 'signalled candidate' : peer[side] ? 'first datagram' : 'none', signalled: signalled[side], firstDatagram: peer[side], sources: sources[side] }])),
      t2v: { fwdPkts: total.t2v.fwdPkts, fwdBytes: total.t2v.fwdBytes, dropPkts: total.t2v.dropPkts, dropBytes: total.t2v.dropBytes, unroutablePkts: total.t2v.unroutablePkts,
        delayMsMean: total.t2v.fwdPkts ? round1(total.t2v.delaySum / total.t2v.fwdPkts) : undefined, delayMsMax: round1(total.t2v.delayMax), queueMsMax: round1(total.t2v.queueMsMax) },
      v2t: { ...total.v2t }, timerLateMsMax: round1(total.lateMax), stunMappedRewritten: stun.rewritten, stunMappedUnsigned: stun.unsigned }),
    close() { clearInterval(tick); if (timer !== undefined) clearTimeout(timer); try { p1.close(); } catch { /* closed */ } try { p2.close(); } catch { /* closed */ } },
  };
}

// Short names: the Hub control socket path (<hostDir>/hub-control.sock) must stay within 100 bytes.
const run = await mkdtemp(path.join(await isolatedRoot(values.lab), 'lb-'));
const app = path.join(run, 'app'), capture = path.join(app, 'screen-capture'), hostDir = path.join(run, 'h');
if (Buffer.byteLength(path.join(hostDir, 'hub-control.sock')) > 100) throw new Error('--lab path is too long for the Hub control socket (keep it under ~75 characters)');
const here = path.dirname(fileURLToPath(import.meta.url)), electronDir = path.dirname(here), repo = path.resolve(here, '../../..');
await mkdir(capture, { recursive: true });
await Promise.all([
  build({ entryPoints: [path.join(electronDir, 'screen-capture-page.mjs')], outfile: path.join(capture, 'capture.js'), bundle: true, format: 'iife', platform: 'browser', target: 'chrome140', logLevel: 'error',
    banner: { js: (values['limit-browser-capture'] ? limitBrowserCapture : '') + CAPTURE_STATS_BANNER } }),
  build({ entryPoints: [path.join(electronDir, 'screen-capture-preload.mjs')], outfile: path.join(app, 'capture-preload.cjs'), bundle: true, format: 'cjs', platform: 'node', external: ['electron'], logLevel: 'error' }),
  build({ entryPoints: [path.join(here, 'screen-lan-bench-main.mjs')], outfile: path.join(app, 'main.mjs'), bundle: true, format: 'esm', platform: 'node',
    external: ['electron'], banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }, logLevel: 'error' }),
  build({ entryPoints: [path.join(here, 'screen-lan-bench-viewer.ts')], outfile: path.join(run, 'viewer.js'), bundle: true, format: 'esm', platform: 'browser', target: 'es2022', logLevel: 'error' }),
  cp(path.join(electronDir, 'screen-capture.html'), path.join(capture, 'capture.html')),
  writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'tarobird-screen-lan-bench', main: 'main.mjs', type: 'module' })),
]);
if (values['surface-lab']) {
  if (!bind.startsWith('127.') || !hd || localViewer === 'none') throw new Error('screen lab needs a loopback HD run');
  await cp(values['surface-lab'], path.join(app, 'surface-lab.node'));
}
const viewerScript = await readFile(path.join(run, 'viewer.js'));
// One self-signed certificate for the page server and the Hub listener.
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'bench.key', '-out', 'bench.pem', '-days', '2', '-subj', '/CN=TaroBird LAN bench',
  '-addext', `subjectAltName=IP:${bind},DNS:localhost`, '-addext', 'extendedKeyUsage=serverAuth'], { cwd: run, stdio: 'ignore' });
const tls = { key: await readFile(path.join(run, 'bench.key')), cert: await readFile(path.join(run, 'bench.pem')) };
const git = args => { try { return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim(); } catch { return 'unknown'; } };
const gitInfo = { sha: git(['rev-parse', '--short', 'HEAD']), dirty: git(['status', '--porcelain']).length > 0, branch: git(['rev-parse', '--abbrev-ref', 'HEAD']) };
const shaper = shapeKbps !== undefined ? await startShaper(shapeBind, hubPort + 1, shapeKbps, shapeQueueMs, path.join(run, 'shaper.jsonl')) : undefined;
if (shaper) console.log(`shaper: ${shapeKbps} kbps target->viewer, queue ${shapeQueueMs} ms; viewer offer -> ${shapeBind}:${shaper.p1}, target answer -> ${shapeBind}:${shaper.p2}`);

const webOrigin = `https://${bind}:${port}`, hubUrl = `https://${bind}:${hubPort}`;
let hub, child, browser, stop, web, viewerDevice, ownerLogin, viewerLogin, desktopStatus, finished = false, finishing;
const sessions = new Map(); // sessionId -> { join }
let currentSession;
const results = [];
const resultsFile = path.join(run, 'results.jsonl'), viewerLog = path.join(run, 'viewer.log');
const say = line => console.log(line);
const json = (res, code, value) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
const postHub = (route, body, token) => fetch(hub.url + route, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body),
});
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TaroBird LAN bench</title>
<body style="margin:0;background:#111;color:#ddd;font:13px system-ui,sans-serif">
<div id="status" style="height:20px;line-height:20px;padding:0 8px;white-space:nowrap;overflow:hidden">loading…</div>
<div style="position:relative"><canvas tabindex="0" style="width:100%;display:block"></canvas><video muted playsinline autoplay style="position:absolute;inset:0;width:100%;height:100%;object-fit:fill;pointer-events:none;display:none"></video></div>
<script type="module" src="/viewer.js"></script>`;

async function closeSession(id) {
  if (!id || !sessions.has(id)) return;
  sessions.delete(id);
  try { await hub.remoteScreen.stop(viewerLogin.session, id); } catch { /* already closed */ }
}
async function openSession(transport, codecs) {
  if (currentSession) await closeSession(currentSession);
  const status = await hub.remoteScreen.status(viewerLogin.session);
  const display = status.desktop.displays[0];
  const udp = transport === 'udp';
  // The desktop App's flags (connection.ts screenOpen) for a modern UDP-capable peer;
  // a TCP run omits the screenRtc* opt-ins so the Hub never offers RTC to it.
  const query = 'includeWindows=1&screenCursor=1' + (udp ? (hd ? '&screenRtcHd=1' : '') + '&screenRtc=1&screenRtcRelayFirst=1&screenRtcH264=1&screenRtcInput=1&screenRtcHandover=1' : '');
  const chosen = Array.isArray(codecs) && codecs.length && codecs.every(c => ['h264', 'vp8'].includes(c)) ? codecs : hd ? ['h264'] : ['vp8', 'h264'];
  const body = { desktopId: status.desktop.desktopId, displayId: display.id, displayRevision: display.revision, requestId: randomUUID(), codecs: chosen, quality, flight: SCREEN_FLIGHT_MAX, adaptiveResolution: true };
  const opened = await postHub('/api/screens/sessions?' + query, body, viewerLogin.token);
  if (opened.status !== 201) throw new Error('screen session could not be opened: ' + opened.status + ' ' + await opened.text());
  const join = await opened.json();
  if (udp && (!join.rtc || !join.rtcHandover || !join.rtcInput)) throw new Error('UDP session without rtc/rtcHandover/rtcInput: ' + JSON.stringify({ rtc: join.rtc, rtcHandover: join.rtcHandover, rtcInput: join.rtcInput }));
  if (!udp && join.rtc) throw new Error('TCP session unexpectedly negotiated RTC');
  sessions.set(join.session.id, { join, transport });
  currentSession = join.session.id;
  return { join, wsUrl: hubUrl.replace('https', 'wss'), routeHint: 'tcp_lan_direct', query, codecs: chosen };
}
async function routeOf(sessionId) {
  const live = hub.remoteScreen.sessions?.get?.(sessionId); // read-only peek at the Hub's live session
  const viewerStatus = await hub.remoteScreen.status(viewerLogin.session, { udpStatus: true, rtc: true });
  const ownerStatus = await hub.remoteScreen.status(ownerLogin.session, { udpStatus: true, rtc: true });
  return { direct: live?.direct, route: live?.route, mediaBytesPerMs: live?.mediaBytesPerMs, rtcMode: live?.rtc?.mode, rtcActive: live?.rtc?.activeAtMono !== undefined,
    viewerUdpStatus: viewerStatus.udpStatus, ownerUdpStatus: ownerStatus.udpStatus };
}

function fmt(v, d = 0) { return v === undefined || v === null || Number.isNaN(v) ? '–' : typeof v === 'number' ? v.toFixed(d) : String(v); }
function mean(values) { const xs = values.filter(v => typeof v === 'number' && Number.isFinite(v)); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined; }
/** WebRTC sender samples (BENCHSTAT lines in target.log) inside a scenario's target-clock window. */
function senderSamples(window, kind = 'sender') {
  if (!window) return [];
  let lines;
  try { lines = readFileSync(path.join(run, 'target.log'), 'utf8').split('\n'); } catch { return []; }
  const samples = [];
  for (const line of lines) {
    if (!line.startsWith(`{"kind":"${kind}"`)) continue;
    try { const s = JSON.parse(line); if (s.at > window.start && s.at <= window.end + 500) samples.push(s); } catch { /* partial line */ }
  }
  return samples;
}
/** Adds the sender's and the shaper's per-second figures to a scenario's per-second `series`
 * (series[t] covers [start + t s, start + t + 1 s) on the target clock; a sample describes the
 * second before its `at`, so it is filed under the second holding at - 500 ms). */
function joinSeries(scenario) {
  const series = scenario.series, window = scenario.windowTarget;
  if (!Array.isArray(series) || !window) return;
  const slot = at => { const i = Math.floor((at - 500 - window.start) / 1000); return i >= 0 && i < series.length ? series[i] : undefined; };
  for (const s of senderSamples(window)) {
    const row = slot(s.at); if (!row) continue;
    Object.assign(row, { tgtKbps: s.targetKbps, sentKbps: s.kbps, ceilingKbps: s.ceilingKbps, availKbps: s.availKbps, rttMs: s.rinRttMs, fractionLost: s.fractionLost, rinLost: s.rinLost, encFps: s.encFps, qlr: s.qlr });
  }
  for (const r of shaper?.records ?? []) {
    if (r.at <= window.start || r.at > window.end + 500) continue;
    const row = slot(r.at); if (!row) continue;
    Object.assign(row, { shFwdKbps: r.t2v.fwdKbps, shDropPkts: r.t2v.dropPkts, shQueueMsMax: r.t2v.queueMsMax, shDelayMsMax: r.t2v.delayMsMax });
  }
}
function senderStats(window) {
  const samples = senderSamples(window);
  if (!samples.length) return undefined;
  const nums = k => samples.map(s => s[k]).filter(v => typeof v === 'number' && Number.isFinite(v));
  const mn = k => { const v = nums(k); return v.length ? Math.min(...v) : undefined; };
  const mx = k => { const v = nums(k); return v.length ? Math.max(...v) : undefined; };
  const av = k => { const v = mean(nums(k)); return v === undefined ? undefined : Math.round(v * 10) / 10; };
  const areas = samples.filter(s => s.w && s.h).map(s => ({ w: s.w, h: s.h, a: s.w * s.h }));
  const smallest = areas.length ? areas.reduce((a, b) => (b.a < a.a ? b : a)) : undefined;
  return { samples: samples.length, targetKbpsMin: mn('targetKbps'), targetKbpsMean: av('targetKbps'), kbpsMean: av('kbps'),
    availKbpsMin: mn('availKbps'), availKbpsMean: av('availKbps'), sendDelayMsMean: av('sendDelayMs'), sendDelayMsMax: mx('sendDelayMs'),
    encodeMsMean: av('encMs'), sentFpsMean: av('sentFps'), encFpsMean: av('encFps'), hugeFrames: nums('huge').reduce((a, b) => a + b, 0), keyFrames: nums('keys').reduce((a, b) => a + b, 0),
    nack: nums('nack').reduce((a, b) => a + b, 0), pli: nums('pli').reduce((a, b) => a + b, 0), rtxKbpsMean: av('rtxKbps'), rttMsMean: av('rttMs'),
    remoteRttMsMean: av('rinRttMs'), remoteRttMsMax: mx('rinRttMs'), fractionLostMax: mx('fractionLost'), ceilingKbpsMin: mn('ceilingKbps'), ceilingKbpsMax: mx('ceilingKbps'),
    limitationReasons: [...new Set(samples.map(s => s.qlr).filter(Boolean))], minFrameSize: smallest ? `${smallest.w}x${smallest.h}` : undefined,
    encoderImplementation: [...new Set(samples.map(s => s.impl).filter(Boolean))].join('/') || undefined };
}
function summarize(complete) {
  const runs = results.filter(r => !r.done);
  const first = runs.find(r => r.userAgent) ?? {};
  const scenarioNames = [...new Set(runs.flatMap(r => Object.keys(r.scenarios ?? {})))];
  const transports = [...new Set(runs.map(r => r.transport))];
  const rows = [];
  for (const name of scenarioNames) for (const transport of transports) {
    const per = runs.filter(r => r.transport === transport && r.scenarios?.[name]).map(r => ({ round: r.round, ...r.scenarios[name] }));
    if (!per.length) continue;
    const m = f => mean(per.map(f));
    rows.push({ scenario: name, transport, rounds: per.length,
      presentedFps: m(s => s.presentedFps), sourceFps: m(s => s.sourceFps), p50: m(s => s.frameIntervalMs?.p50), p95: m(s => s.frameIntervalMs?.p95), p99: m(s => s.frameIntervalMs?.p99),
      max: m(s => s.frameIntervalMs?.max), stalls100: m(s => s.stalls100), latP50: m(s => s.glassLatencyMs?.p50), latP95: m(s => s.glassLatencyMs?.p95),
      latP99: m(s => s.glassLatencyMs?.p99), latMax: m(s => s.glassLatencyMs?.max), over250: m(s => s.glassOver250),
      jbMs: m(s => s.webrtc?.jitterBufferMsPerFrame), sendDelayMax: m(s => s.sender?.sendDelayMsMax), tgtKbpsMin: m(s => s.sender?.targetKbpsMin),
      kbps: m(s => transport === 'udp' ? s.webrtc?.kbps ?? s.metrics?.bitrateKbps : s.metrics?.bitrateKbps), psnrTexture: m(s => s.psnrTexture?.mean), psnrTextureMin: m(s => s.psnrTexture?.min),
      psnrText: m(s => s.psnrText?.mean), checksumFails: m(s => s.stampChecksumFailures), inP50: m(s => s.inputToDisplayMs?.p50), inP95: m(s => s.inputToDisplayMs?.p95), movesPerS: m(s => s.deliveredPerSecond),
      inputTransport: [...new Set(per.map(s => s.inputTransport).filter(Boolean))].join('/') || undefined, codec: [...new Set(per.map(s => s.metrics?.codec).filter(Boolean))].join('/'),
      size: [...new Set(per.map(s => s.metrics ? `${s.metrics.width}x${s.metrics.height}` : undefined).filter(Boolean))].join('/'),
      route: [...new Set(per.map(s => s.metrics?.route).filter(Boolean))].join('/'), perRound: per });
  }
  const routes = [...new Set(runs.map(r => `${r.transport}:${r.hub?.route ?? '?'}${r.hub?.direct ? '(direct)' : ''}${r.hub?.rtcMode ? '+rtc:' + r.hub.rtcMode : ''}`))];
  const targetLines = (() => { try { return readFileSync(path.join(run, 'target.log'), 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return undefined; } }).filter(l => l && l.drawn !== undefined); } catch { return []; } })();
  const drawnByScenario = {};
  for (const line of targetLines) (drawnByScenario[line.scenario] ??= []).push(line.drawn);
  const targetDrawFps = Object.fromEntries(Object.entries(drawnByScenario).map(([k, v]) => [k, +(mean(v.slice(1, -1).length ? v.slice(1, -1) : v)).toFixed(1)]));
  const header = { complete, label, git: gitInfo, quality, source: `${sourceW}x${sourceH}`, sourceClock, electron: targetReady?.electron, chrome: targetReady?.chrome, viewerUserAgent: first.userAgent,
    viewerScreen: first.screen, rafHz: [...new Set(runs.map(r => r.rafHz))], routes, clockRttMs: runs.map(r => r.clock && `${r.transport}#${r.round} min ${r.clock.rttMinMs} med ${r.clock.rttMedianMs}`).filter(Boolean),
    targetDrawFps, bind, webOrigin, hubUrl, runDir: run, plan: viewerPlan ?? plan, targetFieldTrials: targetReady?.fieldTrials ?? targetFieldTrials, viewerFieldTrials,
    visibility: runs.map(r => r.visibility && `${r.transport}#${r.round} hidden ${r.visibility.hiddenSeconds}s unfocused ${r.visibility.unfocusedSeconds}s of ${r.visibility.samples}s`).filter(Boolean),
    failures: runs.filter(r => r.error || r.udpFailed).map(r => ({ round: r.round, transport: r.transport, error: r.error, udpFailed: r.udpFailed, rtcProgress: r.rtcProgress, prepareModes: r.prepareModes })),
    timings: runs.map(r => ({ round: r.round, transport: r.transport, ...r.timings, prepareModes: r.prepareModes?.join(',') })),
    mainHints, shaper: shaper?.summary(), offerHints: senderSamples({ start: 0, end: Infinity }, 'offer-hints') };
  // Per-second tables for long scenarios (>= 20 s), e.g. the `steady` plan's video.
  const perSecond = [];
  for (const r of runs) for (const [name, s] of Object.entries(r.scenarios ?? {})) {
    if (!(s.seconds >= 20) || !Array.isArray(s.series)) continue;
    perSecond.push('', `### ${r.transport}#${r.round} ${name}: per second (webrtc packetsLost ${fmt(s.webrtc?.packetsLost)}, glass p50/p95/max ${fmt(s.glassLatencyMs?.p50)}/${fmt(s.glassLatencyMs?.p95)}/${fmt(s.glassLatencyMs?.max)} ms)`, '',
      '| s | frames | glass p50 | glass max | tgt kbps | sent kbps | ceiling kbps | RTT ms (RR) | fractionLost | shaper kbps | shaper drops | shaper queue ms max |', '|---|---|---|---|---|---|---|---|---|---|---|---|',
      ...s.series.map(x => `| ${x.t} | ${x.frames} | ${fmt(x.glassP50)} | ${fmt(x.glassMax)} | ${fmt(x.tgtKbps)} | ${fmt(x.sentKbps)} | ${fmt(x.ceilingKbps)} | ${fmt(x.rttMs, 1)} | ${fmt(x.fractionLost, 3)} | ${fmt(x.shFwdKbps)} | ${fmt(x.shDropPkts)} | ${fmt(x.shQueueMsMax)} |`));
  }
  const md = [`# TaroBird LAN screen bench — ${label}`, '',
    `- git: ${gitInfo.sha}${gitInfo.dirty ? ' (dirty)' : ''} on ${gitInfo.branch}; quality ${quality}; source ${sourceW}x${sourceH} (${sourceClock} clock); Electron ${header.electron ?? '?'} (Chrome ${header.chrome ?? '?'})`,
    `- viewer: ${first.userAgent ?? '?'}; screen ${first.screen ? `${first.screen.w}x${first.screen.h}@${first.screen.dpr}` : '?'}; rAF Hz ${header.rafHz.join('/')}`,
    `- field trials: target ${header.targetFieldTrials ?? 'none'}; local viewer ${localViewer === 'none' ? 'n/a (remote browser: as launched)' : viewerFieldTrials ?? 'none'}`,
    `- page visibility: ${header.visibility.join('; ') || '–'}`,
    `- routes: ${routes.join(', ')}`, `- clock RTT ms: ${header.clockRttMs.join('; ')}`,
    `- selected UDP pair: ${[...new Set(runs.flatMap(r => Object.values(r.scenarios ?? {}).map(s => s.webrtc?.local && `${s.webrtc.local} -> ${s.webrtc.remote}`)).filter(Boolean))].join('; ') || '–'}`,
    `- patch alignment (texture PSNR at 0,0 / best shift): ${runs.map(r => r.patchAlignment && `${r.transport}#${r.round} ${r.patchAlignment.atZero}/${r.patchAlignment.best.psnr}@${r.patchAlignment.best.dx},${r.patchAlignment.best.dy}`).filter(Boolean).join('; ')}`, `- target drawn fps by scenario: ${JSON.stringify(targetDrawFps)}`,
    `- timings: ${header.timings.map(t => `${t.transport}#${t.round} first ${fmt(t.timeToFirstPictureMs)}ms${t.timeToUdpMs !== undefined ? ` udp ${fmt(t.timeToUdpMs)}ms` : ''} control ${fmt(t.timeToControlMs)}ms in=${t.inputTransport ?? '–'}${t.tcpOnlyHeld !== undefined ? ` tcpOnly=${t.tcpOnlyHeld}` : ''}`).join('; ')}`,
    ...(header.failures.length ? [`- failures: ${JSON.stringify(header.failures)}`] : []),
    `- sender offer hints: ${header.offerHints.map(h => `${h.before}${h.mainHints ? ` -> ${h.after} (--main-hints)` : ''}`).join('; ') || '–'}`,
    ...(header.shaper ? [`- shaper ${header.shaper.kbps} kbps, queue ${header.shaper.queueMs} ms (P1 ${header.shaper.p1}, P2 ${header.shaper.p2}): target->viewer fwd ${header.shaper.t2v.fwdPkts} pkts / ${header.shaper.t2v.fwdBytes} B, dropped ${header.shaper.t2v.dropPkts} pkts / ${header.shaper.t2v.dropBytes} B, unroutable ${header.shaper.t2v.unroutablePkts}, queue max ${header.shaper.t2v.queueMsMax} ms; viewer->target fwd ${header.shaper.v2t.fwdPkts} pkts; timer late max ${header.shaper.timerLateMsMax} ms; peers ${JSON.stringify(Object.fromEntries(Object.entries(header.shaper.peers).map(([k, v]) => [k, `${v.used} (${v.learnedFrom})`])))}`] : []), '',
    '| scenario | transport | codec size | pres fps | src fps | int p50 | p95 | p99 | max | stalls>100 | glass p50 | glass p95 | glass p99 | glass max | glass>250 | jb ms/f | kbps | send delay max | tgt kbps min | PSNR texture mean/min | PSNR text | cksum fail | in→disp p50 | p95 | moves/s | input |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map(r => `| ${r.scenario} | ${r.transport} | ${r.codec} ${r.size} | ${fmt(r.presentedFps, 1)} | ${fmt(r.sourceFps, 1)} | ${fmt(r.p50, 1)} | ${fmt(r.p95, 1)} | ${fmt(r.p99, 1)} | ${fmt(r.max, 0)} | ${fmt(r.stalls100, 1)} | ${fmt(r.latP50, 0)} | ${fmt(r.latP95, 0)} | ${fmt(r.latP99, 0)} | ${fmt(r.latMax, 0)} | ${fmt(r.over250, 1)} | ${r.transport === 'udp' ? fmt(r.jbMs, 1) : ''} | ${fmt(r.kbps, 0)} | ${r.transport === 'udp' ? fmt(r.sendDelayMax, 1) : ''} | ${r.transport === 'udp' ? fmt(r.tgtKbpsMin, 0) : ''} | ${fmt(r.psnrTexture, 1)}/${fmt(r.psnrTextureMin, 1)} | ${fmt(r.psnrText, 1)} | ${fmt(r.checksumFails, 0)} | ${r.scenario.startsWith('pointer') ? fmt(r.inP50, 1) : ''} | ${r.scenario.startsWith('pointer') ? fmt(r.inP95, 1) : ''} | ${r.scenario.startsWith('pointer') ? fmt(r.movesPerS, 1) : ''} | ${r.scenario.startsWith('pointer') ? r.inputTransport ?? '–' : ''} |`),
    '', 'Rows average the rounds; per-round values are in summary.json. Intervals are between first rAF sightings of a new stamp counter (quantised to the viewer rAF).', ...perSecond];
  return { header, rows, markdown: md.join('\n') + '\n' };
}
let targetReady, viewerPlan;
async function finish(reason) {
  if (finishing) return finishing;
  finishing = (async () => {
    const summary = summarize(reason === 'complete');
    summary.header.endReason = reason;
    await writeFile(path.join(run, 'summary.json'), JSON.stringify({ ...summary.header, rows: summary.rows, runs: results }, null, 2) + '\n');
    await writeFile(path.join(run, 'summary.md'), summary.markdown);
    say('\n' + summary.markdown);
    say(`run dir: ${run}`);
  })();
  return finishing;
}
async function cleanup() {
  await browser?.close().catch(() => {});
  if (child && child.exitCode === null && !child.signalCode) {
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 5000))]);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }
  await stop?.().catch(() => {});
  shaper?.close();
  web?.closeAllConnections?.(); web?.close();
  await hub?.close().catch(() => {});
}
let done;
const allDone = new Promise(resolve => { done = resolve; });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { say(`\n${signal}: stopping`); done(signal); });

try {
  web = createHttpsServer(tls, async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', webOrigin);
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(page); return; }
      if (req.method === 'GET' && url.pathname === '/viewer.js') { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); res.end(viewerScript); return; }
      if (req.method === 'GET' && url.pathname === '/time') return json(res, 200, { t: Date.now() });
      if (req.method === 'GET' && url.pathname === '/identity') return json(res, 200, hub.auth.publicKey);
      if (req.method === 'GET' && url.pathname === '/config') return json(res, 200, { quality, source: { w: sourceW, h: sourceH }, hubUrl, label, defaultPlan: plan, plans: PLANS, shape: shaper && { bind: shapeBind, p1: shaper.p1, p2: shaper.p2 } });
      if (req.method !== 'POST') return json(res, 404, {});
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 4 * 1024 * 1024) throw new Error('oversized bench request'); }
      const value = body ? JSON.parse(body) : {};
      switch (url.pathname) {
        case '/time': return json(res, 200, { t: Date.now() });
        case '/identity': return json(res, 200, hub.auth.publicKey);
        case '/config': return json(res, 200, { quality, source: { w: sourceW, h: sourceH }, hubUrl, label, defaultPlan: plan, plans: PLANS, shape: shaper && { bind: shapeBind, p1: shaper.p1, p2: shaper.p2 } });
        case '/session': {
          if (!['tcp', 'udp'].includes(value.transport)) return json(res, 400, { error: 'transport' });
          const opened = await openSession(value.transport, value.codecs);
          say(`session ${opened.join.session.id} ${value.transport} rtc=${!!opened.join.rtc} handover=${!!opened.join.rtcHandover} input=${!!opened.join.rtcInput} codecs=${opened.codecs}`);
          return json(res, 200, opened);
        }
        case '/close': await closeSession(value.sessionId); return json(res, 200, { ok: true });
        case '/route': {
          const route = await routeOf(value.sessionId);
          say(`route ${value.sessionId}: direct=${route.direct} route=${route.route} pace=${route.mediaBytesPerMs}B/ms rtc=${route.rtcMode ?? '-'}${route.rtcActive ? '(active)' : ''} viewerUdp=${JSON.stringify(route.viewerUdpStatus)}`);
          if (route.direct !== true) say('  WARNING: the media socket is NOT classified as local-network direct');
          return json(res, 200, route);
        }
        case '/sign': {
          const deviceId = viewerDevice.deviceId;
          const text = screenRtcOfferText({ ...value, deviceId });
          const digest = createHash('sha256').update(text).digest('base64url');
          return json(res, 200, sign(null, deviceProof(deviceId, value.nonce, digest), viewerDevice.privateKey).toString('base64'));
        }
        case '/signal': {
          const result = await postHub('/api/screens/rtc', value, viewerLogin.token);
          if (!result.ok) say(`signal ${value.type} ${value.mode ?? ''} -> ${result.status} ${await result.clone().text()}`);
          return json(res, result.status, await result.json());
        }
        case '/scenario': {
          const file = path.join(run, 'scenario.json');
          await writeFile(file + '.tmp', JSON.stringify({ name: String(value.name), seq: Number(value.seq) }));
          await rename(file + '.tmp', file);
          return json(res, 200, { ok: true });
        }
        case '/log': await appendFile(viewerLog, `${new Date(value.at ?? Date.now()).toISOString()} ${String(value.message).slice(0, 4000)}\n`); return json(res, 200, { ok: true });
        case '/artifact': {
          const name = String(value.name ?? '');
          const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(value.dataUrl ?? ''));
          if (!/^[a-z0-9-]+\.png$/.test(name) || !match) return json(res, 400, {});
          await writeFile(path.join(run, name), Buffer.from(match[1], 'base64'));
          return json(res, 200, { ok: true });
        }
        case '/shaper': {
          // The viewer page's shim: the real port behind a candidate it rewrote (viewer = its offer, target = the answer).
          if (!shaper || !['viewer', 'target'].includes(value.side)) return json(res, 400, {});
          shaper.signal(value.side, Number(value.port), String(value.address ?? ''), value.icePwd);
          say(`shaper: ${value.side} candidate ${value.address}:${value.port} (of ${value.candidates} candidates) -> forwarding to ${shapeBind}:${value.port}`);
          return json(res, 200, { ok: true });
        }
        case '/plan': {
          viewerPlan = value.plan;
          if (Number.isInteger(value.runs) && value.runs > 0) expectedRuns = value.runs;
          say(`viewer plan: ${value.runs} runs, ${JSON.stringify(value.plan)}`);
          return json(res, 200, { ok: true });
        }
        case '/result': {
          // Join the target's WebRTC sender samples to each scenario window (target clock).
          await new Promise(resolve => setTimeout(resolve, 1200)); // let the last per-second sample land
          for (const scenario of Object.values(value.scenarios ?? {})) {
            const sender = senderStats(scenario.windowTarget);
            if (sender) scenario.sender = sender;
            joinSeries(scenario);
          }
          await appendFile(resultsFile, JSON.stringify(value) + '\n');
          if (value.done) {
            say(value.fatal ? `viewer FAILED: ${value.fatal}` : `viewer reported DONE (failures ${value.failures ?? 0})`);
            json(res, 200, { ok: true }); done(value.fatal ? 'viewer-fatal' : 'complete'); return;
          }
          results.push(value);
          const s = value.scenarios ?? {};
          say(`result ${value.transport}#${value.round}${value.error ? ' ERROR ' + value.error : ''}${value.udpFailed ? ' UDP FAILED ' + value.rtcProgress : ''} first=${value.timings?.timeToFirstPictureMs}ms`
            + Object.entries(s).map(([k, v]) => ` | ${k} ${v.presentedFps}fps/src ${v.sourceFps} p95 ${v.frameIntervalMs?.p95} lat50 ${v.glassLatencyMs?.p50} ck ${v.stampChecksumFailures}${v.inputToDisplayMs ? ` in50 ${v.inputToDisplayMs.p50}` : ''}`).join(''));
          json(res, 200, { ok: true });
          if (results.length >= expectedRuns) setTimeout(() => done('complete'), 3000); // in case the DONE post is lost
          return;
        }
        default: return json(res, 404, {});
      }
    } catch (error) { console.error('web', req.url, error?.message ?? error); if (!res.headersSent) json(res, 500, { error: String(error?.message ?? error) }); }
  });
  await new Promise((resolve, reject) => { web.once('error', reject); web.listen(port, bind, resolve); });

  hub = await HubServer.start({ stateDir: hostDir, origins: [webOrigin], tlsListeners: [{ host: bind, port: hubPort, tls, exposure: 'public' }] });
  const owner = testDevice('bench_owner'), paired = testDevice('bench_viewer');
  await hub.enrollLocalController(deviceFields(owner)); await enrollTrusted(hub.auth, paired);
  ownerLogin = await loginFor(hub.auth, owner); viewerLogin = await loginFor(hub.auth, paired);
  viewerDevice = paired;
  const command = { operation: 'screen.configure', expectedRevision: 0, enabled: true, udpBoost: true, requestId: randomUUID(),
    grants: [{ deviceId: paired.deviceId, publicKey: paired.publicKey, permission: 'control' }] };
  const proof = await hub.auth.prepareDeviceAction({ operation: 'screen-grant', target: hashSecret(screenConfigureText(command)) }, ownerLogin.token, ownerLogin.session);
  await hub.remoteScreen.configure(ownerLogin.session, command, { nonce: proof.nonce, signature: sign(null, Buffer.from(deviceActionProofText(proof)), owner.privateKey).toString('base64') });
  const policy = (await hub.remoteScreen.status(ownerLogin.session, { udpStatus: true })).policy;
  if (!policy?.udpBoost) throw new Error('UDP preference was not saved');
  stop = await startHubControl(hostDir, () => ({ running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }),
    () => {}, { screenServiceTicket: id => hub.remoteScreen.serviceTicket(id) });

  const electronLog = path.join(run, 'electron.log');
  // 1:1 device pixels for the synthetic source (see the bench main).
  child = spawn(values.electron, ['--force-device-scale-factor=1', ...(targetFieldTrials ? [`--force-fieldtrials=${targetFieldTrials}`] : []), ...(values['target-app-trials'] ? ['--bench-app-trials'] : []), app, hostDir, quality, String(sourceW), String(sourceH), run, sourceClock, ...(values['surface-lab'] ? ['surface'] : [])], { env: helperEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
  let lastEcho = 0;
  const tee = chunk => {
    void appendFile(electronLog, chunk);
    for (const line of String(chunk).split('\n')) {
      if (!line.startsWith('[target] ')) continue;
      // Echo target lines sparsely (every 5 s) plus anything that is not a periodic sample.
      const periodic = line.includes('"drawn"');
      if (!periodic || Date.now() - lastEcho > 5000) { if (periodic) lastEcho = Date.now(); console.error(line.length > 400 ? line.slice(0, 400) + '…' : line); }
    }
  };
  child.stdout.on('data', tee); child.stderr.on('data', tee);
  child.once('exit', (code, signal) => { if (!finished) { say(`Electron target exited (${code ?? signal})`); done('target-exit'); } });
  const deadline = performance.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`Electron target exited: ${child.exitCode ?? child.signalCode}`);
    desktopStatus = await hub.remoteScreen.status(viewerLogin.session);
    if (desktopStatus.desktop && existsSync(path.join(run, 'target.ready'))) break;
    if (performance.now() > deadline) throw new Error('Electron target did not register');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  targetReady = JSON.parse(await readFile(path.join(run, 'target.ready'), 'utf8'));
  const display = desktopStatus.desktop.displays[0];
  say(`target ready: Electron ${targetReady.electron}, display ${JSON.stringify(display.bounds ?? display)}`);

  const planParam = planOverride ? encodeURIComponent(JSON.stringify(planOverride)) : planName;
  const viewerUrl = `${webOrigin}/?plan=${planParam}${values.rounds ? `&rounds=${plan.rounds}` : ''}&label=${encodeURIComponent(label)}`;
  const viewerArgs = ['--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required', ...(viewerFieldTrials ? [`--force-fieldtrials=${viewerFieldTrials}`] : [])];
  say('');
  say(`Run dir: ${run}`);
  say(`Hub TLS listener: ${hubUrl} (self-signed; SAN IP:${bind})`);
  if (targetFieldTrials) say(`Target field trials: ${targetFieldTrials}`);
  say(`Open on the viewer machine (Chrome/Edge):\n  ${viewerUrl}`);
  say(`  (URL overrides: rounds=N, transports=tcp,udp, scenarios=static:6,video:12[:settleMs],..., plan=default|burst)`);
  say(`Recommended: chrome --user-data-dir=<fresh temp dir> ${viewerArgs.map(a => a.includes(' ') ? `"${a}"` : a).join(' ')} "${viewerUrl}"`);
  say(`Expecting ${expectedRuns} runs (${plan.rounds} rounds x ${plan.transports.join('+')}); timeout ${timeoutMs / 60000} min.`);
  say('');

  if (localViewer !== 'none') {
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: localViewer === 'headless', args: viewerArgs });
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    const tab = await context.newPage();
    tab.on('pageerror', error => { console.error('local viewer error', error.message); void appendFile(viewerLog, 'pageerror ' + error.message + '\n'); });
    tab.on('console', message => { if (message.type() === 'error') void appendFile(viewerLog, 'console ' + message.text() + '\n'); });
    await tab.goto(viewerUrl);
  }
  const timer = setTimeout(() => done('timeout'), timeoutMs);
  const reason = await allDone;
  clearTimeout(timer);
  finished = true;
  await finish(reason);
} finally {
  finished = true;
  await cleanup();
}
process.exit(0);
