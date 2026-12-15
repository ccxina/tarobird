// Viewer page for screen-lan-bench.mjs (#747): runs the production
// RemoteScreenViewer against the bench Hub over a real LAN and measures what
// is actually presented, by decoding the stamp/pointer strips the synthetic
// target draws into every frame.
import { RemoteScreenViewer, supportedScreenCodecs, type ViewerState } from '../../src/remote-screen-viewer.js';
import type { ScreenViewerTransport } from '../../src/screen-viewer-transport.js';
import type { ScreenRtcSignaling } from '../../src/screen-rtc-receiver.js';
import type { ScreenJoin } from '../../../src/client-protocol/remote-screen.js';
import type { ScreenRouteKind } from '../../../src/client-protocol/screen-metrics.js';
import { SCREEN_FLIGHT_MAX, type ScreenQuality } from '../../../src/client-protocol/screen-quality.js';
import { verifyEd25519 } from '../../src/native.js';

// ---- Shared layout: an identical copy lives in screen-lan-bench-main.mjs
// (BENCH_LAYOUT, BENCH_SCENARIOS, drawPatch). Change both together.
const LAYOUT = {
  cell: 16, margin: 16, cols: 16,
  band: { x: 0, y: 0, w: 608, h: 96 },
  stamp: { x: 16, y: 16, rows: 4 },
  pointer: { x: 320, y: 16, rows: 3 },
  patch: { x: 16, y: 112, size: 256 },
  patchFont: '11px Arial, Helvetica, sans-serif', patchText: 'TaroBird 747 LAN Aa0', patchChroma: 30,
} as const;
const SCENARIO_IDS: Record<string, number> = { static: 1, drag: 2, scroll: 3, video: 4, pointer: 5 };
function drawPatch(ctx: CanvasRenderingContext2D, x: number, y: number, L: typeof LAYOUT) {
  const size = L.patch.size, half = size / 2, tau = Math.PI * 2;
  const tex = ctx.createImageData(half, size);
  for (let py = 0; py < size; py++) for (let px = 0; px < half; px++) {
    // Detail (6..27 px, most energy at 11..27) in luminance; colour varies only at 31..37 px, so 4:2:0 chroma is not the limit.
    const l = 128 + 8 * Math.sin(tau * px / 6) + 30 * Math.sin(tau * px / 11) + 26 * Math.sin(tau * (px + py) / 19) + 20 * Math.sin(tau * py / 27 + 1);
    const cr = L.patchChroma * Math.sin(tau * py / 37), cb = L.patchChroma * Math.sin(tau * (px - py) / 31 + 2);
    let r = l + cr, g = l - 0.5 * (cr + cb), b = l + cb;
    if ((px + py) % 32 < 3) r = g = b = 16;
    else if ((px - py + 1024) % 48 < 3) r = g = b = 240;
    const i = (py * half + px) * 4;
    tex.data[i] = Math.round(r); tex.data[i + 1] = Math.round(g); tex.data[i + 2] = Math.round(b); tex.data[i + 3] = 255;
  }
  ctx.putImageData(tex, x, y);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(x + half, y, half, size);
  ctx.fillStyle = '#202020'; ctx.font = L.patchFont; ctx.textBaseline = 'alphabetic';
  for (let line = 0; line < 8; line++) ctx.fillText(L.patchText, x + half + 4, y + 22 + line * 30);
}
// ---- end of shared block

type Transport = 'tcp' | 'udp';
/** `pointer` entries run the control + pointer-sweep measurement. `pointerSeconds` (legacy) appends one. */
type Plan = { rounds: number; transports: Transport[]; scenarios: { name: string; seconds: number; settleMs?: number }[]; pointerSeconds?: number; settleMs?: number };
type Config = { quality: ScreenQuality; source: { w: number; h: number }; hubUrl: string; label: string; defaultPlan: Plan; plans: Record<string, Plan>; shape?: { bind: string; p1: number; p2: number } };
type Session = { join: ScreenJoin; wsUrl: string; routeHint?: ScreenRouteKind; query: string; codecs: string[] };

// Keep every RTCPeerConnection the receiver creates, to read getStats().
const peers: RTCPeerConnection[] = [];
/** --shape-kbps: the bench's UDP shaper sockets (P1 faces the target, P2 the viewer). */
let benchShape: { bind: string; p1: number; p2: number } | undefined;
/** Replace every a=candidate line with ONE host candidate at address:port (one per m-section that
 * had candidates). The kept candidate is the IPv4 or mDNS UDP host candidate at `address` if there
 * is one, else the first; IPv6, TCP, srflx/relay and the rest are dropped. */
