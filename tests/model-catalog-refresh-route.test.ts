import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { initializeHost } from "../src/host-cli/setup.js";
import { HubServer } from "../src/hub/server.js";
import { startHubControl } from "../src/hub/service.js";
import { LocalHostClient } from "../src/host-cli/client.js";
import { HostManagement } from "../src/host-cli/management.js";
import { DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS } from "../src/client-protocol/deepseek-catalog-timing.js";
import { ModelCatalogCache } from "../src/hub/model-catalog-cache.js";
import type { BotCatalog } from "../src/client-protocol/bots.js";
import type { ModelCatalogRead } from "../src/runtime/model-catalog.js";

/**
 * "Refresh models" in New Bot must be a real read even inside the short
 * window in which an unanswered read is otherwise served again; opening the
 * dialog or looking again must not start the engine each time.
 */

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it("reads DeepSeek's models again when the owner asks, and only then", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalog-refresh-")); roots.push(root);
  const dsh = path.join(root, "dsh"); await writeFile(dsh, "a fixture, never executed"); await chmod(dsh, 0o700);
  await initializeHost(root, "Catalog refresh fixture");
  const env = { HOME: root, USERPROFILE: root, PATH: "/usr/bin:/bin", DSH_EXECUTABLE: dsh, TAROBOT_MODEL_DISCOVERY: "0" };
  const hub = await HubServer.start({ stateDir: root, managedBots: { entrypoint: path.resolve("dist/src/index.js"), env } });
  const reads: Array<{ engine: string; fresh: boolean; interactive?: boolean }> = [];
  let unanswered: ModelCatalogRead = { choices: [{ id: "", efforts: [""] }], answered: false, status: "unavailable", failureReason: "timeout" };
  const cache = new ModelCatalogCache({}, async (engine, _env, _cwd, fresh, options) => {
    reads.push({ engine, fresh, interactive: options.interactiveDeepSeek });
    return engine === "deepseek" ? unanswered : { choices: [{ id: "", efforts: [""] }], answered: true };
  });
  (hub as unknown as { botManager: { catalogCache?: ModelCatalogCache } }).botManager.catalogCache = cache;
  const close = await startHubControl(root, { running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey }, () => {}, { enrollController: value => hub.enrollLocalController(value) });
  const client = await LocalHostClient.connect(root, { enroll: true });
  const deepseekReads = () => reads.filter(read => read.engine === "deepseek");
  const exchange = vi.spyOn(client as unknown as { exchange: (...args: unknown[]) => Promise<unknown> }, "exchange");
  const management = new HostManagement(client);
  try {
    const deferred = await client.request<BotCatalog>("/api/bots/catalog?includePi=1&deferDeepseek=1&includeCatalogFailureReason=1");
    expect(deferred.engines.find(engine => engine.id === "deepseek")).toMatchObject({ available: true, catalogDeferred: true });
    expect(deepseekReads()).toHaveLength(0);
    const legacy = await client.request<BotCatalog>("/api/bots/catalog?includePi=1");
    const legacyDeepseek = legacy.engines.find(engine => engine.id === "deepseek");
    expect(legacyDeepseek).toMatchObject({ available: true, catalogStatus: "unavailable" });
    expect(legacyDeepseek).not.toHaveProperty("catalogFailureReason");
    expect(legacyDeepseek).not.toHaveProperty("catalogDeferred");
    expect(deepseekReads()).toHaveLength(1);
    expect(deepseekReads()[0]?.interactive).toBeUndefined();
    // A passive second look is served from cache. A picker can upgrade a short timeout.
    await client.request("/api/bots/catalog?includePi=1");
    expect(deepseekReads()).toHaveLength(1);
    expect(exchange.mock.lastCall?.[4]).toBe(30_000);
    const modern = await client.request<BotCatalog>("/api/bots/catalog?includePi=1&includeCatalogFailureReason=1");
    expect(modern.engines.find(engine => engine.id === "deepseek")).toMatchObject({ catalogStatus: "unavailable", catalogFailureReason: "timeout" });
    expect(deepseekReads()).toHaveLength(2);
    expect(deepseekReads()[1]?.interactive).toBe(true);
    // The owner's reread starts a new read of that engine only.
    const before = reads.length;
    await client.request("/api/bots/catalog?includePi=1&refresh=deepseek");
    expect(deepseekReads()).toHaveLength(3);
    expect(deepseekReads()[2]).toMatchObject({ fresh: true, interactive: undefined });
    // Kimi reads one local file on every look and starts nothing; no other CLI is started again.
    expect(reads.slice(before).map(read => read.engine).filter(engine => engine !== "kimi")).toEqual(["deepseek"]);
    await client.request("/api/bots/catalog?includePi=1&refresh=deepseek&includeCatalogFailureReason=1");
    expect(deepseekReads()[3]).toMatchObject({ fresh: true, interactive: true });
    await expect(client.request("/api/bots/catalog?includePi=1&refresh=nonsense")).rejects.toThrow();
    const input = { requestId: "deepseek_create", name: "Fixture", engine: "deepseek", model: "", effort: "", workspace: "" } as const;
    await expect(client.request("/api/bots", "POST", input)).rejects.toThrow(/^model_catalog_unavailable$/);
    await expect(client.request("/api/bots?includeCatalogFailureReason=1", "POST", input)).rejects.toThrow(/^model_catalog_timeout$/);
    expect(deepseekReads().slice(-2).map(read => read.interactive)).toEqual([undefined, true]);
    await expect(management.createBot(input)).rejects.toThrow(/^model_catalog_unavailable$/);
    expect(deepseekReads().at(-1)?.interactive).toBe(true);
    expect(exchange.mock.lastCall?.[4]).toBe(DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS);
    await management.catalog(undefined, "web");
    expect(exchange.mock.lastCall?.[0]).toContain("interactiveDeepseek=1");
    expect(exchange.mock.lastCall?.[4]).toBe(DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS);
    expect(reads.filter(read => read.engine !== "deepseek").every(read => read.interactive === undefined)).toBe(true);
    unanswered = { ...unanswered, failureReason: "provider_failure" };
    await expect(client.request("/api/bots?includeCatalogFailureReason=1", "POST", input)).rejects.toThrow(/^model_catalog_provider_failure$/);
  } finally { client.close(); await close(); await hub.close(); }
});
