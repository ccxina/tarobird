// Isolated Electron target for screen-udp.smoke.mjs. Only a synthetic window
// is available for capture; the input addon records calls without posting them.
import * as electron from 'electron';
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { SCHEMES } from '../assets.mjs';
import { surfaceFixture } from './screen-surface-fixture.mjs';
import { ScreenCaptureHost } from '../screen-capture-host.mjs';
import { ScreenService } from '../screen-service.mjs';
import { screenServiceTicket } from '../screen-host-control.mjs';

const { app, BrowserWindow, protocol } = electron;
const dir = path.dirname(fileURLToPath(import.meta.url));
const [hostDir, quality] = process.argv.slice(1).filter(arg => !arg.startsWith('--')).slice(1);
protocol.registerSchemesAsPrivileged(SCHEMES);
app.setPath('userData', path.join(dir, 'profile.noindex'));
app.dock?.hide();
// This test's TURN server is on the loopback interface. Electron on Windows
// omits that interface from ICE unless the isolated fixture opts in.
if (process.argv.includes('--fixture-loopback-turn')) app.commandLine.appendSwitch('allow-loopback-in-peer-connection');

app.whenReady().then(async () => {
  const surfaceLab = process.argv.includes('--surface-lab');
  const [width, height] = quality === 'qhd' ? [2560, 1440] : quality === 'sharp' ? [3072, 1920] : [640, 360];
  // A scaled Windows work area or ordering the lab window can change its
  // aspect ratio. Chromium then reports the requested track size but delivers
  // a narrower VideoFrame, correctly rejected by the HD sender.
  const fullSize = (surfaceLab || process.platform === 'win32') && width >= 2560;
  const synthetic = new BrowserWindow({ show: false, width, height, frame: false,
    // WGC includes the Windows resize border even on a frameless window.
    // Keep the fixture pixel-exact without relaxing production validation.
    ...(surfaceLab && process.platform === 'win32' ? { thickFrame: false, resizable: false, maximizable: false, transparent: false, hasShadow: false } : {}),
    ...(fullSize ? { useContentSize: true, enableLargerThanScreen: true } : {}),
    webPreferences: { sandbox: true, backgroundThrottling: false } });
  if (fullSize) synthetic.setContentSize(width, height);
  await synthetic.loadURL(`data:text/html,${encodeURIComponent(`<!doctype html><body style="margin:0"><canvas width="${width}" height="${height}"></canvas><script>
  const canvas=document.querySelector('canvas'), ctx=canvas.getContext('2d');
  let n=0;
  setInterval(()=>{
    ctx.fillStyle=n%2 ? '#294968' : '#5c7140';ctx.fillRect(0,0,${width},${height});
    ctx.fillStyle='#fcffef';ctx.fillRect(40+n%450,70,120,80);
    ctx.fillStyle=window.inputMarker || '#000000'; ctx.fillRect(12,12,24,24);
    ctx.font='24px sans-serif';ctx.fillText('Synthetic screen '+n++,32,200);
  },${surfaceLab ? 16 : 45});
  </script>`)}`);

  let monitor = false, cursor = { x: 0, y: 0 };
  // Only this hidden fixture changes in response to input. No OS event is posted.
  const mark = color => void synthetic.webContents.executeJavaScript('window.inputMarker=' + JSON.stringify(color));
  const native = {
    screenCursorShape: () => 'default',
    screenScroll: () => mark('#00ff00'),
    screenSession: () => ({ available: true, onConsole: true, locked: false, unique: '00000000-0000-0000-0000-000000000001', audit: 1 }),
    screenDisplayUuid: () => 'fixture-display', screenCursor: () => cursor,
    screenCaptureAccess: () => true,
    screenMonitorStart: () => { monitor = true; },
    screenMonitorPoll: () => ({ alive: monitor, failed: false, foreign: 0, interrupted: 0 }),
    screenMonitorStop: () => { monitor = false; },
    screenReleaseAll: () => 0, screenReleaseStale: () => 0,
    screenMouse: (kind, _button, x, y) => { cursor = { x, y }; if (kind === 'drag') mark('#ff0000'); writeFileSync(path.join(dir, 'synthetic-input'), 'received\n'); },
  };
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width, height }, scaleFactor: 1, rotation: 0, label: 'Synthetic' }],
  });
  const platform = {
    screen, powerMonitor: new EventEmitter(), systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true },
  };
  const service = new ScreenService({
    electron: platform, addon: native, stateDir: path.join(dir, 'service'), platform: 'darwin',
    hostControl: { ticket: id => screenServiceTicket(hostDir, id) },
    captureHost: hooks => new ScreenCaptureHost({
      ...hooks, identify: () => 'fixture', createSurface: surfaceLab ? surfaceFixture(dir, synthetic) : undefined,
      onMessage: message => {
        if (message?.type === 'capture-backend' && message.nativeSurface) writeFileSync(path.join(dir, 'surface-active'), 'active');
        hooks.onMessage(message);
      },
      electron, root: path.join(dir, 'screen-capture'), preload: path.join(dir, 'capture-preload.cjs'),
      resolveSource: async () => synthetic.webContents.mainFrame,
    }),
    log: code => console.error(code),
  });
  if (surfaceLab && process.platform === 'win32') service.geometry.physical = () => ({ x: 0, y: 0, width, height, monitorKey: 'fixture' });
  await service.start();
  const cpuSampler = process.argv.includes('--sample-cpu') ? setInterval(() => {
    const capture = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith('tarobot-screen://'));
    const capturePid = capture?.webContents.getOSProcessId();
    const metrics = app.getAppMetrics();
    const appCpu = metrics.reduce((total, metric) => total + metric.cpu.percentCPUUsage, 0);
    const captureCpu = metrics.find(metric => metric.pid === capturePid)?.cpu.percentCPUUsage;
    if (captureCpu !== undefined) appendFileSync(path.join(dir, 'cpu.jsonl'), JSON.stringify({ at: Date.now(), appCpu, captureCpu }) + '\n');
  }, 1000) : undefined;
  app.on('will-quit', () => { clearInterval(cpuSampler); service.dispose(); });
  process.on('SIGTERM', () => app.quit());
}).catch(error => { console.error(error); app.exit(1); });