function rewriteCandidates(sdp: string, address: string, port: number) {
  const lines = sdp.split('\n');
  const fields = lines.filter(l => l.startsWith('a=candidate:')).map(l => l.replace(/\r$/, '').split(/\s+/));
  const usable = fields.filter(f => f[1] === '1' && f[2]?.toLowerCase() === 'udp' && f[6] === 'typ' && f[7] === 'host'
    && (/^\d+\.\d+\.\d+\.\d+$/.test(f[4] ?? '') || /^[^.]+\.local$/i.test(f[4] ?? '')));
  const chosen = usable.find(f => f[4] === address) ?? usable[0];
  if (!chosen) return { sdp, total: fields.length };
  const replacement = [...chosen.slice(0, 4), address, String(port), ...chosen.slice(6)].join(' ');
  const out: string[] = [];
  let placed = false;
  for (const line of lines) {
    if (line.startsWith('m=')) placed = false;
    if (line.startsWith('a=candidate:')) {
      if (!placed) { out.push(replacement + (line.endsWith('\r') ? '\r' : '')); placed = true; }
      continue;
    }
    out.push(line);
  }
  return { sdp: out.join('\n'), total: fields.length, real: { address: chosen[4]!, port: Number(chosen[5]) } };
}
{
  const Native = window.RTCPeerConnection;
  const reported = new WeakMap<RTCPeerConnection, string>();
  // The ICE password lets the shaper re-sign the STUN responses whose mapped address it corrects.
  const report = (pc: RTCPeerConnection, side: 'viewer' | 'target', real: { address: string; port: number }, total: number, sdp: string) => {
    const key = `${side}:${real.port}`;
    if (side === 'viewer' && reported.get(pc) === key) return;
    if (side === 'viewer') reported.set(pc, key);
    const icePwd = /^a=ice-pwd:(\S+)/m.exec(sdp)?.[1];
    void fetch('/shaper', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ side, port: real.port, address: real.address, candidates: total, icePwd }) }).catch(() => {});
  };
  const Shim = class extends Native {
    constructor(config?: RTCConfiguration) { super(config); peers.push(this); }
    // The receiver verifies the answer's signature on the SDP it got, then applies it here: the
    // target's candidates become ONE candidate at P2, so the viewer only sends to the shaper.
    override async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
      if (benchShape && description?.type === 'answer' && typeof description.sdp === 'string') {
        const r = rewriteCandidates(description.sdp, benchShape.bind, benchShape.p2);
        if (r.real) { report(this, 'target', r.real, r.total, description.sdp); description = { type: 'answer', sdp: r.sdp }; }
        else remoteLog('shaper: answer has no usable host candidate');
      }
      return super.setRemoteDescription(description);
    }
  };
  // screenRtcGather reads `localDescription.sdp` after gathering and that SDP is what gets signed and
  // sent: the viewer's own candidates become ONE candidate at P1, so the target only sends to the shaper.
  const nativeLocal = Object.getOwnPropertyDescriptor(Native.prototype, 'localDescription')!;
  Object.defineProperty(Shim.prototype, 'localDescription', {
    configurable: true, enumerable: true,
    get(this: RTCPeerConnection) {
      const d = nativeLocal.get!.call(this) as RTCSessionDescription | null;
      if (!benchShape || !d || d.type !== 'offer') return d;
      const r = rewriteCandidates(d.sdp, benchShape.bind, benchShape.p1);
      if (!r.real) return d;
      report(this, 'viewer', r.real, r.total, d.sdp);
      return new RTCSessionDescription({ type: d.type, sdp: r.sdp });
    },
  });
  window.RTCPeerConnection = Shim as typeof RTCPeerConnection;
}

const canvas = document.querySelector('canvas')!;
const video = document.querySelector('video')!;
const statusLine = document.getElementById('status')!;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const post = async <T = unknown>(path: string, body?: unknown): Promise<T> => {
  const response = await fetch(path, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`bench HTTP ${path} ${response.status} ${await response.text().catch(() => '')}`);
  return response.json() as Promise<T>;
};
const remoteLog = (message: string) => { void post('/log', { at: Date.now(), message }).catch(() => {}); };
const status = (text: string) => { statusLine.textContent = text; remoteLog(text); };
let planFinished = false;
window.addEventListener('error', event => {
  remoteLog('error ' + event.message);
  // A module-level failure stops the plan: tell the bench instead of hanging until its timeout.
  if (!planFinished && /bench HTTP|Uncaught/.test(event.message)) {
    planFinished = true;
    statusLine.textContent = 'FAILED: ' + event.message;
    void post('/result', { done: true, fatal: event.message }).catch(() => {});
  }
});
window.addEventListener('unhandledrejection', event => remoteLog('rejection ' + String((event.reason as Error)?.stack ?? event.reason)));
const until = async (f: () => boolean, ms: number, step = 20) => {
  const deadline = performance.now() + ms;
  while (!f()) { if (performance.now() > deadline) return false; await sleep(step); }
  return true;
};

const params = new URLSearchParams(location.search);
const config = await post<Config>('/config');
benchShape = config.shape;
if (benchShape) remoteLog(`shaper: offers -> ${benchShape.bind}:${benchShape.p1}, answers -> ${benchShape.bind}:${benchShape.p2}`);
const SRC = config.source;
const label = params.get('label') ?? config.label;
// plan=<name>|<json>; then rounds=N, transports=tcp,udp, scenarios=static:6,video:12[:settleMs],... override it.
const planParam = params.get('plan');
const plan: Plan = structuredClone(planParam && config.plans[planParam] ? config.plans[planParam]!
  : { ...config.defaultPlan, ...(planParam && planParam !== 'default' ? JSON.parse(planParam) as Partial<Plan> : {}) });
if (params.get('rounds')) plan.rounds = Math.max(1, Number(params.get('rounds')));
if (params.get('transports')) plan.transports = params.get('transports')!.split(',').filter((t): t is Transport => t === 'tcp' || t === 'udp');
if (params.get('scenarios')) plan.scenarios = params.get('scenarios')!.split(',').map(part => {
  const [name, seconds, settle] = part.split(':');
  if (!name || !(name in SCENARIO_IDS)) throw new Error('bench HTTP unknown scenario ' + name);
  return { name, seconds: Number(seconds || 10), ...(settle !== undefined ? { settleMs: Number(settle) } : {}) };
});
if (plan.pointerSeconds && !plan.scenarios.some(s => s.name === 'pointer')) plan.scenarios.push({ name: 'pointer', seconds: plan.pointerSeconds });
await post('/plan', { runs: plan.rounds * plan.transports.length, plan });
canvas.parentElement!.style.width = `min(100vw, ${SRC.w}px)`;
const hubKey: string = await post('/identity');

