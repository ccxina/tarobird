import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenJoin, ScreenStatus } from "../../src/client-protocol/remote-screen.js";
import type { HubConnection } from "../src/connection.js";
import { setLocale, t } from "../src/i18n.js";
import {
  SCREEN_FULLSCREEN_SHORTCUTS_HINT_KEY,
  SCREEN_FULLSCREEN_SHORTCUTS_KEY,
  readFullscreenShortcutsEnabled,
  readFullscreenShortcutsHintDismissed,
  writeFullscreenShortcutsEnabled,
  writeFullscreenShortcutsHintDismissed,
} from "../src/screen-fullscreen-shortcut-prefs.js";

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => undefined),
  electron: true,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
  registerPlugin: () => ({}),
}));
vi.mock("../src/desktop-bridge.js", () => ({
  isElectron: () => bridge.electron,
  isDesktop: () => bridge.electron,
  invoke: (command: string, args?: Record<string, unknown>) => bridge.invoke(command, args),
}));
vi.mock("../src/mobile-screen-viewer-transport.js", () => ({
  isMobileScreenApp: () => false,
  mobileScreenViewerTransport: () => { throw new Error("mobile_unused"); },
  screenViewerFlight: async () => undefined,
}));

import { RemoteScreenPanel } from "../src/RemoteScreenPanel.js";
import { RemoteScreenViewer } from "../src/remote-screen-viewer.js";
import { SCREEN_ESCAPE_HOLD_EXIT_MS, useScreenFullscreen } from "../src/use-screen-fullscreen.js";

const cleanups: Array<() => void> = [];

function makeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() { return map.size; },
  };
}

function setupDom({ platform = "win32" }: { platform?: "win32" | "darwin" } = {}) {
  const { window, document } = parseHTML("<!doctype html><html><body><div id=\"root\"></div></body></html>");
  const storage = makeStorage();
  const keyboardLock = vi.fn(async () => undefined);
  const keyboardUnlock = vi.fn();
  let hasFocus = true;
  let fullscreenElement: Element | null = null;

  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => hasFocus });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreenElement });
  Object.defineProperty(document, "exitFullscreen", {
    configurable: true,
    value: async () => {
      fullscreenElement = null;
      document.dispatchEvent(new window.Event("fullscreenchange"));
    },
  });

  // Polyfill element.requestFullscreen and canvas.focus/getContext in linkedom.
  (window.HTMLElement.prototype as unknown as Record<string, unknown>).requestFullscreen = async function (this: Element) {
    fullscreenElement = this;
    document.dispatchEvent(new window.Event("fullscreenchange"));
  };
  const origFocus = window.HTMLElement.prototype.focus;
  window.HTMLElement.prototype.focus = function (this: HTMLElement) {
    Object.defineProperty(document, "activeElement", { configurable: true, value: this });
    if (origFocus) {
      try { origFocus.call(this); } catch { /* noop */ }
    }
    this.dispatchEvent(new window.Event("focus"));
  };
  (window.HTMLCanvasElement.prototype as unknown as Record<string, unknown>).getContext = () => ({ drawImage() {} });
  (window.HTMLCanvasElement.prototype as unknown as Record<string, unknown>).getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360, right: 640, bottom: 360 });

  const origin = "tarobot://app";
  Object.defineProperty(window, "location", { configurable: true, value: { origin, protocol: "tarobot:", hostname: "app" } });
  Object.defineProperty(window, "tarobotDesktop", {
    configurable: true,
    value: { version: 1, engine: "electron", platform, invoke: bridge.invoke, openSocket: vi.fn(), on: () => () => {} },
  });
  const fakeNavigator = { keyboard: { lock: keyboardLock, unlock: keyboardUnlock } };
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(window, "navigator", { configurable: true, writable: true, value: fakeNavigator });

  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("localStorage", storage);
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: fakeNavigator });
  cleanups.push(() => {
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
  });
  vi.stubGlobal("location", window.location);
  vi.stubGlobal("Element", window.Element);
  vi.stubGlobal("HTMLElement", window.HTMLElement);
  vi.stubGlobal("HTMLButtonElement", window.HTMLButtonElement);
  vi.stubGlobal("Node", window.Node);
  vi.stubGlobal("Event", window.Event);
  vi.stubGlobal("KeyboardEvent", window.KeyboardEvent);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("VideoDecoder", Object.assign(
    class {
      state = "configured";
      configure() {}
      decode() {}
      close() { this.state = "closed"; }
    },
    { isConfigSupported: async () => ({ supported: true }) },
  ));
  vi.stubGlobal("EncodedVideoChunk", class { constructor(_init: unknown) {} });
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  const container = document.getElementById("root")!;
  const root: Root = createRoot(container);
  cleanups.push(() => {
    act(() => { root.unmount(); });
  });

  return {
    window,
    document,
    container,
    root,
    storage,
    keyboardLock,
    keyboardUnlock,
    setHasFocus: (v: boolean) => { hasFocus = v; },
    setFullscreenEl: (el: Element | null) => { fullscreenElement = el; },
  };
}

