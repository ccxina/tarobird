import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, expect as playwrightExpect } from '@playwright/test';
import { WebSocket } from 'ws';
import { hashSecret } from '../../../src/hub/auth.ts';
import { HubServer } from '../../../src/hub/server.ts';
import { clickAppAction } from '../../e2e/fixtures/desktop-actions.ts';
import { preparePairing } from '../../e2e/fixtures/pairing-invite.ts';
import { buildPreload } from '../../scripts/electron-preload.mjs';
import { electronRuntime } from '../../scripts/electron-runtime.mjs';
import { helperEnvironment } from '../helper-rpc.mjs';
import { isolatedRoot } from '../isolation.mjs';

const expect = playwrightExpect.configure({ timeout: 15_000 });
const [lab, cache, helper, ...scenarios] = process.argv.slice(2);
if (!lab || !cache || !helper) throw new Error('Explicit isolated lab, runtime cache and helper required');
const cases = ['single', 'cross-host', 'same-name'];
if (scenarios.some(scenario => !cases.includes(scenario))) throw new Error('Unknown Teamwork sidebar test case');
const root = await isolatedRoot(lab);
const executablePath = await electronRuntime(cache);
const preload = await buildPreload(path.join(root, 'preload'));
const assets = process.env.TEAMWORK_QA_ASSETS ?? fileURLToPath(new URL('../../dist/', import.meta.url));
const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: 'ignore' });
openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=Teamwork Test CA', '-addext', 'basicConstraints=critical,CA:TRUE');
openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'hub.key', '-out', 'hub.csr', '-subj', '/CN=Teamwork Fixture');
await writeFile(path.join(root, 'leaf.ext'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n');
openssl('x509', '-req', '-in', 'hub.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'hub.crt', '-days', '1', '-extfile', 'leaf.ext');
const [key, cert, ca] = await Promise.all(['hub.key', 'hub.crt', 'ca.crt'].map(file => readFile(path.join(root, file))));
const routes = hub => [{ name: 'Direct', url: hub.url, certificateAuthority: ca.toString().replace(/-----[^-]+-----|\s/g, '') }];
const workflowName = 'Release review';
const nodeBot = 'Fixture Worker';

async function startHost(dir, label) {
  const hub = await HubServer.start({ stateDir: dir, tls: { key, cert } });
  await hub.profile.update({ name: label, revision: (await hub.profile.read()).revision });
  const secret = randomUUID();
  await hub.store.db.run('INSERT INTO bots(id,name,secret_hash,engine) VALUES(?,?,?,?)', ['worker', nodeBot, hashSecret(secret), 'codex']);
  const chat = await hub.store.createConversation('owner', ['worker'], `Ordinary chat ${label}`, 'ordinary_chat');
  await hub.store.createConversation('owner', ['worker'], `Step chat ${label}`, 'step_chat');
  const worker = new WebSocket(hub.instanceUrl.replace('http:', 'ws:') + '/instance');
  await once(worker, 'open');
  const ready = once(worker, 'message');
  worker.send(JSON.stringify({ v: 1, type: 'instance.hello', botId: 'worker', secret, engine: 'codex', model: 'fixture', effort: '' }));
  expect(JSON.parse(String((await ready)[0])).type).toBe('instance.ready');
  const deliveries = [];
  const teamworkRequests = [];
  hub.http.on('request', (req, res) => {
    if (req.url?.startsWith('/api/teamworks')) res.on('finish', () => teamworkRequests.push([req.method, req.url, res.statusCode]));
  });
  worker.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.type !== 'instance.message') return;
    const messageId = message.message.id;
    deliveries.push(messageId);
    // Acknowledge dispatch, then withhold the reply until the test exits.
    worker.send(JSON.stringify({ v: 1, type: 'instance.request', id: `ack_${messageId}`, method: 'ack', params: { messageId } }));
  });
  return { hub, label, chat, worker, deliveries, teamworkRequests };
}

