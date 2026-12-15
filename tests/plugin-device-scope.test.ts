import { describe, expect, it } from "vitest";
import {
  DEVICE_PLUGIN_SCOPE,
  OFFICIAL_PLUGIN_CATALOG,
  PLUGIN_STORE_KEY,
  PluginRegistry,
  getPluginRegistry,
  pluginScopeId,
  type PluginBundleStore,
  type PluginStorageAdapter,
} from "../client/src/plugin-registry.js";
import { pluginStorageBucketKey } from "../client/src/plugin-sandbox-runtime.js";

function memoryStorage(): PluginStorageAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
    keys: () => [...data.keys()],
  };
}

function memoryBundleStore(): PluginBundleStore & { bundles: Map<string, string>; kvData: Map<string, string> } {
  const bundles = new Map<string, string>();
  const kvData = new Map<string, string>();
  const kvKey = (scopeId: string, pluginId: string, key: string) => `${scopeId}\0${pluginId}\0${key}`;
  return {
    bundles,
    kvData,
    async getBundle(scopeId, pluginId, hash) {
      const key = `${scopeId}\0${pluginId}`;
      return bundles.get(hash === undefined ? key : `${key}\0${hash.toLowerCase()}`) ?? null;
    },
    async putBundle(scopeId, pluginId, html, hash) {
      bundles.set(`${scopeId}\0${pluginId}\0${hash.toLowerCase()}`, html);
      return true;
    },
    async deleteBundle(scopeId, pluginId) {
      const key = `${scopeId}\0${pluginId}`;
      for (const candidate of [...bundles.keys()]) {
        if (candidate === key || candidate.startsWith(`${key}\0`)) bundles.delete(candidate);
      }
    },
    kv: {
      async get(scopeId, pluginId, key) { return kvData.get(kvKey(scopeId, pluginId, key)) ?? null; },
      async set(scopeId, pluginId, key, value) { kvData.set(kvKey(scopeId, pluginId, key), value); },
      async remove(scopeId, pluginId, key) { kvData.delete(kvKey(scopeId, pluginId, key)); },
      async list(scopeId, pluginId) {
        const prefix = `${scopeId}\0${pluginId}\0`;
        return Object.fromEntries([...kvData].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
      },
      async clear(scopeId, pluginId) {
        const prefix = `${scopeId}\0${pluginId}\0`;
        for (const k of [...kvData.keys()]) if (k.startsWith(prefix)) kvData.delete(k);
      },
    },
  };
}

const scratchpad = OFFICIAL_PLUGIN_CATALOG.find(item => item.manifest.id === "tarobird.quick-scratchpad")!;
const SCRATCHPAD = scratchpad.manifest.id;
const DEV_ID = "dev.local-demo";
const devHtml = "<!doctype html><html><body>Dev Plugin</body></html>";
const devManifestJson = JSON.stringify({
  schemaVersion: 1,
  id: DEV_ID,
  name: "Local Demo",
  version: "0.1.0",
  description: "Local dev plugin",
  icon: "code",
  source: { repository: "local/demo", commit: "1234567" },
  entry: "index.html",
  platforms: ["desktop"],
  contributions: [{ kind: "side-panel", id: "demo", title: "Demo" }],
  domains: [],
  capabilities: ["theme.read", "storage.device"],
  requiresHost: false,
  official: false,
});

function setInstalledAt(store: PluginStorageAdapter, scope: string, pluginId: string, installedAt: number): void {
  const key = `${PLUGIN_STORE_KEY}.${scope}`;
  const parsed = JSON.parse(store.getItem(key)!);
  parsed.installed[pluginId].installedAt = installedAt;
  store.setItem(key, JSON.stringify(parsed));
}

/** Two Hosts, as an App before #724 stored them: scratchpad on both (B newer), a local plugin only on A. */
async function twoHostScopes() {
  const store = memoryStorage();
  const bundleStore = memoryBundleStore();
  const scopeA = pluginScopeId("host_alpha_public_key", "owner", "device_on_alpha");
  const scopeB = pluginScopeId("host_beta_public_key", "member", "device_on_beta");
  const onA = new PluginRegistry({ storage: store, bundleStore, scopeId: scopeA });
  await onA.install(scratchpad, { grantedCapabilities: ["storage.device"] });
  onA.setDeveloperMode(true);
  await onA.installLocalDev(devManifestJson, devHtml);
  await bundleStore.kv.set(scopeA, SCRATCHPAD, "note", "from A");
  await bundleStore.kv.set(scopeA, DEV_ID, "note", "dev data");
  const onB = new PluginRegistry({ storage: store, bundleStore, scopeId: scopeB });
  await onB.install(scratchpad, { grantedCapabilities: ["storage.device", "clipboard.write"] });
  await bundleStore.kv.set(scopeB, SCRATCHPAD, "note", "from B");
  store.setItem(pluginStorageBucketKey(SCRATCHPAD, scopeB), JSON.stringify({ text: "B bucket" }));
  setInstalledAt(store, scopeA, SCRATCHPAD, 1_000);
  setInstalledAt(store, scopeB, SCRATCHPAD, 2_000);
  return { store, bundleStore, scopeA, scopeB };
}

describe("installed plugins follow the device (#724)", () => {
  it("uses one registry whichever Host is selected", () => {
    expect(getPluginRegistry(DEVICE_PLUGIN_SCOPE)).toBe(getPluginRegistry(DEVICE_PLUGIN_SCOPE));
    expect(DEVICE_PLUGIN_SCOPE).not.toBe("default");
  });

  it("combines earlier per-Host installs; the newest installation wins and its data stays where it was", async () => {
    const { store, bundleStore, scopeA, scopeB } = await twoHostScopes();
    const bundlesBefore = new Map(bundleStore.bundles);
    const kvBefore = new Map(bundleStore.kvData);

    const device = new PluginRegistry({ storage: store, bundleStore, scopeId: DEVICE_PLUGIN_SCOPE });
    const state = device.getSnapshot();
    expect(Object.keys(state.installed).sort()).toEqual([DEV_ID, SCRATCHPAD]);
    expect(state.developerMode).toBe(true);
    expect(state.allowThirdParty).toBe(false);

    const pad = device.getPlugin(SCRATCHPAD)!;
    expect(pad.dataScope).toBe(scopeB);
    expect(pad.grantedCapabilities).toEqual(["storage.device", "clipboard.write"]);
    expect(device.dataScopeFor(pad)).toBe(scopeB);
    expect(await bundleStore.kv.get(device.dataScopeFor(pad), SCRATCHPAD, "note")).toBe("from B");

    expect(device.getPlugin(DEV_ID)?.dataScope).toBe(scopeA);
    // The local plugin's bundle is only stored under Host A's scope.
    await expect.poll(() => device.getPlugin(DEV_ID)?.bundleHtml).toBe(devHtml);
    await expect.poll(() => device.getPlugin(SCRATCHPAD)?.bundleHtml).toBe(scratchpad.bundleHtml);

    // Nothing was copied or removed.
    expect(bundleStore.bundles).toEqual(bundlesBefore);
    expect(bundleStore.kvData).toEqual(kvBefore);
    expect(store.getItem(`${PLUGIN_STORE_KEY}.${scopeA}`)).not.toBeNull();
    expect(store.getItem(`${PLUGIN_STORE_KEY}.${scopeB}`)).not.toBeNull();
  });

  it("combines only until the device store is saved", async () => {
    const { store, bundleStore } = await twoHostScopes();
    const device = new PluginRegistry({ storage: store, bundleStore, scopeId: DEVICE_PLUGIN_SCOPE });
    device.setAllowThirdParty(true);

    const scopeC = pluginScopeId("host_gamma_public_key", "owner", "device_on_gamma");
    const onC = new PluginRegistry({ storage: store, bundleStore, scopeId: scopeC });
    onC.setDeveloperMode(true);
    await onC.installLocalDev(devManifestJson.replace(DEV_ID, "dev.only-on-gamma"), devHtml);

    const reopened = new PluginRegistry({ storage: store, bundleStore, scopeId: DEVICE_PLUGIN_SCOPE });
    expect(Object.keys(reopened.getSnapshot().installed).sort()).toEqual([DEV_ID, SCRATCHPAD]);
    expect(reopened.getSnapshot().allowThirdParty).toBe(true);
    expect(reopened.getPlugin(DEV_ID)?.dataScope).toBe(device.getPlugin(DEV_ID)?.dataScope);
    await expect.poll(() => reopened.getPlugin(DEV_ID)?.bundleHtml).toBe(devHtml);
  });

  it("keeps the earlier data scope across an update", async () => {
    const { store, bundleStore, scopeB } = await twoHostScopes();
    const device = new PluginRegistry({ storage: store, bundleStore, scopeId: DEVICE_PLUGIN_SCOPE });
    const before = device.getPlugin(SCRATCHPAD)!;
    const updated = await device.install(scratchpad, { grantedCapabilities: ["storage.device"] });
    expect(updated.installedAt).toBeGreaterThan(before.installedAt);
    expect(updated.dataScope).toBe(scopeB);
    const reopened = new PluginRegistry({ storage: store, bundleStore, scopeId: DEVICE_PLUGIN_SCOPE });
    expect(reopened.getPlugin(SCRATCHPAD)?.dataScope).toBe(scopeB);
  });

  it("uninstall clears the data where it lives, and a new install stores data under the device", async () => {
    const { store, bundleStore, scopeA, scopeB } = await twoHostScopes();
    const device = new PluginRegistry({ storage: store, bundleStore, scopeId: DEVICE_PLUGIN_SCOPE });
    await device.uninstall(SCRATCHPAD);

    expect(device.getPlugin(SCRATCHPAD)).toBeUndefined();
    expect(await bundleStore.kv.get(scopeB, SCRATCHPAD, "note")).toBeNull();
    expect(store.getItem(pluginStorageBucketKey(SCRATCHPAD, scopeB))).toBeNull();
    expect([...bundleStore.bundles.keys()].some(key => key.startsWith(`${scopeB}\0${SCRATCHPAD}`))).toBe(false);
    // Host A's older copy was not the one carried over, so its data is left alone.
    expect(await bundleStore.kv.get(scopeA, SCRATCHPAD, "note")).toBe("from A");

    const fresh = await device.install(scratchpad, { grantedCapabilities: ["storage.device"] });
    expect(fresh.dataScope).toBeUndefined();
    expect(device.dataScopeFor(fresh)).toBe(DEVICE_PLUGIN_SCOPE);
  });
});
