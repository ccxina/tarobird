import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenJoin, ScreenStatus } from "../../src/client-protocol/remote-screen.js";
import type { HubConnection } from "../src/connection.js";
import { setLocale } from "../src/i18n.js";
import { writeScreenAudioPref } from "../src/screen-audio-prefs.js";

const mobileApp = vi.hoisted(() => ({ value: false }));
const mockViewer = vi.hoisted(() => ({
  instances: [] as Array<{
    join: ScreenJoin;
    state: Record<string, unknown>;
    change: (s: Record<string, unknown>) => void;
    setAudioEnabled: ReturnType<typeof vi.fn>;
    setAudioOutput: ReturnType<typeof vi.fn>;
    syncAudioStatus: ReturnType<typeof vi.fn>;
    setRoute: ReturnType<typeof vi.fn>;
    visibility: ReturnType<typeof vi.fn>;
    open: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
    emit: (patch: Record<string, unknown>) => void;
  }>,
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" } }));
vi.mock("../src/mobile-screen-viewer-transport.js", () => ({
  isMobileScreenApp: () => mobileApp.value,
  mobileScreenViewerTransport: vi.fn(),
  screenViewerFlight: vi.fn(async () => 3),
}));
vi.mock("../src/use-screen-fullscreen.js", () => ({
  useScreenFullscreen: () => ({ active: false, supported: false, error: undefined, toggle: vi.fn(), exit: vi.fn(async () => true) }),
}));
vi.mock("../src/use-screen-mobile-lifecycle.js", () => ({
  useScreenMobileLifecycle: () => true,
}));
vi.mock("../src/remote-screen-viewer.js", () => {
  class FakeRemoteScreenViewer {
    state: Record<string, unknown>;
    setAudioEnabled = vi.fn(async () => ({ allowed: true, active: true }));
    setAudioOutput = vi.fn();
    syncAudioStatus = vi.fn((audioStatus?: ScreenStatus["audioStatus"]) => {
      if (!audioStatus) return;
      const sessionId = this.join.session.id;
      const active = audioStatus.activeSessionIds?.includes(sessionId) === true;
      const reason = audioStatus.sessionReasons?.[sessionId];
      if (!audioStatus.allowed || !audioStatus.targetSupported) {
        this.emit({ audioAllowed: false, audioActive: false, audioReason: !audioStatus.targetSupported ? "screen_audio_unsupported" : "screen_audio_not_allowed" });
      } else if (this.state.audioAllowed === false) {
        this.emit({ audioAllowed: true, audioReason: undefined });
      } else if (!active && (this.state.audioActive || reason)) {
        this.emit({ audioAllowed: true, audioActive: false, audioReason: reason ?? "screen_audio_capture_ended" });
      }
    });
    setRoute = vi.fn();
    visibility = vi.fn();
    open = vi.fn(async () => {});
    dispose = vi.fn();
    release = vi.fn();
    // Viewer API the panel gained from #777 (focus pause) and #760 (fullscreen shortcuts).
    pauseInput = vi.fn();
    resumeInput = vi.fn(() => false);
    setFullscreenShortcuts = vi.fn();
    constructor(readonly join: ScreenJoin, _canvas: HTMLCanvasElement, readonly change: (s: Record<string, unknown>) => void, options: Record<string, unknown> = {}) {
      const rtcAllowed = join.rtc === true && !!options.rtcSignaling;
      this.state = {
        state: "viewing",
        controlling: false,
        pending: false,
        fresh: true,
        width: 1280,
        height: 720,
        rtcProgress: rtcAllowed ? "waiting" : "not_negotiated",
        audioAllowed: rtcAllowed ? (join.rtcAudio === true) : undefined,
        audioActive: false,
        rtcHasAudio: false,
      };
      mockViewer.instances.push(this);
      queueMicrotask(() => this.change(this.state));
    }
    emit(patch: Record<string, unknown>) {
      this.state = { ...this.state, ...patch };
      this.change(this.state);
    }
  }
  return {
    RemoteScreenViewer: FakeRemoteScreenViewer,
    supportedScreenCodecs: vi.fn(async () => ["vp8"]),
  };
});

import { RemoteScreenPanel } from "../src/RemoteScreenPanel.js";

const display = { id: "1", nativeId: "1", name: "Main", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 as const };

function makeStatus(overrides: Partial<ScreenStatus> = {}): ScreenStatus {
  return {
    supported: true,
    enabled: true,
    canManage: true,
    permission: "control",
    desktop: { desktopId: "desktop_1", instanceId: "inst_1", loginSession: "s_1", platform: "macos", capture: "granted", accessibility: true, locked: false, displays: [display] },
    sessions: [],
    serverTime: Date.now(),
    udpStatus: { enabled: true, state: "connected", route: "udp_connected", tcpRoute: "tcp_lan_direct" },
    audioStatus: { allowed: true, targetSupported: true },
    ...overrides,
  };
}

function makeJoin(overrides: Partial<ScreenJoin> = {}): ScreenJoin {
  return {
    session: { id: "screen_panel_1", desktopId: "desktop_1", deviceId: "dev_1", deviceName: "Viewer", generation: "gen_1", display, controlAllowed: true, state: "viewing", createdAt: Date.now() },
    controlTicket: "c".repeat(43),
    mediaTicket: "m".repeat(43),
    expiresAt: Date.now() + 30_000,
    serverTime: Date.now(),
    ...overrides,
  };
}

describe("RemoteScreenPanel audio UI regression tests", () => {
  let root: Root | undefined;
  let container: HTMLElement;
  let storageMap: Map<string, string>;

  beforeEach(() => {
    vi.useFakeTimers();
    setLocale("zh");
    mobileApp.value = false;
    mockViewer.instances.length = 0;
    storageMap = new Map();
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.defineProperty(dom.document, "visibilityState", { value: "visible", configurable: true });
    // The merged panel reads window focus for #777 / #760 canvas focus tracking.
    Object.defineProperty(dom.document, "hasFocus", { value: () => true, configurable: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("Element", dom.Element);
    vi.stubGlobal("HTMLElement", dom.HTMLElement);
    vi.stubGlobal("HTMLButtonElement", dom.HTMLButtonElement);
    vi.stubGlobal("HTMLInputElement", dom.HTMLInputElement);
    vi.stubGlobal("Node", dom.Node);
    vi.stubGlobal("Event", dom.Event);
    vi.stubGlobal("MouseEvent", dom.MouseEvent);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    });
    container = dom.document.getElementById("root") as HTMLElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = undefined;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setLocale("zh");
  });

  it("connected TCP session with Host allowAudio=true and udpBoost=false shows udp_required instead of host_disabled (Bug #3)", async () => {
    const connection = {
      identity: { hubPublicKey: "host_tcp_msg" },
      state: { screenAvailable: true, screenAudioAvailable: true, screenUdpBoostAvailable: true, route: { name: "Direct", url: "https://h.invalid" } },
      subscribe: () => () => {},
      screenStatus: vi.fn(async () => makeStatus({
        udpStatus: { enabled: false, state: "disabled", route: "tcp_lan_direct", reasonCode: "disabled" },
        audioStatus: { allowed: true, targetSupported: true },
      })),
      screenOpen: vi.fn(async () => ({ join: makeJoin(), network: {}, serverTimeOffsetMs: 0 })),
      screenStop: vi.fn(async () => {}),
    } as unknown as HubConnection;

    await act(async () => {
      root!.render(createElement(RemoteScreenPanel, { connection, hostName: "Mac", visible: true, close: vi.fn() }));
      await vi.advanceTimersByTimeAsync(10);
    });

    // Click Connect (TCP session: join.rtc omitted, join.rtcAudio omitted).
    const connectBtn = [...container.querySelectorAll("button")].find(b => b.textContent === "连接屏幕")!;
    await act(async () => {
      connectBtn.click();
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(mockViewer.instances).toHaveLength(1);

    // Open More tools popover and check audio reason text.
    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="屏幕更多操作"]')!;
    await act(async () => { moreBtn.click(); });
    const reasonEl = container.querySelector('[data-screen-audio-reason]')!;
    expect(reasonEl.getAttribute("data-screen-audio-reason")).toBe("udp_required");
    expect(reasonEl.textContent).toBe("声音仅在 UDP 下可用");
  });

  it("polls audioStatus while connected and clears active UI on mid-session capture_ended and allowAudio revocation (Bug #6)", async () => {
    const hostKey = "host_mid_session";
    writeScreenAudioPref(hostKey, { enabled: true });
    let currentStatus = makeStatus({
      audioStatus: { allowed: true, targetSupported: true, activeSessionIds: ["screen_panel_1"] },
    });
    const connection = {
      identity: { hubPublicKey: hostKey },
      state: { screenAvailable: true, screenAudioAvailable: true, screenUdpBoostAvailable: true, route: { name: "Direct", url: "https://h.invalid" } },
      subscribe: () => () => {},
      screenStatus: vi.fn(async () => currentStatus),
      screenOpen: vi.fn(async () => ({ join: makeJoin({ rtc: true, rtcAudio: true }), rtcSignaling: {}, network: {}, serverTimeOffsetMs: 0 })),
      screenStop: vi.fn(async () => {}),
    } as unknown as HubConnection;

    await act(async () => {
      root!.render(createElement(RemoteScreenPanel, { connection, hostName: "Mac", visible: true, close: vi.fn() }));
      await vi.advanceTimersByTimeAsync(10);
    });

    const connectBtn = [...container.querySelectorAll("button")].find(b => b.textContent === "连接屏幕")!;
    await act(async () => {
      connectBtn.click();
      await vi.advanceTimersByTimeAsync(20);
    });
    const inst = mockViewer.instances[0]!;
    await act(async () => {
      inst.emit({ audioActive: true, rtcHasAudio: true, metrics: { udpConnected: true } });
    });

    const audioBtn = () => container.querySelector<HTMLButtonElement>('button[data-screen-audio="toggle"]')!;
    expect(audioBtn().getAttribute("aria-pressed")).toBe("true");

    // 1. Target reports screen_audio_capture_ended -> connected poll updates UI off "声音 开"!
    currentStatus = makeStatus({
      audioStatus: { allowed: true, targetSupported: true, sessionReasons: { screen_panel_1: "screen_audio_capture_ended" } },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(inst.syncAudioStatus).toHaveBeenCalled();
    expect(audioBtn().getAttribute("aria-pressed")).toBe("false");
    expect(audioBtn().getAttribute("title")).toBe("被控电脑未能采集系统声音，请检查系统音频权限后重试");

    // Clicking the sound toggle retries enabling audio in one click (not disabling it).
    await act(async () => { audioBtn().click(); });
    expect(inst.setAudioEnabled).toHaveBeenLastCalledWith(true);

    // 2. Host revokes allowAudio mid-session -> connected poll updates UI to host_disabled!
    currentStatus = makeStatus({
      audioStatus: { allowed: false, targetSupported: true, sessionReasons: { screen_panel_1: "screen_audio_not_allowed" } },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(audioBtn().getAttribute("aria-pressed")).toBe("false");
    expect(audioBtn().getAttribute("aria-disabled")).toBe("true");
    expect(audioBtn().getAttribute("title")).toBe("被控电脑未允许共享声音");
  });
  function rtcConnection(hostKey: string, screenStatus = vi.fn(async () => makeStatus())) {
    return {
      identity: { hubPublicKey: hostKey },
      state: { screenAvailable: true, screenAudioAvailable: true, screenUdpBoostAvailable: true, route: { name: "Direct", url: "https://h.invalid" } },
      subscribe: () => () => {},
      screenStatus,
      screenOpen: vi.fn(async () => ({ join: makeJoin({ rtc: true, rtcAudio: true }), rtcSignaling: {}, network: {}, serverTimeOffsetMs: 0 })),
      screenStop: vi.fn(async () => {}),
    } as unknown as HubConnection;
  }

  async function connect(connection: HubConnection) {
    await act(async () => {
      root!.render(createElement(RemoteScreenPanel, { connection, hostName: "Mac", visible: true, close: vi.fn() }));
      await vi.advanceTimersByTimeAsync(10);
    });
    const connectBtn = [...container.querySelectorAll("button")].find(b => b.textContent === "连接屏幕" || b.getAttribute("aria-label") === "连接屏幕")!;
    await act(async () => {
      connectBtn.click();
      await vi.advanceTimersByTimeAsync(20);
    });
    return mockViewer.instances[0]!;
  }

  it("detects newly allowed sharing without reconnecting or turning on audio by itself", async () => {
    const screenStatus = vi.fn(async () => makeStatus());
    const inst = await connect(rtcConnection("host_new_audio_grant", screenStatus));
    await act(async () => { inst.emit({ audioAllowed: false, audioReason: "screen_audio_not_allowed" }); });
    const toggle = () => container.querySelector<HTMLButtonElement>('button[data-screen-audio="toggle"]')!;
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    screenStatus.mockClear();
    await act(async () => { toggle().click(); await vi.advanceTimersByTimeAsync(20); });
    expect(screenStatus).toHaveBeenCalledTimes(1);
    expect(toggle().getAttribute("aria-disabled")).toBeNull();
    expect(inst.setAudioEnabled).not.toHaveBeenCalled();
    await act(async () => { toggle().click(); });
    expect(inst.setAudioEnabled).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("polls screen status while connected only when sound is on", async () => {
    const screenStatus = vi.fn(async () => makeStatus());
    const inst = await connect(rtcConnection("host_poll_gate", screenStatus));
    const callsWhileOff = screenStatus.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(9500); });
    expect(screenStatus.mock.calls.length).toBe(callsWhileOff);
    expect(inst.syncAudioStatus).not.toHaveBeenCalled();

    const audioBtn = container.querySelector<HTMLButtonElement>('button[data-screen-audio="toggle"]')!;
    await act(async () => { audioBtn.click(); });
    expect(inst.setAudioEnabled).toHaveBeenLastCalledWith(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(screenStatus.mock.calls.length).toBeGreaterThan(callsWhileOff);
    expect(inst.syncAudioStatus).toHaveBeenCalled();
  });

  it("warns before turning sound on would reconnect UDP and end control, and turns it on only on the next click", async () => {
    const inst = await connect(rtcConnection("host_control_warning"));
    await act(async () => { inst.emit({ state: "controlling", controlling: true, metrics: { udpConnected: true } }); });
    (inst as unknown as { audioEnableEndsControl: boolean }).audioEnableEndsControl = true;

    const audioBtn = () => container.querySelector<HTMLButtonElement>('button[data-screen-audio="toggle"]')!;
    const warning = () => container.querySelector('[data-screen-audio-warning="control"]');
    await act(async () => { audioBtn().click(); });
    expect(inst.setAudioEnabled).not.toHaveBeenCalled();
    expect(inst.release).not.toHaveBeenCalled();
    expect(warning()?.textContent).toBe("开启声音会重新连接 UDP，当前控制会停止。再点一次开启声音。");

    await act(async () => { audioBtn().click(); });
    expect(inst.setAudioEnabled).toHaveBeenLastCalledWith(true);
    expect(warning()).toBeNull();
  });

  // Owner decision on #795: the viewer offers one sound on/off switch and nothing else
  // (no volume slider, no mute button, no second switch in the More popover).
  async function expectOnlySoundSwitch(label: string) {
    const soundControls = () => [...container.querySelectorAll("[data-screen-audio]")];
    expect(soundControls()).toHaveLength(1);
    expect(soundControls()[0]!.getAttribute("data-screen-audio")).toBe("toggle");
    expect(soundControls()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(soundControls()[0]!.textContent).toBe(label);
    expect(container.querySelectorAll('input[type="range"]')).toHaveLength(0);
    const more = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="屏幕更多操作"]')];
    expect(more).toHaveLength(1);
    await act(async () => { more[0]!.click(); });
    expect(container.querySelector('[role="region"][aria-label="屏幕更多操作"]')).not.toBeNull();
    expect(soundControls()).toHaveLength(1);
    expect(container.querySelectorAll('input[type="range"]')).toHaveLength(0);
    // No second sound checkbox (e.g. the removed local-mute option); other viewer settings may sit alongside.
    const checkboxLabels = [...container.querySelectorAll('input[type="checkbox"]')].map(input => input.closest("label")?.textContent ?? "");
    expect(checkboxLabels).toContain("性能数据覆盖层");
    expect(checkboxLabels.filter(text => /声音|静音/.test(text))).toEqual([]);
  }

  async function connectWithSoundOn(hostKey: string) {
    writeScreenAudioPref(hostKey, { enabled: true });
    const inst = await connect(rtcConnection(hostKey));
    await act(async () => { inst.emit({ audioActive: true, rtcHasAudio: true, metrics: { udpConnected: true } }); });
    return inst;
  }

  it("desktop viewer shows only the sound on/off switch", async () => {
    await connectWithSoundOn("host_only_switch_desktop");
    await expectOnlySoundSwitch("");
  });

  it("phone viewer shows only the sound on/off switch, upright and on its side", async () => {
    mobileApp.value = true;
    await connectWithSoundOn("host_only_switch_phone");
    await expectOnlySoundSwitch("声音 开");

    await act(async () => { root!.unmount(); });
    mockViewer.instances.length = 0;
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
    root = createRoot(container);
    await connectWithSoundOn("host_only_switch_phone_landscape");
    expect(container.querySelector(".screen-rail [data-screen-audio]")).not.toBeNull();
    await expectOnlySoundSwitch("");
  });
});
