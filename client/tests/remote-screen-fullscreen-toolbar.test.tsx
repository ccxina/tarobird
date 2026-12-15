import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubConnection } from "../src/connection.js";
import type { ViewerState } from "../src/remote-screen-viewer.js";
import { setLocale } from "../src/i18n.js";

const testState = vi.hoisted(() => ({
  platform: "web" as "web" | "ios",
  landscape: false,
  nativeKey: undefined as undefined | ((event: { code: string; down: boolean; repeat: boolean; modifiers: number }) => void),
  viewerHandles: [] as Array<{
    state: ViewerState;
    emit: (patch: Partial<ViewerState>) => void;
    control: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
    input: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => testState.platform !== "web",
    getPlatform: () => testState.platform,
  },
  registerPlugin: () => ({}),
}));

vi.mock("@capacitor/app", () => ({
  App: {
    addListener: async () => ({ remove: async () => {} }),
    getState: async () => ({ isActive: true }),
  },
}));

vi.mock("../src/mobile-screen-viewer-transport.js", () => ({
  isMobileScreenApp: () => testState.platform !== "web",
  mobileScreenViewerTransport: {},
  screenViewerFlight: async () => 16,
}));

vi.mock("../src/remote-screen-viewer.js", () => ({
  supportedScreenCodecs: async () => ["vp8"],
  RemoteScreenViewer: class MockRemoteScreenViewer {
    state: ViewerState = {
      state: "viewing",
      controlling: false,
      pending: false,
      fresh: true,
      controlAllowed: true,
      width: 1280,
      height: 720,
      inputTransport: "tcp",
    };
    private onState: (value: ViewerState) => void;
    control = vi.fn(() => {
      this.emit({ state: "controlling", controlling: true, pending: false, fresh: true });
    });
    release = vi.fn(() => {
      this.emit({ state: "viewing", controlling: false, pending: false });
    });
    input = vi.fn(() => true);
    wheel = vi.fn();
    pointerMove = vi.fn();
    visibility = vi.fn();
    setRoute = vi.fn();
    requestKeyframe = vi.fn();
    dispose = vi.fn();
    // Viewer APIs added by the keep-control (#777) PR.
    pauseInput = vi.fn();
    resumeInput = vi.fn();
    // Viewer API added by the fullscreen system shortcuts PR (#760).
    setFullscreenShortcuts = vi.fn();

    syncAudioStatus = vi.fn();
    constructor(_join: unknown, _canvas: HTMLCanvasElement, onState: (value: ViewerState) => void,
      options?: { onNativeShortcutKey?: typeof testState.nativeKey }) {
      testState.nativeKey = options?.onNativeShortcutKey;
      this.onState = onState;
      testState.viewerHandles.push({
        state: this.state,
        emit: this.emit,
        control: this.control,
        release: this.release,
        input: this.input,
        dispose: this.dispose,
      });
    }

    emit = (patch: Partial<ViewerState>) => {
      this.state = { ...this.state, ...patch };
      const latest = testState.viewerHandles.at(-1);
      if (latest) latest.state = this.state;
      this.onState(this.state);
    };

    async open() {
      this.onState(this.state);
    }
  },
}));

import {
  FULLSCREEN_CHROME_AUTOHIDE_MS,
  FULLSCREEN_HOVER_DWELL_MS,
  FULLSCREEN_HOVER_EDGE_PX,
  isFullscreenToolbarShortcut,
  RemoteScreenPanel,
} from "../src/RemoteScreenPanel.js";

const noop = () => {};

