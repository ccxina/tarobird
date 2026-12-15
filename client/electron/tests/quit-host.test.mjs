import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DesktopQuitHost, QUIT_HOST_COMMANDS, QUIT_HOST_STATUS_EVENT, QUIT_HOST_STATUS_SCRIPT, appManagedHostRunning, queryWorkingBots, quitHostPromptCopy } from '../quit-host.mjs';
import { DESKTOP_COMMANDS, validateViewRequest } from '../contract.mjs';
import { DesktopServices } from '../desktop-services.mjs';

const RUNNING = { available: true, running: true, pid: 4242, publicKey: 'HUBKEY', hostName: 'macmini' };

async function fixture(t, options = {}) {
  // `in`, not defaults: an explicit undefined status/count is a case under test.
  const { stop = { available: true, running: false, hostEnabled: false }, answers = [], locale = 'zh-CN', visible = true } = options;
  const status = 'status' in options ? options.status : RUNNING, working = 'working' in options ? options.working : 2;
  const profile = await mkdtemp(path.join(os.tmpdir(), 'quit-host-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const calls = [], dialogs = [];
  const window = { isDestroyed: () => false, isVisible: () => visible, isMinimized: () => false };
  const app = { getLocale: () => locale, focus: options => calls.push(['focus', options]) };
  const dialog = { showMessageBox: async (...args) => {
    const [parent, options] = args.length === 2 ? args : [undefined, args[0]];
    dialogs.push({ parent, options });
    return answers.shift() ?? { response: 0, checkboxChecked: false };
  } };
  const host = {
    status: async () => { calls.push(['status']); if (status instanceof Error) throw status; return status; },
    stop: async () => { calls.push(['stop']); if (stop instanceof Error) throw stop; return stop; },
  };
  const quitHost = new DesktopQuitHost({ profile, app, dialog, platform: 'darwin', host, workingBots: async () => { calls.push(['working']); return working; } });
  return { profile, calls, dialogs, window, quitHost, file: path.join(profile, 'quit-host.json') };
}

test('quit-host commands are App-only desktop commands that a Bot-side view cannot call', () => {
  for (const command of QUIT_HOST_COMMANDS) {
    assert.ok(DESKTOP_COMMANDS.includes(command), command);
    assert.throws(() => validateViewRequest({ command, args: {} }), /native_controller_required/);
    assert.doesNotThrow(() => validateViewRequest({ command, args: {} }, { controller: true }));
  }
});

test('a running App-managed Host asks once with the working-Bot count, the remember box and three buttons', async t => {
  const f = await fixture(t);
  assert.equal(await f.quitHost.decide(f.window), 'app');
  assert.equal(f.dialogs.length, 1);
  const { parent, options } = f.dialogs[0];
  assert.equal(parent, f.window, 'a visible window owns the dialog');
  assert.equal(options.type, 'question'); assert.equal(options.title, 'TaroBird');
  assert.equal(options.message, '本机主机还在后台运行，要一起停止吗？');
  assert.equal(options.detail, '2 个 Bot 正在工作。只退出 App 时，Bot 继续工作，手机仍可连接这台电脑。停止主机会中断这 2 个任务。');
  assert.equal(options.checkboxLabel, '记住我的选择，不再询问'); assert.equal(options.checkboxChecked, false);
  assert.deepEqual(options.buttons, ['只退出 App', '退出并停止主机', '取消']);
  assert.equal(options.defaultId, 0); assert.equal(options.cancelId, 2);
  assert.equal(await f.quitHost.choice(), 'ask', 'nothing is remembered without the checkbox');
  await assert.rejects(stat(f.file), { code: 'ENOENT' });
});

test('each button maps to its decision; Cancel is never remembered', async t => {
  const f = await fixture(t, { answers: [{ response: 1, checkboxChecked: false }, { response: 2, checkboxChecked: true }, { response: 0, checkboxChecked: false }] });
  assert.equal(await f.quitHost.decide(f.window), 'stop');
  assert.equal(await f.quitHost.decide(f.window), 'cancel');
  assert.equal(await f.quitHost.choice(), 'ask');
  assert.equal(await f.quitHost.decide(f.window), 'app');
  assert.equal(f.calls.filter(call => call[0] === 'stop').length, 0, 'deciding never stops anything');
});

test('the remembered choice skips the question: "app" without even reading the Host, "stop" only for a running Host', async t => {
  const f = await fixture(t, { answers: [{ response: 1, checkboxChecked: true }] });
  assert.equal(await f.quitHost.decide(f.window), 'stop');
  assert.equal(await f.quitHost.choice(), 'stop');
  assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')), { version: 1, choice: 'stop' });
  f.calls.length = 0;
  assert.equal(await f.quitHost.decide(f.window), 'stop');
  assert.equal(f.dialogs.length, 1); assert.deepEqual(f.calls, [['status']], 'no prompt and no Bot count for a remembered stop');
  await f.quitHost.setChoice('app'); f.calls.length = 0;
  assert.equal(await f.quitHost.decide(f.window), 'app');
  assert.deepEqual(f.calls, [], 'Quit App only never waits for the Host');
  await f.quitHost.setChoice('ask');
  await assert.rejects(stat(f.file), { code: 'ENOENT' }, 'the default needs no file');
  await assert.rejects(f.quitHost.setChoice('later'), /invalid_quit_host_choice/);
});

test('no prompt and no stop when the Host is stopped, unavailable, OS-service managed or unreadable', async t => {
  for (const status of [{ available: true, running: false, hostEnabled: false }, { available: false, running: false },
    { ...RUNNING, supervisor: 'com.example.tarobird-host' }, new Error('migration_not_complete'), undefined]) {
    for (const remembered of ['ask', 'stop']) {
      const f = await fixture(t, { status });
      await f.quitHost.setChoice(remembered);
      assert.equal(await f.quitHost.decide(f.window), 'app', JSON.stringify({ status: String(status?.message ?? JSON.stringify(status)), remembered }));
      assert.equal(f.dialogs.length, 0);
    }
  }
  assert.equal(appManagedHostRunning(RUNNING), true);
  assert.equal(appManagedHostRunning({ ...RUNNING, supervisor: '' }), true);
});

test('a slow Host status never holds Quit: it behaves as "Quit App only"', async t => {
  const f = await fixture(t);
  f.quitHost.host.status = () => new Promise(() => {});
  f.quitHost.statusTimeoutMs = 20;
  assert.equal(await f.quitHost.decide(f.window), 'app');
  assert.equal(f.dialogs.length, 0);
});

test('detail copy drops counts when nothing works and makes no count claim when unknown; en/ja copy', async t => {
  const idle = await fixture(t, { working: 0 });
  await idle.quitHost.decide(idle.window);
  assert.equal(idle.dialogs[0].options.detail, '只退出 App 时，Bot 继续工作，手机仍可连接这台电脑。');
  const unknown = await fixture(t, { working: undefined });
  await unknown.quitHost.decide(unknown.window);
  assert.equal(unknown.dialogs[0].options.detail, '只退出 App 时，Bot 继续工作，手机仍可连接这台电脑。停止主机会中断正在进行的任务。');
  const en = quitHostPromptCopy('en', 1), ja = quitHostPromptCopy('ja', 3);
  assert.equal(en.detail, '1 Bot is working. If you quit only the App, Bots keep working and phones can still connect to this computer. Stopping the host interrupts this task.');
  assert.deepEqual(en.buttons, ['Quit App Only', 'Quit and Stop Host', 'Cancel']);
  assert.match(quitHostPromptCopy('en', 3).detail, /^3 Bots are working\..*these 3 tasks\.$/);
  assert.match(ja.detail, /^3 個の Bot が作業中です。.*この 3 件のタスクは中断されます。$/);
  assert.equal(ja.buttons.length, 3); assert.ok(ja.checkboxLabel);
});

test('a hidden (tray) App gets a free-standing dialog brought to the front on macOS', async t => {
  const f = await fixture(t, { visible: false });
  await f.quitHost.decide(f.window);
  assert.equal(f.dialogs[0].parent, undefined);
  assert.deepEqual(f.calls.find(call => call[0] === 'focus'), ['focus', { steal: true }]);
});

test('stop confirms the Host is down, then marks a start for the next launch exactly once', async t => {
  const f = await fixture(t);
  assert.equal(await f.quitHost.stop(f.window), true);
  assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')), { version: 1, startHostOnLaunch: true });
  assert.equal(f.dialogs.length, 0);
  assert.deepEqual(await f.quitHost.request('desktop_quit_host_launch', {}), { startHost: true });
  assert.deepEqual(await f.quitHost.request('desktop_quit_host_launch', {}), { startHost: false });
  await assert.rejects(stat(f.file), { code: 'ENOENT' });
});

test('the marker keeps a remembered choice and survives a corrupt or foreign file safely', async t => {
  const f = await fixture(t);
  await f.quitHost.setChoice('stop'); await f.quitHost.stop(f.window);
  assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')), { version: 1, choice: 'stop', startHostOnLaunch: true });
  assert.equal(await f.quitHost.takeStartOnLaunch(), true);
  assert.equal(await f.quitHost.choice(), 'stop');
  await writeFile(f.file, '{not json');
  assert.equal(await f.quitHost.choice(), 'ask'); assert.equal(await f.quitHost.takeStartOnLaunch(), false);
  await writeFile(f.file, JSON.stringify({ version: 2, startHostOnLaunch: true }));
  assert.equal(await f.quitHost.takeStartOnLaunch(), false);
});

test('a failed or unconfirmed stop shows a native error, marks nothing and reports failure', async t => {
  for (const stop of [new Error('desktop_host_operation_failed|exit=1'), { available: true, running: true }, null]) {
    const f = await fixture(t, { stop, locale: 'en-US' });
    assert.equal(await f.quitHost.stop(f.window), false);
    assert.equal(f.dialogs.length, 1);
    assert.equal(f.dialogs[0].options.type, 'error');
    assert.equal(f.dialogs[0].options.message, "Couldn't stop the local host");
    assert.match(f.dialogs[0].options.detail, /didn't quit/);
    assert.equal(await f.quitHost.takeStartOnLaunch(), false, 'no start marker after a failed stop');
  }
});

test('renderer commands validate their arguments and route through DesktopServices', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.quitHost.request('desktop_quit_host_get', {}), { choice: 'ask' });
  assert.equal(await f.quitHost.request('desktop_quit_host_set', { choice: 'app' }), null);
  assert.deepEqual(await f.quitHost.request('desktop_quit_host_get', {}), { choice: 'app' });
  await assert.rejects(f.quitHost.request('desktop_quit_host_set', { choice: 'never' }), /invalid_desktop_args/);
  await assert.rejects(f.quitHost.request('desktop_quit_host_set', { choice: 'ask', extra: 1 }), /invalid_desktop_args/);
  await assert.rejects(f.quitHost.request('desktop_quit_host_launch', { startHost: true }), /invalid_desktop_args/);
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: { send() {} } });
  const services = new DesktopServices(window, { app: { getLocale: () => 'en' } }, { platform: 'darwin', quitHost: f.quitHost });
  try {
    assert.deepEqual(await services.request('desktop_quit_host_get', {}, () => true), { choice: 'app' });
    await services.request('desktop_quit_host_set', { choice: 'stop' }, () => true);
    assert.equal(await f.quitHost.choice(), 'stop');
  } finally { services.dispose(); }
  const bare = new DesktopServices(window, { app: { getLocale: () => 'en' } }, { platform: 'darwin' });
  try { await assert.rejects(bare.request('desktop_quit_host_get', {}, () => true), /quit_host_unavailable/); } finally { bare.dispose(); }
});

test('the working-Bot question is bounded and only trusts a non-negative integer answer', async () => {
  assert.match(QUIT_HOST_STATUS_SCRIPT, new RegExp(QUIT_HOST_STATUS_EVENT));
  const contents = value => ({ isDestroyed: () => false, isCrashed: () => false, executeJavaScript: async script => { assert.equal(script, QUIT_HOST_STATUS_SCRIPT); return value; } });
  assert.equal(await queryWorkingBots(contents(3)), 3);
  assert.equal(await queryWorkingBots(contents(0)), 0);
  for (const value of [null, -1, 1.5, '2', undefined]) assert.equal(await queryWorkingBots(contents(value)), undefined);
  assert.equal(await queryWorkingBots({ isDestroyed: () => false, executeJavaScript: () => new Promise(() => {}) }, { timeoutMs: 10 }), undefined);
  assert.equal(await queryWorkingBots({ isDestroyed: () => false, executeJavaScript: async () => { throw new Error('gone'); } }), undefined);
  assert.equal(await queryWorkingBots({ isDestroyed: () => true }), undefined);
  assert.equal(await queryWorkingBots(undefined), undefined);
});