function makeConnection(targetPlatform: "macos" | "windows"): {
  connection: HubConnection;
  join: ScreenJoin;
  status: ScreenStatus;
} {
  const display = { id: "d1", nativeId: "1", name: "Main", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const };
  const status: ScreenStatus = {
    supported: true,
    enabled: true,
    canManage: true,
    permission: "control",
    desktop: {
      desktopId: "desk_1",
      instanceId: "inst_1",
      loginSession: "sess_1",
      platform: targetPlatform,
      capture: "granted",
      accessibility: true,
      locked: false,
      displays: [display],
    },
    sessions: [],
    serverTime: 1000,
  };
  const join: ScreenJoin = {
    session: {
      id: "screen_ui_1",
      desktopId: "desk_1",
      deviceId: "dev_1",
      deviceName: "Viewer",
      generation: "gen_ui_1",
      display,
      controlAllowed: true,
      state: "viewing",
      createdAt: 1000,
    },
    controlTicket: "c".repeat(43),
    mediaTicket: "m".repeat(43),
    expiresAt: 31_000,
    serverTime: 1000,
  };
  const connection = {
    // The panel keys the per-Host sound preference (#761) by the Hub identity.
    identity: { hubPublicKey: "synthetic-host" },
    state: { status: "online", screenAvailable: true, screenQualityAvailable: false, screenFlightAvailable: false, screenAdaptiveAvailable: false },
    subscribe: () => () => {},
    screenStatus: vi.fn(async () => status),
    screenOpen: vi.fn(async () => ({ join, network: { url: "https://127.0.0.1:8443", publicKey: "a".repeat(59) + "=" } })),
    screenStop: vi.fn(async () => undefined),
  } as unknown as HubConnection;
  return { connection, join, status };
}

beforeEach(() => {
  setLocale("zh");
  bridge.electron = true;
  bridge.invoke.mockReset();
});

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLocale("zh");
});

