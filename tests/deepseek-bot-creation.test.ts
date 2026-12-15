import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { BotManager } from '../src/hub/bot-manager.js';
import { ModelCatalogCache } from '../src/hub/model-catalog-cache.js';
import { HubServer } from '../src/hub/server.js';
import { discoverDeepSeekModels } from '../src/runtime/deepseek-model-discovery.js';
vi.mock(import('../src/runtime/deepseek-model-discovery.js'), async importOriginal => ({ ...await importOriginal(), discoverDeepSeekModels: vi.fn() }));
it('validates creation against fresh exact models and efforts with no registration on failed catalog', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-create-'));
  const hub = await HubServer.start({ stateDir: root });
  const manager = new BotManager(hub.store, root, { entrypoint: path.resolve('tests/fixtures/managed-bot-worker.mjs'), env: { ...process.env, DSH_EXECUTABLE: process.execPath, DSH_HOME: root } }, () => hub.instanceUrl, async () => {});
  vi.spyOn(manager as any, 'launch').mockImplementation(() => {});
  const catalog = { status: 'ready' as const, defaultModel: 'a/org/model', models: [{ id: 'a/org/model', provider: 'a', modelId: 'org/model', label: 'Shared', efforts: ['', 'off', 'medium'] as ('off'|'medium'|'')[] }, { id: 'b/org/model', provider: 'b', modelId: 'org/model', label: 'Shared', efforts: [''] as ''[] }] };
  const discovery = vi.mocked(discoverDeepSeekModels); discovery.mockResolvedValue(catalog);
  const spec = { requestId: 'deepseek_create', name: 'Fixture', engine: 'deepseek' as const, model: 'b/org/model', effort: 'off' as const, workspace: root };
  try {
    await expect(manager.create('owner', spec)).rejects.toThrow('bot_effort_incompatible');
    await expect(manager.create('owner', { ...spec, model: 'missing', effort: '' })).rejects.toThrow('model_unavailable');
    await writeFile(path.join(root, '.credentials.yaml'), 'invalidated: true');
    discovery.mockResolvedValue({ ...catalog, status: 'unavailable' });
    await expect(manager.create('owner', { ...spec, model: 'a/org/model' })).rejects.toThrow('model_catalog_unavailable');
    expect(await hub.store.bots('owner')).toHaveLength(0);
    discovery.mockResolvedValue(catalog);
    const result = await manager.create('owner', { ...spec, model: 'a/org/model' });
    expect(JSON.parse(await readFile(path.join(root, 'bots', result.id, 'config.json'), 'utf8'))).toMatchObject({ model: 'a/org/model', effort: 'off', workspacePath: root });
    expect(discovery.mock.calls.some(([, cwd, fresh]) => cwd === root && fresh === true)).toBe(true);
    discovery.mockResolvedValue({ status: 'unavailable', models: [] });
    expect((await manager.create('owner', { ...spec, model: 'a/org/model' })).id).toBe(result.id);
  } finally { await manager.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});


it('reuses the picker result for recent concurrent creates and retries a failed read after expiry', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-create-cache-'));
  const hub = await HubServer.start({ stateDir: root });
  const manager = new BotManager(hub.store, root, { entrypoint: path.resolve('tests/fixtures/managed-bot-worker.mjs'), env: { ...process.env, DSH_EXECUTABLE: process.execPath, DSH_HOME: root } }, () => hub.instanceUrl, async () => {});
  vi.spyOn(manager as any, 'launch').mockImplementation(() => {});
  let now = 1_000_000;
  (manager as unknown as { catalogCache: ModelCatalogCache }).catalogCache = new ModelCatalogCache({}, undefined, () => now);
  const discovery = vi.mocked(discoverDeepSeekModels);
  discovery.mockClear();
  const ready = { status: 'ready' as const, defaultModel: 'fixture/model', models: [{ id: 'fixture/model', provider: 'fixture', modelId: 'model', label: 'Fixture', efforts: [''] as ''[] }] };
  const spec = { requestId: 'create_recent', name: 'Fixture', engine: 'deepseek' as const, model: 'fixture/model', effort: '' as const, workspace: root };
  try {
    discovery.mockResolvedValueOnce(ready).mockResolvedValue({ status: 'unavailable', models: ready.models });
    expect(await manager.engineCatalog('deepseek', root)).toMatchObject({ catalogStatus: 'ready' });
    const created = await Promise.all([manager.create('owner', spec), manager.create('owner', { ...spec, requestId: 'create_default', model: '' })]);
    expect(created).toHaveLength(2);
    expect(discovery).toHaveBeenCalledTimes(1);

    now += 120_001;
    const expired = { ...spec, requestId: 'create_expired' };
    await expect(manager.create('owner', expired)).rejects.toThrow('model_catalog_unavailable');
    expect(discovery).toHaveBeenCalledTimes(2);
    expect(await hub.store.bots('owner')).toHaveLength(2);

    discovery.mockResolvedValueOnce(ready);
    expect(await manager.create('owner', expired)).toMatchObject({ model: 'fixture/model' });
    expect(discovery).toHaveBeenCalledTimes(3);
    expect(discovery.mock.calls.map(([, , fresh]) => fresh)).toEqual([false, true, true]);
  } finally { await manager.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});