// The Hub's TLS listener is another port with the same self-signed
// certificate: make sure this browser accepts it before any WebSocket.
for (;;) {
  try { await fetch(config.hubUrl + '/', { mode: 'no-cors', cache: 'no-store' }); break; }
  catch {
    statusLine.innerHTML = '';
    const link = Object.assign(document.createElement('a'), { href: config.hubUrl + '/', target: '_blank', textContent: config.hubUrl });
    statusLine.append('Hub certificate not accepted: open ', link, ' once and accept it (or start the browser with --ignore-certificate-errors). Retrying…');
    await sleep(2000);
  }
}

// ---------- strip decoding ----------
const scratch = document.createElement('canvas');
scratch.width = LAYOUT.band.w; scratch.height = LAYOUT.band.h;
const sctx = scratch.getContext('2d', { willReadFrequently: true })!;
const patchScratch = document.createElement('canvas');
patchScratch.width = patchScratch.height = LAYOUT.patch.size;
const pctx = patchScratch.getContext('2d', { willReadFrequently: true })!;
const reference = (() => {
  const c = document.createElement('canvas'); c.width = c.height = LAYOUT.patch.size;
  const x = c.getContext('2d', { willReadFrequently: true })!; drawPatch(x, 0, 0, LAYOUT);
  return luma(x.getImageData(0, 0, LAYOUT.patch.size, LAYOUT.patch.size).data);
})();
function luma(data: Uint8ClampedArray) {
  const out = new Float32Array(data.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = 0.299 * data[i * 4]! + 0.587 * data[i * 4 + 1]! + 0.114 * data[i * 4 + 2]!;
  return out;
}
let viewer: RemoteScreenViewer | undefined;
function source(): { el: CanvasImageSource; w: number; h: number } | undefined {
  if (viewer?.state.rtcVideoActive && video.readyState >= 2 && video.videoWidth) return { el: video, w: video.videoWidth, h: video.videoHeight };
  if (canvas.width > 1 && canvas.height > 1) return { el: canvas, w: canvas.width, h: canvas.height };
  return undefined;
}
function readBytes(img: Uint8ClampedArray, x0: number, y0: number, rows: number) {
  const bytes = new Uint8Array(Math.ceil(rows * LAYOUT.cols / 8));
  const W = LAYOUT.band.w, c = LAYOUT.cell;
  for (let i = 0; i < rows * LAYOUT.cols; i++) {
    const cx = x0 + (i % LAYOUT.cols) * c + c / 2, cy = y0 + Math.floor(i / LAYOUT.cols) * c + c / 2;
    let sum = 0;
    for (let dy = -2; dy < 2; dy++) for (let dx = -2; dx < 2; dx++) {
      const p = ((cy + dy) * W + cx + dx) * 4;
      sum += 0.299 * img[p]! + 0.587 * img[p + 1]! + 0.114 * img[p + 2]!;
    }
    const level = sum / 16;
    if (level >= 128) { bytes[i >> 3]! |= 1 << (7 - (i & 7)); levels.white += level; levels.whiteN++; }
    else { levels.black += level; levels.blackN++; }
  }
  return bytes;
}
/** Decoded luma of the pure black (0) and white (255) strip cells: shows level/range errors. */
const levels = { black: 0, blackN: 0, white: 0, whiteN: 0 };
const xor = (bytes: Uint8Array, n: number) => { let v = 0; for (let i = 0; i < n; i++) v ^= bytes[i]!; return v; };
type Strip = { stamp?: { ms: number; counter: number; sid: number }; pointer?: { x: number; count: number }; stampBad: boolean; pointerBad: boolean; scaled: boolean };
function grab(): Strip | undefined {
  const src = source(); if (!src) return undefined;
  const sx = src.w / SRC.w, sy = src.h / SRC.h;
  try { sctx.drawImage(src.el, 0, 0, LAYOUT.band.w * sx, LAYOUT.band.h * sy, 0, 0, LAYOUT.band.w, LAYOUT.band.h); } catch { return undefined; }
  const img = sctx.getImageData(0, 0, LAYOUT.band.w, LAYOUT.band.h).data;
  const s = readBytes(img, LAYOUT.stamp.x, LAYOUT.stamp.y, LAYOUT.stamp.rows);
  const p = readBytes(img, LAYOUT.pointer.x, LAYOUT.pointer.y, LAYOUT.pointer.rows);
  const stampOk = xor(s, 7) === s[7], pointerOk = xor(p, 4) === p[4] && p[5] === 0;
  return {
    stamp: stampOk ? { ms: ((s[0]! << 24) | (s[1]! << 16) | (s[2]! << 8) | s[3]!) >>> 0, counter: (s[4]! << 8) | s[5]!, sid: s[6]! } : undefined,
    pointer: pointerOk ? { x: (p[0]! << 8) | p[1]!, count: (p[2]! << 8) | p[3]! } : undefined,
    stampBad: !stampOk, pointerBad: !pointerOk, scaled: src.w !== SRC.w || src.h !== SRC.h,
  };
}
function patchPsnr() {
  const src = source(); if (!src) return undefined;
  const sx = src.w / SRC.w, sy = src.h / SRC.h, size = LAYOUT.patch.size;
  try { pctx.drawImage(src.el, LAYOUT.patch.x * sx, LAYOUT.patch.y * sy, size * sx, size * sy, 0, 0, size, size); } catch { return undefined; }
  const got = luma(pctx.getImageData(0, 0, size, size).data);
  let texture = 0, text = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x, d = got[i]! - reference[i]!;
    if (x < size / 2) texture += d * d; else text += d * d;
  }
  const psnr = (sum: number) => { const mse = sum / (size * size / 2); return mse <= 1e-9 ? 99 : 10 * Math.log10(255 * 255 / mse); };
  return { texture: psnr(texture), text: psnr(text) };
}

