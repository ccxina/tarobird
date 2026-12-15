// Documentation capture: the Plugin Marketplace on one disposable Host with fictional data.
// Usage: node scripts/capture-readme-plugins.mjs [zh|en|ja ...]. No engine starts.
// With TAROBOT_UPDATE_PUBLIC_KEY set to the official catalog public key, the capture refreshes the signed
// official catalog and installs Weather, Calculator and Drawing Board through Verify & install, so their
// cards show Open and Uninstall. Without it, only the built-in catalog appears and nothing is installed.
import assert from 'node:assert/strict';
import { chromium, expect } from '../client/node_modules/@playwright/test/index.mjs';
import { HubServer } from '../dist/src/hub/server.js';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { pairReadmeDevice, prepareReadmePairing } from './readme-pairing.mjs';
import { anyReadmeLabel, readmeBrowserLocale, readmeLocaleArgs, readmePreferences, readmeAppearance, readmeText } from './readme-appearance.mjs';
import { captureProvenance } from './readme-provenance.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)), output = path.join(root, 'assets/product');
await mkdir(output, { recursive: true });
const locales = readmeLocaleArgs(process.argv.slice(2));
const provenance = await captureProvenance(root), captures = [];
const officialCatalog = !!process.env.TAROBOT_UPDATE_PUBLIC_KEY?.trim();
const installIds = ['cloveric.weather', 'tarobird.calculator', 'tarobird.drawing-board'];
const names = { zh: { host: '工作室 Mac', bot: '设计伙伴', chat: '发布准备' }, en: { host: 'Studio Mac', bot: 'Design partner', chat: 'Launch prep' }, ja: { host: 'スタジオ Mac', bot: 'デザインパートナー', chat: 'リリース準備' } };
const browser = await chromium.launch({ headless: true });
try {
  for (const locale of locales) {
    const label = key => readmeText(locale, key), n = names[locale];
    const directory = await mkdtemp(path.join(os.tmpdir(), 'bird-plugins-'));
    const hub = await HubServer.start({ stateDir: directory, clientDir: path.join(root, 'client/dist') });
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 }, deviceScaleFactor: 2, serviceWorkers: 'block', locale: readmeBrowserLocale(locale) });
    const page = await context.newPage(), errors = []; page.setDefaultTimeout(20000); page.on('pageerror', error => errors.push(error.message));
    try {
      await hub.profile.update({ name: n.host, revision: 0 });
      await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,engine,online) VALUES('design',?,'documentation-fixture','claude',1)", [n.bot]);
      await hub.store.createConversation('owner', ['design'], n.chat);
      await page.goto(hub.url);
      await page.getByLabel(anyReadmeLabel('主机名称')).fill(n.host);
      await page.getByLabel(anyReadmeLabel('Hub 地址')).fill(hub.url);
      await prepareReadmePairing(page, hub); await pairReadmeDevice(page, hub);
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor({ state: 'attached' }); // 1.10 keeps the pill in the DOM but not visible.
      await readmePreferences(page, locale); await page.reload();
      await page.locator('.host-workspace:not([hidden]) .connection-pill.online').waitFor({ state: 'attached' }); // 1.10 keeps the pill in the DOM but not visible.
      const market = page.getByRole('button', { name: label('插件市场'), exact: true }).filter({ visible: true });
      const openMarket = async () => {
        if (!await market.count()) await page.getByRole('button', { name: /^(?:工作台：|Workspace:|ワークスペース：)/ }).filter({ visible: true }).click();
        await market.first().click();
      };
      await openMarket();
      const modal = page.locator('dialog.plugins-modal-dialog[open]');
      await modal.waitFor();
      await modal.locator('[data-plugin-id="tarobird.infinite-canvas"]').first().waitFor();
      if (officialCatalog) {
        await modal.getByRole('button', { name: label('刷新目录') }).click();
        const installLabel = new RegExp(`^(?:${label('下载并安装')}|${label('安装')})$`);
        for (const id of installIds) {
          const card = modal.locator(`[data-plugin-id="${id}"]`).first();
          await card.waitFor();
          await card.getByRole('button', { name: installLabel }).first().click();
          await page.locator('dialog[open]').last().getByRole('button', { name: label('确认并安装') }).click();
          await expect(card.getByRole('button', { name: installLabel })).toHaveCount(0, { timeout: 60_000 });
        }
        // Reopen the marketplace so the install confirmation no longer covers the cards.
        await modal.getByRole('button', { name: label('关闭') }).first().click();
        await modal.waitFor({ state: 'hidden' });
        await openMarket();
        await modal.waitFor();
        await modal.locator(`[data-plugin-id="${installIds[0]}"]`).first().waitFor();
        // Reopening refreshes the catalog again; wait until the button is idle.
        await page.waitForTimeout(1500);
        await expect(modal.locator('.plugins-refresh-button .is-spinning')).toHaveCount(0, { timeout: 60_000 });
        await expect(modal.getByRole('button', { name: label('刷新目录'), exact: true })).toBeEnabled({ timeout: 60_000 });
        await expect(modal.locator('.plugins-feedback')).toHaveCount(0);
      }
      await page.mouse.move(0, 0); await page.evaluate(async () => { document.activeElement?.blur(); await document.fonts.ready; });
      assert.deepEqual(errors, []);
      const file = `plugins-${locale}.png`;
      await modal.screenshot({ path: path.join(output, file), animations: 'disabled' });
      captures.push({ file, locale, viewport: page.viewportSize(), scale: 2, kind: 'real-plugin-marketplace', officialCatalog, installed: officialCatalog ? installIds : [], ...await readmeAppearance(page), sha256: createHash('sha256').update(await readFile(path.join(output, file))).digest('hex') });
      console.log(`Captured ${file}`);
    } finally { await context.close(); await hub.close(); await rm(directory, { recursive: true, force: true }); }
  }
} finally { await browser.close(); }
const manifestPath = path.join(output, 'plugins-capture.json');
let previous = []; try { previous = JSON.parse(await readFile(manifestPath, 'utf8')).images ?? []; } catch {}
const images = [...previous.filter(image => !locales.includes(image.locale)), ...captures];
await writeFile(manifestPath, JSON.stringify({ ...provenance, captured: new Date().toISOString(), source: officialCatalog
  ? 'Real Plugin Marketplace (Discover) on one disposable Host with fictional names. The signed official catalog was refreshed and Weather, Calculator and Drawing Board were installed through Verify & install; no model execution.'
  : 'Real Plugin Marketplace (Discover) on one disposable Host with fictional names. Built-in catalog only; nothing installed; no model execution.', images }, null, 2) + '\n');
