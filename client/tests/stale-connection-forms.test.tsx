import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubConnection } from "../src/connection.js";
import { setLocale } from "../src/i18n.js";

const mocks = vi.hoisted(() => ({
  hubFetch: vi.fn(),
  createIdentity: vi.fn(),
  deleteNativeIdentity: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" } }));
vi.mock("../src/native.js", () => ({
  nativePlatform: () => "web",
  deleteNativeIdentity: mocks.deleteNativeIdentity,
}));
vi.mock("../src/transport.js", () => ({
  hubFetch: mocks.hubFetch,
  usesPinnedTransport: () => false,
}));
vi.mock("../src/identity.js", async () => {
  const actual = await vi.importActual<typeof import("../src/identity.js")>("../src/identity.js");
  return {
    ...actual,
    createIdentity: mocks.createIdentity,
    randomNonce: () => "fixture-nonce-12345678901234567890123456789012",
  };
});
vi.mock("../src/CloudMembershipSettings.js", () => ({
  CloudAccountEntry: () => null,
}));
vi.mock("../src/HostRoutesStatus.js", () => ({
  HostRoutesStatus: () => null,
  hostEntries: () => [],
  useHostRoutesView: () => undefined,
}));
vi.mock("../src/RepairHostRoute.js", () => ({
  RepairHostRoute: () => null,
}));

import { Pairing } from "../src/Pairing.js";
import { RoutesEditor } from "../src/RoutesEditor.js";

const HUB_KEY_A = btoa(
  String.fromCharCode(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00, ...Array<number>(32).fill(11)),
);

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  vi.resetAllMocks();
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.defineProperty(dom.HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("Element", dom.Element);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("Event", dom.Event);
  vi.stubGlobal("location", { origin: "https://hub-a.example", hash: "", pathname: "/", search: "" });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  setLocale("zh");
  container = document.getElementById("root")!;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  setLocale("zh");
});

function makeRoutesConnection(updateRoutes: HubConnection["updateRoutes"]): HubConnection {
  return {
    identity: {
      deviceId: "device_phone_a",
      name: "Test Phone",
      publicKey: "device_pub_a",
      hubPublicKey: HUB_KEY_A,
      routes: [{ name: "Direct", url: "https://hub-a.example" }],
    },
    state: {
      status: "offline",
      bots: [],
      avatars: [],
      outbox: 0,
      cacheRevision: 0,
    },
    isReadOnly: false,
    subscribe: () => () => {},
    resume: () => {},
    updateRoutes,
  } as unknown as HubConnection;
}

describe("RoutesEditor local save error mapping (issue #754)", () => {
  it.each([
    {
      label: "QuotaExceededError DOMException",
      error: () => new DOMException("The quota has been exceeded.", "QuotaExceededError"),
      expectedSubstring: "本机存储空间不足",
      forbidden: [/The quota has been exceeded/, /连接中断，正在自动重试/],
    },
    {
      label: "unmapped deployment_routes_mismatch code",
      error: () => new Error("deployment_routes_mismatch"),
      expectedSubstring: "保存失败",
      forbidden: [/deployment_routes_mismatch/, /连接中断，正在自动重试/],
    },
    {
      label: "routes_changed conflict",
      error: () => new Error("routes_changed"),
      expectedSubstring: "主机线路刚刚更新",
      forbidden: [/routes_changed/, /连接中断，正在自动重试/],
    },
  ])("maps $label without raw codes, English browser text, or auto-retry fallback", async ({ error, expectedSubstring, forbidden }) => {
    const updateRoutes = vi.fn().mockRejectedValue(error());
    const connection = makeRoutesConnection(updateRoutes);

    await act(async () => {
      root.render(createElement(RoutesEditor, { connection }));
    });

    const editButton = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("编辑线路"));
    expect(editButton).toBeTruthy();
    await act(async () => {
      editButton!.click();
    });

    const form = container.querySelector("form.routes-editor");
    expect(form).toBeTruthy();
    await act(async () => {
      form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateRoutes).toHaveBeenCalledOnce();
    const alert = container.querySelector("p[role='alert'].error-text");
    expect(alert?.textContent).toContain(expectedSubstring);
    for (const pattern of forbidden) {
      expect(alert?.textContent).not.toMatch(pattern);
    }
  });
});

describe("Pairing local submission error mapping (issue #754)", () => {
  it.each([
    {
      label: "QuotaExceededError DOMException",
      error: () => new DOMException("The quota has been exceeded.", "QuotaExceededError"),
      expectedSubstring: "本机存储空间不足",
      forbidden: [/The quota has been exceeded/, /连接中断，正在自动重试/],
    },
    {
      label: "unmapped invalid_host_name code",
      error: () => new Error("invalid_host_name"),
      expectedSubstring: "连接失败",
      forbidden: [/invalid_host_name/, /连接中断，正在自动重试/],
    },
    {
      label: "unmapped host_registry_lock_unavailable code",
      error: () => new Error("host_registry_lock_unavailable"),
      expectedSubstring: "连接失败",
      forbidden: [/host_registry_lock_unavailable/, /连接中断，正在自动重试/],
    },
  ])("maps $label without raw codes, English browser text, or auto-retry fallback", async ({ error, expectedSubstring, forbidden }) => {
    mocks.hubFetch.mockResolvedValue(Response.json({ ok: true, publicKey: HUB_KEY_A, pairingInvites: 1 }));
    mocks.createIdentity.mockResolvedValue({
      deviceId: "device_new",
      name: "Browser",
      publicKey: "pub_new",
      routes: [{ name: "Direct", url: "https://hub-a.example" }],
    });
    const save = vi.fn().mockRejectedValue(error());

    await act(async () => {
      root.render(
        createElement(Pairing, {
          connected: () => {},
          save,
          browserImport: {
            serial: 1,
            payload: {
              v: 1,
              kind: "connect",
              hubPublicKey: HUB_KEY_A,
              invite: "inv_test_token_123",
              routes: [{ name: "Direct", url: "https://hub-a.example" }],
            },
          },
        }),
      );
    });

    const form = container.querySelector("form");
    expect(form).toBeTruthy();
    await act(async () => {
      form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(save).toHaveBeenCalledOnce();
    const alert = container.querySelector("p[role='alert'].error-text");
    expect(alert?.textContent).toContain(expectedSubstring);
    for (const pattern of forbidden) {
      expect(alert?.textContent).not.toMatch(pattern);
    }
  });
});
