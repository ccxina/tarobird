// Isolated Electron target for screen-lan-bench.mjs (#747). Real ScreenService
// and capture renderer; the only capturable source is a hidden synthetic
// window whose every frame carries a machine-readable stamp strip, a pointer
// strip and a fixed quality patch. The input addon records calls without
// posting any OS event.
//
// argv: [--force-fieldtrials=...] <app> <hubStateDir> <quality> <sourceWidth> <sourceHeight> <runDir> <raf|timer>
// The capture renderer's bundle carries a bench-only banner that prints
// `BENCHSTAT {json}` WebRTC sender samples; they are copied to target.log.
import * as electron from 'electron';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { SCHEMES } from '../assets.mjs';
import { surfaceFixture } from './screen-surface-fixture.mjs';
import { ScreenCaptureHost } from '../screen-capture-host.mjs';
import { ScreenService } from '../screen-service.mjs';
import { screenServiceTicket } from '../screen-host-control.mjs';
import { applyScreenRtcFieldTrials } from '../screen-rtc-trials.mjs';

// Shared measurement layout. The viewer (screen-lan-bench-viewer.ts) keeps an
// identical copy of this block and of `drawPatch`; change both together.
export const BENCH_LAYOUT = Object.freeze({
  cell: 16, margin: 16, cols: 16,
  band: { x: 0, y: 0, w: 608, h: 96 },           // mid-grey quiet zone holding both strips
  stamp: { x: 16, y: 16, rows: 4 },               // 64 bits: time32, counter16, scenario8, xor8
  pointer: { x: 320, y: 16, rows: 3 },            // 48 cells: x16, count16, xor8, 8 unused (0)
  patch: { x: 16, y: 112, size: 256 },            // left: sinusoid texture + 3 px diagonals; right: text
  patchFont: '11px Arial, Helvetica, sans-serif', patchText: 'TaroBird 747 LAN Aa0', patchChroma: 30,
});
export const BENCH_SCENARIOS = Object.freeze({ static: 1, drag: 2, scroll: 3, video: 4, pointer: 5 });

/** Draws the static quality patch reference at (x, y). Must stay identical to the viewer's copy.
 * Left half: an encodable colour texture (summed sinusoids, periods 7..37 px)
 * crossed by sharp 3 px diagonal lines; right half: 8 lines of small text. */
