import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearHostWakeConfig,
  getHostWakeState,
  HOST_WAKE_COOLDOWN_MS,
  hostWakeInlineStatusMessage,
  hostWakeSupported,
  hostWakeTestResultMessage,
  loadHostWakeMetadata,
  noteHostWakeOnline,
  resetHostWakeStoreForTests,
  retryHostWake,
  saveHostWakeConfig,
  setHostWakeTestHooks,
  testHostWake,
  triggerHostWakeOnSend,
  validateHostWakeTokenInput,
  validateHostWakeUrlInput,
  type HostWakeBridge,
  type HostWakeResult,
} from "../src/host-wake.js";

const HOST_A = `hub_${"a".repeat(64)}`;
const HOST_B = `hub_${"b".repeat(64)}`;
const WAKE_URL = "https://wake.example.test/start";

function makeBridge(initial: Record<string, { url: string; token?: string }> = {}) {
  const vault = new Map<string, { url: string; token?: string }>(Object.entries(initial));
  const wakeCalls: string[] = [];
  const clearCalls: string[] = [];
  let wakeHandler: (hostId: string) => Promise<HostWakeResult> = async () => ({ ok: true, status: 202 });

  const bridge: HostWakeBridge = {
    capabilities: async () => ({ available: true }),
    load: async ({ hostId }) => {
      const saved = vault.get(hostId);
      return saved ? { configured: true, url: saved.url, hasToken: !!saved.token } : { configured: false, hasToken: false };
    },
    save: async ({ hostId, url, token, clearToken }) => {
      const prev = vault.get(hostId);
      const nextToken = clearToken ? undefined : token !== undefined ? token : prev?.token;
      vault.set(hostId, { url, ...(nextToken ? { token: nextToken } : {}) });
      return { configured: true, url, hasToken: !!nextToken };
    },
    clear: async ({ hostId }) => {
      clearCalls.push(hostId);
      vault.delete(hostId);
    },
    wake: async ({ hostId }) => {
      wakeCalls.push(hostId);
      if (!vault.has(hostId)) return { ok: false, kind: "not_configured" };
      return wakeHandler(hostId);
    },
  };

  return {
    bridge,
    vault,
    wakeCalls,
    clearCalls,
    setWakeHandler(fn: (hostId: string) => Promise<HostWakeResult>) { wakeHandler = fn; },
  };
}

afterEach(() => {
  resetHostWakeStoreForTests();
});