/** Texture-half PSNR at small pixel shifts: proves the patch is sampled where it was drawn. */
function patchAlignment() {
  const src = source(); if (!src) return undefined;
  const sx = src.w / SRC.w, sy = src.h / SRC.h, size = LAYOUT.patch.size, m = 3, span = size + 2 * m;
  const c = document.createElement('canvas'); c.width = c.height = span;
  const x = c.getContext('2d', { willReadFrequently: true })!;
  x.drawImage(src.el, (LAYOUT.patch.x - m) * sx, (LAYOUT.patch.y - m) * sy, span * sx, span * sy, 0, 0, span, span);
  const got = luma(x.getImageData(0, 0, span, span).data);
  const shifts: { dx: number; dy: number; psnr: number }[] = [];
  for (let dy = -m; dy <= m; dy++) for (let dx = -m; dx <= m; dx++) {
    let sum = 0;
    for (let y = 0; y < size; y++) for (let xx = 0; xx < size / 2; xx++) { const d = got[(y + m + dy) * span + xx + m + dx]! - reference[y * size + xx]!; sum += d * d; }
    const mse = sum / (size * size / 2);
    shifts.push({ dx, dy, psnr: Math.round((mse <= 1e-9 ? 99 : 10 * Math.log10(255 * 255 / mse)) * 100) / 100 });
  }
  const best = shifts.reduce((a, b) => (b.psnr > a.psnr ? b : a));
  // Systematic level error at (0,0): got ≈ gain * reference + offset; PSNR after removing it.
  let sRR = 0, sR = 0, sG = 0, sRG = 0, n = 0;
  for (let y = 0; y < size; y++) for (let xx = 0; xx < size / 2; xx++) {
    const r = reference[y * size + xx]!, g = got[(y + m) * span + xx + m]!;
    sR += r; sG += g; sRR += r * r; sRG += r * g; n++;
  }
  const gain = (n * sRG - sR * sG) / (n * sRR - sR * sR), offset = (sG - gain * sR) / n;
  let fitted = 0;
  for (let y = 0; y < size; y++) for (let xx = 0; xx < size / 2; xx++) { const d = got[(y + m) * span + xx + m]! - (gain * reference[y * size + xx]! + offset); fitted += d * d; }
  const fittedPsnr = Math.round(10 * Math.log10(255 * 255 / Math.max(1e-9, fitted / n)) * 100) / 100;
  return { gain: Math.round(gain * 1000) / 1000, offset: Math.round(offset * 10) / 10, psnrAfterLevelFit: fittedPsnr, atZero: shifts.find(s => s.dx === 0 && s.dy === 0)!.psnr, best, source: src.el === video ? 'video' : 'canvas', size: `${src.w}x${src.h}` };
}

// ---------- statistics ----------
const round = (v: number | undefined, d = 1) => v === undefined || !Number.isFinite(v) ? undefined : Math.round(v * 10 ** d) / 10 ** d;
function dist(values: number[]) {
  if (!values.length) return { n: 0 };
  const s = [...values].sort((a, b) => a - b), q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
  return { n: s.length, mean: round(s.reduce((a, b) => a + b, 0) / s.length), p50: round(q(0.5)), p95: round(q(0.95)), p99: round(q(0.99)), max: round(s.at(-1)), min: round(s[0]) };
}

// ---------- clock ----------
async function estimateClock() {
  const samples: { rtt: number; offset: number }[] = [];
  for (let i = 0; i < 15; i++) {
    const w0 = Date.now(), m0 = performance.now();
    const { t } = await post<{ t: number }>('/time', {});
    const m1 = performance.now(), w1 = w0 + (m1 - m0);
    samples.push({ rtt: m1 - m0, offset: t - (w0 + w1) / 2 });
  }
  const best = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  const rtts = samples.map(s => s.rtt).sort((a, b) => a - b);
  return { offsetMs: round(best.offset, 2)!, rttMinMs: round(rtts[0], 2), rttMedianMs: round(rtts[Math.floor(rtts.length / 2)], 2) };
}

// ---------- rAF measurement loop ----------
type Appear = { t: number; counter: number; latency: number };
type Acc = {
  name: string; sid: number; start: number; startWall: number; ticks: number; samples: number; stampBad: number; pointerBad: number; noStrip: number; otherScenario: number; scaled: boolean;
  frames: Appear[]; lastRaw?: number; unwrapped: number; firstStampMs?: number; lastStampMs?: number; firstUnwrapped?: number; skipped: number;
  ptr: { t: number; x: number; count: number }[]; psnrTexture: number[]; psnrText: number[]; rvfc: number; pc: PcSample[]; udpSeen: boolean; sourcesSeen: Set<string>;
};
let acc: Acc | undefined;
let clockOffsetMs = 0;
let rafTicks = 0;
let lastPsnrAt = 0;
let lastPointerX: number | undefined;
const rafLoop = () => {
  requestAnimationFrame(rafLoop);
  rafTicks++;
  const a = acc; if (!a) return;
  const now = performance.now();
  a.ticks++;
  const strip = grab();
  if (!strip) { a.noStrip++; return; }
  a.samples++;
  a.sourcesSeen.add(viewer?.state.rtcVideoActive ? 'video' : 'canvas');
  if (strip.scaled) a.scaled = true;
  if (viewer?.state.metrics?.udpConnected) a.udpSeen = true;
  if (strip.stampBad) a.stampBad++;
  if (strip.stamp) {
    const { ms, counter, sid } = strip.stamp;
    if (sid !== a.sid) a.otherScenario++;
    else if (a.lastRaw !== counter) {
      const delta = a.lastRaw === undefined ? 0 : (counter - a.lastRaw + 0x10000) & 0xffff;
      if (a.lastRaw !== undefined && delta > 1 && delta < 0x8000) a.skipped += delta - 1;
      a.unwrapped += a.lastRaw === undefined ? 0 : delta;
      a.lastRaw = counter;
      a.firstUnwrapped ??= a.unwrapped;
      // Glass latency against the target clock, modulo 2^32 (Date.now() low bits).
      const targetNow = (Math.floor(Date.now() + clockOffsetMs) % 0x100000000);
      let latency = (targetNow - ms + 0x100000000) % 0x100000000;
      if (latency > 0x80000000) latency -= 0x100000000;
      a.frames.push({ t: now, counter: a.unwrapped, latency });
      a.firstStampMs ??= ms; a.lastStampMs = ms;
    }
  }
  if (strip.pointerBad) a.pointerBad++;
  if (strip.pointer && strip.pointer.x !== lastPointerX) {
    lastPointerX = strip.pointer.x;
    a.ptr.push({ t: now, x: strip.pointer.x, count: strip.pointer.count });
  }
  if (now - lastPsnrAt >= 500) {
    lastPsnrAt = now;
    const psnr = patchPsnr();
    if (psnr) { a.psnrTexture.push(psnr.texture); a.psnrText.push(psnr.text); }
  }
};
requestAnimationFrame(rafLoop);
const rvfcLoop = () => {
  if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(() => { if (acc && viewer?.state.rtcVideoActive) acc.rvfc++; rvfcLoop(); });
};
rvfcLoop();

