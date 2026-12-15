import { afterEach, expect, it, vi } from "vitest";
import { clearHostWakeConfig, loadHostWakeMetadata, resetHostWakeStoreForTests } from "../src/host-wake.js";

const native = vi.hoisted(() => ({
  capabilities: vi.fn(async () => ({ available: true })),
  load: vi.fn(async (_input: { hostId: string }) => ({ configured: false, hasToken: false })),
  clear: vi.fn(async (_input: { hostId: string }) => {}),
  thenAccessed: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true, isPluginAvailable: (name: string) => name === "HostWake" },
  registerPlugin: (name: string) => name !== "HostWake" ? {} : new Proxy(native, {
    get(target, prop) {
      // Capacitor synthesizes a method for every unknown property, including
      // "then". Fail synchronously here instead of hanging the test on a promise.
      if (prop === "then") { native.thenAccessed(); throw new Error("unexpected plugin assimilation"); }
      return Reflect.get(target, prop);
    },
  }),
}));
vi.mock("../src/desktop-bridge.js", () => ({ isElectron: () => false }));

const hostId = "hub_" + "a".repeat(64);
afterEach(() => { resetHostWakeStoreForTests(); vi.clearAllMocks(); });

it("loads and clears the native wake config without treating a Capacitor plugin as a promise", async () => {
  const metadata = await loadHostWakeMetadata(hostId);
  await clearHostWakeConfig(hostId);
  expect(native.thenAccessed).not.toHaveBeenCalled();
  expect(metadata).toEqual({ configured: false, hasToken: false });
  expect(native.capabilities).toHaveBeenCalledTimes(1);
  expect(native.load).toHaveBeenCalledWith({ hostId });
  expect(native.clear).toHaveBeenCalledWith({ hostId });
});

it("does not report successful host removal when native wake cleanup fails", async () => {
  native.clear.mockRejectedValueOnce(new Error("wake_clear_failed"));
  await expect(clearHostWakeConfig(hostId)).rejects.toThrow("wake_clear_failed");
  await clearHostWakeConfig(hostId);
  expect(native.clear).toHaveBeenCalledTimes(2);
});