it('persists a Desktop choice and switches legacy Bots with a fenced revision without touching sessions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-source-settings-'));
  const web = path.join(root, 'web'), desktop = path.join(root, 'desktop');
  const profile = path.join(desktop, 'profiles', 'desktop');
  await mkdir(path.join(web, 'profiles', 'web'), { recursive: true });
  await mkdir(profile, { recursive: true });
  const manifest = path.join(profile, 'package.json');
  const desk = { dsh: { profile: { bundles: ['@deepseek-ai/dsh-web'] } } };
  await writeFile(manifest, JSON.stringify(desk));
  const hub = await HubServer.start({ stateDir: root });
  const env = { ...process.env, DSH_EXECUTABLE: process.execPath, DSH_HOME: web, TAROBOT_DSH_DESKTOP_HOME: desktop };
  const manager = new BotManager(hub.store, root, { entrypoint: path.resolve('tests/fixtures/managed-bot-worker.mjs'), env }, () => hub.instanceUrl, async () => {});
  const discovery = vi.mocked(discoverDeepSeekModels);
  discovery.mockClear().mockImplementation(async (_env, _cwd, _fresh, options) => {
    const provider = options?.source ?? 'web';
    return { status: 'ready', defaultModel: `${provider}/model`, models: [{ id: `${provider}/model`, provider, modelId: 'model', label: 'Fixture model', efforts: ['', 'off'] }] };
  });
  const spec = { requestId: 'legacy', name: 'Legacy', engine: 'deepseek' as const, model: 'web/model', effort: 'off' as const, workspace: root };
  try {
    expect(await manager.engineCatalog('deepseek', root)).toMatchObject({ catalogStatus: 'ready' });
    const legacy = await manager.create('owner', spec);
    expect(discovery).toHaveBeenCalledTimes(1);
    const legacyDir = path.join(root, 'bots', legacy.id);
    const stateFile = path.join(legacyDir, 'config.json'), session = path.join(legacyDir, 'session.json');
    await writeFile(session, 'fixture session');
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).not.toHaveProperty('deepseekConfigSource');
    const before = await manager.deepseekSource('owner', legacy.id);
    expect(before).toMatchObject({ source: 'web', available: true });
    const explicit = { ...spec, requestId: 'desktop', deepseekConfigSource: 'desktop' as const };
    await expect(manager.create('owner', explicit)).rejects.toThrow('model_unavailable');
    expect(discovery).toHaveBeenCalledTimes(2);
    const newBot = await manager.create('owner', { ...explicit, model: 'desktop/model' });
    expect(discovery).toHaveBeenCalledTimes(2);
    expect(await manager.deepseekSource('owner', newBot.id)).toMatchObject({ source: 'desktop', available: true });
    await rm(manifest);
    await expect(manager.create('owner', { ...explicit, requestId: 'desktop_missing', model: 'desktop/model' })).rejects.toThrow('deepseek_desktop_source_unavailable');
    expect(discovery).toHaveBeenCalledTimes(2);
    await expect(manager.deepseekSource('owner', legacy.id, { source: 'desktop', revision: before.revision })).rejects.toThrow('deepseek_desktop_source_unavailable');
    expect(await manager.deepseekSource('owner', legacy.id)).toEqual(before);
    expect(await manager.deepseekSource('owner', newBot.id)).toMatchObject({ source: 'desktop', available: false });
    await writeFile(manifest, JSON.stringify(desk));
    const switched = await manager.deepseekSource('owner', legacy.id, { source: 'desktop', revision: before.revision });
    expect(switched).toMatchObject({ source: 'desktop', available: true });
    const config = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(config).toMatchObject({ deepseekConfigSource: 'desktop', workspacePath: root });
    expect(config).not.toHaveProperty('model');
    expect(config).not.toHaveProperty('effort');
    await expect(manager.deepseekSource('owner', legacy.id, { source: 'web', revision: before.revision })).rejects.toThrow('deepseek_source_conflict');
    const legacyPid = manager.childPids().get(legacy.id);
    const secondPid = manager.childPids().get(newBot.id);
    expect(legacyPid).toBeDefined(); expect(secondPid).toBeDefined();
    expect(await manager.restart(legacy.id)).toMatchObject({ ok: true });
    await expect.poll(() => manager.childPids().get(legacy.id)).not.toBe(legacyPid);
    await expect.poll(async () => (await hub.store.bots('owner')).find(bot => bot.id === legacy.id))
      .toMatchObject({ online: 1, model: '' });
    expect(manager.childPids().get(newBot.id)).toBe(secondPid);
    await manager.restore();
    expect(await manager.deepseekSource('owner', legacy.id)).toEqual(switched);
    expect(await readFile(session, 'utf8')).toBe('fixture session');
    expect((await manager.create('owner', spec)).id).toBe(legacy.id);
    expect(await manager.deepseekSource('owner', legacy.id)).toEqual(switched);
    expect(await manager.deepseekSource('owner', legacy.id, { source: 'web', revision: switched.revision })).toMatchObject({ source: 'web', available: true });
    expect(await manager.deepseekSource('owner', newBot.id)).toMatchObject({ source: 'desktop' });
  } finally { await manager.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});