// ---------- WebRTC stats ----------
type PcSample = Record<string, number | string | undefined> & { at: number; pc: number };
async function pcSample(): Promise<PcSample | undefined> {
  const index = peers.map((pc, i) => ({ pc, i })).reverse().find(({ pc }) => pc.connectionState === 'connected');
  if (!index) return undefined;
  const stats = await index.pc.getStats();
  const all = [...stats.values()] as Record<string, unknown>[];
  const inbound = all.find(s => s.type === 'inbound-rtp' && s.kind === 'video');
  if (!inbound) return undefined;
  const transport = stats.get(inbound.transportId as string) as Record<string, unknown> | undefined;
  const pair = transport && stats.get(transport.selectedCandidatePairId as string) as Record<string, unknown> | undefined;
  const cand = (id: unknown) => { const c = stats.get(id as string) as Record<string, unknown> | undefined; return c ? `${c.candidateType}/${c.protocol}/${c.address ?? c.ip ?? ''}:${c.port ?? ''}` : undefined; };
  const n = (k: string) => typeof inbound[k] === 'number' ? inbound[k] as number : undefined;
  return { at: performance.now(), pc: index.i, framesDecoded: n('framesDecoded'), framesDropped: n('framesDropped'), framesPerSecond: n('framesPerSecond'), framesReceived: n('framesReceived'),
    bytesReceived: n('bytesReceived'), jitterBufferDelay: n('jitterBufferDelay'), jitterBufferEmittedCount: n('jitterBufferEmittedCount'), totalDecodeTime: n('totalDecodeTime'),
    jitterBufferTargetDelay: n('jitterBufferTargetDelay'), jitterBufferMinimumDelay: n('jitterBufferMinimumDelay'), totalProcessingDelay: n('totalProcessingDelay'),
    freezeCount: n('freezeCount'), totalFreezesDuration: n('totalFreezesDuration'), pauseCount: n('pauseCount'), totalPausesDuration: n('totalPausesDuration'),
    nackCount: n('nackCount'), pliCount: n('pliCount'), firCount: n('firCount'), packetsLost: n('packetsLost'), packetsReceived: n('packetsReceived'),
    frameWidth: n('frameWidth'), frameHeight: n('frameHeight'), decoderImplementation: inbound.decoderImplementation as string | undefined,
    rttMs: typeof pair?.currentRoundTripTime === 'number' ? (pair.currentRoundTripTime as number) * 1000 : undefined,
    codec: (stats.get(inbound.codecId as string) as Record<string, unknown> | undefined)?.mimeType as string | undefined,
    local: cand(pair?.localCandidateId), remote: cand(pair?.remoteCandidateId) };
}
setInterval(() => { if (acc && viewer?.state.metrics?.udpConnected) void pcSample().then(s => { if (s && acc) acc.pc.push(s); }).catch(() => {}); }, 1000);
function pcSummary(samples: PcSample[]) {
  if (samples.length < 2) return samples.length ? { samples: 1, last: samples[0] } : undefined;
  const first = samples[0]!, last = samples.at(-1)!;
  if (first.pc !== last.pc) return { samples: samples.length, peerChanged: true, last };
  const d = (k: string) => typeof last[k] === 'number' && typeof first[k] === 'number' ? (last[k] as number) - (first[k] as number) : undefined;
  const seconds = (last.at - first.at) / 1000;
  const decoded = d('framesDecoded'), emitted = d('jitterBufferEmittedCount');
  const fpsValues = samples.map(s => s.framesPerSecond).filter((v): v is number => typeof v === 'number');
  const rtts = samples.map(s => s.rttMs).filter((v): v is number => typeof v === 'number');
  return {
    samples: samples.length, seconds: round(seconds, 2), framesDecoded: decoded, decodedFps: round(decoded! / seconds), framesDropped: d('framesDropped'), framesReceived: d('framesReceived'),
    framesPerSecondMean: round(fpsValues.reduce((a, b) => a + b, 0) / (fpsValues.length || 1)), kbps: round(d('bytesReceived')! * 8 / 1000 / seconds, 0),
    jitterBufferMsPerFrame: emitted ? round(d('jitterBufferDelay')! / emitted * 1000) : undefined,
    jitterBufferTargetMsPerFrame: emitted && d('jitterBufferTargetDelay') !== undefined ? round(d('jitterBufferTargetDelay')! / emitted * 1000) : undefined,
    jitterBufferMinimumMsPerFrame: emitted && d('jitterBufferMinimumDelay') !== undefined ? round(d('jitterBufferMinimumDelay')! / emitted * 1000) : undefined,
    processingMsPerFrame: decoded && d('totalProcessingDelay') !== undefined ? round(d('totalProcessingDelay')! / decoded * 1000) : undefined,
    decodeMsPerFrame: decoded ? round(d('totalDecodeTime')! / decoded * 1000, 2) : undefined,
    freezeCount: d('freezeCount'), totalFreezesDurationS: round(d('totalFreezesDuration'), 3), pauseCount: d('pauseCount'), nackCount: d('nackCount'), pliCount: d('pliCount'), firCount: d('firCount'),
    packetsLost: d('packetsLost'), packetsReceived: d('packetsReceived'), frameWidth: last.frameWidth, frameHeight: last.frameHeight, decoderImplementation: last.decoderImplementation, codec: last.codec,
    rttMs: dist(rtts), local: last.local, remote: last.remote,
  };
}

