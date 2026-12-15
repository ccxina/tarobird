import { Capacitor, registerPlugin } from "@capacitor/core";
import { useSyncExternalStore } from "react";
import { z } from "zod";
import { invoke, isElectron } from "./desktop-bridge.js";
import { t } from "./i18n.js";

export const HOST_WAKE_COOLDOWN_MS = 60_000;
const HOST_WAKE_ID_RE = /^hub_[0-9a-f]{64}$/;
const MAX_URL_BYTES = 2048;
const MAX_TOKEN_BYTES = 2048;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// Sent in an HTTP header: visible ASCII only, no spaces.
const TOKEN_RE = /^[\x21-\x7e]+$/;

const metadataSchema = z.object({
  configured: z.boolean(),
  url: z.string().optional(),
  hasToken: z.boolean(),
});

const wakeResultSchema = z.union([
  z.object({ ok: z.literal(true), status: z.number().int().min(200).max(299) }),
  z.object({ ok: z.literal(false), kind: z.literal("http"), status: z.number().int().min(100).max(599) }),
  z.object({ ok: z.literal(false), kind: z.enum(["redirect", "timeout", "network", "not_configured", "vault_unavailable"]) }),
]);

export type HostWakeMetadata = z.infer<typeof metadataSchema>;
export type HostWakeResult = z.infer<typeof wakeResultSchema>;

export type HostWakeSaveInput = {
  hostId: string;
  url: string;
  token?: string;
  clearToken?: boolean;
};

export interface HostWakeBridge {
  capabilities(): Promise<{ available: boolean }>;
  load(input: { hostId: string }): Promise<unknown>;
  save(input: HostWakeSaveInput): Promise<unknown>;
  clear(input: { hostId: string }): Promise<void>;
  wake(input: { hostId: string }): Promise<unknown>;
}

export type HostWakeStatus = {
  status: "idle" | "waking" | "requested" | "failed";
  result?: HostWakeResult;
};

const IDLE_STATE: HostWakeStatus = Object.freeze({ status: "idle" });

const nativePlugin = registerPlugin<HostWakeBridge>("HostWake");
// A Capacitor plugin proxy synthesizes a callable "then". Returning the raw
// proxy from resolveBridge would leave every caller waiting for a native
// method that does not exist, including cleanup when a host is removed.
const nativeBridge: HostWakeBridge = {
  capabilities: () => nativePlugin.capabilities(),
  load: input => nativePlugin.load(input),
  save: input => nativePlugin.save(input),
  clear: input => nativePlugin.clear(input),
  wake: input => nativePlugin.wake(input),
};
const desktopBridge: HostWakeBridge = {
  capabilities: () => invoke("desktop_host_wake", { action: "capabilities" }),
  load: ({ hostId }) => invoke("desktop_host_wake", { action: "load", hostId }),
  save: input => invoke("desktop_host_wake", { action: "save", ...input }),
  clear: ({ hostId }) => invoke("desktop_host_wake", { action: "clear", hostId }),
  wake: ({ hostId }) => invoke("desktop_host_wake", { action: "wake", hostId }),
};

let testBridgeOverride: HostWakeBridge | undefined;
let clockNow: () => number = () => Date.now();
let resolvedBridge: Promise<HostWakeBridge | undefined> | undefined;

type RuntimeEntry = {
  state: HostWakeStatus;
  lastTriggeredAt?: number;
  epoch: number;
};

const configuredByHost = new Map<string, boolean>();
const runtimeByHost = new Map<string, RuntimeEntry>();
const inFlightByHost = new Map<string, Promise<HostWakeResult | undefined>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function isValidHostWakeId(hostId: string): boolean {
  return HOST_WAKE_ID_RE.test(hostId);
}