function makeConnection(): HubConnection {
  const display = {
    id: "display-1",
    nativeId: "1",
    name: "Mac mini Display",
    revision: 1,
    x: 0,
    y: 0,
    width: 1280,
    height: 720,
    scale: 1,
    rotation: 0,
  };
  return {
    subscribe: () => noop,
    state: {
      status: "online",
      screenAvailable: true,
      screenQualityAvailable: true,
      screenQhdAvailable: true,
      screenAdaptiveAvailable: true,
      route: { name: "Direct", url: "http://127.0.0.1:8788" },
    },
    identity: { hubPublicKey: "synthetic-host" },
    screenStatus: async () => ({
      supported: true,
      enabled: true,
      canManage: false,
      permission: "control",
      desktop: {
        desktopId: "desktop_mini",
        instanceId: "instance",
        loginSession: "login",
        platform: "macos",
        capture: "granted",
        accessibility: true,
        locked: false,
        displays: [display],
      },
      sessions: [],
      serverTime: Date.now(),
    }),
    screenOpen: async (input: { quality?: string }) => ({
      join: {
        quality: input.quality ?? "balanced",
        session: {
          id: "screen_test",
          desktopId: "desktop_mini",
          deviceId: "viewer",
          deviceName: "MacBook",
          generation: "gen_1",
          display,
          controlAllowed: true,
          state: "viewing",
          createdAt: Date.now(),
        },
        controlTicket: "a".repeat(43),
        mediaTicket: "b".repeat(43),
        expiresAt: Date.now() + 30_000,
        serverTime: Date.now(),
      },
      network: { url: "https://example.invalid", publicKey: "x" },
    }),
    screenStop: async () => {},
  } as unknown as HubConnection;
}

function dispatchPointer(
  target: Element,
  type: "pointerover" | "pointerout" | "pointermove" | "pointerdown" | "pointercancel",
  init: { clientX?: number; clientY?: number; pointerType?: string; relatedTarget?: EventTarget | null } = {},
) {
  const EventCtor = window.PointerEvent;
  const event = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    pointerType: init.pointerType ?? "mouse",
    relatedTarget: init.relatedTarget ?? null,
  } as PointerEventInit);
  target.dispatchEvent(event);
}

function movePointer(
  from: Element | null,
  to: Element | null,
  coords: { clientX?: number; clientY?: number } = {},
) {
  if (from) dispatchPointer(from, "pointerout", { ...coords, relatedTarget: to });
  if (to) dispatchPointer(to, "pointerover", { ...coords, relatedTarget: from });
}

