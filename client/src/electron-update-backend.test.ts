import { describe, expect, it } from "vitest";
import { createElectronUpdateBackend, ELECTRON_UPDATE_EVENT } from "./electron-update-backend.js";
import { UpdateController, type UpdateEvent } from "./update-controller.js";

function fakeBridge() {
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let installed!: () => void;
  const bridge = {
    calls, listeners,
    emit(payload: unknown) { for (const listener of listeners.get(ELECTRON_UPDATE_EVENT) ?? []) listener(payload); },
    finishInstall: () => installed(),
    invoke: async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      calls.push([command, args]);
      if (command === "github_update_info") return { configured: true, version: "1.2.3", provider: "github", authenticated: true, login: "lab-user" } as T;
      if (command === "github_update_check") return { offerId: "offer-1", version: "1.2.4", body: "Notes" } as T;
      if (command === "github_update_install") return new Promise<T>(resolve => { installed = () => resolve(null as T); });
      return null as T;
    },
    on(event: string, receive: (payload: unknown) => void) {
      const set = listeners.get(event) ?? new Set(); set.add(receive); listeners.set(event, set);
      return () => { set.delete(receive); };
    },
  };
  return bridge;
}

describe("Electron update backend", () => {
  it("drives the shared controller with opaque offers and only this offer's progress", async () => {
    const bridge = fakeBridge();
    const controller = new UpdateController(createElectronUpdateBackend(() => bridge as never));
    await controller.check();
    expect(controller.state).toMatchObject({ phase: "available", provider: "github", nextVersion: "1.2.4", notes: "Notes" });
    const install = controller.install();
    await Promise.resolve(); await Promise.resolve();
    const send = (event: UpdateEvent, offerId = "offer-1") => bridge.emit({ offerId, event });
    send({ event: "Started", data: { contentLength: 100 } });
    send({ event: "Progress", data: { chunkLength: 40 } });
    send({ event: "Progress", data: { chunkLength: 99 } }, "offer-2");
    bridge.emit({ offerId: "offer-1", event: { event: "Unknown" } });
    expect(controller.state).toMatchObject({ phase: "installing", installStage: "downloading", bytes: 40, total: 100 });
    send({ event: "WaitingForHost" });
    expect(controller.state.installStage).toBe("waiting");
    send({ event: "Installing" }); send({ event: "RestartingHost" }); send({ event: "Finished" });
    bridge.finishInstall();
    await install;
    expect(controller.state.phase).toBe("installed");
    expect(bridge.listeners.get(ELECTRON_UPDATE_EVENT)?.size).toBe(0);
    expect(bridge.calls.map(([command]) => command)).toEqual(["github_update_info", "github_update_check", "github_update_install", "github_update_close"]);
    expect(bridge.calls[2][1]).toEqual({ offerId: "offer-1" });
    await controller.restart();
    expect(bridge.calls.at(-1)?.[0]).toBe("restart_client");
  });

  it("unsubscribes when the native install fails", async () => {
    const bridge = fakeBridge();
    bridge.invoke = (async (command: string) => {
      if (command === "github_update_check") return { offerId: "offer-1", version: "1.2.4" };
      if (command === "github_update_install") throw new Error("github_update_signature");
      return { configured: true, version: "1.2.3", provider: "github", authenticated: true };
    }) as typeof bridge.invoke;
    const controller = new UpdateController(createElectronUpdateBackend(() => bridge as never));
    await controller.check();
    await controller.install();
    expect(controller.state).toMatchObject({ phase: "error", error: "github_update_signature" });
    expect(bridge.listeners.get(ELECTRON_UPDATE_EVENT)?.size).toBe(0);
  });

  it("downloads in the background to ready, supports Later, preserves staged update across expired login and installs on confirmation", async () => {
    const calls: [string, Record<string, unknown> | undefined][] = [];
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    let finishDownload!: () => void;
    let finishInstall!: () => void;
    let authenticated = true;
    let staged = false;
    const bridge = {
      emit(payload: unknown) { for (const listener of listeners.get(ELECTRON_UPDATE_EVENT) ?? []) listener(payload); },
      invoke: async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
        calls.push([command, args]);
        if (command === "github_update_info") {
          return {
            configured: true, version: "1.2.3", provider: "github", authenticated, login: authenticated ? "lab-user" : undefined,
            ...(staged ? { staged: { offerId: "offer-1", version: "1.2.4", body: "Notes", staged: true } } : {}),
          } as T;
        }
        if (command === "github_update_check") return { offerId: "offer-1", version: "1.2.4", body: "Notes", ...(staged ? { staged: true } : {}) } as T;
        if (command === "github_update_download") return new Promise<T>(resolve => { finishDownload = () => { staged = true; resolve({ offerId: "offer-1", version: "1.2.4", staged: true } as T); }; });
        if (command === "github_update_install") return new Promise<T>(resolve => { finishInstall = () => resolve(null as T); });
        return null as T;
      },
      on(event: string, receive: (payload: unknown) => void) {
        const set = listeners.get(event) ?? new Set(); set.add(receive); listeners.set(event, set);
        return () => { set.delete(receive); };
      },
    };
    const controller = new UpdateController(createElectronUpdateBackend(() => bridge as never));
    await controller.check();
    expect(controller.state).toMatchObject({ phase: "available", canBackgroundDownload: true, nextVersion: "1.2.4" });

    const dl = controller.download();
    await Promise.resolve(); await Promise.resolve();
    bridge.emit({ offerId: "offer-1", event: { event: "Started", data: { contentLength: 200 } } });
    bridge.emit({ offerId: "offer-1", event: { event: "Progress", data: { chunkLength: 100 } } });
    expect(controller.state).toMatchObject({ phase: "downloading", bytes: 100, total: 200 });
    finishDownload();
    await dl;
    expect(controller.state).toMatchObject({ phase: "ready", nextVersion: "1.2.4", readyPromptVisible: true });
    expect(listeners.get(ELECTRON_UPDATE_EVENT)?.size).toBe(0);

    // "Later" hides the prompt while keeping the update ready in Settings.
    controller.dismissReadyPrompt();
    expect(controller.state).toMatchObject({ phase: "ready", readyPromptVisible: false });

    // Private GitHub login expires; checking again keeps the verified staged update ready without re-downloading.
    authenticated = false;
    await controller.check();
    expect(controller.state).toMatchObject({ phase: "ready", authenticated: false, nextVersion: "1.2.4", readyPromptVisible: false });

    // Explicit "Restart to update now" triggers github_update_install.
    const install = controller.install();
    await Promise.resolve(); await Promise.resolve();
    bridge.emit({ offerId: "offer-1", event: { event: "WaitingForHost" } });
    expect(controller.state).toMatchObject({ phase: "installing", installStage: "waiting" });
    finishInstall();
    await install;
    expect(controller.state.phase).toBe("installed");
    expect(calls.map(([command]) => command)).toEqual([
      "github_update_info", "github_update_check", "github_update_download",
      "github_update_info", "github_update_install", "github_update_close",
    ]);
  });

  it("cancelling WaitingForHost on a staged install keeps the update ready to retry without re-downloading", async () => {
    let rejectInstall!: (error: Error) => void;
    let closeCalls = 0;
    const bridge = {
      invoke: async <T,>(command: string): Promise<T> => {
        if (command === "github_update_info") return { configured: true, version: "1.2.3", provider: "github", authenticated: true, staged: { offerId: "offer-1", version: "1.2.4", staged: true } } as T;
        if (command === "github_update_check") return { offerId: "offer-1", version: "1.2.4", staged: true } as T;
        if (command === "github_update_install") return new Promise<T>((_resolve, reject) => { rejectInstall = reject; });
        if (command === "github_update_close") { closeCalls++; rejectInstall?.(new Error("github_update_cancelled")); return null as T; }
        return null as T;
      },
      on: () => () => undefined,
    };
    const controller = new UpdateController(createElectronUpdateBackend(() => bridge as never));
    await controller.check();
    expect(controller.state).toMatchObject({ phase: "ready", readyPromptVisible: false });
    const pending = controller.install();
    await Promise.resolve(); await Promise.resolve();
    await controller.cancelInstall();
    await pending;
    expect(closeCalls).toBe(1);
    expect(controller.state).toMatchObject({ phase: "ready", error: "github_update_cancelled", nextVersion: "1.2.4" });
    expect(controller.state.actionErrorId).toBeUndefined();
  });

  it("increments actionErrorId on immediate staged install failures (design_not_saved -> retryable, redownload_required -> error)", async () => {
    let installError = "design_not_saved";
    const bridge = {
      invoke: async <T,>(command: string): Promise<T> => {
        if (command === "github_update_info") return { configured: true, version: "1.2.3", provider: "github", authenticated: true, staged: { offerId: "offer-1", version: "1.2.4", staged: true } } as T;
        if (command === "github_update_check") return { offerId: "offer-1", version: "1.2.4", staged: true } as T;
        if (command === "github_update_install") throw new Error(installError);
        return null as T;
      },
      on: () => () => undefined,
    };
    const controller = new UpdateController(createElectronUpdateBackend(() => bridge as never));
    await controller.check();
    await controller.install();
    expect(controller.state).toMatchObject({ phase: "ready", error: "design_not_saved", actionErrorId: 1 });
    installError = "github_update_redownload_required";
    await controller.install();
    expect(controller.state).toMatchObject({ phase: "error", error: "github_update_redownload_required", actionErrorId: 2 });
  });

  it("handles Linux notice-only updates with a release link and never invokes download or install", async () => {
    const calls: string[] = [];
    const bridge = {
      invoke: async <T,>(command: string) => {
        calls.push(command);
        if (command === "github_update_info") {
          return {
            configured: true,
            version: "1.9.0",
            provider: "linux-notice",
            authenticated: false,
            public: true,
            noticeOnly: true,
            releaseUrl: "https://github.com/cloveric/tarobird/releases/latest",
          } as T;
        }
        if (command === "github_update_check") {
          return {
            offerId: "linux-1-10-0",
            version: "1.10.0",
            body: "Release notes",
            noticeOnly: true,
            releaseUrl: "https://github.com/cloveric/tarobird/releases/tag/v1.10.0",
          } as T;
        }
        throw new Error(`unexpected command: ${command}`);
      },
      on: () => () => {},
    };
    const controller = new UpdateController(createElectronUpdateBackend(() => bridge as never));
    await controller.check();
    expect(controller.state).toMatchObject({
      phase: "available",
      provider: "linux-notice",
      noticeOnly: true,
      nextVersion: "1.10.0",
      notes: "Release notes",
      releaseUrl: "https://github.com/cloveric/tarobird/releases/tag/v1.10.0",
      canBackgroundDownload: false,
      noticePromptVisible: true,
    });
    // Calling download/install is a safe no-op for notice-only offers.
    await controller.download();
    await controller.install();
    expect(calls).toEqual(["github_update_info", "github_update_check"]);

    controller.dismissNoticePrompt();
    expect(controller.state.noticePromptVisible).toBe(false);
  });

  it("preserves disabledByPolicy for distro packages with update checks disabled", async () => {
    const calls: string[] = [];
    const bridge = {
      invoke: async <T,>(command: string) => {
        calls.push(command);
        if (command === "github_update_info") {
          return {
            configured: false,
            version: "1.9.0",
            provider: "linux-notice",
            authenticated: false,
            public: true,
            noticeOnly: true,
            disabledByPolicy: true,
          } as T;
        }
        throw new Error(`must not call ${command}`);
      },
      on: () => () => {},
    };
    const controller = new UpdateController(createElectronUpdateBackend(() => bridge as never));
    await controller.check();
    expect(controller.state).toMatchObject({
      phase: "disabled",
      provider: "linux-notice",
      disabledByPolicy: true,
      noticeOnly: true,
    });
    expect(calls).toEqual(["github_update_info"]);
  });

  it("reports a Linux build without a release repository as disabled and never checks", async () => {
    const calls: string[] = [];
    const bridge = {
      invoke: async <T,>(command: string) => {
        calls.push(command);
        if (command === "github_update_info") return { configured: false, version: "1.9.0", provider: "linux-notice", authenticated: false, noticeOnly: true, releaseRepositoryMissing: true } as T;
        throw new Error(`must not call ${command}`);
      },
      on: () => () => {},
    };
    const controller = new UpdateController(createElectronUpdateBackend(() => bridge as never));
    await controller.check();
    expect(controller.state).toMatchObject({ phase: "disabled", provider: "linux-notice", releaseRepositoryMissing: true });
    expect(controller.state.disabledByPolicy).toBeUndefined();
    expect(calls).toEqual(["github_update_info"]);
  });
});