export function validateHostWakeUrlInput(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: t("唤醒地址格式无效，请检查后重试。") };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: t("请输入以 https:// 开头的唤醒地址。") };
  if (/\s/.test(trimmed) || utf8Length(trimmed) > MAX_URL_BYTES) {
    return { ok: false, error: t("唤醒地址格式无效，请检查后重试。") };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: t("唤醒地址格式无效，请检查后重试。") };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: t("唤醒地址仅支持 https://。") };
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.hash || utf8Length(parsed.href) > MAX_URL_BYTES) {
    return { ok: false, error: t("唤醒地址格式无效，请检查后重试。") };
  }
  return { ok: true, url: parsed.href };
}

export function validateHostWakeTokenInput(raw: string): { ok: true; token: string } | { ok: false; error: string } {
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: t("访问令牌只能包含可见的 ASCII 字符（不能有空格），最长 2048 个字符。") };
  }
  const trimmed = raw.trim();
  if (!trimmed || !TOKEN_RE.test(trimmed) || utf8Length(trimmed) > MAX_TOKEN_BYTES) {
    return { ok: false, error: t("访问令牌只能包含可见的 ASCII 字符（不能有空格），最长 2048 个字符。") };
  }
  return { ok: true, token: trimmed };
}

/** True when this runtime provides native Wake-on-Send support.
 * Plain browser sessions (neither Electron nor native Capacitor) hide Wake-on-Send completely. */
export function hostWakeSupported(): boolean {
  if (testBridgeOverride) return true;
  if (isElectron()) return true;
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("HostWake");
}

async function resolveBridge(): Promise<HostWakeBridge | undefined> {
  if (testBridgeOverride) return testBridgeOverride;
  if (!hostWakeSupported()) return undefined;
  return resolvedBridge ??= (async () => {
    const candidate = isElectron() ? desktopBridge : nativeBridge;
    const cap = await candidate.capabilities();
    return cap?.available ? candidate : undefined;
  })().catch(() => {
    resolvedBridge = undefined;
    return undefined;
  });
}

function entryFor(hostId: string): RuntimeEntry {
  let entry = runtimeByHost.get(hostId);
  if (!entry) {
    entry = { state: IDLE_STATE, epoch: 0 };
    runtimeByHost.set(hostId, entry);
  }
  return entry;
}

function setHostState(hostId: string, state: HostWakeStatus, lastTriggeredAt?: number): void {
  const entry = entryFor(hostId);
  entry.state = state;
  if (lastTriggeredAt !== undefined) entry.lastTriggeredAt = lastTriggeredAt;
  notify();
}

export function getHostWakeState(hostId: string | undefined): HostWakeStatus {
  if (!hostId) return IDLE_STATE;
  return runtimeByHost.get(hostId)?.state ?? IDLE_STATE;
}

export function subscribeHostWakeState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useHostWakeState(hostId: string | undefined): HostWakeStatus {
  return useSyncExternalStore(
    subscribeHostWakeState,
    () => getHostWakeState(hostId),
  );
}

export async function loadHostWakeMetadata(hostId: string): Promise<HostWakeMetadata | undefined> {
  if (!isValidHostWakeId(hostId)) return undefined;
  const bridge = await resolveBridge();
  if (!bridge) return undefined;
  const meta = metadataSchema.parse(await bridge.load({ hostId }));
  configuredByHost.set(hostId, meta.configured);
  if (!meta.configured) {
    const entry = entryFor(hostId);
    entry.epoch++;
    entry.state = IDLE_STATE;
    entry.lastTriggeredAt = undefined;
    notify();
  }
  return meta;
}

export async function saveHostWakeConfig(input: HostWakeSaveInput): Promise<HostWakeMetadata> {
  if (!isValidHostWakeId(input.hostId)) throw new Error("host_wake_invalid_host");
  const bridge = await resolveBridge();
  if (!bridge) throw new Error("host_wake_unavailable");
  const meta = metadataSchema.parse(await bridge.save(input));
  configuredByHost.set(input.hostId, meta.configured);
  const entry = entryFor(input.hostId);
  // Saving a fresh configuration resets cooldown so the next send or test can fire cleanly.
  entry.epoch++;
  entry.lastTriggeredAt = undefined;
  inFlightByHost.delete(input.hostId);
  if (entry.state.status !== "idle") {
    entry.state = IDLE_STATE;
    notify();
  }
  return meta;
}