describe("Fullscreen shortcut preferences, Keyboard Lock, and UI", () => {
  it("persists the setting (default ON) and one-time hint dismissal in localStorage", () => {
    const dom = setupDom({ platform: "win32" });
    expect(readFullscreenShortcutsEnabled()).toBe(true);
    expect(readFullscreenShortcutsHintDismissed()).toBe(false);
    writeFullscreenShortcutsEnabled(false);
    expect(dom.storage.getItem(SCREEN_FULLSCREEN_SHORTCUTS_KEY)).toBe("false");
    expect(readFullscreenShortcutsEnabled()).toBe(false);
    writeFullscreenShortcutsHintDismissed(true);
    expect(dom.storage.getItem(SCREEN_FULLSCREEN_SHORTCUTS_HINT_KEY)).toBe("true");
    expect(readFullscreenShortcutsHintDismissed()).toBe(true);
  });

  it("RemoteScreenPanel defaults the setting ON, engages Keyboard Lock & native shortcuts only when fullscreen+controlling+focused, and shows a dismissible one-time hint", async () => {
    const dom = setupDom({ platform: "win32" });
    const { connection, join } = makeConnection("macos");
    const portMessages: Array<Record<string, unknown>> = [];
    const fakePort = {
      onmessage: undefined as ((e: { data: unknown }) => void) | undefined,
      postMessage: vi.fn((msg: Record<string, unknown>) => { portMessages.push(msg); }),
      start() {},
      close() {},
    };

    bridge.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "screen_viewer_shortcut_status") {
        return { supported: true, platform: "win32", permission: "not-required", accessibility: true, inputMonitoring: true, active: false };
      }
      if (command === "screen_viewer_open") {
        const channelId = String(args?.channelId ?? "");
        queueMicrotask(() => {
          const event = new dom.window.Event("message");
          Object.defineProperties(event, {
            source: { value: dom.window },
            origin: { value: dom.window.location.origin },
            data: { value: { type: "tarobot:screen-port:v1", channelId, sessionId: join.session.id } },
            ports: { value: [fakePort] },
          });
          dom.window.dispatchEvent(event);
        });
        return { sessionId: join.session.id };
      }
      return null;
    });

    await act(async () => {
      dom.root.render(createElement(RemoteScreenPanel, { connection, hostName: "Mac mini", visible: true, close: () => {} }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Open "More" popover and verify the toggle defaults ON and shows Win→Mac mappings.
    const moreBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="屏幕更多操作"]')!;
    await act(async () => { moreBtn.click(); });
    const checkbox = dom.container.querySelector<HTMLInputElement>('.screen-shortcut-setting input[type="checkbox"]')!;
    expect(checkbox).toBeTruthy();
    expect(checkbox.checked).toBe(true);
    expect(dom.container.textContent).toContain("全屏时把系统快捷键发给被控电脑");
    expect(dom.container.textContent).toContain("Alt+Tab");
    expect(dom.container.textContent).toContain("⌘Tab");
    expect(dom.container.textContent).toContain("⌘Space");
    expect(dom.container.textContent).toContain("⌘Q");

    // Connect and start control (NOT fullscreen yet) -> Keyboard Lock MUST NOT engage and hint MUST NOT appear.
    const connectBtn = [...dom.container.querySelectorAll("button")].find(b => b.textContent === "连接屏幕")!;
    await act(async () => { connectBtn.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => {
      fakePort.onmessage?.({ data: { type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } } });
      fakePort.onmessage?.({ data: { type: "frame-ready", sessionId: join.session.id, generation: join.session.generation, streamGeneration: 1, frameSequence: 1, expiresAt: Date.now() + 2000 } });
    });

    // Enter fullscreen first (viewing only, NOT controlling) -> Keyboard Lock still NOT engaged!
    const fullscreenBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="全屏"]')!;
    await act(async () => { fullscreenBtn.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(dom.container.querySelector(".remote-screen-panel")?.className).toContain("screen-fullscreen");
    expect(dom.keyboardLock).not.toHaveBeenCalled();
    expect(dom.container.querySelector(".screen-shortcut-hint")).toBeNull();

    // Start control while in fullscreen -> Keyboard Lock engages, native capture enabled, one-time hint appears!
    const startBtn = dom.container.querySelector<HTMLButtonElement>('button[data-screen-control="start"]')!;
    expect(startBtn.disabled).toBe(false);
    await act(async () => {
      startBtn.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
      startBtn.click();
      await Promise.resolve();
      fakePort.onmessage?.({ data: { type: "stream", streamGeneration: 2, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } } });
      fakePort.onmessage?.({
        data: {
          type: "state",
          session: { ...join.session, state: "controlling" },
          streamGeneration: 2,
          serverTime: 1000,
          lease: { id: "l".repeat(43), challenge: "c".repeat(43), expiresAt: 7000, challengeExpiresAt: 4000 },
        },
      });
      fakePort.onmessage?.({ data: { type: "frame-ready", sessionId: join.session.id, generation: join.session.generation, streamGeneration: 2, frameSequence: 2, expiresAt: 3000 } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain("停止控制");
    expect(dom.document.activeElement).toBe(dom.container.querySelector("canvas"));
    expect((navigator as Navigator & { keyboard?: { lock?: unknown } }).keyboard?.lock).toBe(dom.keyboardLock);
    expect(portMessages.filter(m => m.type === "fullscreen-shortcuts")).toEqual([{ type: "fullscreen-shortcuts", enabled: true, sessionId: join.session.id, generation: join.session.generation }]);
    expect(dom.keyboardLock).toHaveBeenCalledTimes(1);
    const hint = dom.container.querySelector(".screen-shortcut-hint")!;
    expect(hint).toBeTruthy();
    expect(hint.textContent).toContain("全屏控制时，系统快捷键会发给被控电脑");
    expect(hint.textContent).toContain("Ctrl+Alt+Shift+Esc");

    // Dismiss one-time hint -> persisted and hidden.
    const gotItBtn = [...hint.querySelectorAll("button")].find(b => b.textContent === "知道了")!;
    await act(async () => { gotItBtn.click(); });
    expect(dom.container.querySelector(".screen-shortcut-hint")).toBeNull();
    expect(readFullscreenShortcutsHintDismissed()).toBe(true);

    // End-to-end native Alt+Tab from Windows hook -> remapped to ⌘Tab through RemoteScreenPanel + RemoteScreenViewer!
    await act(async () => {
      fakePort.onmessage?.({ data: { type: "shortcut-key", code: "AltLeft", down: true, repeat: false, modifiers: 2 } });
      fakePort.onmessage?.({ data: { type: "shortcut-key", code: "Tab", down: true, repeat: false, modifiers: 2 } });
      fakePort.onmessage?.({ data: { type: "shortcut-key", code: "Tab", down: false, repeat: false, modifiers: 2 } });
      fakePort.onmessage?.({ data: { type: "shortcut-key", code: "AltLeft", down: false, repeat: false, modifiers: 0 } });
      await Promise.resolve();
    });
    const sentKeys = portMessages
      .filter(m => m.type === "input" && (m.event as { kind?: string })?.kind === "key")
      .map(m => {
        const ev = m.event as { code: string; down: boolean };
        return `${ev.down ? "+" : "-"}${ev.code}`;
      });
    expect(sentKeys).toEqual(["+AltLeft", "-AltLeft", "+MetaLeft", "+Tab", "-Tab", "-MetaLeft"]);

    // A failed native capture (e.g. its queue overflowed) may have lost key-ups, so held keys are lifted.
    await act(async () => {
      fakePort.onmessage?.({ data: { type: "shortcut-key", code: "AltLeft", down: true, repeat: false, modifiers: 2 } });
      fakePort.onmessage?.({ data: { type: "shortcut-capture-state", active: false, reason: "screen_shortcut_failed" } });
      await Promise.resolve();
    });
    const keysAfterFailure = portMessages
      .filter(m => m.type === "input" && (m.event as { kind?: string })?.kind === "key")
      .map(m => {
        const ev = m.event as { code: string; down: boolean };
        return `${ev.down ? "+" : "-"}${ev.code}`;
      })
      .slice(sentKeys.length);
    expect(keysAfterFailure).toEqual(["+AltLeft", "-AltLeft"]);

    // Window blur keeps the lease (#777) but pauses input: native capture and Keyboard Lock
    // stop and nothing is released; focus back resumes input and re-engages capture.
    const releasesBeforeBlur = portMessages.filter(m => m.type === "release").length;
    const unlocksBeforeBlur = dom.keyboardUnlock.mock.calls.length;
    await act(async () => {
      dom.setHasFocus(false);
      dom.window.dispatchEvent(new dom.window.Event("blur"));
      await Promise.resolve();
    });
    expect(portMessages.filter(m => m.type === "release").length).toBe(releasesBeforeBlur);
    expect(portMessages.filter(m => m.type === "fullscreen-shortcuts").at(-1)).toMatchObject({ enabled: false });
    expect(dom.keyboardUnlock.mock.calls.length).toBeGreaterThan(unlocksBeforeBlur);
    expect(dom.container.textContent).toContain("已暂停输入，点击画面继续");
    await act(async () => {
      dom.setHasFocus(true);
      dom.window.dispatchEvent(new dom.window.Event("focus"));
      await Promise.resolve();
    });
    expect(dom.container.textContent).not.toContain("已暂停输入，点击画面继续");
    expect(portMessages.filter(m => m.type === "fullscreen-shortcuts").at(-1)).toMatchObject({ enabled: true });
    expect(portMessages.filter(m => m.type === "release").length).toBe(releasesBeforeBlur);

    // Toggling the setting OFF while in fullscreen control immediately unlocks Keyboard Lock & stops capture.
    const toggle = dom.container.querySelector<HTMLInputElement>('.screen-shortcut-setting input[type="checkbox"]')!;
    await act(async () => {
      toggle.checked = false;
      toggle.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(toggle.checked).toBe(false);
    expect(readFullscreenShortcutsEnabled()).toBe(false);
    expect(dom.keyboardUnlock).toHaveBeenCalled();
    expect(portMessages.at(-1)).toMatchObject({ type: "fullscreen-shortcuts", enabled: false });

    // Exiting fullscreen remains clean.
    const exitFsBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="退出全屏"]')!;
    await act(async () => { exitFsBtn.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(dom.container.querySelector(".remote-screen-panel")?.className).not.toContain("screen-fullscreen");
  });

  it("shows macOS Accessibility and Input Monitoring permission guidance and links to System Settings when missing", async () => {
    const dom = setupDom({ platform: "darwin" });
    const { connection } = makeConnection("windows");

    bridge.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "screen_viewer_shortcut_status") {
        return { supported: true, platform: "darwin", permission: "missing", accessibility: false, inputMonitoring: false, active: false };
      }
      if (command === "screen_viewer_shortcut_permission") {
        return { supported: true, platform: "darwin", permission: "missing", accessibility: args?.kind === "accessibility", inputMonitoring: args?.kind === "input-monitoring", active: false, requested: true, opened: true };
      }
      return null;
    });

    await act(async () => {
      dom.root.render(createElement(RemoteScreenPanel, { connection, hostName: "Windows PC", visible: true, close: () => {} }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const moreBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="屏幕更多操作"]')!;
    await act(async () => { moreBtn.click(); await Promise.resolve(); });

    expect(dom.container.textContent).toContain("辅助功能");
    expect(dom.container.textContent).toContain("输入监控");
    const axBtn = [...dom.container.querySelectorAll("button")].find(b => b.textContent === "打开辅助功能设置")!;
    const imBtn = [...dom.container.querySelectorAll("button")].find(b => b.textContent === "打开输入监控设置")!;
    expect(axBtn).toBeTruthy();
    expect(imBtn).toBeTruthy();

    await act(async () => { axBtn.click(); await Promise.resolve(); });
    expect(bridge.invoke).toHaveBeenCalledWith("screen_viewer_shortcut_permission", { kind: "accessibility" });
  });

  it("fullscreen hint macOS permission buttons prevent mousedown canvas blur, invoke permission IPC, and keep error text visible after releaseControl", async () => {
    const dom = setupDom({ platform: "darwin" });
    const { connection, join } = makeConnection("windows");
    const fakePort = {
      onmessage: undefined as ((e: { data: unknown }) => void) | undefined,
      postMessage: vi.fn(),
      start() {},
      close() {},
    };
    let shouldFailPermission = false;

    bridge.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "desktop_window_read") {
        return { fullscreen: true, fullscreenTransitioning: false };
      }
      if (command === "screen_viewer_shortcut_status") {
        return { supported: true, platform: "darwin", permission: "missing", accessibility: false, inputMonitoring: false, active: false };
      }
      if (command === "screen_viewer_shortcut_permission") {
        if (shouldFailPermission) throw new Error("screen_permission_settings_failed");
        return { supported: true, platform: "darwin", permission: "missing", accessibility: false, inputMonitoring: false, active: false, requested: true, opened: true };
      }
      if (command === "screen_viewer_open") {
        const channelId = String(args?.channelId ?? "");
        queueMicrotask(() => {
          const event = new dom.window.Event("message");
          Object.defineProperties(event, {
            source: { value: dom.window },
            origin: { value: dom.window.location.origin },
            data: { value: { type: "tarobot:screen-port:v1", channelId, sessionId: join.session.id } },
            ports: { value: [fakePort] },
          });
          dom.window.dispatchEvent(event);
        });
        return { sessionId: join.session.id };
      }
      return null;
    });

    await act(async () => {
      dom.root.render(createElement(RemoteScreenPanel, { connection, hostName: "Windows PC", visible: true, close: () => {} }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const connectBtn = [...dom.container.querySelectorAll("button")].find(b => b.textContent === "连接屏幕")!;
    await act(async () => { connectBtn.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => {
      fakePort.onmessage?.({ data: { type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } } });
      fakePort.onmessage?.({ data: { type: "frame-ready", sessionId: join.session.id, generation: join.session.generation, streamGeneration: 1, frameSequence: 1, expiresAt: Date.now() + 2000 } });
    });

    const fullscreenBtn = dom.container.querySelector<HTMLButtonElement>('button[aria-label="全屏"]')!;
    await act(async () => { fullscreenBtn.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    const startControl = async (streamGen: number) => {
      const startBtn = dom.container.querySelector<HTMLButtonElement>('button[data-screen-control="start"]')!;
      await act(async () => {
        startBtn.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
        startBtn.click();
        await Promise.resolve();
        fakePort.onmessage?.({ data: { type: "stream", streamGeneration: streamGen, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1280, height: 720, contentRect: { x: 0, y: 0, width: 1280, height: 720 } } });
        fakePort.onmessage?.({
          data: {
            type: "state",
            session: { ...join.session, state: "controlling" },
            streamGeneration: streamGen,
            serverTime: 1000,
            lease: { id: "l".repeat(43), challenge: "c".repeat(43), expiresAt: 7000, challengeExpiresAt: 4000 },
          },
        });
        fakePort.onmessage?.({ data: { type: "frame-ready", sessionId: join.session.id, generation: join.session.generation, streamGeneration: streamGen, frameSequence: streamGen, expiresAt: 3000 } });
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await startControl(2);
    const canvas = dom.container.querySelector("canvas")!;
    const hint = dom.container.querySelector(".screen-shortcut-hint")!;
    expect(hint).toBeTruthy();

    // Simulate real browser mousedown -> conditional canvas blur -> click on Accessibility button.
    const axBtn = [...hint.querySelectorAll("button")].find(b => b.textContent === "打开辅助功能设置")!;
    expect(axBtn).toBeTruthy();
    await act(async () => {
      const md = new dom.window.Event("mousedown", { bubbles: true, cancelable: true });
      axBtn.dispatchEvent(md);
      expect(md.defaultPrevented).toBe(true);
      if (!md.defaultPrevented) canvas.dispatchEvent(new dom.window.Event("blur"));
      expect(dom.container.contains(axBtn)).toBe(true);
      axBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bridge.invoke).toHaveBeenCalledWith("screen_viewer_shortcut_permission", { kind: "accessibility" });

    // Re-enter control and simulate Input Monitoring click where System Settings fails to open.
    await startControl(3);
    shouldFailPermission = true;
    const hint2 = dom.container.querySelector(".screen-shortcut-hint")!;
    const imBtn = [...hint2.querySelectorAll("button")].find(b => b.textContent === "打开输入监控设置")!;
    expect(imBtn).toBeTruthy();
    await act(async () => {
      const md = new dom.window.Event("mousedown", { bubbles: true, cancelable: true });
      imBtn.dispatchEvent(md);
      expect(md.defaultPrevented).toBe(true);
      if (!md.defaultPrevented) canvas.dispatchEvent(new dom.window.Event("blur"));
      imBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bridge.invoke).toHaveBeenCalledWith("screen_viewer_shortcut_permission", { kind: "input-monitoring" });
    // Control was released, yet the error message stays visible inside the fullscreen hint banner!
    expect(dom.container.textContent).toContain("开始控制");
    const errorHint = dom.container.querySelector(".screen-shortcut-hint")!;
    expect(errorHint).toBeTruthy();
    expect(errorHint.textContent).toContain("未能打开系统设置，请手动前往「隐私与安全性」授权。");

    // Dismissing the banner clears the error and hides the hint cleanly.
    const dismissBtn = [...errorHint.querySelectorAll("button")].find(b => b.textContent === "知道了")!;
    await act(async () => { dismissBtn.click(); });
    expect(dom.container.querySelector(".screen-shortcut-hint")).toBeNull();
  });

  it("provides localized zh, en, and ja translations for the setting, hint, and macOS permission guidance", () => {
    const keys = [
      "全屏时把系统快捷键发给被控电脑",
      "全屏控制时，系统快捷键会发给被控电脑",
      "按 Ctrl+Alt+Shift+Esc 退出控制；长按 Esc 或移至顶部工具栏退出全屏。",
      "macOS 需要「辅助功能」和「输入监控」权限，才能在全屏控制时转发 ⌘Tab、⌘空格和 ⌃←/→。",
      "打开辅助功能设置",
      "打开输入监控设置",
    ];
    for (const locale of ["zh", "en", "ja"] as const) {
      setLocale(locale);
      for (const key of keys) {
        const value = t(key);
        expect(value.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        if (locale !== "zh") expect(value, `${locale}:${key}`).not.toBe(key);
      }
    }
  });

  it("useScreenFullscreen passes short Escape through while captureEscape is true and exits fullscreen on long-press", async () => {
    vi.useFakeTimers();
    const dom = setupDom({ platform: "win32" });
    let api: ReturnType<typeof useScreenFullscreen> | undefined;
    function Harness({ captureEscape }: { captureEscape: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      api = useScreenFullscreen(ref, true, () => {}, captureEscape);
      return createElement("div", { ref });
    }
    await act(async () => { dom.root.render(createElement(Harness, { captureEscape: true })); });
    await act(async () => { api!.toggle(); await Promise.resolve(); });
    expect(api!.active).toBe(true);

    const makeEsc = (
      type: "keydown" | "keyup",
      mods: Partial<{ ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean; repeat: boolean }> = {},
    ) => Object.assign(new dom.window.Event(type), {
      key: "Escape",
      code: "Escape",
      repeat: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ...mods,
    });
    // Short Escape does NOT exit fullscreen while captureEscape is true.
    await act(async () => {
      dom.document.dispatchEvent(makeEsc("keydown"));
      vi.advanceTimersByTime(200);
      dom.document.dispatchEvent(makeEsc("keyup"));
      vi.advanceTimersByTime(SCREEN_ESCAPE_HOLD_EXIT_MS);
      await Promise.resolve();
    });
    expect(api!.active).toBe(true);

    // Modified Escape chords (e.g. macOS Cmd+Shift+Esc / Cmd+Option+Esc, where AppKit/Chromium
    // suppresses Escape keyup) MUST NOT arm the hold timer or exit fullscreen.
    await act(async () => {
      dom.document.dispatchEvent(makeEsc("keydown", { metaKey: true, shiftKey: true }));
      vi.advanceTimersByTime(SCREEN_ESCAPE_HOLD_EXIT_MS + 100);
      await Promise.resolve();
      dom.document.dispatchEvent(makeEsc("keydown", { metaKey: true, altKey: true }));
      vi.advanceTimersByTime(SCREEN_ESCAPE_HOLD_EXIT_MS + 100);
      await Promise.resolve();
    });
    expect(api!.active).toBe(true);

    // Pressing another key while Escape hold timer is armed cancels the hold timer.
    await act(async () => {
      dom.document.dispatchEvent(makeEsc("keydown"));
      vi.advanceTimersByTime(200);
      dom.document.dispatchEvent(Object.assign(new dom.window.Event("keydown"), { key: "Shift", code: "ShiftLeft", shiftKey: true }));
      vi.advanceTimersByTime(SCREEN_ESCAPE_HOLD_EXIT_MS);
      await Promise.resolve();
    });
    expect(api!.active).toBe(true);

    // Holding unmodified Escape (including auto-repeats) for SCREEN_ESCAPE_HOLD_EXIT_MS exits fullscreen locally.
    await act(async () => {
      dom.document.dispatchEvent(makeEsc("keydown"));
      vi.advanceTimersByTime(200);
      dom.document.dispatchEvent(makeEsc("keydown", { repeat: true }));
      vi.advanceTimersByTime(SCREEN_ESCAPE_HOLD_EXIT_MS - 200);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api!.active).toBe(false);
  });

  it("RemoteScreenViewer routes native shortcut-key and shortcut-escape messages and toggles fullscreen-shortcuts cleanly", async () => {
    const dom = setupDom({ platform: "win32" });
    const { join } = makeConnection("macos");
    const canvas = dom.document.createElement("canvas") as unknown as HTMLCanvasElement;
    dom.document.body.appendChild(canvas as unknown as Node);
    canvas.focus();

    const posted: Array<Record<string, unknown>> = [];
    let deliver: ((data: unknown) => void) | undefined;
    const onNativeShortcutKey = vi.fn();
    const onNativeShortcutEscape = vi.fn();
    const onNativeShortcutState = vi.fn();

    const viewer = new RemoteScreenViewer(join, canvas, () => {}, {
      transport: () => ({
        async open(_network, events) {
          events.attach({
            postMessage: msg => { posted.push(msg); },
            start: fn => { deliver = fn; },
            close: () => {},
          });
        },
        close() {},
      }),
      onNativeShortcutKey,
      onNativeShortcutEscape,
      onNativeShortcutState,
    });
    cleanups.push(() => viewer.dispose());
    await viewer.open({});

    // Enter controlling state
    deliver!({ type: "stream", streamGeneration: 1, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 640, height: 360, contentRect: { x: 0, y: 0, width: 640, height: 360 } });
    deliver!({ type: "frame-ready", sessionId: join.session.id, generation: join.session.generation, streamGeneration: 1, frameSequence: 1, expiresAt: Date.now() + 2000 });
    await Promise.resolve();
    viewer.control();
    deliver!({
      type: "state",
      session: { ...join.session, state: "controlling" },
      streamGeneration: 2,
      serverTime: Date.now(),
      lease: { id: "l".repeat(43), challenge: "c".repeat(43), expiresAt: Date.now() + 6000, challengeExpiresAt: Date.now() + 3000 },
    });
    await Promise.resolve();

    viewer.setFullscreenShortcuts(true);
    expect(posted.some(m => m.type === "fullscreen-shortcuts" && m.enabled === true)).toBe(true);

    deliver!({ type: "shortcut-capture-state", active: true });
    expect(onNativeShortcutState).toHaveBeenCalledWith({ active: true, reason: undefined });

    deliver!({ type: "shortcut-key", code: "Tab", down: true, repeat: false, modifiers: 2 });
    expect(onNativeShortcutKey).toHaveBeenCalledWith({ code: "Tab", down: true, repeat: false, modifiers: 2 });

    deliver!({ type: "shortcut-escape" });
    await Promise.resolve();
    expect(onNativeShortcutEscape).toHaveBeenCalledTimes(1);
    expect(viewer.state.controlling).toBe(false);
    expect(posted.some(m => m.type === "fullscreen-shortcuts" && m.enabled === false)).toBe(true);
  });
});
