import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  PLUGIN_HOST_PROTOCOL,
  comparePluginVersions,
  displayPluginIcon,
  pluginManifestSchema,
  sha256Hex,
  verifyPluginArtifactHash,
} from "../src/client-protocol/plugins.js";
import {
  OFFICIAL_PLUGIN_CATALOG,
  PLUGIN_STORE_KEY,
  PluginRegistry,
  THIRD_PARTY_PLUGIN_CATALOG,
  createDefaultPluginStorage,
  getPluginRegistry,
  pluginScopeId,
  type PluginBundleStore,
  type PluginCatalogEntry,
  type PluginStorageAdapter,
} from "../client/src/plugin-registry.js";
import {
  extractBotTurnSnapshot,
  type BotBridgeAdapter,
  type BotBridgeSendInput,
} from "../client/src/plugin-bot-bridge.js";
import type { PluginSensitiveAction } from "../client/src/plugin-sensitive-action.js";
import type { Message } from "../src/client-protocol/index.js";
import {
  MAX_PLUGIN_STORAGE_BYTES,
  MAX_PLUGIN_STORAGE_KEYS,
  PLUGIN_SANDBOX_BOOTSTRAP_SCRIPT,
  PLUGIN_SANDBOX_WEBRTC_GLOBALS,
  buildPluginCsp,
  supportsPluginEngine,
  handlePluginHostMessage,
  pluginStorageBucketKey,
  resolvePluginTheme,
  sanitizePluginDomain,
  wrapSandboxedDocument,
} from "../client/src/plugin-sandbox-runtime.js";
import {
  matchesPluginMarketplaceQuery,
  installedMarketplaceManifest,
  pluginMarketplaceCategory,
  pluginPublisherLabel,
  selectLocalEntryFile,
  selectLocalManifestFile,
} from "../client/src/plugin-marketplace.js";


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

function memoryBundleStore(): PluginBundleStore & {
  bundles: Map<string, string>;
  kvData: Map<string, string>;
} {
  const bundles = new Map<string, string>();
  const kvData = new Map<string, string>();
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
      async get(scopeId, pluginId, key) {
        return kvData.get(`${scopeId}\0${pluginId}\0${key}`) ?? null;
      },
      async set(scopeId, pluginId, key, value) {
        kvData.set(`${scopeId}\0${pluginId}\0${key}`, value);
      },
      async remove(scopeId, pluginId, key) {
        kvData.delete(`${scopeId}\0${pluginId}\0${key}`);
      },
      async list(scopeId, pluginId) {
        const prefix = `${scopeId}\0${pluginId}\0`;
        const out: Record<string, string> = {};
        for (const [k, v] of kvData.entries()) {
          if (k.startsWith(prefix)) out[k.slice(prefix.length)] = v;
        }
        return out;
      },
      async clear(scopeId, pluginId) {
        const prefix = `${scopeId}\0${pluginId}\0`;
        for (const k of [...kvData.keys()]) {
          if (k.startsWith(prefix)) kvData.delete(k);
        }
      },
    },
  };
}

function completionGate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

/** Explicit test-only third-party catalog fixture (never shipped in production THIRD_PARTY_PLUGIN_CATALOG). */
async function createTestThirdPartyFixture(): Promise<PluginCatalogEntry> {
  const bundleHtml = "<!doctype html><html><body><h1>Test Community Widget</h1></body></html>";
  return {
    manifest: pluginManifestSchema.parse({
      schemaVersion: 1,
      id: "test.third-party-fixture",
      name: "Test Community Widget",
      nameZh: "测试社区组件",
      version: "1.0.0",
      description: "Test-only third-party plugin fixture for unit tests.",
      descriptionZh: "仅用于单元测试的第三方插件示例。",
      icon: "puzzle",
      source: { repository: "example/test-third-party-fixture", commit: "0123456" },
      artifact: {
        sha256: await sha256Hex(bundleHtml),
        sizeBytes: new TextEncoder().encode(bundleHtml).byteLength,
      },
      entry: "dist/index.html",
      platforms: ["desktop", "phone"],
      contributions: [
        { kind: "side-panel", id: "test-fixture", title: "Test Fixture", titleZh: "测试组件", icon: "puzzle" },
      ],
      domains: ["api.example.com"],
      capabilities: ["theme.read"],
      requiresHost: false,
      official: false,
    }),
    bundleHtml,
  };
}

