import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KimiQuotaChildLike } from "../src/codex/kimi-account-quota.js";
import { KimiAcpAdapter } from "../src/codex/kimi-acp-adapter.js";
import { gatewayEngineQuota } from "../src/gateway/engine-quota.js";
import { hubEngineQuotas } from "../src/hub/engine-quota.js";
import type { HubConnection } from "../client/src/connection.js";
import {
  applyHostQuotaScope,
  clearStoredQuotaHost,
  ingestQuotaDirectory,
  projectQuotaDirectory,
  readStoredQuota,
  resetQuotaStoreForTests,
} from "../client/src/quota-store.js";
import { quotaView, SAVED_QUOTA_KEY } from "../client/src/usage-readings.js";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.map.set(key, value); }
  removeItem(key: string): void { this.map.delete(key); }
  clear(): void { this.map.clear(); }
}

class MockKimiWebChild extends EventEmitter implements KimiQuotaChildLike {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { end: () => undefined, on: () => undefined };
  closed = false;
  kill() {
    if (!this.closed) {
      queueMicrotask(() => {
        if (this.closed) return;
        this.closed = true;
        this.emit("close", 0, "SIGTERM");
      });
    }
  }
  emitReady(origin = "http://127.0.0.1:59123", token = "synthetic-ephemeral-token") {
    queueMicrotask(() => {
      this.stdout.emit("data", JSON.stringify({ origin, token }) + "\n");
    });
  }
}

function makeConnection(hubPublicKey: string): HubConnection {
  return { identity: { hubPublicKey } } as unknown as HubConnection;
}