// ---------- scenario bookkeeping ----------
let scenarioSeq = 0;
async function setScenario(name: string) { await post('/scenario', { name, seq: ++scenarioSeq }); }
function startAcc(name: string): Acc {
  lastPointerX = undefined;
  Object.assign(levels, { black: 0, blackN: 0, white: 0, whiteN: 0 });
  return acc = { name, sid: SCENARIO_IDS[name]!, start: performance.now(), startWall: Date.now(), ticks: 0, samples: 0, stampBad: 0, pointerBad: 0, noStrip: 0, otherScenario: 0, scaled: false,
    frames: [], unwrapped: 0, skipped: 0, ptr: [], psnrTexture: [], psnrText: [], rvfc: 0, pc: [], udpSeen: false, sourcesSeen: new Set() };
}
function finishAcc(a: Acc) {
  acc = undefined;
  const seconds = (performance.now() - a.start) / 1000;
  const intervals: number[] = [];
  for (let i = 1; i < a.frames.length; i++) intervals.push(a.frames[i]!.t - a.frames[i - 1]!.t);
  const stampSpanS = a.firstStampMs !== undefined && a.lastStampMs !== undefined ? ((a.lastStampMs - a.firstStampMs + 0x100000000) % 0x100000000) / 1000 : 0;
  const counterSpan = a.frames.length ? a.frames.at(-1)!.counter - a.frames[0]!.counter : 0;
  const metrics = viewer?.state.metrics ? { ...viewer.state.metrics } : undefined;
  // Per-second glass series over the scenario (t = seconds since scenario start).
  const series: { t: number; frames: number; glassP50?: number; glassMax?: number }[] = [];
  for (let s = 0; s < Math.ceil(seconds); s++) {
    const lat = a.frames.filter(f => f.t - a.start >= s * 1000 && f.t - a.start < (s + 1) * 1000).map(f => f.latency).sort((x, y) => x - y);
    series.push({ t: s, frames: lat.length, ...(lat.length ? { glassP50: lat[Math.floor((lat.length - 1) / 2)], glassMax: lat.at(-1) } : {}) });
  }
  const latencies = a.frames.map(f => f.latency);
  return {
    // Scenario window on the target clock, used to join the sender stats in target.log.
    windowTarget: { start: Math.round(a.startWall + clockOffsetMs), end: Math.round(Date.now() + clockOffsetMs) },
    stripLevels: { black: round(levels.black / (levels.blackN || 1)), white: round(levels.white / (levels.whiteN || 1)) },
    glassOver100: latencies.filter(v => v > 100).length, glassOver250: latencies.filter(v => v > 250).length, glassOver1000: latencies.filter(v => v > 1000).length,
    longestGlassMs: latencies.length ? Math.max(...latencies) : undefined, series,
    seconds: round(seconds, 2), rafHz: round(a.ticks / seconds), samples: a.samples, noStrip: a.noStrip, stampChecksumFailures: a.stampBad, pointerChecksumFailures: a.pointerBad,
    otherScenarioFrames: a.otherScenario, scaled: a.scaled, sources: [...a.sourcesSeen], udpSeen: a.udpSeen,
    uniqueFrames: a.frames.length, presentedFps: round(a.frames.length / seconds),
    // Source rate from the target's own stamps: counter advance over the target-clock span between first and last presented frame.
    sourceFps: stampSpanS > 0 ? round(counterSpan / stampSpanS) : undefined, sourceFpsByDuration: round(counterSpan / seconds),
    skippedSourceFrames: a.skipped,
    frameIntervalMs: dist(intervals), stalls100: intervals.filter(v => v > 100).length, stalls250: intervals.filter(v => v > 250).length,
    glassLatencyMs: dist(a.frames.map(f => f.latency)),
    psnrTexture: { mean: round(a.psnrTexture.reduce((x, y) => x + y, 0) / (a.psnrTexture.length || 1), 2), min: round(Math.min(...a.psnrTexture), 2), n: a.psnrTexture.length },
    psnrText: { mean: round(a.psnrText.reduce((x, y) => x + y, 0) / (a.psnrText.length || 1), 2), min: round(Math.min(...a.psnrText), 2), n: a.psnrText.length },
    rvfcFrames: a.rvfc, rvfcFps: round(a.rvfc / seconds), webrtc: pcSummary(a.pc), metrics,
    ptr: a.ptr,
  };
}