describe("RemoteScreenPanel desktop fullscreen floating island toolbar (Part C)", () => {
  let root: Root;
  let container: HTMLElement;
  let fullscreenEl: Element | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    testState.platform = "web";
    testState.landscape = false;
    testState.viewerHandles.length = 0;
    fullscreenEl = null;

    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.defineProperty(dom.document, "visibilityState", { value: "visible", configurable: true });
    Object.defineProperty(dom.document, "fullscreenEnabled", { value: true, configurable: true });
    Object.defineProperty(dom.document, "fullscreenElement", {
      get: () => fullscreenEl,
      configurable: true,
    });
    Object.defineProperty(dom.document, "exitFullscreen", {
      value: async () => {
        fullscreenEl = null;
        dom.document.dispatchEvent(new dom.window.Event("fullscreenchange"));
      },
      configurable: true,
    });
    dom.document.hasFocus = () => true;

    let activeEl: Element | null = dom.document.body;
    Object.defineProperty(dom.document, "activeElement", {
      get: () => (activeEl && activeEl.isConnected ? activeEl : dom.document.body),
      configurable: true,
    });
    const proto = dom.HTMLElement.prototype as HTMLElement & {
      requestFullscreen?: () => Promise<void>;
      setPointerCapture?: () => void;
      hasPointerCapture?: () => boolean;
      releasePointerCapture?: () => void;
    };
    proto.focus = function focus(this: HTMLElement) {
      activeEl = this;
    };
    proto.blur = function blur(this: HTMLElement) {
      if (activeEl === this) activeEl = dom.document.body;
    };
    proto.requestFullscreen = async function requestFullscreen(this: HTMLElement) {
      fullscreenEl = this;
      dom.document.dispatchEvent(new dom.window.Event("fullscreenchange"));
    };
    proto.setPointerCapture = noop;
    proto.hasPointerCapture = () => false;
    proto.releasePointerCapture = noop;

    class FakeKeyboardEvent extends dom.window.Event {
      code: string;
      key: string;
      ctrlKey: boolean;
      altKey: boolean;
      shiftKey: boolean;
      metaKey: boolean;
      repeat: boolean;
      constructor(type: string, init: KeyboardEventInit = {}) {
        super(type, init);
        this.code = init.code ?? "";
        this.key = init.key ?? "";
        this.ctrlKey = !!init.ctrlKey;
        this.altKey = !!init.altKey;
        this.shiftKey = !!init.shiftKey;
        this.metaKey = !!init.metaKey;
        this.repeat = !!init.repeat;
      }
    }
    class FakePointerEvent extends dom.window.Event {
      clientX: number;
      clientY: number;
      pointerType: string;
      pointerId: number;
      relatedTarget: EventTarget | null;
      button: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.clientX = init.clientX ?? 0;
        this.clientY = init.clientY ?? 0;
        this.pointerType = init.pointerType ?? "mouse";
        this.pointerId = init.pointerId ?? 1;
        this.relatedTarget = init.relatedTarget ?? null;
        this.button = init.button ?? 0;
      }
    }
    Object.defineProperty(dom.window, "KeyboardEvent", { value: FakeKeyboardEvent, configurable: true });
    Object.defineProperty(dom.window, "PointerEvent", { value: FakePointerEvent, configurable: true });
    Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { value: 640, configurable: true });
    Object.defineProperty(dom.HTMLElement.prototype, "clientHeight", { value: 360, configurable: true });

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("Node", dom.Node);
    vi.stubGlobal("Element", dom.Element);
    vi.stubGlobal("HTMLElement", dom.HTMLElement);
    vi.stubGlobal("HTMLButtonElement", dom.HTMLButtonElement);
    vi.stubGlobal("KeyboardEvent", FakeKeyboardEvent);
    vi.stubGlobal("PointerEvent", FakePointerEvent);
    vi.stubGlobal("MouseEvent", FakePointerEvent);
    vi.stubGlobal("matchMedia", () => ({
      matches: testState.landscape,
      addEventListener: noop,
      removeEventListener: noop,
    }));
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal("MutationObserver", class {
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

    setLocale("zh");
    container = document.getElementById("root")!;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mountConnectedFullscreen(conn = makeConnection()) {
    await act(async () => {
      root.render(createElement(RemoteScreenPanel, {
        connection: conn,
        hostName: "Mac mini",
        visible: true,
        close: noop,
      }));
      await Promise.resolve();
    });
    // Wait for initial screenStatus read
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const connectBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "连接屏幕");
    expect(connectBtn).toBeTruthy();
    await act(async () => {
      connectBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const fsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="全屏"]');
    expect(fsBtn).toBeTruthy();
    await act(async () => {
      fsBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".remote-screen-panel")?.classList.contains("screen-fullscreen")).toBe(true);
    return {
      panel: container.querySelector<HTMLElement>(".remote-screen-panel")!,
      chrome: container.querySelector<HTMLDivElement>(".screen-chrome")!,
      canvas: container.querySelector<HTMLCanvasElement>("canvas")!,
      viewport: container.querySelector<HTMLDivElement>(".screen-viewport")!,
    };
  }

  async function collapseByInitialTimeout() {
    await act(async () => {
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS + 50);
    });
  }

  it("keeps the native capture toolbar shortcut local including repeat and release", async () => {
    const { chrome } = await mountConnectedFullscreen();
    const handle = testState.viewerHandles.at(-1)!;
    await act(async () => { handle.control(); });
    await collapseByInitialTimeout();
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);
    await act(async () => {
      testState.nativeKey!({ code: "KeyT", down: true, repeat: false, modifiers: 7 });
      testState.nativeKey!({ code: "KeyT", down: true, repeat: true, modifiers: 7 });
      testState.nativeKey!({ code: "KeyT", down: false, repeat: false, modifiers: 0 });
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    expect(handle.input).not.toHaveBeenCalled();
  });

  it("refreshes audio status once when opening tools with sound off, without idle polling", async () => {
    const conn = makeConnection();
    Object.assign(conn.state, { screenAudioAvailable: true });
    const read = vi.spyOn(conn, "screenStatus");
    await mountConnectedFullscreen(conn);
    read.mockClear();
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="屏幕更多操作"]')!.click(); });
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("matches Ctrl+Alt+Shift+T shortcut including macOS Option-modified key output", () => {
    expect(isFullscreenToolbarShortcut({ code: "KeyT", key: "ˇ", ctrlKey: true, altKey: true, shiftKey: true, metaKey: false })).toBe(true);
    expect(isFullscreenToolbarShortcut({ code: "", key: "T", ctrlKey: true, altKey: true, shiftKey: true, metaKey: false })).toBe(true);
    expect(isFullscreenToolbarShortcut({ code: "Escape", key: "Escape", ctrlKey: true, altKey: true, shiftKey: true, metaKey: false })).toBe(false);
    expect(isFullscreenToolbarShortcut({ code: "KeyT", key: "t", ctrlKey: true, altKey: false, shiftKey: true, metaKey: false })).toBe(false);
    expect(isFullscreenToolbarShortcut({ code: "KeyT", key: "T", ctrlKey: true, altKey: true, shiftKey: true, metaKey: true })).toBe(false);
  });

  it("does not trigger hover reveal from top-left or top-right corners", async () => {
    const { panel, chrome, canvas } = await mountConnectedFullscreen();
    expect(chrome.classList.contains("screen-fullscreen-island")).toBe(true);
    await collapseByInitialTimeout();
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Move pointer into top-left corner (macOS Apple menu) and top-right corner (Windows/macOS controls)
    await act(async () => {
      dispatchPointer(canvas, "pointermove", { clientX: 12, clientY: 6 });
      dispatchPointer(panel, "pointermove", { clientX: 12, clientY: 6 });
      dispatchPointer(canvas, "pointermove", { clientX: 1260, clientY: 6 });
      dispatchPointer(panel, "pointermove", { clientX: 1260, clientY: 6 });
      vi.advanceTimersByTime(1000);
    });

    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);
    expect(container.querySelector(".screen-fullscreen-hover-zone")).toBeTruthy();
  });

  it("requires resting on the narrow top-center trigger for >= 400ms (leaving at 300ms cancels)", async () => {
    const { chrome, canvas } = await mountConnectedFullscreen();
    await collapseByInitialTimeout();
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    const hoverZone = container.querySelector<HTMLDivElement>(".screen-fullscreen-hover-zone")!;
    expect(hoverZone).toBeTruthy();

    // Pass quickly across the narrow top-center trigger (< 400ms) -> must NOT reveal.
    await act(async () => {
      movePointer(canvas, hoverZone, { clientX: 640, clientY: 1 });
      vi.advanceTimersByTime(FULLSCREEN_HOVER_DWELL_MS - 100);
      movePointer(hoverZone, canvas, { clientX: 640, clientY: 40 });
      vi.advanceTimersByTime(500);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Deliberately dwell inside the narrow top-center trigger for >= 400ms -> reveals compact floating island.
    await act(async () => {
      movePointer(canvas, hoverZone, { clientX: 640, clientY: 1 });
      vi.advanceTimersByTime(FULLSCREEN_HOVER_DWELL_MS - 1);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    expect(chrome.classList.contains("screen-fullscreen-island")).toBe(true);
  });

  it("starts the dwell only at the top edge, not while resting on the pull-tab handle below it", async () => {
    const { chrome, canvas } = await mountConnectedFullscreen();
    await collapseByInitialTimeout();
    const hoverZone = container.querySelector<HTMLDivElement>(".screen-fullscreen-hover-zone")!;
    const revealHandle = container.querySelector<HTMLButtonElement>('button[aria-label="显示屏幕工具栏"]')!;
    const below = { clientX: 640, clientY: FULLSCREEN_HOVER_EDGE_PX + 6 };

    // Resting on the handle below the edge never opens the toolbar.
    await act(async () => {
      movePointer(canvas, revealHandle, below);
      dispatchPointer(revealHandle, "pointermove", below);
      vi.advanceTimersByTime(FULLSCREEN_HOVER_DWELL_MS + 200);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Touching the edge starts the dwell; dropping back onto the handle before 400 ms cancels it.
    await act(async () => {
      dispatchPointer(revealHandle, "pointermove", { clientX: 640, clientY: FULLSCREEN_HOVER_EDGE_PX });
      vi.advanceTimersByTime(FULLSCREEN_HOVER_DWELL_MS - 100);
      dispatchPointer(revealHandle, "pointermove", below);
      vi.advanceTimersByTime(500);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Resting at the edge beside the handle opens it.
    await act(async () => {
      dispatchPointer(hoverZone, "pointermove", { clientX: 600, clientY: 0 });
      vi.advanceTimersByTime(FULLSCREEN_HOVER_DWELL_MS);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
  });

  it("keeps canvas focus and control when the top hover zone is pressed beside the pull-tab handle", async () => {
    const { chrome, canvas } = await mountConnectedFullscreen();
    await collapseByInitialTimeout();
    const handle = testState.viewerHandles.at(-1)!;
    await act(async () => {
      handle.emit({ state: "controlling", controlling: true, fresh: true });
      canvas.focus();
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);
    handle.release.mockClear();
    const hoverZone = container.querySelector<HTMLDivElement>(".screen-fullscreen-hover-zone")!;
    expect(hoverZone).toBeTruthy();

    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 600, clientY: 1 });
    await act(async () => {
      hoverZone.dispatchEvent(down);
    });
    // A prevented mousedown keeps focus on the canvas, so its blur handler never releases control.
    expect(down.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(canvas);
    expect(handle.release).not.toHaveBeenCalled();
  });

  it("opens and collapses immediately via the centered pull-tab handle and Ctrl+Alt+Shift+T shortcut", async () => {
    const { chrome, canvas } = await mountConnectedFullscreen();
    await collapseByInitialTimeout();
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Click the centered pull-tab handle -> opens immediately without waiting for dwell.
    const revealHandle = container.querySelector<HTMLButtonElement>('button[aria-label="显示屏幕工具栏"]')!;
    expect(revealHandle).toBeTruthy();
    expect(revealHandle.getAttribute("aria-keyshortcuts")).toBe("Control+Alt+Shift+T");
    await act(async () => {
      revealHandle.click();
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);

    // Click the collapse handle -> collapses immediately.
    const collapseHandle = container.querySelector<HTMLButtonElement>('button[aria-label="隐藏屏幕工具栏"]')!;
    expect(collapseHandle).toBeTruthy();
    await act(async () => {
      collapseHandle.click();
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Start controlling, verify Ctrl+Alt+Shift+T toggles immediately without leaking KeyT or dropping control.
    const handle = testState.viewerHandles.at(-1)!;
    await act(async () => {
      handle.emit({ state: "controlling", controlling: true, fresh: true });
      canvas.focus();
    });
    handle.release.mockClear();
    handle.input.mockClear();
    const fireShortcut = (type: "keydown" | "keyup") => {
      const event = new KeyboardEvent(type, {
        code: "KeyT",
        key: "ˇ",
        ctrlKey: true,
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(event);
      return event;
    };

    await act(async () => {
      const down = fireShortcut("keydown");
      expect(down.defaultPrevented).toBe(true);
      fireShortcut("keyup");
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    expect(handle.input).not.toHaveBeenCalled();
    expect(handle.release).not.toHaveBeenCalled();

    // Pressing Ctrl+Alt+Shift+T again collapses immediately.
    await act(async () => {
      fireShortcut("keydown");
      fireShortcut("keyup");
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);
    expect(handle.input).not.toHaveBeenCalled();
    expect(handle.release).not.toHaveBeenCalled();
  });

  it("pauses auto-hide while the More popover is open, auto-hides after leaving, and collapses on canvas click", async () => {
    const { chrome, viewport } = await mountConnectedFullscreen();
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);

    // Open the More actions popover -> auto-hide must pause even after mouse leaves.
    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="屏幕更多操作"]')!;
    await act(async () => {
      movePointer(viewport, chrome);
      moreBtn.click();
      movePointer(chrome, viewport);
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS * 3);
    });
    expect(container.querySelector(".screen-tools-popover")).toBeTruthy();
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);

    // Close the More actions popover while pointer is outside -> auto-hides after ~2.4s.
    await act(async () => {
      moreBtn.click();
    });
    expect(container.querySelector(".screen-tools-popover")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS - 100);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Hovering inside the expanded island also pauses auto-hide until pointer leaves.
    const revealHandle = container.querySelector<HTMLButtonElement>('button[aria-label="显示屏幕工具栏"]')!;
    await act(async () => {
      revealHandle.click();
      movePointer(viewport, chrome);
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS * 2);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    await act(async () => {
      movePointer(chrome, viewport);
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS + 50);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Re-open via handle and verify keyboard focus inside toolbar pauses auto-hide until blurred.
    const revealHandleForFocus = container.querySelector<HTMLButtonElement>('button[aria-label="显示屏幕工具栏"]')!;
    await act(async () => {
      revealHandleForFocus.click();
    });
    const qualitySelect = container.querySelector<HTMLSelectElement>('select[aria-label="画面清晰度"]')!;
    expect(qualitySelect).toBeTruthy();
    await act(async () => {
      qualitySelect.focus();
      qualitySelect.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      movePointer(chrome, viewport);
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS * 2);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    await act(async () => {
      qualitySelect.blur();
      viewport.focus?.();
      qualitySelect.dispatchEvent(new window.Event("focusout", { bubbles: true }));
      await Promise.resolve();
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS + 50);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Re-open via handle and click the canvas/viewport -> collapses immediately.
    const revealHandle2 = container.querySelector<HTMLButtonElement>('button[aria-label="显示屏幕工具栏"]')!;
    await act(async () => {
      revealHandle2.click();
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    await act(async () => {
      dispatchPointer(viewport, "pointerdown", { clientX: 100, clientY: 200, pointerType: "mouse" });
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);
  });

  it("keeps the hovered fullscreen island open across Start control and state.fresh blips until pointer leaves", async () => {
    const { chrome, canvas, viewport } = await mountConnectedFullscreen();
    const handle = testState.viewerHandles.at(-1)!;
    // Simulate real Host streamGeneration bump on control: fresh transitions true -> false -> true.
    handle.control.mockImplementation(() => {
      canvas.focus();
      handle.emit({ state: "viewing", controlling: false, pending: true, fresh: false });
      handle.emit({ state: "controlling", controlling: true, pending: false, fresh: true });
    });

    await act(async () => {
      movePointer(viewport, chrome);
    });
    const startBtn = container.querySelector<HTMLButtonElement>('button[data-screen-control="start"]')!;
    expect(startBtn).toBeTruthy();

    await act(async () => {
      dispatchPointer(startBtn, "pointerdown", { clientX: 640, clientY: 20, pointerType: "mouse" });
      const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      startBtn.dispatchEvent(mousedown);
      startBtn.click();
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS * 2);
    });

    expect(handle.control).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(canvas);
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);

    // Another transient frame stall / recovery while hovering must also not collapse under the pointer.
    await act(async () => {
      handle.emit({ fresh: false });
      handle.emit({ fresh: true });
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS * 2);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);

    // Once the pointer leaves .screen-chrome, auto-hide resumes and collapses cleanly.
    await act(async () => {
      movePointer(chrome, viewport);
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS + 50);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Guard against stale hover state: even if :hover matches without pointerenter, hideLater does not evict.
    let hovered = true;
    const origMatches = chrome.matches?.bind(chrome);
    chrome.matches = ((selector: string) => (selector === ":hover" ? hovered : origMatches ? origMatches(selector) : false)) as typeof chrome.matches;
    const revealHandle = container.querySelector<HTMLButtonElement>('button[aria-label="显示屏幕工具栏"]')!;
    await act(async () => {
      revealHandle.click();
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS * 2);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    hovered = false;
    await act(async () => {
      movePointer(chrome, viewport);
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS + 50);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);
  });

  it("auto-hides after pull-tab click or Ctrl+Alt+Shift+T when neither hovered nor focused", async () => {
    const { chrome, canvas } = await mountConnectedFullscreen();
    await collapseByInitialTimeout();
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Click pull-tab handle with mouse (focus stays on canvas) and move away before entering chrome.
    canvas.focus();
    const revealHandle = container.querySelector<HTMLButtonElement>('button[aria-label="显示屏幕工具栏"]')!;
    await act(async () => {
      const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      revealHandle.dispatchEvent(mousedown);
      expect(mousedown.defaultPrevented).toBe(true);
      revealHandle.click();
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    expect(document.activeElement).toBe(canvas);

    await act(async () => {
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS - 100);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Open via Ctrl+Alt+Shift+T while pointer and focus stay on canvas -> auto-hides after timeout.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", {
        code: "KeyT",
        key: "t",
        ctrlKey: true,
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }));
      document.dispatchEvent(new KeyboardEvent("keyup", {
        code: "KeyT",
        key: "t",
        ctrlKey: true,
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }));
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    expect(document.activeElement).toBe(canvas);

    await act(async () => {
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS + 50);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);
  });

  it("moves focus into .screen-chrome on keyboard activation of the collapsed pull-tab handle and pauses auto-hide", async () => {
    const { chrome, canvas } = await mountConnectedFullscreen();
    await collapseByInitialTimeout();
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);

    // Keyboard user tabs onto the pull-tab handle and activates it (Enter/Space -> click while focused).
    const revealHandle = container.querySelector<HTMLButtonElement>('button[aria-label="显示屏幕工具栏"]')!;
    await act(async () => {
      revealHandle.focus();
      expect(document.activeElement).toBe(revealHandle);
      revealHandle.click();
    });

    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);
    expect(document.activeElement).not.toBe(document.body);
    expect(chrome.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("画面清晰度");

    // Because focus landed inside .screen-chrome, the toolbar must not auto-hide under the keyboard user.
    await act(async () => {
      vi.advanceTimersByTime(FULLSCREEN_CHROME_AUTOHIDE_MS * 2);
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(false);

    // Collapsing via keyboard transfers focus back to the canvas cleanly.
    const collapseHandle = container.querySelector<HTMLButtonElement>('button[aria-label="隐藏屏幕工具栏"]')!;
    await act(async () => {
      collapseHandle.focus();
      collapseHandle.click();
    });
    expect(chrome.classList.contains("screen-chrome-hidden")).toBe(true);
    expect(document.activeElement).toBe(canvas);
  });

  it("leaves mobile portrait and landscape layouts completely unaffected", async () => {
    for (const landscape of [false, true]) {
      testState.platform = "ios";
      testState.landscape = landscape;
      const conn = makeConnection();
      await act(async () => {
        root.render(createElement(RemoteScreenPanel, {
          connection: conn,
          hostName: "Mac mini",
          visible: true,
          close: noop,
        }));
        await Promise.resolve();
        await Promise.resolve();
      });

      const panel = container.querySelector<HTMLElement>(".remote-screen-panel")!;
      expect(panel.classList.contains("screen-mobile")).toBe(true);
      expect(panel.classList.contains("screen-landscape")).toBe(landscape);
      expect(container.querySelector(".screen-fullscreen-hover-zone")).toBeNull();
      expect(container.querySelector(".screen-fullscreen-island")).toBeNull();
      expect(container.querySelector(".screen-reveal-collapse")).toBeNull();
      expect(container.querySelector(".screen-chrome")?.classList.contains("screen-chrome-hidden")).toBe(false);

      // Shortcut must have no effect on mobile.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", {
          code: "KeyT",
          key: "T",
          ctrlKey: true,
          altKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }));
      });
      expect(container.querySelector(".screen-chrome")?.classList.contains("screen-chrome-hidden")).toBe(false);

      await act(async () => {
        root.render(null);
      });
    }
  });
});