const visible = page => page.locator('.host-workspace:not([hidden])');
async function pair(page, { hub, label }, add) {
  if (add) await clickAppAction(page, '连接另一台主机', visible(page).getByRole('button', { name: '连接另一台主机', exact: true }));
  const welcome = page.getByRole('heading', { name: '从这台电脑开始' });
  const paste = page.getByRole('button', { name: '粘贴连接信息', exact: true });
  await expect(welcome.or(paste).first()).toBeVisible();
  if (await welcome.isVisible()) {
    await page.getByRole('textbox', { name: '主机名称', exact: true }).fill('Fixture Desktop');
    await page.getByRole('button', { name: '连接已有主机', exact: true }).click();
    await page.getByRole('button', { name: '先连接已有主机', exact: true }).click();
  }
  await preparePairing(page, hub, routes(hub));
  const name = page.getByRole('textbox', { name: '主机名称', exact: true });
  if (await name.isVisible()) await name.fill(label);
  await page.getByRole('button', { name: '配对此设备', exact: true }).click();
  const code = page.getByLabel('配对码', { exact: true });
  await hub.auth.approve(await code.innerText({ timeout: 10_000 }), 'local-owner');
  await page.getByRole('button', { name: '重新检查连接', exact: true }).click();
  await expect(code).toBeHidden({ timeout: 15_000 });
  await expect(visible(page).locator('.connection-pill.online')).toBeVisible();
}

const chatRow = (page, { chat }) => visible(page).locator(`.conversation-row[data-conversation-id="${chat.id}"]`);
const workflowRows = page => visible(page).locator('.teamwork-list .agent-bus-saved');