export function drawPatch(ctx, x, y, L) {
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

const { app, BrowserWindow, protocol } = electron;
const dir = path.dirname(fileURLToPath(import.meta.url));
protocol.registerSchemesAsPrivileged(SCHEMES);
// --bench-app-trials: set the trials the way the desktop app's main.mjs does (appendSwitch before `ready`),
// to measure the shipped mechanism rather than a launch argument.
if (app.commandLine.hasSwitch('bench-app-trials')) applyScreenRtcFieldTrials(app.commandLine);
app.setPath('userData', path.join(dir, 'profile.noindex'));
app.dock?.hide();
// The synthetic source must be 1:1 in device pixels: on a 2x display the hidden
// window otherwise renders at 2x and the capture rescales it (blurring the
// quality patch before any encoder sees it). The orchestrator therefore passes
// --force-device-scale-factor=1 on the Electron command line (appendSwitch here
// is too late for it).

// process.argv = [Electron, ...Chromium switches, app, ...positional]; drop the switches, then the app path.
const [hostDir, quality, sw, sh, runDir, sourceClock = 'raf', surfaceLab] = process.argv.slice(1).filter(arg => !arg.startsWith('--')).slice(1);
const width = Number(sw), height = Number(sh);
if (!hostDir || !quality || !(width > 0) || !(height > 0) || !runDir) { console.error('bench main: bad argv'); process.exit(2); }
const targetLog = path.join(runDir, 'target.log');
const log = line => { console.error('[target] ' + line); try { appendFileSync(targetLog, line + '\n'); } catch { /* best effort */ } };

function pageSource() {
  // Everything below runs in the hidden synthetic page.
  const body = (W, H, L, IDS, drawPatchSource, clock) => {
    const canvas = document.querySelector('canvas'), ctx = canvas.getContext('2d', { alpha: false });
    // eslint-disable-next-line no-new-func
    const drawPatchFn = new Function('return ' + drawPatchSource)();
    const patch = document.createElement('canvas'); patch.width = patch.height = L.patch.size;
    drawPatchFn(patch.getContext('2d'), 0, 0, L);
    const words = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat'.split(' ');
    const lineText = n => { let s = String(n).padStart(4, '0') + '  '; for (let i = 0; i < 14; i++) s += words[(n * 7 + i * 3) % words.length] + ' '; return s; };
    // Cached static text page (static + pointer scenarios).
    const page = document.createElement('canvas'); page.width = W; page.height = H;
    { const p = page.getContext('2d', { alpha: false }); p.fillStyle = '#fbfbf8'; p.fillRect(0, 0, W, H); p.fillStyle = '#1d1d1f'; p.font = '14px Arial, Helvetica, sans-serif';
      for (let y = 20, n = 0; y < H; y += 18, n++) p.fillText(lineText(n), 24, y); }
    const wallpaper = (() => { const g = ctx.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#16324f'); g.addColorStop(0.45, '#2f6f8f'); g.addColorStop(0.75, '#c58b4d'); g.addColorStop(1, '#5b2a4a'); return g; })();
    const winW = Math.min(900, W - 40), winH = Math.min(600, H - 40);
    const ampX = (W - winW) / 2, ampY = (H - winH) / 2;
    // Peak speed of the Lissajous path is ~sqrt((ampX*a)^2+(ampY*b)^2); aim for ~600 px/s.
    const lisA = 600 / Math.max(1, Math.hypot(ampX, ampY * 1.37)), lisB = lisA * 1.37;
    const plasma = document.createElement('canvas'); plasma.width = 640; plasma.height = 360;
    const pctx = plasma.getContext('2d'), pimg = pctx.createImageData(640, 360);
    const sin = new Float32Array(1024); for (let i = 0; i < 1024; i++) sin[i] = Math.sin(i / 1024 * Math.PI * 2);
    let plasmaTick = -1, seed = 1;
    const renderPlasma = tick => {
      const d = pimg.data, t1 = tick * 13, t2 = tick * 7, t3 = tick * 17;
      for (let y = 0; y < 360; y++) for (let x = 0; x < 640; x++) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        const v = sin[(x * 3 + t1) & 1023] + sin[(y * 5 + t2) & 1023] + sin[((x + y) * 2 + t3) & 1023] + sin[((x - y) * 4 - t1) & 1023];
        const n = (seed & 63) - 32, i = (y * 640 + x) * 4;
        d[i] = 128 + 60 * v + n; d[i + 1] = 128 + 60 * sin[((v * 160) | 0) & 1023] + n; d[i + 2] = 128 - 50 * v + n; d[i + 3] = 255;
      }
      pctx.putImageData(pimg, 0, 0);
    };
    const circles = Array.from({ length: 40 }, (_, i) => ({ r: 60 + (i * 37) % 140, vx: 90 + (i * 53) % 260, vy: 70 + (i * 71) % 230, px: (i * 97) % 1000, py: (i * 61) % 1000,
      c: `hsla(${(i * 47) % 360},80%,55%,0.45)` }));
    const tri = (v, span) => { const m = ((v % (2 * span)) + 2 * span) % (2 * span); return m < span ? m : 2 * span - m; };
    let scenario = 'static', sid = IDS.static, counter = 0, drawn = 0, lastDraw = -Infinity, force = true;
    let ptrX = 0, ptrY = 0.5 * 65535, ptrCount = 0, ptrDirty = false;
    window.__setScenario = name => { if (IDS[name]) { scenario = name; sid = IDS[name]; force = true; } return scenario; };
    window.__ptr = (x, y, count) => { ptrX = x; ptrY = y; ptrCount = count; ptrDirty = true; };
    window.__stats = () => { const d = drawn; drawn = 0; return { drawn: d, counter, scenario }; };
    const cells = (x0, y0, bytes, rows) => {
      for (let i = 0; i < rows * L.cols; i++) {
        const byte = bytes[i >> 3] ?? 0, bit = (byte >> (7 - (i & 7))) & 1;
        ctx.fillStyle = bit ? '#ffffff' : '#000000';
        ctx.fillRect(x0 + (i % L.cols) * L.cell, y0 + Math.floor(i / L.cols) * L.cell, L.cell, L.cell);
      }
    };
    const draw = now => {
      const t = now / 1000;
      if (scenario === 'static' || scenario === 'pointer') ctx.drawImage(page, 0, 0);
      else if (scenario === 'drag') {
        ctx.fillStyle = wallpaper; ctx.fillRect(0, 0, W, H);
        const x = Math.round(ampX * (1 + Math.sin(lisA * t))), y = Math.round(ampY * (1 + Math.sin(lisB * t + 0.7)));
        ctx.fillStyle = '#000000'; ctx.fillRect(x - 1, y - 1, winW + 2, winH + 2);
        ctx.fillStyle = '#3a6ea5'; ctx.fillRect(x, y, winW, 28);
        ctx.fillStyle = '#ffffff'; ctx.font = 'bold 14px Arial, Helvetica, sans-serif'; ctx.fillText('Document.txt - Editor', x + 12, y + 19);
        ctx.fillStyle = '#fdfdfd'; ctx.fillRect(x, y + 28, winW, winH - 28);
        ctx.fillStyle = '#1d1d1f'; ctx.font = '14px Arial, Helvetica, sans-serif';
        for (let i = 0; i < 20; i++) ctx.fillText(lineText(i), x + 14, y + 52 + i * 26);
      } else if (scenario === 'scroll') {
        ctx.fillStyle = '#fbfbf8'; ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = '#1d1d1f'; ctx.font = '14px Arial, Helvetica, sans-serif';
        const lineH = 18, total = 400 * lineH, offset = (t * 1200) % total;
        const first = Math.floor(offset / lineH);
        for (let k = 0, y = 20 - (offset % lineH); y < H + lineH; k++, y += lineH) ctx.fillText(lineText((first + k) % 400), 24, y);
      } else if (scenario === 'video') {
        ctx.fillStyle = '#101418'; ctx.fillRect(0, 0, W, H);
        const tick = Math.floor(t * 30);
        if (tick !== plasmaTick) { plasmaTick = tick; renderPlasma(tick); }
        ctx.drawImage(plasma, Math.round(tri(t * 310, W - 640)), Math.round(tri(t * 190, H - 360)));
        for (const c of circles) {
          ctx.fillStyle = c.c; ctx.beginPath();
          ctx.arc(tri(c.px + t * c.vx, W), tri(c.py + t * c.vy, H), c.r, 0, Math.PI * 2); ctx.fill();
        }
      }
      if (scenario === 'pointer') {
        const px = ptrX / 65535 * W, py = ptrY / 65535 * H;
        ctx.fillStyle = '#e0006b'; ctx.fillRect(px - 12, py - 1, 24, 3); ctx.fillRect(px - 1, py - 12, 3, 24);
      }
      // Measurement overlay last, so no scenario can cover it.
      ctx.fillStyle = '#808080'; ctx.fillRect(L.band.x, L.band.y, L.band.w, L.band.h);
      counter = (counter + 1) & 0xffff;
      const ms = Date.now() >>> 0;
      const stamp = [ms >>> 24 & 255, ms >>> 16 & 255, ms >>> 8 & 255, ms & 255, counter >> 8, counter & 255, sid];
      stamp.push(stamp.reduce((a, b) => a ^ b, 0));
      cells(L.stamp.x, L.stamp.y, stamp, L.stamp.rows);
      const pointer = [ptrX >> 8, ptrX & 255, ptrCount >> 8 & 255, ptrCount & 255];
      pointer.push(pointer.reduce((a, b) => a ^ b, 0));
      cells(L.pointer.x, L.pointer.y, pointer, L.pointer.rows);
      ctx.drawImage(patch, L.patch.x, L.patch.y);
      drawn++; lastDraw = now; force = false; ptrDirty = false;
    };
    const tickFrame = now => {
      if (scenario === 'static' && !force && !ptrDirty && now - lastDraw < 1000) return;
      draw(now);
    };
    if (clock === 'timer') {
      // Fallback clock: 4 ms timer gated to 120 Hz.
      let next = performance.now();
      setInterval(() => { const now = performance.now(); if (now >= next) { next = Math.max(next + 1000 / 120, now - 1000 / 120); tickFrame(now); } }, 4);
    } else {
      const loop = now => { requestAnimationFrame(loop); tickFrame(now); };
      requestAnimationFrame(loop);
    }
  };
  return `<!doctype html><body style="margin:0;overflow:hidden;background:#000"><canvas width="${width}" height="${height}" style="display:block"></canvas><script>(${body.toString()})(${width},${height},${JSON.stringify(BENCH_LAYOUT)},${JSON.stringify(BENCH_SCENARIOS)},${JSON.stringify(drawPatch.toString())},${JSON.stringify(sourceClock)});</script>`;
}

// Sender stats from the capture renderer (bench banner), timestamped by that page.
app.on('web-contents-created', (_event, contents) => {
  contents.on('console-message', (event, _level, legacyMessage) => {
    const message = typeof event?.message === 'string' ? event.message : legacyMessage;
    if (typeof message === 'string' && message.startsWith('BENCHSTAT ')) {
      try { appendFileSync(targetLog, message.slice(10) + '\n'); } catch { /* best effort */ }
    }
  });
});

app.whenReady().then(async () => {
  const synthetic = new BrowserWindow({ show: false, width, height, frame: false, useContentSize: true, enableLargerThanScreen: true,
    // WGC includes the Windows resize border even on a frameless window.
    // Keep the fixture pixel-exact without relaxing production validation.
    ...(surfaceLab && process.platform === 'win32' ? { thickFrame: false, resizable: false, maximizable: false, transparent: false, hasShadow: false } : {}),
    webPreferences: { sandbox: true, backgroundThrottling: false } });
  await synthetic.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(pageSource()));
  const run = code => synthetic.webContents.executeJavaScript(code);
  // Diagnostic: the source's own quality patch as rendered (before capture/encode).
  setTimeout(() => {
    void synthetic.webContents.capturePage({ x: 0, y: 0, width: 400, height: 400 }).then(image => {
      writeFileSync(path.join(runDir, 'source-patch.png'), image.toPNG());
      const devicePixelsPerCss = image.getSize().width / 400;
      log(JSON.stringify({ at: Date.now(), event: 'source-patch', devicePixelsPerCss, ...(devicePixelsPerCss !== 1 ? { warning: 'synthetic source is not 1:1; capture rescales it' } : {}) }));
    }, error => log('source-patch failed ' + error?.message));
  }, 1500);

  let monitor = false, cursor = { x: 0, y: 0 }, pointerEvents = 0, scenarioName = 'static';
  const native = {
    screenCursorShape: () => 'default',
    screenScroll: () => {},
    screenSession: () => ({ available: true, onConsole: true, locked: false, unique: '00000000-0000-0000-0000-000000000001', audit: 1 }),
    screenDisplayUuid: () => 'bench-display', screenCursor: () => cursor,
    screenCaptureAccess: () => true,
    screenMonitorStart: () => { monitor = true; },
    screenMonitorPoll: () => ({ alive: monitor, failed: false, foreign: 0, interrupted: 0 }),
    screenMonitorStop: () => { monitor = false; },
    screenReleaseAll: () => 0, screenReleaseStale: () => 0, screenReleaseCandidates: () => 0,
    screenPhysicalButton: () => false, screenKey: () => {}, screenText: () => {},
    // ScreenInput passes global points (toGlobalPoint): display.x + nx * width.
    screenMouse: (_kind, _button, x, y) => {
      cursor = { x, y }; pointerEvents = (pointerEvents + 1) & 0xffff;
      const px = Math.max(0, Math.min(65535, Math.round(x / width * 65535)));
      const py = Math.max(0, Math.min(65535, Math.round(y / height * 65535)));
      void run(`__ptr(${px},${py},${pointerEvents})`).catch(() => {});
    },
  };
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width, height }, scaleFactor: 1, rotation: 0, label: 'Synthetic bench' }],
  });
  const platform = {
    screen, powerMonitor: new EventEmitter(), systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true },
  };
  // Capture-side counts per session, read from the capture renderer's messages
  // on their way to ScreenService (no production change).
  const captureCounts = new Map();
  const service = new ScreenService({
    electron: platform, addon: native, stateDir: path.join(dir, 'service'), platform: 'darwin',
    hostControl: { ticket: id => screenServiceTicket(hostDir, id) },
    captureHost: hooks => new ScreenCaptureHost({
      ...hooks, identify: () => 'fixture', createSurface: surfaceLab ? surfaceFixture(dir, synthetic) : undefined, electron, root: path.join(dir, 'screen-capture'), preload: path.join(dir, 'capture-preload.cjs'),
      resolveSource: async () => synthetic.webContents.mainFrame,
      onMessage: message => {
        if (message?.type === 'capture-backend' && message.nativeSurface) log('native surface active');
        if (message?.sessionId && typeof message.type === 'string') {
          const counts = captureCounts.get(message.sessionId) ?? {};
          counts[message.type] = (counts[message.type] ?? 0) + 1;
          if (message.type === 'frame') counts.bytes = (counts.bytes ?? 0) + (message.bytes?.byteLength ?? message.bytes?.length ?? 0);
          if (message.type === 'stream' && message.stream) counts.stream = `${message.stream.codec} ${message.stream.width}x${message.stream.height}`;
          captureCounts.set(message.sessionId, counts);
        }
        hooks.onMessage(message);
      },
    }),
    log: code => log('service ' + code),
  });
  if (surfaceLab && process.platform === 'win32') service.geometry.physical = () => ({ x: 0, y: 0, width, height, monitorKey: 'fixture' });
  await service.start();

  const scenarioFile = path.join(runDir, 'scenario.json');
  let scenarioSeq = -1;
  const scenarioPoll = setInterval(() => {
    let value;
    try { value = JSON.parse(readFileSync(scenarioFile, 'utf8')); } catch { return; }
    if (value.seq === scenarioSeq) return;
    scenarioSeq = value.seq;
    void run(`__setScenario(${JSON.stringify(String(value.name))})`).then(name => { scenarioName = name; log(JSON.stringify({ at: Date.now(), event: 'scenario', name, seq: value.seq })); }, () => {});
  }, 50);

  let previousCounts = new Map();
  const statsTimer = setInterval(() => {
    void run('__stats()').then(stats => {
      const sessions = {};
      for (const [id, counts] of captureCounts) {
        const before = previousCounts.get(id) ?? {};
        if ((counts.captured ?? 0) === (before.captured ?? 0) && (counts.frame ?? 0) === (before.frame ?? 0)) continue; // idle or closed session
        // rtcFrames counts the capture page's `rtc-frame` stamp messages (a sample of RTP frames), not RTP frames.
        sessions[id.slice(-8)] = { frames: (counts.frame ?? 0) - (before.frame ?? 0), rtcFrames: (counts['rtc-frame'] ?? 0) - (before['rtc-frame'] ?? 0),
          captured: (counts.captured ?? 0) - (before.captured ?? 0), kbps: Math.round(((counts.bytes ?? 0) - (before.bytes ?? 0)) * 8 / 1000), stream: counts.stream };
      }
      previousCounts = new Map([...captureCounts].map(([id, counts]) => [id, { ...counts }]));
      log(JSON.stringify({ at: Date.now(), scenario: stats.scenario ?? scenarioName, drawn: stats.drawn, counter: stats.counter, pointerEvents, sessions }));
    }, () => {});
  }, 1000);

  const cpuSampler = setInterval(() => {
    const capture = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith('tarobot-screen://'));
    const capturePid = capture?.webContents.getOSProcessId();
    const syntheticPid = synthetic.webContents.getOSProcessId();
    const metrics = app.getAppMetrics();
    const appCpu = metrics.reduce((total, metric) => total + metric.cpu.percentCPUUsage, 0);
    const captureCpu = metrics.find(metric => metric.pid === capturePid)?.cpu.percentCPUUsage;
    const syntheticCpu = metrics.find(metric => metric.pid === syntheticPid)?.cpu.percentCPUUsage;
    appendFileSync(path.join(runDir, 'cpu.jsonl'), JSON.stringify({ at: Date.now(), scenario: scenarioName, appCpu, captureCpu, syntheticCpu }) + '\n');
  }, 1000);
  const fieldTrials = electron.app.commandLine.getSwitchValue('force-fieldtrials') || undefined;
  writeFileSync(path.join(runDir, 'target.ready'), JSON.stringify({ electron: process.versions.electron, chrome: process.versions.chrome, width, height, quality, sourceClock, fieldTrials }) + '\n');
  log(JSON.stringify({ at: Date.now(), event: 'ready', electron: process.versions.electron, width, height, quality, sourceClock }));
  app.on('will-quit', () => { clearInterval(cpuSampler); clearInterval(statsTimer); clearInterval(scenarioPoll); service.dispose(); });
  process.on('SIGTERM', () => app.quit());
}).catch(error => { console.error(error); app.exit(1); });