// ---------- transport (same shape as the smoke viewer) ----------
function wsTransport(url: string, counters: { closed: number; closeCode: string }): ScreenViewerTransport {
  return session => {
    let receive: (value: unknown) => void = () => {}, closed = false;
    const socket = (kind: 'control' | 'media', ticket: string) => {
      const connection = new WebSocket(url + '/screen/v1/' + kind);
      connection.binaryType = 'arraybuffer';
      connection.onopen = () => connection.send(JSON.stringify({ type: 'hello', ticket }));
      connection.onmessage = ({ data }) => receive(typeof data === 'string' ? JSON.parse(data) : data);
      connection.onclose = event => { if (!closed) { counters.closed++; counters.closeCode = String(event.reason || event.code); remoteLog(`${kind} socket closed ${counters.closeCode}`); } };
      return connection;
    };
    let control: WebSocket, media: WebSocket;
    return {
      async open(_network, events) {
        control = socket('control', session.controlTicket);
        media = socket('media', session.mediaTicket);
        events.attach({
          start: callback => { receive = callback; },
          close: () => { closed = true; control.close(); media.close(); },
          postMessage: message => {
            if (control.readyState === WebSocket.OPEN && message.type !== 'received' && message.type !== 'input-focus') control.send(JSON.stringify(message));
          },
        });
      },
      close: () => { closed = true; control?.close(); media?.close(); },
    };
  };
}

// ---------- one transport run ----------
type Event = { t: number; key: string; value: unknown };
const W = SRC.w;
/** The 16-bit pointer value the target will draw for a viewer x (see toGlobalPoint). */
const expectedPointer = (x: number) => Math.max(0, Math.min(65535, Math.round(Math.min(x * W, W - 1) / W * 65535)));