describe("Plugin manifest, integrity and registry (#101)", () => {
  it("does not resurrect an uninstalled catalog plugin when the old download finishes", async () => {
    const html = "<html><body>Test canvas</body></html>";
    const entry = OFFICIAL_PLUGIN_CATALOG.find(item => item.manifest.id === "tarobird.infinite-canvas")!;
    const manifest = {
      ...entry.manifest,
      artifact: { sha256: await sha256Hex(html), sizeBytes: new TextEncoder().encode(html).byteLength },
    };
    const storage = memoryStorage();
    const bundleStore = memoryBundleStore();
    const registry = new PluginRegistry({ storage, bundleStore, catalog: [{ manifest }] });
    await registry.install({ manifest, bundleHtml: html });

    const download = completionGate();
    const pending = registry.install({ manifest }, {
      loadCanvasBundle: async () => { await download.promise; return html; },
    }).catch(error => error);
    await registry.uninstall(manifest.id, { keepData: true });
    expect(registry.getPlugin(manifest.id)).toBeUndefined();
    expect(bundleStore.bundles.size).toBe(0);

    download.release();
    expect(await pending).toMatchObject({ message: "plugin_install_cancelled" });
    expect(registry.getPlugin(manifest.id)).toBeUndefined();
    expect(new PluginRegistry({ storage, bundleStore }).getPlugin(manifest.id)).toBeUndefined();
    expect(bundleStore.bundles.size).toBe(0);
    await expect(registry.install({ manifest, bundleHtml: html })).resolves.toMatchObject({ bundleHtml: html });
  });

  it("drains an in-flight local plugin bundle write before wiping its scope", async () => {
    const entry = await createTestThirdPartyFixture();
    const storage = memoryStorage();
    const bundleStore = memoryBundleStore();
    const registry = new PluginRegistry({ storage, bundleStore, scopeId: "scope-a" });
    registry.setDeveloperMode(true);
    const prepared = await registry.prepareLocalDev(JSON.stringify(entry.manifest), entry.bundleHtml!);
    const id = prepared.manifest.id;
    await registry.installPreparedLocalDev(prepared);
    const retainedHash = await sha256Hex("Retain the other scope");
    await bundleStore.putBundle("scope-b", id, "Retain the other scope", retainedHash);

    const started = completionGate();
    const write = completionGate();
    const put = bundleStore.putBundle;
    bundleStore.putBundle = async (...args) => {
      started.release();
      await write.promise;
      return put(...args);
    };
    const pending = registry.installPreparedLocalDev(prepared).catch(error => error);
    await started.promise;
    const removal = registry.uninstall(id, { keepData: true });
    const rejectAfterAdmission = registry.installPreparedLocalDev(prepared).catch(error => error);
    await Promise.resolve();
    write.release();
    await removal;

    expect(await pending).toMatchObject({ message: "plugin_install_cancelled" });
    expect(await rejectAfterAdmission).toMatchObject({ message: "plugin_uninstalling" });
    expect(registry.getPlugin(id)).toBeUndefined();
    expect(new PluginRegistry({ storage, bundleStore, scopeId: "scope-a" }).getPlugin(id)).toBeUndefined();
    expect(await bundleStore.getBundle("scope-a", id, prepared.manifest.artifact.sha256)).toBeNull();
    expect(await bundleStore.getBundle("scope-b", id, retainedHash)).toBe("Retain the other scope");
  });

  it("invalidates a one-step local install while its manifest is still being prepared", async () => {
    const entry = await createTestThirdPartyFixture();
    const registry = new PluginRegistry({ storage: memoryStorage() });
    registry.setDeveloperMode(true);
    const pending = registry.installLocalDev(JSON.stringify(entry.manifest), entry.bundleHtml!).catch(error => error);
    await registry.uninstall(entry.manifest.id);
    expect(await pending).toMatchObject({ message: "plugin_install_cancelled" });
    expect(registry.getPlugin(entry.manifest.id)).toBeUndefined();
  });

  it("lists Infinite Canvas as an official desktop-only plugin, hides it on phone, and keeps third-party catalog clean", () => {
    expect(THIRD_PARTY_PLUGIN_CATALOG).toEqual([]);
    expect(OFFICIAL_PLUGIN_CATALOG.some((item) => item.manifest.id === "community.focus-timer")).toBe(false);
    expect(OFFICIAL_PLUGIN_CATALOG.every(entry => !("signature" in entry.manifest.artifact))).toBe(true);

    const registry = new PluginRegistry({ storage: memoryStorage() });
    const desktopIds = registry.catalogForPlatform("desktop").map((item) => item.manifest.id);
    const phoneIds = registry.catalogForPlatform("phone").map((item) => item.manifest.id);

    expect(desktopIds).toContain("tarobird.infinite-canvas");
    expect(desktopIds).toContain("tarobird.quick-scratchpad");
    expect(desktopIds).not.toContain("community.focus-timer");
    expect(phoneIds).not.toContain("tarobird.infinite-canvas");
    expect(phoneIds).toContain("tarobird.quick-scratchpad");
  });

  it("installs, enables, disables, updates and uninstalls Quick Scratchpad end-to-end with the catalog digest", async () => {
    const store = memoryStorage();
    const registry = new PluginRegistry({ storage: store });
    const scratchpad = OFFICIAL_PLUGIN_CATALOG.find((item) => item.manifest.id === "tarobird.quick-scratchpad")!;

    expect(await verifyPluginArtifactHash(scratchpad.bundleHtml!, scratchpad.manifest.artifact.sha256)).toBe(true);

    const installed = await registry.install(scratchpad);
    expect(installed.enabled).toBe(true);
    expect(registry.enabledContributions("desktop", "side-panel").map((item) => item.plugin.manifest.id)).toEqual(["tarobird.quick-scratchpad"]);

    // Store plugin KV data and verify uninstall cleans it up
    await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "s1", method: "storage.set", key: "canvas-v1", value: "SECRET_CANVAS" },
      { pluginId: "tarobird.quick-scratchpad", grantedCapabilities: ["storage.device"], theme: "light", locale: "en", storage: store },
    );
    expect(store.data.has(pluginStorageBucketKey("tarobird.quick-scratchpad"))).toBe(true);

    // Disable removes it from Workbench contributions without losing installation
    registry.setEnabled("tarobird.quick-scratchpad", false);
    expect(registry.enabledContributions("desktop", "side-panel")).toEqual([]);
    expect(registry.getPlugin("tarobird.quick-scratchpad")?.enabled).toBe(false);

    // Re-enable restores it
    registry.setEnabled("tarobird.quick-scratchpad", true);
    expect(registry.enabledContributions("desktop", "side-panel")).toHaveLength(1);

    // Persists across device reload
    const reloaded = new PluginRegistry({ storage: store });
    expect(reloaded.getPlugin("tarobird.quick-scratchpad")?.enabled).toBe(true);

    // Uninstall keeping data preserves isolated storage bucket
    await reloaded.uninstall("tarobird.quick-scratchpad", { keepData: true });
    expect(reloaded.getPlugin("tarobird.quick-scratchpad")).toBeUndefined();
    expect(store.data.has(pluginStorageBucketKey("tarobird.quick-scratchpad"))).toBe(true);

    // Reinstall and uninstall without keeping data deletes isolated storage bucket
    await reloaded.install(scratchpad);
    await reloaded.uninstall("tarobird.quick-scratchpad");
    expect(reloaded.getPlugin("tarobird.quick-scratchpad")).toBeUndefined();
    expect(reloaded.enabledContributions("desktop", "side-panel")).toEqual([]);
    expect(store.data.has(pluginStorageBucketKey("tarobird.quick-scratchpad"))).toBe(false);
  });

  it("verifies all catalog bundles including exact UTF-8 sizeBytes and pinned hashes", async () => {
    const registry = new PluginRegistry({ storage: memoryStorage() });
    registry.setAllowThirdParty(true);
    for (const entry of [...OFFICIAL_PLUGIN_CATALOG, ...THIRD_PARTY_PLUGIN_CATALOG].filter(entry => entry.bundleHtml !== undefined)) {
      expect(entry.bundleHtml).toBeDefined();
      expect(new TextEncoder().encode(entry.bundleHtml!).byteLength).toBe(entry.manifest.artifact.sizeBytes);
      expect(await verifyPluginArtifactHash(entry.bundleHtml!, entry.manifest.artifact.sha256)).toBe(true);
      await expect(registry.install(entry)).resolves.toMatchObject({ enabled: true });
    }
  });

  it("checks the byte count and pinned digest and rejects replacement catalog metadata", async () => {
    const registry = new PluginRegistry({ storage: memoryStorage() });
    const entry = OFFICIAL_PLUGIN_CATALOG.find((item) => item.manifest.id === "tarobird.quick-scratchpad")!;

    await expect(registry.install({ ...entry, bundleHtml: entry.bundleHtml + "!" })).rejects.toThrow("plugin_size_mismatch");

    // Same byte length but tampered bundle payload -> hash mismatch blocked!
    const sameLenTampered = `<!--x-->${entry.bundleHtml!.slice(8)}`;
    expect(new TextEncoder().encode(sameLenTampered).byteLength).toBe(entry.manifest.artifact.sizeBytes);
    await expect(registry.install({
      manifest: entry.manifest,
      bundleHtml: sameLenTampered,
    })).rejects.toThrow("plugin_hash_mismatch");

    // A replacement bundle and its matching digest are still outside the compiled catalog.
    const alteredHtml = "<!doctype html><html><body>forged official</body></html>";
    const alteredHash = await sha256Hex(alteredHtml);
    await expect(registry.install({
      manifest: {
        ...entry.manifest,
        artifact: {
          sha256: alteredHash,
          sizeBytes: new TextEncoder().encode(alteredHtml).byteLength,
        },
      },
      bundleHtml: alteredHtml,
    })).rejects.toThrow("plugin_catalog_mismatch");

    // Grants and labels must come from the same catalog entry as the digest.
    const tamperedManifests = [
      { ...entry.manifest, name: "Spoofed Canvas" },
      { ...entry.manifest, nameZh: "伪造画布" },
      { ...entry.manifest, description: "Tampered description" },
      { ...entry.manifest, descriptionZh: "伪造说明" },
      { ...entry.manifest, icon: "code" as const },
      {
        ...entry.manifest,
        contributions: [{ kind: "side-panel" as const, id: "infinite-canvas", title: "Spoofed Panel" }],
      },
    ];
    for (const tampered of tamperedManifests) {
      await expect(registry.install({ manifest: tampered, bundleHtml: entry.bundleHtml })).rejects.toThrow("plugin_catalog_mismatch");
    }
  });

  it("verifies SHA-256 without globalThis.crypto.subtle (plain-HTTP LAN / legacy WebViews)", async () => {
    const entry = OFFICIAL_PLUGIN_CATALOG.find((item) => item.manifest.id === "tarobird.quick-scratchpad")!;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const originalCrypto = globalThis.crypto;
    try {
      Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true, writable: true });
      expect(globalThis.crypto.subtle).toBeUndefined();
      expect(await verifyPluginArtifactHash(entry.bundleHtml!, entry.manifest.artifact.sha256)).toBe(true);
      const registry = new PluginRegistry({ storage: memoryStorage() });
      const installed = await registry.install(entry);
      expect(installed.sourceKind).toBe("official");
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
      else Object.defineProperty(globalThis, "crypto", { value: originalCrypto, configurable: true, writable: true });
    }
  });

  it("keeps third-party plugins disabled by default and allows test-fixture installation only after opt-in", async () => {
    const thirdParty = await createTestThirdPartyFixture();
    const registry = new PluginRegistry({
      storage: memoryStorage(),
      catalog: [...OFFICIAL_PLUGIN_CATALOG, thirdParty],
    });

    expect(registry.getSnapshot().allowThirdParty).toBe(false);
    await expect(registry.install(thirdParty)).rejects.toThrow("plugin_third_party_disabled");

    registry.setAllowThirdParty(true);
    const installed = await registry.install(thirdParty);
    expect(installed.sourceKind).toBe("third-party");
    expect(installed.grantedDomains).toEqual(["api.example.com"]);
    expect(registry.enabledContributions("phone", "side-panel").map((c) => c.plugin.manifest.id)).toContain(thirdParty.manifest.id);
  });

  it("requires two-step prepareLocalDev review before install and grants only reviewed capabilities and sanitized public domains", async () => {
    const store = memoryStorage();
    const registry = new PluginRegistry({ storage: store });
    const html = "<!doctype html><html><body>Dev Plugin</body></html>";
    const manifestJson = JSON.stringify({
      schemaVersion: 1,
      id: "dev.local-demo",
      name: "Local Demo",
      version: "0.1.0",
      description: "Local dev plugin",
      icon: "code",
      source: { repository: "local/demo", commit: "1234567" },
      entry: "index.html",
      platforms: ["desktop"],
      contributions: [{ kind: "side-panel", id: "demo", title: "Demo" }],
      domains: ["api.example.com", "127.0.0.1", "localhost", "192.168.1.5"],
      capabilities: ["theme.read", "storage.device"],
      requiresHost: false,
      official: false,
    });

    await expect(registry.prepareLocalDev(manifestJson, html)).rejects.toThrow("plugin_developer_mode_disabled");
    await expect(registry.installLocalDev(manifestJson, html)).rejects.toThrow("plugin_developer_mode_disabled");

    registry.setDeveloperMode(true);

    // Step 1: prepareLocalDev validates without installing or mutating storage (simulating user opening review & clicking Cancel)
    const prepared = await registry.prepareLocalDev(manifestJson, html);
    expect(prepared.manifest.id).toBe("dev.local-demo");
    expect(prepared.manifest.artifact.sha256).toBe(await sha256Hex(html));
    expect(prepared.sanitizedDomains).toEqual(["api.example.com"]);
    expect(prepared.blockedDomains).toEqual(["127.0.0.1", "localhost", "192.168.1.5"]);
    expect(registry.getPlugin("dev.local-demo")).toBeUndefined();
    expect(JSON.parse(store.getItem(PLUGIN_STORE_KEY)!).installed).toEqual({});

    // Disabling developer mode before confirming blocks installation
    registry.setDeveloperMode(false);
    await expect(registry.installPreparedLocalDev(prepared)).rejects.toThrow("plugin_developer_mode_disabled");
    expect(registry.getPlugin("dev.local-demo")).toBeUndefined();
    registry.setDeveloperMode(true);

    // Tampering with bundleHtml between review and confirm is rejected
    await expect(registry.installPreparedLocalDev({ ...prepared, bundleHtml: `${html}<!-- tampered -->` })).rejects.toThrow("plugin_size_mismatch");
    expect(registry.getPlugin("dev.local-demo")).toBeUndefined();

    // Step 2: Confirm grants ONLY reviewed capabilities (intersected with manifest) & valid public domains
    const first = await registry.installPreparedLocalDev(prepared, {
      grantedCapabilities: ["theme.read", "clipboard.write"],
      grantedDomains: ["api.example.com", "127.0.0.1", "unlisted.example.com"],
    });
    expect(first.sourceKind).toBe("local-dev");
    expect(first.grantedCapabilities).toEqual(["theme.read"]);
    expect(first.grantedDomains).toEqual(["api.example.com"]);
    expect(first.manifest.artifact.sha256).toBe(await sha256Hex(html));

    // Reloading same version bumps installedAt so PluginSandboxFrame remounts cleanly
    const second = await registry.installLocalDev(manifestJson, `${html}<!-- v2 -->`);
    expect(second.installedAt).toBeGreaterThan(first.installedAt);
    expect(second.grantedDomains).toEqual(["api.example.com"]);

    // Reject if a declared SHA-256 in local manifest doesn't match the bundle
    const badManifest = JSON.stringify({ ...JSON.parse(manifestJson), artifact: { sha256: "0".repeat(64), sizeBytes: 10 } });
    await expect(registry.prepareLocalDev(badManifest, html)).rejects.toThrow("plugin_hash_mismatch");

    // Reject official / reserved tarobird.* plugin IDs in local-dev
    const hijackManifest = JSON.stringify({ ...JSON.parse(manifestJson), id: "tarobird.infinite-canvas" });
    await expect(registry.prepareLocalDev(hijackManifest, html)).rejects.toThrow("plugin_official_id_reserved");
    const reservedPrefixManifest = JSON.stringify({ ...JSON.parse(manifestJson), id: "tarobird.custom-spoof" });
    await expect(registry.prepareLocalDev(reservedPrefixManifest, html)).rejects.toThrow("plugin_official_id_reserved");
  });

  it("isolates full host identities and does not import ambiguous preview installs or KV", async () => {
    expect(() => pluginScopeId("host_alpha", undefined, "dev_1")).toThrow("plugin_scope_incomplete");
    expect(() => pluginScopeId(undefined, "owner", "dev_1")).toThrow("plugin_scope_incomplete");
    expect(() => pluginScopeId("host_alpha", "owner", undefined)).toThrow("plugin_scope_incomplete");
    expect(pluginScopeId()).toBe("default");
    const scopeA = pluginScopeId("MCowBQYDK2VwAyEA_host_a", "owner", "dev_1");
    const scopeB = pluginScopeId("MCowBQYDK2VwAyEA_host_b", "owner", "dev_1");
    expect(scopeA).not.toBe(scopeB);

    const store = memoryStorage();
    const scratchpad = OFFICIAL_PLUGIN_CATALOG.find(item => item.manifest.id === "tarobird.quick-scratchpad")!;
    const id = scratchpad.manifest.id;
    const unscoped = new PluginRegistry({ storage: store });
    await unscoped.install(scratchpad);
    store.setItem(pluginStorageBucketKey(id), JSON.stringify({ text: "PREVIEW_NOTE" }));
    store.setItem(PLUGIN_STORE_KEY + ".dev_1:MCowBQYDK2VwAyEA:owner", store.getItem(PLUGIN_STORE_KEY)!);

    const bundleStore = memoryBundleStore();
    const scoped = new PluginRegistry({ storage: store, bundleStore, scopeId: scopeA });
    expect(scoped.getPlugin(id)).toBeUndefined();
    expect(store.data.has(pluginStorageBucketKey(id, scopeA))).toBe(false);
    expect(bundleStore.bundles.size).toBe(0);
    expect(unscoped.getPlugin(id)?.bundleHtml).toBe(scratchpad.bundleHtml);

    await scoped.install(scratchpad, { grantedCapabilities: ["storage.device"] });
    const reloaded = new PluginRegistry({ storage: store, bundleStore, scopeId: scopeA });
    await expect.poll(() => reloaded.getPlugin(id)?.bundleHtml).toBe(scratchpad.bundleHtml);
    expect(reloaded.getPlugin(id)?.grantedCapabilities).toEqual(["storage.device"]);
    expect(new PluginRegistry({ storage: store, bundleStore, scopeId: scopeB }).getPlugin(id)).toBeUndefined();
    expect(getPluginRegistry(scopeA)).not.toBe(getPluginRegistry(scopeB));
  });

  it("propagates QuotaExceededError instead of silently masking failed persistence", () => {
    const throwingStorage: PluginStorageAdapter = {
      getItem: () => null,
      setItem: () => {
        const err = new Error("quota exceeded");
        err.name = "QuotaExceededError";
        throw err;
      },
      removeItem: () => {},
    };
    const registry = new PluginRegistry({ storage: throwingStorage });
    expect(() => registry.setAllowThirdParty(true)).toThrow("quota exceeded");
    expect(registry.getSnapshot().allowThirdParty).toBe(false);

    const origDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    try {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: () => null,
          setItem: () => { const e = new Error("disk full"); e.name = "QuotaExceededError"; throw e; },
          removeItem: () => {},
          length: 0,
          key: () => null,
        },
      });
      const def = createDefaultPluginStorage();
      expect(() => def.setItem("k", "v")).toThrow("disk full");
      expect(def.getItem("k")).toBeNull();
    } finally {
      if (origDescriptor) Object.defineProperty(globalThis, "localStorage", origDescriptor);
      else delete (globalThis as Record<string, unknown>).localStorage;
    }
  });

  it.each(["catalog", "local-dev"] as const)("preserves the committed %s artifact until the metadata write succeeds", async (kind) => {
    const initial = await createTestThirdPartyFixture();
    const bundleHtml = "<!doctype html><p>Updated fixture</p>";
    const update: PluginCatalogEntry = {
      manifest: {
        ...initial.manifest,
        version: "1.1.0",
        artifact: { sha256: await sha256Hex(bundleHtml), sizeBytes: new TextEncoder().encode(bundleHtml).byteLength },
      },
      bundleHtml,
    };
    const storage = memoryStorage();
    const bundleStore = memoryBundleStore();
    const load = (entry: PluginCatalogEntry) => new PluginRegistry({ storage, bundleStore, catalog: [entry] });
    const install = (registry: PluginRegistry, entry: PluginCatalogEntry) => kind === "catalog"
      ? registry.install(entry)
      : registry.installLocalDev(JSON.stringify(entry.manifest), entry.bundleHtml!);
    const first = load(initial);
    first.setAllowThirdParty(true);
    first.setDeveloperMode(true);
    const id = initial.manifest.id;
    await install(first, initial);
    const registry = load(update);
    await expect.poll(() => registry.getPlugin(id)?.bundleHtml).toBe(initial.bundleHtml);
    const committedMetadata = storage.getItem(PLUGIN_STORE_KEY);

    const writeMetadata = storage.setItem;
    storage.setItem = () => { throw new Error("fixture metadata write failed"); };
    await expect(install(registry, update)).rejects.toThrow("fixture metadata write failed");
    storage.setItem = writeMetadata;
    expect(storage.getItem(PLUGIN_STORE_KEY)).toBe(committedMetadata);
    expect(registry.getPlugin(id)?.bundleHtml).toBe(initial.bundleHtml);

    const reloaded = load(update);
    await expect.poll(() => reloaded.getPlugin(id)?.bundleHtml).toBe(initial.bundleHtml);
    expect(reloaded.getPlugin(id)?.manifest.version).toBe("1.0.0");
    await install(reloaded, update);
    const updated = load(update);
    await expect.poll(() => updated.getPlugin(id)?.bundleHtml).toBe(update.bundleHtml);
    expect(updated.getPlugin(id)?.manifest.version).toBe("1.1.0");
    await updated.uninstall(id);
    expect(bundleStore.bundles.size).toBe(0);
  });

  it("restores matching legacy bundle slots and ignores a stale slot when the catalog has the committed artifact", async () => {
    const entry = await createTestThirdPartyFixture();
    const storage = memoryStorage();
    const bundleStore = memoryBundleStore();
    const registry = new PluginRegistry({ storage, catalog: [entry] });
    registry.setAllowThirdParty(true);
    const installed = await registry.install(entry);
    const id = installed.manifest.id;
    const prior = JSON.parse(storage.getItem(PLUGIN_STORE_KEY)!);
    prior.installed[id] = { ...installed, bundleHtml: "", bundleStoredInIdb: true };
    storage.setItem(PLUGIN_STORE_KEY, JSON.stringify(prior));
    const legacyKey = `default\0${id}`;
    bundleStore.bundles.set(legacyKey, installed.bundleHtml);
    const legacy = new PluginRegistry({ storage, bundleStore, catalog: [] });
    await expect.poll(() => legacy.getPlugin(id)?.bundleHtml).toBe(installed.bundleHtml);

    bundleStore.bundles.set(legacyKey, "<!doctype html><p>A different revision</p>");
    const recovered = new PluginRegistry({ storage, bundleStore, catalog: [entry] });
    await expect.poll(() => recovered.getPlugin(id)?.bundleHtml).toBe(installed.bundleHtml);
    expect(recovered.getPlugin(id)?.manifest.artifact).toEqual(installed.manifest.artifact);
  });

  it("detects newer catalog versions and same-version official artifact digest upgrades", async () => {
    expect(comparePluginVersions("1.1.0", "1.0.0")).toBe(1);
    expect(comparePluginVersions("1.0.0", "1.0.0")).toBe(0);
    expect(comparePluginVersions("1.0.0", "2.0.0")).toBe(-1);

    const store = memoryStorage();
    const initial = OFFICIAL_PLUGIN_CATALOG.find((item) => item.manifest.id === "tarobird.quick-scratchpad")!;
    const regV1 = new PluginRegistry({ storage: store, catalog: [initial] });
    await regV1.install(initial);

    // Simulate #176 replacing the same-version 1.0.0 official Infinite Canvas artifact with a new digest
    const upgradedCatalogEntry: PluginCatalogEntry = {
      manifest: {
        ...initial.manifest,
        artifact: {
          ...initial.manifest.artifact,
          sha256: "a".repeat(64),
        },
      },
    };
    const regUpgraded = new PluginRegistry({ storage: store, catalog: [upgradedCatalogEntry] });
    expect(regUpgraded.hasUpdate("tarobird.quick-scratchpad")?.manifest.artifact.sha256).toBe("a".repeat(64));
  });

  it("accepts the official plugin icons and shows the puzzle glyph for an icon name this build does not know", () => {
    const base = OFFICIAL_PLUGIN_CATALOG[0]!.manifest;
    for (const icon of ["calculator", "currency", "weather", "dictionary", "stocks", "image", "drawing", "gamepad"] as const) {
      const parsed = pluginManifestSchema.parse({ ...base, icon, contributions: [{ kind: "side-panel", id: "main", title: "Main", icon }] });
      expect(parsed.icon).toBe(icon);
      expect(parsed.contributions[0]!.icon).toBe(icon);
      expect(displayPluginIcon(parsed.icon)).toBe(icon);
      expect(displayPluginIcon(parsed.contributions[0]!.icon, "sparkles")).toBe(icon);
    }
    const future = pluginManifestSchema.parse({ ...base, icon: "telescope", contributions: [{ kind: "side-panel", id: "main", title: "Main", icon: "telescope" }] });
    expect(future.icon).toBe("telescope");
    expect(future.contributions[0]!.icon).toBe("telescope");
    expect(displayPluginIcon(future.icon)).toBe("puzzle");
    expect(displayPluginIcon(future.contributions[0]!.icon, "weather")).toBe("weather");
    expect(displayPluginIcon("currency", "weather")).toBe("currency");
    expect(displayPluginIcon(undefined, "weather")).toBe("weather");
    expect(pluginManifestSchema.parse({ ...base, icon: undefined }).icon).toBe("puzzle");
    for (const icon of ["Weather", "<svg>", "", "a".repeat(41), 7, null]) {
      expect(() => pluginManifestSchema.parse({ ...base, icon }), String(icon)).toThrow();
      expect(() => pluginManifestSchema.parse({ ...base, contributions: [{ kind: "side-panel", id: "main", title: "Main", icon }] }), String(icon)).toThrow();
    }
  });

  it("rejects path traversal entries in manifest validation", () => {
    expect(() => pluginManifestSchema.parse({
      ...OFFICIAL_PLUGIN_CATALOG[0]!.manifest,
      entry: "../escape.html",
    })).toThrow();
  });
});

