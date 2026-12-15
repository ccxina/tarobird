// Documentation capture: three official side-panel plugins in use, side by side in one landscape GIF.
// One disposable loopback Host refreshes the signed official plugin catalog, then Weather, Calculator and
// Drawing Board are installed through the Plugin Marketplace's Verify & install flow (SHA-256 and catalog
// signature checked). Each plugin is opened from the conversation header's plugin menu and used in the
// side panel; only the panel is recorded. Weather shows live Open-Meteo data for the city typed (no
// location access); no model runs.
// Prerequisites: npm run build && npm --prefix client run build, ffmpeg, network access to the official
// catalog release assets and Open-Meteo, and TAROBOT_UPDATE_PUBLIC_KEY set to the official catalog public
// key (the `updater.pubkey` value of a packaged App's native/update-config.json).
// Usage: node scripts/capture-readme-plugin-demos.mjs [zh|en|ja ...]
//        DEMO_KEEP=/path/.noindex/raw also keeps the composed mp4.
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { anyReadmeLabel, readmeBrowserLocale, readmeFixtureProbe, readmeLocaleArgs, readmePreferences, readmeAppearance, readmeText } from './readme-appearance.mjs';
import { captureProvenance } from './readme-provenance.mjs';

if (!process.env.TAROBOT_UPDATE_PUBLIC_KEY?.trim()) throw new Error('Set TAROBOT_UPDATE_PUBLIC_KEY to the official plugin catalog public key.');
const root = fileURLToPath(new URL('../', import.meta.url)), output = path.join(root, 'assets/product');
const { version } = JSON.parse(await readFile(path.join(root, 'client/package.json'), 'utf8'));
const provenance = await captureProvenance(root);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ffmpeg = (args, cwd) => promisify(execFile)('ffmpeg', ['-y', '-v', 'error', ...args], { cwd, maxBuffer: 10 * 1024 * 1024 });
const plugins = [['cloveric.weather', 'weather'], ['tarobird.calculator', 'calculator'], ['tarobird.drawing-board', 'drawing-board']];
const names = {
  zh: { host: '工作室 Mac', bot: '设计伙伴', chat: '发布准备', city: '上海' },
  en: { host: 'Studio Mac', bot: 'Design partner', chat: 'Launch prep', city: 'London' },
  ja: { host: 'スタジオ Mac', bot: 'デザインパートナー', chat: 'リリース準備', city: '東京' },
};
// Panel geometry: the 400 px side panel of a 1280 × 820 window; three panels on a 1280 × 860 page.
const VIEW = { width: 1280, height: 820 }, PANEL_W = 400, GAP = 20, PAGE = { width: 1280, height: 860 };

// Screenshot only the side panel every 125 ms while `actions` run, then encode an 8 fps clip.
async function recordPanel(page, clip, directory, actions) {
  await mkdir(directory, { recursive: true });
  const frames = []; let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const file = `frame-${String(frames.length).padStart(5, '0')}.png`, at = Date.now();
      await page.screenshot({ path: path.join(directory, file), clip, animations: 'allow' });
      frames.push({ file, at }); await sleep(125);
    }
  })();
  try { await actions(); } finally { stopped = true; await loop; }
  const end = Date.now();
  await writeFile(path.join(directory, 'frames.txt'), frames.map((frame, i) => `file '${frame.file}'\nduration ${((frames[i + 1]?.at ?? end) - frame.at) / 1000}`).join('\n') + `\nfile '${frames.at(-1).file}'\n`);
  await ffmpeg(['-f', 'concat', '-safe', '0', '-i', 'frames.txt', '-vf', `fps=8,scale=${PANEL_W}:-2:flags=lanczos`, '-c:v', 'libx264', '-crf', '14', '-pix_fmt', 'yuv420p', 'clip.mp4'], directory);
  return { file: path.join(directory, 'clip.mp4'), seconds: (end - frames[0].at) / 1000, frames: frames.length };
}