it('keeps the mutation queue available during a cold DeepSeek read and creates one Bot for duplicate requests', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-create-queue-'));
  const hub = await HubServer.start({ stateDir: root });
  const manager = new BotManager(hub.store, root, { entrypoint: path.resolve('tests/fixtures/managed-bot-worker.mjs'), env: { ...process.env, CODEX_EXECUTABLE: process.execPath, DSH_EXECUTABLE: process.execPath, DSH_HOME: root } }, () => hub.instanceUrl, async () => {});
  vi.spyOn(manager as any, 'launch').mockImplementation(() => {});
  const catalog = { status: 'ready' as const, defaultModel: 'fixture/model', models: [{ id: 'fixture/model', provider: 'fixture', modelId: 'model', label: 'Fixture', efforts: [''] as ''[] }] };
  const probe = Promise.withResolvers<typeof catalog>();
  const readStarted = Promise.withResolvers<void>();
  const discovery = vi.mocked(discoverDeepSeekModels);
  discovery.mockReset().mockImplementation(() => { readStarted.resolve(); return probe.promise; });
  const ordinary = { requestId: 'ordinary', name: 'Ordinary', engine: 'codex' as const, model: '', effort: '' as const };
  const deepseek = { ...ordinary, requestId: 'deepseek_cold', engine: 'deepseek' as const, model: 'fixture/model' };
  try {
    const original = await manager.create('owner', ordinary);
    const pending = manager.create('owner', deepseek);
    await readStarted.promise;
    const duplicate = manager.create('owner', deepseek);
    const other = manager.create('owner', { ...ordinary, requestId: 'ordinary_next' });
    const removal = manager.delete('owner', original.id, original.name);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const progressed = await Promise.race([
      Promise.all([other, removal]).then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
    ]);
    clearTimeout(timer);
    probe.resolve(catalog);
    const [first, second] = await Promise.all([pending, duplicate, other, removal]);
    expect(progressed).toBe(true);
    expect(second.id).toBe(first.id);
    expect(discovery).toHaveBeenCalledTimes(1);
    await expect(manager.create('owner', { ...deepseek, name: 'Conflicting' })).rejects.toThrow('idempotency_conflict');
    expect((await hub.store.bots('owner')).filter(bot => bot.engine === 'deepseek')).toHaveLength(1);
  } finally {
    probe.resolve(catalog);
    await manager.close(); await hub.close(); await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['device revocation', 'device_revoked'],
  ['configuration change', 'model_catalog_unavailable'],
  ['request tombstone', 'bot_deleted'],
  ['host drain', 'hub_draining'],
  ['host shutdown', 'hub_draining'],
])('fences cold DeepSeek creation after %s', async (interruption, errorCode) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-create-fence-'));
  const settings = path.join(root, 'settings.yaml');
  await writeFile(settings, 'model: original');
  const hub = await HubServer.start({ stateDir: root });
  const manager = new BotManager(hub.store, root, { entrypoint: path.resolve('tests/fixtures/managed-bot-worker.mjs'), env: { ...process.env, CODEX_EXECUTABLE: process.execPath, DSH_EXECUTABLE: process.execPath, DSH_HOME: root } }, () => hub.instanceUrl, async () => {});
  vi.spyOn(manager as any, 'launch').mockImplementation(() => {});
  const catalog = { status: 'ready' as const, defaultModel: 'fixture/model', models: [{ id: 'fixture/model', provider: 'fixture', modelId: 'model', label: 'Fixture', efforts: [''] as ''[] }] };
  const probe = Promise.withResolvers<typeof catalog>();
  const readStarted = Promise.withResolvers<void>();
  const discovery = vi.mocked(discoverDeepSeekModels);
  discovery.mockReset().mockImplementation(() => { readStarted.resolve(); return probe.promise; });
  const spec = { requestId: 'deepseek_cold', name: 'Fixture', engine: 'deepseek' as const, model: 'fixture/model', effort: '' as const };
  let started = false, revoked = false;
  try {
    const pending = manager.create('owner', spec, async () => {
      if (revoked) throw new Error('device_revoked');
      if (started && interruption === 'configuration change') await writeFile(settings, 'model: replacement');
    });
    const check = expect(pending).rejects.toThrow(errorCode);
    await readStarted.promise;
    started = true;
    if (interruption === 'device revocation') revoked = true;
    if (interruption === 'request tombstone') {
      const winner = await manager.create('owner', { ...spec, engine: 'codex', model: '' });
      await manager.delete('owner', winner.id, winner.name);
    }
    if (interruption === 'host drain') await manager.drain();
    if (interruption === 'host shutdown') await manager.close();
    if (interruption === 'host drain' || interruption === 'host shutdown') await check;
    probe.resolve(catalog);
    await check;
    expect(await hub.store.bots('owner')).toHaveLength(0);
  } finally {
    probe.resolve(catalog);
    await manager.close(); await hub.close(); await rm(root, { recursive: true, force: true });
  }
});