describe("host-wake client contract", () => {
  it("hides wake support on plain Web when no native runtime is present", () => {
    expect(hostWakeSupported()).toBe(false);
  });

  it("validates HTTPS-only URLs and safe tokens", () => {
    expect(validateHostWakeUrlInput("  https://wake.example.test/v1?k=1  ")).toEqual({
      ok: true,
      url: "https://wake.example.test/v1?k=1",
    });
    expect(validateHostWakeUrlInput("http://wake.example.test/v1").ok).toBe(false);
    expect(validateHostWakeUrlInput("https://user:pass@wake.example.test/v1").ok).toBe(false);
    expect(validateHostWakeUrlInput("https://wake.example.test/v1#frag").ok).toBe(false);
    expect(validateHostWakeTokenInput("  token-123 ").ok).toBe(true);
    expect(validateHostWakeTokenInput("bad\ntoken").ok).toBe(false);
    expect(validateHostWakeTokenInput("abc!~XYZ_-.=/+").ok).toBe(true);
    for (const badToken of ["two words", "tök", "令牌", "tok\u00a0en", "a".repeat(2049)]) {
      expect(validateHostWakeTokenInput(badToken).ok, badToken).toBe(false);
    }
  });

  it("enforces 60s per-host cooldown on send-triggered wakes while letting manual retries and tests bypass it", async () => {
    let now = 1_000_000;
    const mock = makeBridge({ [HOST_A]: { url: WAKE_URL, token: "secret" }, [HOST_B]: { url: WAKE_URL } });
    setHostWakeTestHooks({ bridge: mock.bridge, now: () => now });

    // First offline send triggers wake for HOST_A.
    const first = await triggerHostWakeOnSend(HOST_A);
    expect(first).toEqual({ ok: true, status: 202 });
    expect(mock.wakeCalls).toEqual([HOST_A]);
    expect(getHostWakeState(HOST_A).status).toBe("requested");
    expect(hostWakeInlineStatusMessage(getHostWakeState(HOST_A))).toBe("已请求唤醒主机，上线后自动发送");

    // Second send within 60s is coalesced by cooldown.
    now += 30_000;
    await triggerHostWakeOnSend(HOST_A);
    expect(mock.wakeCalls).toEqual([HOST_A]);

    // Independent Host B is unaffected by Host A's cooldown.
    await triggerHostWakeOnSend(HOST_B);
    expect(mock.wakeCalls).toEqual([HOST_A, HOST_B]);

    // Manual Test Wake bypasses cooldown without altering inline banner.
    const testRes = await testHostWake(HOST_A);
    expect(testRes).toEqual({ ok: true, status: 202 });
    expect(mock.wakeCalls).toEqual([HOST_A, HOST_B, HOST_A]);

    // After 60s cooldown expires, a new offline send can trigger again.
    now += HOST_WAKE_COOLDOWN_MS;
    mock.setWakeHandler(async () => ({ ok: false, kind: "http", status: 403 }));
    const failed = await triggerHostWakeOnSend(HOST_A);
    expect(failed).toEqual({ ok: false, kind: "http", status: 403 });
    expect(getHostWakeState(HOST_A).status).toBe("failed");
    expect(hostWakeInlineStatusMessage(getHostWakeState(HOST_A))).toBe("唤醒请求失败（HTTP 403），消息仍在待发送队列");

    // Manual "Wake again" bypasses cooldown immediately and recovers status.
    mock.setWakeHandler(async () => ({ ok: true, status: 200 }));
    const retried = await retryHostWake(HOST_A);
    expect(retried).toEqual({ ok: true, status: 200 });
    expect(getHostWakeState(HOST_A).status).toBe("requested");

    // Coming online resets banner and cooldown so a future sleep cycle wakes right away.
    noteHostWakeOnline(HOST_A);
    expect(getHostWakeState(HOST_A).status).toBe("idle");
    await triggerHostWakeOnSend(HOST_A);
    expect(mock.wakeCalls.filter(id => id === HOST_A).length).toBe(5);
  });

  it("isolates an outstanding wake from a changed destination", async () => {
    const mock = makeBridge({ [HOST_A]: { url: WAKE_URL } });
    let finish!: (value: HostWakeResult) => void;
    mock.setWakeHandler(() => new Promise(resolve => { finish = resolve; }));
    setHostWakeTestHooks({ bridge: mock.bridge });
    const stale = triggerHostWakeOnSend(HOST_A);
    await vi.waitFor(() => expect(mock.wakeCalls).toHaveLength(1));
    await saveHostWakeConfig({ hostId: HOST_A, url: WAKE_URL + "/new" });
    expect(getHostWakeState(HOST_A).status).toBe("idle");
    mock.setWakeHandler(async () => ({ ok: true, status: 202 }));
    await expect(triggerHostWakeOnSend(HOST_A)).resolves.toMatchObject({ ok: true });
    finish({ ok: false, kind: "not_configured" });
    await stale;
    expect(getHostWakeState(HOST_A).status).toBe("requested");
    expect(mock.wakeCalls).toHaveLength(2);
  });

  it("does not forget the configuration after a failed native removal", async () => {
    const mock = makeBridge({ [HOST_A]: { url: WAKE_URL } });
    setHostWakeTestHooks({ bridge: mock.bridge });
    await loadHostWakeMetadata(HOST_A);
    mock.bridge.clear = async () => { throw new Error("vault unavailable"); };
    await expect(clearHostWakeConfig(HOST_A)).rejects.toThrow("vault unavailable");
    await expect(triggerHostWakeOnSend(HOST_A)).resolves.toMatchObject({ ok: true });
  });

  it("ignores stale in-flight wake responses if the host came online meanwhile", async () => {
    const mock = makeBridge({ [HOST_A]: { url: WAKE_URL } });
    let finishWake!: (value: HostWakeResult) => void;
    mock.setWakeHandler(() => new Promise<HostWakeResult>((resolve) => { finishWake = resolve; }));
    setHostWakeTestHooks({ bridge: mock.bridge });

    const pending = triggerHostWakeOnSend(HOST_A);
    await vi.waitFor(() => expect(getHostWakeState(HOST_A).status).toBe("waking"));
    noteHostWakeOnline(HOST_A);
    expect(getHostWakeState(HOST_A).status).toBe("idle");

    finishWake({ ok: false, kind: "http", status: 500 });
    await pending;
    expect(getHostWakeState(HOST_A).status).toBe("idle");
  });

  it("does not trigger wake for unconfigured hosts and clears config cleanly on host removal", async () => {
    const mock = makeBridge();
    setHostWakeTestHooks({ bridge: mock.bridge });

    expect(await triggerHostWakeOnSend(HOST_A)).toBeUndefined();
    expect(mock.wakeCalls).toEqual([]);
    expect(getHostWakeState(HOST_A).status).toBe("idle");

    await saveHostWakeConfig({ hostId: HOST_A, url: WAKE_URL, token: "abc" });
    expect(await loadHostWakeMetadata(HOST_A)).toEqual({ configured: true, url: WAKE_URL, hasToken: true });
    await triggerHostWakeOnSend(HOST_A);
    expect(mock.wakeCalls).toEqual([HOST_A]);

    await clearHostWakeConfig(HOST_A);
    expect(mock.clearCalls).toEqual([HOST_A]);
    expect(getHostWakeState(HOST_A).status).toBe("idle");
    expect(await triggerHostWakeOnSend(HOST_A)).toBeUndefined();
    expect(mock.wakeCalls).toEqual([HOST_A]);
  });

  it("formats localized test result messages accurately", () => {
    expect(hostWakeTestResultMessage({ ok: true, status: 202 })).toBe("唤醒地址已响应（HTTP 202）");
    expect(hostWakeTestResultMessage({ ok: false, kind: "network" })).toBe("无法连接唤醒地址");
    expect(hostWakeTestResultMessage({ ok: false, kind: "http", status: 401 })).toBe("唤醒地址返回 401，请检查令牌");
    expect(hostWakeTestResultMessage({ ok: false, kind: "redirect" })).toBe("唤醒地址返回了跳转，请填写最终地址");
  });
});