const locales = readmeLocaleArgs(process.argv.slice(2));
const browser = await chromium.launch({ headless: true });
const animations = [];
try {
  for (const locale of locales) {
    const label = key => readmeText(locale, key), n = names[locale];
    const directory = await mkdtemp(path.join(os.tmpdir(), 'bird-plugin-demos-'));
    const hub = await HubServer.start({ stateDir: path.join(directory, 'hub'), clientDir: path.join(root, 'client/dist') });
    const context = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 2, serviceWorkers: 'block', locale: readmeBrowserLocale(locale), timezoneId: 'Asia/Shanghai' });
    const page = await context.newPage(), errors = [], fixtureProbes = {}; page.setDefaultTimeout(30_000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() !== 'error') return;
      const at = new URL(message.location().url || hub.url).pathname, text = message.text();
      const probe = readmeFixtureProbe(text, at);
      if (probe) fixtureProbes[probe] = (fixtureProbes[probe] ?? 0) + 1; else errors.push(`${text} @ ${at}`);
    });
    try {
      await hub.profile.update({ name: n.host, revision: 0 });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('design',?,'documentation-fixture','claude',1)", [n.bot]);
      const chat = await hub.store.createConversation('owner', ['design'], n.chat);
      await page.goto(hub.url);
      await page.getByLabel(anyReadmeLabel('主机名称')).fill(n.host);
      await page.getByLabel(anyReadmeLabel('Hub 地址')).fill(hub.url);
      await prepareReadmePairing(page, hub); await pairReadmeDevice(page, hub);
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor({ state: 'attached' }); // 1.10 keeps the pill in the DOM but not visible.
      await readmePreferences(page, locale); await page.reload();
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor({ state: 'attached' }); // 1.10 keeps the pill in the DOM but not visible.
      await page.locator(`.sidebar [data-conversation-id="${chat.id}"]`).filter({ visible: true }).first().click();
      // Install the three plugins from the refreshed, signature-checked official catalog.
      const market = page.getByRole('button', { name: label('插件市场'), exact: true }).filter({ visible: true });
      if (!await market.count()) await page.getByRole('button', { name: /^(?:工作台：|Workspace:|ワークスペース：)/ }).filter({ visible: true }).click();
      await market.first().click();
      const modal = page.locator('dialog.plugins-modal-dialog[open]'); await modal.waitFor();
      await modal.getByRole('button', { name: label('刷新目录') }).click();
      for (const [id] of plugins) {
        const card = modal.locator(`[data-plugin-id="${id}"]`).first();
        await card.waitFor();
        await card.getByRole('button', { name: new RegExp(`^(?:${label('下载并安装')}|${label('安装')})$`) }).first().click();
        await page.locator('dialog[open]').last().getByRole('button', { name: label('确认并安装') }).click();
        await expect(card.getByRole('button', { name: new RegExp(`^(?:${label('下载并安装')}|${label('安装')})$`) })).toHaveCount(0, { timeout: 60_000 });
      }
      await modal.getByRole('button', { name: label('关闭') }).first().click();
      await modal.waitFor({ state: 'hidden' });
      // 1.10: side-panel plugins are tiles on the unified side panel's start page (labels follow the App language).
      const titles = { 'cloveric.weather': /^(?:Weather|天气)$/, 'tarobird.calculator': /^(?:Calculator|计算器)$/, 'tarobird.drawing-board': /^(?:Drawing Board|绘画板)$/ };
      const openPanel = async id => {
        const start = page.locator('.workbench-start').filter({ visible: true });
        const newTab = page.getByRole('button', { name: label('新标签页'), exact: true }).filter({ visible: true });
        if (!await start.count()) {
          if (await newTab.count()) await newTab.first().click();
          else await page.getByRole('button', { name: label('侧边栏'), exact: true }).filter({ visible: true }).click();
        }
        if (!await start.count()) await newTab.first().click();
        await page.locator('.side-panel-app').filter({ visible: true }).filter({ has: page.locator('small', { hasText: titles[id] }) }).first().click();
        const frame = page.frameLocator('.plugin-side-panel iframe').first().frameLocator('iframe').first();
        await frame.locator('body').waitFor();
        await page.mouse.move(VIEW.width - PANEL_W - 40, VIEW.height - 40);
        await sleep(600);
        return frame;
      };
      const panelClip = async () => {
        const box = await page.locator('.plugin-side-panel').first().boundingBox();
        return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(Math.min(box.height, VIEW.height)) };
      };
      const clips = [];
      // Weather: type a city, pick the first match, read the current conditions and forecast.
      let frame = await openPanel('cloveric.weather');
      clips.push(await recordPanel(page, await panelClip(), path.join(directory, 'weather'), async () => {
        await sleep(700);
        const input = frame.locator('#city-query'); await input.click(); await input.pressSequentially(n.city, { delay: 110 });
        await sleep(300);
        await frame.locator('#search-form button[type="submit"], #search-form button').last().click();
        const first = frame.locator('main button').filter({ hasNotText: /^(?:查询|Search|検索)$/ }).first();
        await first.waitFor(); await sleep(700); await first.click();
        await expect(frame.locator('main')).toContainText('°', { timeout: 20_000 });
        await page.mouse.move(VIEW.width - PANEL_W - 40, VIEW.height - 40);
        await sleep(3200);
      }));
      // Calculator: an expression with parentheses and a percentage.
      frame = await openPanel('tarobird.calculator');
      clips.push(await recordPanel(page, await panelClip(), path.join(directory, 'calculator'), async () => {
        await sleep(700);
        const input = frame.locator('input, textarea').first(); await input.click();
        await input.pressSequentially('(1280 + 720) * 15%', { delay: 120 });
        await sleep(400);
        await frame.locator('button').filter({ hasText: /^=$/ }).first().click();
        await expect(frame.locator('main, body').first()).toContainText('300');
        await page.mouse.move(VIEW.width - PANEL_W - 40, VIEW.height - 40);
        await sleep(2600);
      }));
      // Drawing Board: a watercolour sea, marker hills and an ellipse sun.
      frame = await openPanel('tarobird.drawing-board');
      clips.push(await recordPanel(page, await panelClip(), path.join(directory, 'drawing'), async () => {
        await sleep(700);
        // The canvas moves when a shape tool adds its options row, so measure it before every stroke.
        const stroke = async (points, steps = 10) => {
          const canvas = await frame.locator('canvas').first().boundingBox();
          const at = (x, y) => [canvas.x + canvas.width * x, canvas.y + canvas.height * y];
          await page.mouse.move(...at(...points[0])); await page.mouse.down();
          for (const point of points.slice(1)) await page.mouse.move(...at(...point), { steps });
          await page.mouse.up();
        };
        // The board follows the App language (1.10), so tools are found by their visible name in any language
        // and colours by the palette swatch (data-color) nearest to the wanted colour.
        const TOOLS = { watercolor: /水彩|\bWatercolou?r\b/, marker: /马克笔|\bMarker\b|マーカー/, ellipse: /椭圆|\bEllipse\b|楕円/ };
        const tool = async (name, rgb) => {
          await frame.locator('button').filter({ hasText: TOOLS[name] }).first().click();
          await frame.locator('button.swatch[data-color]').evaluateAll((swatches, target) => {
            let best, bestD = Infinity;
            for (const swatch of swatches) {
              const hex = swatch.dataset.color.replace('#', ''), c = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));
              const d = (c[0] - target[0]) ** 2 + (c[1] - target[1]) ** 2 + (c[2] - target[2]) ** 2;
              if (d < bestD) { bestD = d; best = swatch; }
            }
            best?.click();
          }, rgb);
          await sleep(250);
        };
        await tool('watercolor', [43, 79, 160]);
        await stroke([[0.06, 0.84], [0.22, 0.78], [0.38, 0.86], [0.54, 0.78], [0.7, 0.86], [0.86, 0.78], [0.95, 0.82]], 8);
        await tool('marker', [31, 122, 80]);
        await stroke([[0.04, 0.7], [0.2, 0.48], [0.36, 0.66], [0.52, 0.42], [0.7, 0.68], [0.96, 0.52]], 8);
        await tool('ellipse', [232, 130, 42]);
        const fill = frame.getByRole('checkbox').first();
        if (await fill.count() && !await fill.isChecked()) await fill.check();
        await stroke([[0.7, 0.1], [0.86, 0.32]], 14);
        await page.mouse.move(VIEW.width - PANEL_W - 40, VIEW.height - 40);
        await sleep(2400);
      }));
      expect(errors).toEqual([]);
      // Compose: three panels on a neutral page, each holding its last frame until the longest finishes.
      const seconds = Math.ceil((Math.max(...clips.map(clip => clip.seconds)) + 0.5) * 8) / 8;
      const xs = [GAP, GAP * 2 + PANEL_W, GAP * 3 + PANEL_W * 2];
      const filter = `color=c=0xf3f2f0:s=${PAGE.width}x${PAGE.height}:r=8:d=${seconds}[bg];` +
        clips.map((_, i) => `[${i}:v]fps=8,tpad=stop_mode=clone:stop_duration=${seconds}[p${i}]`).join(';') +
        `;[bg][p0]overlay=${xs[0]}:${GAP}:shortest=1[a];[a][p1]overlay=${xs[1]}:${GAP}[b];[b][p2]overlay=${xs[2]}:${GAP},trim=duration=${seconds}[v]`;
      const movie = path.join(directory, 'plugins.mp4'), palette = path.join(directory, 'palette.png'), file = `plugins-demo-${locale}.gif`;
      await ffmpeg([...clips.flatMap(clip => ['-i', clip.file]), '-filter_complex', filter, '-map', '[v]', '-c:v', 'libx264', '-crf', '14', '-pix_fmt', 'yuv420p', movie], directory);
      await ffmpeg(['-i', movie, '-vf', 'palettegen=max_colors=160:stats_mode=diff', palette], directory);
      await ffmpeg(['-i', movie, '-i', palette, '-lavfi', 'paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', '-loop', '0', path.join(output, file)], directory);
      if (process.env.DEMO_KEEP) await copyFile(movie, path.join(process.env.DEMO_KEEP, `plugins-demo-${locale}.mp4`));
      const bytes = await readFile(path.join(output, file));
      animations.push({ file, locale, duration: seconds, fps: 8, size: PAGE, panels: ['Weather', 'Calculator', 'Drawing Board'], city: n.city, viewport: VIEW, scale: 2, consoleErrors: errors.length, fixtureCapabilityProbes: fixtureProbes, ...await readmeAppearance(page), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      console.log(`Captured ${file} (${(bytes.length / 1048576).toFixed(2)} MiB, ${seconds} s)`);
    } finally { await context.close(); await hub.close(); await rm(directory, { recursive: true, force: true }); }
  }
} finally { await browser.close(); }
const manifestPath = path.join(output, 'plugins-demo-capture.json');
let previous = []; try { previous = JSON.parse(await readFile(manifestPath, 'utf8')).animations ?? []; } catch {}
await writeFile(manifestPath, JSON.stringify({ clientVersion: version, ...provenance, captured: new Date().toISOString(), source: 'Built shared desktop client on one disposable loopback Host. Weather, Calculator and Drawing Board are installed from the signed official plugin catalog through the Plugin Marketplace (Verify & install) and used in the conversation side panel; only the panel is recorded and the three recordings are composed side by side. Weather shows live Open-Meteo data for the city typed; no location access and no model execution.', animations: [...previous.filter(item => !locales.includes(item.locale)), ...animations] }, null, 2) + '\n');