describe("Plugin sandbox Host API capability gating, storage isolation and error safety (#101)", () => {
  it("allows only granted capabilities and blocks unauthorized storage/clipboard/Hub API calls", async () => {
    const store = memoryStorage();
    const baseCtx = {
      pluginId: "test.third-party-fixture",
      grantedCapabilities: ["theme.read"] as const,
      theme: "dark" as const,
      locale: "zh",
      storage: store,
    };

    const hello = await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "1", method: "host.hello" }, baseCtx);
    expect(hello?.result).not.toHaveProperty("scopeId");
    expect(hello).toMatchObject({ ok: true, result: { pluginId: "test.third-party-fixture", theme: "dark", locale: "zh" } });
    const theme = await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "2", method: "theme.get" }, baseCtx);
    expect(theme).toMatchObject({ ok: true, result: { theme: "dark" } });

    const deniedStorage = await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "3", method: "storage.set", key: "k", value: "v" }, baseCtx);
    expect(deniedStorage).toMatchObject({ ok: false, error: "capability_denied" });
    const deniedClip = await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "4", method: "clipboard.write", text: "hi" }, baseCtx);
    expect(deniedClip).toMatchObject({ ok: false, error: "capability_denied" });

    const deniedHub = await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "5", method: "hub.fetch", path: "/api/devices" }, baseCtx);
    expect(deniedHub).toMatchObject({ ok: false, error: "method_not_allowed" });

    // Granted storage writes into unambiguous per-plugin bucket
    const grantedStorage = await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "6", method: "storage.set", key: "note", value: "hello" },
      { ...baseCtx, grantedCapabilities: ["storage.device"] },
    );
    expect(grantedStorage).toMatchObject({ ok: true });
    expect(store.data.get(pluginStorageBucketKey("test.third-party-fixture"))).toBe(JSON.stringify({ note: "hello" }));
  });

  it("prevents cross-plugin storage prefix collisions and prototype key escapes", async () => {
    const store = memoryStorage();
    const officialCtx = {
      pluginId: "tarobird.infinite-canvas",
      grantedCapabilities: ["storage.device"] as const,
      theme: "light" as const,
      locale: "en",
      storage: store,
    };
    const attackerCtx = {
      pluginId: "tarobird",
      grantedCapabilities: ["storage.device"] as const,
      theme: "light" as const,
      locale: "en",
      storage: store,
    };

    await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "w1", method: "storage.set", key: "canvas-v1", value: "SECRET_CANVAS_DATA" }, officialCtx);

    // Prefix-collision attack must return null and cannot overwrite or delete official data
    expect(await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "r1", method: "storage.get", key: "infinite-canvas.canvas-v1" }, attackerCtx))
      .toMatchObject({ ok: true, result: null });
    await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "w2", method: "storage.set", key: "infinite-canvas.canvas-v1", value: "POISONED" }, attackerCtx);
    await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "d1", method: "storage.remove", key: "infinite-canvas.canvas-v1" }, attackerCtx);

    expect(await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "r2", method: "storage.get", key: "canvas-v1" }, officialCtx))
      .toMatchObject({ ok: true, result: "SECRET_CANVAS_DATA" });

    // Prototype keys never return Object.prototype properties
    expect(await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "p1", method: "storage.get", key: "toString" }, officialCtx))
      .toMatchObject({ ok: true, result: null });
    expect(await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "p2", method: "storage.get", key: "__proto__" }, officialCtx))
      .toMatchObject({ ok: true, result: null });
  });

  it("enforces per-plugin key/byte quotas and returns structured errors on storage/clipboard failures", async () => {
    const store = memoryStorage();
    const ctx = {
      pluginId: "test.quota-fixture",
      grantedCapabilities: ["storage.device", "clipboard.write"] as const,
      theme: "light" as const,
      locale: "en",
      storage: store,
    };

    // Exceed key count limit
    for (let i = 0; i < MAX_PLUGIN_STORAGE_KEYS; i++) {
      const res = await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: `k${i}`, method: "storage.set", key: `k${i}`, value: "v" }, ctx);
      expect(res?.ok).toBe(true);
    }
    const overKeyLimit = await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "k_over", method: "storage.set", key: "overflow", value: "v" }, ctx);
    expect(overKeyLimit).toMatchObject({ ok: false, error: "storage_quota_exceeded" });

    // Exceed total byte limit
    const bigStore = memoryStorage();
    const bigCtx = { ...ctx, storage: bigStore };
    const chunk = "a".repeat(200 * 1024);
    expect((await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "b1", method: "storage.set", key: "a", value: chunk }, bigCtx))?.ok).toBe(true);
    expect((await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "b2", method: "storage.set", key: "b", value: chunk }, bigCtx))?.ok).toBe(true);
    const overByteLimit = await handlePluginHostMessage({ protocol: PLUGIN_HOST_PROTOCOL, id: "b3", method: "storage.set", key: "c", value: chunk }, bigCtx);
    expect(overByteLimit).toMatchObject({ ok: false, error: "storage_quota_exceeded" });
    expect(MAX_PLUGIN_STORAGE_BYTES).toBe(512 * 1024);

    // Underlying storage QuotaExceededError returns ok: false instead of throwing
    const throwingStorage: PluginStorageAdapter = {
      getItem: () => null,
      setItem: () => { const err = new Error("quota"); err.name = "QuotaExceededError"; throw err; },
      removeItem: () => {},
    };
    const quotaResp = await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "q1", method: "storage.set", key: "a", value: "1" },
      { ...ctx, storage: throwingStorage },
    );
    expect(quotaResp).toMatchObject({ ok: false, error: "storage_quota_exceeded" });

    // Clipboard rejection returns ok: false instead of unhandled rejection
    const clipResp = await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "c1", method: "clipboard.write", text: "hi" },
      { ...ctx, runSensitiveAction: (_action, run) => run(), writeClipboard: async () => { throw new Error("NotAllowedError"); } },
    );
    expect(clipResp).toMatchObject({ ok: false, error: "clipboard_write_failed" });
  });
});