for (const scenario of scenarios.length ? scenarios : cases) {
  const run = await mkdtemp(path.join(root, `${scenario}-`));
  const hosts = [];
  let app;
  let page;
  let held;
  try {
    const a = await startHost(path.join(run, 'a'), 'Host A');
    hosts.push(a);
    if (scenario !== 'single') hosts.push(await startHost(path.join(run, 'b'), 'Host B'));
    const b = hosts[1];
    const config = path.join(run, 'config.json');
    await writeFile(config, JSON.stringify({ assets, preload, helper, freshProfile: true }));
    app = await _electron.launch({
      executablePath,
      args: [fileURLToPath(new URL('./runtime-main.mjs', import.meta.url)), `--tarobot-acceptance=${config}`, '--lang=zh-CN'],
      env: helperEnvironment(),
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(8_000);
    const rendererErrors = [];
    page.on('pageerror', error => rendererErrors.push(error.message));

    await pair(page, a, false);
    if (b) await pair(page, b, true);
    await chatRow(page, a).click();
    await visible(page).getByRole('button', { name: '按对话', exact: true }).click();
    await visible(page).getByRole('button', { name: '打开 Team work', exact: true }).click();
    const name = page.getByRole('textbox', { name: '工作流名称' });
    await name.fill(workflowName);
    await page.getByRole('tab', { name: '已有会话' }).click();
    await page.locator('.teamwork-palette-item').filter({ hasText: 'Step chat Host A' }).getByRole('button').click();
    await page.getByLabel('Team work 总任务目标').fill('Hold this fixture step.');
    await page.getByRole('button', { name: '开始执行', exact: true }).click();
    await expect.poll(() => a.deliveries.length, { timeout: 8_000 }).toBe(1);
    const [workflow] = await a.hub.teamworks.list('owner');
    const { runs: [started] } = await a.hub.teamworks.detail('owner', workflow.id);
    expect(started.status).toBe('running');
    held = { hub: a.hub, workflow: workflow.id, run: started.id };
    console.log(scenario, 'held original workflow and run', workflow.id, started.id);

    await a.hub.store.db.run("INSERT INTO users VALUES('other_owner','Other owner','owner')");
    await a.hub.teamworks.create('other_owner', { config: { name: 'Other owner workflow', nodes: [], edges: [] } });
    if (scenario === 'same-name') await b.hub.teamworks.create('owner', { config: { name: workflowName, nodes: [], edges: [] } });

    await page.getByRole('button', { name: '返回聊天', exact: true }).click();
    await chatRow(page, b ?? a).click();
    await expect(visible(page).getByRole('heading', { name: `Ordinary chat ${(b ?? a).label}`, exact: true })).toBeVisible();
    if (b) await expect(visible(page).getByLabel('筛选运行主机')).toHaveValue('');
    await expect(visible(page).getByRole('button', { name: '按对话', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(visible(page).getByRole('button', { name: '全部', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const rows = workflowRows(page);
    await expect(rows).toHaveCount(scenario === 'same-name' ? 2 : 1);
    await expect(rows.filter({ hasText: 'Other owner workflow' })).toHaveCount(0);
    const runningRow = rows.filter({ has: page.locator('.agent-bus-state-dot.is-running') });
    await expect(runningRow).toHaveText(new RegExp(workflowName));
    if (b) {
      const findChat = visible(page).getByRole('textbox', { name: '查找会话或搜索消息' });
      await findChat.fill('Ordinary chat');
      await expect(rows).toHaveCount(0);
      await findChat.press('Escape');
      await expect(rows).toHaveCount(scenario === 'same-name' ? 2 : 1);
      await expect(runningRow).toContainText(a.label);
      await chatRow(page, a).click();
      await expect(runningRow).toContainText(a.label);
      await chatRow(page, b).click();
      await expect(runningRow).toContainText(a.label);
      await expect(visible(page).getByLabel('筛选运行主机')).toHaveValue('');
      if (scenario === 'same-name') await expect(rows.filter({ hasText: b.label })).toContainText(workflowName);
      const filter = visible(page).getByLabel('筛选运行主机');
      await filter.selectOption({ label: b.label });
      await expect(rows).toHaveCount(scenario === 'same-name' ? 1 : 0);
      await expect(runningRow).toHaveCount(0);
      await filter.selectOption({ label: a.label });
      await expect(rows).toHaveCount(1);
      await filter.selectOption({ label: '全部主机' });
      await chatRow(page, b).click();
      if (scenario === 'same-name') {
        await rows.filter({ hasText: b.label }).click();
        await expect(name).toHaveValue(workflowName);
        await expect(page.locator('.teamwork-node')).toHaveCount(0);
        await page.getByRole('button', { name: '返回聊天', exact: true }).click();
      }
    }
    await runningRow.click();
    await expect(name).toHaveValue(workflowName);
    await expect(page.locator('.teamwork-node.is-running')).toHaveCount(1);
    await page.getByRole('button', { name: '运行与假设', exact: true }).click();
    await expect(page.locator('.teamwork-btn.is-active').filter({ hasText: started.goal })).toBeVisible();
    await page.getByTitle('打开原对话', { exact: true }).click();
    await expect(visible(page).getByRole('heading', { name: 'Step chat Host A', exact: true })).toBeVisible();
    await runningRow.click();
    await expect(name).toHaveValue(workflowName);
    await expect(page.locator('.teamwork-node.is-running')).toHaveCount(1);
    expect((await a.hub.teamworks.detail('owner', workflow.id)).runs).toEqual([
      expect.objectContaining({ id: started.id, status: 'running' }),
    ]);
    expect(a.deliveries).toHaveLength(1);
    if (b) expect(b.deliveries).toHaveLength(0);
    expect(rendererErrors).toEqual([]);
    console.log(scenario, 'reopened original run once');
  } catch (error) {
    if (held) {
      const { runs } = await held.hub.teamworks.detail('owner', held.workflow);
      console.error(scenario, 'original run during failed navigation', runs.find(run => run.id === held.run)?.status);
    }
    console.error(scenario, JSON.stringify(hosts.map(host => [host.label, host.teamworkRequests])));
    if (page) await writeFile(path.join(run, 'failure-ui.txt'), await page.locator('body').innerText());
    throw error;
  } finally {
    const retireTestKeys = async () => {
      if (!page) return;
      const keyRefs = await page.evaluate(() => new Promise((resolve, reject) => {
        const request = indexedDB.open('tarocub-hosts-v1');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('hosts')) { db.close(); resolve([]); return; }
          const rows = db.transaction('hosts').objectStore('hosts').getAll();
          rows.onsuccess = () => { db.close(); resolve(rows.result.map(row => row.keyRef).filter(Boolean)); };
          rows.onerror = () => reject(rows.error);
        };
      })).catch(() => []);
      for (const keyRef of keyRefs) await page.evaluate(keyRef => window.tarobotDesktop.invoke('device_forget', { keyRef }), keyRef).catch(() => {});
    };
    await Promise.race([retireTestKeys(), new Promise(resolve => {
      const timer = setTimeout(resolve, 3_000);
      timer.unref();
    })]);
    if (app) {
      const child = app.process();
      let timer;
      try {
        await Promise.race([app.close(), new Promise(resolve => {
          timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5_000);
          timer.unref();
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
    for (const { hub, worker } of hosts) {
      worker.terminate();
      await hub.close();
    }
  }
}