export async function clearHostWakeConfig(hostId: string): Promise<void> {
  if (!isValidHostWakeId(hostId)) return;
  // Clearing an existing record must not depend on a successful capabilities
  // probe. Keep the last known configuration if the vault refuses deletion.
  if (hostWakeSupported()) {
    const bridge = testBridgeOverride ?? (isElectron() ? desktopBridge : nativeBridge);
    await bridge.clear({ hostId });
  }
  configuredByHost.set(hostId, false);
  inFlightByHost.delete(hostId);
  const entry = runtimeByHost.get(hostId);
  if (entry) {
    entry.epoch++;
    entry.state = IDLE_STATE;
    entry.lastTriggeredAt = undefined;
    notify();
  }
}

/** Called when the Host transitions to online so stale wake banners and
 * cooldowns clear before any future sleep cycle. */
export function noteHostWakeOnline(hostId: string | undefined): void {
  if (!hostId) return;
  const entry = runtimeByHost.get(hostId);
  if (!entry) return;
  const hadState = entry.state.status !== "idle" || entry.lastTriggeredAt !== undefined;
  entry.epoch++;
  entry.state = IDLE_STATE;
  entry.lastTriggeredAt = undefined;
  if (hadState) notify();
}

async function runWakeRequest(hostId: string, bridge: HostWakeBridge, updateInlineState: boolean): Promise<HostWakeResult> {
  const entry = entryFor(hostId);
  const epoch = entry.epoch;
  if (updateInlineState) {
    setHostState(hostId, { status: "waking" }, clockNow());
  }
  let parsed: HostWakeResult;
  try {
    parsed = wakeResultSchema.parse(await bridge.wake({ hostId }));
  } catch {
    parsed = { ok: false, kind: "network" };
  }
  if (entry.epoch === epoch && !parsed.ok && parsed.kind === "not_configured") {
    configuredByHost.set(hostId, false);
  }
  if (updateInlineState && entry.epoch === epoch) {
    if (parsed.ok) {
      setHostState(hostId, { status: "requested", result: parsed });
    } else if (parsed.kind === "not_configured") {
      setHostState(hostId, IDLE_STATE);
    } else {
      setHostState(hostId, { status: "failed", result: parsed });
    }
  }
  return parsed;
}

/** Triggered ONLY immediately after an explicit user composer send queues a
 * message into the outbox while the Host is offline. Background reconnects,
 * app launches, foreground resumes, and outbox retries must never call this. */
export async function triggerHostWakeOnSend(hostId: string): Promise<HostWakeResult | undefined> {
  if (!isValidHostWakeId(hostId)) return undefined;
  const bridge = await resolveBridge();
  if (!bridge) return undefined;

  let configured = configuredByHost.get(hostId);
  if (configured === undefined) {
    const epoch = entryFor(hostId).epoch;
    try {
      const meta = metadataSchema.parse(await bridge.load({ hostId }));
      if (entryFor(hostId).epoch !== epoch) return undefined;
      configured = meta.configured;
      configuredByHost.set(hostId, configured);
    } catch (error) {
      if (error instanceof Error && error.message === "host_wake_vault_unavailable") {
        setHostState(hostId, { status: "failed", result: { ok: false, kind: "vault_unavailable" } }, clockNow());
        return { ok: false, kind: "vault_unavailable" };
      }
      return undefined;
    }
  }
  if (!configured) return undefined;

  const existingInFlight = inFlightByHost.get(hostId);
  if (existingInFlight) return existingInFlight;

  const entry = entryFor(hostId);
  const now = clockNow();
  if (entry.lastTriggeredAt !== undefined && now - entry.lastTriggeredAt < HOST_WAKE_COOLDOWN_MS) {
    return entry.state.result;
  }

  const work = runWakeRequest(hostId, bridge, true).finally(() => {
    if (inFlightByHost.get(hostId) === work) inFlightByHost.delete(hostId);
  });
  inFlightByHost.set(hostId, work);
  return work;
}

