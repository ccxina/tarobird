import "fake-indexeddb/auto";
import { openDB } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance, restoreAppearance } from "../src/appearance.js";
import { HostRegistry } from "../src/host-registry.js";
import { ClientCache, defaultPreferences } from "../src/storage.js";

const replyColors = ["plain", "simple", "sunrise", "peach", "luminous"] as const;
const mirrorKey = "tarocub-appearance";

describe("device-local reply color preferences", () => {
  it.each(["registry", "legacy cache"] as const)("round-trips choices and loads older settings in the %s", async store => {
    const databaseName = "reply-colors-" + crypto.randomUUID();
    const preferences = store === "registry" ? new HostRegistry(databaseName) : new ClientCache(databaseName);
    try {
      expect((await preferences.preferences()).replyColors).toBe("simple");

      for (const choice of replyColors) {
        await preferences.savePreferences({ ...defaultPreferences, replyColors: choice });
        expect((await preferences.preferences()).replyColors).toBe(choice);
      }

      const db = await openDB(databaseName);
      try {
        const older = { theme: "dark", fontSize: 18 };
        for (const stored of [older, { ...older, replyColors: "retired" }, { ...older, replyColors: null }]) {
          if (store === "registry") await db.put("meta", JSON.stringify(stored), "preferences");
          else await db.put("settings", stored, "preferences");
          expect(await preferences.preferences()).toMatchObject({ ...older, replyColors: "simple" });
        }
      } finally {
        db.close();
      }
    } finally {
      preferences.close();
    }
  });
});

describe("startup reply colors", () => {
  const dataset: DOMStringMap = {};
  const mirror = new Map<string, string>();
  beforeEach(() => {
    mirror.clear();
    vi.stubGlobal("document", { documentElement: { dataset }, querySelector: () => null });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => mirror.get(key) ?? null,
      setItem: (key: string, value: string) => mirror.set(key, value),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("applies the current preference and restores every saved choice on startup", () => {
    for (const choice of replyColors) {
      applyAppearance({ ...defaultPreferences, replyColors: choice });
      expect(dataset.replyColors).toBe(choice);
      expect(JSON.parse(mirror.get(mirrorKey)!)).toMatchObject({ replyColors: choice });
      delete dataset.replyColors;
      restoreAppearance();
      expect(dataset.replyColors).toBe(choice);
    }
  });

  it("falls back for absent, legacy, invalid, or blocked startup data", () => {
    for (const saved of [null, '{"theme":"dark"}', '{"theme":"light","replyColors":"retired"}', "invalid JSON"]) {
      if (saved !== null) mirror.set(mirrorKey, saved);
      dataset.replyColors = "luminous";
      restoreAppearance();
      expect(dataset.replyColors).toBe("simple");
    }
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("storage blocked"); },
      setItem: () => { throw new Error("storage blocked"); },
    });
    applyAppearance({ ...defaultPreferences, replyColors: "peach" });
    expect(dataset.replyColors).toBe("peach");
    restoreAppearance();
    expect(dataset.replyColors).toBe("simple");
  });
});
