import { generateKeyPairSync } from "node:crypto";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  backend: undefined as undefined | { browser: () => Promise<void> },
  hubPublicKey: "" as string | undefined,
  clearHostWakeConfig: vi.fn<(hostId: string) => Promise<void>>(),
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }));
vi.mock("../src/local-reset.js", () => ({ completeLocalReset: async (backend: { browser: () => Promise<void> }) => { mocks.backend = backend; } }));
vi.mock("../src/storage.js", () => ({ cache: {
  identity: async () => (mocks.hubPublicKey ? { hubPublicKey: mocks.hubPublicKey } : undefined),
  workbenchBrowserScopes: async () => [],
  pendingReset: async () => undefined,
  finishReset: async () => undefined,
} }));
vi.mock("../src/share-inbox.js", () => ({ clearShareInbox: async () => undefined }));
vi.mock("../src/notifications.js", () => ({ clearLocalPush: async () => undefined }));
vi.mock("../src/native.js", () => ({ deleteNativeIdentity: async () => undefined }));
vi.mock("../src/workbench-reset.js", () => ({ clearLocalBrowserData: async () => undefined }));
vi.mock("../src/host-wake.js", () => ({ clearHostWakeConfig: mocks.clearHostWakeConfig }));

const { LocalReset } = await import("../src/LocalReset.js");
const { runtimeHostId } = await import("../src/runtime-host-id.js");

const hubKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
let root: Root | undefined;

async function resetBackend() {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("navigator", {});
  root = createRoot(dom.document.getElementById("root") as unknown as HTMLElement);
  await act(async () => { root!.render(createElement(LocalReset, { complete: () => undefined })); });
  expect(mocks.backend).toBeDefined();
  return mocks.backend!;
}

describe("LocalReset Wake on Send cleanup", () => {
  beforeEach(() => {
    mocks.backend = undefined;
    mocks.clearHostWakeConfig.mockReset();
  });
  afterEach(async () => {
    if (root) await act(async () => { root!.unmount(); });
    root = undefined;
    vi.unstubAllGlobals();
  });

  it("fails the cleanup step when the native wake clear fails, so reset never reports success with the token left behind", async () => {
    mocks.hubPublicKey = hubKey;
    mocks.clearHostWakeConfig.mockRejectedValue(new Error("host_wake_vault_unavailable"));
    const backend = await resetBackend();
    await expect(backend.browser()).rejects.toThrow("host_wake_vault_unavailable");
    expect(mocks.clearHostWakeConfig).toHaveBeenCalledWith(runtimeHostId(hubKey));
  });

  it("skips only a malformed legacy Hub key, which has no wake slot", async () => {
    mocks.hubPublicKey = "not-a-hub-key";
    const backend = await resetBackend();
    await expect(backend.browser()).resolves.toBeUndefined();
    expect(mocks.clearHostWakeConfig).not.toHaveBeenCalled();
  });
});