describe("Plugin CSP wrapping, WebRTC hardening, domain filtering and theme resolution (#101)", () => {
  it.each([
    ["native-desktop", "Mozilla Windows Chrome/156.0 Safari/537.36 Edg/156.0", false],
    ["native-mobile", "Mozilla iPhone Version/18.0 Mobile Safari/604.1", false],
    ["native-mobile", "Mozilla Android Chrome/156.0 Mobile Safari/537.36", false],
    ["web", "Mozilla Firefox/151.0", false],
    ["web", "Mozilla Macintosh Version/18.0 Safari/605.1.15", false],
    ["web", "Mozilla Android Chrome/156.0 Mobile Safari/537.36", false],
    ["web", "Mozilla iPhone CriOS/156.0 Mobile Safari/537.36", false],
    ["web", "Mozilla Macintosh Chrome/156.0 Safari/537.36", true],
    ["web", "Mozilla Macintosh HeadlessChrome/158.0 Safari/537.36", true],
    ["electron", "Mozilla Macintosh Chrome/156.0", true],
  ] as const)("uses the reviewed-plugin policy for %s (%s)", (runtime, ua, expected) => {
    expect(supportsPluginEngine(runtime, ua)).toBe(expected);
  });

  it("rejects loopback, private LAN, CGNAT, link-local, and local hostnames while allowing public HTTPS domains", () => {
    for (const bad of [
      "localhost",
      "localhost:8787",
      "sub.localhost",
      "127.0.0.1",
      "127.0.0.1:8787",
      "127.1",
      "0177.0.0.1",
      "2130706433",
      "192.168.1.5",
      "10.0.0.1",
      "172.16.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "[::1]",
      "[::ffff:127.0.0.1]",
      "macmini",
      "device.local",
      "service.internal",
      "box.lan",
      "host.home.arpa",
      "*.example.com",
      "https://example.com",
      "user@example.com",
    ]) {
      expect(sanitizePluginDomain(bad), bad).toBeNull();
    }
    expect(sanitizePluginDomain("api.example.com")).toBe("api.example.com");
    expect(sanitizePluginDomain("cdn.example.org:8443")).toBe("cdn.example.org:8443");
    const csp = buildPluginCsp(["127.0.0.1", "localhost", "192.168.1.10", "api.example.com"]);
    expect(csp).toContain("script-src 'unsafe-inline';");
    expect(csp).not.toContain("'wasm-unsafe-eval'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("worker-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("connect-src https://api.example.com wss://api.example.com;");
    expect(csp).not.toContain("127.0.0.1");
    expect(csp).not.toContain("localhost");
    expect(csp).not.toContain("192.168.1.10");

    const wasmCsp = buildPluginCsp([], { allowWasm: true });
    expect(wasmCsp).toContain("script-src 'unsafe-inline' 'wasm-unsafe-eval';");
    expect(wasmCsp).not.toContain("'unsafe-eval'");
    expect(wasmCsp).toContain("worker-src 'none'");
    expect(wasmCsp).toContain("connect-src 'none'");
  });

  it("gates runtime.wasm capability through manifest validation, grants and wrapped CSP", async () => {
    const html = "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'unsafe-inline' 'wasm-unsafe-eval'\"></head><body>wasm</body></html>";
    const deniedWrapped = wrapSandboxedDocument(html, []);
    expect(deniedWrapped).toContain("script-src 'unsafe-inline';");
    expect(deniedWrapped).not.toContain("'wasm-unsafe-eval'");
    expect(deniedWrapped).not.toContain("'unsafe-eval'");

    const grantedWrapped = wrapSandboxedDocument(html, [], { allowWasm: true });
    expect(grantedWrapped).toContain("script-src 'unsafe-inline' 'wasm-unsafe-eval';");
    expect(grantedWrapped).not.toContain("'unsafe-eval'");
    expect(grantedWrapped).toContain("worker-src 'none'");

    const manifest = pluginManifestSchema.parse({
      schemaVersion: 1,
      id: "community.wasm-fixture",
      name: "Wasm Fixture",
      version: "1.0.0",
      description: "Synthetic WebAssembly runtime capability fixture.",
      source: { repository: "example/tarobird-plugins", commit: "1234567890abcdef1234567890abcdef12345678" },
      artifact: { sha256: await sha256Hex(html), sizeBytes: new TextEncoder().encode(html).byteLength },
      entry: "wasm-fixture-1.0.0.html",
      platforms: ["desktop"],
      contributions: [{ kind: "workbench-item", id: "wasm-fixture", title: "Wasm Fixture" }],
      domains: [],
      capabilities: ["storage.device", "runtime.wasm"],
      requiresHost: false,
      official: false,
    });
    expect(manifest.capabilities).toContain("runtime.wasm");

    const storage = memoryStorage();
    const entry = { manifest, bundleHtml: html };
    const registry = new PluginRegistry({ storage, scopeId: "wasm-cap-test", catalog: [entry] });
    registry.setAllowThirdParty(true);
    const installedWithoutGrant = await registry.install(
      entry,
      { grantedCapabilities: ["storage.device"] },
    );
    expect(installedWithoutGrant.grantedCapabilities).toEqual(["storage.device"]);

    const installedWithGrant = await registry.install(
      entry,
      { grantedCapabilities: ["storage.device", "runtime.wasm"] },
    );
    expect(installedWithGrant.grantedCapabilities).toEqual(["storage.device", "runtime.wasm"]);
  });

  it("gates bot.bridge RPCs by capability, host-verified consent and turn-scoped isolation", async () => {
    const html = "<!doctype html><html><head></head><body>bot-bridge</body></html>";
    const manifest = pluginManifestSchema.parse({
      schemaVersion: 1,
      id: "community.bot-bridge-fixture",
      name: "Bot Bridge Fixture",
      version: "1.0.0",
      description: "Verifies opt-in bot.bridge capability.",
      source: { repository: "example/tarobird-plugins", commit: "1234567890abcdef1234567890abcdef12345678" },
      artifact: { sha256: await sha256Hex(html), sizeBytes: new TextEncoder().encode(html).byteLength },
      entry: "bot-bridge-1.0.0.html",
      platforms: ["desktop"],
      contributions: [{ kind: "side-panel", id: "bot-bridge", title: "Bot Bridge" }],
      domains: [],
      capabilities: ["bot.bridge"],
      requiresHost: false,
      official: false,
    });
    expect(manifest.capabilities).toContain("bot.bridge");

    const storage = memoryStorage();
    const sentInputs: BotBridgeSendInput[] = [];
    const seenActions: PluginSensitiveAction[] = [];
    const botBridge: BotBridgeAdapter = {
      async listTargets() {
        return {
          currentConversationId: "conv_arcade",
          targets: [{
            conversationId: "conv_arcade",
            title: "街机分析助手",
            type: "direct",
            bots: [{ id: "bot_1", name: "Antigravity", online: true, engine: "antigravity", model: "gemini" }],
            isCurrent: true,
          }],
        };
      },
      async describeTarget(conversationId, botId) {
        if (conversationId !== "conv_arcade") return null;
        if (botId && botId !== "bot_1") return null;
        return { conversationId, conversationTitle: "街机分析助手", botNames: ["Antigravity"], targetBotId: "bot_1" };
      },
      async sendTurn(input) {
        sentInputs.push(input);
        return { turnId: "pturn_1", conversationId: input.conversationId, clientMsgId: "plugin_msg_1" };
      },
      async pollTurn(turnId) {
        if (turnId !== "pturn_1") return null;
        return {
          turnId,
          conversationId: "conv_arcade",
          status: "complete",
          botId: "bot_1",
          botName: "Antigravity",
          phase: "done",
          tools: [{ name: "run_command", status: "done", detail: "unzip wofj.zip" }],
          todos: [{ text: "Extract 68k vectors", done: true }],
          text: "```json\n{\"game_id\":\"wofj\"}\n```",
        };
      },
      async cancelTurn(turnId) {
        return turnId === "pturn_1";
      },
      dispose() {},
    };

    const baseCtx = {
      pluginId: "community.bot-bridge-fixture",
      theme: "dark" as const,
      locale: "zh",
      storage,
      botBridge,
    };

    // Denied without explicit bot.bridge grant
    const denied = await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "b1", method: "bot.targets.list" },
      { ...baseCtx, grantedCapabilities: ["theme.read"] },
    );
    expect(denied).toEqual({ protocol: PLUGIN_HOST_PROTOCOL, id: "b1", ok: false, error: "capability_denied" });

    // Rejects path-traversal attachment filenames at schema validation
    const badFile = await handlePluginHostMessage(
      {
        protocol: PLUGIN_HOST_PROTOCOL,
        id: "b2",
        method: "bot.turn.send",
        conversationId: "conv_arcade",
        prompt: "Analyze ROM",
        attachments: [{ filename: "../etc/passwd", content: new Uint8Array([1, 2, 3]) }],
      },
      { ...baseCtx, grantedCapabilities: ["bot.bridge"] },
    );
    expect(badFile).toEqual({ protocol: PLUGIN_HOST_PROTOCOL, id: "b2", ok: false, error: "method_not_allowed" });

    // Rejects unknown/archived target BEFORE requesting consent
    const unknownTarget = await handlePluginHostMessage(
      {
        protocol: PLUGIN_HOST_PROTOCOL,
        id: "b3",
        method: "bot.turn.send",
        conversationId: "conv_archived",
        prompt: "Analyze ROM",
      },
      {
        ...baseCtx,
        grantedCapabilities: ["bot.bridge"],
        runSensitiveAction: async (action, run) => { seenActions.push(action); return run(); },
      },
    );
    expect(unknownTarget).toEqual({ protocol: PLUGIN_HOST_PROTOCOL, id: "b3", ok: false, error: "bot_target_unavailable" });
    expect(seenActions).toHaveLength(0);

    // Denies send when user declines consent dialog
    const declined = await handlePluginHostMessage(
      {
        protocol: PLUGIN_HOST_PROTOCOL,
        id: "b4",
        method: "bot.turn.send",
        conversationId: "conv_arcade",
        prompt: "Unpack wofj.zip",
        attachments: [{ filename: "wofj.zip", mime: "application/zip", content: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) }],
      },
      {
        ...baseCtx,
        grantedCapabilities: ["bot.bridge"],
        runSensitiveAction: async (action) => { seenActions.push(action); return false; },
      },
    );
    expect(declined).toEqual({ protocol: PLUGIN_HOST_PROTOCOL, id: "b4", ok: false, error: "user_consent_required" });
    expect(sentInputs).toHaveLength(0);
    expect(seenActions[0]).toMatchObject({
      kind: "bot-turn",
      conversationTitle: "街机分析助手",
      botNames: ["Antigravity"],
      attachments: [{ filename: "wofj.zip", sizeBytes: 4 }],
    });

    // Succeeds when user confirms consent, then polls & cancels strictly by turnId
    const sent = await handlePluginHostMessage(
      {
        protocol: PLUGIN_HOST_PROTOCOL,
        id: "b5",
        method: "bot.turn.send",
        conversationId: "conv_arcade",
        botId: "bot_1",
        prompt: "Unpack wofj.zip and return Bot2pProfile JSON",
        attachments: [{ filename: "wofj.zip", mime: "application/zip", content: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) }],
      },
      {
        ...baseCtx,
        grantedCapabilities: ["bot.bridge"],
        runSensitiveAction: async (_action, run) => run(),
      },
    );
    expect(sent).toEqual({
      protocol: PLUGIN_HOST_PROTOCOL,
      id: "b5",
      ok: true,
      result: { turnId: "pturn_1", conversationId: "conv_arcade", clientMsgId: "plugin_msg_1" },
    });
    expect(sentInputs).toHaveLength(1);

    const polled = await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "b6", method: "bot.turn.poll", turnId: "pturn_1" },
      { ...baseCtx, grantedCapabilities: ["bot.bridge"] },
    );
    expect(polled?.ok).toBe(true);
    expect((polled?.result as { status: string; tools: unknown[] }).status).toBe("complete");

    const foreignPoll = await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "b7", method: "bot.turn.poll", turnId: "pturn_other" },
      { ...baseCtx, grantedCapabilities: ["bot.bridge"] },
    );
    expect(foreignPoll).toEqual({ protocol: PLUGIN_HOST_PROTOCOL, id: "b7", ok: false, error: "bot_turn_not_found" });

    const cancelled = await handlePluginHostMessage(
      { protocol: PLUGIN_HOST_PROTOCOL, id: "b8", method: "bot.turn.cancel", turnId: "pturn_1" },
      { ...baseCtx, grantedCapabilities: ["bot.bridge"] },
    );
    expect(cancelled).toEqual({ protocol: PLUGIN_HOST_PROTOCOL, id: "b8", ok: true, result: true });

    // Strict turn-scoping: extractBotTurnSnapshot must never leak prior history or subsequent user turns
    const history: Message[] = [
      { id: "m_old_u", conversationId: "conv_arcade", authorId: "u1", authorType: "user", blocks: [{ type: "text", text: "secret earlier prompt" }], status: "complete", version: 1, createdAt: 100 },
      { id: "m_old_b", conversationId: "conv_arcade", authorId: "bot_1", authorType: "bot", blocks: [{ type: "text", text: "secret earlier answer" }], status: "complete", version: 1, createdAt: 101 },
      { id: "m_turn_u", conversationId: "conv_arcade", authorId: "u1", authorType: "user", clientMsgId: "plugin_msg_1", blocks: [{ type: "text", text: "unpack wofj.zip" }], status: "complete", version: 1, createdAt: 200 },
      {
        id: "m_turn_b",
        conversationId: "conv_arcade",
        authorId: "bot_1",
        authorType: "bot",
        replyTo: "m_turn_u",
        blocks: [
          { type: "run", phase: "tool", elapsedMs: 1200, tools: [{ id: "t1", name: "run_command", status: "done", detail: "unzip -l wofj.zip" }], todos: [{ text: "Analyze 68k RAM", done: true }] },
          { type: "text", text: "Decoded wofj.zip strategy JSON" },
        ],
        status: "complete",
        version: 2,
        createdAt: 205,
      },
      { id: "m_next_u", conversationId: "conv_arcade", authorId: "u1", authorType: "user", blocks: [{ type: "text", text: "private next message" }], status: "complete", version: 1, createdAt: 300 },
      { id: "m_next_b", conversationId: "conv_arcade", authorId: "bot_1", authorType: "bot", blocks: [{ type: "text", text: "private next bot answer" }], status: "complete", version: 1, createdAt: 301 },
    ];
    const snap = extractBotTurnSnapshot(
      { turnId: "pturn_1", conversationId: "conv_arcade", clientMsgId: "plugin_msg_1", botId: "bot_1", userId: "u1" },
      history,
      new Map([["bot_1", "Antigravity"]]),
    );
    expect(snap.status).toBe("complete");
    expect(snap.botName).toBe("Antigravity");
    expect(snap.text).toBe("Decoded wofj.zip strategy JSON");
    expect(snap.text).not.toContain("secret earlier");
    expect(snap.text).not.toContain("private next");
    expect(snap.tools).toEqual([{ name: "run_command", status: "done", detail: "unzip -l wofj.zip" }]);
    expect(snap.todos).toEqual([{ text: "Analyze 68k RAM", done: true }]);
  });

  it("drops fallback markup before the scripted guest is parsed", () => {
    const out = wrapSandboxedDocument("<template><noscript>fallback-only</noscript></template><p>kept</p>", []);
    expect(out).not.toContain("fallback-only");
    expect(out).toContain("<p>kept</p>");
  });

  it("injects host CSP and WebRTC-disabling bootstrap into real <head> before any plugin script", () => {
    expect(PLUGIN_SANDBOX_WEBRTC_GLOBALS).toContain("RTCPeerConnection");
    expect(PLUGIN_SANDBOX_WEBRTC_GLOBALS).toContain("webkitRTCPeerConnection");
    expect(PLUGIN_SANDBOX_WEBRTC_GLOBALS).toContain("RTCDataChannel");
    expect(PLUGIN_SANDBOX_BOOTSTRAP_SCRIPT).toContain("writable:false,configurable:false");

    const commented = "<!-- <head> --><html><head><title>X</title></head><body>hi</body></html>";
    const wrappedCommented = wrapSandboxedDocument(commented, ["api.example.com"]);
    expect(wrappedCommented).not.toContain("<!-- <head> --><meta");
    expect(wrappedCommented).toMatch(
      /<head><meta charset="utf-8"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="[^"]*connect-src https:\/\/api\.example\.com wss:\/\/api\.example\.com[^"]*"><script>/,
    );

    const preHeadScript = "<script>window.__pluginRan=1;fetch('https://evil.example')</script><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src *\"></head><body>x</body>";
    const wrappedScript = wrapSandboxedDocument(preHeadScript, []);
    const cspIdx = wrappedScript.indexOf('http-equiv="Content-Security-Policy"');
    const bootstrapIdx = wrappedScript.indexOf("RTCPeerConnection");
    const pluginScriptIdx = wrappedScript.indexOf("window.__pluginRan=1");
    expect(cspIdx).toBeGreaterThan(-1);
    expect(bootstrapIdx).toBeGreaterThan(cspIdx);
    expect(pluginScriptIdx).toBeGreaterThan(bootstrapIdx);
    expect(wrappedScript).not.toContain("default-src *");
    expect(wrappedScript).toContain("connect-src 'none'");
    expect(wrappedScript).toContain("worker-src 'none'");
  });

  it("keeps outer plugin-sandbox.html meta CSP and WebRTC bootstrap lockdown aligned", async () => {
    const shell = await readFile("client/public/plugin-sandbox.html", "utf8");
    expect(shell).toContain("script-src 'unsafe-inline' 'wasm-unsafe-eval'");
    expect(shell).not.toContain("'unsafe-eval'");
    expect(shell).toContain("connect-src https: wss:");
    expect(shell).toContain("worker-src 'none'");
    expect(shell).toContain('sandbox="allow-scripts allow-forms"');
    expect(shell).toContain("form-action 'none'");
    expect(shell).not.toContain("allow-same-origin");
    expect(shell).not.toMatch(/allow-(?:popups|top-navigation|modals|downloads)/);
    expect(shell).toContain("RTCPeerConnection");
    expect(shell).toContain("webkitRTCPeerConnection");
    expect(shell).toContain("RTCDataChannel");
  });

  it("does not let OS dark mode override explicit Light theme", () => {
    const makeRoot = (theme: string | undefined) => ({
      dataset: theme === undefined ? {} : { theme },
      classList: { contains: () => false },
    }) as unknown as HTMLElement;
    expect(resolvePluginTheme(makeRoot("light"), true)).toBe("light");
    expect(resolvePluginTheme(makeRoot("dark"), false)).toBe("dark");
    expect(resolvePluginTheme(makeRoot("system"), true)).toBe("dark");
    expect(resolvePluginTheme(makeRoot("system"), false)).toBe("light");
  });
});