it('applies interactive DeepSeek timing only when the caller opts in', async () => {
  const { readModelCatalogAnswer } = await import('../src/runtime/model-catalog.js');
  const native = await import('../src/runtime/deepseek-model-discovery.js');
  const timing = vi.spyOn(native, 'deepSeekInteractiveCatalogTiming').mockReturnValue({
    preparationDeadlineMs: 60_000, refreshDeadlineMs: 30_000, deadlineMs: 30_000,
  });
  const discovery = vi.mocked(discoverDeepSeekModels);
  discovery.mockReset().mockResolvedValue({ status: 'unavailable', models: [] });
  try {
    await readModelCatalogAnswer('deepseek', {}, undefined, false, { reread: true });
    expect(timing).not.toHaveBeenCalled();
    expect(discovery.mock.calls[0]?.[3]).not.toHaveProperty('preparationDeadlineMs');

    await readModelCatalogAnswer('deepseek', {}, undefined, false, { reread: true, interactiveDeepSeek: true });
    expect(timing).toHaveBeenCalledTimes(1);
    expect(discovery.mock.calls[1]?.[3]).toMatchObject({ preparationDeadlineMs: 60_000, deadlineMs: 30_000, refreshDeadlineMs: 30_000 });
  } finally { timing.mockRestore(); }
});