/** Explicit user "Wake again" click next to a queued message; bypasses cooldown. */
export async function retryHostWake(hostId: string): Promise<HostWakeResult | undefined> {
  if (!isValidHostWakeId(hostId)) return undefined;
  const bridge = await resolveBridge();
  if (!bridge) return undefined;
  const existingInFlight = inFlightByHost.get(hostId);
  if (existingInFlight) return existingInFlight;
  const work = runWakeRequest(hostId, bridge, true).finally(() => {
    if (inFlightByHost.get(hostId) === work) inFlightByHost.delete(hostId);
  });
  inFlightByHost.set(hostId, work);
  return work;
}

/** Explicit user "Test wake" click inside Host connection settings; bypasses cooldown
 * and uses the exact same native wake path without creating a chat banner. */
export async function testHostWake(hostId: string): Promise<HostWakeResult> {
  if (!isValidHostWakeId(hostId)) return { ok: false, kind: "not_configured" };
  const bridge = await resolveBridge();
  if (!bridge) return { ok: false, kind: "network" };
  return runWakeRequest(hostId, bridge, false);
}

export function hostWakeErrorMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  switch (code) {
    case "host_wake_invalid_url": return t("唤醒地址仅支持 https://，请检查格式后重试。");
    case "host_wake_invalid_token": return t("访问令牌只能包含可见的 ASCII 字符（不能有空格），最长 2048 个字符。");
    case "host_wake_vault_unavailable": return t("系统凭据存储暂不可用，无法读写唤醒配置。");
    default: return t("保存唤醒设置失败，请重试。");
  }
}

export function hostWakeTestResultMessage(result: HostWakeResult): string {
  if (result.ok) return t("唤醒地址已响应（HTTP {0}）", result.status);
  switch (result.kind) {
    case "redirect": return t("唤醒地址返回了跳转，请填写最终地址");
    case "http":
      if (result.status === 401 || result.status === 403) return t("唤醒地址返回 {0}，请检查令牌", result.status);
      return t("唤醒地址返回 HTTP {0}", result.status);
    case "timeout": return t("唤醒请求超时，请检查唤醒服务状态");
    case "vault_unavailable": return t("系统凭据存储暂不可用，无法读写唤醒配置。");
    case "not_configured": return t("请先保存唤醒地址后再测试。");
    default: return t("无法连接唤醒地址");
  }
}

export function hostWakeInlineStatusMessage(state: HostWakeStatus): string | undefined {
  if (state.status === "waking" || state.status === "requested") {
    return t("已请求唤醒主机，上线后自动发送");
  }
  if (state.status !== "failed") return undefined;
  const result = state.result;
  if (!result || result.ok) return t("无法连接唤醒地址，消息仍在待发送队列");
  switch (result.kind) {
    case "http": return t("唤醒请求失败（HTTP {0}），消息仍在待发送队列", result.status);
    case "redirect": return t("唤醒地址返回了跳转，消息仍在待发送队列");
    case "timeout": return t("唤醒请求超时，消息仍在待发送队列");
    case "vault_unavailable": return t("无法读取唤醒配置，消息仍在待发送队列");
    default: return t("无法连接唤醒地址，消息仍在待发送队列");
  }
}

/** Test helpers (used only by Vitest unit tests). */
export function setHostWakeTestHooks(options: { bridge?: HostWakeBridge; now?: () => number }): void {
  testBridgeOverride = options.bridge;
  clockNow = options.now ?? (() => Date.now());
  resolvedBridge = undefined;
}

export function resetHostWakeStoreForTests(): void {
  configuredByHost.clear();
  runtimeByHost.clear();
  inFlightByHost.clear();
  resolvedBridge = undefined;
  testBridgeOverride = undefined;
  clockNow = () => Date.now();
  notify();
}