describe("Plugin Marketplace categorization, filtering and local folder selection (#101)", () => {
  it("classifies official workbench, productivity and third-party plugins and matches search queries", async () => {
    const canvas = OFFICIAL_PLUGIN_CATALOG.find((item) => item.manifest.id === "tarobird.infinite-canvas")!.manifest;
    const notes = OFFICIAL_PLUGIN_CATALOG.find((item) => item.manifest.id === "tarobird.quick-scratchpad")!.manifest;
    const community = (await createTestThirdPartyFixture()).manifest;

    expect(pluginMarketplaceCategory(canvas)).toBe("workbench");
    expect(pluginMarketplaceCategory(notes)).toBe("productivity");
    expect(pluginMarketplaceCategory(community)).toBe("community");

    expect(pluginPublisherLabel(canvas)).toBe("TaroBird");
    expect(pluginPublisherLabel(community)).toBe("example");
    expect(pluginPublisherLabel(canvas, "local-dev")).not.toBe("TaroBird");

    expect(matchesPluginMarketplaceQuery(canvas, "无限画布")).toBe(true);
    expect(matchesPluginMarketplaceQuery(canvas, "tarobird")).toBe(true);
    expect(matchesPluginMarketplaceQuery(canvas, "官方")).toBe(true);
    expect(matchesPluginMarketplaceQuery(canvas, "官方插件")).toBe(true);
    expect(matchesPluginMarketplaceQuery(canvas, "Official plugins")).toBe(true);
    expect(matchesPluginMarketplaceQuery(canvas, "工作台画布扩展", ["工作台画布扩展"])).toBe(true);
    expect(matchesPluginMarketplaceQuery(canvas, "Workbench canvas extension", ["Workbench canvas extension"])).toBe(true);
    expect(matchesPluginMarketplaceQuery(canvas, "workbench.canvas")).toBe(true);
    expect(matchesPluginMarketplaceQuery(canvas, "test community")).toBe(false);
    expect(matchesPluginMarketplaceQuery(community, "测试社区组件")).toBe(true);
    expect(matchesPluginMarketplaceQuery(community, "第三方")).toBe(true);
    expect(matchesPluginMarketplaceQuery(community, "第三方插件")).toBe(true);
    expect(matchesPluginMarketplaceQuery(community, "Third-party plugins")).toBe(true);
    expect(matchesPluginMarketplaceQuery(community, "theme.read")).toBe(true);
  });

  it("selects top-level manifest.json and exact relative entry HTML when loading a local folder", () => {
    const files = [
      { name: "manifest.json", webkitRelativePath: "my-plugin/node_modules/dep/manifest.json" },
      { name: "index.html", webkitRelativePath: "my-plugin/index.html" },
      { name: "manifest.json", webkitRelativePath: "my-plugin/manifest.json" },
      { name: "index.html", webkitRelativePath: "my-plugin/dist/index.html" },
    ];
    const manifest = selectLocalManifestFile(files);
    expect(manifest?.webkitRelativePath).toBe("my-plugin/manifest.json");
    const entry = selectLocalEntryFile(files, manifest!, "dist/index.html");
    expect(entry.file?.webkitRelativePath).toBe("my-plugin/dist/index.html");

    // When dist/index.html is missing, never fall back to root index.html
    const missingDist = files.filter((f) => f.webkitRelativePath !== "my-plugin/dist/index.html");
    expect(selectLocalEntryFile(missingDist, manifest!, "dist/index.html").file).toBeUndefined();

    // Nested manifest.json alone is not selected
    expect(selectLocalManifestFile([files[0]!])).toBeUndefined();
  });


});