async function runOne(roundNo: number, transport: Transport, codecs: string[]) {
  const result: Record<string, unknown> = { label, round: roundNo, transport, quality: config.quality, userAgent: navigator.userAgent,
    screen: { w: screen.width, h: screen.height, dpr: devicePixelRatio }, source: SRC };
  status(`round ${roundNo} ${transport}: clock`);
  const clock = await estimateClock(); clockOffsetMs = clock.offsetMs;
  result.clock = clock;
  const rafStart = rafTicks; await sleep(1000); result.rafHz = rafTicks - rafStart;
  const events: Event[] = [];
  const prepareModes: string[] = [];
  const counters = { closed: 0, closeCode: '' };
  status(`round ${roundNo} ${transport}: open`);
  const t0 = performance.now();
  const session = await post<Session>('/session', { transport, codecs });
  const { join } = session;
  result.session = { id: join.session.id, query: session.query, codecs: session.codecs, rtc: !!join.rtc, rtcInput: !!join.rtcInput, rtcHandover: !!join.rtcHandover, quality: join.quality };
  const signaling: ScreenRtcSignaling | undefined = transport === 'udp' ? {
    request: request => {
      if (request.type === 'prepare') {
        prepareModes.push(String(request.mode));
        // LAN only: no relay, tailscale or STUN path exists in this bench.
        if (request.mode !== 'lan') return Promise.reject(new Error('screen_rtc_bench_lan_only'));
      }
      return post('/signal', request);
    },
    signOffer: (scope, nonce, mode, sdp) => post<string>('/sign', { sessionId: scope.id, generation: scope.generation, nonce, mode, sdp }),
    verifyAnswer: (text, signature) => verifyEd25519(hubKey, signature, new TextEncoder().encode(text)),
  } : undefined;
  let last: Record<string, unknown> = {};
  const watch = (value: ViewerState) => {
    const now: Record<string, unknown> = { state: value.state, reason: value.reason, controlling: value.controlling, pending: value.pending, fresh: value.fresh,
      rtcVideoActive: value.rtcVideoActive, rtcProgress: value.rtcProgress, inputTransport: value.inputTransport, rtcHdDecoderUnavailable: value.rtcHdDecoderUnavailable,
      route: value.metrics?.route, udpConnected: value.metrics?.udpConnected, metricsInputTransport: value.metrics?.inputTransport, size: value.width ? `${value.width}x${value.height}` : undefined };
    for (const [key, v] of Object.entries(now)) if (last[key] !== v && !(key === 'fresh')) events.push({ t: Math.round(performance.now() - t0), key, value: v });
    last = now;
    video.style.display = value.rtcVideoActive ? 'block' : 'none';
  };
  const v = viewer = new RemoteScreenViewer(join, canvas, watch, {
    transport: wsTransport(session.wsUrl, counters), inputActive: () => true, flight: SCREEN_FLIGHT_MAX,
    routeHint: session.routeHint ?? 'tcp_lan_direct', udpRequested: transport === 'udp', serverTimeOffsetMs: clock.offsetMs,
    videoElement: video, ...(signaling ? { rtcSignaling: signaling } : {}),
  });
  const timings: Record<string, number | boolean | string | undefined> = {};
  // The page must really be on screen: count seconds hidden / without focus (recorded, never aborts).
  const visibility = { hiddenSeconds: 0, unfocusedSeconds: 0, samples: 0 };
  const visibilityTimer = setInterval(() => {
    visibility.samples++;
    if (document.visibilityState !== 'visible') visibility.hiddenSeconds++;
    if (!document.hasFocus()) visibility.unfocusedSeconds++;
  }, 1000);
  result.visibility = visibility;
  result.timings = timings; result.events = events; result.prepareModes = prepareModes; result.sockets = counters;
  const scenarios: Record<string, unknown> = {};
  result.scenarios = scenarios;
  try {
    await v.open(undefined);
    const fresh = await until(() => v.state.fresh && !!grab()?.stamp, 15_000);
    timings.timeToFirstPictureMs = fresh ? Math.round(performance.now() - t0) : undefined;
    if (!fresh) throw new Error('no fresh picture within 15 s: ' + JSON.stringify({ state: v.state.state, reason: v.state.reason }));
    if (transport === 'udp') {
      const udp = await until(() => !!v.state.metrics?.udpConnected && !!v.state.rtcVideoActive, 15_000);
      if (!udp) {
        result.udpFailed = true; result.rtcProgress = v.state.rtcProgress;
        timings.timeToUdpMs = undefined;
        result.hub = await post('/route', { sessionId: join.session.id });
        return result;
      }
      timings.timeToUdpMs = Math.round(performance.now() - t0);
      await until(() => !!grab()?.stamp && source()?.el === video, 3000);
    }
    result.hub = await post('/route', { sessionId: join.session.id });
    result.patchAlignment = patchAlignment();
    // Diagnostic: the first 400x400 source pixels as this viewer sees them (compare with source-patch.png).
    {
      const src = source();
      if (src) {
        const c = document.createElement('canvas'); c.width = c.height = 400;
        c.getContext('2d')!.drawImage(src.el, 0, 0, 400 * src.w / SRC.w, 400 * src.h / SRC.h, 0, 0, 400, 400);
        await post('/artifact', { name: `viewer-patch-${transport}-${roundNo}.png`, dataUrl: c.toDataURL('image/png') }).catch(() => {});
      }
    }
    // A repeated scenario name is stored as name#2, name#3, ...
    const keyFor = (name: string) => { let key = name; for (let n = 2; key in scenarios; n++) key = `${name}#${n}`; return key; };
    for (const { name, seconds, settleMs } of plan.scenarios) {
      const settle = settleMs ?? plan.settleMs ?? 1500;
      status(`round ${roundNo} ${transport}: ${name}`);
      if (name !== 'pointer') {
        await setScenario(name);
        // Frames still carrying the previous scenario id are not counted (sid filter).
        await sleep(settle);
        const a = startAcc(name);
        await sleep(seconds * 1000);
        const { ptr: _ptr, ...summary } = finishAcc(a);
        scenarios[keyFor(name)] = { ...summary, settleMs: settle };
        continue;
      }
      await setScenario('pointer');
      await sleep(settle);
      const tc = performance.now();
      v.control();
      const controlled = await until(() => v.state.controlling, 10_000);
      timings.timeToControlMs = controlled ? Math.round(performance.now() - tc) : undefined;
      timings.inputTransport = v.state.inputTransport;
      timings.metricsInputTransport = v.state.metrics?.inputTransport;
      const moves: { t: number; x: number; v: number; ok: boolean }[] = [];
      const a = startAcc('pointer');
      const start = performance.now(), end = start + seconds * 1000;
      await new Promise<void>(resolve => {
        let lastSend = -Infinity;
        const tick = () => {
          const now = performance.now();
          if (now >= end) { resolve(); return; }
          if (now - lastSend >= 4) {
            lastSend = now;
            // Triangle sweep 0.1 -> 0.9 -> 0.1, one sweep every 2 s (0.5 sweeps/s).
            const phase = ((now - start) / 2000) % 2, x = 0.1 + 0.8 * (phase < 1 ? phase : 2 - phase);
            const ok = v.input({ kind: 'move', x, y: 0.5 });
            moves.push({ t: now, x, v: expectedPointer(x), ok });
          }
          setTimeout(tick, 0);
        };
        tick();
      });
      const full = finishAcc(a);
      const { ptr, ...summary } = full;
      // Input -> display latency: each change of the drawn pointer value is
      // matched with the latest move call that produced that value.
      const latencies: number[] = [];
      let ambiguous = 0, unmatched = 0;
      let j = 0;
      for (const change of ptr) {
        while (j < moves.length && moves[j]!.t <= change.t) j++;
        let match: (typeof moves)[number] | undefined, other = false;
        for (let k = j - 1; k >= 0 && change.t - moves[k]!.t <= 2000; k--) {
          if (Math.abs(moves[k]!.v - change.x) > 2) continue;
          if (!match) { match = moves[k]; continue; }
          if (match.t - moves[k]!.t > 12 && match.t - moves[k]!.t <= 300) { other = true; break; }
        }
        if (!match) unmatched++;
        else if (other) ambiguous++;
        else latencies.push(change.t - match.t);
      }
      const counts = ptr.map(p => p.count);
      const received = counts.length > 1 ? (counts.at(-1)! - counts[0]! + 0x10000) & 0xffff : 0;
      const elapsed = (performance.now() - start) / 1000;
      scenarios[keyFor('pointer')] = { ...summary, settleMs: settle, movesAttempted: moves.length, movesAccepted: moves.filter(m => m.ok).length, pointerChanges: ptr.length,
        pointerEventsReceivedByTarget: received, deliveredPerSecond: round(received / elapsed), attemptedPerSecond: round(moves.length / elapsed),
        inputToDisplayMs: dist(latencies), matched: latencies.length, ambiguous, unmatched, controlling: v.state.controlling, inputTransport: v.state.inputTransport };
      v.release();
      await sleep(300);
    }
    result.hubEnd = await post('/route', { sessionId: join.session.id });
    timings.tcpOnlyHeld = transport === 'tcp' ? !Object.values(scenarios).some(s => (s as { udpSeen?: boolean }).udpSeen) && !events.some(e => e.key === 'udpConnected' && e.value === true) : undefined;
  } catch (error) {
    result.error = String((error as Error)?.message ?? error);
    remoteLog('run error ' + result.error);
  } finally {
    clearInterval(visibilityTimer);
    acc = undefined;
    v.dispose(); viewer = undefined;
    video.style.display = 'none';
    await post('/close', { sessionId: join.session.id }).catch(() => {});
  }
  return result;
}

const codecs = await supportedScreenCodecs(config.quality);
let failures = 0;
for (let r = 1; r <= plan.rounds; r++) {
  for (const transport of plan.transports) {
    let result: Record<string, unknown>;
    try { result = await runOne(r, transport, codecs); }
    catch (error) { failures++; result = { label, round: r, transport, quality: config.quality, error: String((error as Error)?.message ?? error) }; }
    await post('/result', result);
    await sleep(1000);
  }
}
planFinished = true;
await post('/result', { done: true, label, failures });
statusLine.style.font = 'bold 96px sans-serif';
statusLine.textContent = 'DONE';
