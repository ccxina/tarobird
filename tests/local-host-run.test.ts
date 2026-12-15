// Issue #814: stopping the local Host from Devices & network, the working-Bot
// count and the "start again after Quit and stop Host" launch marker.
import { afterEach, expect, it, vi } from "vitest";
import english from "../client/src/locales/en.json" with { type: "json" };
import japanese from "../client/src/locales/ja.json" with { type: "json" };
import { setLocale } from "../client/src/i18n.js";
import { recoverLocalController } from "../client/src/local-controller.js";
import { inspectLocalHost, localHostStopFailureMessage, quitHostChoice, setQuitHostChoice, stopLocalHost, takeLaunchHostStart, workingBotCount } from "../client/src/local-host-run.js";
import type { HostRegistry } from "../client/src/host-registry.js";

afterEach(() => { setLocale("zh"); vi.unstubAllGlobals(); vi.useRealTimers(); });
const ops = (...turns: unknown[]) => ({ http: vi.fn(async () => ({ instances: turns.map(activeTurns => activeTurns === "offline" ? { status: null } : { status: { activeTurns } }) })) });
function electron(invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>) {
  const bridge = { version: 1, engine: "electron", invoke: vi.fn(invoke), openSocket: () => undefined, on: () => () => undefined };
  vi.stubGlobal("window", { tarobotDesktop: bridge, location: { protocol: "tarobot:", hostname: "app" } });
  return bridge;
}

it("counts Bots with a running turn from the Hub's own operations status", async () => {
  const connection = ops(2, 0, 1, "offline", undefined, "3");
  expect(await workingBotCount(connection as never)).toBe(2);
  expect(connection.http).toHaveBeenCalledExactlyOnceWith("/api/ops");
  expect(await workingBotCount(ops(0, 0) as never)).toBe(0);
});

it("makes no count claim when the count cannot be read in time", async () => {
  expect(await workingBotCount(undefined)).toBeUndefined();
  expect(await workingBotCount({ http: async () => { throw new Error("forbidden"); } } as never)).toBeUndefined();
  expect(await workingBotCount({ http: async () => ({}) } as never)).toBeUndefined();
  vi.useFakeTimers();
  const pending = workingBotCount({ http: () => new Promise(() => {}) } as never, 1200);
  await vi.advanceTimersByTimeAsync(1200);
  expect(await pending).toBeUndefined();
});

it("offers Stop only for this desktop's own running, App-managed Host", async () => {
  const running = { available: true, running: true, publicKey: "local-key" };
  const request = vi.fn(async () => running);
  expect(await inspectLocalHost("local-key", ops(1) as never, request)).toEqual({ stoppable: true, workingBots: 1 });
  expect(request).toHaveBeenCalledExactlyOnceWith({ action: "status" });
  for (const status of [{ ...running, running: false }, { ...running, available: false }, { ...running, supervisor: "service" }, { ...running, publicKey: "other-key" }]) {
    expect(await inspectLocalHost("local-key", undefined, async () => status), JSON.stringify(status)).toEqual({ stoppable: false });
  }
  expect(await inspectLocalHost("local-key", undefined, async () => { throw new Error("migration_not_complete"); })).toEqual({ stoppable: false });
});

it("stops through the native desktop_host stop and only reports success once the Host is down", async () => {
  const request = vi.fn(async () => ({ available: true, running: false, hostEnabled: false }));
  expect(await stopLocalHost(request)).toEqual({ ok: true });
  expect(request).toHaveBeenCalledExactlyOnceWith({ action: "stop" });
  expect(await stopLocalHost(async () => ({ available: true, running: true }))).toEqual({ ok: false, message: localHostStopFailureMessage() });
  // Native failures never surface raw stderr or paths.
  expect(await stopLocalHost(async () => { throw new Error("raw stderr: private-path"); })).toEqual({ ok: false, message: localHostStopFailureMessage() });
});

