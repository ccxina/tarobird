import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DESKTOP_COMMANDS, validateViewRequest } from '../contract.mjs';
import { DesktopHostWake, HOST_WAKE_COMMAND, HOST_WAKE_USER_AGENT, validateHostWakeId, validateHostWakeToken, validateHostWakeUrl } from '../host-wake.mjs';

const hostId = `hub_${'a'.repeat(64)}`;
const otherHostId = `hub_${'b'.repeat(64)}`;
const wakeUrl = 'https://wake.example.test/v1/start?vm=dev';

function fakeSafeStorage(available = true, backend = 'gnome_libsecret') {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: raw => Buffer.from(Buffer.from(raw, 'utf8').toString('base64'), 'utf8'),
    decryptString: bytes => Buffer.from(bytes.toString('utf8'), 'base64').toString('utf8'),
  };
}

test('desktop_host_wake is a controller-only desktop command', () => {
  assert.ok(DESKTOP_COMMANDS.includes(HOST_WAKE_COMMAND));
  assert.throws(() => validateViewRequest({ command: HOST_WAKE_COMMAND, args: { action: 'wake', hostId } }, { controller: false }), /native_controller_required/);
  assert.doesNotThrow(() => validateViewRequest({ command: HOST_WAKE_COMMAND, args: { action: 'wake', hostId } }, { controller: true }));
});

test('URL, hostId, and token validators enforce HTTPS-only strict rules', () => {
  assert.equal(validateHostWakeId(hostId), hostId);
  for (const badId of ['', 'hub_123', `hub_${'A'.repeat(64)}`, '../etc/passwd', `hub_${'a'.repeat(63)}`]) {
    assert.throws(() => validateHostWakeId(badId), /host_wake_invalid_host/);
  }
  assert.equal(validateHostWakeUrl('  https://wake.example.test/start?k=1  '), 'https://wake.example.test/start?k=1');
  for (const badUrl of [
    '',
    'http://wake.example.test/start',
    'http://127.0.0.1:8080/wake',
    'https://user:pass@wake.example.test/start',
    'https://user@wake.example.test/start',
    'https://wake.example.test/start#frag',
    'https://wake.example.test/a b',
    'https://wake.example.test/\r\n',
    `https://wake.example.test/${'a'.repeat(2050)}`,
    'file:///etc/hosts',
  ]) {
    assert.throws(() => validateHostWakeUrl(badUrl), /host_wake_invalid_url/);
  }
  assert.equal(validateHostWakeToken('  secret-token-123  '), 'secret-token-123');
  assert.equal(validateHostWakeToken('abc!~XYZ_-.=/+'), 'abc!~XYZ_-.=/+');
  for (const badToken of ['', '   ', 'bad\nheader', 'bad\rheader', 'a'.repeat(2049), 'two words', 'tök', '令牌', 'tok\u00a0en']) {
    assert.throws(() => validateHostWakeToken(badToken), /host_wake_invalid_token/);
  }
});

test('DesktopHostWake stores URL + token encrypted, never returns token, and enforces wake red lines', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'host-wake-fixture-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const requests = [];
  let nextResponse = () => new Response('large-ignored-body', { status: 202 });
  let bodyCanceled = 0;

  const bridge = new DesktopHostWake({
    profile,
    safeStorage: fakeSafeStorage(true),
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      const res = await nextResponse(url, options);
      if (res && res.body) {
        const origCancel = res.body.cancel.bind(res.body);
        res.body.cancel = async () => { bodyCanceled++; return origCancel(); };
      }
      return res;
    },
  });
  const call = (action, args = {}) => bridge.perform({ action, ...args }, () => true);

  assert.deepEqual(await call('capabilities'), { available: true });
  assert.deepEqual(await call('load', { hostId }), { configured: false, hasToken: false });
  assert.deepEqual(await call('wake', { hostId }), { ok: false, kind: 'not_configured' });

  // Save URL + token; verify raw token is never returned and not stored in plaintext.
  const saved = await call('save', { hostId, url: wakeUrl, token: 'super-secret-bearer' });
  assert.deepEqual(saved, { configured: true, url: wakeUrl, hasToken: true });
  assert.equal(Object.hasOwn(saved, 'token'), false);

  const files = await readdir(path.join(profile, 'host-wake'));
  assert.equal(files.length, 1);
  const rawDisk = await readFile(path.join(profile, 'host-wake', files[0]), 'utf8');
  assert.equal(rawDisk.includes('super-secret-bearer'), false);
  assert.equal(rawDisk.includes('wake.example.test'), false);

  // Renderer cannot pass arbitrary url/token to wake.
  await assert.rejects(call('wake', { hostId, url: 'https://evil.example.test/' }), /host_wake_request_invalid/);
  await assert.rejects(call('wake', { hostId, token: 'evil' }), /host_wake_request_invalid/);

  // Real wake call uses stored URL + Bearer token, empty POST, no redirects, no cookies, generic UA, discards body.
  const res202 = await call('wake', { hostId });
  assert.deepEqual(res202, { ok: true, status: 202 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, wakeUrl);
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.body, '');
  assert.equal(requests[0].options.redirect, 'manual');
  assert.equal(requests[0].options.credentials, 'omit');
  assert.equal(requests[0].options.headers['User-Agent'], HOST_WAKE_USER_AGENT);
  assert.equal(requests[0].options.headers['Cache-Control'], 'no-store');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer super-secret-bearer');
  assert.equal(bodyCanceled, 1);

  // Updating URL without token preserves saved token.
  const updatedUrl = 'https://wake.example.test/v2/start';
  assert.deepEqual(await call('save', { hostId, url: updatedUrl }), { configured: true, url: updatedUrl, hasToken: true });
  await call('wake', { hostId });
  assert.equal(requests[1].url, updatedUrl);
  assert.equal(requests[1].options.headers.Authorization, 'Bearer super-secret-bearer');

  // clearToken removes the saved token while keeping URL.
  assert.deepEqual(await call('save', { hostId, url: updatedUrl, clearToken: true }), { configured: true, url: updatedUrl, hasToken: false });
  await call('wake', { hostId });
  assert.equal(requests[2].options.headers.Authorization, undefined);

  // Redirect (3xx) returns redirect kind cleanly.
  nextResponse = () => new Response(null, { status: 302, headers: { Location: 'https://other.example.test/' } });
  assert.deepEqual(await call('wake', { hostId }), { ok: false, kind: 'redirect' });

  // HTTP 403 returns http status without leaking anything.
  nextResponse = () => new Response('forbidden super-secret-bearer', { status: 403 });
  assert.deepEqual(await call('wake', { hostId }), { ok: false, kind: 'http', status: 403 });

  // Network error maps cleanly without leaking raw exception messages.
  nextResponse = () => { throw new Error('ECONNREFUSED https://wake.example.test/v2/start'); };
  assert.deepEqual(await call('wake', { hostId }), { ok: false, kind: 'network' });

  // Timeout maps to timeout kind.
  const fastBridge = new DesktopHostWake({
    profile,
    safeStorage: fakeSafeStorage(true),
    timeoutMs: 30,
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }),
  });
  assert.deepEqual(await fastBridge.perform({ action: 'wake', hostId }, () => true), { ok: false, kind: 'timeout' });

  // Clearing removes only that host's vault record.
  await call('save', { hostId: otherHostId, url: 'https://other-host.example.test/wake' });
  await call('clear', { hostId });
  assert.deepEqual(await call('load', { hostId }), { configured: false, hasToken: false });
  assert.deepEqual(await call('load', { hostId: otherHostId }), { configured: true, url: 'https://other-host.example.test/wake', hasToken: false });
});