describe("Kimi quota saved snapshot persistence across App restart and Host restart (#329)", () => {
  const roots: string[] = [];
  const disposals: Array<() => unknown> = [];
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    resetQuotaStoreForTests();
  });

  afterEach(async () => {
    for (const dispose of disposals.splice(0)) await dispose();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
    resetQuotaStoreForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function setupKimiBot(options: {
    botId: string;
    botName: string;
    root?: string;
    usagePayload?: unknown;
    fetchError?: boolean;
  }) {
    const root = options.root ?? await mkdtemp(path.join(os.tmpdir(), "kimi-quota-persist-"));
    if (!options.root) roots.push(root);
    const home = path.join(root, "home");
    const kimiHome = path.join(home, ".kimi-code");
    const credDir = path.join(kimiHome, "credentials");
    const botStateDir = path.join(root, `bot-${options.botId}`);
    const configPath = path.join(botStateDir, "config.json");
    await mkdir(credDir, { recursive: true });
    await mkdir(botStateDir, { recursive: true });
    await writeFile(path.join(kimiHome, "config.toml"), 'default_model = "kimi-for-coding"\n');
    // Non-secret synthetic marker file; Kimi quota scope inspects filesystem metadata only.
    await writeFile(path.join(credDir, "kimi-code.json"), '{"account":"synthetic-a"}\n');
    await writeFile(configPath, JSON.stringify({ engine: "kimi", model: "kimi-for-coding", effort: "high", locale: "zh" }));

    const env: NodeJS.ProcessEnv = { HOME: home, KIMI_CODE_HOME: kimiHome, PATH: process.env.PATH };
    let spawns = 0;

    const startHostSide = (overrides?: { usagePayload?: unknown; fetchError?: boolean }) => {
      const connKey = {};
      const spawnFn = vi.fn(() => {
        spawns++;
        const child = new MockKimiWebChild();
        child.emitReady();
        return child;
      });
      const fetchFn = vi.fn(async () => {
        if (overrides?.fetchError ?? options.fetchError) {
          return new Response(JSON.stringify({ data: { kind: "error", status: 504, message: "request timed out" } }), { status: 200 });
        }
        return new Response(JSON.stringify(overrides?.usagePayload ?? options.usagePayload), { status: 200 });
      }) as unknown as typeof fetch;

      const adapter = new KimiAcpAdapter("kimi", {
        childEnv: env,
        spawnFn: spawnFn as any,
        configPath,
        workspacePath: botStateDir,
        quotaFetchFn: fetchFn,
        idleSweepIntervalMs: 0,
        hookRelayEnabled: false,
      });
      disposals.push(() => adapter.destroy());
      const gw = gatewayEngineQuota({
        botId: options.botId,
        engine: "kimi",
        read: (opts) => adapter.getAccountQuota(opts),
      });
      const hub = hubEngineQuotas({
        bots: async () => [{ id: options.botId, name: options.botName, engine: "kimi" }],
        connection: (id) => id === options.botId ? { key: connKey, supported: true, ready: true } : undefined,
        call: async (_id, request) => gw(request),
        validate: async () => undefined,
      });
      return { adapter, gw, hub, spawnFn, fetchFn };
    };

    return { root, home, kimiHome, credDir, botStateDir, configPath, env, getSpawns: () => spawns, startHostSide };
  }

  it("restores Kimi saved snapshot separately across App restart and Host restart with original observedAt, zero model turns, and preserves valid old reading on failed refresh", async () => {
    const t0 = Date.parse("2026-12-01T10:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(t0);

    const payload = {
      code: 0,
      msg: "success",
      data: {
        kind: "ok",
        quota: {
          usages: {
            limit5h: { usedRatio: 0.25, resetAt: "2026-12-01T15:00:00Z" },
            limit7d: { usedRatio: 0.4, resetAt: "2026-12-07T10:00:00Z" },
          },
          extraUsage: { balanceCents: 3200, currency: "CNY" },
        },
      },
    };
    const fixture = await setupKimiBot({ botId: "kimi_a", botName: "Kimi", usagePayload: payload });
    const host1 = fixture.startHostSide();
    const conn1 = makeConnection("hub-key-host-1");

    // 1. Initial cache-only read -> not_loaded, then explicit refresh -> valid ready snapshot.
    const initial = await host1.hub.scope("kimi_a", false, undefined, { includeCurrencyBalances: true });
    expect(initial.state).toBe("unknown");
    expect(initial.reason).toBe("not_loaded");
    expect(host1.spawnFn).not.toHaveBeenCalled();

    const refreshed = await host1.hub.scope("kimi_a", true, initial.revision, { includeCurrencyBalances: true });
    expect(refreshed.state).toBe("ready");
    expect(refreshed.observedAt).toBe(new Date(t0).toISOString());
    expect(host1.spawnFn).toHaveBeenCalledTimes(1);

    // Client persists the accepted reading in device-local storage.
    applyHostQuotaScope(conn1, "kimi_a", refreshed, t0);
    const savedRaw = storage.getItem(SAVED_QUOTA_KEY);
    expect(savedRaw).toBeTruthy();
    expect(JSON.parse(savedRaw!)["hub-key-host-1"].kimi_a.observedAt).toBe(new Date(t0).toISOString());
    const keyStat = await stat(path.join(fixture.botStateDir, "quota-scope.key"));
    expect(keyStat.mode & 0o777).toBe(0o600);

    // Both conversation battery and Settings → Model quotas show the reading (60% left = min(75%, 60%)).
    const battery1 = quotaView(readStoredQuota(conn1, "kimi_a", t0)!.scope, "kimi-for-coding", t0);
    expect(battery1).toMatchObject({ left: 60, stale: false, observedAt: new Date(t0).toISOString() });

    // --- CASE A: APP RESTART (Host stays running; zero model turns, zero kimi web spawns) ---
    const tAppRestart = t0 + 5 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(tAppRestart);
    resetQuotaStoreForTests();
    const connAfterAppRestart = makeConnection("hub-key-host-1");

    // Immediate cold-start restore from device-local storage before any Host reply arrives: marked stale/old with original observedAt.
    const immediate = readStoredQuota(connAfterAppRestart, "kimi_a", tAppRestart);
    expect(immediate?.fromCache).toBe(true);
    expect(immediate?.scope.observedAt).toBe(new Date(t0).toISOString());
    expect(quotaView(immediate!.scope, "kimi-for-coding", tAppRestart, { fromCache: immediate!.fromCache })).toMatchObject({
      left: 60,
      stale: true,
      fromCache: true,
      observedAt: new Date(t0).toISOString(),
    });

    // Live Host cache-only directory reply matches same revision -> keeps exact original observedAt without spawning kimi web.
    const dirAfterAppRestart = await host1.hub.directory({ includeCurrencyBalances: true });
    const projectedApp = ingestQuotaDirectory(connAfterAppRestart, dirAfterAppRestart, tAppRestart);
    expect(projectedApp.directory.scopes[0]!.observedAt).toBe(new Date(t0).toISOString());
    expect(host1.spawnFn).toHaveBeenCalledTimes(1);

    // --- CASE B: HOST RESTART (new KimiAcpAdapter + AdapterQuotaCache + Hub, credentials untouched) ---
    await host1.adapter.destroy();
    // Even if unrelated Bot config fields (model/effort) changed before restart, same Kimi account keeps its saved snapshot.
    await writeFile(fixture.configPath, JSON.stringify({ engine: "kimi", model: "kimi-k2", effort: "low", locale: "en" }));

    const tHostRestart = t0 + 10 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(tHostRestart);
    const host2 = fixture.startHostSide({ fetchError: true });
    resetQuotaStoreForTests();
    const connAfterHostRestart = makeConnection("hub-key-host-1");

    // Restarted Host has empty in-memory cache -> returns not_loaded with the SAME persistent revision.
    const dirAfterHostRestart = await host2.hub.directory({ includeCurrencyBalances: true });
    expect(dirAfterHostRestart.scopes[0]!.reason).toBe("not_loaded");
    expect(dirAfterHostRestart.scopes[0]!.revision).toBe(refreshed.revision);
    expect(host2.spawnFn).not.toHaveBeenCalled();

    // Ingesting the restarted Host's cache-only reply MUST ADOPT (not drop!) the saved snapshot from localStorage.
    const projectedHost = ingestQuotaDirectory(connAfterHostRestart, dirAfterHostRestart, tHostRestart);
    expect(projectedHost.cachedScopeIds.has("kimi_a")).toBe(true);
    expect(projectedHost.directory.scopes[0]).toMatchObject({
      state: "stale",
      observedAt: new Date(t0).toISOString(),
    });
    const storedAfterHostRestart = readStoredQuota(connAfterHostRestart, "kimi_a", tHostRestart);
    expect(storedAfterHostRestart).toBeDefined();
    expect(storedAfterHostRestart!.fromCache).toBe(true);
    expect(storedAfterHostRestart!.scope.observedAt).toBe(new Date(t0).toISOString());
    expect(quotaView(storedAfterHostRestart!.scope, "kimi-k2", tHostRestart, { fromCache: true })).toMatchObject({
      left: 60,
      stale: true,
      fromCache: true,
      observedAt: new Date(t0).toISOString(),
    });
    // localStorage entry is STILL intact after Host restart!
    expect(JSON.parse(storage.getItem(SAVED_QUOTA_KEY)!)["hub-key-host-1"].kimi_a.observedAt).toBe(new Date(t0).toISOString());

    // --- CASE C: FAILED REFRESH PRESERVES VALID OLD READING ---
    const failedRefresh = await host2.hub.scope("kimi_a", true, dirAfterHostRestart.scopes[0]!.revision, { includeCurrencyBalances: true });
    expect(failedRefresh.reason).toBe("timeout");
    applyHostQuotaScope(connAfterHostRestart, "kimi_a", failedRefresh, tHostRestart + 5_000);
    const afterFailure = readStoredQuota(connAfterHostRestart, "kimi_a", tHostRestart + 5_000);
    expect(afterFailure?.scope.observedAt).toBe(new Date(t0).toISOString());
    expect(quotaView(afterFailure!.scope, "kimi-k2", tHostRestart + 5_000, { fromCache: afterFailure!.fromCache })).toMatchObject({
      left: 60,
      stale: true,
      observedAt: new Date(t0).toISOString(),
    });
  });

  it("clears saved Kimi snapshot on account switch, logout, or owner revocation, and isolates same-name Bots and Hosts", async () => {
    const t0 = Date.parse("2026-12-01T10:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(t0);

    const payload = {
      data: {
        kind: "ok",
        quota: {
          usages: { limit5h: { usedRatio: 0.2, resetAt: "2026-12-01T15:00:00Z" } },
        },
      },
    };
    const bot1 = await setupKimiBot({ botId: "bot_1", botName: "Same Name Kimi", usagePayload: payload });
    const bot2 = await setupKimiBot({ botId: "bot_2", botName: "Same Name Kimi", root: bot1.root, usagePayload: payload });
    const hostA_bot1 = bot1.startHostSide();
    const hostA_bot2 = bot2.startHostSide();
    const connHostA = makeConnection("hub-key-same-name-A");
    const connHostB = makeConnection("hub-key-same-name-B");

    // Persist valid readings for bot_1 & bot_2 on Host A, plus bot_1 on Host B (same botId & same display name).
    const r1 = await hostA_bot1.hub.scope("bot_1", true, (await hostA_bot1.hub.scope("bot_1", false)).revision);
    const r2 = await hostA_bot2.hub.scope("bot_2", true, (await hostA_bot2.hub.scope("bot_2", false)).revision);
    expect(r1.revision).not.toBe(r2.revision);
    applyHostQuotaScope(connHostA, "bot_1", r1, t0);
    applyHostQuotaScope(connHostA, "bot_2", r2, t0);
    applyHostQuotaScope(connHostB, "bot_1", r1, t0);

    // 1. Account switch on bot_1 (credential file changed) clears ONLY bot_1 on Host A after restart, leaving bot_2 & Host B intact.
    await hostA_bot1.adapter.destroy();
    await writeFile(path.join(bot1.credDir, "kimi-code.json"), '{"account":"synthetic-switched-b","extra":1}\n');
    const hostA_bot1_switched = bot1.startHostSide();
    const afterSwitchScope = await hostA_bot1_switched.hub.scope("bot_1", false);
    expect(afterSwitchScope.revision).not.toBe(r1.revision);
    applyHostQuotaScope(connHostA, "bot_1", afterSwitchScope, t0 + 10_000);
    expect(readStoredQuota(connHostA, "bot_1", t0 + 10_000)).toBeUndefined();
    expect(readStoredQuota(connHostA, "bot_2", t0 + 10_000)?.scope.observedAt).toBe(new Date(t0).toISOString());
    expect(readStoredQuota(connHostB, "bot_1", t0 + 10_000)?.scope.observedAt).toBe(new Date(t0).toISOString());

    // 2. Logout (`login_required`) clears bot_2 on Host A immediately without affecting Host B.
    const logoutScope = { ...r2, state: "login_required" as const, reason: "login_required" as const, observedAt: undefined, pools: [] };
    applyHostQuotaScope(connHostA, "bot_2", logoutScope, t0 + 20_000);
    expect(readStoredQuota(connHostA, "bot_2", t0 + 20_000)).toBeUndefined();
    expect(readStoredQuota(connHostB, "bot_1", t0 + 20_000)?.scope.observedAt).toBe(new Date(t0).toISOString());

    // 3. Owner revocation clears Host B from both memory and device-local storage.
    clearStoredQuotaHost(connHostB);
    expect(readStoredQuota(connHostB, "bot_1", t0 + 30_000)).toBeUndefined();
    expect(JSON.parse(storage.getItem(SAVED_QUOTA_KEY) ?? "{}")["hub-key-same-name-B"]).toBeUndefined();
  });

  it("persists and restores balance-only Kimi ready readings across Host restart", async () => {
    const t0 = Date.parse("2026-12-01T10:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(t0);

    const balanceOnlyPayload = {
      data: {
        kind: "ok",
        quota: {
          usages: {},
          extraUsage: { balanceCents: 1850, currency: "CNY" },
        },
      },
    };
    const fixture = await setupKimiBot({ botId: "kimi_bal", botName: "Kimi TopUp", usagePayload: balanceOnlyPayload });
    const host1 = fixture.startHostSide();
    const conn1 = makeConnection("hub-key-bal");

    const init = await host1.hub.scope("kimi_bal", false, undefined, { includeCurrencyBalances: true });
    const ready = await host1.hub.scope("kimi_bal", true, init.revision, { includeCurrencyBalances: true });
    expect(ready.state).toBe("ready");
    expect(ready.pools[0]?.windows).toEqual([]);
    expect(ready.pools[0]?.balances).toHaveLength(1);

    applyHostQuotaScope(conn1, "kimi_bal", ready, t0);
    expect(JSON.parse(storage.getItem(SAVED_QUOTA_KEY)!)["hub-key-bal"].kimi_bal.pools[0].balances[0].amount).toBe("18.50");

    // Host restart + App restart restores balance-only snapshot as stale with original observedAt.
    await host1.adapter.destroy();
    const host2 = fixture.startHostSide();
    resetQuotaStoreForTests();
    const conn2 = makeConnection("hub-key-bal");
    const dir2 = await host2.hub.directory({ includeCurrencyBalances: true });
    const projected = ingestQuotaDirectory(conn2, dir2, t0 + 120_000);
    expect(projected.cachedScopeIds.has("kimi_bal")).toBe(true);
    expect(projected.directory.scopes[0]?.observedAt).toBe(new Date(t0).toISOString());
    expect(projected.directory.scopes[0]?.pools[0]?.balances[0]?.amount).toBe("18.50");
    expect(projectQuotaDirectory(conn2, dir2, t0 + 120_000).directory.scopes[0]?.state).toBe("stale");
  });

  it("repairs a corrupt 0-byte quota-scope.key atomically once and keeps saved snapshots across consecutive Host restarts", async () => {
    const t0 = Date.parse("2026-12-01T10:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(t0);

    const payload = {
      data: {
        kind: "ok",
        quota: {
          usages: { limit5h: { usedRatio: 0.15, resetAt: "2026-12-01T15:00:00Z" } },
          extraUsage: { balanceCents: 2400, currency: "CNY" },
        },
      },
    };
    const fixture = await setupKimiBot({ botId: "kimi_corrupt", botName: "Kimi Corrupt Key", usagePayload: payload });
    const keyPath = path.join(fixture.botStateDir, "quota-scope.key");
    // Pre-seed a 0-byte corrupt key file (e.g. from an interrupted write).
    await writeFile(keyPath, "");

    const host1 = fixture.startHostSide();
    const conn1 = makeConnection("hub-key-corrupt");
    const init1 = await host1.hub.scope("kimi_corrupt", false, undefined, { includeCurrencyBalances: true });
    const ready1 = await host1.hub.scope("kimi_corrupt", true, init1.revision, { includeCurrencyBalances: true });
    expect(ready1.state).toBe("ready");
    applyHostQuotaScope(conn1, "kimi_corrupt", ready1, t0);

    // Key file must now be a valid 64-char hex key with 0600 permissions.
    const repairedKey = (await readFile(keyPath, "utf8")).trim();
    expect(repairedKey).toMatch(/^[0-9a-f]{64}$/i);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);

    // Consecutive Host restart #1 keeps exact same revision and saved snapshot.
    await host1.adapter.destroy();
    const host2 = fixture.startHostSide({ fetchError: true });
    resetQuotaStoreForTests();
    const conn2 = makeConnection("hub-key-corrupt");
    const dir2 = await host2.hub.directory({ includeCurrencyBalances: true });
    expect(dir2.scopes[0]?.reason).toBe("not_loaded");
    expect(dir2.scopes[0]?.revision).toBe(ready1.revision);
    const projected2 = ingestQuotaDirectory(conn2, dir2, t0 + 60_000);
    expect(projected2.cachedScopeIds.has("kimi_corrupt")).toBe(true);
    expect(projected2.directory.scopes[0]?.observedAt).toBe(new Date(t0).toISOString());
    expect(JSON.parse(storage.getItem(SAVED_QUOTA_KEY)!)["hub-key-corrupt"].kimi_corrupt.observedAt).toBe(new Date(t0).toISOString());

    // Consecutive Host restart #2 still retains the exact same key, revision, and saved snapshot.
    await host2.adapter.destroy();
    const host3 = fixture.startHostSide({ fetchError: true });
    resetQuotaStoreForTests();
    const conn3 = makeConnection("hub-key-corrupt");
    const dir3 = await host3.hub.directory({ includeCurrencyBalances: true });
    expect(dir3.scopes[0]?.revision).toBe(ready1.revision);
    const projected3 = ingestQuotaDirectory(conn3, dir3, t0 + 120_000);
    expect(projected3.cachedScopeIds.has("kimi_corrupt")).toBe(true);
    expect(projected3.directory.scopes[0]?.observedAt).toBe(new Date(t0).toISOString());
    expect((await readFile(keyPath, "utf8")).trim()).toBe(repairedKey);
  });

  it("refuses symlinks at quota-scope.key and fails closed as scope_unverifiable instead of silently using an ephemeral key", async () => {
    const t0 = Date.parse("2026-12-01T10:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(t0);

    const fixture = await setupKimiBot({
      botId: "kimi_symlink",
      botName: "Kimi Symlink Key",
      usagePayload: { data: { kind: "ok", quota: { usages: { limit5h: { usedRatio: 0.1 } } } } },
    });
    const decoy = path.join(fixture.root, "decoy-target.txt");
    await writeFile(decoy, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n");
    const keyPath = path.join(fixture.botStateDir, "quota-scope.key");
    await symlink(decoy, keyPath);

    const host = fixture.startHostSide();
    const init = await host.hub.scope("kimi_symlink", false);
    expect(init.state).toBe("unknown");
    expect(init.reason).toBe("scope_unverifiable");
    const res = await host.hub.scope("kimi_symlink", true, init.revision);
    expect(res.state).toBe("unknown");
    expect(res.reason).toBe("scope_unverifiable");
    expect(host.spawnFn).not.toHaveBeenCalled();
    // Target file untouched.
    expect(await readFile(decoy, "utf8")).toBe("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n");
  });
});