it("an explicit stop while connected shows the stopped state with its start entry", async () => {
  const registry = { nativeLocalHost: async () => "local-key", rememberNativeLocalHost: vi.fn(), list: async () => [] } as unknown as HostRegistry;
  const pool = { localHostKey: "local-key", localControllerPending: false, refresh: vi.fn(async () => {}) };
  const publish = vi.fn(), request = vi.fn(async () => ({ available: true, running: false, hostEnabled: false }));
  await recoverLocalController(registry, pool, publish, () => true, request);
  expect(request).toHaveBeenCalledExactlyOnceWith({ action: "resume" });
  expect(publish).toHaveBeenCalledExactlyOnceWith({ publicKey: "local-key", pending: true, issue: "stopped" });
  expect(pool.localControllerPending).toBe(true); expect(pool.refresh).toHaveBeenCalledOnce();
  // A Host that is merely not running yet (no explicit stop) is still not "stopped".
  const quiet = { localHostKey: "local-key", localControllerPending: false, refresh: vi.fn(async () => {}) };
  await recoverLocalController(registry, quiet, vi.fn(), () => true, async () => ({ available: true, running: false }));
  expect(quiet.localControllerPending).toBe(false);
});

it("reads and writes the Quit choice and takes the launch start marker through the desktop bridge", async () => {
  let stored = "ask", marker = true;
  const bridge = electron(async (command, args) => {
    if (command === "desktop_quit_host_get") return { choice: stored };
    if (command === "desktop_quit_host_set") { stored = String(args.choice); return null; }
    if (command === "desktop_quit_host_launch") { const startHost = marker; marker = false; return { startHost }; }
    throw new Error("unexpected");
  });
  expect(await quitHostChoice()).toBe("ask");
  await setQuitHostChoice("stop");
  expect(await quitHostChoice()).toBe("stop");
  expect(await takeLaunchHostStart()).toBe(true);
  expect(await takeLaunchHostStart()).toBe(false);
  expect(bridge.invoke).toHaveBeenCalledWith("desktop_quit_host_set", { choice: "stop" });
  stored = "later";
  expect(await quitHostChoice()).toBe("ask");
  electron(async () => { throw new Error("quit_host_unavailable"); });
  expect(await takeLaunchHostStart()).toBe(false);
});

it("never asks a non-Electron client to start a Host on launch", async () => {
  vi.stubGlobal("window", { location: { protocol: "https:", hostname: "example.com" } });
  expect(await takeLaunchHostStart()).toBe(false);
});

it("has English and Japanese copy with matching placeholders for the new stop and Quit strings", () => {
  const keys = ["运行", "本机主机", "运行中", "运行中 · {0} 个 Bot 正在工作", "已停止", "停止本机主机", "正在停止本机主机…",
    "停止后这台电脑上的 Bot 不再工作，手机也连不上它；随时可以在这里重新启动。", "停止本机主机？", "{0} 个 Bot 正在工作，停止会中断这些任务。",
    "正在进行的任务会被中断。", "这台电脑上的 Bot 不再工作，手机也连不上它。", "本机主机会保持停止，App 不会自动重新启用；需要时在「设备与网络」点「启动本机主机」。",
    "未能停止本机主机，它可能仍在运行。请稍后再试；仍失败时在终端运行 tarobot stop 查看原因。", "退出 TaroBird 时", "每次询问", "只退出 App", "同时停止本机主机"];
  const placeholders = (value: string) => [...value.matchAll(/\{\d+\}/g)].map(match => match[0]).sort().join();
  for (const dictionary of [english, japanese] as Record<string, string>[]) for (const key of keys) {
    expect(dictionary[key]?.trim(), key).toBeTruthy();
    expect(placeholders(dictionary[key]!), key).toBe(placeholders(key));
  }
  vi.stubGlobal("document", { documentElement: { lang: "zh-CN" } });
  setLocale("en");
  expect(localHostStopFailureMessage()).not.toMatch(/[一-鿿]/);
  expect(localHostStopFailureMessage()).toContain("tarobot stop");
});