test('DesktopHostWake fails closed when safeStorage is unavailable, while still allowing clear', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'host-wake-novault-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const writer = new DesktopHostWake({ profile, safeStorage: fakeSafeStorage(true) });
  await writer.perform({ action: 'save', hostId, url: wakeUrl, token: 'tok' }, () => true);

  const locked = new DesktopHostWake({ profile, safeStorage: fakeSafeStorage(false) });
  await assert.rejects(locked.perform({ action: 'load', hostId }, () => true), /host_wake_vault_unavailable/);
  await assert.rejects(locked.perform({ action: 'save', hostId, url: wakeUrl }, () => true), /host_wake_vault_unavailable/);
  assert.deepEqual(await locked.perform({ action: 'wake', hostId }, () => true), { ok: false, kind: 'vault_unavailable' });
  assert.equal(await locked.perform({ action: 'clear', hostId }, () => true), null);
  assert.deepEqual(await writer.perform({ action: 'load', hostId }, () => true), { configured: false, hasToken: false });
});

test('DesktopHostWake on Linux refuses the plain-text basic_text safeStorage fallback', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'host-wake-linux-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const plain = new DesktopHostWake({ profile, safeStorage: fakeSafeStorage(true, 'basic_text'), platform: 'linux' });
  await assert.rejects(plain.perform({ action: 'save', hostId, url: wakeUrl, token: 'tok' }, () => true), /host_wake_vault_unavailable/);
  assert.deepEqual(await readdir(profile), []);

  const keyring = new DesktopHostWake({ profile, safeStorage: fakeSafeStorage(true, 'gnome_libsecret'), platform: 'linux' });
  await keyring.perform({ action: 'save', hostId, url: wakeUrl, token: 'tok' }, () => true);
  assert.deepEqual(await keyring.perform({ action: 'load', hostId }, () => true), { configured: true, url: wakeUrl, hasToken: true });

  await assert.rejects(plain.perform({ action: 'load', hostId }, () => true), /host_wake_vault_unavailable/);
  assert.deepEqual(await plain.perform({ action: 'wake', hostId }, () => true), { ok: false, kind: 'vault_unavailable' });
  const macPlain = new DesktopHostWake({ profile, safeStorage: fakeSafeStorage(true, 'basic_text'), platform: 'darwin' });
  assert.deepEqual(await macPlain.perform({ action: 'load', hostId }, () => true), { configured: true, url: wakeUrl, hasToken: true });
});

test('DesktopHostWake uses an ephemeral memory-only Electron session when session is provided', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'host-wake-session-'));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const partitions = [];
  const fetched = [];
  const fakeSession = {
    fromPartition(name, opts) {
      partitions.push({ name, opts });
      return {
        fetch: async (url, init) => {
          fetched.push({ url, init });
          return new Response(null, { status: 204 });
        },
      };
    },
  };
  const bridge = new DesktopHostWake({ profile, safeStorage: fakeSafeStorage(true), session: fakeSession });
  await bridge.perform({ action: 'save', hostId, url: wakeUrl }, () => true);
  assert.deepEqual(await bridge.perform({ action: 'wake', hostId }, () => true), { ok: true, status: 204 });
  assert.equal(partitions.length, 1);
  assert.equal(partitions[0].name.startsWith('persist:'), false);
  assert.deepEqual(partitions[0].opts, { cache: false });
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].init.credentials, 'omit');
  assert.equal(fetched[0].init.redirect, 'manual');
});