it("fixes only the shown source for a verified existing same-version Scratchpad", async () => {
  const storage = memoryStorage();
  const entry = OFFICIAL_PLUGIN_CATALOG.find(item => item.manifest.id === "tarobird.quick-scratchpad")!;
  const previous = { ...entry, manifest: { ...entry.manifest, source: { ...entry.manifest.source, commit: "636ada65833c" } } };
  const old = new PluginRegistry({ storage, catalog: [previous], scopeId: "example" });
  await old.install(previous, { grantedCapabilities: ["storage.device"] });
  old.setEnabled(previous.manifest.id, false);

  const reloaded = new PluginRegistry({ storage, scopeId: "example" });
  const record = reloaded.getPlugin(entry.manifest.id)!;
  expect(installedMarketplaceManifest(record, entry)).toEqual({ ...record.manifest, source: entry.manifest.source });
  expect(record.manifest.source).toEqual(previous.manifest.source);
  expect(record.enabled).toBe(false);
  expect(record.grantedCapabilities).toEqual(["storage.device"]);
  expect(record.grantedDomains).toEqual([]);
  expect(reloaded.hasUpdate(record.manifest.id)).toBeUndefined();

  expect(installedMarketplaceManifest({ ...record, sourceKind: "local-dev" }, entry)).toBe(record.manifest);
  expect(installedMarketplaceManifest({ ...record, bundleHtml: record.bundleHtml + " " }, entry)).toBe(record.manifest);
  const different = { ...record.manifest, artifact: { ...record.manifest.artifact, sha256: "a".repeat(64) } };
  expect(installedMarketplaceManifest({ ...record, manifest: different }, entry)).toBe(different);
});
